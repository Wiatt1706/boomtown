"use client";

/**
 * 草原生态系统（移植自 BOTW 风格生态箱的草地做法）。
 *
 * 与原「贴图卡片」草地的差别：
 * - 草是真正的弯曲草叶几何（分段带状面），每株独立朝向/倾角/宽度，
 *   不再依赖 alpha 贴图，因此没有半透明排序、没有 mip 发灰，近看是叶片而不是牌子；
 * - 两层草：主草层贴地铺满，高草穗层只长在开阔草甸，草尖泛暖金；
 * - 顶点着色器做世界坐标多阶阵风 + 根部 AO 渐变 + 法线向上融合 +
 *   逆光次表面透光，草在斜射阳光下成片起伏、逆光透亮；
 * - 2D 弹簧阻尼位移场（160×160）：角色跑过把草压弯并留下拖尾，
 *   离开后按胡克定律回弹余振；所有人（守卫 / Boss / 小怪）都写入同一个场；
 * - 野花改成低面数实例化几何（雏菊 / 薰衣草 / 金凤花 / 粉花），
 *   与草同一个风场摆动，不再是一张张交叉卡片。
 */

import { useFrame } from "@react-three/fiber";
import { useEffect, useMemo } from "react";
import * as THREE from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import { TOWN_SQUARE, getBuildingBounds } from "@boomtown/world";
import { createRng, WIND_UNIFORM } from "../procedural";
import type { QualityTier } from "../settings";

/* ------------------------------------------------------------------ */
/* 地图约束（与地表 shader / 旧植被撒点同一套边界）                     */
/* ------------------------------------------------------------------ */

const HALF_WIDTH = TOWN_SQUARE.world.area.width / 2;
const HALF_DEPTH = TOWN_SQUARE.world.area.depth / 2;
const BUILDINGS = TOWN_SQUARE.world.buildings;

const ROAD_HALF_WIDTH = 4.6;
const RING_RADIUS = 26;
const PLAZA_RADIUS = 14.3;

const MASK_RES = 192;
const MASK_BOUNDS = 48;

/** 各画质档位的草叶/野花数量。Boss 视角与第一人称都会贴近草丛，密度按档位线性下探。 */
const GRASS_COUNTS: Record<QualityTier, { main: number; tall: number; flowers: number }> = {
  low: { main: 16000, tall: 1800, flowers: 400 },
  medium: { main: 30000, tall: 3600, flowers: 700 },
  high: { main: 46000, tall: 5800, flowers: 1000 },
};

function smoothstep(edge0: number, edge1: number, value: number): number {
  const t = Math.max(0, Math.min(1, (value - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

function distanceToBounds(
  x: number,
  z: number,
  bounds: { minX: number; maxX: number; minZ: number; maxZ: number },
): number {
  const dx = Math.max(bounds.minX - x, 0, x - bounds.maxX);
  const dz = Math.max(bounds.minZ - z, 0, z - bounds.maxZ);
  return Math.hypot(dx, dz);
}

interface Clearance {
  x: number;
  z: number;
  radius: number;
}

/** 道具（树/灌木/箱子/长椅…）的禁植半径。 */
const PROP_CLEARANCE: Clearance[] = TOWN_SQUARE.world.props
  .filter((prop) => prop.position.y <= 0.6)
  .map((prop) => ({
    x: prop.position.x,
    z: prop.position.z,
    radius: prop.kind === "tree" ? 1.5 : 1.15,
  }));

/** 树冠遮蔽源：树下草色转深、变矮，形成林下阴影层次。 */
const CANOPY_SOURCES: Clearance[] = TOWN_SQUARE.world.props
  .filter((prop) => prop.position.y <= 0.6 && prop.kind === "tree")
  .map((prop) => ({ x: prop.position.x, z: prop.position.z, radius: 3.4 }));

/** 单点草甸遮罩：0 = 广场/道路/建筑/道具上，1 = 开阔草甸。 */
function meadowMask(x: number, z: number): number {
  const radius = Math.hypot(x, z);
  let mask = smoothstep(PLAZA_RADIUS + 0.6, PLAZA_RADIUS + 2.6, radius);

  // 十字主路：只要落在任一方向的 4.6m 路带内就不长草
  const roadDist = Math.min(
    Math.max(Math.abs(x) - ROAD_HALF_WIDTH, 0),
    Math.max(Math.abs(z) - ROAD_HALF_WIDTH, 0),
  );
  mask *= smoothstep(0, 1.4, roadDist);
  // 环城土路
  mask *= smoothstep(2.4, 4.2, Math.abs(radius - RING_RADIUS));

  for (const building of BUILDINGS) {
    mask *= smoothstep(0.4, 2.2, distanceToBounds(x, z, getBuildingBounds(building)));
  }
  for (const prop of PROP_CLEARANCE) {
    const distance = Math.hypot(x - prop.x, z - prop.z);
    mask *= smoothstep(prop.radius * 0.55, prop.radius + 0.8, distance);
  }
  // 地图边缘收窄，避免草越过可玩区边界后悬空
  mask *= smoothstep(
    0.4,
    3.2,
    Math.min(HALF_WIDTH - Math.abs(x), HALF_DEPTH - Math.abs(z)),
  );
  return mask;
}

/** 预计算 0.5m 遮罩网格：撒点阶段 O(1) 查询，避免几十万次道具距离计算。 */
const MASK_GRID: Float32Array = (() => {
  const grid = new Float32Array(MASK_RES * MASK_RES);
  const cell = (MASK_BOUNDS * 2) / MASK_RES;
  for (let gz = 0; gz < MASK_RES; gz += 1) {
    const z = -MASK_BOUNDS + (gz + 0.5) * cell;
    for (let gx = 0; gx < MASK_RES; gx += 1) {
      const x = -MASK_BOUNDS + (gx + 0.5) * cell;
      grid[gz * MASK_RES + gx] = meadowMask(x, z);
    }
  }
  return grid;
})();

/** 双线性采样遮罩，避免 0.5m 网格出现阶梯状草线。 */
function sampleMask(x: number, z: number): number {
  const fx = ((x + MASK_BOUNDS) / (MASK_BOUNDS * 2)) * (MASK_RES - 1);
  const fz = ((z + MASK_BOUNDS) / (MASK_BOUNDS * 2)) * (MASK_RES - 1);
  const x0 = Math.max(0, Math.min(MASK_RES - 2, Math.floor(fx)));
  const z0 = Math.max(0, Math.min(MASK_RES - 2, Math.floor(fz)));
  const tx = Math.max(0, Math.min(1, fx - x0));
  const tz = Math.max(0, Math.min(1, fz - z0));
  const a = MASK_GRID[z0 * MASK_RES + x0]!;
  const b = MASK_GRID[z0 * MASK_RES + x0 + 1]!;
  const c = MASK_GRID[(z0 + 1) * MASK_RES + x0]!;
  const d = MASK_GRID[(z0 + 1) * MASK_RES + x0 + 1]!;
  return (a + (b - a) * tx) * (1 - tz) + (c + (d - c) * tx) * tz;
}

function hashNoise(x: number, z: number): number {
  const value = Math.sin(x * 127.1 + z * 311.7) * 43758.5453123;
  return value - Math.floor(value);
}

/** 大尺度草甸斑块：让草成片密/成片疏，而不是均匀噪点。 */
function valueNoise(x: number, z: number): number {
  const ix = Math.floor(x);
  const iz = Math.floor(z);
  const fx = x - ix;
  const fz = z - iz;
  const ux = fx * fx * (3 - 2 * fx);
  const uz = fz * fz * (3 - 2 * fz);
  const a = hashNoise(ix, iz);
  const b = hashNoise(ix + 1, iz);
  const c = hashNoise(ix, iz + 1);
  const d = hashNoise(ix + 1, iz + 1);
  return (a + (b - a) * ux) * (1 - uz) + (c + (d - c) * ux) * uz;
}

function canopyOcclusion(x: number, z: number): number {
  let occlusion = 0;
  for (const source of CANOPY_SOURCES) {
    const distance = Math.hypot(x - source.x, z - source.z);
    if (distance < source.radius) {
      const factor = 1 - distance / source.radius;
      occlusion = Math.max(occlusion, factor * factor * 0.95);
    }
  }
  return occlusion;
}

/* ------------------------------------------------------------------ */
/* 2D 弹簧阻尼位移场（踩草 + 回弹）                                     */
/* ------------------------------------------------------------------ */

const SIM_RES = 160;
const SIM_BOUNDS = 50;

interface TrampleField {
  texture: THREE.DataTexture;
  applyImpulse: (
    x: number,
    z: number,
    dirX: number,
    dirZ: number,
    radius: number,
    force: number,
  ) => void;
  step: (dt: number) => void;
}

function createTrampleField(): TrampleField {
  const cells = SIM_RES * SIM_RES;
  const dispX = new Float32Array(cells);
  const dispZ = new Float32Array(cells);
  const velX = new Float32Array(cells);
  const velZ = new Float32Array(cells);
  const texData = new Uint8Array(cells * 4);
  // 中性值 128 → shader 里 (128/255 * 2 - 1) ≈ 0
  for (let index = 0; index < cells; index += 1) {
    texData[index * 4] = 128;
    texData[index * 4 + 1] = 128;
    texData[index * 4 + 3] = 255;
  }

  const texture = new THREE.DataTexture(texData, SIM_RES, SIM_RES, THREE.RGBAFormat);
  texture.minFilter = THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.generateMipmaps = false;
  texture.needsUpdate = true;

  let active = false;
  const cellSize = (SIM_BOUNDS * 2) / SIM_RES;

  const applyImpulse = (
    x: number,
    z: number,
    dirX: number,
    dirZ: number,
    radius: number,
    force: number,
  ) => {
    const minX = Math.max(0, Math.floor((x + SIM_BOUNDS - radius) / cellSize));
    const maxX = Math.min(SIM_RES - 1, Math.ceil((x + SIM_BOUNDS + radius) / cellSize));
    const minZ = Math.max(0, Math.floor((z + SIM_BOUNDS - radius) / cellSize));
    const maxZ = Math.min(SIM_RES - 1, Math.ceil((z + SIM_BOUNDS + radius) / cellSize));
    if (maxX < minX || maxZ < minZ) return;

    const length = Math.hypot(dirX, dirZ);
    const nx = length > 0.0001 ? dirX / length : 0;
    const nz = length > 0.0001 ? dirZ / length : 0;

    for (let gz = minZ; gz <= maxZ; gz += 1) {
      const cz = -SIM_BOUNDS + (gz + 0.5) * cellSize;
      for (let gx = minX; gx <= maxX; gx += 1) {
        const cx = -SIM_BOUNDS + (gx + 0.5) * cellSize;
        const dx = cx - x;
        const dz = cz - z;
        const distance = Math.hypot(dx, dz);
        if (distance >= radius) continue;
        const falloff = 1 - distance / radius;
        const weight = falloff * falloff;
        const index = gz * SIM_RES + gx;
        const inv = distance > 0.001 ? 1 / distance : 1;
        // 径向推开 + 沿运动方向拖曳
        const pushX = dx * inv * 0.55 + nx * 0.85;
        const pushZ = dz * inv * 0.55 + nz * 0.85;
        velX[index]! += pushX * force * weight;
        velZ[index]! += pushZ * force * weight;
      }
    }
    active = true;
  };

  const step = (dt: number) => {
    if (!active) return;
    const clampedDt = Math.min(dt, 0.033);
    const stiffness = 36;
    const damping = 7.4;
    let activity = 0;

    for (let index = 0; index < cells; index += 1) {
      let dx = dispX[index]!;
      let dz = dispZ[index]!;
      let vx = velX[index]!;
      let vz = velZ[index]!;
      if (dx === 0 && dz === 0 && vx === 0 && vz === 0) continue;

      vx += (-stiffness * dx - damping * vx) * clampedDt;
      vz += (-stiffness * dz - damping * vz) * clampedDt;
      dx += vx * clampedDt;
      dz += vz * clampedDt;

      const magnitude = Math.hypot(dx, dz);
      if (magnitude > 1.35) {
        const scale = 1.35 / magnitude;
        dx *= scale;
        dz *= scale;
      }

      dispX[index] = dx;
      dispZ[index] = dz;
      velX[index] = vx;
      velZ[index] = vz;
      activity = Math.max(activity, Math.abs(dx) + Math.abs(dz) + Math.abs(vx) + Math.abs(vz));

      const offset = index * 4;
      texData[offset] = Math.max(0, Math.min(255, Math.round((dx / 1.5) * 0.5 * 255 + 127.5)));
      texData[offset + 1] = Math.max(
        0,
        Math.min(255, Math.round((dz / 1.5) * 0.5 * 255 + 127.5)),
      );
    }

    if (activity < 0.0004) {
      dispX.fill(0);
      dispZ.fill(0);
      velX.fill(0);
      velZ.fill(0);
      for (let index = 0; index < cells; index += 1) {
        texData[index * 4] = 128;
        texData[index * 4 + 1] = 128;
      }
      active = false;
    }
    texture.needsUpdate = true;
  };

  return { texture, applyImpulse, step };
}

/* ------------------------------------------------------------------ */
/* 共享 uniforms                                                       */
/* ------------------------------------------------------------------ */

/** 与 Atmosphere 的太阳轨迹同源：草的自发光/透光跟着昼夜光走。 */
const DAY_CYCLE_SECONDS = 480;
const SUN_LOW = new THREE.Color("#ffc07a");
const SUN_HIGH = new THREE.Color("#fff6dc");

const GRASS_UNIFORMS = {
  uWindStrength: { value: 1 },
  uWindDir: { value: new THREE.Vector2(0.84, 0.54).normalize() },
  uSimBounds: { value: SIM_BOUNDS },
  uInteractionField: { value: null as THREE.Texture | null },
  uSunDir: { value: new THREE.Vector3(-0.45, 0.7, 0.35).normalize() },
  uSunColor: { value: SUN_HIGH.clone() },
  uGrassTip: { value: new THREE.Color("#8fcf3c") },
  uGrassMid: { value: new THREE.Color("#468a2c") },
  uGrassBase: { value: new THREE.Color("#17331b") },
  uGrassPatch: { value: new THREE.Color("#cbe98a") },
  uGrassShade: { value: new THREE.Color("#103322") },
  uNightFactor: { value: 0 },
};

/* ------------------------------------------------------------------ */
/* 草叶几何与材质                                                       */
/* ------------------------------------------------------------------ */

function createBladeGeometry(segments: number, baseWidth: number, tipBend: number): THREE.BufferGeometry {
  const geometry = new THREE.BufferGeometry();
  const verts: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  for (let index = 0; index <= segments; index += 1) {
    const t = index / segments;
    const halfWidth = (baseWidth * (1 - Math.pow(t, 1.28))) / 2;
    const zOffset = Math.pow(t, 1.75) * tipBend;
    verts.push(-halfWidth, t, zOffset, halfWidth, t, zOffset);
    uvs.push(0, t, 1, t);
  }
  for (let index = 0; index < segments; index += 1) {
    const row = index * 2;
    const next = row + 2;
    indices.push(row, row + 1, next, row + 1, next + 1, next);
  }

  geometry.setAttribute("position", new THREE.Float32BufferAttribute(verts, 3));
  geometry.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}

const GRASS_VERTEX = /* glsl */ `
  attribute vec4 aGrassData; // x: 相位, y: 高度倍率, z: 色相种子, w: 树冠遮蔽

  uniform float uTime;
  uniform float uWindStrength;
  uniform vec2 uWindDir;
  uniform float uSimBounds;
  uniform sampler2D uInteractionField;
  uniform float uIsTall;

  varying float vHeightT;
  varying float vHueSeed;
  varying float vOcclusion;
  varying vec3 vWorldPos;
  varying vec3 vNormalW;
  varying vec2 vWorldXZ;

  float hash21(vec2 p) {
    p = fract(p * vec2(127.1, 311.7));
    p += dot(p, p + 34.23);
    return fract(p.x * p.y);
  }

  float noise2D(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(
      mix(hash21(i), hash21(i + vec2(1.0, 0.0)), u.x),
      mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), u.x),
      u.y
    );
  }

  void main() {
    vHeightT = uv.y;
    vHueSeed = aGrassData.z;
    vOcclusion = aGrassData.w;

    // 根部固定、梢部全量摆动：bendWeight 用平方曲线让草叶自然弯而不是整体平移
    float bendWeight = uv.y * uv.y;
    vec3 localPos = position;
    localPos.y *= aGrassData.y;

    vec4 worldRoot = instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0);
    vWorldXZ = worldRoot.xz;

    // 1. 世界坐标多阶阵风：低频草浪 + 高频叶尖抖动
    float speedMul = mix(1.0, 0.72, uIsTall);
    vec2 flowA = worldRoot.xz * 0.21 - uWindDir * uTime * 1.45 * speedMul;
    float gustWave = noise2D(flowA) * 2.0 - 0.62;
    float tipFlutter = sin(uTime * 3.8 + aGrassData.x + worldRoot.x * 1.5) * 0.22;
    float windPush = (gustWave * 0.44 + tipFlutter * 0.15) * uWindStrength;

    vec4 worldPos = instanceMatrix * vec4(localPos, 1.0);
    worldPos.x += uWindDir.x * windPush * bendWeight;
    worldPos.z += uWindDir.y * windPush * bendWeight;
    worldPos.y -= abs(windPush) * bendWeight * 0.18;

    // 2. 采样弹簧阻尼位移场：踩踏位移 + 回弹余振
    vec2 simUv = clamp((worldPos.xz + vec2(uSimBounds)) / (uSimBounds * 2.0), 0.004, 0.996);
    vec2 simDisp = (texture2D(uInteractionField, simUv).xy * 2.0 - 1.0) * 1.5;
    worldPos.xz += simDisp * bendWeight;
    worldPos.y -= length(simDisp) * bendWeight * 0.28;

    // 3. 叶片法线融合：局部法线 → 向上混合，斜射光下整片草都有体积感
    vec3 bladeNormal = normalize(mat3(modelMatrix) * mat3(instanceMatrix) * normal);
    vec3 blended = normalize(mix(bladeNormal, vec3(0.0, 1.0, 0.0), 0.58));
    vNormalW = normalize(mix(blended, normalize(vec3(0.0, 0.85, 0.25)), uv.y * 0.32));

    vWorldPos = worldPos.xyz;
    gl_Position = projectionMatrix * viewMatrix * worldPos;
  }
`;

const GRASS_FRAGMENT = /* glsl */ `
  uniform vec3 uSunDir;
  uniform vec3 uSunColor;
  uniform vec3 uGrassTip;
  uniform vec3 uGrassMid;
  uniform vec3 uGrassBase;
  uniform vec3 uGrassPatch;
  uniform vec3 uGrassShade;
  uniform float uNightFactor;
  uniform float uIsTall;

  varying float vHeightT;
  varying float vHueSeed;
  varying float vOcclusion;
  varying vec3 vWorldPos;
  varying vec3 vNormalW;
  varying vec2 vWorldXZ;

  float hash21(vec2 p) {
    p = fract(p * vec2(234.34, 435.345));
    p += dot(p, p + 34.23);
    return fract(p.x * p.y);
  }

  float noise2D(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(
      mix(hash21(i), hash21(i + vec2(1.0, 0.0)), u.x),
      mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), u.x),
      u.y
    );
  }

  void main() {
    // 大尺度草甸色斑 + 单株色相扰动
    float patchNoise = noise2D(vWorldXZ * 0.15 + vec2(1.8, 3.1));
    vec3 tipCol = mix(uGrassTip, uGrassPatch, smoothstep(0.30, 0.85, patchNoise));
    tipCol = mix(tipCol, tipCol * vec3(0.86, 1.04, 0.94), vHueSeed * 0.45);

    // 高草穗顶端泛暖金米色
    if (uIsTall > 0.5) {
      tipCol = mix(tipCol, vec3(0.95, 0.92, 0.62), smoothstep(0.68, 1.0, vHeightT) * 0.55);
    }

    // 根部深色 AO → 中部翠绿 → 草尖明亮
    vec3 col = mix(uGrassBase, uGrassMid, smoothstep(0.0, 0.48, vHeightT));
    col = mix(col, tipCol, smoothstep(0.42, 1.0, vHeightT));

    // 树冠遮蔽区转深幽冷绿
    col = mix(col, uGrassShade * (0.55 + 0.45 * vHeightT), vOcclusion * 0.7);

    vec3 n = normalize(vNormalW);
    vec3 sun = normalize(uSunDir);
    vec3 viewDir = normalize(cameraPosition - vWorldPos);

    float ndl = dot(n, sun) * 0.5 + 0.5;
    col *= mix(0.72, 1.1, smoothstep(0.2, 0.85, ndl));

    // 逆光/侧逆光次表面透光
    float backScatter = pow(max(dot(viewDir, -sun), 0.0), 2.6);
    float sideScatter = pow(1.0 - abs(dot(viewDir, n)), 2.2) * max(dot(n, sun) + 0.35, 0.0);
    float translucency = (backScatter * 0.7 + sideScatter * 0.45) * smoothstep(0.28, 1.0, vHeightT);
    vec3 sssTint = mix(vec3(0.62, 0.98, 0.28), uSunColor, 0.45);
    col += sssTint * translucency * 0.3 * (1.0 - uNightFactor * 0.65);

    gl_FragColor = vec4(col, 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

function createGrassMaterial(isTall: boolean): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    side: THREE.DoubleSide,
    uniforms: {
      uTime: WIND_UNIFORM,
      uWindStrength: GRASS_UNIFORMS.uWindStrength,
      uWindDir: GRASS_UNIFORMS.uWindDir,
      uSimBounds: GRASS_UNIFORMS.uSimBounds,
      uInteractionField: GRASS_UNIFORMS.uInteractionField,
      uSunDir: GRASS_UNIFORMS.uSunDir,
      uSunColor: GRASS_UNIFORMS.uSunColor,
      uGrassTip: GRASS_UNIFORMS.uGrassTip,
      uGrassMid: GRASS_UNIFORMS.uGrassMid,
      uGrassBase: GRASS_UNIFORMS.uGrassBase,
      uGrassPatch: GRASS_UNIFORMS.uGrassPatch,
      uGrassShade: GRASS_UNIFORMS.uGrassShade,
      uNightFactor: GRASS_UNIFORMS.uNightFactor,
      uIsTall: { value: isTall ? 1 : 0 },
    },
    vertexShader: GRASS_VERTEX,
    fragmentShader: GRASS_FRAGMENT,
  });
}

interface GrassLayerOptions {
  count: number;
  seed: number;
  tall: boolean;
  segments: number;
  baseWidth: number;
  tipBend: number;
  minHeight: number;
  maxHeight: number;
}

/** 生成一层实例化草：成簇撒点 + 逐株倾角/朝向/高度/色相。 */
function createGrassLayer(options: GrassLayerOptions): THREE.InstancedMesh {
  const { count, seed, tall, segments, baseWidth, tipBend, minHeight, maxHeight } = options;
  const geometry = createBladeGeometry(segments, baseWidth, tipBend);
  const material = createGrassMaterial(tall);
  const mesh = new THREE.InstancedMesh(geometry, material, count);
  mesh.frustumCulled = false;

  const data = new Float32Array(count * 4);
  const random = createRng(seed);
  const dummy = new THREE.Object3D();
  let placed = 0;
  let attempts = 0;
  const maxAttempts = count * 14;

  while (placed < count && attempts < maxAttempts) {
    attempts += 1;
    const centerX = (random() * 2 - 1) * (HALF_WIDTH - 1.5);
    const centerZ = (random() * 2 - 1) * (HALF_DEPTH - 1.5);

    let envelope = sampleMask(centerX, centerZ);
    if (envelope < 0.1) continue;
    // 草甸斑块：成片密、成片疏，比均匀撒点自然
    envelope *= 0.55 + 0.75 * valueNoise(centerX * 0.06 + 7.3, centerZ * 0.06 - 2.1);
    if (envelope < 0.16) continue;

    const tuftSize = 3 + Math.floor(random() * (tall ? 4 : 7));
    const leanX = (random() - 0.5) * 0.35;
    const leanZ = (random() - 0.5) * 0.35;

    for (let blade = 0; blade < tuftSize && placed < count; blade += 1) {
      const angle = random() * Math.PI * 2;
      const distance = Math.pow(random(), 0.6) * (tall ? 0.24 : 0.34);
      const x = centerX + Math.cos(angle) * distance;
      const z = centerZ + Math.sin(angle) * distance;
      if (sampleMask(x, z) < 0.08) continue;

      dummy.position.set(x, -0.03, z);
      dummy.rotation.set(
        leanX + Math.sin(angle) * 0.16,
        random() * Math.PI * 2,
        leanZ - Math.cos(angle) * 0.16,
      );
      const widthScale = 0.82 + random() * 0.5;
      dummy.scale.set(widthScale, 1, widthScale);
      dummy.updateMatrix();
      mesh.setMatrixAt(placed, dummy.matrix);

      const offset = placed * 4;
      data[offset] = random() * Math.PI * 2;
      data[offset + 1] = (minHeight + random() * (maxHeight - minHeight)) * envelope;
      data[offset + 2] = random();
      data[offset + 3] = canopyOcclusion(x, z);
      placed += 1;
    }
  }

  mesh.count = placed;
  geometry.setAttribute("aGrassData", new THREE.InstancedBufferAttribute(data, 4));
  mesh.instanceMatrix.needsUpdate = true;
  return mesh;
}

/* ------------------------------------------------------------------ */
/* 野花：低面数实例化几何                                              */
/* ------------------------------------------------------------------ */

function paintGeometry(geometry: THREE.BufferGeometry, color: THREE.Color): THREE.BufferGeometry {
  const count = geometry.getAttribute("position").count;
  const colors = new Float32Array(count * 3);
  for (let index = 0; index < count; index += 1) {
    colors[index * 3] = color.r;
    colors[index * 3 + 1] = color.g;
    colors[index * 3 + 2] = color.b;
  }
  geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
  return geometry;
}

/** 风摆权重：越靠近花冠摆得越多，花茎根部固定。 */
function addFlowerBend(geometry: THREE.BufferGeometry, heightRef: number): void {
  const position = geometry.getAttribute("position");
  const bends = new Float32Array(position.count);
  for (let index = 0; index < position.count; index += 1) {
    const t = Math.min(1, Math.max(0, position.getY(index) / heightRef));
    bends[index] = t * t;
  }
  geometry.setAttribute("aBend", new THREE.BufferAttribute(bends, 1));
}

type FlowerShape = "daisy" | "spike" | "cup";

const FLOWER_TYPES: Array<{
  shape: FlowerShape;
  petal: string;
  core: string;
  height: number;
}> = [
  { shape: "daisy", petal: "#fffaf0", core: "#f5c518", height: 0.42 },
  { shape: "spike", petal: "#a78bfa", core: "#c4b5fd", height: 0.5 },
  { shape: "cup", petal: "#fde047", core: "#ea580c", height: 0.36 },
  { shape: "daisy", petal: "#f7a8c4", core: "#fde68a", height: 0.4 },
];

function createFlowerGeometry(typeIndex: number): THREE.BufferGeometry {
  const type = FLOWER_TYPES[typeIndex]!;
  const petalColor = new THREE.Color(type.petal);
  const coreColor = new THREE.Color(type.core);
  const stemColor = new THREE.Color("#4c9e29");
  const parts: THREE.BufferGeometry[] = [];

  // 多面体与圆柱/球的索引状态不同，合并前统一展开成非索引几何
  const pushPart = (geometry: THREE.BufferGeometry, color: THREE.Color): void => {
    const flat = geometry.index ? geometry.toNonIndexed() : geometry;
    if (flat !== geometry) geometry.dispose();
    parts.push(paintGeometry(flat, color));
  };

  const stemHeight = type.height;
  const stem = new THREE.CylinderGeometry(0.009, 0.013, stemHeight, 4, 1);
  stem.translate(0, stemHeight / 2, 0);
  pushPart(stem, stemColor);

  if (type.shape === "spike") {
    for (let index = 0; index < 4; index += 1) {
      const bud = new THREE.IcosahedronGeometry(0.055 - index * 0.008, 0);
      bud.scale(0.7, 1.1, 0.7);
      bud.translate(0, stemHeight + index * 0.045, 0);
      pushPart(bud, petalColor);
    }
  } else {
    const head = new THREE.DodecahedronGeometry(0.11, 0);
    head.scale(1.25, 0.42, 1.25);
    head.translate(0, stemHeight, 0);
    pushPart(head, petalColor);

    const core = new THREE.SphereGeometry(0.036, 6, 5);
    core.scale(1, 0.7, 1);
    core.translate(0, stemHeight + 0.035, 0);
    pushPart(core, coreColor);
  }

  const merged = mergeGeometries(parts, false);
  parts.forEach((part) => part.dispose());
  if (!merged) {
    return new THREE.BufferGeometry();
  }
  addFlowerBend(merged, stemHeight + 0.14);
  merged.computeVertexNormals();
  return merged;
}

function createFlowerMaterial(): THREE.MeshStandardMaterial {
  const material = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.62,
    metalness: 0,
    side: THREE.DoubleSide,
  });
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uWindTime = WIND_UNIFORM;
    shader.vertexShader = shader.vertexShader
      .replace(
        "#include <common>",
        `#include <common>
        attribute float aBend;
        uniform float uWindTime;`,
      )
      .replace(
        "#include <begin_vertex>",
        `#include <begin_vertex>
        #ifdef USE_INSTANCING
          vec2 flowerRoot = instanceMatrix[3].xz;
        #else
          vec2 flowerRoot = vec2(0.0);
        #endif
        float flowerPhase = uWindTime * 1.6 + flowerRoot.x * 0.55 + flowerRoot.y * 0.42;
        transformed.x += sin(flowerPhase) * 0.05 * aBend;
        transformed.z += cos(flowerPhase * 0.83 + 1.1) * 0.035 * aBend;`,
      );
  };
  material.customProgramCacheKey = () => "flower-wind-v1";
  return material;
}

/** 野花成簇撒点，每簇 3~6 朵，只在草甸遮罩足够干净的地方。 */
function createFlowerLayers(
  totalCount: number,
): Array<{ mesh: THREE.InstancedMesh; geometry: THREE.BufferGeometry; material: THREE.Material }> {
  const perType = Math.max(1, Math.floor(totalCount / FLOWER_TYPES.length));
  const layers: Array<{
    mesh: THREE.InstancedMesh;
    geometry: THREE.BufferGeometry;
    material: THREE.Material;
  }> = [];

  FLOWER_TYPES.forEach((type, typeIndex) => {
    const geometry = createFlowerGeometry(typeIndex);
    if (!geometry.getAttribute("position")) return;
    const material = createFlowerMaterial();
    const mesh = new THREE.InstancedMesh(geometry, material, perType);
    mesh.frustumCulled = false;
    mesh.castShadow = false;
    mesh.receiveShadow = false;

    const random = createRng(3301 + typeIndex * 97);
    const dummy = new THREE.Object3D();
    let placed = 0;
    let attempts = 0;
    while (placed < perType && attempts < perType * 60) {
      attempts += 1;
      const centerX = (random() * 2 - 1) * (HALF_WIDTH - 2);
      const centerZ = (random() * 2 - 1) * (HALF_DEPTH - 2);
      if (sampleMask(centerX, centerZ) < 0.55) continue;
      if (canopyOcclusion(centerX, centerZ) > 0.4) continue;

      const clusterSize = 3 + Math.floor(random() * 4);
      for (let flower = 0; flower < clusterSize && placed < perType; flower += 1) {
        const angle = random() * Math.PI * 2;
        const distance = Math.pow(random(), 0.7) * 0.55;
        const x = centerX + Math.cos(angle) * distance;
        const z = centerZ + Math.sin(angle) * distance;
        if (sampleMask(x, z) < 0.4) continue;

        const scale = (type.height / 0.42) * (0.85 + random() * 0.4);
        dummy.position.set(x, -0.01, z);
        dummy.rotation.set((random() - 0.5) * 0.12, random() * Math.PI * 2, (random() - 0.5) * 0.12);
        dummy.scale.setScalar(scale);
        dummy.updateMatrix();
        mesh.setMatrixAt(placed, dummy.matrix);
        placed += 1;
      }
    }

    mesh.count = placed;
    mesh.instanceMatrix.needsUpdate = true;
    layers.push({ mesh, geometry, material });
  });

  return layers;
}

/* ------------------------------------------------------------------ */
/* 组件                                                                */
/* ------------------------------------------------------------------ */

interface SceneActorLike {
  playerId: string;
  kind: string;
  position: { x: number; y: number; z: number };
  velocity: { x: number; y: number; z: number };
}

export interface GrasslandSceneStateRef {
  current: {
    actors: readonly SceneActorLike[];
    room?: { bossId: string | null } | null;
  };
}

export interface GrasslandProps {
  quality: QualityTier;
  sceneStateRef: React.MutableRefObject<GrasslandSceneStateRef["current"]>;
}

/** 生态草地总入口：双层实例化草 + 弹簧阻尼踩踏场 + 实例化野花。 */
export function Grassland({ quality, sceneStateRef }: GrasslandProps) {
  const field = useMemo(() => createTrampleField(), []);
  GRASS_UNIFORMS.uInteractionField.value = field.texture;

  const layers = useMemo(() => {
    const counts = GRASS_COUNTS[quality];
    return {
      main: createGrassLayer({
        count: counts.main,
        seed: 211,
        tall: false,
        segments: 4,
        baseWidth: 0.064,
        tipBend: 0.2,
        minHeight: 0.5,
        maxHeight: 0.95,
      }),
      tall: createGrassLayer({
        count: counts.tall,
        seed: 307,
        tall: true,
        segments: 5,
        baseWidth: 0.048,
        tipBend: 0.34,
        minHeight: 1.05,
        maxHeight: 1.6,
      }),
      flowers: createFlowerLayers(GRASS_COUNTS[quality].flowers),
    };
  }, [quality]);

  useEffect(
    () => () => {
      for (const layer of [layers.main, layers.tall]) {
        layer.geometry.dispose();
        (layer.material as THREE.Material).dispose();
      }
      for (const flower of layers.flowers) {
        flower.geometry.dispose();
        flower.material.dispose();
      }
      field.texture.dispose();
    },
    [layers, field],
  );

  useFrame((_, deltaRaw) => {
    const dt = Math.min(deltaRaw, 0.05);
    const state = sceneStateRef.current;
    const bossId = state?.room?.bossId ?? null;
    const actors = state?.actors ?? [];

    // 所有角色（守卫/Boss/小怪）每帧向同一张位移场施加冲量：
    // 体量越大半径和力度越大，跑过之后草会留下回弹的拖尾。
    // 系数按弹簧稳态反推：全速跑动时草尖压弯约 0.5m，而不是整片贴地。
    for (const actor of actors) {
      const speed = Math.hypot(actor.velocity.x, actor.velocity.z);
      if (speed < 0.3) continue;
      const isBoss = bossId !== null && actor.playerId === bossId;
      const radius = isBoss ? 2.9 : actor.kind === "monster" ? 1.3 : 1.05;
      const force = Math.min(speed, 8) * (isBoss ? 0.09 : 0.052) * Math.min(dt * 60, 2);
      field.applyImpulse(
        actor.position.x,
        actor.position.z,
        actor.velocity.x,
        actor.velocity.z,
        radius,
        force,
      );
    }
    field.step(dt);

    // 太阳方向/颜色跟 Atmosphere 的 480s 昼夜周期保持一致，草的光影不会和场景脱节
    const phase = ((performance.now() / 1000) % DAY_CYCLE_SECONDS) / DAY_CYCLE_SECONDS;
    const sun = 0.82 + 0.18 * Math.sin(phase * Math.PI * 2 - Math.PI / 2);
    GRASS_UNIFORMS.uSunDir.value
      .set(
        -26 + Math.sin(phase * Math.PI * 2) * 10,
        44 + sun * 8,
        16 + Math.cos(phase * Math.PI * 2) * 10,
      )
      .normalize();
    GRASS_UNIFORMS.uSunColor.value.copy(SUN_LOW).lerp(SUN_HIGH, sun);
  });

  return (
    <>
      <primitive object={layers.main} />
      <primitive object={layers.tall} />
      {layers.flowers.map((flower, index) => (
        <primitive key={`flower-${index}`} object={flower.mesh} />
      ))}
    </>
  );
}
