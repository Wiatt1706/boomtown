"use client";

/**
 * 植被系统 —— 写实向重做。
 *
 * 采用的实时渲染通用工程做法（与主流 3A 植被方案一致）：
 * - 草/野花用「alpha 裁剪的交叉卡片」：一张卡片承载十几片叶子、只占 2 个三角面。
 *   相比逐叶几何，轮廓更完整、四边形数更低，全部合进 InstancedMesh 后一次 draw call；
 * - 风场在顶点着色器完成：大尺度阵风（低频正弦）+ 高频叶片抖动，相位取实例世界坐标，
 *   邻近植株成片起伏而不是各自乱抖；顶点法线向上混合，避免卡片背光死黑；
 * - alpha 裁剪 + alpha-to-coverage（配合 MSAA）消除锯齿，比透明混合省一半带宽与排序；
 * - 远处实例在顶点阶段直接缩成 0，等于零成本 LOD，不需要 CPU 逐帧筛选；
 * - 树是「程序化分形枝干 + 叶簇卡片」：3 套骨架 × 每株随机朝向/倾斜/非均匀尺度/叶色实例化，
 *   保证没有两棵树角度与轮廓相同；树干/叶冠烘焙根深梢浅的顶点色；
 * - 树冠/灌木脚下叠一张接触阴影贴片，让植被真正「长在地上」。
 */

import { useFrame } from "@react-three/fiber";
import * as React from "react";
import { useEffect, useMemo, useRef } from "react";
import * as THREE from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import { TOWN_SQUARE, getBuildingBounds } from "@boomtown/world";
import { WIND_UNIFORM, createRng, scatterPoints } from "../procedural";

const HALF_WIDTH = TOWN_SQUARE.world.area.width / 2;
const HALF_DEPTH = TOWN_SQUARE.world.area.depth / 2;
const BUILDINGS = TOWN_SQUARE.world.buildings;

/* 地面铺装（与 procedural 里地表 shader 的 road/ring/plaza 掩码保持一致） */
const ROAD_HALF_WIDTH = 4.6;
const RING_RADIUS = 26;
const PLAZA_RADIUS = 14.3;

/** 需要由本模块接管的节目类型：game-scene 不再为它们渲染 GLB 道具。 */
export const PROCEDURAL_FOLIAGE_KINDS: ReadonlySet<string> = new Set([
  "tree",
  "bush",
  "flowers",
]);

/* ------------------------------------------------------------------ */
/* 纹理：全部程序化生成并缓存，零外部资源                              */
/* ------------------------------------------------------------------ */

const atlasCache = new Map<string, THREE.CanvasTexture | null>();

/**
 * 角色与植被的交互状态：CameraRig 每帧写入，植被 shader 直接读取。
 * 走普通对象而不是 React state —— 每帧都不触发任何 re-render。
 */
export const VEGETATION_STATE = {
  x: 0,
  z: 0,
  vx: 0,
  vz: 0,
  /** 推开半径倍率：Boss 体量大，推开的草丛范围更宽 */
  strength: 1,
};

/** (世界 x, 世界 z, 速度 x, 速度 z) */
const PLAYER_UNIFORM = { value: new THREE.Vector4(0, 0, 0, 0) };
const PUSH_UNIFORM = { value: 1 };

function makeAtlas(
  key: string,
  size: number,
  seed: number,
  draw: (ctx: CanvasRenderingContext2D, size: number, random: () => number) => void,
  bleed = false,
): THREE.CanvasTexture | null {
  const cached = atlasCache.get(key);
  if (cached !== undefined) return cached;
  if (typeof document === "undefined") return null;
  try {
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.clearRect(0, 0, size, size);
    draw(ctx, size, createRng(seed));
    // 把叶片颜色向透明像素外扩两格：mipmap 采样时边缘不会发黑，
    // 配合较低的 alphaTest 得到柔和的半透明轮廓。
    if (bleed) bleedAtlasColors(ctx, size);
    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.wrapS = THREE.ClampToEdgeWrapping;
    texture.wrapT = THREE.ClampToEdgeWrapping;
    texture.anisotropy = 8;
    texture.minFilter = THREE.LinearMipmapLinearFilter;
    texture.magFilter = THREE.LinearFilter;
    texture.needsUpdate = true;
    atlasCache.set(key, texture);
    return texture;
  } catch {
    atlasCache.set(key, null);
    return null;
  }
}

function bleedAtlasColors(ctx: CanvasRenderingContext2D, size: number): void {
  const image = ctx.getImageData(0, 0, size, size);
  const data = image.data;
  const at = (x: number, y: number) => (y * size + x) * 4;
  for (let pass = 0; pass < 2; pass += 1) {
    let painted = false;
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        const index = at(x, y);
        if (data[index + 3] !== 0) continue;
        let source = -1;
        for (let offsetY = -1; offsetY <= 1 && source < 0; offsetY += 1) {
          for (let offsetX = -1; offsetX <= 1; offsetX += 1) {
            const nx = x + offsetX;
            const ny = y + offsetY;
            if (nx < 0 || ny < 0 || nx >= size || ny >= size) continue;
            const neighbour = at(nx, ny);
            if (data[neighbour + 3] !== 0) {
              source = neighbour;
              break;
            }
          }
        }
        if (source < 0) continue;
        data[index] = data[source]!;
        data[index + 1] = data[source + 1]!;
        data[index + 2] = data[source + 2]!;
        data[index + 3] = 2;
        painted = true;
      }
    }
    // 上一轮一个像素都没画到说明已经扩完，提前结束
    if (!painted) break;
  }
  ctx.putImageData(image, 0, 0);
}

/** 草色：根部冷绿、中段饱和嫩绿、梢部只到暖黄绿，不能过白否则逆光会糊成一片白点。 */
const GRASS_PALETTES = [
  { root: "#3a4d26", mid: "#5b7830", tip: "#8b9f4a" },
  { root: "#3d5229", mid: "#628036", tip: "#93a758" },
  { root: "#374925", mid: "#57742e", tip: "#86993f" },
  { root: "#40562b", mid: "#67853a", tip: "#97aa55" },
] as const;

function drawGrassBlade(
  ctx: CanvasRenderingContext2D,
  x: number,
  baseY: number,
  width: number,
  height: number,
  lean: number,
  root: string,
  mid: string,
  tip: string,
): void {
  const gradient = ctx.createLinearGradient(x, baseY, x + lean, baseY - height);
  gradient.addColorStop(0, root);
  gradient.addColorStop(0.55, mid);
  gradient.addColorStop(1, tip);
  ctx.fillStyle = gradient;
  ctx.beginPath();
  ctx.moveTo(x - width, baseY);
  ctx.quadraticCurveTo(
    x - width * 0.45 + lean * 0.3,
    baseY - height * 0.6,
    x + lean,
    baseY - height,
  );
  ctx.quadraticCurveTo(
    x + width * 0.45 + lean * 0.3,
    baseY - height * 0.6,
    x + width,
    baseY,
  );
  ctx.closePath();
  ctx.fill();
  // 中脉高光：掠射光下草叶不是一整块平色（保持极轻，避免塑料感）
  ctx.strokeStyle = "rgba(255,255,255,0.1)";
  ctx.lineWidth = 0.7;
  ctx.beginPath();
  ctx.moveTo(x, baseY - 2);
  ctx.quadraticCurveTo(x + lean * 0.3, baseY - height * 0.55, x + lean, baseY - height + 1);
  ctx.stroke();
}

function paintGrassAtlas(
  ctx: CanvasRenderingContext2D,
  size: number,
  random: () => number,
): void {
  const cell = size / 2;
  for (let variant = 0; variant < 4; variant += 1) {
    const ox = (variant % 2) * cell;
    const oy = Math.floor(variant / 2) * cell;
    const palette = GRASS_PALETTES[variant]!;
    const centerX = ox + cell * 0.5;
    const baseY = oy + cell - 8;
    const blades = 44 + Math.floor(random() * 14);
    for (let index = 0; index < blades; index += 1) {
      const depth = index / blades;
      const x = centerX + (random() - 0.5) * cell * 0.66;
      const height = cell * (0.42 + random() * 0.5);
      const lean = (random() - 0.5) * cell * 0.58;
      // 纤细叶片：0.9~2.2px，远看是成片的丝线而不是色块
      const width = 0.9 + random() * 1.3;
      const dry = random() > 0.92;
      ctx.globalAlpha = 0.58 + depth * 0.34;
      drawGrassBlade(
        ctx,
        x,
        baseY,
        width,
        height,
        lean,
        palette.root,
        dry ? "#938550" : palette.mid,
        dry ? "#d2c185" : palette.tip,
      );
    }
    ctx.globalAlpha = 1;
    // 两三根风干草穗，给草簇一个自然收梢
    for (let index = 0; index < 3; index += 1) {
      const x = centerX + (random() - 0.5) * cell * 0.4;
      const height = cell * (0.62 + random() * 0.26);
      const tipX = x + (random() - 0.5) * 42;
      ctx.strokeStyle = "rgba(156,143,96,0.85)";
      ctx.lineWidth = 1.0;
      ctx.beginPath();
      ctx.moveTo(x, baseY);
      ctx.quadraticCurveTo(x + 10, baseY - height * 0.6, tipX, baseY - height);
      ctx.stroke();
      ctx.fillStyle = "#cbbd88";
      ctx.beginPath();
      ctx.ellipse(tipX, baseY - height, 3, 6.5, 0.35, 0, Math.PI * 2);
      ctx.fill();
    }
  }
}

function grassAtlasTexture(): THREE.CanvasTexture | null {
  return makeAtlas("foliage-grass", 512, 401, paintGrassAtlas, true);
}

/* ---------- 野花 ---------- */

function drawStem(
  ctx: CanvasRenderingContext2D,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  color: string,
  width = 2.6,
): void {
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.quadraticCurveTo((x1 + x2) / 2 + (x2 - x1) * 0.22, (y1 + y2) * 0.55, x2, y2);
  ctx.stroke();
}

function drawLeafBlob(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  length: number,
  width: number,
  angle: number,
  base: string,
  tip: string,
): void {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(angle);
  const gradient = ctx.createLinearGradient(0, 0, 0, -length);
  gradient.addColorStop(0, base);
  gradient.addColorStop(1, tip);
  ctx.fillStyle = gradient;
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.quadraticCurveTo(width, -length * 0.45, 0, -length);
  ctx.quadraticCurveTo(-width, -length * 0.45, 0, 0);
  ctx.fill();
  ctx.restore();
}

function drawDaisy(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  radius: number,
  random: () => number,
): void {
  ctx.fillStyle = "#f6f3e4";
  const petals = 9 + Math.floor(random() * 4);
  for (let index = 0; index < petals; index += 1) {
    const angle = (index / petals) * Math.PI * 2;
    ctx.beginPath();
    ctx.ellipse(
      x + Math.cos(angle) * radius * 0.58,
      y + Math.sin(angle) * radius * 0.58,
      radius * 0.5,
      radius * 0.22,
      angle,
      0,
      Math.PI * 2,
    );
    ctx.fill();
  }
  ctx.fillStyle = "#e3b23c";
  ctx.beginPath();
  ctx.arc(x, y, radius * 0.32, 0, Math.PI * 2);
  ctx.fill();
}

function drawPoppy(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  radius: number,
): void {
  ctx.fillStyle = "#df5340";
  for (let index = 0; index < 4; index += 1) {
    const angle = (index / 4) * Math.PI * 2 + 0.4;
    ctx.beginPath();
    ctx.ellipse(
      x + Math.cos(angle) * radius * 0.42,
      y + Math.sin(angle) * radius * 0.42,
      radius * 0.62,
      radius * 0.5,
      angle,
      0,
      Math.PI * 2,
    );
    ctx.fill();
  }
  ctx.fillStyle = "#2f241d";
  ctx.beginPath();
  ctx.arc(x, y, radius * 0.24, 0, Math.PI * 2);
  ctx.fill();
}

function drawLavenderSpike(
  ctx: CanvasRenderingContext2D,
  x: number,
  topY: number,
  bottomY: number,
  random: () => number,
): void {
  for (let index = 0; index < 12; index += 1) {
    const t = index / 12;
    const py = bottomY + (topY - bottomY) * t;
    const spread = 7 * (1 - t * 0.55);
    const shade = index % 3;
    ctx.fillStyle = shade === 0 ? "#b39bdd" : shade === 1 ? "#a288cf" : "#c4aee6";
    ctx.beginPath();
    ctx.ellipse(
      x + (random() - 0.5) * spread,
      py,
      5.4,
      4,
      random() * 0.8,
      0,
      Math.PI * 2,
    );
    ctx.fill();
  }
}

function paintFlowerAtlas(
  ctx: CanvasRenderingContext2D,
  size: number,
  random: () => number,
): void {
  const cell = size / 2;
  const stem = "#5c7436";
  for (let variant = 0; variant < 4; variant += 1) {
    const ox = (variant % 2) * cell;
    const oy = Math.floor(variant / 2) * cell;
    const baseY = oy + cell - 8;
    const baseX = ox + cell * 0.5;

    if (variant === 0 || variant === 3) {
      // 雏菊 / 毛茛：细茎 + 小圆花
      const heads = [
        { x: baseX - 26, y: oy + cell * 0.34 },
        { x: baseX + 12, y: oy + cell * 0.22 },
        { x: baseX + 44, y: oy + cell * 0.4 },
      ];
      for (const head of heads) {
        drawStem(ctx, baseX + (random() - 0.5) * 16, baseY, head.x, head.y, stem);
        drawLeafBlob(ctx, head.x - 4, baseY - 30, 30, 8, -0.9, "#4f6a31", "#7d9448");
      }
      for (const head of heads) {
        if (variant === 0) drawDaisy(ctx, head.x, head.y, 19 + random() * 5, random);
        else {
          ctx.fillStyle = "#f0ca56";
          for (let index = 0; index < 5; index += 1) {
            const angle = (index / 5) * Math.PI * 2;
            ctx.beginPath();
            ctx.ellipse(
              head.x + Math.cos(angle) * 8,
              head.y + Math.sin(angle) * 8,
              8,
              5.5,
              angle,
              0,
              Math.PI * 2,
            );
            ctx.fill();
          }
          ctx.fillStyle = "#c9892f";
          ctx.beginPath();
          ctx.arc(head.x, head.y, 4, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    } else if (variant === 1) {
      // 虞美人：低矮大花
      const heads = [
        { x: baseX - 22, y: oy + cell * 0.42 },
        { x: baseX + 30, y: oy + cell * 0.3 },
      ];
      for (const head of heads) {
        drawStem(ctx, baseX + (random() - 0.5) * 20, baseY, head.x, head.y, "#5a7033", 3);
        drawLeafBlob(ctx, head.x - 10, baseY - 34, 34, 9, -1.1, "#4a622d", "#748b43");
      }
      for (const head of heads) drawPoppy(ctx, head.x, head.y, 22 + random() * 5);
    } else {
      // 薰衣草：一丛穗状花
      for (let spike = 0; spike < 4; spike += 1) {
        const x = baseX + (spike - 1.5) * 34 + (random() - 0.5) * 8;
        const topY = oy + cell * (0.12 + random() * 0.16);
        drawStem(ctx, baseX + (spike - 1.5) * 12, baseY, x, topY + 26, stem, 2.2);
        drawLavenderSpike(ctx, x, topY, topY + 40, random);
      }
    }
  }
}

function flowerAtlasTexture(): THREE.CanvasTexture | null {
  return makeAtlas("foliage-flower", 512, 419, paintFlowerAtlas, true);
}

/* ---------- 树叶簇 ---------- */

/**
 * 叶簇图集保持「近中性」的明度信息（不是绿色），
 * 色相由顶点色/实例色决定——同一张图能长成橄榄绿、深绿灌木或粉色花丛，
 * 也避免「彩色贴图 × 彩色顶点色」双重相乘导致叶冠发黑。
 */
const LEAF_PALETTES = [
  { base: "#c8cdbd", tip: "#f2f4e8", vein: "#ffffff" },
  { base: "#c1c7b5", tip: "#eaeee0", vein: "#f8f9f1" },
  { base: "#cdd1c1", tip: "#f5f6ec", vein: "#ffffff" },
  { base: "#c4c9b7", tip: "#edf0e1", vein: "#fbfbf4" },
] as const;

function paintLeafAtlas(
  ctx: CanvasRenderingContext2D,
  size: number,
  random: () => number,
): void {
  const cell = size / 2;
  for (let variant = 0; variant < 4; variant += 1) {
    const ox = (variant % 2) * cell;
    const oy = Math.floor(variant / 2) * cell;
    const palette = LEAF_PALETTES[variant]!;
    const baseX = ox + cell * 0.5;
    const baseY = oy + cell - 8;
    const tipX = baseX + (random() - 0.5) * cell * 0.22;
    const tipY = oy + 14;
    ctx.strokeStyle = "#cfd0be";
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    ctx.moveTo(baseX, baseY);
    ctx.quadraticCurveTo(baseX - 12, (baseY + tipY) * 0.5, tipX, tipY);
    ctx.stroke();

    const leaves = 10 + Math.floor(random() * 4);
    for (let index = 0; index < leaves; index += 1) {
      const t = (index + 0.5) / leaves;
      const curve = Math.sin(t * Math.PI) * 16;
      const px = baseX + (tipX - baseX) * t + curve;
      const py = baseY + (tipY - baseY) * t;
      const angle = -Math.PI / 2 + (index % 2 === 0 ? 0.85 : -0.85) + (random() - 0.5) * 0.5;
      const length = 24 + random() * 18;
      const width = 8 + random() * 6;
      drawLeafBlob(
        ctx,
        px,
        py,
        length,
        width,
        angle,
        palette.base,
        palette.tip,
      );
      // 叶脉
      ctx.save();
      ctx.translate(px, py);
      ctx.rotate(angle);
      ctx.strokeStyle = palette.vein;
      ctx.globalAlpha = 0.45;
      ctx.lineWidth = 0.9;
      ctx.beginPath();
      ctx.moveTo(0, -2);
      ctx.lineTo(0, -length * 0.82);
      ctx.stroke();
      ctx.globalAlpha = 1;
      ctx.restore();
    }
    // 顶端嫩芽
    ctx.fillStyle = palette.tip;
    ctx.beginPath();
    ctx.ellipse(tipX, tipY + 4, 4, 8, -0.1, 0, Math.PI * 2);
    ctx.fill();
  }
}

function leafAtlasTexture(): THREE.CanvasTexture | null {
  return makeAtlas("foliage-leaf", 512, 617, paintLeafAtlas, true);
}

/* ---------- 蕨类：丛林感的关键中层植被 ---------- */

const FERN_PALETTES = [
  { base: "#b6bda2", tip: "#e8ecd8", rib: "#d4d8c4" },
  { base: "#bcc2a8", tip: "#eef0df", rib: "#dde0cc" },
  { base: "#afb89c", tip: "#e2e7d1", rib: "#cfd4bd" },
  { base: "#c0c5ad", tip: "#f1f2e4", rib: "#e0e2d1" },
] as const;

/** 单株蕨叶：一根拱形叶轴 + 两列由大到小的羽片。 */
function paintFernAtlas(
  ctx: CanvasRenderingContext2D,
  size: number,
  random: () => number,
): void {
  const cell = size / 2;
  for (let variant = 0; variant < 4; variant += 1) {
    const ox = (variant % 2) * cell;
    const oy = Math.floor(variant / 2) * cell;
    const palette = FERN_PALETTES[variant]!;
    const baseX = ox + cell * 0.5;
    const baseY = oy + cell - 6;
    const tipX = baseX + (random() - 0.5) * cell * 0.18;
    const tipY = oy + 12;
    const controlX = baseX + (tipX - baseX) * 0.5 + cell * 0.1;
    const controlY = (baseY + tipY) * 0.5;

    ctx.strokeStyle = palette.rib;
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.moveTo(baseX, baseY);
    ctx.quadraticCurveTo(controlX, controlY, tipX, tipY);
    ctx.stroke();

    const pairs = 15 + Math.floor(random() * 5);
    for (let index = 0; index < pairs; index += 1) {
      const t = 0.05 + (index / (pairs - 1)) * 0.9;
      const s = 1 - t;
      const px = s * s * baseX + 2 * s * t * controlX + t * t * tipX;
      const py = s * s * baseY + 2 * s * t * controlY + t * t * tipY;
      const length = cell * (0.07 + 0.15 * (1 - t)) * (0.78 + random() * 0.3);
      const width = Math.max(2.2, length * 0.18);
      const spread = 0.85 + random() * 0.25;
      drawLeafBlob(ctx, px, py, length, width, spread, palette.base, palette.tip);
      drawLeafBlob(ctx, px, py, length, width, -spread, palette.base, palette.tip);
    }
  }
}

function fernAtlasTexture(): THREE.CanvasTexture | null {
  return makeAtlas("foliage-fern", 512, 907, paintFernAtlas, true);
}

/* ---------- 远景林带（impostor 贴图） ---------- */

/**
 * 整棵树的预处理贴图：树干 + 多团柔和树冠。
 * 远景只画 2 张交叉面片，视线里却是完整的树冠轮廓 —— 这就是
 * 独立游戏常用的 impostor / billboard LOD：用一张图换掉几千个三角面。
 */
function paintForestTreeAtlas(
  ctx: CanvasRenderingContext2D,
  size: number,
  random: () => number,
): void {
  const cell = size / 2;
  for (let variant = 0; variant < 4; variant += 1) {
    const ox = (variant % 2) * cell;
    const oy = Math.floor(variant / 2) * cell;
    const centerX = ox + cell * 0.5;
    const baseY = oy + cell - 3;
    const trunkHeight = cell * (0.3 + random() * 0.1);
    const trunkTop = baseY - trunkHeight;

    // 主干 + 两根分叉，让树冠不是「插在棍子上」
    ctx.strokeStyle = "#4a4433";
    ctx.fillStyle = "#4a4433";
    ctx.beginPath();
    ctx.moveTo(centerX - cell * 0.032, baseY);
    ctx.lineTo(centerX - cell * 0.014, trunkTop);
    ctx.lineTo(centerX + cell * 0.014, trunkTop);
    ctx.lineTo(centerX + cell * 0.032, baseY);
    ctx.closePath();
    ctx.fill();
    ctx.lineWidth = cell * 0.012;
    for (let branch = 0; branch < 3; branch += 1) {
      const angle = -Math.PI / 2 + (branch - 1) * 0.72 + (random() - 0.5) * 0.3;
      ctx.beginPath();
      ctx.moveTo(centerX, trunkTop + cell * 0.02);
      ctx.quadraticCurveTo(
        centerX + Math.cos(angle) * cell * 0.1,
        trunkTop + Math.sin(angle) * cell * 0.12,
        centerX + Math.cos(angle) * cell * 0.19,
        trunkTop + Math.sin(angle) * cell * 0.22,
      );
      ctx.stroke();
    }

    // 树冠：3~4 个互相重叠的团块，形成有起伏的阔叶轮廓
    const canopyY = trunkTop - cell * 0.03;
    const spreadX = cell * (0.35 + random() * 0.06);
    const spreadY = cell * (0.29 + random() * 0.05);
    const lobes = 3 + Math.floor(random() * 2);
    for (let lobe = 0; lobe < lobes; lobe += 1) {
      const lobeX = centerX + (random() - 0.5) * spreadX * 0.95;
      const lobeY = canopyY + (random() - 0.5) * spreadY * 0.7;
      const lobeRadius = cell * (0.14 + random() * 0.06);
      const blobs = 26 + Math.floor(random() * 14);
      for (let index = 0; index < blobs; index += 1) {
        const angle = random() * Math.PI * 2;
        const distance = Math.sqrt(random()) * lobeRadius;
        const x = lobeX + Math.cos(angle) * distance;
        const y = lobeY + Math.sin(angle) * distance * 0.86;
        const radius = cell * (0.04 + random() * 0.035);
        // 右侧（受光面）更亮，左侧压暗，整片林子在逆光/侧光下都有体积
        const sunSide = Math.min(1, Math.max(0, (x - centerX) / spreadX + 0.5));
        const shade = 0.2 + random() * 0.16 + sunSide * 0.26;
        const gradient = ctx.createRadialGradient(x, y, 0, x, y, radius);
        gradient.addColorStop(
          0,
          `rgba(${Math.round(70 + 70 * shade)}, ${Math.round(96 + 78 * shade)}, ${Math.round(52 + 52 * shade)}, 1)`,
        );
        gradient.addColorStop(
          0.7,
          `rgba(${Math.round(58 + 58 * shade)}, ${Math.round(84 + 64 * shade)}, ${Math.round(44 + 44 * shade)}, 0.8)`,
        );
        gradient.addColorStop(1, "rgba(64,88,50,0)");
        ctx.fillStyle = gradient;
        ctx.beginPath();
        ctx.arc(x, y, radius, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // 树冠底部压暗，让树「坐」在雾里而不是浮着
    const bottomShade = ctx.createLinearGradient(
      0,
      canopyY + spreadY * 0.35,
      0,
      canopyY + spreadY * 0.95,
    );
    bottomShade.addColorStop(0, "rgba(28,38,24,0)");
    bottomShade.addColorStop(1, "rgba(28,38,24,0.6)");
    ctx.fillStyle = bottomShade;
    ctx.fillRect(ox, canopyY + spreadY * 0.35, cell, spreadY * 0.6);
  }
}

function forestTreeAtlasTexture(): THREE.CanvasTexture | null {
  return makeAtlas("foliage-forest-tree", 512, 1201, paintForestTreeAtlas, true);
}

/* ---------- 树皮 / 接触阴影 ---------- */

function paintBark(
  ctx: CanvasRenderingContext2D,
  size: number,
  random: () => number,
): void {
  ctx.fillStyle = "#f2efe7";
  ctx.fillRect(0, 0, size, size);
  // 竖向纤维：明暗交替，做近白乘算贴图，保留顶点色树皮色相
  for (let index = 0; index < 340; index += 1) {
    const x = random() * size;
    const width = 1 + random() * 4;
    const dark = random() > 0.42;
    ctx.strokeStyle = dark
      ? `rgba(86,68,48,${0.06 + random() * 0.16})`
      : `rgba(255,246,226,${0.08 + random() * 0.2})`;
    ctx.lineWidth = width;
    ctx.beginPath();
    const wobble = (random() - 0.5) * 12;
    ctx.moveTo(x, 0);
    ctx.bezierCurveTo(x + wobble, size * 0.33, x - wobble, size * 0.66, x + wobble * 0.5, size);
    ctx.stroke();
  }
  // 树瘤与横向裂口
  for (let index = 0; index < 26; index += 1) {
    const x = random() * size;
    const y = random() * size;
    ctx.fillStyle = `rgba(70,54,38,${0.12 + random() * 0.16})`;
    ctx.beginPath();
    ctx.ellipse(x, y, 3 + random() * 9, 2 + random() * 5, random() * Math.PI, 0, Math.PI * 2);
    ctx.fill();
  }
}

function barkTexture(): THREE.CanvasTexture | null {
  return makeAtlas("foliage-bark", 256, 733, paintBark);
}

function paintContactShadow(
  ctx: CanvasRenderingContext2D,
  size: number,
  random: () => number,
): void {
  const draw = (x: number, y: number, radius: number, alpha: number) => {
    const gradient = ctx.createRadialGradient(x, y, 0, x, y, radius);
    gradient.addColorStop(0, `rgba(255,255,255,${alpha})`);
    gradient.addColorStop(0.5, `rgba(255,255,255,${alpha * 0.62})`);
    gradient.addColorStop(0.8, `rgba(255,255,255,${alpha * 0.2})`);
    gradient.addColorStop(1, "rgba(255,255,255,0)");
    ctx.fillStyle = gradient;
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.fill();
  };
  draw(size / 2, size / 2, size * 0.48, 0.92);
  // 不规则外缘，避免一眼看出是完美圆形
  for (let index = 0; index < 7; index += 1) {
    const angle = random() * Math.PI * 2;
    const distance = size * (0.16 + random() * 0.16);
    draw(
      size / 2 + Math.cos(angle) * distance,
      size / 2 + Math.sin(angle) * distance,
      size * (0.16 + random() * 0.12),
      0.1 + random() * 0.16,
    );
  }
}

function contactShadowTexture(): THREE.CanvasTexture | null {
  return makeAtlas("foliage-contact", 256, 811, paintContactShadow);
}

/* ------------------------------------------------------------------ */
/* 撒点                                                                */
/* ------------------------------------------------------------------ */

interface FoliagePoint {
  x: number;
  y: number;
  z: number;
  scaleX: number;
  scaleY: number;
  scaleZ: number;
  yaw: number;
  leanX: number;
  leanZ: number;
  /** 接触阴影半径（0 = 不投影） */
  shadow: number;
  tint?: THREE.Color;
}

interface ScatterOptions {
  plaza: boolean;
  road: boolean;
  margin?: number;
  /** 树木周围的禁植半径；蕨类允许贴近树根形成林下植被 */
  treeRadius?: number;
  scaleMin: number;
  scaleMax: number;
  tint: (random: () => number) => THREE.Color;
}

/** 与地表 shader 同源的排除规则：广场、道路、建筑、已有道具附近不撒植被。 */
function isDecorBlocked(
  x: number,
  z: number,
  options: { plaza: boolean; road: boolean; margin?: number; treeRadius?: number },
): boolean {
  const margin = options.margin ?? 1.25;
  if (options.plaza && Math.hypot(x, z) < PLAZA_RADIUS) return true;
  if (options.road) {
    if (Math.abs(x) < ROAD_HALF_WIDTH || Math.abs(z) < ROAD_HALF_WIDTH) return true;
    if (Math.abs(Math.hypot(x, z) - RING_RADIUS) < 2.9) return true;
  }
  for (const building of BUILDINGS) {
    const bounds = getBuildingBounds(building);
    if (
      x > bounds.minX - margin &&
      x < bounds.maxX + margin &&
      z > bounds.minZ - margin &&
      z < bounds.maxZ + margin
    ) {
      return true;
    }
  }
  for (const prop of TOWN_SQUARE.world.props) {
    // 阳台花箱、壁灯等高位道具不占地面，别在楼下留出光秃的圆斑
    if (prop.position.y > 0.6) continue;
    const radius = prop.kind === "tree" ? (options.treeRadius ?? 2.4) : 2.0;
    if (Math.hypot(x - prop.position.x, z - prop.position.z) < radius) return true;
  }
  return false;
}

/** 成簇撒点：先选簇心，再在簇内散布，成片生长比均匀噪声自然得多。 */
function scatterClusters(
  seed: number,
  clusterCount: number,
  minPerCluster: number,
  maxPerCluster: number,
  options: ScatterOptions,
): FoliagePoint[] {
  const random = createRng(seed);
  const points: FoliagePoint[] = [];
  for (let cluster = 0; cluster < clusterCount; cluster += 1) {
    const centerX = (random() * 2 - 1) * (HALF_WIDTH - 3);
    const centerZ = (random() * 2 - 1) * (HALF_DEPTH - 3);
    const spread = 0.8 + random() * 1.9;
    const count = minPerCluster + Math.floor(random() * (maxPerCluster - minPerCluster + 1));
    for (let index = 0; index < count; index += 1) {
      const angle = random() * Math.PI * 2;
      const distance = Math.sqrt(random()) * spread;
      const x = centerX + Math.cos(angle) * distance;
      const z = centerZ + Math.sin(angle) * distance;
      if (Math.abs(x) > HALF_WIDTH - 1.5 || Math.abs(z) > HALF_DEPTH - 1.5) continue;
      if (isDecorBlocked(x, z, options)) continue;
      const scale = options.scaleMin + random() * (options.scaleMax - options.scaleMin);
      points.push({
        x,
        y: 0,
        z,
        scaleX: scale,
        scaleY: scale * (0.88 + random() * 0.3),
        scaleZ: scale,
        yaw: random() * Math.PI * 2,
        leanX: (random() - 0.5) * 0.12,
        leanZ: (random() - 0.5) * 0.12,
        shadow: 0,
        tint: options.tint(random),
      });
    }
  }
  return points;
}

const grassTint = (random: () => number): THREE.Color => {
  const shade = 0.9 + random() * 0.26;
  return new THREE.Color(shade * 1.02, shade * 1.06, shade * 0.82);
};

const flowerTint = (random: () => number): THREE.Color => {
  const shade = 0.92 + random() * 0.18;
  return new THREE.Color(shade, shade * 0.98, shade * 0.98);
};

/** 蕨叶图集是中性的，绿色完全由实例色给出，方便按光照/湿度做深浅变化。 */
const fernTint = (random: () => number): THREE.Color => {
  return new THREE.Color(
    0.56 + random() * 0.14,
    0.74 + random() * 0.16,
    0.44 + random() * 0.12,
  );
};

/* ------------------------------------------------------------------ */
/* 几何：卡片 / 草簇 / 花簇                                            */
/* ------------------------------------------------------------------ */

const ATLAS_INSET = 0.006;

interface CardOptions {
  cell: number;
  width: number;
  height: number;
  bend: number;
  segments: number;
  rootShade: number;
}

/** 单张植被卡片：2 段弯曲 + UV 指向图集单元 + 根深梢浅顶点色 + 风场权重。 */
function makeCard(options: CardOptions): THREE.BufferGeometry {
  const { cell, width, height, bend, segments, rootShade } = options;
  const positions: number[] = [];
  const uvs: number[] = [];
  const colors: number[] = [];
  const bends: number[] = [];
  const indices: number[] = [];
  const cellX = cell % 2;
  const cellY = Math.floor(cell / 2);
  const u0 = cellX * 0.5 + ATLAS_INSET;
  // CanvasTexture 默认 flipY：Canvas 顶行对应 UV 上半区
  const v0 = 1 - (cellY + 1) * 0.5 + ATLAS_INSET;
  const span = 0.5 - ATLAS_INSET * 2;
  for (let segment = 0; segment <= segments; segment += 1) {
    const t = segment / segments;
    const y = height * t;
    const z = bend * t * t;
    const half = width * 0.5 * (1 - t * 0.08);
    positions.push(-half, y, z, half, y, z);
    uvs.push(u0, v0 + t * span, u0 + span, v0 + t * span);
    const shade = rootShade + (1 - rootShade) * t;
    colors.push(shade, shade, shade, shade, shade, shade);
    bends.push(t, t);
    if (segment < segments) {
      const base = segment * 2;
      indices.push(base, base + 1, base + 2, base + 1, base + 3, base + 2);
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
  geometry.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
  geometry.setAttribute("aBend", new THREE.Float32BufferAttribute(bends, 1));
  geometry.setIndex(indices);
  return geometry;
}

function mergeCards(
  cards: THREE.BufferGeometry[],
  recomputeNormals = true,
): THREE.BufferGeometry {
  const merged = mergeGeometries(cards, false);
  for (const card of cards) card.dispose();
  if (!merged) {
    throw new Error("植被几何合并失败");
  }
  if (recomputeNormals) merged.computeVertexNormals();
  return merged;
}

function buildGrassClump(
  cells: readonly number[],
  seed: number,
  sizeScale: number,
): THREE.BufferGeometry {
  const random = createRng(seed);
  const cards = cells.map((cell, index) => {
    const card = makeCard({
      cell,
      width: (0.6 + random() * 0.4) * sizeScale,
      height: (0.3 + random() * 0.26) * sizeScale,
      bend: 0.07 + random() * 0.13,
      segments: 2,
      rootShade: 0.76,
    });
    card.rotateY((index / cells.length) * Math.PI * 2 + (random() - 0.5) * 0.8);
    card.translate((random() - 0.5) * 0.12, 0, (random() - 0.5) * 0.12);
    return card;
  });
  return mergeCards(cards);
}

/** 中远距离草垫：与近景同一套卡片，只放大尺寸、降低实例数，过渡时轮廓不会突变。 */
function buildGrassCarpet(seed: number): THREE.BufferGeometry {
  return buildGrassClump([0, 1, 2], seed, 1.15);
}

function buildFlowerClump(
  cells: readonly number[],
  seed: number,
  sizeScale: number,
): THREE.BufferGeometry {
  const random = createRng(seed);
  const cards = cells.map((cell, index) => {
    const card = makeCard({
      cell,
      width: (0.34 + random() * 0.12) * sizeScale,
      height: (0.42 + random() * 0.14) * sizeScale,
      bend: 0.02 + random() * 0.05,
      segments: 2,
      rootShade: 0.78,
    });
    card.rotateY((index / cells.length) * Math.PI * 2 + (random() - 0.5) * 0.9);
    card.translate((random() - 0.5) * 0.08, 0, (random() - 0.5) * 0.08);
    return card;
  });
  return mergeCards(cards);
}

function buildFernClump(seed: number): THREE.BufferGeometry {
  const random = createRng(seed);
  const fronds = 6;
  const cards: THREE.BufferGeometry[] = [];
  for (let index = 0; index < fronds; index += 1) {
    const card = makeCard({
      cell: Math.floor(random() * 4),
      width: 0.4 + random() * 0.2,
      height: 0.52 + random() * 0.3,
      bend: 0.14 + random() * 0.16,
      segments: 3,
      rootShade: 0.58,
    });
    // 先向外倾，再绕 Y 排布，六片叶自然张成莲座状
    card.rotateX(0.32 + random() * 0.3);
    card.rotateY((index / fronds) * Math.PI * 2 + (random() - 0.5) * 0.5);
    card.translate((random() - 0.5) * 0.12, 0, (random() - 0.5) * 0.12);
    cards.push(card);
  }
  return mergeCards(cards);
}

/** 远景树 LOD：两张交叉大卡片，共享一张烘焙树冠贴图。 */
function buildTreeBillboard(seed: number, cell: number): THREE.BufferGeometry {
  const random = createRng(seed);
  const cards = [0, 1].map((index) => {
    const card = makeCard({
      cell,
      width: 7.9,
      height: 12,
      bend: 0.1,
      segments: 2,
      rootShade: 0.7,
    });
    card.rotateY(index * Math.PI * 0.5 + (random() - 0.5) * 0.5);
    return card;
  });
  const merged = mergeCards(cards);
  // 稍微埋进地面，避免底部出现一条硬边
  merged.translate(0, -0.35, 0);
  return merged;
}

/* ------------------------------------------------------------------ */
/* 材质：风场注入                                                      */
/* ------------------------------------------------------------------ */

interface FoliageMaterialOptions {
  map: THREE.Texture | null;
  alphaTest: number;
  /** 顶部摆动幅度（米，aBend=1 时） */
  sway: number;
  /** 高频抖动占比 */
  flutter: number;
  /** 法线向上混合比例：让薄片在任意角度都不会背光死黑 */
  normalUp: number;
  /** 叶片透光强度：逆光时薄片透出暖色，是植被「活起来」的关键低成本细节 */
  translucency?: number;
  roughness?: number;
  fadeNear?: number;
  fadeFar?: number;
  /** 只在中远距离出现（草地上层的粗粒度 LOD 层，避免近处堆叠过draw） */
  fadeInNear?: number;
  fadeInFar?: number;
  doubleSide?: boolean;
}

function createFoliageMaterial(options: FoliageMaterialOptions): THREE.MeshStandardMaterial {
  const {
    map,
    alphaTest,
    sway,
    flutter,
    normalUp,
    translucency = 0,
    roughness = 0.9,
    fadeNear = 0,
    fadeFar = 0,
    fadeInNear = 0,
    fadeInFar = 0,
    doubleSide = true,
  } = options;
  const material = new THREE.MeshStandardMaterial({
    map: map ?? undefined,
    alphaTest,
    side: doubleSide ? THREE.DoubleSide : THREE.FrontSide,
    vertexColors: true,
    roughness,
    metalness: 0,
  });
  material.alphaToCoverage = true;

  const fadeLines: string[] = [];
  if (fadeFar > 0) {
    fadeLines.push(
      `float camDistance = distance(cameraPosition, vec3(iRoot.x, 0.0, iRoot.y));
       transformed *= 1.0 - smoothstep(${fadeNear.toFixed(1)}, ${fadeFar.toFixed(1)}, camDistance);`,
    );
  }
  if (fadeInFar > 0) {
    fadeLines.push(
      `float camDistanceIn = distance(cameraPosition, vec3(iRoot.x, 0.0, iRoot.y));
       transformed *= smoothstep(${fadeInNear.toFixed(1)}, ${fadeInFar.toFixed(1)}, camDistanceIn);`,
    );
  }
  const fadeBlock = fadeLines.length > 0 ? `#ifdef USE_INSTANCING\n${fadeLines.join("\n")}\n#endif` : "";

  material.onBeforeCompile = (shader) => {
    shader.uniforms.uWindTime = WIND_UNIFORM;
    shader.uniforms.uPlayer = PLAYER_UNIFORM;
    shader.uniforms.uPush = PUSH_UNIFORM;
    shader.vertexShader = shader.vertexShader
      .replace(
        "#include <common>",
        `#include <common>
        attribute float aBend;
        uniform float uWindTime;
        uniform vec4 uPlayer;
        uniform float uPush;`,
      )
      .replace(
        "#include <begin_vertex>",
        `#include <begin_vertex>
        #ifdef USE_INSTANCING
          vec2 iRoot = instanceMatrix[3].xz;
        #else
          vec2 iRoot = vec2(modelMatrix[3].x, modelMatrix[3].z);
        #endif
        // 慢速、大波长的阵风 + 一点常驻风压：草整体朝风向倾伏，
        // 像旷野之息那样成片缓慢起伏，而不是高频左右抖动。
        float windPhase = uWindTime * 0.85 + dot(iRoot, vec2(0.13, 0.10));
        float windGust = sin(windPhase) * 0.55 + sin(windPhase * 0.43 + 1.7) * 0.30;
        float windFlutter = sin(uWindTime * 3.2 + iRoot.x * 0.9 + position.y * 5.5 + position.x * 2.0);
        vec3 windWorld = vec3(0.40 + windGust * 0.62 + windFlutter * ${flutter.toFixed(3)}, 0.0,
                              0.18 + cos(windPhase * 0.81 + 0.6) * 0.32);

        // 角色交互：脚下草丛被推开（径向）+ 沿移动方向倾倒，
        // 让玩家穿过草地时能看到一条被踩开的路径。
        vec2 toPlayer = iRoot - uPlayer.xy;
        float playerDist = length(toPlayer);
        float pushMask = 1.0 - smoothstep(0.6 * uPush, 2.4 * uPush, playerDist);
        vec2 pushDir = playerDist > 0.001 ? toPlayer / playerDist : vec2(0.0);
        float velLen = length(uPlayer.zw);
        vec2 wakeDir = velLen > 0.05 ? uPlayer.zw / velLen : vec2(0.0);
        windWorld.xz += (pushDir * 0.85 + wakeDir * min(velLen, 4.0) * 0.26) * pushMask * pushMask * 1.5;

        float windBend = pow(aBend, 1.5) * ${sway.toFixed(3)};
        #ifdef USE_INSTANCING
          mat3 instRot = mat3(instanceMatrix);
          float instScale2 = max(0.0001, dot(instRot[0], instRot[0]));
          transformed += (transpose(instRot) * windWorld / instScale2) * windBend;
        #else
          transformed += windWorld * windBend;
        #endif
        ${fadeBlock}`,
      )
      .replace(
        "#include <beginnormal_vertex>",
        `#include <beginnormal_vertex>
        objectNormal = normalize(mix(objectNormal, vec3(0.0, 1.0, 0.0), ${normalUp.toFixed(2)}));`,
      );
    shader.fragmentShader = shader.fragmentShader
      // 抗闪烁：细草叶远距离 mip 后会一根根闪烁/消失。
      // 用屏幕空间导数把 alpha 裁剪做成软过渡，再由 alpha-to-coverage
      // 交给 MSAA 解析成覆盖率；同时随距离轻微抬高 alpha，让远草读成连续色块。
      .replace(
        "#include <alphatest_fragment>",
        `#ifdef USE_ALPHATEST
          float vegEdge = max(fwidth(diffuseColor.a) * 0.5, 0.003);
          diffuseColor.a = smoothstep(alphaTest - vegEdge, alphaTest + vegEdge * 1.2, diffuseColor.a);
          // 远处细叶 mip 后覆盖率下降，轻微抬高 alpha 补密；抬太多会发灰发白
          diffuseColor.a *= 1.0 + smoothstep(10.0, 32.0, length(vViewPosition)) * 0.32;
          diffuseColor.a = clamp(diffuseColor.a, 0.0, 1.0);
          if (diffuseColor.a < 0.02) discard;
        #endif`,
      );
    // 叶片透光：太阳在叶片背后时，薄片会透出暖色轮廓光。
    // 独立游戏里这一项比加面数更能「去塑料感」，且只是一个 dot + pow。
    if (translucency > 0) {
      shader.fragmentShader = shader.fragmentShader.replace(
        "#include <lights_fragment_end>",
        `#include <lights_fragment_end>
        vec3 sunDirView = normalize((viewMatrix * vec4(-0.4507, 0.8260, 0.3380, 0.0)).xyz);
        float backlight = max(-dot(normalize(vViewPosition), sunDirView), 0.0);
        reflectedLight.directDiffuse +=
          diffuseColor.rgb * vec3(1.0, 0.90, 0.72) * pow(backlight, 2.5) * ${translucency.toFixed(3)};`,
      );
    }
  };
  material.customProgramCacheKey = () =>
    `foliage-v4:${sway}:${flutter}:${normalUp}:${translucency}:${fadeNear}:${fadeFar}:${fadeInNear}:${fadeInFar}:${alphaTest}`;
  return material;
}

function setVertexColor(geometry: THREE.BufferGeometry, color: THREE.Color): void {
  const count = geometry.getAttribute("position").count;
  const colors = new Float32Array(count * 3);
  for (let index = 0; index < count; index += 1) {
    colors[index * 3] = color.r;
    colors[index * 3 + 1] = color.g;
    colors[index * 3 + 2] = color.b;
  }
  geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
}

/** 把整张 UV 重映射到 2×2 图集的某一格（CanvasTexture flipY 已考虑）。 */
function remapUvToCell(geometry: THREE.BufferGeometry, cell: number): void {
  const uv = geometry.getAttribute("uv") as THREE.BufferAttribute;
  const cellX = cell % 2;
  const cellY = Math.floor(cell / 2);
  const u0 = cellX * 0.5 + ATLAS_INSET;
  const v0 = 1 - (cellY + 1) * 0.5 + ATLAS_INSET;
  const span = 0.5 - ATLAS_INSET * 2;
  for (let index = 0; index < uv.count; index += 1) {
    uv.setXY(index, u0 + uv.getX(index) * span, v0 + uv.getY(index) * span);
  }
  uv.needsUpdate = true;
}

/** 风场权重：离地越高摆得越多，根部完全固定，树干不会被"拔起来"。 */
function setBendFromHeight(
  geometry: THREE.BufferGeometry,
  heightRef: number,
  maxBend: number,
): void {
  const position = geometry.getAttribute("position");
  const bends = new Float32Array(position.count);
  for (let index = 0; index < position.count; index += 1) {
    const t = Math.min(1, Math.max(0, position.getY(index) / heightRef));
    bends[index] = t * t * maxBend;
  }
  geometry.setAttribute("aBend", new THREE.BufferAttribute(bends, 1));
}

/** 叶片整片摆动：每张卡片的相位由实例世界坐标决定，振幅按卡片随机。 */
function setConstantBend(geometry: THREE.BufferGeometry, value: number): void {
  const count = geometry.getAttribute("position").count;
  const bends = new Float32Array(count).fill(value);
  geometry.setAttribute("aBend", new THREE.BufferAttribute(bends, 1));
}

function fillFoliageInstances(
  mesh: THREE.InstancedMesh | null,
  points: readonly FoliagePoint[],
  useTint: boolean,
): void {
  if (!mesh) return;
  const dummy = new THREE.Object3D();
  points.forEach((point, index) => {
    dummy.position.set(point.x, point.y, point.z);
    dummy.rotation.set(point.leanX, point.yaw, point.leanZ);
    dummy.scale.set(point.scaleX, point.scaleY, point.scaleZ);
    dummy.updateMatrix();
    mesh.setMatrixAt(index, dummy.matrix);
    if (useTint && point.tint) mesh.setColorAt(index, point.tint);
  });
  mesh.instanceMatrix.needsUpdate = true;
  if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
}

/* ------------------------------------------------------------------ */
/* 程序化树 / 灌木                                                      */
/* ------------------------------------------------------------------ */

interface TreeAsset {
  trunk: THREE.BufferGeometry;
  leaves: THREE.BufferGeometry;
}

const BARK_COLORS = ["#6d5c46", "#77664d", "#5f5140", "#82705a"] as const;
const SHRUB_LEAF_COLORS = ["#556b3b", "#617845", "#6b8250", "#4c6135"] as const;
const BLOSSOM_COLORS = ["#c4738f", "#d08aa1", "#b86787", "#dd9bb0"] as const;
const TREE_HEIGHT_REF = 6.5;

/** 程序化橄榄树：分形枝干 + 叶簇卡片，每套骨架都是一个独立变体。 */
function buildTree(seed: number): TreeAsset {
  const random = createRng(seed);
  const trunkParts: THREE.BufferGeometry[] = [];
  const leafParts: THREE.BufferGeometry[] = [];
  const up = new THREE.Vector3(0, 1, 0);
  const color = new THREE.Color();

  const addSegment = (from: THREE.Vector3, to: THREE.Vector3, rFrom: number, rTo: number) => {
    const direction = to.clone().sub(from);
    const length = direction.length();
    if (length < 0.02) return;
    direction.normalize();
    const geometry = new THREE.CylinderGeometry(rTo, rFrom, length, 6, 1, true);
    geometry.translate(0, length / 2, 0);
    geometry.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(up, direction));
    geometry.translate(from.x, from.y, from.z);
    color.set(BARK_COLORS[Math.floor(random() * BARK_COLORS.length)]!);
    setVertexColor(geometry, color);
    setBendFromHeight(geometry, TREE_HEIGHT_REF, 0.5);
    trunkParts.push(geometry);
  };

  const pushLeaf = (anchor: THREE.Vector3, spread: number) => {
    // 一张卡片 = 图集里的一簇叶片，因此尺寸要接近「一捧叶子」而不是单片叶
    const size = 0.72 + random() * 0.62;
    const geometry = new THREE.PlaneGeometry(size, size * (0.86 + random() * 0.3), 1, 1);
    remapUvToCell(geometry, Math.floor(random() * 4));
    // 顶点色只保留中性明暗，色相完全交给每棵树的实例色：
    // 同一套模型可以瞬间从橄榄绿变成粉紫，无需换模型。
    const brightness = 0.72 + random() * 0.28;
    color.setRGB(brightness * 0.98, brightness, brightness * 0.9);
    setVertexColor(geometry, color);
    geometry.applyQuaternion(
      new THREE.Quaternion().setFromEuler(
        new THREE.Euler(random() * Math.PI * 2, random() * Math.PI * 2, random() * Math.PI * 2),
      ),
    );
    const direction = new THREE.Vector3(
      random() - 0.5,
      (random() - 0.2) * 1.2,
      random() - 0.5,
    ).normalize();
    const position = anchor
      .clone()
      .addScaledVector(direction, spread * (0.2 + Math.sqrt(random()) * 0.9));
    position.y += (random() - 0.25) * spread * 0.45;
    geometry.translate(position.x, position.y, position.z);
    setConstantBend(geometry, 0.6 + random() * 0.4);
    leafParts.push(geometry);
  };

  const grow = (
    from: THREE.Vector3,
    direction: THREE.Vector3,
    length: number,
    radius: number,
    depth: number,
  ) => {
    const mid = from.clone().addScaledVector(direction, length * 0.55);
    mid.x += (random() - 0.5) * 0.2;
    mid.z += (random() - 0.5) * 0.2;
    const end = mid.clone().addScaledVector(direction, length * 0.45);
    end.x += (random() - 0.5) * 0.18;
    end.z += (random() - 0.5) * 0.18;
    addSegment(from, mid, radius, radius * 0.82);
    addSegment(mid, end, radius * 0.82, radius * (depth === 0 ? 0.35 : 0.68));

    if (depth === 0) {
      const leafCount = 13 + Math.floor(random() * 8);
      for (let index = 0; index < leafCount; index += 1) pushLeaf(end, 1.05);
      return;
    }
    const clump = 5 + Math.floor(random() * 5);
    for (let index = 0; index < clump; index += 1) {
      pushLeaf(mid.clone().lerp(end, 0.25 + random() * 0.7), 0.72);
    }
    const branches = depth === 2 ? 3 : 2;
    for (let index = 0; index < branches; index += 1) {
      const axis = new THREE.Vector3(
        random() - 0.5,
        random() - 0.5,
        random() - 0.5,
      ).normalize();
      const child = direction.clone().applyAxisAngle(axis, 0.35 + random() * 0.5);
      child.y = Math.max(child.y, 0.2);
      child.normalize();
      grow(
        end,
        child,
        length * (0.55 + random() * 0.22),
        radius * (0.5 + random() * 0.14),
        depth - 1,
      );
    }
  };

  const leaders = 3;
  for (let index = 0; index < leaders; index += 1) {
    const angle = (index / leaders) * Math.PI * 2 + random() * 0.8;
    const direction = new THREE.Vector3(
      Math.cos(angle) * 0.24,
      1,
      Math.sin(angle) * 0.24,
    ).normalize();
    grow(
      new THREE.Vector3(0, 0, 0),
      direction,
      2.4 + random() * 0.8,
      0.2 + random() * 0.06,
      2,
    );
  }

  return {
    trunk: mergeCards(trunkParts, false),
    leaves: mergeCards(leafParts),
  };
}

/** 程序化灌木：细枝 + 椭球叶团；flowering 变体混入花青/粉色叶色。 */
function buildShrub(seed: number, flowering: boolean): TreeAsset {
  const random = createRng(seed);
  const stems: THREE.BufferGeometry[] = [];
  const leaves: THREE.BufferGeometry[] = [];
  const up = new THREE.Vector3(0, 1, 0);
  const color = new THREE.Color();

  const addStem = (from: THREE.Vector3, to: THREE.Vector3, radius: number) => {
    const direction = to.clone().sub(from);
    const length = direction.length();
    if (length < 0.02) return;
    direction.normalize();
    const geometry = new THREE.CylinderGeometry(radius * 0.45, radius, length, 5, 1, true);
    geometry.translate(0, length / 2, 0);
    geometry.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(up, direction));
    geometry.translate(from.x, from.y, from.z);
    color.set("#6f6446");
    setVertexColor(geometry, color);
    setBendFromHeight(geometry, 1, 0.4);
    stems.push(geometry);
  };

  const stemCount = 7 + Math.floor(random() * 3);
  for (let index = 0; index < stemCount; index += 1) {
    const angle = (index / stemCount) * Math.PI * 2 + random() * 0.6;
    const length = 0.45 + random() * 0.35;
    const end = new THREE.Vector3(
      Math.cos(angle) * length * 0.55,
      length,
      Math.sin(angle) * length * 0.55,
    );
    addStem(new THREE.Vector3(0, 0, 0), end, 0.016 + random() * 0.01);
  }

  const leafCount = 110 + Math.floor(random() * 40);
  for (let index = 0; index < leafCount; index += 1) {
    const size = 0.34 + random() * 0.24;
    const geometry = new THREE.PlaneGeometry(size, size, 1, 1);
    remapUvToCell(geometry, Math.floor(random() * 4));
    const blossom = flowering && random() < 0.34;
    color.set(
      blossom
        ? BLOSSOM_COLORS[Math.floor(random() * BLOSSOM_COLORS.length)]!
        : SHRUB_LEAF_COLORS[Math.floor(random() * SHRUB_LEAF_COLORS.length)]!,
    );
    color.offsetHSL((random() - 0.5) * 0.03, (random() - 0.5) * 0.06, (random() - 0.5) * 0.1);
    setVertexColor(geometry, color);
    geometry.applyQuaternion(
      new THREE.Quaternion().setFromEuler(
        new THREE.Euler(random() * Math.PI * 2, random() * Math.PI * 2, random() * Math.PI * 2),
      ),
    );
    const angle = random() * Math.PI * 2;
    const height = 0.15 + random() * 0.78;
    const radius = Math.sqrt(random()) * (0.68 - Math.abs(height - 0.45) * 0.28);
    const position = new THREE.Vector3(
      Math.cos(angle) * radius,
      height,
      Math.sin(angle) * radius,
    );
    geometry.translate(position.x, position.y, position.z);
    setConstantBend(geometry, 0.45 + random() * 0.45);
    leaves.push(geometry);
  }

  return {
    trunk: mergeCards(stems, false),
    leaves: mergeCards(leaves),
  };
}

/* ------------------------------------------------------------------ */
/* 场景摆放数据                                                        */
/* ------------------------------------------------------------------ */

const TREE_PROPS = TOWN_SQUARE.world.props.filter((prop) => prop.kind === "tree");
const SHRUB_PROPS = TOWN_SQUARE.world.props.filter(
  (prop) => prop.kind === "bush" || prop.kind === "flowers",
);

/**
 * 树的叶色：统一由实例色决定（顶点色是中性的），
 * 因此同一套几何可以长成橄榄绿，也可以直接调成粉紫 —— Azure Nature 那种配色玩法。
 */
const TREE_LEAF_GREENS = ["#8ba567", "#7a9454", "#9ab075", "#6d874c", "#94a86f"] as const;
const TREE_LEAF_ACCENTS = ["#c78fb2", "#b494d6", "#d6a1c2", "#a98fce"] as const;

/** 每棵树：随机朝向 / 轻微倾斜 / 非均匀尺度 / 叶色（少数树作为粉紫点缀）。 */
const TREE_PLACEMENTS: FoliagePoint[] = TREE_PROPS.map((prop, index) => {
  const random = createRng(5209 + index * 977);
  const scale = (prop.scale ?? 1) * (0.92 + random() * 0.2);
  // 每 5 棵里有一棵是粉/紫叶，形成克制的梦幻点缀，不破坏整体自然基调
  const accent = index % 5 === 1;
  const palette = accent ? TREE_LEAF_ACCENTS : TREE_LEAF_GREENS;
  const tint = new THREE.Color(palette[Math.floor(random() * palette.length)]!);
  tint.multiplyScalar(0.9 + random() * 0.22);
  return {
    x: prop.position.x,
    y: prop.position.y,
    z: prop.position.z,
    scaleX: scale * (0.9 + random() * 0.18),
    scaleY: scale * (0.9 + random() * 0.24),
    scaleZ: scale * (0.9 + random() * 0.18),
    yaw: (random() - 0.5) * Math.PI * 2,
    leanX: (random() - 0.5) * 0.06,
    leanZ: (random() - 0.5) * 0.06,
    shadow: 3.6 + random() * 1.2,
    tint,
  };
});

const SHRUB_PLACEMENTS: FoliagePoint[] = SHRUB_PROPS.map((prop, index) => {
  const random = createRng(7103 + index * 613);
  // 灌木/花丛在原 GLB 里约 2m 高，程序化叶团按 1.3~1.6 放大到同一体量
  const scale = (prop.scale ?? 1) * (1.3 + random() * 0.3);
  return {
    x: prop.position.x,
    y: prop.position.y,
    z: prop.position.z,
    scaleX: scale * (0.92 + random() * 0.2),
    scaleY: scale * (0.86 + random() * 0.3),
    scaleZ: scale * (0.92 + random() * 0.2),
    yaw: random() * Math.PI * 2,
    leanX: (random() - 0.5) * 0.08,
    leanZ: (random() - 0.5) * 0.08,
    shadow: 1.6 + random() * 0.7,
    tint: new THREE.Color(
      0.9 + random() * 0.16,
      0.92 + random() * 0.14,
      0.86 + random() * 0.16,
    ),
  };
});

/* 远景林带：小镇之外的一圈树墙，越远越稀、越大，配合雾形成层层退远的森林。 */
const FOREST_PLACEMENTS: FoliagePoint[] = (() => {
  const random = createRng(9001);
  const points: FoliagePoint[] = [];
  const count = 168;
  for (let index = 0; index < count; index += 1) {
    const angle = (index / count) * Math.PI * 2 + (random() - 0.5) * 0.55;
    // 内圈密、外圈疏且更大：越远越大，配合雾形成层层退远的森林
    const inner = index % 3 !== 0;
    const radius = inner ? 56 + random() * 18 : 76 + random() * 108;
    const depth = (radius - 56) / 128;
    const scale = (inner ? 0.78 : 0.95) + random() * 0.45 + depth * 0.62;
    const shade = 0.9 + random() * 0.24;
    points.push({
      x: Math.cos(angle) * radius,
      y: 0,
      z: Math.sin(angle) * radius,
      scaleX: scale * (0.9 + random() * 0.2),
      scaleY: scale * (0.92 + random() * 0.24),
      scaleZ: scale * (0.9 + random() * 0.2),
      yaw: random() * Math.PI * 2,
      leanX: (random() - 0.5) * 0.03,
      leanZ: (random() - 0.5) * 0.03,
      shadow: 0,
      // 贴图本身已有明暗，实例色只做轻微冷暖变化，避免二次相乘变脏
      tint: new THREE.Color(shade * 0.96, shade, shade * 0.9),
    });
  }
  return points;
})();

/* ------------------------------------------------------------------ */
/* 组件                                                                */
/* ------------------------------------------------------------------ */

const FLOWER_CELLS_A: readonly number[] = [0, 1];
const FLOWER_CELLS_B: readonly number[] = [2, 3];

function useDispose(dispose: () => void, deps: readonly unknown[]): void {
  useEffect(() => dispose, deps);
}

function splitAlternating(points: readonly FoliagePoint[]): [FoliagePoint[], FoliagePoint[]] {
  const first: FoliagePoint[] = [];
  const second: FoliagePoint[] = [];
  points.forEach((point, index) => {
    if (index % 2 === 0) first.push(point);
    else second.push(point);
  });
  return [first, second];
}

function GrassField() {
  const texture = useMemo(() => grassAtlasTexture(), []);
  const geometryA = useMemo(() => buildGrassClump([0, 1, 2], 17, 1), []);
  const geometryB = useMemo(() => buildGrassClump([3, 2, 1], 29, 1), []);
  const tallGeometry = useMemo(() => buildGrassClump([1, 3], 41, 1.25), []);
  const carpetGeometry = useMemo(() => buildGrassCarpet(53), []);
  const material = useMemo(
    () =>
      texture
        ? createFoliageMaterial({
            map: texture,
            alphaTest: 0.3,
            sway: 0.2,
            flutter: 0.4,
            normalUp: 0.4,
            translucency: 0.16,
            roughness: 1,
            fadeNear: 30,
            fadeFar: 46,
          })
        : null,
    [texture],
  );
  const tallMaterial = useMemo(
    () =>
      texture
        ? createFoliageMaterial({
            map: texture,
            alphaTest: 0.3,
            sway: 0.22,
            flutter: 0.34,
            normalUp: 0.45,
            translucency: 0.18,
            roughness: 1,
            fadeNear: 28,
            fadeFar: 42,
          })
        : null,
    [texture],
  );
  // 中远距离粗草层：与近景同款卡片，只在 16m 外淡入，接缝处轮廓一致
  const carpetMaterial = useMemo(
    () =>
      texture
        ? createFoliageMaterial({
            map: texture,
            alphaTest: 0.3,
            sway: 0.22,
            flutter: 0.3,
            normalUp: 0.5,
            translucency: 0.2,
            roughness: 1,
            fadeInNear: 18,
            fadeInFar: 32,
            fadeFar: 88,
            fadeNear: 64,
          })
        : null,
    [texture],
  );
  // 地图边界外的一圈草垫：避免「可玩区草地 → 远处林带」之间露出光秃的绿色地面
  const outerMaterial = useMemo(
    () =>
      texture
        ? createFoliageMaterial({
            map: texture,
            alphaTest: 0.3,
            sway: 0.22,
            flutter: 0.3,
            normalUp: 0.5,
            translucency: 0.2,
            roughness: 1,
            fadeFar: 120,
            fadeNear: 92,
          })
        : null,
    [texture],
  );
  const points = useMemo(
    () =>
      scatterClusters(101, 1800, 10, 20, {
        plaza: true,
        road: true,
        scaleMin: 0.82,
        scaleMax: 1.3,
        tint: grassTint,
      }),
    [],
  );
  const tallPoints = useMemo(
    () =>
      scatterClusters(137, 160, 5, 11, {
        plaza: true,
        road: true,
        scaleMin: 0.9,
        scaleMax: 1.2,
        tint: grassTint,
      }),
    [],
  );
  const carpetPoints = useMemo(
    () =>
      scatterClusters(167, 460, 3, 7, {
        plaza: true,
        road: true,
        scaleMin: 0.88,
        scaleMax: 1.25,
        tint: grassTint,
      }),
    [],
  );
  const outerPoints = useMemo(() => {
    const random = createRng(1789);
    const points: FoliagePoint[] = [];
    for (let index = 0; index < 760; index += 1) {
      const angle = random() * Math.PI * 2;
      // 45~57m 的环形草垫：接住小镇边界到远景林带之间的地面
      const radius = 45.5 + Math.sqrt(random()) * 12;
      const x = Math.cos(angle) * radius;
      const z = Math.sin(angle) * radius;
      // 边界处仍有建筑，别把草种进屋里
      if (isDecorBlocked(x, z, { plaza: false, road: false, margin: 0.4 })) continue;
      const scale = 0.9 + random() * 0.55;
      points.push({
        x,
        y: 0,
        z,
        scaleX: scale,
        scaleY: scale * (0.9 + random() * 0.3),
        scaleZ: scale,
        yaw: random() * Math.PI * 2,
        leanX: (random() - 0.5) * 0.1,
        leanZ: (random() - 0.5) * 0.1,
        shadow: 0,
        tint: grassTint(random),
      });
    }
    return points;
  }, []);
  const [pointsA, pointsB] = useMemo(() => splitAlternating(points), [points]);
  const refA = useRef<THREE.InstancedMesh>(null);
  const refB = useRef<THREE.InstancedMesh>(null);
  const refTall = useRef<THREE.InstancedMesh>(null);
  const refCarpet = useRef<THREE.InstancedMesh>(null);
  const refOuter = useRef<THREE.InstancedMesh>(null);

  useEffect(() => {
    fillFoliageInstances(refA.current, pointsA, true);
    fillFoliageInstances(refB.current, pointsB, true);
    fillFoliageInstances(refTall.current, tallPoints, true);
    fillFoliageInstances(refCarpet.current, carpetPoints, true);
    fillFoliageInstances(refOuter.current, outerPoints, true);
  }, [pointsA, pointsB, tallPoints, carpetPoints, outerPoints]);

  useDispose(() => {
    geometryA.dispose();
    geometryB.dispose();
    tallGeometry.dispose();
    carpetGeometry.dispose();
    material?.dispose();
    tallMaterial?.dispose();
    carpetMaterial?.dispose();
    outerMaterial?.dispose();
  }, [
    geometryA,
    geometryB,
    tallGeometry,
    carpetGeometry,
    material,
    tallMaterial,
    carpetMaterial,
    outerMaterial,
  ]);

  if (!material || !tallMaterial || !carpetMaterial || !outerMaterial || points.length === 0) {
    return null;
  }
  return (
    <>
      <instancedMesh
        ref={refA}
        args={[geometryA, material, pointsA.length]}
        frustumCulled={false}
        receiveShadow
      />
      <instancedMesh
        ref={refB}
        args={[geometryB, material, pointsB.length]}
        frustumCulled={false}
        receiveShadow
      />
      <instancedMesh
        ref={refTall}
        args={[tallGeometry, tallMaterial, tallPoints.length]}
        frustumCulled={false}
        receiveShadow
      />
      <instancedMesh
        ref={refCarpet}
        args={[carpetGeometry, carpetMaterial, carpetPoints.length]}
        frustumCulled={false}
        receiveShadow
      />
      <instancedMesh
        ref={refOuter}
        args={[carpetGeometry, outerMaterial, outerPoints.length]}
        frustumCulled={false}
        receiveShadow
      />
    </>
  );
}

function WildflowerField({
  seed,
  cells,
}: {
  seed: number;
  cells: readonly number[];
}) {
  const texture = useMemo(() => flowerAtlasTexture(), []);
  const geometry = useMemo(() => buildFlowerClump(cells, seed, 1), [cells, seed]);
  const material = useMemo(
    () =>
      texture
        ? createFoliageMaterial({
            map: texture,
            alphaTest: 0.3,
            sway: 0.12,
            flutter: 0.45,
            normalUp: 0.7,
            translucency: 0.26,
            roughness: 1,
            fadeNear: 26,
            fadeFar: 38,
          })
        : null,
    [texture],
  );
  const points = useMemo(
    () =>
      scatterClusters(seed, 90, 5, 12, {
        plaza: true,
        road: true,
        scaleMin: 0.86,
        scaleMax: 1.24,
        tint: flowerTint,
      }),
    [seed],
  );
  const ref = useRef<THREE.InstancedMesh>(null);

  useEffect(() => {
    fillFoliageInstances(ref.current, points, true);
  }, [points]);

  useDispose(() => {
    geometry.dispose();
    material?.dispose();
  }, [geometry, material]);

  if (!material || points.length === 0) return null;
  return (
    <instancedMesh
      ref={ref}
      args={[geometry, material, points.length]}
      frustumCulled={false}
      receiveShadow
    />
  );
}

function FernField() {
  const texture = useMemo(() => fernAtlasTexture(), []);
  const geometry = useMemo(() => buildFernClump(707), []);
  const material = useMemo(
    () =>
      texture
        ? createFoliageMaterial({
            map: texture,
            alphaTest: 0.32,
            sway: 0.09,
            flutter: 0.35,
            normalUp: 0.5,
            translucency: 0.4,
            roughness: 0.95,
            fadeNear: 24,
            fadeFar: 36,
          })
        : null,
    [texture],
  );
  const points = useMemo(
    () =>
      scatterClusters(557, 150, 4, 8, {
        plaza: true,
        road: true,
        treeRadius: 1.0,
        scaleMin: 0.8,
        scaleMax: 1.3,
        tint: fernTint,
      }),
    [],
  );
  const ref = useRef<THREE.InstancedMesh>(null);

  useEffect(() => {
    fillFoliageInstances(ref.current, points, true);
  }, [points]);

  useDispose(() => {
    geometry.dispose();
    material?.dispose();
  }, [geometry, material]);

  if (!material || points.length === 0) return null;
  return (
    <instancedMesh
      ref={ref}
      args={[geometry, material, points.length]}
      frustumCulled={false}
      receiveShadow
    />
  );
}

interface TreeMaterials {
  trunk: THREE.MeshStandardMaterial;
  leaves: THREE.MeshStandardMaterial;
  depth: THREE.MeshDepthMaterial;
}

function TreeVariant({
  asset,
  materials,
  placements,
}: {
  asset: TreeAsset;
  materials: TreeMaterials;
  placements: readonly FoliagePoint[];
}) {
  const trunkRef = useRef<THREE.InstancedMesh>(null);
  const leafRef = useRef<THREE.InstancedMesh>(null);

  useEffect(() => {
    fillFoliageInstances(trunkRef.current, placements, false);
    fillFoliageInstances(leafRef.current, placements, true);
  }, [placements]);

  return (
    <>
      <instancedMesh
        ref={trunkRef}
        args={[asset.trunk, materials.trunk, placements.length]}
        frustumCulled={false}
        castShadow
        receiveShadow
      />
      <instancedMesh
        ref={leafRef}
        args={[asset.leaves, materials.leaves, placements.length]}
        frustumCulled={false}
        castShadow
        receiveShadow
        customDepthMaterial={materials.depth}
      />
    </>
  );
}

function TreeGrove() {
  const leafTexture = useMemo(() => leafAtlasTexture(), []);
  const bark = useMemo(() => {
    const texture = barkTexture();
    if (texture) {
      texture.wrapS = THREE.RepeatWrapping;
      texture.wrapT = THREE.RepeatWrapping;
      texture.repeat.set(2, 3);
    }
    return texture;
  }, []);
  const assets = useMemo(() => [0, 1, 2].map((index) => buildTree(1201 + index * 311)), []);
  const materials = useMemo<TreeMaterials | null>(() => {
    if (!leafTexture) return null;
    const leaves = createFoliageMaterial({
      map: leafTexture,
      alphaTest: 0.32,
      sway: 0.2,
      flutter: 0.4,
      normalUp: 0.5,
      translucency: 0.42,
      roughness: 0.94,
    });
    const trunk = createFoliageMaterial({
      map: bark,
      alphaTest: 0,
      sway: 0.16,
      flutter: 0.15,
      normalUp: 0,
      roughness: 0.95,
      doubleSide: false,
    });
    const depth = new THREE.MeshDepthMaterial({
      map: leafTexture,
      alphaTest: 0.32,
      side: THREE.DoubleSide,
      depthPacking: THREE.RGBADepthPacking,
    });
    return { trunk, leaves, depth };
  }, [bark, leafTexture]);

  const groups = useMemo(
    () => [0, 1, 2].map((variant) => TREE_PLACEMENTS.filter((_, index) => index % 3 === variant)),
    [],
  );

  useDispose(() => {
    for (const asset of assets) {
      asset.trunk.dispose();
      asset.leaves.dispose();
    }
    materials?.trunk.dispose();
    materials?.leaves.dispose();
    materials?.depth.dispose();
  }, [assets, materials]);

  if (!materials) return null;
  return (
    <>
      {assets.map((asset, index) => (
        <TreeVariant
          key={index}
          asset={asset}
          materials={materials}
          placements={groups[index] ?? []}
        />
      ))}
      <ContactShadowField points={TREE_PLACEMENTS} />
    </>
  );
}

function ShrubField() {
  const leafTexture = useMemo(() => leafAtlasTexture(), []);
  const assets = useMemo(
    () => ({
      plain: buildShrub(3301, false),
      flowering: buildShrub(3319, true),
    }),
    [],
  );
  const material = useMemo(
    () =>
      leafTexture
        ? createFoliageMaterial({
            map: leafTexture,
            alphaTest: 0.32,
            sway: 0.12,
            flutter: 0.45,
            normalUp: 0.6,
            translucency: 0.3,
            roughness: 0.95,
            fadeNear: 30,
            fadeFar: 46,
          })
        : null,
    [leafTexture],
  );
  const trunkMaterial = useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        vertexColors: true,
        roughness: 0.95,
        metalness: 0,
      }),
    [],
  );
  const plainPoints = useMemo(
    () =>
      SHRUB_PLACEMENTS.filter((_, index) => SHRUB_PROPS[index]?.kind === "bush"),
    [],
  );
  const flowerPoints = useMemo(
    () =>
      SHRUB_PLACEMENTS.filter((_, index) => SHRUB_PROPS[index]?.kind === "flowers"),
    [],
  );
  const plainRef = useRef<THREE.InstancedMesh>(null);
  const flowerRef = useRef<THREE.InstancedMesh>(null);
  const plainStemRef = useRef<THREE.InstancedMesh>(null);
  const flowerStemRef = useRef<THREE.InstancedMesh>(null);

  useEffect(() => {
    fillFoliageInstances(plainRef.current, plainPoints, true);
    fillFoliageInstances(flowerRef.current, flowerPoints, true);
    fillFoliageInstances(plainStemRef.current, plainPoints, false);
    fillFoliageInstances(flowerStemRef.current, flowerPoints, false);
  }, [plainPoints, flowerPoints]);

  useDispose(() => {
    assets.plain.trunk.dispose();
    assets.plain.leaves.dispose();
    assets.flowering.trunk.dispose();
    assets.flowering.leaves.dispose();
    material?.dispose();
    trunkMaterial.dispose();
  }, [assets, material, trunkMaterial]);

  if (!material) return null;
  return (
    <>
      <instancedMesh
        ref={plainStemRef}
        args={[assets.plain.trunk, trunkMaterial, plainPoints.length]}
        frustumCulled={false}
        receiveShadow
      />
      <instancedMesh
        ref={flowerStemRef}
        args={[assets.flowering.trunk, trunkMaterial, flowerPoints.length]}
        frustumCulled={false}
        receiveShadow
      />
      <instancedMesh
        ref={plainRef}
        args={[assets.plain.leaves, material, plainPoints.length]}
        frustumCulled={false}
        receiveShadow
      />
      <instancedMesh
        ref={flowerRef}
        args={[assets.flowering.leaves, material, flowerPoints.length]}
        frustumCulled={false}
        receiveShadow
      />
      <ContactShadowField points={SHRUB_PLACEMENTS} />
    </>
  );
}

function ContactShadowField({ points }: { points: readonly FoliagePoint[] }) {
  const texture = useMemo(() => contactShadowTexture(), []);
  const geometry = useMemo(() => new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2), []);
  const material = useMemo(
    () =>
      texture
        ? new THREE.MeshBasicMaterial({
            map: texture,
            color: "#232b18",
            transparent: true,
            opacity: 0.5,
            depthWrite: false,
            polygonOffset: true,
            polygonOffsetFactor: -2,
          })
        : null,
    [texture],
  );
  const ref = useRef<THREE.InstancedMesh>(null);

  useEffect(() => {
    const mesh = ref.current;
    if (!mesh) return;
    const dummy = new THREE.Object3D();
    points.forEach((point, index) => {
      dummy.position.set(point.x, 0.02, point.z);
      dummy.rotation.set(0, point.yaw, 0);
      dummy.scale.setScalar(point.shadow);
      dummy.updateMatrix();
      mesh.setMatrixAt(index, dummy.matrix);
    });
    mesh.instanceMatrix.needsUpdate = true;
  }, [points]);

  useDispose(() => {
    geometry.dispose();
    material?.dispose();
  }, [geometry, material]);

  if (!material || points.length === 0) return null;
  return (
    <instancedMesh
      ref={ref}
      args={[geometry, material, points.length]}
      frustumCulled={false}
      renderOrder={1}
    />
  );
}

/* 小石块：保留低面数 + 随机朝向，换成实例色让每块石头有独立冷暖。 */
function Stones() {
  const points = useMemo(
    () =>
      scatterPoints(211, 56, HALF_WIDTH, HALF_DEPTH, (x, z) =>
        isDecorBlocked(x, z, { plaza: false, road: true }),
      ),
    [],
  );
  const geometry = useMemo(() => new THREE.DodecahedronGeometry(0.18, 0), []);
  const material = useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        color: "#ffffff",
        roughness: 1,
        metalness: 0,
        flatShading: true,
      }),
    [],
  );
  const ref = useRef<THREE.InstancedMesh>(null);

  useEffect(() => {
    const mesh = ref.current;
    if (!mesh) return;
    const dummy = new THREE.Object3D();
    const color = new THREE.Color();
    points.forEach((point, index) => {
      dummy.position.set(point.x, 0.1 * point.scale, point.z);
      dummy.rotation.set(point.rotation * 0.4, point.rotation, point.rotation * 0.2);
      dummy.scale.set(point.scale, point.scale * 0.7, point.scale);
      dummy.updateMatrix();
      mesh.setMatrixAt(index, dummy.matrix);
      const moss = point.tint > 0.62;
      color.set(moss ? "#7d8062" : "#9a927f").offsetHSL(0, 0, (point.tint - 0.5) * 0.12);
      mesh.setColorAt(index, color);
    });
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  }, [points]);

  useDispose(() => {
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

function ForestBackdrop() {
  const texture = useMemo(() => forestTreeAtlasTexture(), []);
  const materials = useMemo(() => {
    if (!texture) return null;
    return [0, 1].map(
      () =>
        createFoliageMaterial({
          map: texture,
          alphaTest: 0.28,
          sway: 0.1,
          flutter: 0.1,
          normalUp: 0.3,
          translucency: 0.3,
          roughness: 1,
        }),
    );
  }, [texture]);
  const geometries = useMemo(
    () => [0, 1].map((cell) => buildTreeBillboard(1501 + cell * 97, cell)),
    [],
  );
  const groups = useMemo(
    () => [0, 1].map((variant) => FOREST_PLACEMENTS.filter((_, index) => index % 2 === variant)),
    [],
  );
  const refA = useRef<THREE.InstancedMesh>(null);
  const refB = useRef<THREE.InstancedMesh>(null);
  const refs = [refA, refB];

  useEffect(() => {
    fillFoliageInstances(refA.current, groups[0] ?? [], true);
    fillFoliageInstances(refB.current, groups[1] ?? [], true);
  }, [groups]);

  useDispose(() => {
    for (const geometry of geometries) geometry.dispose();
    if (materials) for (const material of materials) material.dispose();
  }, [geometries, materials]);

  if (!materials) return null;
  return (
    <>
      {materials.map((material, index) => (
        <instancedMesh
          key={index}
          ref={refs[index]}
          args={[geometries[index]!, material, (groups[index] ?? []).length]}
          frustumCulled={false}
        />
      ))}
    </>
  );
}

/** 植被总入口：风场时钟 + 草 / 野花 / 树 / 灌木 / 石块 + 远景林带。 */
export function Vegetation() {
  useFrame(() => {
    WIND_UNIFORM.value = performance.now() / 1000;
    // 角色位置/速度 → shader：草丛被推开并留下拖尾
    PLAYER_UNIFORM.value.set(
      VEGETATION_STATE.x,
      VEGETATION_STATE.z,
      VEGETATION_STATE.vx,
      VEGETATION_STATE.vz,
    );
    PUSH_UNIFORM.value = VEGETATION_STATE.strength;
  });

  return (
    <>
      <GrassField />
      <WildflowerField seed={431} cells={FLOWER_CELLS_A} />
      <WildflowerField seed={443} cells={FLOWER_CELLS_B} />
      <FernField />
      <TreeGrove />
      <ShrubField />
      <Stones />
      <ForestBackdrop />
    </>
  );
}
