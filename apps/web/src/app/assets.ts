"use client";

/**
 * 模型资产管线：清单 → 加载 → 实例化 → 回退。
 *
 * 约定（与 world 的 prop 数据对齐）：
 * - 资产放 `apps/web/public/models/`，清单是 `/models/manifest.json`；
 * - 模型米制、原点在底面中心、正面朝 +Z，其它情况用 scale / yawDeg / yOffset 校正；
 * - 清单没登记、或加载/解析失败，调用方继续用程序化几何 —— 零资产时画面与接入前等价。
 *
 * 碰撞不在这里定义：命中盒仍来自 `@boomtown/world`，服务端与人端共用同一份。
 * 这里只在开发环境拿模型包围盒和世界碰撞盒做一次比对告警，提示「模型和碰撞没贴合」。
 */
import { useEffect, useState } from "react";
import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { PROP_SOLIDS } from "@boomtown/world";

/** 单条模型登记项。 */
export interface ModelEntry {
  /** public 下的路径，例如 "/models/crate.glb" */
  file: string;
  /** 模型单位 → 米，默认 1 */
  scale?: number;
  /** 绕 Y 轴旋转（度），默认 0 */
  yawDeg?: number;
  /** 垂直偏移（米），把模型原点抬到与 prop 原点一致，默认 0 */
  yOffset?: number;
  /** 是否投影/接收阴影，默认 true */
  shadows?: boolean;
}

export interface ModelManifest {
  version: number;
  /** key 与 `TOWN_SQUARE.world.props[].kind` 一致 */
  props: Record<string, ModelEntry>;
}

const MANIFEST_URL = "/models/manifest.json";
const EMPTY_MANIFEST: ModelManifest = { version: 1, props: {} };
/** 开发环境才做的模型/碰撞贴合检查，生产不输出噪音。 */
const DIAG_BOUNDS = process.env.NODE_ENV !== "production";
/** 树冠/灌木比碰撞体（树干/根盘）大是设计如此，不做贴合计较。 */
const SKIP_FIT_CHECK = new Set(["tree", "bush"]);

const gltfLoader = new GLTFLoader();

/* ------------------------------------------------------------------ */
/* 清单                                                                */
/* ------------------------------------------------------------------ */

function toEntry(value: unknown): ModelEntry | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.file !== "string" || raw.file.length === 0) return null;
  return {
    file: raw.file.startsWith("/") ? raw.file : `/${raw.file}`,
    scale: typeof raw.scale === "number" && raw.scale > 0 ? raw.scale : 1,
    yawDeg: typeof raw.yawDeg === "number" ? raw.yawDeg : 0,
    yOffset: typeof raw.yOffset === "number" ? raw.yOffset : 0,
    shadows: raw.shadows !== false,
  };
}

function parseManifest(raw: unknown): ModelManifest {
  if (!raw || typeof raw !== "object") return EMPTY_MANIFEST;
  const propsRaw = (raw as { props?: unknown }).props;
  if (!propsRaw || typeof propsRaw !== "object") return EMPTY_MANIFEST;
  const props: Record<string, ModelEntry> = {};
  for (const [kind, value] of Object.entries(propsRaw as Record<string, unknown>)) {
    const entry = toEntry(value);
    if (entry) props[kind] = entry;
  }
  return { version: 1, props };
}

let manifestPromise: Promise<ModelManifest> | null = null;

/** 读取模型清单；失败按「没有资产」处理，只告警一次。 */
export function loadManifest(): Promise<ModelManifest> {
  if (!manifestPromise) {
    manifestPromise = fetch(MANIFEST_URL, { cache: "no-cache" })
      .then((response) => (response.ok ? (response.json() as Promise<unknown>) : null))
      .catch(() => null)
      .then(parseManifest);
  }
  return manifestPromise;
}

/* ------------------------------------------------------------------ */
/* 加载                                                                */
/* ------------------------------------------------------------------ */

/** file → 原始场景。同一个文件只请求一次，多个 prop 共享。 */
const sceneCache = new Map<string, Promise<THREE.Group | null>>();

function loadScene(file: string): Promise<THREE.Group | null> {
  const cached = sceneCache.get(file);
  if (cached) return cached;
  const pending = new Promise<THREE.Group | null>((resolve) => {
    gltfLoader.load(
      file,
      (gltf) => resolve(gltf.scene),
      undefined,
      (error) => {
        console.warn(
          `[boomtown] 模型加载失败，已回退程序化几何：${file}（检查文件是否在 public 下、是否为未压缩 GLB）`,
          error,
        );
        resolve(null);
      },
    );
  });
  sceneCache.set(file, pending);
  return pending;
}

/* ------------------------------------------------------------------ */
/* 实例化                                                              */
/* ------------------------------------------------------------------ */

/**
 * 用包围盒比对模型与世界的碰撞盒。
 * 只告警不改碰撞：命中盒是服务端权威数据，客户端不能私改。
 */
function reportBoundsMismatch(kind: string, entry: ModelEntry, object: THREE.Object3D): void {
  const def = PROP_SOLIDS[kind];
  if (!def || SKIP_FIT_CHECK.has(kind)) return;
  const box = new THREE.Box3().setFromObject(object);
  if (box.isEmpty()) return;
  const size = new THREE.Vector3();
  box.getSize(size);
  // 模型可能整体转了 90°，所以按「长/短边」比，而不是按 X/Z 比
  const worldPlan = [size.x, size.z].sort((a, b) => b - a);
  const colliderPlan = [def.halfX * 2, def.halfZ * 2].sort((a, b) => b - a);
  const heightDiff = Math.abs(size.y - def.height);
  const planDiff = Math.max(
    Math.abs(worldPlan[0]! - colliderPlan[0]!),
    Math.abs(worldPlan[1]! - colliderPlan[1]!),
  );
  const tooBig = planDiff > 0.3 || heightDiff > 0.3;
  if (tooBig) {
    console.warn(
      `[boomtown] 模型与碰撞盒尺寸偏差较大：${kind}（模型 ${size.x.toFixed(2)}×${size.y.toFixed(
        2,
      )}×${size.z.toFixed(2)}m / 碰撞 ${(def.halfX * 2).toFixed(2)}×${def.height.toFixed(
        2,
      )}×${(def.halfZ * 2).toFixed(2)}m），请调 scale 或核对 packages/world 的 PROP_SOLIDS`,
    );
  }
}

/** 把共享的原始场景克隆成一份可独立摆放的实例（几何/材质仍共享，不额外占显存）。 */
function instantiate(kind: string, source: THREE.Object3D, entry: ModelEntry): THREE.Group {
  const root = new THREE.Group();
  const model = source.clone(true);
  model.position.y += entry.yOffset ?? 0;
  if (entry.shadows !== false) {
    model.traverse((node) => {
      const mesh = node as THREE.Mesh;
      if (!mesh.isMesh) return;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
    });
  }
  root.add(model);
  root.rotation.y = THREE.MathUtils.degToRad(entry.yawDeg ?? 0);
  const scale = entry.scale ?? 1;
  if (scale !== 1) root.scale.setScalar(scale);
  if (DIAG_BOUNDS) {
    root.updateWorldMatrix(true, true);
    reportBoundsMismatch(kind, entry, root);
  }
  return root;
}

/* ------------------------------------------------------------------ */
/* React 入口                                                          */
/* ------------------------------------------------------------------ */

/**
 * 取某个 prop kind 的真实模型实例。
 * 返回 null 表示「没有登记 / 还没加载完 / 加载失败」——调用方渲染程序化几何。
 */
export function usePropModel(kind: string): THREE.Object3D | null {
  const [model, setModel] = useState<THREE.Object3D | null>(null);

  useEffect(() => {
    let cancelled = false;
    setModel(null);
    void loadManifest().then((manifest) => {
      const entry = manifest.props[kind];
      if (!entry) return;
      void loadScene(entry.file).then((scene) => {
        if (cancelled || !scene) return;
        setModel(instantiate(kind, scene, entry));
      });
    });
    return () => {
      cancelled = true;
    };
  }, [kind]);

  return model;
}

/**
 * 直接按文件路径加载 GLB（不走 manifest）。
 * 用于实心装饰建筑这类「没有 world prop kind」的模型，不做碰撞盒校验。
 */
export function useStaticModel(file: string): THREE.Group | null {
  const [model, setModel] = useState<THREE.Group | null>(null);

  useEffect(() => {
    if (!file) return;
    let cancelled = false;
    setModel(null);
    void loadScene(file).then((scene) => {
      if (cancelled || !scene) return;
      const group = new THREE.Group();
      const clone = scene.clone(true);
      clone.traverse((node) => {
        const mesh = node as THREE.Mesh;
        if (mesh.isMesh) {
          mesh.castShadow = true;
          mesh.receiveShadow = true;
        }
      });
      group.add(clone);
      setModel(group);
    });
    return () => {
      cancelled = true;
    };
  }, [file]);

  return model;
}
