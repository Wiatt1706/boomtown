"use client";

/**
 * 植被系统：GPU 实例化草簇 / 野花 + 共享风场 shader。
 *
 * 做法参考当前实时渲染的通用工程方案：
 * - 草用「低面数叶片网格 + InstancedMesh」，而不是贴图卡片：没有 alpha 过度绘制，
 *   轮廓干净，且每簇只需一次 draw call；
 * - 风场在顶点着色器里做两级正弦（大摆 + 高频抖动），相位取自世界坐标，
 *   邻近草叶成片起伏，而不是各自乱抖；
 * - 用相机距离把远处实例平滑缩到 0，相当于零成本的 LOD，不需要 CPU 逐帧筛选；
 * - 地面细节交给 FBM 大色块 + 高频细节贴图（见 procedural.createTerrainMaterial）。
 */

import { useFrame } from "@react-three/fiber";
import * as React from "react";
import { useEffect, useMemo, useRef } from "react";
import * as THREE from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import { TOWN_SQUARE, getBuildingBounds } from "@boomtown/world";
import { WIND_UNIFORM, createRng, scatterPoints, type ScatterPoint } from "../procedural";

const HALF_WIDTH = TOWN_SQUARE.world.area.width / 2;
const HALF_DEPTH = TOWN_SQUARE.world.area.depth / 2;
const BUILDINGS = TOWN_SQUARE.world.buildings;

/** 与场景摆放同一套排除规则：广场、建筑、道具附近不撒草。 */
function isDecorBlocked(x: number, z: number, avoidPlaza: boolean): boolean {
  if (avoidPlaza && Math.hypot(x, z) < 13.5) return true;
  for (const building of BUILDINGS) {
    const bounds = getBuildingBounds(building);
    if (
      x > bounds.minX - 1.4 &&
      x < bounds.maxX + 1.4 &&
      z > bounds.minZ - 1.4 &&
      z < bounds.maxZ + 1.4
    ) {
      return true;
    }
  }
  for (const prop of TOWN_SQUARE.world.props) {
    if (Math.hypot(x - prop.position.x, z - prop.position.z) < 2.2) return true;
  }
  return false;
}

/** 合并前统一顶点属性：去掉 uv/normal/tangent，合并后再统一算法线。 */
function normalizeAttributes(geometry: THREE.BufferGeometry): THREE.BufferGeometry {
  geometry.deleteAttribute("uv");
  geometry.deleteAttribute("normal");
  geometry.deleteAttribute("tangent");
  return geometry;
}

function paint(geometry: THREE.BufferGeometry, color: THREE.Color): THREE.BufferGeometry {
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

/** 单片草叶：3 段收尖 + 弯曲 + 根部深、叶尖浅的顶点色。 */
function makeBlade(
  width: number,
  height: number,
  bend: number,
  twist: number,
  root: THREE.Color,
  tip: THREE.Color,
): THREE.BufferGeometry {
  const segments = 3;
  const positions: number[] = [];
  const colors: number[] = [];
  const indices: number[] = [];
  const color = new THREE.Color();
  for (let segment = 0; segment <= segments; segment += 1) {
    const t = segment / segments;
    const half = width * (1 - Math.pow(t, 1.35) * 0.94);
    const y = height * t;
    const z = bend * t * t;
    const x = twist * t * t;
    positions.push(x - half, y, z, x + half, y, z);
    color.copy(root).lerp(tip, Math.pow(t, 0.8));
    colors.push(color.r, color.g, color.b, color.r, color.g, color.b);
    if (segment < segments) {
      const base = segment * 2;
      indices.push(base, base + 1, base + 2, base + 1, base + 3, base + 2);
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
  geometry.setIndex(indices);
  return geometry;
}

/** 一簇草：7 片朝向/高度/色相各不相同的叶片，实例化后自然成片。 */
function createGrassClump(seed: number): THREE.BufferGeometry {
  const random = createRng(seed);
  const blades: THREE.BufferGeometry[] = [];
  const count = 6;
  for (let index = 0; index < count; index += 1) {
    const angle = (index / count) * Math.PI * 2 + random() * 0.9;
    const radius = 0.012 + random() * 0.075;
    const height = 0.24 + random() * 0.22;
    const width = 0.026 + random() * 0.02;
    const root = new THREE.Color().setHSL(
      0.255 + random() * 0.03,
      0.44,
      0.2 + random() * 0.06,
    );
    const tip = new THREE.Color().setHSL(
      0.22 + random() * 0.06,
      0.52,
      0.5 + random() * 0.14,
    );
    const blade = makeBlade(
      width,
      height,
      0.05 + random() * 0.11,
      (random() - 0.5) * 0.06,
      root,
      tip,
    );
    blade.rotateY(angle);
    blade.translate(Math.cos(angle) * radius, 0, Math.sin(angle) * radius);
    blades.push(normalizeAttributes(blade));
  }
  const merged = mergeGeometries(blades, false)!;
  for (const blade of blades) blade.dispose();
  merged.computeVertexNormals();
  return merged;
}

/** 风场材质：两级正弦 + 世界坐标相位 + 距离 LOD，全部在顶点着色器完成。 */
function createWindMaterial(options: {
  amplitude: number;
  speed: number;
  flutter: number;
  fadeNear: number;
  fadeFar: number;
}): THREE.MeshStandardMaterial {
  const { amplitude, speed, flutter, fadeNear, fadeFar } = options;
  const material = new THREE.MeshStandardMaterial({
    vertexColors: true,
    side: THREE.DoubleSide,
    roughness: 0.92,
    metalness: 0,
  });
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uWindTime = WIND_UNIFORM;
    shader.vertexShader = shader.vertexShader
      .replace("#include <common>", "#include <common>\nuniform float uWindTime;")
      .replace(
        "#include <begin_vertex>",
        `#include <begin_vertex>
        #ifdef USE_INSTANCING
          vec2 iRoot = vec2(instanceMatrix[3].x, instanceMatrix[3].z);
        #else
          vec2 iRoot = vec2(0.0);
        #endif
        float phase = uWindTime * ${speed.toFixed(3)} + dot(iRoot, vec2(0.19, 0.15));
        float gust = sin(phase) * 0.66 + sin(phase * 0.43 + 1.7) * 0.34;
        float flutter = sin(uWindTime * 5.7 + iRoot.x * 1.3 + transformed.y * 9.0) * ${flutter.toFixed(3)};
        float height2 = max(transformed.y, 0.0);
        float bend = height2 * height2 * ${amplitude.toFixed(3)};
        transformed.x += (gust + flutter) * bend;
        transformed.z += cos(phase * 0.81 + 0.6) * bend * 0.6;
        #ifdef USE_INSTANCING
          float camDist = distance(cameraPosition, vec3(iRoot.x, 0.0, iRoot.y));
          transformed *= 1.0 - smoothstep(${fadeNear.toFixed(1)}, ${fadeFar.toFixed(1)}, camDist);
        #endif
        `,
      );
  };
  material.customProgramCacheKey = () =>
    `veg-wind-${amplitude}-${speed}-${flutter}-${fadeNear}-${fadeFar}`;
  return material;
}

/** 实例矩阵：位置 + 随机朝向 + 随机缩放，并把实例色调作为亮度/色相微扰。 */
function fillInstances(
  mesh: THREE.InstancedMesh,
  points: ScatterPoint[],
  baseScale: number,
  tint: (point: ScatterPoint, index: number, color: THREE.Color) => void,
): void {
  const dummy = new THREE.Object3D();
  const color = new THREE.Color();
  points.forEach((point, index) => {
    dummy.position.set(point.x, 0, point.z);
    dummy.rotation.set(0, point.rotation, 0);
    const scale = baseScale * (0.72 + point.scale * 0.5);
    dummy.scale.set(scale, scale * (0.86 + point.tint * 0.34), scale);
    dummy.updateMatrix();
    mesh.setMatrixAt(index, dummy.matrix);
    tint(point, index, color);
    mesh.setColorAt(index, color);
  });
  mesh.instanceMatrix.needsUpdate = true;
  if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
}

/* ------------------------------------------------------------------ */
/* 草                                                                  */
/* ------------------------------------------------------------------ */

const GRASS_COUNT = 3800;

function GrassField() {
  const points = useMemo(
    () =>
      scatterPoints(101, GRASS_COUNT, HALF_WIDTH, HALF_DEPTH, (x, z) =>
        isDecorBlocked(x, z, true),
      ),
    [],
  );
  const geometry = useMemo(() => createGrassClump(17), []);
  const material = useMemo(
    () =>
      createWindMaterial({
        amplitude: 0.62,
        speed: 1.45,
        flutter: 0.028,
        fadeNear: 34,
        fadeFar: 52,
      }),
    [],
  );
  const ref = useRef<THREE.InstancedMesh>(null);

  useEffect(() => {
    const mesh = ref.current;
    if (!mesh) return;
    fillInstances(mesh, points, 1.42, (point, _index, color) => {
      // 实例色 = 顶点色之上的轻微色相/明度变化，避免整片草一个绿
      color.setHSL(0.235 + point.tint * 0.05, 0.2 + point.tint * 0.16, 0.82 + point.tint * 0.22);
    });
  }, [points]);

  useEffect(() => () => {
    geometry.dispose();
    material.dispose();
  }, [geometry, material]);

  if (points.length === 0) return null;
  return (
    <instancedMesh
      ref={ref}
      args={[geometry, material, points.length]}
      frustumCulled={false}
    />
  );
}

/* ------------------------------------------------------------------ */
/* 野花：雏菊 / 罂粟 / 薰衣草三种轮廓，各自实例化                      */
/* ------------------------------------------------------------------ */

interface FlowerSpec {
  seed: number;
  count: number;
  height: number;
  petals: number;
  petalRadius: number;
  petalSpread: number;
  petalColor: string;
  centerColor: string;
  /** 薰衣草用：穗状小花数量 */
  spikes?: number;
}

const FLOWER_SPECS: readonly FlowerSpec[] = [
  {
    seed: 401,
    count: 430,
    height: 0.3,
    petals: 6,
    petalRadius: 0.036,
    petalSpread: 0.04,
    petalColor: "#fff7e8",
    centerColor: "#ffcf4d",
  },
  {
    seed: 409,
    count: 330,
    height: 0.34,
    petals: 5,
    petalRadius: 0.042,
    petalSpread: 0.05,
    petalColor: "#ff8a76",
    centerColor: "#3d2a22",
  },
  {
    seed: 419,
    count: 300,
    height: 0.4,
    petals: 0,
    petalRadius: 0.02,
    petalSpread: 0,
    petalColor: "#b79bff",
    centerColor: "#e9ddff",
    spikes: 9,
  },
];

/** 花冠 + 花茎合成一条几何：一次 draw call 画完所有实例。 */
function createFlowerGeometry(spec: FlowerSpec): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const stemRoot = new THREE.Color("#3f5a2c");
  const stemTip = new THREE.Color("#7fa757");
  const stem = normalizeAttributes(
    makeBlade(0.011, spec.height, 0.018, 0, stemRoot, stemTip),
  );
  // 叶片颜色按行渐变：每行 2 个顶点，4 行
  const stemPositions = stem.getAttribute("position").count;
  const stemColors = new Float32Array(stemPositions * 3);
  const stemColor = new THREE.Color();
  for (let index = 0; index < stemPositions; index += 1) {
    stemColor.copy(stemRoot).lerp(stemTip, Math.floor(index / 2) / 3);
    stemColors[index * 3] = stemColor.r;
    stemColors[index * 3 + 1] = stemColor.g;
    stemColors[index * 3 + 2] = stemColor.b;
  }
  stem.setAttribute("color", new THREE.BufferAttribute(stemColors, 3));
  parts.push(stem);

  if (spec.petals > 0) {
    for (let index = 0; index < spec.petals; index += 1) {
      const petal = new THREE.CircleGeometry(spec.petalRadius, 5);
      petal.rotateX(-Math.PI / 2 + 0.42);
      petal.translate(spec.petalSpread, spec.height + 0.008, 0);
      petal.rotateY((Math.PI * 2 * index) / spec.petals);
      parts.push(normalizeAttributes(paint(petal, new THREE.Color(spec.petalColor))));
    }
    const center = new THREE.SphereGeometry(spec.petalRadius * 0.52, 6, 4);
    center.translate(0, spec.height + 0.014, 0);
    parts.push(normalizeAttributes(paint(center, new THREE.Color(spec.centerColor))));
  } else {
    const spikeCount = spec.spikes ?? 8;
    for (let index = 0; index < spikeCount; index += 1) {
      const floret = new THREE.SphereGeometry(0.015 + (1 - index / spikeCount) * 0.006, 5, 3);
      floret.scale(1, 0.72, 1);
      floret.translate(0, spec.height * 0.62 + index * 0.026, 0);
      const color = new THREE.Color(spec.petalColor).offsetHSL(
        ((index % 3) - 1) * 0.012,
        0,
        ((index % 4) - 1.5) * 0.025,
      );
      parts.push(normalizeAttributes(paint(floret, color)));
    }
  }

  const merged = mergeGeometries(parts, false)!;
  for (const part of parts) part.dispose();
  merged.computeVertexNormals();
  return merged;
}

const FLOWER_TINTS: Record<number, readonly string[]> = {
  401: ["#fff3dc", "#ffe6ef", "#fff8c8", "#ffe0d0", "#f3e6ff"],
  409: ["#ffffff", "#ffe6dc", "#ffd8cf", "#fff2e0"],
  419: ["#ffffff", "#f2ecff", "#e6dcff", "#fff0ff"],
};

function FlowerField({ spec }: { spec: FlowerSpec }) {
  const points = useMemo(
    () =>
      scatterPoints(spec.seed, spec.count, HALF_WIDTH, HALF_DEPTH, (x, z) =>
        isDecorBlocked(x, z, true),
      ),
    [spec],
  );
  const geometry = useMemo(() => createFlowerGeometry(spec), [spec]);
  const material = useMemo(
    () =>
      createWindMaterial({
        amplitude: 1.15,
        speed: 1.2,
        flutter: 0.05,
        fadeNear: 32,
        fadeFar: 48,
      }),
    [],
  );
  const tints = FLOWER_TINTS[spec.seed] ?? ["#ffffff"];
  const ref = useRef<THREE.InstancedMesh>(null);

  useEffect(() => {
    const mesh = ref.current;
    if (!mesh) return;
    fillInstances(mesh, points, 1.05, (point, _index, color) => {
      const base = tints[Math.min(tints.length - 1, Math.floor(point.tint * tints.length))]!;
      color.set(base).offsetHSL((point.tint - 0.5) * 0.03, 0, (point.tint - 0.5) * 0.1);
    });
  }, [points, tints]);

  useEffect(() => () => {
    geometry.dispose();
    material.dispose();
  }, [geometry, material]);

  if (points.length === 0) return null;
  return (
    <instancedMesh
      ref={ref}
      args={[geometry, material, points.length]}
      frustumCulled={false}
    />
  );
}

/* ------------------------------------------------------------------ */
/* 小石块：保留原有 56 颗，低多边形 + 随机朝向                          */
/* ------------------------------------------------------------------ */

function Stones() {
  const points = useMemo(
    () =>
      scatterPoints(211, 56, HALF_WIDTH, HALF_DEPTH, (x, z) => isDecorBlocked(x, z, false)),
    [],
  );
  const geometry = useMemo(() => new THREE.DodecahedronGeometry(0.18, 0), []);
  const material = useMemo(
    () => new THREE.MeshStandardMaterial({ color: "#9a927f", roughness: 1 }),
    [],
  );
  const ref = useRef<THREE.InstancedMesh>(null);

  useEffect(() => {
    const mesh = ref.current;
    if (!mesh) return;
    const dummy = new THREE.Object3D();
    points.forEach((point, index) => {
      dummy.position.set(point.x, 0.12 * point.scale, point.z);
      dummy.rotation.set(point.rotation * 0.4, point.rotation, 0);
      dummy.scale.set(point.scale, point.scale * 0.75, point.scale);
      dummy.updateMatrix();
      mesh.setMatrixAt(index, dummy.matrix);
    });
    mesh.instanceMatrix.needsUpdate = true;
  }, [points]);

  useEffect(() => () => {
    geometry.dispose();
    material.dispose();
  }, [geometry, material]);

  if (points.length === 0) return null;
  return (
    <instancedMesh
      ref={ref}
      args={[geometry, material, points.length]}
      castShadow
      receiveShadow
      frustumCulled={false}
    />
  );
}

/** 植被总入口：风场时钟 + 草 + 野花 + 石块。 */
export function Vegetation() {
  useFrame(() => {
    WIND_UNIFORM.value = performance.now() / 1000;
  });

  return (
    <>
      <GrassField />
      {FLOWER_SPECS.map((spec) => (
        <FlowerField key={spec.seed} spec={spec} />
      ))}
      <Stones />
    </>
  );
}
