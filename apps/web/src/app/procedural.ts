"use client";

/**
 * 程序化内容生成：全部零外部资源。
 *
 * - mulberry32 种子随机：装饰散布每次刷新位置一致，不会「满街乱跳」；
 * - CanvasTexture：地面石板/草地、墙面、屋顶、木箱、云朵都由代码绘制并缓存；
 * - 所有贴图只在浏览器端生成，服务端渲染阶段返回 null，组件自动回退纯色材质。
 */

import * as THREE from "three";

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

function makeTexture(key: string, size: number, seed: number, draw: Draw): THREE.CanvasTexture | null {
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
    texture.colorSpace = THREE.SRGBColorSpace;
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

/** 建筑外墙：抹灰噪点 + 层间分隔线，颜色随建筑风格变化。 */
export function wallTexture(style: string): THREE.CanvasTexture | null {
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

export interface ScatterPoint {
  x: number;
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
