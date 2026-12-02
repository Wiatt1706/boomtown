"use client";

import { useEffect, useState } from "react";

export type QualityTier = "low" | "medium" | "high";
/** 自动档：运行时按 GPU 探测与像素预算解析成具体档位。 */
export type QualityMode = "auto" | QualityTier;
export type TouchControlMode = "auto" | "on" | "off";

/** 玩家可调设置；全部保存在 localStorage，刷新后保持。 */
export interface GameSettings {
  /** 主音量 0~1 */
  volume: number;
  /** 鼠标/手柄灵敏度倍率 0.4~2.5 */
  sensitivity: number;
  /** 垂直视角反转 */
  invertY: boolean;
  /** 基础视场角 */
  fov: number;
  /** 画质档位（auto = 按设备自动解析） */
  quality: QualityMode;
  /** 触屏控件开关策略 */
  touchControls: TouchControlMode;
  /** 是否显示受击方向提示 */
  damageDirection: boolean;
}

export interface QualityPreset {
  dprMin: number;
  dprMax: number;
  shadows: boolean;
  /** 阴影贴图边长：中/低档降低分辨率，阴影 pass 的填充开销随之下降 */
  shadowMapSize: number;
  bloom: boolean;
  ssao: boolean;
  /** 渲染像素预算（百万像素），限制 4K / 高 DPR 屏幕的缓冲面积 */
  pixelBudget: number;
  /** 动态分辨率每次调整的步长 */
  dprStep: number;
  /** 是否允许 auto 在最低 dpr 仍掉帧时下调档位 */
  autoDowngrade: boolean;
}

export const QUALITY_PRESETS: Record<QualityTier, QualityPreset> = {
  low: {
    dprMin: 0.7,
    dprMax: 1.0,
    shadows: false,
    shadowMapSize: 512,
    bloom: false,
    ssao: false,
    pixelBudget: 1.5,
    dprStep: 0.1,
    autoDowngrade: true,
  },
  medium: {
    dprMin: 0.85,
    dprMax: 1.4,
    shadows: true,
    shadowMapSize: 1024,
    bloom: false,
    ssao: false,
    pixelBudget: 4.2,
    dprStep: 0.1,
    autoDowngrade: true,
  },
  high: {
    dprMin: 1.0,
    dprMax: 1.6,
    shadows: true,
    shadowMapSize: 2048,
    bloom: true,
    ssao: true,
    pixelBudget: 6.0,
    dprStep: 0.1,
    autoDowngrade: true,
  },
};

export const QUALITY_LABELS: Record<QualityTier, string> = {
  low: "低",
  medium: "中",
  high: "高",
};

export interface GpuInfo {
  renderer: string;
  tier: QualityTier;
}

let gpuInfoCache: GpuInfo | null = null;

/** 只做字符串分类，不启动渲染；未知设备保守落中档。 */
function tierFromRenderer(renderer: string): QualityTier {
  const value = renderer.toLowerCase();
  if (/swiftshader|llvmpipe|software|basic render|mali|adreno|powervr/.test(value)) {
    return "low";
  }
  if (/intel.*arc/.test(value)) return "high";
  if (/intel/.test(value)) return "medium";
  if (/nvidia|geforce|amd|radeon|apple m/.test(value)) return "high";
  return "medium";
}

/** 客户端 GPU 探测：一次性 WebGL 上下文，读完后立即释放。 */
export function getGpuInfo(): GpuInfo {
  if (gpuInfoCache) return gpuInfoCache;
  if (typeof document === "undefined") {
    return { renderer: "unknown", tier: "medium" };
  }
  let renderer = "unknown";
  try {
    const canvas = document.createElement("canvas");
    const gl = canvas.getContext("webgl2") ?? canvas.getContext("webgl");
    if (gl) {
      const debugInfo = gl.getExtension("WEBGL_debug_renderer_info");
      renderer = String(
        debugInfo
          ? gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL)
          : gl.getParameter(gl.RENDERER),
      );
      gl.getExtension("WEBGL_lose_context")?.loseContext();
    }
  } catch {
    renderer = "unknown";
  }
  gpuInfoCache = { renderer, tier: tierFromRenderer(renderer) };
  return gpuInfoCache;
}

export function detectGpuTier(): QualityTier {
  return getGpuInfo().tier;
}

export interface ResolvedQuality {
  tier: QualityTier;
  preset: QualityPreset;
  auto: boolean;
}

/** auto 使用运行时覆盖档（默认探测结果）；显式档位永远按用户选择。 */
export function resolveQuality(
  mode: QualityMode,
  autoTier: QualityTier = "medium",
): ResolvedQuality {
  const tier = mode === "auto" ? autoTier : mode;
  return { tier, preset: QUALITY_PRESETS[tier], auto: mode === "auto" };
}

export const DEFAULT_SETTINGS: GameSettings = {
  volume: 0.7,
  sensitivity: 1,
  invertY: false,
  fov: 70,
  quality: "medium",
  touchControls: "auto",
  damageDirection: true,
};

const STORAGE_KEY = "boomtown.settings.v1";

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function sanitize(raw: Partial<GameSettings> | null): GameSettings {
  const merged = { ...DEFAULT_SETTINGS, ...(raw ?? {}) };
  return {
    volume: clamp(Number.isFinite(merged.volume) ? merged.volume : 0.7, 0, 1),
    sensitivity: clamp(
      Number.isFinite(merged.sensitivity) ? merged.sensitivity : 1,
      0.4,
      2.5,
    ),
    invertY: !!merged.invertY,
    fov: clamp(Number.isFinite(merged.fov) ? merged.fov : 70, 55, 95),
    quality:
      merged.quality === "auto" ||
      merged.quality === "low" ||
      merged.quality === "high"
        ? merged.quality
        : "medium",
    touchControls:
      merged.touchControls === "on" || merged.touchControls === "off"
        ? merged.touchControls
        : "auto",
    damageDirection: merged.damageDirection !== false,
  };
}

function load(): GameSettings {
  if (typeof window === "undefined") return DEFAULT_SETTINGS;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    return raw ? sanitize(JSON.parse(raw) as Partial<GameSettings>) : DEFAULT_SETTINGS;
  } catch {
    return DEFAULT_SETTINGS;
  }
}

let current: GameSettings = load();
const listeners = new Set<(settings: GameSettings) => void>();

export function getSettings(): GameSettings {
  return current;
}

export function updateSettings(patch: Partial<GameSettings>): void {
  const next = sanitize({ ...current, ...patch });
  if (JSON.stringify(next) === JSON.stringify(current)) return;
  current = next;
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(current));
    } catch {
      // 隐私模式下写入失败不影响本次会话
    }
  }
  for (const listener of listeners) listener(current);
}

export function subscribeSettings(listener: (settings: GameSettings) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** React 侧订阅：返回当前设置与更新函数。 */
export function useGameSettings(): [GameSettings, (patch: Partial<GameSettings>) => void] {
  const [value, setValue] = useState<GameSettings>(current);
  useEffect(() => subscribeSettings(setValue), []);
  return [value, updateSettings];
}
