"use client";

/**
 * 程序化内容生成：全部零外部资源。
 *
 * - mulberry32 种子随机：装饰散布每次刷新位置一致，不会「满街乱跳」；
 * - CanvasTexture：地面石板/草地、墙面、屋顶、木箱、云朵都由代码绘制并缓存；
 * - 所有贴图只在浏览器端生成，服务端渲染阶段返回 null，组件自动回退纯色材质。
 */

import * as THREE from "three";

/**
 * 全局风场时钟（秒）。植被/树木材质共用同一个 uniform 对象，
 * 一帧只更新一次，就能让所有摆动相位一致地推进。
 */
export const WIND_UNIFORM = { value: 0 };

/** 确定性随机数生成器（同一 seed 每次序列相同）。 */
export function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

const textureCache = new Map<string, THREE.CanvasTexture>();

type Draw = (ctx: CanvasRenderingContext2D, size: number, random: () => number) => void;

function makeTexture(
  key: string,
  size: number,
  seed: number,
  draw: Draw,
  colorSpace: THREE.ColorSpace = THREE.SRGBColorSpace,
): THREE.CanvasTexture | null {
  const cached = textureCache.get(key);
  if (cached) return cached;
  if (typeof document === "undefined") return null;
  try {
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    draw(ctx, size, createRng(seed));
    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = colorSpace;
    texture.wrapS = THREE.RepeatWrapping;
    texture.wrapT = THREE.RepeatWrapping;
    texture.anisotropy = 4;
    textureCache.set(key, texture);
    return texture;
  } catch {
    return null;
  }
}

/** 石板广场：错缝砖 + 灰缝 + 每块砖轻微色差。 */
export function plazaTexture(): THREE.CanvasTexture | null {
  return makeTexture("plaza", 256, 11, (ctx, size, random) => {
    ctx.fillStyle = "#b9a47c";
    ctx.fillRect(0, 0, size, size);
    const rows = 6;
    const tile = size / rows;
    for (let row = 0; row < rows; row += 1) {
      const offset = row % 2 === 0 ? 0 : tile / 2;
      for (let col = -1; col < rows + 1; col += 1) {
        const shade = 0.86 + random() * 0.2;
        const r = Math.round(201 * shade);
        const g = Math.round(181 * shade);
        const b = Math.round(140 * shade);
        ctx.fillStyle = `rgb(${r},${g},${b})`;
        ctx.fillRect(col * tile + offset + 1.5, row * tile + 1.5, tile - 3, tile - 3);
      }
    }
    ctx.strokeStyle = "rgba(120,105,80,0.55)";
    ctx.lineWidth = 1.5;
    for (let row = 0; row <= rows; row += 1) {
      ctx.beginPath();
      ctx.moveTo(0, row * tile);
      ctx.lineTo(size, row * tile);
      ctx.stroke();
    }
  });
}

/** 城外草地/泥地：底色 + 斑块 + 细碎噪点。 */
export function terrainTexture(): THREE.CanvasTexture | null {
  return makeTexture("terrain", 256, 29, (ctx, size, random) => {
    ctx.fillStyle = "#6f8a58";
    ctx.fillRect(0, 0, size, size);
    for (let index = 0; index < 90; index += 1) {
      const x = random() * size;
      const y = random() * size;
      const radius = 8 + random() * 30;
      ctx.fillStyle = random() > 0.5 ? "rgba(127,163,101,0.35)" : "rgba(74,94,60,0.32)";
      ctx.beginPath();
      ctx.arc(x, y, radius, 0, Math.PI * 2);
      ctx.fill();
    }
    for (let index = 0; index < 900; index += 1) {
      ctx.fillStyle = random() > 0.5 ? "rgba(160,190,120,0.35)" : "rgba(60,80,48,0.35)";
      ctx.fillRect(random() * size, random() * size, 1.4, 1.4);
    }
  });
}

/**
 * 地面细节贴图：近中性的草屑/土粒/短草茎。
 * 以高频乘法叠在 FBM 大色块上，负责「近看有颗粒」而不引入重复感的大图案；
 * 只用一张 256px 贴图 + RepeatWrapping，显存与带宽都可忽略。
 */
export function groundDetailTexture(): THREE.CanvasTexture | null {
  return makeTexture("ground-detail", 256, 733, (ctx, size, random) => {
    ctx.fillStyle = "#efede6";
    ctx.fillRect(0, 0, size, size);
    // 细碎颗粒：明暗各半，避免整体偏灰
    for (let index = 0; index < 5200; index += 1) {
      const bright = random() > 0.52;
      ctx.fillStyle = bright
        ? `rgba(255,255,248,${0.1 + random() * 0.22})`
        : `rgba(74,68,54,${0.08 + random() * 0.18})`;
      const px = random() * size;
      const py = random() * size;
      ctx.fillRect(px, py, 1.2 + random() * 1.2, 1.2 + random() * 1.2);
    }
    // 短草茎/枯叶：低反差色相，远看是绒面，近看有方向
    const strokes = ["#c7d0ad", "#d9cda8", "#b6ab8d", "#a9b894"] as const;
    for (let index = 0; index < 620; index += 1) {
      const x = random() * size;
      const y = random() * size;
      const length = 2.5 + random() * 5;
      const angle = random() * Math.PI;
      ctx.strokeStyle = strokes[Math.floor(random() * strokes.length)]!;
      ctx.globalAlpha = 0.22 + random() * 0.3;
      ctx.lineWidth = 0.8 + random() * 0.8;
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(x + Math.cos(angle) * length, y + Math.sin(angle) * length);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
  });
}

/**
 * 地表法线贴图：多倍频值噪声高度场 → Sobel 差分 → 切线空间法线。
 * 只负责「草皮/土粒的微起伏」，让掠射光下有真实颗粒感；
 * 与颜色细节贴图分开平铺（normalMap 有自己的 UV 变换），不产生图案重复。
 */
export function groundNormalTexture(): THREE.CanvasTexture | null {
  const key = "ground-normal";
  const cached = textureCache.get(key);
  if (cached) return cached;
  if (typeof document === "undefined") return null;
  try {
    const size = 256;
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    const random = createRng(907);
    // 可平铺的高度场：每倍频用可环绕的网格做双线性 + smoothstep 插值
    const height = new Float32Array(size * size);
    for (let octave = 0; octave < 5; octave += 1) {
      const cells = 4 << octave;
      const grid = new Float32Array(cells * cells);
      for (let index = 0; index < grid.length; index += 1) grid[index] = random();
      const amplitude = 1 / (1 << octave);
      const scale = cells / size;
      for (let y = 0; y < size; y += 1) {
        for (let x = 0; x < size; x += 1) {
          const fx = x * scale;
          const fy = y * scale;
          const x0 = Math.floor(fx);
          const y0 = Math.floor(fy);
          const tx = fx - x0;
          const ty = fy - y0;
          const sx = tx * tx * (3 - 2 * tx);
          const sy = ty * ty * (3 - 2 * ty);
          const x1 = (x0 + 1) % cells;
          const y1 = (y0 + 1) % cells;
          const v00 = grid[y0 * cells + x0]!;
          const v10 = grid[y0 * cells + x1]!;
          const v01 = grid[y1 * cells + x0]!;
          const v11 = grid[y1 * cells + x1]!;
          const top = v00 + (v10 - v00) * sx;
          const bottom = v01 + (v11 - v01) * sx;
          const index = y * size + x;
          height[index] = (height[index] ?? 0) + (top + (bottom - top) * sy) * amplitude;
        }
      }
    }
    const image = ctx.createImageData(size, size);
    const strength = 7;
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        const left = height[y * size + ((x - 1 + size) % size)]!;
        const right = height[y * size + ((x + 1) % size)]!;
        const up = height[((y - 1 + size) % size) * size + x]!;
        const down = height[((y + 1) % size) * size + x]!;
        let nx = (left - right) * strength;
        let ny = (down - up) * strength;
        const length = Math.hypot(nx, ny, 1);
        nx /= length;
        ny /= length;
        const nz = 1 / length;
        const index = (y * size + x) * 4;
        image.data[index] = Math.round((nx * 0.5 + 0.5) * 255);
        image.data[index + 1] = Math.round((ny * 0.5 + 0.5) * 255);
        image.data[index + 2] = Math.round((nz * 0.5 + 0.5) * 255);
        image.data[index + 3] = 255;
      }
    }
    ctx.putImageData(image, 0, 0);
    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.NoColorSpace;
    texture.wrapS = THREE.RepeatWrapping;
    texture.wrapT = THREE.RepeatWrapping;
    texture.anisotropy = 4;
    textureCache.set(key, texture);
    return texture;
  } catch {
    return null;
  }
}

/** 建筑外墙：抹灰噪点 + 层间分隔线，颜色随建筑风格变化。 */export function wallTexture(style: string): THREE.CanvasTexture | null {
  const base = style === "shop" ? "#e8a17d" : "#8fb6b1";
  const key = `wall-${style}`;
  return makeTexture(key, 128, style === "shop" ? 71 : 73, (ctx, size, random) => {
    ctx.fillStyle = base;
    ctx.fillRect(0, 0, size, size);
    for (let index = 0; index < 520; index += 1) {
      const alpha = 0.05 + random() * 0.08;
      ctx.fillStyle = random() > 0.5 ? `rgba(255,255,255,${alpha})` : `rgba(60,50,40,${alpha})`;
      ctx.fillRect(random() * size, random() * size, 2, 2);
    }
    ctx.strokeStyle = "rgba(70,60,50,0.12)";
    ctx.lineWidth = 2;
    for (let row = 1; row < 4; row += 1) {
      ctx.beginPath();
      ctx.moveTo(0, (size / 4) * row);
      ctx.lineTo(size, (size / 4) * row);
      ctx.stroke();
    }
  });
}

/** 屋顶瓦片：横向瓦排 + 竖向接缝。 */
export function roofTexture(style: string): THREE.CanvasTexture | null {
  const base = style === "shop" ? "#c46e50" : "#5d7f7a";
  const key = `roof-${style}`;
  return makeTexture(key, 128, style === "shop" ? 91 : 97, (ctx, size, random) => {
    ctx.fillStyle = base;
    ctx.fillRect(0, 0, size, size);
    const rows = 8;
    const rowHeight = size / rows;
    for (let row = 0; row < rows; row += 1) {
      const y = row * rowHeight;
      ctx.fillStyle = row % 2 === 0 ? "rgba(0,0,0,0.12)" : "rgba(255,255,255,0.06)";
      ctx.fillRect(0, y, size, rowHeight / 2);
      ctx.strokeStyle = "rgba(40,30,25,0.35)";
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(size, y);
      ctx.stroke();
      const offset = row % 2 === 0 ? 0 : 8;
      for (let col = offset; col < size; col += 16) {
        ctx.fillStyle = `rgba(0,0,0,${0.05 + random() * 0.06})`;
        ctx.fillRect(col, y + 1, 1.5, rowHeight - 2);
      }
    }
  });
}

/** 木箱/木架：木板缝 + 木纹。 */
export function woodTexture(): THREE.CanvasTexture | null {
  return makeTexture("wood", 128, 137, (ctx, size, random) => {
    ctx.fillStyle = "#c99a63";
    ctx.fillRect(0, 0, size, size);
    for (let board = 0; board < 4; board += 1) {
      const x = (size / 4) * board;
      ctx.fillStyle = board % 2 === 0 ? "rgba(255,255,255,0.05)" : "rgba(80,50,25,0.06)";
      ctx.fillRect(x, 0, size / 4, size);
      ctx.strokeStyle = "rgba(90,60,30,0.4)";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, size);
      ctx.stroke();
      for (let index = 0; index < 10; index += 1) {
        ctx.strokeStyle = "rgba(120,80,40,0.18)";
        ctx.lineWidth = 1;
        const y = random() * size;
        ctx.beginPath();
        ctx.moveTo(x + 2, y);
        ctx.lineTo(x + size / 4 - 2, y + (random() - 0.5) * 6);
        ctx.stroke();
      }
    }
  });
}

/** 云朵贴图：几团柔和径向渐变叠在一起。 */
export function cloudTexture(): THREE.CanvasTexture | null {
  return makeTexture("cloud", 256, 211, (ctx, size, random) => {
    ctx.clearRect(0, 0, size, size);
    for (let blob = 0; blob < 9; blob += 1) {
      const x = size * (0.25 + random() * 0.5);
      const y = size * (0.35 + random() * 0.3);
      const radius = size * (0.12 + random() * 0.16);
      const gradient = ctx.createRadialGradient(x, y, 0, x, y, radius);
      gradient.addColorStop(0, "rgba(255,255,255,0.85)");
      gradient.addColorStop(0.55, "rgba(255,255,255,0.35)");
      gradient.addColorStop(1, "rgba(255,255,255,0)");
      ctx.fillStyle = gradient;
      ctx.beginPath();
      ctx.arc(x, y, radius, 0, Math.PI * 2);
      ctx.fill();
    }
  });
}

/**
 * 近白颗粒贴图：作为 map 与调色板颜色相乘，给墙面/屋顶加细微颗粒与雨渍，
 * 避免大面积纯色带来的"塑料块"感。颜色保持接近白色，不改变原调色板。
 */
export function grainTexture(): THREE.CanvasTexture | null {
  return makeTexture("grain", 128, 311, (ctx, size, random) => {
    ctx.fillStyle = "#fbfaf7";
    ctx.fillRect(0, 0, size, size);
    for (let index = 0; index < 2600; index += 1) {
      const value = 214 + Math.floor(random() * 40);
      ctx.fillStyle = `rgba(${value},${value},${value},0.55)`;
      ctx.fillRect(random() * size, random() * size, 1.7, 1.7);
    }
    // 极淡的竖向水痕，只做质感点缀，不能形成明显条纹
    for (let index = 0; index < 5; index += 1) {
      const x = random() * size;
      const startY = random() * size * 0.6;
      const gradient = ctx.createLinearGradient(0, startY, 0, size);
      gradient.addColorStop(0, "rgba(198,194,184,0)");
      gradient.addColorStop(1, "rgba(198,194,184,0.07)");
      ctx.fillStyle = gradient;
      ctx.fillRect(x, startY, 1.2, size - startY);
    }
  });
}

export interface ScatterPoint {  x: number;
  z: number;
  scale: number;
  rotation: number;
  tint: number;
}

/**
 * 在给定区域内尝试撒点；isBlocked 负责排除建筑、广场、道具与出生点。
 * 每类装饰用独立 seed，保证刷新后布局一致。
 */
export function scatterPoints(
  seed: number,
  count: number,
  halfWidth: number,
  halfDepth: number,
  isBlocked: (x: number, z: number) => boolean,
): ScatterPoint[] {
  const random = createRng(seed);
  const points: ScatterPoint[] = [];
  const maxAttempts = count * 12;
  let attempts = 0;
  while (points.length < count && attempts < maxAttempts) {
    attempts += 1;
    const x = (random() * 2 - 1) * (halfWidth - 3);
    const z = (random() * 2 - 1) * (halfDepth - 3);
    if (isBlocked(x, z)) continue;
    points.push({
      x,
      z,
      scale: 0.65 + random() * 0.8,
      rotation: random() * Math.PI * 2,
      tint: random(),
    });
  }
  return points;
}

/* ------------------------------------------------------------------ */
/* 店面招牌 / 雨棚条纹：给建筑增加「生活化」细节                        */
/* ------------------------------------------------------------------ */

const signCache = new Map<string, THREE.CanvasTexture>();

/** 店面招牌：木牌底色 + 深色描边 + 居中文字。 */
export function signTexture(
  text: string,
  background = "#f7e6c4",
  ink = "#4a3625",
): THREE.CanvasTexture | null {
  const key = `sign:${text}:${background}:${ink}`;
  const cached = signCache.get(key);
  if (cached) return cached;
  if (typeof document === "undefined") return null;
  try {
    const canvas = document.createElement("canvas");
    canvas.width = 512;
    canvas.height = 160;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.strokeStyle = "rgba(60,45,32,0.55)";
    ctx.lineWidth = 10;
    ctx.strokeRect(5, 5, canvas.width - 10, canvas.height - 10);
    ctx.fillStyle = ink;
    ctx.font = "bold 84px Georgia, 'Times New Roman', serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(text, canvas.width / 2, canvas.height / 2 + 4);
    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.anisotropy = 4;
    signCache.set(key, texture);
    return texture;
  } catch {
    return null;
  }
}

/** 雨棚条纹：两种颜色交替的竖条，配合前后翻边做出布棚质感。 */
export function awningTexture(colorA: string, colorB: string): THREE.CanvasTexture | null {
  return makeTexture(`awning-${colorA}-${colorB}`, 128, 307, (ctx, size) => {
    const stripes = 8;
    const width = size / stripes;
    for (let index = 0; index < stripes; index += 1) {
      ctx.fillStyle = index % 2 === 0 ? colorA : colorB;
      ctx.fillRect(index * width, 0, width, size);
    }
    ctx.fillStyle = "rgba(0,0,0,0.08)";
    for (let index = 0; index < stripes; index += 2) {
      ctx.fillRect(index * width, 0, 1.5, size);
    }
  });
}

/* ------------------------------------------------------------------ */
/* 程序化地表：参考「几猫」单文件里的 FBM 噪声分层做法                   */
/* —— 用世界坐标驱动色斑 / 道路磨损 / 草地过渡，避免贴图接缝            */
/* ------------------------------------------------------------------ */

const TERRAIN_NOISE_GLSL = /* glsl */ `
  float btHash(vec2 p) {
    return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
  }
  float btNoise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(
      mix(btHash(i), btHash(i + vec2(1.0, 0.0)), u.x),
      mix(btHash(i + vec2(0.0, 1.0)), btHash(i + vec2(1.0, 1.0)), u.x),
      u.y
    );
  }
  float btFbm(vec2 p) {
    float value = 0.0;
    float amplitude = 0.5;
    for (int i = 0; i < 5; i++) {
      value += amplitude * btNoise(p);
      p *= 2.03;
      amplitude *= 0.5;
    }
    return value;
  }
`;

/**
 * 地表材质：草地 / 泥土 / 铺装的 FBM 分层。
 * 用 onBeforeCompile 注入到 MeshStandardMaterial，保留原本的光照与阴影，
 * 同时避免额外贴图与一次全屏 shader 的重写。
 */
export function createTerrainMaterial(): THREE.MeshStandardMaterial {
  const material = new THREE.MeshStandardMaterial({
    color: "#ffffff",
    roughness: 0.95,
    metalness: 0,
  });

  // 细节贴图：轻微颗粒 + 短草茎，重复铺满整块地面，专门消除「大色块塑料感」
  const detail = groundDetailTexture();
  if (detail) {
    detail.repeat.set(150, 150);
    detail.anisotropy = 8;
    material.map = detail;
  }
  // 微起伏法线：让低角度阳光扫过地面时出现草皮/土粒的细碎高光
  const normal = groundNormalTexture();
  if (normal) {
    normal.repeat.set(80, 80);
    normal.anisotropy = 8;
    material.normalMap = normal;
    material.normalScale.set(0.6, 0.6);
  }
  material.dithering = true;

  material.onBeforeCompile = (shader) => {
    shader.vertexShader = `varying vec2 vTerrainXZ;\n${shader.vertexShader}`.replace(
      "#include <begin_vertex>",
      `#include <begin_vertex>
       vTerrainXZ = (modelMatrix * vec4(position, 1.0)).xz;`,
    );

    shader.fragmentShader = `varying vec2 vTerrainXZ;\n${TERRAIN_NOISE_GLSL}\n${shader.fragmentShader}`.replace(
      "#include <map_fragment>",
      `#include <map_fragment>
       vec2 wp = vTerrainXZ;
       float warp = btFbm(wp * 0.045) - 0.5;
       vec2 q = wp + vec2(warp, -warp) * 5.0;
       float n1 = btFbm(q * 0.075);
       float n2 = btFbm(q * 0.35);
       float macro = btFbm(q * 0.018);
       float clump = btNoise(wp * 1.3);
       float fine = btNoise(wp * 5.5);
       float micro = btNoise(wp * 16.0);

       // 草地：柔和低饱和的旷野色 —— 阴处冷绿、向阳嫩绿、干草偏暖黄
       // 整体亮度刻意压暗一档：草簇本身已经很亮，地面必须更暗，
       // 草才会「从地里长出来」而不是浮在一层亮绿地毯上。
       vec3 grassDeep = vec3(0.078, 0.118, 0.050);
       vec3 grassLit = vec3(0.185, 0.262, 0.108);
       vec3 grass = mix(grassDeep, grassLit, smoothstep(0.24, 0.80, n1));
       grass = mix(grass, vec3(0.455, 0.415, 0.225), smoothstep(0.60, 0.90, btFbm(q * 0.105)) * 0.42);
       grass *= 0.84 + macro * 0.34;
       grass *= 0.94 + clump * 0.14;
       // 草根层的深色斑块：细碎的暗绿，近看是草根/苔藓，远看让地面有绒感
       grass = mix(grass, vec3(0.058, 0.088, 0.040), smoothstep(0.30, 0.78, fine) * 0.34);

       vec3 soil = mix(vec3(0.225, 0.172, 0.110), vec3(0.390, 0.312, 0.200), n2);
       vec3 stone = mix(vec3(0.378, 0.342, 0.268), vec3(0.545, 0.500, 0.408), n2);

       float roadWidth = 3.2 + (n1 - 0.5) * 1.2;
       float roadX = 1.0 - smoothstep(roadWidth - 0.8, roadWidth + 0.9, abs(wp.x));
       float roadZ = 1.0 - smoothstep(roadWidth - 0.8, roadWidth + 0.9, abs(wp.y));
       float road = max(roadX, roadZ) * smoothstep(0.15, 0.55, n1 + 0.1);
       // 环城土路：半径 26m，把两侧商业街与住宅区的门口连成一圈
       float ring = 1.0 - smoothstep(1.4, 2.8, abs(length(wp) - 26.0));
       ring *= 0.70 + 0.30 * smoothstep(0.1, 0.5, n2);
       float plaza = 1.0 - smoothstep(12.8, 14.4, length(wp));

       vec3 color = mix(grass, soil, smoothstep(0.56, 0.80, n1));
       color = mix(color, stone, plaza * 0.94);
       color = mix(color, stone * 0.97, road * 0.86);
       color = mix(color, mix(soil, stone, 0.38), ring * 0.82);
       // 三层高频：草簇起伏 + 细颗粒 + 微尘，只做亮度扰动，不改变大色块
       color *= 0.93 + clump * 0.14;
       color *= 0.95 + fine * 0.10;
       color *= 0.97 + micro * 0.06;
       color *= 0.88 + 0.24 * n2;
       color *= 1.0 - 0.09 * smoothstep(34.0, 60.0, length(wp));
       diffuseColor.rgb *= color;`,
    );
  };

  return material;
}

/* ------------------------------------------------------------------ */
/* 弹孔贴花纹理：按材质类型生成不同风格                                  */
/* ------------------------------------------------------------------ */

/** 弹孔贴花样式 key */
export type DecalSurface = "concrete" | "wood" | "metal" | "grass" | "fabric" | "plastic" | "stone";

/**
 * 程序化弹孔贴花纹理：每种材质不同风格。
 * - concrete: 中央深色圆形 + 放射状裂纹 + 随机小碎片
 * - wood: 木纹碎裂形状 + 斜向纹理
 * - metal: 金属表面灼烧 + 弹孔 + 火花痕迹
 * - grass: 泥土飞溅 + 圆形弹孔
 * - fabric: 纤维撕裂 + 边缘毛边
 *
 * 所有材质最后都会叠一个统一的「实心弹孔核心 + 撞击环」，
 * 保证无论打在哪个面上，第一眼都能读成一个被打穿的洞。
 */
const DECAL_CORE_SCALE: Record<DecalSurface, number> = {
  concrete: 0.2,
  stone: 0.2,
  wood: 0.21,
  metal: 0.17,
  grass: 0.2,
  fabric: 0.19,
  plastic: 0.17,
};

const DECAL_RIM_COLOR: Record<DecalSurface, string> = {
  concrete: "rgba(214,208,192,0.32)",
  stone: "rgba(200,196,186,0.30)",
  wood: "rgba(150,112,72,0.38)",
  metal: "rgba(255,226,160,0.5)",
  grass: "rgba(74,62,36,0.38)",
  fabric: "rgba(96,74,86,0.36)",
  plastic: "rgba(186,186,196,0.32)",
};

export function decalTexture(surface: DecalSurface): THREE.CanvasTexture | null {
  const key = `decal-${surface}`;
  if (textureCache.has(key)) return textureCache.get(key)!;
  return makeTexture(key, 256, 211 + surface.length, (ctx, size, random) => {
    ctx.clearRect(0, 0, size, size);
    const cx = size / 2;
    const cy = size / 2;

    switch (surface) {
      case "concrete": {
        // 中央深色弹孔
        const grad = ctx.createRadialGradient(cx, cy, 2, cx, cy, size * 0.4);
        grad.addColorStop(0, "rgba(12,14,18,0.95)");
        grad.addColorStop(0.4, "rgba(24,28,34,0.85)");
        grad.addColorStop(0.7, "rgba(36,40,46,0.45)");
        grad.addColorStop(1, "rgba(60,65,72,0)");
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(cx, cy, size * 0.42, 0, Math.PI * 2);
        ctx.fill();
        // 放射裂纹
        ctx.strokeStyle = "rgba(40,44,50,0.6)";
        ctx.lineWidth = 1.2;
        const cracks = 5 + Math.floor(random() * 4);
        for (let i = 0; i < cracks; i += 1) {
          const angle = random() * Math.PI * 2;
          const len = size * (0.15 + random() * 0.25);
          ctx.beginPath();
          ctx.moveTo(cx + Math.cos(angle) * 6, cy + Math.sin(angle) * 6);
          ctx.lineTo(cx + Math.cos(angle) * len, cy + Math.sin(angle) * len);
          ctx.stroke();
        }
        // 小碎片
        for (let i = 0; i < 12; i += 1) {
          const angle = random() * Math.PI * 2;
          const dist = size * (0.1 + random() * 0.35);
          const s = 2 + random() * 4;
          ctx.fillStyle = `rgba(80,75,65,${0.3 + random() * 0.4})`;
          ctx.fillRect(cx + Math.cos(angle) * dist - s / 2, cy + Math.sin(angle) * dist - s / 2, s, s);
        }
        break;
      }
      case "wood": {
        // 木纹撕裂
        ctx.fillStyle = "rgba(15,10,5,0.85)";
        ctx.beginPath();
        ctx.ellipse(cx, cy, size * 0.15, size * 0.22, random() * 0.6, 0, Math.PI * 2);
        ctx.fill();
        // 斜向木纤维
        ctx.strokeStyle = "rgba(30,20,10,0.55)";
        ctx.lineWidth = 1;
        for (let i = 0; i < 8; i += 1) {
          const y = cy - size * 0.3 + i * size * 0.08 + random() * 3;
          const xoff = random() * 6 - 3;
          ctx.beginPath();
          ctx.moveTo(cx - size * 0.4 + xoff, y);
          ctx.lineTo(cx + size * 0.4 + xoff, y + (random() - 0.5) * 4);
          ctx.stroke();
        }
        // 周围飞溅
        for (let i = 0; i < 8; i += 1) {
          const angle = random() * Math.PI * 2;
          const dist = size * (0.15 + random() * 0.3);
          ctx.fillStyle = `rgba(50,35,20,${0.3 + random() * 0.4})`;
          ctx.beginPath();
          ctx.arc(cx + Math.cos(angle) * dist, cy + Math.sin(angle) * dist, 1 + random() * 2, 0, Math.PI * 2);
          ctx.fill();
        }
        break;
      }
      case "metal": {
        // 金属灼烧 + 弹孔
        const grad = ctx.createRadialGradient(cx, cy, 2, cx, cy, size * 0.5);
        grad.addColorStop(0, "rgba(5,5,8,1)");
        grad.addColorStop(0.25, "rgba(20,15,12,0.9)");
        grad.addColorStop(0.5, "rgba(50,40,30,0.5)");
        grad.addColorStop(0.8, "rgba(100,80,50,0.2)");
        grad.addColorStop(1, "rgba(150,130,80,0)");
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(cx, cy, size * 0.5, 0, Math.PI * 2);
        ctx.fill();
        // 明亮火花残留
        for (let i = 0; i < 6; i += 1) {
          const angle = random() * Math.PI * 2;
          const dist = size * (0.1 + random() * 0.25);
          const r = 1 + random() * 2;
          ctx.fillStyle = `rgba(255,${180 + random() * 50},${80 + random() * 60},${0.5 + random() * 0.4})`;
          ctx.beginPath();
          ctx.arc(cx + Math.cos(angle) * dist, cy + Math.sin(angle) * dist, r, 0, Math.PI * 2);
          ctx.fill();
        }
        break;
      }
      case "grass": {
        // 泥土飞溅
        ctx.fillStyle = "rgba(30,25,15,0.8)";
        ctx.beginPath();
        ctx.arc(cx, cy, size * 0.12, 0, Math.PI * 2);
        ctx.fill();
        for (let i = 0; i < 15; i += 1) {
          const angle = random() * Math.PI * 2;
          const dist = size * (0.08 + random() * 0.3);
          ctx.fillStyle = `rgba(${60 + random() * 30},${45 + random() * 20},${25 + random() * 15},${0.5 + random() * 0.4})`;
          ctx.beginPath();
          ctx.arc(cx + Math.cos(angle) * dist, cy + Math.sin(angle) * dist, 1.5 + random() * 2.5, 0, Math.PI * 2);
          ctx.fill();
        }
        break;
      }
      case "fabric": {
        ctx.strokeStyle = "rgba(20,10,15,0.85)";
        ctx.lineWidth = 1.5;
        // 撕裂线
        const baseAngle = random() * Math.PI;
        ctx.beginPath();
        for (let step = 0; step <= 8; step += 1) {
          const t = step / 8;
          const px = cx + Math.cos(baseAngle) * (t - 0.5) * size * 0.7 + (random() - 0.5) * 4;
          const py = cy + Math.sin(baseAngle) * (t - 0.5) * size * 0.7 + (random() - 0.5) * 4;
          if (step === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
        }
        ctx.stroke();
        break;
      }
      case "plastic": {
        ctx.fillStyle = "rgba(15,12,18,0.8)";
        ctx.beginPath();
        ctx.arc(cx, cy, size * 0.1, 0, Math.PI * 2);
        ctx.fill();
        // 光滑边缘的熔融痕迹
        ctx.strokeStyle = "rgba(40,30,50,0.5)";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.arc(cx, cy, size * (0.12 + random() * 0.08), 0, Math.PI * 2);
        ctx.stroke();
        break;
      }
      case "stone": {
        const grad = ctx.createRadialGradient(cx, cy, 2, cx, cy, size * 0.45);
        grad.addColorStop(0, "rgba(18,16,14,0.9)");
        grad.addColorStop(0.5, "rgba(40,38,32,0.5)");
        grad.addColorStop(1, "rgba(70,65,55,0)");
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(cx, cy, size * 0.45, 0, Math.PI * 2);
        ctx.fill();
        // 锐利碎片
        for (let i = 0; i < 10; i += 1) {
          const angle = random() * Math.PI * 2;
          const dist = size * (0.12 + random() * 0.3);
          const px = cx + Math.cos(angle) * dist;
          const py = cy + Math.sin(angle) * dist;
          ctx.fillStyle = `rgba(${120 + random() * 40},${115 + random() * 30},${100 + random() * 25},${0.3 + random() * 0.4})`;
          ctx.beginPath();
          ctx.moveTo(px, py - 3);
          ctx.lineTo(px + 3, py + 2);
          ctx.lineTo(px - 2, py + 3);
          ctx.closePath();
          ctx.fill();
        }
        break;
      }
    }

    // 统一的弹孔核心：不规则的实心暗孔 + 一圈撞击环
    const coreRadius = DECAL_CORE_SCALE[surface] * size;
    ctx.fillStyle = "rgba(5,6,8,0.97)";
    ctx.beginPath();
    const coreSegments = 14;
    for (let i = 0; i <= coreSegments; i += 1) {
      const angle = (i / coreSegments) * Math.PI * 2;
      const radius = coreRadius * (0.78 + random() * 0.4);
      const px = cx + Math.cos(angle) * radius;
      const py = cy + Math.sin(angle) * radius;
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.closePath();
    ctx.fill();
    ctx.strokeStyle = DECAL_RIM_COLOR[surface];
    ctx.lineWidth = Math.max(1.5, size * 0.012);
    ctx.stroke();
  });
  return textureCache.get(key) ?? null;
}
