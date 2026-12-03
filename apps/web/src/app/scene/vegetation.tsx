"use client";

/**
 * 植被系统（重写版）。
 *
 * 设计标准（对齐参考图：自然、毛茸茸、长在地上、不晃眼）：
 * - 草簇是「一坨」而不是「一面面牌子」：3 张交叉竖卡 + 1 张微微隆起的顶盘。
 *   竖卡画的是从中心向外拱起、梢部下垂的叶束，俯视时由顶盘补足体积，
 *   这正是参考图里草团看起来毛茸茸的原因；
 * - 贴图根部刻意压到很暗、卡片再往地下埋 7cm，草簇与地面之间没有一条硬边；
 * - 草色整体压暗到中等饱和绿（梢部不再接近白色），逆光只给很轻的透光，
 *   配合法线向上混合 0.25 —— 斜射阳光下不会再糊成一片白点；
 * - 树是「粗树干 + 根部板根 + 三层分枝 + 大叶簇」的成树骨架，
 *   叶色由实例色决定，同一套几何可以长成橄榄绿或粉紫；
 * - 石头/假山用噪声位移的低面数半球，按法线朝上程度烘焙苔藓色，
 *   在地图边缘连成岩壁，配合远景林带与雾形成层次；
 * - 风场、角色推挤、距离 LOD 全在顶点着色器里完成，CPU 每帧只写 3 个 uniform。
 */

import { useFrame } from "@react-three/fiber";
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

const ATLAS_INSET = 0.004;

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
    // 把叶片颜色向透明像素外扩两格：mipmap 采样时边缘不会发黑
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
    if (!painted) break;
  }
  ctx.putImageData(image, 0, 0);
}

/* ------------------------------------------------------------------ */
/* 草：侧视叶束（cell 0~2）+ 俯视草盘（cell 3）                        */
/* ------------------------------------------------------------------ */

/** 根部深冷绿 → 中段饱和绿 → 梢部暖黄绿；亮度整体压住，避免阳光下发白。 */
const GRASS_PALETTES = [
  { root: "#26331a", mid: "#456026", tip: "#6f8a3a" },
  { root: "#283620", mid: "#4a672b", tip: "#78913f" },
  { root: "#253018", mid: "#405c25", tip: "#6a8036" },
] as const;

interface GrassPalette {
  root: string;
  mid: string;
  tip: string;
}

/** 单根叶片：底部宽、梢部收成尖，沿二次曲线向外拱起。 */
function drawBlade(
  ctx: CanvasRenderingContext2D,
  baseX: number,
  baseY: number,
  ctrlX: number,
  ctrlY: number,
  tipX: number,
  tipY: number,
  halfWidth: number,
  palette: GrassPalette,
  shade: number,
): void {
  const gradient = ctx.createLinearGradient(baseX, baseY, tipX, tipY);
  gradient.addColorStop(0, palette.root);
  gradient.addColorStop(0.45, palette.mid);
  gradient.addColorStop(1, palette.tip);
  ctx.fillStyle = gradient;
  ctx.globalAlpha = shade;
  ctx.beginPath();
  ctx.moveTo(baseX - halfWidth, baseY);
  ctx.quadraticCurveTo(ctrlX - halfWidth * 0.5, ctrlY, tipX, tipY);
  ctx.quadraticCurveTo(ctrlX + halfWidth * 0.5, ctrlY, baseX + halfWidth, baseY);
  ctx.closePath();
  ctx.fill();
  ctx.globalAlpha = 1;
}

/**
 * 侧视草束：所有叶片都从底部一个窄区域长出、向外拱起后梢部微微下垂，
 * 于是整格贴图的外轮廓是一个圆顶 —— 这是「毛茸茸」的来源，而不是方形色块。
 */
function paintGrassTuft(
  ctx: CanvasRenderingContext2D,
  originX: number,
  originY: number,
  cell: number,
  palette: GrassPalette,
  random: () => number,
): void {
  const cx = originX + cell * 0.5;
  const baseY = originY + cell - 6;

  // 底部接触阴影：与地表同色系的深绿，草根看起来是「扎进土里」
  const soil = ctx.createRadialGradient(cx, baseY, 0, cx, baseY, cell * 0.34);
  soil.addColorStop(0, "rgba(24,32,16,0.85)");
  soil.addColorStop(0.55, "rgba(30,40,20,0.42)");
  soil.addColorStop(1, "rgba(36,46,24,0)");
  ctx.fillStyle = soil;
  ctx.beginPath();
  ctx.ellipse(cx, baseY, cell * 0.34, cell * 0.1, 0, 0, Math.PI * 2);
  ctx.fill();

  // 后层暗叶：更长更暗，负责撑出体积（同样受半格宽度约束）
  for (let index = 0; index < 26; index += 1) {
    const angle = (random() - 0.5) * 1.9;
    const sin = Math.abs(Math.sin(angle));
    const wanted = cell * (0.55 + random() * 0.3);
    const length = Math.min(wanted, cell * 0.46 / Math.max(0.02, sin));
    const baseX = cx + (random() - 0.5) * cell * 0.14;
    const tipX = baseX + Math.sin(angle) * length;
    const tipY = baseY - Math.cos(angle) * length;
    drawBlade(
      ctx,
      baseX,
      baseY,
      baseX + Math.sin(angle) * length * 0.5,
      baseY - Math.cos(angle) * length * 0.78,
      tipX,
      tipY,
      cell * (0.004 + random() * 0.003),
      palette,
      0.55 + random() * 0.2,
    );
  }

  // 主叶束：角度铺满，外侧叶片被「半格宽度」截短，
  // 于是草梢自然连成一条圆顶弧线 —— 这就是草丛的蓬松轮廓。
  const blades = 96;
  const maxReach = cell * 0.46;
  for (let index = 0; index < blades; index += 1) {
    const t = index / blades;
    const angle = (t - 0.5) * 2.1 + (random() - 0.5) * 0.22;
    const sin = Math.abs(Math.sin(angle));
    const wanted = cell * (0.62 + random() * 0.34);
    const length = Math.min(wanted, maxReach / Math.max(0.02, sin));
    const baseX = cx + (random() - 0.5) * cell * 0.2;
    const tipX = baseX + Math.sin(angle) * length;
    const tipY = baseY - Math.cos(angle) * length;
    const ctrlX = baseX + Math.sin(angle) * length * 0.55 + Math.sin(angle) * cell * 0.06;
    const ctrlY = baseY - Math.cos(angle) * length * 0.74;
    drawBlade(
      ctx,
      baseX,
      baseY,
      ctrlX,
      ctrlY,
      tipX,
      tipY,
      cell * (0.0045 + random() * 0.0035),
      palette,
      0.72 + random() * 0.28,
    );
  }

  // 少量草穗：只做收梢，不能变成一片亮色（会重新触发过曝）
  for (let index = 0; index < 3; index += 1) {
    const angle = (random() - 0.5) * 0.9;
    const length = cell * (0.6 + random() * 0.2);
    const baseX = cx + (random() - 0.5) * cell * 0.22;
    const tipX = baseX + Math.sin(angle) * length;
    const tipY = baseY - Math.cos(angle) * length;
    ctx.strokeStyle = "rgba(122,118,72,0.7)";
    ctx.lineWidth = 1.1;
    ctx.beginPath();
    ctx.moveTo(baseX, baseY);
    ctx.quadraticCurveTo(
      baseX + Math.sin(angle) * length * 0.5,
      baseY - Math.cos(angle) * length * 0.7,
      tipX,
      tipY,
    );
    ctx.stroke();
    ctx.fillStyle = "rgba(150,142,88,0.8)";
    ctx.beginPath();
    ctx.ellipse(tipX, tipY, cell * 0.005, cell * 0.014, angle, 0, Math.PI * 2);
    ctx.fill();
  }
}

/** 俯视草盘：叶片从中心向四周放射，边缘略稀，读起来是一团绒球。 */
function paintGrassTop(
  ctx: CanvasRenderingContext2D,
  originX: number,
  originY: number,
  cell: number,
  palette: GrassPalette,
  random: () => number,
): void {
  const cx = originX + cell * 0.5;
  const cy = originY + cell * 0.5;
  const radius = cell * 0.46;

  const core = ctx.createRadialGradient(cx, cy, 0, cx, cy, radius);
  core.addColorStop(0, "rgba(26,34,16,0.9)");
  core.addColorStop(0.35, "rgba(38,50,24,0.55)");
  core.addColorStop(1, "rgba(44,58,28,0)");
  ctx.fillStyle = core;
  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  ctx.fill();

  const blades = 150;
  for (let index = 0; index < blades; index += 1) {
    const angle = (index / blades) * Math.PI * 2 + (random() - 0.5) * 0.2;
    const start = radius * (0.1 + random() * 0.18);
    const length = radius * (0.3 + random() * 0.5);
    const gradient = ctx.createLinearGradient(
      cx + Math.cos(angle) * start,
      cy + Math.sin(angle) * start,
      cx + Math.cos(angle) * (start + length),
      cy + Math.sin(angle) * (start + length),
    );
    gradient.addColorStop(0, palette.root);
    gradient.addColorStop(0.55, palette.mid);
    gradient.addColorStop(1, palette.tip);
    ctx.fillStyle = gradient;
    ctx.globalAlpha = 0.7 + random() * 0.3;
    const spread = 0.16 + random() * 0.12;
    const tipRadius = start + length;
    ctx.beginPath();
    ctx.moveTo(
      cx + Math.cos(angle - spread) * start,
      cy + Math.sin(angle - spread) * start,
    );
    ctx.quadraticCurveTo(
      cx + Math.cos(angle - spread * 0.4) * tipRadius,
      cy + Math.sin(angle - spread * 0.4) * tipRadius,
      cx + Math.cos(angle) * tipRadius,
      cy + Math.sin(angle) * tipRadius,
    );
    ctx.quadraticCurveTo(
      cx + Math.cos(angle + spread * 0.4) * tipRadius,
      cy + Math.sin(angle + spread * 0.4) * tipRadius,
      cx + Math.cos(angle + spread) * start,
      cy + Math.sin(angle + spread) * start,
    );
    ctx.closePath();
    ctx.fill();
  }
  ctx.globalAlpha = 1;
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
    const palette = GRASS_PALETTES[variant % 3]!;
    // 每格独立裁剪：草叶不会被画进邻近那格，图集不会互相污染
    ctx.save();
    ctx.beginPath();
    ctx.rect(ox, oy, cell, cell);
    ctx.clip();
    if (variant === 3) paintGrassTop(ctx, ox, oy, cell, palette, random);
    else paintGrassTuft(ctx, ox, oy, cell, palette, random);
    ctx.restore();
  }
}

function grassAtlasTexture(): THREE.CanvasTexture | null {
  // 1024 → 每格 512px：草叶细到 1~2px 也不糊，远看才是绒面而不是色块
  return makeAtlas("foliage-grass-v2", 1024, 401, paintGrassAtlas, true);
}

/* ------------------------------------------------------------------ */
/* 野花：与草同高的细茎小花，混在草里才自然                            */
/* ------------------------------------------------------------------ */

function drawStem(
  ctx: CanvasRenderingContext2D,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  color: string,
  width = 2.2,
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
  ctx.fillStyle = "#f7f4e6";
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
  ctx.fillStyle = "#e7b83f";
  ctx.beginPath();
  ctx.arc(x, y, radius * 0.3, 0, Math.PI * 2);
  ctx.fill();
}

/** 蓝铃/紫花：一簇下垂的小钟形花，参考图里最显眼的点缀色。 */
function drawBluebell(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  radius: number,
  random: () => number,
): void {
  for (let index = 0; index < 4; index += 1) {
    const angle = -Math.PI / 2 + (random() - 0.5) * 2.2;
    const px = x + Math.cos(angle) * radius * (0.4 + random() * 0.6);
    const py = y + Math.sin(angle) * radius * (0.4 + random() * 0.6);
    ctx.fillStyle = index % 2 === 0 ? "#6f74d8" : "#8b7fe4";
    ctx.beginPath();
    ctx.ellipse(px, py, radius * 0.34, radius * 0.5, angle + Math.PI / 2, 0, Math.PI * 2);
    ctx.fill();
  }
}

function paintFlowerAtlas(
  ctx: CanvasRenderingContext2D,
  size: number,
  random: () => number,
): void {
  const cell = size / 2;
  const stem = "#54702f";
  for (let variant = 0; variant < 4; variant += 1) {
    const ox = (variant % 2) * cell;
    const oy = Math.floor(variant / 2) * cell;
    const baseY = oy + cell - 8;
    const baseX = ox + cell * 0.5;

    // 三支花茎，高度错落；花头做成小簇，远看是一点点颜色而不是大色块
    const heads = [
      { x: baseX - cell * 0.16, y: oy + cell * (0.24 + random() * 0.06) },
      { x: baseX + cell * 0.02, y: oy + cell * (0.14 + random() * 0.06) },
      { x: baseX + cell * 0.2, y: oy + cell * (0.28 + random() * 0.06) },
    ];
    for (const head of heads) {
      drawStem(ctx, baseX + (random() - 0.5) * 30, baseY, head.x, head.y, stem, 2.4);
      drawLeafBlob(
        ctx,
        head.x - 6,
        baseY - cell * 0.16,
        cell * 0.16,
        cell * 0.035,
        -1.0,
        "#3f5826",
        "#6f8a3c",
      );
      drawLeafBlob(
        ctx,
        head.x + 8,
        baseY - cell * 0.24,
        cell * 0.13,
        cell * 0.03,
        1.1,
        "#3a5224",
        "#698438",
      );
    }

    for (const head of heads) {
      const radius = cell * (0.05 + random() * 0.02);
      if (variant === 0) drawDaisy(ctx, head.x, head.y, radius, random);
      else if (variant === 1) drawBluebell(ctx, head.x, head.y, radius, random);
      else if (variant === 2) {
        // 毛茛：小黄花
        ctx.fillStyle = "#efc84f";
        ctx.beginPath();
        ctx.arc(head.x, head.y, radius * 0.62, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = "#f6e6a8";
        ctx.beginPath();
        ctx.arc(head.x - radius * 0.18, head.y - radius * 0.18, radius * 0.26, 0, Math.PI * 2);
        ctx.fill();
      } else {
        drawDaisy(ctx, head.x, head.y, radius * 0.9, random);
        drawBluebell(ctx, head.x + radius, head.y + radius * 0.4, radius * 0.8, random);
      }
    }
  }
}

function flowerAtlasTexture(): THREE.CanvasTexture | null {
  return makeAtlas("foliage-flower-v2", 512, 419, paintFlowerAtlas, true);
}

/* ------------------------------------------------------------------ */
/* 叶簇：中性明度贴图，色相完全交给实例色                              */
/* ------------------------------------------------------------------ */

const LEAF_PALETTES = [
  { base: "#c9cec0", tip: "#f1f3e8", vein: "#ffffff" },
  { base: "#c2c8b6", tip: "#e9ecdf", vein: "#f8f9f1" },
  { base: "#cfd2c3", tip: "#f5f6ec", vein: "#ffffff" },
  { base: "#c5cab8", tip: "#edf0e2", vein: "#fbfbf4" },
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
    const baseY = oy + cell - 6;
    const tipX = baseX + (random() - 0.5) * cell * 0.2;
    const tipY = oy + 10;

    // 主枝 + 两根侧枝：一张卡片 = 一捧叶子，而不是一根枝条
    ctx.strokeStyle = "#c8cab6";
    ctx.lineWidth = cell * 0.012;
    ctx.beginPath();
    ctx.moveTo(baseX, baseY);
    ctx.quadraticCurveTo(baseX - cell * 0.04, (baseY + tipY) * 0.5, tipX, tipY);
    ctx.stroke();
    for (const side of [-1, 1]) {
      ctx.beginPath();
      ctx.moveTo(baseX, baseY - cell * 0.22);
      ctx.quadraticCurveTo(
        baseX + side * cell * 0.16,
        baseY - cell * 0.4,
        baseX + side * cell * 0.26,
        baseY - cell * 0.56,
      );
      ctx.stroke();
    }

    const leaves = 30 + Math.floor(random() * 12);
    for (let index = 0; index < leaves; index += 1) {
      const t = random();
      const along = baseY + (tipY - baseY) * t;
      const spread = Math.sin(t * Math.PI) * cell * 0.30;
      const px = baseX + (tipX - baseX) * t + (random() - 0.5) * spread * 1.6;
      const py = along + (random() - 0.5) * cell * 0.06;
      const angle = -Math.PI / 2 + (random() - 0.5) * 2.4;
      const length = cell * (0.07 + random() * 0.11);
      const width = length * (0.36 + random() * 0.16);
      drawLeafBlob(ctx, px, py, length, width, angle, palette.base, palette.tip);
    }
  }
}

function leafAtlasTexture(): THREE.CanvasTexture | null {
  return makeAtlas("foliage-leaf-v2", 512, 617, paintLeafAtlas, true);
}

/* ------------------------------------------------------------------ */
/* 蕨类：林下中层植被                                                  */
/* ------------------------------------------------------------------ */

const FERN_PALETTES = [
  { base: "#b6bda2", tip: "#e8ecd8", rib: "#d4d8c4" },
  { base: "#bcc2a8", tip: "#eef0df", rib: "#dde0cc" },
  { base: "#afb89c", tip: "#e2e7d1", rib: "#cfd4bd" },
  { base: "#c0c5ad", tip: "#f1f2e4", rib: "#e0e2d1" },
] as const;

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
  return makeAtlas("foliage-fern-v2", 512, 907, paintFernAtlas, true);
}

/* ------------------------------------------------------------------ */
/* 远景树 impostor                                                     */
/* ------------------------------------------------------------------ */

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
    const trunkHeight = cell * (0.26 + random() * 0.08);
    const trunkTop = baseY - trunkHeight;

    ctx.strokeStyle = "#453f2f";
    ctx.fillStyle = "#453f2f";
    ctx.beginPath();
    ctx.moveTo(centerX - cell * 0.036, baseY);
    ctx.lineTo(centerX - cell * 0.016, trunkTop);
    ctx.lineTo(centerX + cell * 0.016, trunkTop);
    ctx.lineTo(centerX + cell * 0.036, baseY);
    ctx.closePath();
    ctx.fill();
    ctx.lineWidth = cell * 0.014;
    for (let branch = 0; branch < 4; branch += 1) {
      const angle = -Math.PI / 2 + (branch - 1.5) * 0.55 + (random() - 0.5) * 0.3;
      ctx.beginPath();
      ctx.moveTo(centerX, trunkTop + cell * 0.02);
      ctx.quadraticCurveTo(
        centerX + Math.cos(angle) * cell * 0.1,
        trunkTop + Math.sin(angle) * cell * 0.12,
        centerX + Math.cos(angle) * cell * 0.2,
        trunkTop + Math.sin(angle) * cell * 0.24,
      );
      ctx.stroke();
    }

    // 树冠：五个互相重叠的团块，边缘用大量小叶点出蓬松轮廓
    const canopyY = trunkTop - cell * 0.1;
    const spreadX = cell * (0.36 + random() * 0.05);
    const spreadY = cell * (0.3 + random() * 0.05);
    const lobes = 5;
    for (let lobe = 0; lobe < lobes; lobe += 1) {
      const lobeX = centerX + (random() - 0.5) * spreadX * 1.15;
      const lobeY = canopyY + (random() - 0.5) * spreadY * 0.95;
      const lobeRadius = cell * (0.13 + random() * 0.05);
      const blobs = 34 + Math.floor(random() * 16);
      for (let index = 0; index < blobs; index += 1) {
        const angle = random() * Math.PI * 2;
        const distance = Math.sqrt(random()) * lobeRadius;
        const x = lobeX + Math.cos(angle) * distance;
        const y = lobeY + Math.sin(angle) * distance * 0.86;
        const radius = cell * (0.03 + random() * 0.03);
        const sunSide = Math.min(1, Math.max(0, (x - centerX) / spreadX + 0.5));
        const shade = 0.12 + random() * 0.14 + sunSide * 0.3;
        const gradient = ctx.createRadialGradient(x, y, 0, x, y, radius);
        gradient.addColorStop(
          0,
          `rgba(${Math.round(56 + 64 * shade)}, ${Math.round(80 + 74 * shade)}, ${Math.round(44 + 50 * shade)}, 1)`,
        );
        gradient.addColorStop(
          0.7,
          `rgba(${Math.round(46 + 52 * shade)}, ${Math.round(68 + 60 * shade)}, ${Math.round(38 + 40 * shade)}, 0.82)`,
        );
        gradient.addColorStop(1, "rgba(52,74,42,0)");
        ctx.fillStyle = gradient;
        ctx.beginPath();
        ctx.arc(x, y, radius, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    const bottomShade = ctx.createLinearGradient(
      0,
      canopyY + spreadY * 0.3,
      0,
      canopyY + spreadY * 1.05,
    );
    bottomShade.addColorStop(0, "rgba(24,34,20,0)");
    bottomShade.addColorStop(1, "rgba(24,34,20,0.62)");
    ctx.fillStyle = bottomShade;
    ctx.fillRect(ox, canopyY + spreadY * 0.3, cell, spreadY * 0.8);
  }
}

function forestTreeAtlasTexture(): THREE.CanvasTexture | null {
  return makeAtlas("foliage-forest-tree-v2", 512, 1201, paintForestTreeAtlas, true);
}

/* ------------------------------------------------------------------ */
/* 树皮 / 接触阴影                                                     */
/* ------------------------------------------------------------------ */

function paintBark(
  ctx: CanvasRenderingContext2D,
  size: number,
  random: () => number,
): void {
  ctx.fillStyle = "#f2efe7";
  ctx.fillRect(0, 0, size, size);
  for (let index = 0; index < 360; index += 1) {
    const x = random() * size;
    const width = 1 + random() * 4;
    const dark = random() > 0.42;
    ctx.strokeStyle = dark
      ? `rgba(74,58,40,${0.08 + random() * 0.2})`
      : `rgba(255,246,226,${0.08 + random() * 0.2})`;
    ctx.lineWidth = width;
    ctx.beginPath();
    const wobble = (random() - 0.5) * 12;
    ctx.moveTo(x, 0);
    ctx.bezierCurveTo(x + wobble, size * 0.33, x - wobble, size * 0.66, x + wobble * 0.5, size);
    ctx.stroke();
  }
  for (let index = 0; index < 30; index += 1) {
    const x = random() * size;
    const y = random() * size;
    ctx.fillStyle = `rgba(60,46,32,${0.14 + random() * 0.18})`;
    ctx.beginPath();
    ctx.ellipse(x, y, 3 + random() * 9, 2 + random() * 5, random() * Math.PI, 0, Math.PI * 2);
    ctx.fill();
  }
}

function barkTexture(): THREE.CanvasTexture | null {
  return makeAtlas("foliage-bark-v2", 256, 733, paintBark);
}

function paintContactShadow(
  ctx: CanvasRenderingContext2D,
  size: number,
  random: () => number,
): void {
  const draw = (x: number, y: number, radius: number, alpha: number) => {
    const gradient = ctx.createRadialGradient(x, y, 0, x, y, radius);
    gradient.addColorStop(0, `rgba(255,255,255,${alpha})`);
    gradient.addColorStop(0.5, `rgba(255,255,255,${alpha * 0.6})`);
    gradient.addColorStop(0.8, `rgba(255,255,255,${alpha * 0.18})`);
    gradient.addColorStop(1, "rgba(255,255,255,0)");
    ctx.fillStyle = gradient;
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.fill();
  };
  draw(size / 2, size / 2, size * 0.48, 0.9);
  for (let index = 0; index < 7; index += 1) {
    const angle = random() * Math.PI * 2;
    const distance = size * (0.14 + random() * 0.16);
    draw(
      size / 2 + Math.cos(angle) * distance,
      size / 2 + Math.sin(angle) * distance,
      size * (0.16 + random() * 0.12),
      0.1 + random() * 0.14,
    );
  }
}

function contactShadowTexture(): THREE.CanvasTexture | null {
  return makeAtlas("foliage-contact-v2", 256, 811, paintContactShadow);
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
  const margin = options.margin ?? 1.1;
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
    if (prop.position.y > 0.6) continue;
    const radius = prop.kind === "tree" ? (options.treeRadius ?? 1.7) : 1.5;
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
    const spread = 0.9 + random() * 2.1;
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
        scaleY: scale * (0.9 + random() * 0.24),
        scaleZ: scale,
        yaw: random() * Math.PI * 2,
        leanX: (random() - 0.5) * 0.1,
        leanZ: (random() - 0.5) * 0.1,
        shadow: 0,
        tint: options.tint(random),
      });
    }
  }
  return points;
}

/** 草的实例色：整体压到 0.8~1.0，色相做极轻微的冷暖漂移，避免一片死绿。 */
const grassTint = (random: () => number): THREE.Color => {
  const shade = 0.8 + random() * 0.2;
  return new THREE.Color(shade * 0.99, shade * 1.02, shade * 0.9);
};

const flowerTint = (random: () => number): THREE.Color => {
  const shade = 0.88 + random() * 0.16;
  return new THREE.Color(shade, shade * 0.99, shade * 0.97);
};

/** 蕨叶图集是中性的，绿色完全由实例色给出，方便按光照/湿度做深浅变化。 */
const fernTint = (random: () => number): THREE.Color => {
  return new THREE.Color(
    0.52 + random() * 0.16,
    0.7 + random() * 0.16,
    0.42 + random() * 0.12,
  );
};

/* ------------------------------------------------------------------ */
/* 几何：卡片 / 草簇 / 花簇                                            */
/* ------------------------------------------------------------------ */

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

/** 图集单元 → UV 区间（CanvasTexture flipY 已考虑）。 */
function cellUv(cell: number): { u0: number; v0: number; span: number } {
  const cellX = cell % 2;
  const cellY = Math.floor(cell / 2);
  return {
    u0: cellX * 0.5 + ATLAS_INSET,
    v0: 1 - (cellY + 1) * 0.5 + ATLAS_INSET,
    span: 0.5 - ATLAS_INSET * 2,
  };
}

function remapUvToCell(geometry: THREE.BufferGeometry, cell: number): void {
  const uv = geometry.getAttribute("uv") as THREE.BufferAttribute;
  const { u0, v0, span } = cellUv(cell);
  for (let index = 0; index < uv.count; index += 1) {
    uv.setXY(index, u0 + uv.getX(index) * span, v0 + uv.getY(index) * span);
  }
  uv.needsUpdate = true;
}

/**
 * 草簇顶盘：一个微隆的圆盘（俯视时补足体积）。
 * 没有它，交叉卡片从高处看只剩几条竖线，草就成了「牌子」而不是「草团」。
 */
function makeDome(cell: number, radius: number, lift: number): THREE.BufferGeometry {
  const geometry = new THREE.CircleGeometry(radius, 7);
  geometry.deleteAttribute("normal");
  remapUvToCell(geometry, cell);
  const position = geometry.getAttribute("position") as THREE.BufferAttribute;
  const colors: number[] = [];
  const bends: number[] = [];
  for (let index = 0; index < position.count; index += 1) {
    const distance = Math.hypot(position.getX(index), position.getY(index));
    const edge = Math.min(1, distance / Math.max(0.001, radius));
    if (index === 0) position.setZ(index, lift);
    else position.setZ(index, lift * (1 - edge));
    const shade = 1 - edge * 0.24;
    colors.push(shade, shade, shade);
    bends.push(0.85 - edge * 0.35);
  }
  position.needsUpdate = true;
  geometry.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
  geometry.setAttribute("aBend", new THREE.Float32BufferAttribute(bends, 1));
  geometry.rotateX(-Math.PI / 2);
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

function buildGrassClump(seed: number, sizeScale: number): THREE.BufferGeometry {
  const random = createRng(seed);
  const cards: THREE.BufferGeometry[] = [];
  for (let index = 0; index < 3; index += 1) {
    const card = makeCard({
      cell: index,
      // 卡片长宽比贴近贴图里草团的轮廓（≈1.5:1），草团不会被拉成扁片
      width: (0.92 + random() * 0.26) * sizeScale,
      height: (0.6 + random() * 0.16) * sizeScale,
      bend: 0.04 + random() * 0.05,
      segments: 2,
      rootShade: 0.5,
    });
    card.rotateY((index / 3) * Math.PI * 2 + (random() - 0.5) * 0.5);
    card.rotateZ((random() - 0.5) * 0.1);
    // 往地下埋 6cm：草根与地面之间不会出现一条硬边
    card.translate((random() - 0.5) * 0.1, -0.06 * sizeScale, (random() - 0.5) * 0.1);
    cards.push(card);
  }
  const dome = makeDome(3, 0.46 * sizeScale, 0.1 * sizeScale);
  dome.translate(0, 0.26 * sizeScale, 0);
  cards.push(dome);
  return mergeCards(cards);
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
      width: (0.36 + random() * 0.12) * sizeScale,
      height: (0.5 + random() * 0.18) * sizeScale,
      bend: 0.02 + random() * 0.05,
      segments: 2,
      rootShade: 0.55,
    });
    card.rotateY((index / cells.length) * Math.PI * 2 + (random() - 0.5) * 0.9);
    card.translate((random() - 0.5) * 0.1, -0.03, (random() - 0.5) * 0.1);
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
      width: 0.5 + random() * 0.22,
      height: 0.62 + random() * 0.3,
      bend: 0.16 + random() * 0.16,
      segments: 3,
      rootShade: 0.46,
    });
    // 先向外倾，再绕 Y 排布，六片叶自然张成莲座状
    card.rotateX(0.34 + random() * 0.3);
    card.rotateY((index / fronds) * Math.PI * 2 + (random() - 0.5) * 0.5);
    card.translate((random() - 0.5) * 0.12, -0.04, (random() - 0.5) * 0.12);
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
      width: 11,
      height: 17,
      bend: 0.1,
      segments: 2,
      rootShade: 0.72,
    });
    card.rotateY(index * Math.PI * 0.5 + (random() - 0.5) * 0.5);
    return card;
  });
  const merged = mergeCards(cards);
  // 稍微埋进地面，避免底部出现一条硬边
  merged.translate(0, -0.5, 0);
  return merged;
}

/* ------------------------------------------------------------------ */
/* 假山：噪声位移的低面数岩块 + 顶部苔藓                                */
/* ------------------------------------------------------------------ */

/** 三频正弦叠加的伪噪声，足够做石头表面的起伏，且完全确定性。 */
function rockNoise(x: number, y: number, z: number): number {
  return (
    Math.sin(x * 1.7 + y * 2.3 + z * 1.9) * 0.5 +
    Math.sin(x * 3.4 - y * 1.3 + z * 2.7) * 0.3 +
    Math.sin(x * 6.7 + y * 5.1 - z * 4.2) * 0.2
  );
}

/**
 * 岩块：二十面体细分 1 级（80 面）→ 顶点位移 → 底部压平 → 顶面苔藓色。
 * 面数极低，但平直着色 + 苔藓渐变足以在边缘连成一道岩壁（假山）。
 */
function buildBoulder(seed: number): THREE.BufferGeometry {
  const random = createRng(seed);
  const geometry = new THREE.IcosahedronGeometry(1, 1);
  const position = geometry.getAttribute("position") as THREE.BufferAttribute;
  const colors = new Float32Array(position.count * 3);
  const rock = new THREE.Color("#6f6a75");
  const rockLight = new THREE.Color("#8d8794");
  const moss = new THREE.Color("#4d612f");
  const color = new THREE.Color();
  const vertex = new THREE.Vector3();
  for (let index = 0; index < position.count; index += 1) {
    vertex.set(position.getX(index), position.getY(index), position.getZ(index));
    const noise = rockNoise(vertex.x * 1.6, vertex.y * 1.6, vertex.z * 1.6) * 0.5 + 0.5;
    vertex.multiplyScalar(0.76 + noise * 0.42);
    // 底面削平：石头坐在地上而不是「浮」在地上
    vertex.y = Math.max(vertex.y, -0.42);
    position.setXYZ(index, vertex.x, vertex.y, vertex.z);
    const up = Math.min(1, Math.max(0, (vertex.y + 0.42) / 1.1));
    const mossy = Math.pow(up, 1.6) * (0.4 + noise * 0.6);
    color.copy(rock).lerp(rockLight, noise * 0.7).lerp(moss, mossy * 0.85);
    colors[index * 3] = color.r;
    colors[index * 3 + 1] = color.g;
    colors[index * 3 + 2] = color.b;
  }
  position.needsUpdate = true;
  geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
  geometry.computeVertexNormals();
  // 每块石头做一点非均匀形变，避免所有石头都是同一个球
  geometry.scale(0.9 + random() * 0.4, 0.72 + random() * 0.42, 0.9 + random() * 0.4);
  return geometry;
}

/* ------------------------------------------------------------------ */
/* 材质：风场 / 交互 / 抗闪烁 / 透光                                    */
/* ------------------------------------------------------------------ */

interface FoliageMaterialOptions {
  map: THREE.Texture | null;
  alphaTest: number;
  /** 顶部摆动幅度（米，aBend=1 时） */
  sway: number;
  /** 高频抖动占比 */
  flutter: number;
  /** 法线向上混合比例：薄片在任意角度都不会背光死黑 */
  normalUp: number;
  /** 叶片透光强度；过大就会整片发白，这里只取很轻的一点 */
  translucency?: number;
  roughness?: number;
  fadeNear?: number;
  fadeFar?: number;
  /** 只在中远距离出现（粗粒度 LOD 层，避免近处堆叠过 draw） */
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
    roughness = 0.96,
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
  const fadeBlock =
    fadeLines.length > 0 ? `#ifdef USE_INSTANCING\n${fadeLines.join("\n")}\n#endif` : "";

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
        // 慢速、大波长的阵风 + 常驻风压：草成片缓慢起伏，而不是各自乱抖
        float windPhase = uWindTime * 0.8 + dot(iRoot, vec2(0.13, 0.10));
        float windGust = sin(windPhase) * 0.55 + sin(windPhase * 0.43 + 1.7) * 0.30;
        float windFlutter = sin(uWindTime * 3.0 + iRoot.x * 0.9 + position.y * 5.5 + position.x * 2.0);
        vec3 windWorld = vec3(0.36 + windGust * 0.55 + windFlutter * ${flutter.toFixed(3)}, 0.0,
                              0.16 + cos(windPhase * 0.81 + 0.6) * 0.28);

        // 角色交互：脚下草丛被推开（径向）+ 沿移动方向倾倒
        vec2 toPlayer = iRoot - uPlayer.xy;
        float playerDist = length(toPlayer);
        float pushMask = 1.0 - smoothstep(0.6 * uPush, 2.6 * uPush, playerDist);
        vec2 pushDir = playerDist > 0.001 ? toPlayer / playerDist : vec2(0.0);
        float velLen = length(uPlayer.zw);
        vec2 wakeDir = velLen > 0.05 ? uPlayer.zw / velLen : vec2(0.0);
        windWorld.xz += (pushDir * 0.8 + wakeDir * min(velLen, 4.0) * 0.24) * pushMask * pushMask * 1.4;

        float windBend = pow(aBend, 1.6) * ${sway.toFixed(3)};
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
      .replace(
        "#include <alphatest_fragment>",
        `#ifdef USE_ALPHATEST
          float vegEdge = max(fwidth(diffuseColor.a) * 0.5, 0.003);
          diffuseColor.a = smoothstep(alphaTest - vegEdge, alphaTest + vegEdge * 1.2, diffuseColor.a);
          // 远处细叶 mip 后覆盖率下降，轻微补密；补太多会发灰
          diffuseColor.a *= 1.0 + smoothstep(12.0, 34.0, length(vViewPosition)) * 0.24;
          diffuseColor.a = clamp(diffuseColor.a, 0.0, 1.0);
          if (diffuseColor.a < 0.02) discard;
        #endif`,
      );
    if (translucency > 0) {
      shader.fragmentShader = shader.fragmentShader.replace(
        "#include <lights_fragment_end>",
        `#include <lights_fragment_end>
        vec3 sunDirView = normalize((viewMatrix * vec4(-0.4507, 0.8260, 0.3380, 0.0)).xyz);
        float backlight = max(-dot(normalize(vViewPosition), sunDirView), 0.0);
        reflectedLight.directDiffuse +=
          diffuseColor.rgb * vec3(1.0, 0.92, 0.76) * pow(backlight, 2.6) * ${translucency.toFixed(3)};`,
      );
    }
  };
  material.customProgramCacheKey = () =>
    `foliage-v5:${sway}:${flutter}:${normalUp}:${translucency}:${fadeNear}:${fadeFar}:${fadeInNear}:${fadeInFar}:${alphaTest}`;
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

/** 风场权重：离地越高摆得越多，根部完全固定，树干不会被「拔起来」。 */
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

const BARK_COLORS = ["#6b5a45", "#75634c", "#5d4e3c", "#7d6b56"] as const;
const SHRUB_LEAF_COLORS = ["#4f6538", "#5a7140", "#657c4a", "#465c31"] as const;
const BLOSSOM_COLORS = ["#c4738f", "#d08aa1", "#b86787", "#dd9bb0"] as const;
/** 树的参考高度：风场权重、叶片尺寸都以它为准 */
const TREE_HEIGHT_REF = 9;

/**
 * 成树：粗主干 + 板根 + 两层分枝 + 大叶簇。
 * 关键是叶簇要「大而多」——叶子卡片只有一捧大小，树冠要由几十捧堆出来，
 * 否则远看就是一根棍子上插了几片叶子（刚发芽的观感）。
 */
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
    // 6 边圆柱：低面数但在树皮贴图下已经足够圆润
    const geometry = new THREE.CylinderGeometry(rTo, rFrom, length, 6, 1, true);
    geometry.translate(0, length / 2, 0);
    geometry.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(up, direction));
    geometry.translate(from.x, from.y, from.z);
    color.set(BARK_COLORS[Math.floor(random() * BARK_COLORS.length)]!);
    setVertexColor(geometry, color);
    setBendFromHeight(geometry, TREE_HEIGHT_REF, 0.32);
    trunkParts.push(geometry);
  };

  const pushLeaf = (anchor: THREE.Vector3, spread: number, sizeMin: number, sizeMax: number) => {
    // 一张卡片 = 图集里的一捧叶片，所以尺寸是「一捧」而不是单片叶
    const size = sizeMin + random() * (sizeMax - sizeMin);
    const geometry = new THREE.PlaneGeometry(size, size * (0.82 + random() * 0.34), 1, 1);
    remapUvToCell(geometry, Math.floor(random() * 4));
    // 顶点色只保留中性明暗，色相交给每棵树的实例色
    const brightness = 0.6 + random() * 0.34;
    color.setRGB(brightness * 0.97, brightness, brightness * 0.88);
    setVertexColor(geometry, color);
    geometry.applyQuaternion(
      new THREE.Quaternion().setFromEuler(
        new THREE.Euler(random() * Math.PI * 2, random() * Math.PI * 2, random() * Math.PI * 2),
      ),
    );
    const direction = new THREE.Vector3(
      random() - 0.5,
      (random() - 0.2) * 1.1,
      random() - 0.5,
    ).normalize();
    const position = anchor
      .clone()
      .addScaledVector(direction, spread * (0.15 + Math.sqrt(random()) * 0.95));
    geometry.translate(position.x, position.y, position.z);
    setConstantBend(geometry, 0.55 + random() * 0.4);
    leafParts.push(geometry);
  };

  const addCanopy = (anchor: THREE.Vector3, radius: number, count: number) => {
    for (let index = 0; index < count; index += 1) {
      pushLeaf(anchor, radius, radius * 0.72, radius * 1.15);
    }
  };

  const growLimb = (
    from: THREE.Vector3,
    direction: THREE.Vector3,
    length: number,
    radius: number,
    depth: number,
  ) => {
    const mid = from.clone().addScaledVector(direction, length * 0.5);
    mid.x += (random() - 0.5) * 0.28;
    mid.z += (random() - 0.5) * 0.28;
    const end = mid.clone().addScaledVector(direction, length * 0.5);
    end.x += (random() - 0.5) * 0.3;
    end.z += (random() - 0.5) * 0.3;
    end.y += length * 0.1;
    addSegment(from, mid, radius, radius * 0.8);
    addSegment(mid, end, radius * 0.8, radius * 0.55);

    // 枝条中段也挂叶，树冠内部不会透光成空心的
    for (let index = 0; index < 7; index += 1) {
      pushLeaf(mid.clone().lerp(end, 0.2 + random() * 0.8), 0.8, 1.0, 1.6);
    }

    if (depth === 0) {
      addCanopy(end, 1.5 + random() * 0.7, 26 + Math.floor(random() * 10));
      return;
    }
    for (let index = 0; index < 2; index += 1) {
      const axis = new THREE.Vector3(
        random() - 0.5,
        random() - 0.5,
        random() - 0.5,
      ).normalize();
      const child = direction.clone().applyAxisAngle(axis, 0.45 + random() * 0.45);
      child.y = Math.max(child.y, 0.18);
      child.normalize();
      growLimb(end, child, length * (0.58 + random() * 0.16), radius * 0.58, depth - 1);
    }
  };

  // 主干：3.2~3.8m，基部 0.34m —— 与 8~9m 的树冠比例协调，不是幼苗
  const trunkTop = new THREE.Vector3(
    (random() - 0.5) * 0.5,
    3.2 + random() * 0.7,
    (random() - 0.5) * 0.5,
  );
  addSegment(new THREE.Vector3(0, -0.12, 0), trunkTop, 0.34, 0.2);

  // 板根：从树干基部斜插入地面，是「成树」最直观的形体特征
  for (let index = 0; index < 5; index += 1) {
    const angle = (index / 5) * Math.PI * 2 + random() * 0.6;
    addSegment(
      new THREE.Vector3(Math.cos(angle) * 0.14, 0.7, Math.sin(angle) * 0.14),
      new THREE.Vector3(
        Math.cos(angle) * (0.7 + random() * 0.35),
        -0.08,
        Math.sin(angle) * (0.7 + random() * 0.35),
      ),
      0.14,
      0.05,
    );
  }

  const limbs = 4;
  for (let index = 0; index < limbs; index += 1) {
    const angle = (index / limbs) * Math.PI * 2 + random() * 0.7;
    const direction = new THREE.Vector3(
      Math.cos(angle) * 0.62,
      1,
      Math.sin(angle) * 0.62,
    ).normalize();
    growLimb(
      trunkTop.clone().add(new THREE.Vector3(0, -0.35 + random() * 0.5, 0)),
      direction,
      2.4 + random() * 0.7,
      0.17 + random() * 0.04,
      1,
    );
  }

  return {
    trunk: mergeCards(trunkParts, false),
    leaves: mergeCards(leafParts),
  };
}

/** 程序化灌木：细枝 + 密集叶团；flowering 变体混入花色。 */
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
    color.set("#655b3f");
    setVertexColor(geometry, color);
    setBendFromHeight(geometry, 1.4, 0.4);
    stems.push(geometry);
  };

  const stemCount = 9 + Math.floor(random() * 4);
  for (let index = 0; index < stemCount; index += 1) {
    const angle = (index / stemCount) * Math.PI * 2 + random() * 0.6;
    const length = 0.55 + random() * 0.45;
    addStem(
      new THREE.Vector3(0, 0, 0),
      new THREE.Vector3(
        Math.cos(angle) * length * 0.6,
        length,
        Math.sin(angle) * length * 0.6,
      ),
      0.018 + random() * 0.01,
    );
  }

  const leafCount = 150 + Math.floor(random() * 50);
  for (let index = 0; index < leafCount; index += 1) {
    const size = 0.44 + random() * 0.3;
    const geometry = new THREE.PlaneGeometry(size, size, 1, 1);
    remapUvToCell(geometry, Math.floor(random() * 4));
    const blossom = flowering && random() < 0.34;
    color.set(
      blossom
        ? BLOSSOM_COLORS[Math.floor(random() * BLOSSOM_COLORS.length)]!
        : SHRUB_LEAF_COLORS[Math.floor(random() * SHRUB_LEAF_COLORS.length)]!,
    );
    color.offsetHSL((random() - 0.5) * 0.03, (random() - 0.5) * 0.06, (random() - 0.5) * 0.08);
    setVertexColor(geometry, color);
    geometry.applyQuaternion(
      new THREE.Quaternion().setFromEuler(
        new THREE.Euler(random() * Math.PI * 2, random() * Math.PI * 2, random() * Math.PI * 2),
      ),
    );
    const angle = random() * Math.PI * 2;
    const height = 0.14 + random() * 1.0;
    const radius = Math.sqrt(random()) * (0.82 - Math.abs(height - 0.5) * 0.26);
    geometry.translate(Math.cos(angle) * radius, height, Math.sin(angle) * radius);
    setConstantBend(geometry, 0.4 + random() * 0.4);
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

/** 叶色由实例色决定（顶点色是中性的），同一套几何可绿可粉紫。 */
const TREE_LEAF_GREENS = ["#7d9459", "#6d894c", "#89a066", "#5f7b44", "#83a05e"] as const;
const TREE_LEAF_ACCENTS = ["#c08fb0", "#ac8bd0", "#cfa0c0", "#9d86c8"] as const;

function makeTreePlacement(
  x: number,
  y: number,
  z: number,
  scale: number,
  accent: boolean,
  random: () => number,
): FoliagePoint {
  const palette = accent ? TREE_LEAF_ACCENTS : TREE_LEAF_GREENS;
  const tint = new THREE.Color(palette[Math.floor(random() * palette.length)]!);
  tint.multiplyScalar(0.92 + random() * 0.16);
  return {
    x,
    y,
    z,
    scaleX: scale * (0.92 + random() * 0.16),
    scaleY: scale * (0.92 + random() * 0.2),
    scaleZ: scale * (0.92 + random() * 0.16),
    yaw: random() * Math.PI * 2,
    leanX: (random() - 0.5) * 0.05,
    leanZ: (random() - 0.5) * 0.05,
    shadow: 2.6 * scale + random() * 0.8,
    tint,
  };
}

/** 场地内的 12 棵景观树：略微放大，每 5 棵有一棵粉紫叶。 */
const TREE_PLACEMENTS: FoliagePoint[] = TREE_PROPS.map((prop, index) => {
  const random = createRng(5209 + index * 977);
  const scale = (prop.scale ?? 1) * (0.9 + random() * 0.14);
  return makeTreePlacement(
    prop.position.x,
    prop.position.y,
    prop.position.z,
    scale,
    index % 5 === 1,
    random,
  );
});

/**
 * 在「可玩区正方形」之外的一圈环带上取点（含四角）。
 * 不能用圆环：半径 50m 的圆在 45° 方向只有 35m，会落进街道里 ——
 * 树、岩块、边界草垫都必须贴着正方形边界往外排。
 */
function scatterRingBand(
  random: () => number,
  count: number,
  minOut: number,
  maxOut: number,
): Array<{ x: number; z: number }> {
  const points: Array<{ x: number; z: number }> = [];
  const reach = Math.max(HALF_WIDTH, HALF_DEPTH) + maxOut;
  for (let index = 0; index < count; index += 1) {
    const side = Math.floor(random() * 4);
    const out = minOut + random() * (maxOut - minOut);
    const along = (random() * 2 - 1) * reach;
    if (side === 0) points.push({ x: along, z: HALF_DEPTH + out });
    else if (side === 1) points.push({ x: along, z: -HALF_DEPTH - out });
    else if (side === 2) points.push({ x: HALF_WIDTH + out, z: along });
    else points.push({ x: -HALF_WIDTH - out, z: along });
  }
  return points;
}

/**
 * 边界林带：种在可玩区（±48m）之外的一圈环带上，
 * 玩家走不过去，所以不需要额外碰撞；但它们在 20m 内，是真实几何而不是 impostor，
 * 从任何角度看都是「丛林边缘」。
 */
const RING_TREE_PLACEMENTS: FoliagePoint[] = (() => {
  const random = createRng(6607);
  const spots = scatterRingBand(random, 56, 1.5, 17);
  return spots.map((spot, index) => {
    const scale = 0.95 + random() * 0.4;
    return makeTreePlacement(
      spot.x,
      0,
      spot.z,
      scale,
      index % 11 === 4,
      random,
    );
  });
})();

/** 全部真实几何树：场地内 + 边界林带。 */
const ALL_TREE_PLACEMENTS: FoliagePoint[] = [...TREE_PLACEMENTS, ...RING_TREE_PLACEMENTS];

const SHRUB_PLACEMENTS: FoliagePoint[] = SHRUB_PROPS.map((prop, index) => {
  const random = createRng(7103 + index * 613);
  const scale = (prop.scale ?? 1) * (1.35 + random() * 0.3);
  return {
    x: prop.position.x,
    y: prop.position.y,
    z: prop.position.z,
    scaleX: scale * (0.92 + random() * 0.2),
    scaleY: scale * (0.86 + random() * 0.3),
    scaleZ: scale * (0.92 + random() * 0.2),
    yaw: random() * Math.PI * 2,
    leanX: (random() - 0.5) * 0.07,
    leanZ: (random() - 0.5) * 0.07,
    shadow: 1.6 + random() * 0.7,
    tint: new THREE.Color(
      0.88 + random() * 0.16,
      0.9 + random() * 0.14,
      0.84 + random() * 0.16,
    ),
  };
});

/** 野灌木：撒在建筑与道路之间的缝隙里，把广场边缘的「空草地」填成林下植被。 */
const WILD_SHRUBS: FoliagePoint[] = scatterClusters(883, 58, 2, 4, {
  plaza: true,
  road: true,
  treeRadius: 1.1,
  scaleMin: 0.9,
  scaleMax: 1.5,
  tint: (random) => new THREE.Color(0.9 + random() * 0.12, 0.92 + random() * 0.1, 0.86),
});

/** 远景林带：小镇之外的一圈树墙，越远越稀、越大，配合雾形成层层退远的森林。 */
const FOREST_PLACEMENTS: FoliagePoint[] = (() => {
  const random = createRng(9001);
  const points: FoliagePoint[] = [];
  const place = (spots: Array<{ x: number; z: number }>, baseScale: number) => {
    for (const spot of spots) {
      // 距边界的距离决定尺寸：越远的树越大，读起来才有纵深
      const out =
        Math.max(Math.abs(spot.x), Math.abs(spot.z)) -
        Math.max(HALF_WIDTH, HALF_DEPTH);
      const depth = Math.min(1, Math.max(0, out) / 120);
      const scale = baseScale + random() * 0.34 + depth * 0.6;
      const shade = 0.9 + random() * 0.22;
      points.push({
        x: spot.x,
        y: 0,
        z: spot.z,
        scaleX: scale * (0.9 + random() * 0.2),
        scaleY: scale * (0.92 + random() * 0.24),
        scaleZ: scale * (0.9 + random() * 0.2),
        yaw: random() * Math.PI * 2,
        leanX: (random() - 0.5) * 0.03,
        leanZ: (random() - 0.5) * 0.03,
        shadow: 0,
        // 贴图本身已有明暗，实例色只做轻微冷暖变化，避免二次相乘变脏
        tint: new THREE.Color(shade * 0.94, shade, shade * 0.88),
      });
    }
  };
  place(scatterRingBand(random, 150, 18, 45), 0.72);
  place(scatterRingBand(random, 170, 45, 150), 0.92);
  return points;
})();

interface BoulderPoint extends FoliagePoint {
  variant: number;
}

/**
 * 假山：地图边界外 46~57m 的岩壁群（玩家越不过边界，不需要碰撞），
 * 以及场地内零星的小石块。岩块在雾里连成起伏的轮廓，把「草坪边界」藏掉。
 */
const BOULDER_POINTS: BoulderPoint[] = (() => {
  const random = createRng(6613);
  const points: BoulderPoint[] = [];

  const rockTint = (): THREE.Color => {
    const shade = 0.86 + random() * 0.24;
    return new THREE.Color(shade * 0.98, shade * 0.97, shade);
  };

  // 边界岩壁：16 组，每组 3~6 块，大小错落，沿正方形边界外一圈排布
  const centers = scatterRingBand(random, 16, 2, 11);
  centers.forEach((center, cluster) => {
    const count = 3 + Math.floor(random() * 4);
    for (let index = 0; index < count; index += 1) {
      const spreadAngle = random() * Math.PI * 2;
      const distance = Math.sqrt(random()) * 3.4;
      const size = 1.0 + random() * 2.3;
      points.push({
        x: center.x + Math.cos(spreadAngle) * distance,
        y: 0,
        z: center.z + Math.sin(spreadAngle) * distance,
        scaleX: size * (0.85 + random() * 0.55),
        scaleY: size * (0.66 + random() * 0.62),
        scaleZ: size * (0.85 + random() * 0.55),
        yaw: random() * Math.PI * 2,
        leanX: (random() - 0.5) * 0.1,
        leanZ: (random() - 0.5) * 0.1,
        shadow: size * 1.7,
        tint: rockTint(),
        variant: (index + cluster) % 3,
      });
    }
  });

  // 场地内小石块：贴着建筑/路缘，不挡路
  const small = scatterPoints(211, 46, HALF_WIDTH, HALF_DEPTH, (x, z) =>
    isDecorBlocked(x, z, { plaza: false, road: true, margin: 0.8 }),
  );
  for (const point of small) {
    const size = 0.3 + point.scale * 0.35;
    points.push({
      x: point.x,
      y: 0,
      z: point.z,
      scaleX: size * (0.9 + point.tint * 0.3),
      scaleY: size * (0.7 + point.tint * 0.4),
      scaleZ: size * (0.9 + (1 - point.tint) * 0.3),
      yaw: point.rotation,
      leanX: (point.tint - 0.5) * 0.2,
      leanZ: (point.rotation % 1 - 0.5) * 0.2,
      shadow: size * 1.9,
      tint: rockTint(),
      variant: Math.floor(point.tint * 3) % 3,
    });
  }
  return points;
})();

/** 所有需要接地阴影的植被/岩块，合并成一次 draw call。 */
const SHADOW_POINTS: FoliagePoint[] = [
  ...ALL_TREE_PLACEMENTS,
  ...SHRUB_PLACEMENTS,
  ...WILD_SHRUBS,
  ...BOULDER_POINTS,
].filter((point) => point.shadow > 0);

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

/**
 * 草场：近景 / 高草 / 中景草垫 / 边界草垫 四层。
 * 四层用同一套贴图与卡片结构，只在尺寸、密度、淡入淡出距离上分工，
 * 所以 LOD 切换时轮廓不会突变。
 */
function GrassField() {
  const texture = useMemo(() => grassAtlasTexture(), []);
  const geometryA = useMemo(() => buildGrassClump(17, 1), []);
  const geometryB = useMemo(() => buildGrassClump(29, 1), []);
  const tallGeometry = useMemo(() => buildGrassClump(41, 1.15), []);
  const carpetGeometry = useMemo(() => buildGrassClump(53, 1.4), []);
  const material = useMemo(
    () =>
      texture
        ? createFoliageMaterial({
            map: texture,
            alphaTest: 0.3,
            sway: 0.1,
            flutter: 0.35,
            normalUp: 0.25,
            translucency: 0.12,
            roughness: 1,
            fadeNear: 26,
            fadeFar: 40,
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
            sway: 0.13,
            flutter: 0.3,
            normalUp: 0.3,
            translucency: 0.14,
            roughness: 1,
            fadeNear: 24,
            fadeFar: 38,
          })
        : null,
    [texture],
  );
  const carpetMaterial = useMemo(
    () =>
      texture
        ? createFoliageMaterial({
            map: texture,
            alphaTest: 0.3,
            sway: 0.14,
            flutter: 0.26,
            normalUp: 0.35,
            translucency: 0.14,
            roughness: 1,
            fadeInNear: 16,
            fadeInFar: 30,
            fadeNear: 58,
            fadeFar: 84,
          })
        : null,
    [texture],
  );
  const outerMaterial = useMemo(
    () =>
      texture
        ? createFoliageMaterial({
            map: texture,
            alphaTest: 0.3,
            sway: 0.14,
            flutter: 0.24,
            normalUp: 0.35,
            translucency: 0.14,
            roughness: 1,
            fadeNear: 90,
            fadeFar: 120,
          })
        : null,
    [texture],
  );
  const points = useMemo(
    () =>
      scatterClusters(101, 1900, 9, 14, {
        plaza: true,
        road: true,
        scaleMin: 0.82,
        scaleMax: 1.28,
        tint: grassTint,
      }),
    [],
  );
  const tallPoints = useMemo(
    () =>
      scatterClusters(137, 220, 4, 9, {
        plaza: true,
        road: true,
        scaleMin: 0.95,
        scaleMax: 1.35,
        tint: grassTint,
      }),
    [],
  );
  const carpetPoints = useMemo(
    () =>
      scatterClusters(167, 720, 4, 8, {
        plaza: true,
        road: true,
        scaleMin: 0.9,
        scaleMax: 1.2,
        tint: grassTint,
      }),
    [],
  );
  const outerPoints = useMemo(() => {
    const random = createRng(1789);
    // 可玩区正方形之外的一圈草垫：接住小镇边界到远景林带之间的地面
    const spots = scatterRingBand(random, 1000, -4, 14);
    return spots.map((spot) => {
      const scale = 1.0 + random() * 0.6;
      return {
        x: spot.x,
        y: 0,
        z: spot.z,
        scaleX: scale,
        scaleY: scale * (0.9 + random() * 0.3),
        scaleZ: scale,
        yaw: random() * Math.PI * 2,
        leanX: (random() - 0.5) * 0.1,
        leanZ: (random() - 0.5) * 0.1,
        shadow: 0,
        tint: grassTint(random),
      } satisfies FoliagePoint;
    });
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

function WildflowerField({ seed, cells }: { seed: number; cells: readonly number[] }) {
  const texture = useMemo(() => flowerAtlasTexture(), []);
  const geometry = useMemo(() => buildFlowerClump(cells, seed, 1), [cells, seed]);
  const material = useMemo(
    () =>
      texture
        ? createFoliageMaterial({
            map: texture,
            alphaTest: 0.32,
            sway: 0.09,
            flutter: 0.4,
            normalUp: 0.45,
            translucency: 0.16,
            roughness: 1,
            fadeNear: 26,
            fadeFar: 38,
          })
        : null,
    [texture],
  );
  const points = useMemo(
    () =>
      scatterClusters(seed, 120, 4, 10, {
        plaza: true,
        road: true,
        scaleMin: 0.85,
        scaleMax: 1.2,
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
            sway: 0.08,
            flutter: 0.3,
            normalUp: 0.4,
            translucency: 0.28,
            roughness: 0.95,
            fadeNear: 26,
            fadeFar: 40,
          })
        : null,
    [texture],
  );
  const points = useMemo(
    () =>
      scatterClusters(557, 160, 3, 7, {
        plaza: true,
        road: true,
        treeRadius: 1.0,
        scaleMin: 0.85,
        scaleMax: 1.35,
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
      alphaTest: 0.34,
      sway: 0.22,
      flutter: 0.36,
      normalUp: 0.45,
      translucency: 0.28,
      roughness: 0.94,
    });
    const trunk = createFoliageMaterial({
      map: bark,
      alphaTest: 0,
      sway: 0.14,
      flutter: 0.12,
      normalUp: 0,
      roughness: 0.96,
      doubleSide: false,
    });
    const depth = new THREE.MeshDepthMaterial({
      map: leafTexture,
      alphaTest: 0.34,
      side: THREE.DoubleSide,
      depthPacking: THREE.RGBADepthPacking,
    });
    return { trunk, leaves, depth };
  }, [bark, leafTexture]);

  const groups = useMemo(
    () =>
      [0, 1, 2].map((variant) =>
        ALL_TREE_PLACEMENTS.filter((_, index) => index % 3 === variant),
      ),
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
            sway: 0.1,
            flutter: 0.38,
            normalUp: 0.5,
            translucency: 0.24,
            roughness: 0.96,
            fadeNear: 40,
            fadeFar: 58,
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
    () => [
      ...SHRUB_PLACEMENTS.filter((_, index) => SHRUB_PROPS[index]?.kind === "bush"),
      ...WILD_SHRUBS,
    ],
    [],
  );
  const flowerPoints = useMemo(
    () => SHRUB_PLACEMENTS.filter((_, index) => SHRUB_PROPS[index]?.kind === "flowers"),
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
        castShadow
        receiveShadow
      />
      <instancedMesh
        ref={flowerRef}
        args={[assets.flowering.leaves, material, flowerPoints.length]}
        frustumCulled={false}
        receiveShadow
      />
    </>
  );
}

/** 假山 / 石块：三套噪声位移岩块，按实例色做冷暖差异。 */
function Rockery() {
  const material = useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        vertexColors: true,
        roughness: 0.98,
        metalness: 0,
        flatShading: true,
      }),
    [],
  );
  const geometries = useMemo(() => [0, 1, 2].map((index) => buildBoulder(8801 + index * 331)), []);
  const groups = useMemo(
    () => [0, 1, 2].map((variant) => BOULDER_POINTS.filter((point) => point.variant === variant)),
    [],
  );
  const refs = useRef<(THREE.InstancedMesh | null)[]>([]);

  useEffect(() => {
    const dummy = new THREE.Object3D();
    groups.forEach((points, variant) => {
      const mesh = refs.current[variant];
      if (!mesh) return;
      points.forEach((point, index) => {
        // 岩块几何底面在 -0.42 附近，抬起来正好坐在地面上
        dummy.position.set(point.x, point.y + 0.36 * point.scaleY, point.z);
        dummy.rotation.set(point.leanX, point.yaw, point.leanZ);
        dummy.scale.set(point.scaleX, point.scaleY, point.scaleZ);
        dummy.updateMatrix();
        mesh.setMatrixAt(index, dummy.matrix);
        if (point.tint) mesh.setColorAt(index, point.tint);
      });
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    });
  }, [groups]);

  useDispose(() => {
    for (const geometry of geometries) geometry.dispose();
    material.dispose();
  }, [geometries, material]);

  return (
    <>
      {geometries.map((geometry, variant) => (
        <instancedMesh
          key={variant}
          ref={(mesh) => {
            refs.current[variant] = mesh;
          }}
          args={[geometry, material, (groups[variant] ?? []).length]}
          frustumCulled={false}
          castShadow
          receiveShadow
        />
      ))}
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
            color: "#1e2714",
            transparent: true,
            opacity: 0.4,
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
      dummy.position.set(point.x, 0.025, point.z);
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

function ForestBackdrop() {
  const texture = useMemo(() => forestTreeAtlasTexture(), []);
  const materials = useMemo(() => {
    if (!texture) return null;
    return [0, 1].map(
      () =>
        createFoliageMaterial({
          map: texture,
          alphaTest: 0.26,
          sway: 0.06,
          flutter: 0.08,
          normalUp: 0.3,
          translucency: 0.2,
          roughness: 1,
        }),
    );
  }, [texture]);
  const geometries = useMemo(
    () => [0, 1].map((cell) => buildTreeBillboard(1501 + cell * 97, cell)),
    [],
  );
  const groups = useMemo(
    () =>
      [0, 1].map((variant) =>
        FOREST_PLACEMENTS.filter((_, index) => index % 2 === variant),
      ),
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

/**
 * 远山：可玩区外的一圈低矮山脊，只做剪影。
 * 用顶点色 + 雾，不参与光照 —— 在 130~180m 处它本来就被雾吃掉大半，
 * 存在的意义是把「草地一路延伸到天边」的空旷感挡掉。
 */
function RidgeRing() {
  const geometry = useMemo(() => {
    const segments = 128;
    const random = createRng(3301);
    const positions: number[] = [];
    const colors: number[] = [];
    const indices: number[] = [];
    const base = new THREE.Color("#3f4c3c");
    const crest = new THREE.Color("#4d5c48");
    const color = new THREE.Color();
    const rows: Array<{ radius: number; y: number }> = [
      { radius: 112, y: -0.5 },
      { radius: 146, y: 0 },
      { radius: 178, y: 0 },
    ];
    for (let index = 0; index < segments; index += 1) {
      const angle = (index / segments) * Math.PI * 2;
      const height =
        13 +
        Math.sin(angle * 3.1 + 0.7) * 4.5 +
        Math.sin(angle * 7.3 + 1.9) * 2.6 +
        random() * 2.4;
      for (let row = 0; row < 3; row += 1) {
        const spec = rows[row]!;
        const y = row === 1 ? height : row === 2 ? height * 0.32 : spec.y;
        positions.push(Math.cos(angle) * spec.radius, y, Math.sin(angle) * spec.radius);
        color.copy(base).lerp(crest, row === 1 ? 1 : row === 2 ? 0.55 : 0.1);
        colors.push(color.r, color.g, color.b);
      }
    }
    for (let index = 0; index < segments; index += 1) {
      const next = (index + 1) % segments;
      const a = index * 3;
      const b = next * 3;
      indices.push(a, a + 1, b, b, a + 1, b + 1);
      indices.push(a + 1, a + 2, b + 1, b + 1, a + 2, b + 2);
    }
    const mesh = new THREE.BufferGeometry();
    mesh.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    mesh.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
    mesh.setIndex(indices);
    mesh.computeVertexNormals();
    return mesh;
  }, []);
  const material = useMemo(
    () =>
      new THREE.MeshBasicMaterial({
        vertexColors: true,
        side: THREE.DoubleSide,
        fog: true,
      }),
    [],
  );

  useDispose(() => {
    geometry.dispose();
    material.dispose();
  }, [geometry, material]);

  return <mesh geometry={geometry} material={material} frustumCulled={false} />;
}

/** 植被总入口：风场时钟 + 草 / 野花 / 蕨 / 树 / 灌木 / 假山 / 远景林带。 */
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
      <Rockery />
      <ContactShadowField points={SHADOW_POINTS} />
      <ForestBackdrop />
      <RidgeRing />
    </>
  );
}
