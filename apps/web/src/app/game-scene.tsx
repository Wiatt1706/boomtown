"use client";

import { Canvas, useFrame, useThree } from "@react-three/fiber";
import * as React from "react";
import { useEffect, useMemo, useRef, useState, useCallback, type ReactNode } from "react";
import * as THREE from "three";
import { EffectComposer } from "three/examples/jsm/postprocessing/EffectComposer.js";
import { RenderPass } from "three/examples/jsm/postprocessing/RenderPass.js";
import { UnrealBloomPass } from "three/examples/jsm/postprocessing/UnrealBloomPass.js";
import { SSAOPass } from "three/examples/jsm/postprocessing/SSAOPass.js";
import { OutputPass } from "three/examples/jsm/postprocessing/OutputPass.js";
import type { ActorSnapshot, RoomSnapshot, Vec3 } from "@boomtown/shared";
import { MOVEMENT, PROTOCOL } from "@boomtown/shared";
import { TOWN_SQUARE, WORLD_SOLIDS, buildBuildingWalls, findStandableTopY, getBuildingBounds } from "@boomtown/world";
import type {
  BuildingBounds,
  BuildingIR,
  BuildingOpening,
  BuildingPalette,
  BuildingWallSide,
} from "@boomtown/world";
import type { LookState } from "./game-network";
import { gameAudio } from "./audio";
import { usePropModel, useStaticModel } from "./assets";
import {
  QUALITY_LABELS,
  QUALITY_PRESETS,
  detectGpuTier,
  getGpuInfo,
  getSettings,
  resolveQuality,
  useGameSettings,
  type QualityTier,
} from "./settings";
import { weaponVisual } from "./weapons";
import {
  awningTexture,
  cloudTexture,
  createRng,
  createTerrainMaterial,
  grainTexture,
  plazaTexture,
  scatterPoints,
  signTexture,
  decalTexture,
  woodTexture,
} from "./procedural";

const BUILDINGS = TOWN_SQUARE.world.buildings;

/** 眼位高度：与服务端 COMBAT.GUARD_EYE_HEIGHT_M 对齐，准心与弹道同源。 */
const EYE_HEIGHT = 1.55;
const ADS_FOV_SCALE = 0.64;
const SPRINT_FOV_ADD = 6;
/** Walk Bob 参数（第一人称：幅度比第三人称更克制，避免镜头抖动） */
const BOB_SPEED_WALK = 8;      // Hz（走路 bob 频率）
const BOB_SPEED_SPRINT = 10;   // Hz（冲刺更快的 bob 频率）
const BOB_HEIGHT_WALK = 0.02;  // 走路上下摆（米，第一人称取克制值）
const BOB_HEIGHT_SPRINT = 0.032;// 冲刺上下摆
const BOB_LATERAL_WALK = 0.01; // 走路左右摆
const BOB_LATERAL_SPRINT = 0.018;
/** 武器后坐弹簧（刚度/阻尼），冲量来自 weapons.ts 的单发参数 */
const RECOIL_STIFFNESS = 170;
const RECOIL_DAMPING = 20;
/** ADS 过渡速率 */
const ADS_FOV_LERP = 14;
const SPRINT_FOV_LERP = 5;
/** 第一人称武器挂点（相机局部坐标，-Z 为前） */
const VIEWMODEL_BASE = { x: 0.3, y: -0.42, z: -1.1 };
/** 机瞄时枪身略向中轴收拢并下压，中心视线始终留给准心 */
const VIEWMODEL_ADS = { x: 0.16, y: -0.5, z: -1.12 };
/** 第一人称武器整体缩放：让枪在 70° FOV 下占据合理画面比例 */
const VIEWMODEL_SCALE = 1.8;
/** 武器模型建模朝 +Z，第一人称需要转半圈让枪口朝相机前方 */
const VIEWMODEL_YAW_OFFSET = Math.PI;
/** 枪口在相机局部坐标中的位置（与 WeaponModel 的 muzzle 局部点 + 1.8 缩放对齐） */
const MUZZLE_OFFSET_HIP = new THREE.Vector3(0.3, -0.393, -2.216);
const MUZZLE_OFFSET_ADS = new THREE.Vector3(0.16, -0.473, -2.236);

const WORLD_HALF_WIDTH = TOWN_SQUARE.world.area.width / 2;
const WORLD_HALF_DEPTH = TOWN_SQUARE.world.area.depth / 2;

/* ---------- 程序化贴图：模块级生成一次，全场景共享 ---------- */
const TERRAIN_MATERIAL = createTerrainMaterial();
const PLAZA_TEX = (() => {
  const texture = plazaTexture();
  texture?.repeat.set(4, 4);
  return texture;
})();
const WOOD_TEX = woodTexture();
const CLOUD_TEX = cloudTexture();
/** 墙面/屋顶颗粒：与调色板颜色相乘，弱化纯色块感 */
const GRAIN_TEX = (() => {
  const texture = grainTexture();
  texture?.repeat.set(2, 2);
  return texture;
})();

/**
 * 客户端预测的碰撞判定，与服务端 actor-manager.isBlocked 逐字一致：
 * 世界边界 + 建筑 AABB。客户端预测必须做同样的阻挡，
 * 否则贴墙时本地位置会穿进建筑、偏差持续累积、被服务端反复拽回。
 */
function isBlockedAt(x: number, z: number, radius: number, baseY = 0): boolean {
  if (
    x - radius < -WORLD_HALF_WIDTH ||
    x + radius > WORLD_HALF_WIDTH ||
    z - radius < -WORLD_HALF_DEPTH ||
    z + radius > WORLD_HALF_DEPTH
  ) {
    return true;
  }
  return WORLD_SOLIDS.some(
    (b) =>
      b.height > baseY + MOVEMENT.STAND_TOLERANCE_M &&
      x + radius > b.minX &&
      x - radius < b.maxX &&
      z + radius > b.minZ &&
      z - radius < b.maxZ,
  );
}

function clampAxis(value: number, radius: number, halfSize: number): number {
  return Math.max(-halfSize + radius, Math.min(halfSize - radius, value));
}

/**
 * 客户端预测与服务端速度、碰撞完全一致。正常移动时两者偏差恒定在
 * 「一个快照往返」的量级（15Hz ≈ 66ms，6m/s 下 ≈ 0.4m），这是预测的本意。
 * 只有撞墙卡死 / 传送 / 击退 / 复活这种大偏差才一次性对齐，避免穿模。
 * 小偏差等停止输入被服务端 ack 后再校正，避免停步瞬间被拉回。
 */
const SEPARATION_SNAP_M = 3.0;
/** 停止输入被 ack 后仍超过该偏差才落定；正常情况下残差 < 0.2m，不触发 */
const STOP_CORRECTION_DEADZONE_M = 0.5;
/** 等不到 ack 的兜底时间（断线/重连/被控制时仍保留校正能力） */
const STOP_ACK_TIMEOUT_MS = 800;

interface LookRef {
  current: LookState;
}

export interface ShotTracerState {
  id: number;
  from: Vec3;
  to: Vec3;
  /** 客户端接收时间（performance.now），仅用于过期清理 */
  receivedAt: number;
  /** 开火武器 id，用于曳光颜色 */
  weapon?: string;
  /** 是否命中场景（未命中角色），用于生成弹孔 */
  impact?: boolean;
  /** 是否为本地玩家开火：本地弹道从枪口出发，避免看起来从脸部射出 */
  local?: boolean;
  /** 命中表面的法线（世界坐标，单位向量）。服务端只在 impact 时返回。 */
  hitNormal?: Vec3;
  /** 命中表面材质（用于弹孔贴花样式）。服务端只在 impact 时返回。 */
  hitSurface?: "concrete" | "wood" | "metal" | "grass" | "fabric" | "plastic" | "stone";
}

export interface StompWarningState {
  id: number;
  startedAt: number;
  durationMs: number;
}

export interface BreathWarningState {
  id: number;
  origin: Vec3;
  direction: Vec3;
  /** 客户端收到事件的 performance.now */
  startedAt: number;
  windupMs: number;
  effectMs: number;
  range: number;
}

export interface HitSparkState {
  id: number;
  position: Vec3;
  receivedAt: number;
}

interface GameSceneProps {
  /** 整个游戏状态的单一 ref —— 引用永远不变，内部字段随时更新 */
  sceneStateRef: React.MutableRefObject<{
    actors: ActorSnapshot[];
    room: RoomSnapshot | null;
    shots: ShotTracerState[];
    stomp: StompWarningState | null;
    breath: BreathWarningState | null;
    hits: HitSparkState[];
    serverNow: number;
    localPlayerId: string;
    /** 本地角色最近一次开火时间戳（驱动武器后坐） */
    localShotAt: number;
    /** 本地角色最近一次开火使用的武器 id（决定后坐与曳光） */
    localShotWeapon: string;
    /** 本地角色最近一次换弹按键时间戳（驱动换弹动画） */
    reloadAt: number;
    /** 本次换弹总时长（ms），来自客户端武器配置 */
    localReloadDurationMs: number;
  }>;
  look: LookRef;
  keys: Set<string>;
  /** 最近一条带移动的输入序号；用于等待服务端确认停止输入后再校正 */
  inputTrack: React.MutableRefObject<{ lastMoveSequence: number }>;
  /** 场景首帧渲染完成后回调（驱动加载动画） */
  onSceneReady?: () => void;
  /** 场景初始化失败（WebGL 不可用等），用于立即结束加载动画 */
  onSceneError?: () => void;
}

/** 快照历史：存两帧远端快照做线性插值 */
interface SnapshotFrame {
  actors: Map<string, ActorSnapshot>;
  receivedAt: number;
  serverTimeMs: number;
}

/** 命中震屏共享 ref：命中时给一次衰减震动，不再冻结任何模拟/渲染 */
interface HitstopRef {
  current: {
    intensity: number;
    time: number;
    lastHitCount: number;
  };
}

/** 本地角色运动学 */
interface LocalMotionState {
  pos: THREE.Vector3;
  velY: number;
  grounded: boolean;
  prevSpace: boolean;
  inited: boolean;
  /** 是否正在移动（任何 WASD 键按住） */
  moving: boolean;
  /** 停止后 lerp 落定：>0 表示 lerp 进行中，值为起始 performance.now() */
  snapStartAt: number;
  snapFrom: THREE.Vector3;
  snapTarget: THREE.Vector3;
  /** 等待服务端确认的停止输入序号（0 表示没有待确认的停止） */
  stopAckSequence: number;
  /** 开始等待 ack 的时间，用于断线/重连时的超时兜底 */
  stopAckSince: number;
  /** 起跳时的 Y 坐标，记录"我从哪块地面/顶面起跳" */
  jumpBaseY: number;
}

const MAX_ACTOR_SLOTS = 10;
/** 小怪渲染槽位数量，与地图 spawners 的总 count 对齐（2 组 × 3 只）。 */
const MAX_MONSTER_SLOTS = 6;
/**
 * 模型建模时正面朝 +Z，而玩法约定的前向是 -Z，
 * 因此在 yaw 基础上补半圈，否则角色会「倒着跑」、枪口对着镜头。
 */
const MODEL_YAW_OFFSET = Math.PI;

/** 按 kind 取第 index 个 Actor，避免玩家与小怪互相挤占槽位。 */
function pickActor(
  actors: ActorSnapshot[],
  kind: "player" | "monster",
  index: number,
): ActorSnapshot | undefined {
  let seen = 0;
  for (const actor of actors) {
    if ((actor.kind ?? "player") !== kind) continue;
    if (seen === index) return actor;
    seen += 1;
  }
  return undefined;
}

/* ========================================================================= */
/* SceneErrorBoundary — WebGL 初始化失败时给出明确提示，而不是整块画布空白      */
/* ========================================================================= */

class SceneErrorBoundary extends React.Component<
  { children: ReactNode; fallback: ReactNode; onError?: () => void },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  componentDidCatch(error: Error): void {
    console.error("[boomtown] 3D 场景初始化失败", error);
    this.props.onError?.();
  }

  render(): ReactNode {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

const WEBGL_FALLBACK = (
  <div className="scene-fallback">
    <strong>无法创建 3D 场景</strong>
    <span>当前浏览器/预览环境不支持 WebGL，请用 Chrome 或 Edge 直接打开本页。</span>
  </div>
);

// React.memo：props 引用永远稳定 → 仅设置变化时内部 re-render
export const GameScene = React.memo(function GameScene({
  sceneStateRef,
  look,
  keys,
  inputTrack,
  onSceneReady,
  onSceneError,
}: GameSceneProps) {
  // ---------- 画质档位 ----------
  const [settings] = useGameSettings();
  const [statsEnabled, setStatsEnabled] = useState(false);
  /** auto 档的探测结果与运行时降档（会话内有效，不写回存档） */
  const [detectedTier, setDetectedTier] = useState<QualityTier>("medium");
  const [autoTier, setAutoTier] = useState<QualityTier | null>(null);

  useEffect(() => {
    setDetectedTier(detectGpuTier());
    setStatsEnabled(new URLSearchParams(window.location.search).get("stats") === "1");
  }, []);

  useEffect(() => {
    if (settings.quality !== "auto") setAutoTier(null);
  }, [settings.quality]);

  const { tier, preset, auto } = resolveQuality(settings.quality, autoTier ?? detectedTier);

  /** auto 在最低 dpr 仍掉帧时下调一档；只降不升。 */
  const handleAutoDowngrade = useCallback(() => {
    setAutoTier((previous) => {
      const current = previous ?? detectedTier;
      if (current === "high") return "medium";
      if (current === "medium") return "low";
      return previous;
    });
  }, [detectedTier]);

  // ---------- 快照历史 ----------
  const snapHistory = useRef<SnapshotFrame[]>([]);
  const lastPushedServerTime = useRef(0);

  // ---------- 震屏 ----------
  const shakeRef = useRef<HitstopRef["current"]>({
    intensity: 0,
    time: 0,
    lastHitCount: 0,
  });

  // ---------- 本地角色单一真值 ----------
  // 位置在 CameraRig 的 useFrame 里逐帧预测推进；
  // 首次拿到本地 actor 时惰性对齐服务端出生点（见 CameraRig）。
  const localStateRef = useRef<LocalMotionState>({
    pos: new THREE.Vector3(),
    velY: 0,
    grounded: true,
    prevSpace: false,
    inited: false,
    moving: false,
    snapStartAt: 0,
    snapFrom: new THREE.Vector3(),
    snapTarget: new THREE.Vector3(),
    stopAckSequence: 0,
    stopAckSince: 0,
    jumpBaseY: 0,
  });

  return (
    <div className="game-scene" aria-label="小镇三维游戏场景">
      <SceneErrorBoundary fallback={WEBGL_FALLBACK} onError={onSceneError}>
        <Canvas
          dpr={preset.dprMax}
        gl={{ antialias: true, powerPreference: "high-performance" }}
        camera={{ position: [0, 72, 58], fov: 55, near: 0.1, far: 250 }}
        onCreated={({ camera, gl }) => {
          camera.lookAt(0, 0, 0);
          gl.toneMapping = THREE.ACESFilmicToneMapping;
          gl.toneMappingExposure = 0.92;
          gl.outputColorSpace = THREE.SRGBColorSpace;
          gl.shadowMap.enabled = preset.shadows;
          gl.shadowMap.type = THREE.PCFShadowMap;
        }}
        shadows={preset.shadows}
      >
        <color attach="background" args={["#c9e5ee"]} />
        <fog attach="fog" args={["#c9e5ee", 100, 200]} />
        <PostFX quality={tier} />
        <RenderBudget
          min={preset.dprMin}
          max={preset.dprMax}
          pixelBudget={preset.pixelBudget}
          dprStep={preset.dprStep}
          auto={auto && preset.autoDowngrade}
          onAutoDowngrade={handleAutoDowngrade}
        />
        <RenderProbe />
        {statsEnabled && <StatsOverlay tier={tier} auto={auto} />}
        <Atmosphere shadows={preset.shadows} />
        {/* 全静态 JSX：props 引用稳定，React.memo 后永不 re-render */}
        <CameraRig sceneStateRef={sceneStateRef} look={look} keys={keys} inputTrack={inputTrack} shakeRef={shakeRef} localStateRef={localStateRef} />
        <FirstPersonWeapon sceneStateRef={sceneStateRef} look={look} keys={keys} />
        <mesh receiveShadow rotation={[-Math.PI / 2, 0, 0]} position={[0, -0.03, 0]} material={TERRAIN_MATERIAL}>
          {/* 视觉地面比可玩区域大三倍，避免俯瞰时看到地图硬边界；碰撞仍由 WORLD_SOLIDS 与边界钳制负责 */}
          <planeGeometry args={[TOWN_SQUARE.world.area.width * 6, TOWN_SQUARE.world.area.depth * 6]} />
        </mesh>
        <mesh rotation={[-Math.PI / 2, 0, 0]} position={[0, 0.01, 0]} receiveShadow>
          <circleGeometry args={[12, 64]} />
          <meshStandardMaterial
            map={PLAZA_TEX ?? undefined}
            color={PLAZA_TEX ? "#ffffff" : "#cbb488"}
            roughness={0.95}
          />
        </mesh>
        <mesh rotation={[-Math.PI / 2, 0, 0]} position={[0, 0.015, 0]} receiveShadow>
          <ringGeometry args={[12, 14, 64]} />
          <meshStandardMaterial
            map={PLAZA_TEX ?? undefined}
            color={PLAZA_TEX ? "#b8a37c" : "#a89270"}
            roughness={1}
          />
        </mesh>
        {BUILDINGS.map((building) => (
          <Building key={building.id} data={building} />
        ))}
        {TOWN_SQUARE.world.props.map((prop, index) => (
          <PropMesh
            key={`${prop.kind}-${index}`}
            kind={prop.kind}
            position={prop.position}
            scale={prop.scale ?? 1}
            yaw={prop.yaw ?? 0}
          />
        ))}
        <Decorations />
        <SceneReady onReady={onSceneReady} />
        {/* 10 个固定 Actor slot —— 每个 useFrame 从 sceneStateRef.current 读自己的数据 */}
        {Array.from({ length: MAX_ACTOR_SLOTS }).map((_, slotIndex) => (
          <ActorSlot
            key={`slot-${slotIndex}`}
            slotIndex={slotIndex}
            sceneStateRef={sceneStateRef}
            look={look}
            keys={keys}
            snapHistory={snapHistory}
            shakeRef={shakeRef}
            localStateRef={localStateRef}
            localPlayerId={sceneStateRef.current.localPlayerId}
          />
        ))}
        {/* 小怪固定槽位：只渲染服务端下发的 kind=monster，位置来自快照插值 */}
        {Array.from({ length: MAX_MONSTER_SLOTS }).map((_, slotIndex) => (
          <MonsterSlot
            key={`monster-slot-${slotIndex}`}
            slotIndex={slotIndex}
            sceneStateRef={sceneStateRef}
            snapHistory={snapHistory}
          />
        ))}
        {/* Effect 组件：useFrame 里处理快照历史 + hitstop + ShotTracer/HitSpark/Stomp/Breath 动态对象 */}
        <Effect
          sceneStateRef={sceneStateRef}
          snapHistory={snapHistory}
          lastPushedServerTime={lastPushedServerTime}
          shakeRef={shakeRef}
          look={look}
        />
      </Canvas>
      </SceneErrorBoundary>
      {/* vignette —— useFrame 里直接更新 style.opacity，绕开 React */}
      <VignetteOverlay sceneStateRef={sceneStateRef} localPlayerId={sceneStateRef.current.localPlayerId} />
      {/* 准心扩散 —— rAF 每帧写 CSS 变量，CSS transition 负责平滑 */}
      <CrosshairSpread sceneStateRef={sceneStateRef} look={look} keys={keys} />
    </div>
  );
});

/* ========================================================================= */
/* Building — 盒子 + 窗户，让建筑有层次                                        */
/* ========================================================================= */

/**
 * 建筑渲染：与碰撞完全同源（同一个 buildBuildingWalls），
 * 所以「看到的门洞 = 能走进去的门洞 = 子弹能穿过去的门洞」。
 */
/** 雨棚配色：帆布色 + 白条，按建筑 id 稳定选一套 */
const AWNING_PALETTES = [
  ["#bf5343", "#f7efdf"],
  ["#3a7a60", "#f3eddd"],
  ["#3a6390", "#f2ebdb"],
  ["#bf8438", "#f8f1e3"],
] as const;

function awningPair(seed: string): readonly [string, string] {
  let hash = 0;
  for (let index = 0; index < seed.length; index += 1) {
    hash = (hash * 31 + seed.charCodeAt(index)) >>> 0;
  }
  return AWNING_PALETTES[hash % AWNING_PALETTES.length]!;
}

function Building({ data }: { data: BuildingIR }) {
  const bounds = useMemo(() => getBuildingBounds(data), [data]);
  const walls = useMemo(() => buildBuildingWalls(data), [data]);
  const palette = data.palette ?? FALLBACK_PALETTE;
  const wallTop = data.levels * data.floorHeight;
  const openings = data.openings ?? [];
  const door = openings.find((opening) => opening.kind === "door");
  const windows = openings.filter((opening) => opening.kind === "window");
  const features = data.features ?? {};
  const roof = data.roof ?? { type: "flat" as const };
  const overhang = roof.overhang ?? 0.35;
  const doorBottom = door?.bottom ?? 0;
  const doorHeight = door?.height ?? 2.3;
  const sign = features.sign ? signTexture(features.sign, palette.trim, "#4a3625") : null;
  const awningStripe = features.awning
    ? awningTexture(...awningPair(data.id))
    : null;
  /** 建筑组挂在自己的中心，组内一律用「以中心为原点」的局部坐标。 */
  const centerX = (bounds.minX + bounds.maxX) / 2;
  const centerZ = (bounds.minZ + bounds.maxZ) / 2;

  /** 实心装饰建筑：Polyfork 模型是唯一视觉，没有室内/门窗/程序化屋顶。 */
  const solidModel = useStaticModel(data.solid ? data.model ?? "" : "");

  if (data.solid) {
    return (
      <group position={[centerX, 0, centerZ]}>
        {solidModel ? (
          <primitive object={solidModel.clone()} scale={data.modelScale ?? 1} />
        ) : (
          // 模型未加载完成时的占位实体，尺寸与碰撞盒一致
          <mesh castShadow receiveShadow position={[0, wallTop / 2, 0]}>
            <boxGeometry args={[bounds.width, wallTop, bounds.depth]} />
            <meshStandardMaterial color={palette.wall} roughness={0.88} />
          </mesh>
        )}
      </group>
    );
  }

  return (
    <group position={[centerX, 0, centerZ]}>
      {/* 室内地板 + 地毯：让「能进门」这件事在视觉上也成立 */}
      {features.interior !== false && (
        <>
          <mesh
            receiveShadow
            rotation={[-Math.PI / 2, 0, 0]}
            position={[0, 0.04, 0]}
            scale={[bounds.width - 0.7, bounds.depth - 0.7, 1]}
          >
            <planeGeometry args={[1, 1]} />
            <meshStandardMaterial color="#b98b5e" roughness={0.9} />
          </mesh>
          <mesh
            receiveShadow
            rotation={[-Math.PI / 2, 0, 0]}
            position={[0, 0.06, 0]}
            scale={[bounds.width * 0.42, bounds.depth * 0.32, 1]}
          >
            <planeGeometry args={[1, 1]} />
            <meshStandardMaterial color={palette.roof} roughness={1} />
          </mesh>
          {/* 吸顶灯：自发光灯罩，商铺再加一盏暖光 */}
          <mesh position={[0, wallTop - 0.28, 0]}>
            <cylinderGeometry args={[0.34, 0.24, 0.14, 12]} />
            <meshStandardMaterial color="#fff3d0" emissive="#ffcf88" emissiveIntensity={0.9} />
          </mesh>
          {/* 可进入的建筑补一盏暖光，保证室内不是纯黑 */}
          {features.interior && (
            <pointLight
              position={[0, wallTop - 0.9, 0]}
              intensity={data.style === "shop" ? 6 : 4}
              distance={Math.max(bounds.width, bounds.depth) * 0.9}
              decay={1.7}
              color="#ffd6a0"
            />
          )}
        </>
      )}

      {/* 墙体：门洞两侧墙段 + 门楣，与 WORLD_SOLIDS/WORLD_COLLIDABLES 同源 */}
      {walls.map((wall, index) => (
        <mesh
          key={`wall-${index}`}
          castShadow
          receiveShadow
          position={[
            (wall.minX + wall.maxX) / 2 - centerX,
            (wall.bottomY + wall.topY) / 2,
            (wall.minZ + wall.maxZ) / 2 - centerZ,
          ]}
        >
          <boxGeometry
            args={[wall.maxX - wall.minX, wall.topY - wall.bottomY, wall.maxZ - wall.minZ]}
          />
          <meshStandardMaterial map={GRAIN_TEX ?? undefined} color={palette.wall} roughness={0.88} />
        </mesh>
      ))}

      {/* 门前石径：从门口向环城土路延伸，把每栋房子和街道连起来 */}
      {door && (
        <group
          position={[openingCenterX(bounds, door.side, door.offset), 0, openingCenterZ(bounds, door.side, door.offset)]}
          rotation={[0, openingRotation(door.side), 0]}
        >
          <mesh receiveShadow rotation={[-Math.PI / 2, 0, 0]} position={[0, 0.02, 3.4]}>
            <planeGeometry args={[1.9, 6.8]} />
            <meshStandardMaterial color="#b3a184" roughness={1} />
          </mesh>
        </group>
      )}

      {/* 层间线脚：按楼层给外墙加一道浅色装饰带 */}
      {Array.from({ length: Math.max(0, data.levels - 1) }).map((_, level) => {
        const y = (level + 1) * data.floorHeight - 0.08;
        return (
          <group key={`band-${level}`}>
            <mesh castShadow position={[0, y, bounds.depth / 2 + 0.03]}>
              <boxGeometry args={[bounds.width + 0.12, 0.14, 0.1]} />
              <meshStandardMaterial color={palette.trim} roughness={0.8} />
            </mesh>
            <mesh castShadow position={[0, y, -bounds.depth / 2 - 0.03]}>
              <boxGeometry args={[bounds.width + 0.12, 0.14, 0.1]} />
              <meshStandardMaterial color={palette.trim} roughness={0.8} />
            </mesh>
            <mesh castShadow position={[bounds.width / 2 + 0.03, y, 0]}>
              <boxGeometry args={[0.1, 0.14, bounds.depth + 0.12]} />
              <meshStandardMaterial color={palette.trim} roughness={0.8} />
            </mesh>
            <mesh castShadow position={[-bounds.width / 2 - 0.03, y, 0]}>
              <boxGeometry args={[0.1, 0.14, bounds.depth + 0.12]} />
              <meshStandardMaterial color={palette.trim} roughness={0.8} />
            </mesh>
          </group>
        );
      })}

      {/* 门窗：窗框 + 玻璃 + 百叶；门板 + 门框 + 门垫 + 壁灯 */}
      {openings.map((opening) => (
        <WallOpening
          key={opening.id}
          bounds={bounds}
          opening={opening}
          palette={palette}
          residential={data.style === "residential"}
        />
      ))}

      {/* 店招 + 雨棚 */}
      {features.awning && door && (
        <group
          position={[
            openingCenterX(bounds, door.side, door.offset),
            doorBottom + doorHeight + 0.5,
            openingCenterZ(bounds, door.side, door.offset),
          ]}
          rotation={[0, openingRotation(door.side), 0]}
        >
          <mesh castShadow position={[0, 0, 0.72]} rotation={[0.26, 0, 0]}>
            <boxGeometry args={[Math.min(bounds.width * 0.7, 3.6), 0.08, 1.5]} />
            <meshStandardMaterial
              map={awningStripe ?? undefined}
              color={awningStripe ? "#ffffff" : palette.trim}
              roughness={0.85}
            />
          </mesh>
          <mesh castShadow position={[-Math.min(bounds.width * 0.7, 3.6) / 2, -1.3, 1.34]}>
            <cylinderGeometry args={[0.045, 0.045, 2.6, 8]} />
            <meshStandardMaterial color="#7a6a55" roughness={0.6} metalness={0.3} />
          </mesh>
          <mesh castShadow position={[Math.min(bounds.width * 0.7, 3.6) / 2, -1.3, 1.34]}>
            <cylinderGeometry args={[0.045, 0.045, 2.6, 8]} />
            <meshStandardMaterial color="#7a6a55" roughness={0.6} metalness={0.3} />
          </mesh>
          {sign && (
            <mesh position={[0, 0.42, 0.06]}>
              <boxGeometry args={[Math.min(bounds.width * 0.62, 2.6), 0.62, 0.08]} />
              <meshStandardMaterial
                map={sign}
                emissive="#ffd9a0"
                emissiveIntensity={0.32}
                roughness={0.7}
              />
            </mesh>
          )}
        </group>
      )}

      {/* 阳台：住宅二层外挑，带栏杆与花箱 */}
      {features.balcony && door && (
        <group
          position={[
            openingCenterX(bounds, door.side, door.offset),
            data.floorHeight,
            openingCenterZ(bounds, door.side, door.offset),
          ]}
          rotation={[0, openingRotation(door.side), 0]}
        >
          <mesh castShadow receiveShadow position={[0, 0, 0.55]}>
            <boxGeometry args={[Math.min(bounds.width * 0.66, 4.2), 0.16, 1.15]} />
            <meshStandardMaterial color={palette.trim} roughness={0.9} />
          </mesh>
          <mesh castShadow position={[0, 0.95, 1.08]}>
            <boxGeometry args={[Math.min(bounds.width * 0.66, 4.2), 0.08, 0.1]} />
            <meshStandardMaterial color={palette.trim} roughness={0.85} />
          </mesh>
          {Array.from({ length: 9 }).map((_, index) => {
            const railWidth = Math.min(bounds.width * 0.66, 4.2);
            const x = -railWidth / 2 + (railWidth / 8) * index;
            return (
              <mesh key={`rail-${index}`} castShadow position={[x, 0.5, 1.08]}>
                <boxGeometry args={[0.06, 0.9, 0.06]} />
                <meshStandardMaterial color={palette.trim} roughness={0.85} />
              </mesh>
            );
          })}
          <mesh castShadow position={[-0.9, 1.06, 1.08]}>
            <boxGeometry args={[1.1, 0.24, 0.3]} />
            <meshStandardMaterial color="#8fae6a" roughness={0.95} />
          </mesh>
          <mesh castShadow position={[0.9, 1.06, 1.08]}>
            <boxGeometry args={[1.1, 0.24, 0.3]} />
            <meshStandardMaterial color="#c98f7a" roughness={0.95} />
          </mesh>
        </group>
      )}

      {/* 外挂铁梯：给屋顶路线一个可见入口。固定在右墙，避免挡住正立面的门/招牌/钟面 */}
      {features.ladder && (
        <group
          position={[openingCenterX(bounds, "right", 0), wallTop / 2, 0]}
          rotation={[0, openingRotation("right"), 0]}
        >
          {[-0.28, 0.28].map((x) => (
            <mesh key={`ladder-rail-${x}`} castShadow position={[x, 0, 0.22]}>
              <boxGeometry args={[0.07, wallTop, 0.07]} />
              <meshStandardMaterial color="#8b8f94" roughness={0.5} metalness={0.45} />
            </mesh>
          ))}
          {Array.from({ length: Math.floor(wallTop / 0.36) }).map((_, index) => (
            <mesh key={`rung-${index}`} position={[0, -wallTop / 2 + 0.3 + index * 0.36, 0.22]}>
              <boxGeometry args={[0.62, 0.05, 0.05]} />
              <meshStandardMaterial color="#a3a8ad" roughness={0.5} metalness={0.4} />
            </mesh>
          ))}
        </group>
      )}

      {/* 钟楼表盘：正立面顶部的一面钟 */}
      {features.clock && <ClockFace depth={bounds.depth} wallTop={wallTop} />}

      {/* 屋顶 */}
      {roof.type === "gable" ? (
        <GableRoof
          width={bounds.width}
          depth={bounds.depth}
          height={wallTop}
          overhang={overhang}
          color={palette.roof}
          wallColor={palette.wall}
        />
      ) : (
        <FlatRoof
          width={bounds.width}
          depth={bounds.depth}
          height={wallTop}
          overhang={overhang}
          color={palette.roof}
          trim={palette.trim}
          style={data.style}
        />
      )}
    </group>
  );
}

const FALLBACK_PALETTE: BuildingPalette = {
  wall: "#e8a17d",
  trim: "#f6e3c8",
  roof: "#c46e50",
  door: "#7a4a32",
};

function openingRotation(side: BuildingWallSide): number {
  if (side === "front") return 0;
  if (side === "back") return Math.PI;
  if (side === "right") return Math.PI / 2;
  return -Math.PI / 2;
}

/** 门窗在建筑局部坐标中的横向位置（建筑组已挂在中心，故以中心为原点）。 */
function openingCenterX(bounds: BuildingBounds, side: BuildingWallSide, offset: number): number {
  if (side === "front") return offset;
  if (side === "back") return offset;
  if (side === "right") return bounds.width / 2;
  return -bounds.width / 2;
}

function openingCenterZ(bounds: BuildingBounds, side: BuildingWallSide, offset: number): number {
  if (side === "front") return bounds.depth / 2;
  if (side === "back") return -bounds.depth / 2;
  return offset;
}

/** 单个门窗：外框 + 玻璃/门板 + 生活化细节。局部 +Z 朝室外。 */
function WallOpening({
  bounds,
  opening,
  palette,
  residential,
}: {
  bounds: BuildingBounds;
  opening: BuildingOpening;
  palette: BuildingPalette;
  residential: boolean;
}) {
  const isDoor = opening.kind === "door";
  const bottom = opening.bottom ?? (isDoor ? 0 : 1.1);
  const { width, height } = opening;
  const position: [number, number, number] = [
    openingCenterX(bounds, opening.side, opening.offset),
    bottom + height / 2,
    openingCenterZ(bounds, opening.side, opening.offset),
  ];

  return (
    <group position={position} rotation={[0, openingRotation(opening.side), 0]}>
      {isDoor ? (
        <>
          <mesh castShadow position={[0, -0.02, -0.1]}>
            <boxGeometry args={[width - 0.12, height - 0.06, 0.09]} />
            <meshStandardMaterial color={palette.door} roughness={0.8} />
          </mesh>
          <mesh castShadow position={[0, height / 2 - 0.03, 0.03]}>
            <boxGeometry args={[width + 0.26, 0.14, 0.14]} />
            <meshStandardMaterial color={palette.trim} roughness={0.8} />
          </mesh>
          {[-1, 1].map((sign) => (
            <mesh key={`door-jamb-${sign}`} castShadow position={[(sign * (width + 0.1)) / 2, 0, 0.03]}>
              <boxGeometry args={[0.14, height, 0.14]} />
              <meshStandardMaterial color={palette.trim} roughness={0.8} />
            </mesh>
          ))}
          <mesh position={[width * 0.3, 0, -0.03]}>
            <sphereGeometry args={[0.055, 10, 10]} />
            <meshStandardMaterial color="#d9b25f" roughness={0.35} metalness={0.6} />
          </mesh>
          {/* 门垫 + 门前台阶 */}
          <mesh receiveShadow position={[0, -height / 2 + 0.015, 0.5]} scale={[0.85, 0.55, 1]} rotation={[-Math.PI / 2, 0, 0]}>
            <planeGeometry args={[1, 1]} />
            <meshStandardMaterial color="#a4574a" roughness={1} />
          </mesh>
          <mesh receiveShadow castShadow position={[0, -height / 2 + 0.05, 0.16]}>
            <boxGeometry args={[width + 0.5, 0.1, 0.5]} />
            <meshStandardMaterial color="#c2b49a" roughness={0.95} />
          </mesh>
          {/* 门边壁灯 */}
          <group position={[width / 2 + 0.34, height / 2 - 0.3, 0.12]}>
            <mesh castShadow>
              <boxGeometry args={[0.16, 0.24, 0.16]} />
              <meshStandardMaterial color="#3f3a34" roughness={0.6} metalness={0.4} />
            </mesh>
            <mesh position={[0, -0.04, 0.09]}>
              <boxGeometry args={[0.1, 0.12, 0.04]} />
              <meshStandardMaterial color="#ffe0a3" emissive="#ffcf7a" emissiveIntensity={1.1} />
            </mesh>
          </group>
        </>
      ) : (
        <>
          {/* 玻璃 */}
          <mesh position={[0, 0, 0.01]}>
            <planeGeometry args={[width, height]} />
            <meshStandardMaterial
              color="#9fc6cf"
              emissive="#ffe4a8"
              emissiveIntensity={0.22}
              roughness={0.15}
              metalness={0.1}
            />
          </mesh>
          {/* 窗框四边 + 窗台 */}
          <mesh castShadow position={[0, height / 2 + 0.05, 0.06]}>
            <boxGeometry args={[width + 0.24, 0.11, 0.12]} />
            <meshStandardMaterial color={palette.trim} roughness={0.8} />
          </mesh>
          <mesh castShadow position={[0, -height / 2 - 0.06, 0.1]}>
            <boxGeometry args={[width + 0.3, 0.13, 0.2]} />
            <meshStandardMaterial color={palette.trim} roughness={0.8} />
          </mesh>
          {[-1, 1].map((sign) => (
            <mesh key={`window-jamb-${sign}`} castShadow position={[(sign * (width + 0.1)) / 2, 0, 0.06]}>
              <boxGeometry args={[0.1, height, 0.12]} />
              <meshStandardMaterial color={palette.trim} roughness={0.8} />
            </mesh>
          ))}
          {/* 窗棂 */}
          <mesh position={[0, 0, 0.045]}>
            <boxGeometry args={[0.05, height, 0.05]} />
            <meshStandardMaterial color={palette.trim} roughness={0.8} />
          </mesh>
          <mesh position={[0, 0, 0.045]}>
            <boxGeometry args={[width, 0.05, 0.05]} />
            <meshStandardMaterial color={palette.trim} roughness={0.8} />
          </mesh>
          {/* 木百叶（住宅） */}
          {residential &&
            [-1, 1].map((sign) => (
              <mesh
                key={`shutter-${sign}`}
                castShadow
                position={[sign * (width / 2 + 0.26), 0, 0.04]}
              >
                <boxGeometry args={[0.34, height + 0.12, 0.07]} />
                <meshStandardMaterial color={palette.roof} roughness={0.85} />
              </mesh>
            ))}
          {/* 窗台花箱 */}
          {residential && (
            <mesh castShadow position={[0, -height / 2 - 0.2, 0.18]}>
              <boxGeometry args={[width * 0.9, 0.24, 0.26]} />
              <meshStandardMaterial color="#8fae6a" roughness={0.95} />
            </mesh>
          )}
        </>
      )}
    </group>
  );
}

/** 钟楼表盘：铜边圆盘 + 12 时刻度 + 时针分针（静态读数 10:10）。局部 +Z 朝外。 */
function ClockFace({ depth, wallTop }: { depth: number; wallTop: number }) {
  const radius = 1.5;
  const rims = [0, 0.34, 0.68, 1.02, 1.36].map((ratio) => radius * ratio);
  return (
    <group position={[0, wallTop - 2.6, depth / 2 + 0.08]}>
      {/* 表盘 + 铜边 */}
      <mesh castShadow rotation={[Math.PI / 2, 0, 0]}>
        <cylinderGeometry args={[radius + 0.14, radius + 0.14, 0.16, 40]} />
        <meshStandardMaterial color="#8a6a3c" roughness={0.42} metalness={0.55} />
      </mesh>
      <mesh position={[0, 0, 0.1]} rotation={[Math.PI / 2, 0, 0]}>
        <cylinderGeometry args={[radius, radius, 0.06, 40]} />
        <meshStandardMaterial color="#f4ecd8" roughness={0.7} emissive="#ffe6b8" emissiveIntensity={0.16} />
      </mesh>
      {/* 12 时刻度（长刻度每 3 小时） */}
      {Array.from({ length: 12 }).map((_, index) => {
        const angle = (index / 12) * Math.PI * 2;
        const major = index % 3 === 0;
        const length = major ? 0.26 : 0.14;
        return (
          <mesh
            key={`tick-${index}`}
            position={[Math.sin(angle) * (radius - length / 2 - 0.06), Math.cos(angle) * (radius - length / 2 - 0.06), 0.15]}
            rotation={[0, 0, -angle]}
          >
            <boxGeometry args={[major ? 0.07 : 0.045, length, 0.03]} />
            <meshStandardMaterial color="#4a3a26" roughness={0.6} />
          </mesh>
        );
      })}
      {/* 指针：10:10 */}
      <mesh position={[Math.sin(-Math.PI / 3) * 0.42, Math.cos(-Math.PI / 3) * 0.42, 0.19]} rotation={[0, 0, Math.PI / 3]}>
        <boxGeometry args={[0.09, 0.9, 0.035]} />
        <meshStandardMaterial color="#2f2418" roughness={0.5} />
      </mesh>
      <mesh position={[Math.sin(Math.PI / 3) * 0.55, Math.cos(Math.PI / 3) * 0.55, 0.21]} rotation={[0, 0, -Math.PI / 3]}>
        <boxGeometry args={[0.06, 1.25, 0.03]} />
        <meshStandardMaterial color="#2f2418" roughness={0.5} />
      </mesh>
      <mesh position={[0, 0, 0.23]}>
        <sphereGeometry args={[0.09, 12, 12]} />
        <meshStandardMaterial color="#8a6a3c" roughness={0.4} metalness={0.6} />
      </mesh>
      {/* 盘沿四角铆钉，避免大圆盘看起来太"贴纸" */}
      {rims.slice(1, 3).map((r, index) =>
        [0, 1, 2, 3].map((quarter) => {
          const angle = (quarter / 4) * Math.PI * 2 + Math.PI / 4;
          return (
            <mesh key={`rivet-${index}-${quarter}`} position={[Math.cos(angle) * r, Math.sin(angle) * r, 0.13]}>
              <sphereGeometry args={[0.035, 8, 8]} />
              <meshStandardMaterial color="#6d5330" roughness={0.45} metalness={0.6} />
            </mesh>
          );
        }),
      )}
    </group>
  );
}

/** 双坡屋顶：两块斜板 + 山墙三角，屋脊沿 X 轴。 */
function GableRoof({
  width,
  depth,
  height,
  overhang,
  color,
  wallColor,
}: {
  width: number;
  depth: number;
  height: number;
  overhang: number;
  color: string;
  wallColor: string;
}) {
  const half = depth / 2 + overhang;
  const rise = depth * 0.28;
  const angle = Math.atan2(rise, half);
  const slabLength = Math.hypot(half, rise);

  return (
    <group>
      <mesh castShadow receiveShadow position={[0, height + rise / 2, half / 2]} rotation={[angle, 0, 0]}>
        <boxGeometry args={[width + overhang * 2, 0.18, slabLength]} />
        <meshStandardMaterial color={color} roughness={0.9} />
      </mesh>
      <mesh castShadow receiveShadow position={[0, height + rise / 2, -half / 2]} rotation={[-angle, 0, 0]}>
        <boxGeometry args={[width + overhang * 2, 0.18, slabLength]} />
        <meshStandardMaterial color={color} roughness={0.9} />
      </mesh>
      {/* 屋脊 */}
      <mesh castShadow position={[0, height + rise + 0.06, 0]}>
        <boxGeometry args={[width + overhang * 2 + 0.1, 0.14, 0.22]} />
        <meshStandardMaterial color={color} roughness={0.85} />
      </mesh>
      {/* 山墙三角：两端（±X）封口，三角形在 YZ 平面内，顶点落在屋脊 */}
      {[-1, 1].map((sign) => (
        <mesh
          key={`gable-${sign}`}
          castShadow
          position={[sign * (width / 2 - 0.02), height, 0]}
          rotation={[0, (sign * Math.PI) / 2, 0]}
        >
          <shapeGeometry args={[gableShape(depth, rise)]} />
          <meshStandardMaterial color={wallColor} roughness={0.9} side={THREE.DoubleSide} />
        </mesh>
      ))}
    </group>
  );
}

function gableShape(span: number, rise: number): THREE.Shape {
  const shape = new THREE.Shape();
  shape.moveTo(-span / 2, 0);
  shape.lineTo(span / 2, 0);
  shape.lineTo(0, rise);
  shape.closePath();
  return shape;
}

/** 平屋顶：女儿墙 + 空调外机/烟囱/水塔一类轮廓细节。 */
function FlatRoof({
  width,
  depth,
  height,
  overhang,
  color,
  trim,
  style,
}: {
  width: number;
  depth: number;
  height: number;
  overhang: number;
  color: string;
  trim: string;
  style: string;
}) {
  return (
    <group>
      <mesh castShadow receiveShadow position={[0, height + 0.25, 0]}>
        <boxGeometry args={[width + overhang * 2, 0.5, depth + overhang * 2]} />
        <meshStandardMaterial color={color} roughness={0.9} />
      </mesh>
      {/* 女儿墙 */}
      {[-1, 1].map((sign) => (
        <mesh key={`parapet-z-${sign}`} castShadow position={[0, height + 0.62, (sign * (depth + overhang * 2)) / 2]}>
          <boxGeometry args={[width + overhang * 2, 0.3, 0.16]} />
          <meshStandardMaterial color={trim} roughness={0.9} />
        </mesh>
      ))}
      {[-1, 1].map((sign) => (
        <mesh key={`parapet-x-${sign}`} castShadow position={[(sign * (width + overhang * 2)) / 2, height + 0.62, 0]}>
          <boxGeometry args={[0.16, 0.3, depth + overhang * 2]} />
          <meshStandardMaterial color={trim} roughness={0.9} />
        </mesh>
      ))}
      {/* 屋顶设备 */}
      {style === "shop" ? (
        <mesh castShadow position={[width * 0.22, height + 0.85, -depth * 0.18]}>
          <boxGeometry args={[0.9, 0.5, 0.7]} />
          <meshStandardMaterial color="#b8c0c2" roughness={0.55} metalness={0.25} />
        </mesh>
      ) : (
        <mesh castShadow position={[-width * 0.22, height + 1.0, depth * 0.14]}>
          <boxGeometry args={[0.62, 1.1, 0.62]} />
          <meshStandardMaterial color="#a66a50" roughness={0.9} />
        </mesh>
      )}
    </group>
  );
}

/* ========================================================================= */
/* RenderProbe — 开发期渲染自检：帧率/绘制调用/相机位置，输出到 dev 终端        */
/* ========================================================================= */

function RenderProbe() {
  const gl = useThree((state) => state.gl);
  const scene = useThree((state) => state.scene);
  const camera = useThree((state) => state.camera);
  const frames = useRef(0);
  const elapsed = useRef(0);
  const samples = useRef(0);

  useFrame((_, delta) => {
    if (process.env.NODE_ENV === "production" || samples.current >= 6) return;
    frames.current += 1;
    elapsed.current += delta;
    if (elapsed.current < 1.5) return;
    console.warn("[boomtown] render probe", {
      fps: Math.round(frames.current / elapsed.current),
      calls: gl.info.render.calls,
      triangles: gl.info.render.triangles,
      geometries: gl.info.memory.geometries,
      canvas: [
        gl.domElement.width,
        gl.domElement.height,
        gl.domElement.clientWidth,
        gl.domElement.clientHeight,
      ],
      dpr: Number(gl.getPixelRatio().toFixed(2)),
      camera: camera.position.toArray().map((value) => Number(value.toFixed(2))),
      children: scene.children.length,
    });
    samples.current += 1;
    frames.current = 0;
    elapsed.current = 0;
  });

  return null;
}

/* ========================================================================= */
/* Atmosphere — 程序化天空 + 云层 + 昼夜色温 / 雾 / 雨循环                      */
/* 参考单文件实现的「全程序化环境」：没有任何贴图与音频资源文件。              */
/* ========================================================================= */

const SKY_VERTEX = /* glsl */ `
  varying vec3 vDir;
  void main() {
    vDir = position;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const SKY_FRAGMENT = /* glsl */ `
  varying vec3 vDir;
  uniform vec3 uTop;
  uniform vec3 uHorizon;
  uniform vec3 uSunColor;
  uniform vec3 uSunDir;
  void main() {
    vec3 dir = normalize(vDir);
    float h = clamp(dir.y * 0.5 + 0.5, 0.0, 1.0);
    vec3 color = mix(uHorizon, uTop, pow(h, 0.75));
    float sun = pow(max(dot(dir, normalize(uSunDir)), 0.0), 420.0);
    color += uSunColor * sun * 0.9;
    gl_FragColor = vec4(color, 1.0);
  }
`;

const DAY_CYCLE_SECONDS = 480;
const RAIN_COUNT = 420;
const SUN_COLOR_HIGH = new THREE.Color("#fff4d6");
const SUN_COLOR_LOW = new THREE.Color("#ffb877");
const HORIZON_DAY = new THREE.Color("#cfe6ee");
const HORIZON_WARM = new THREE.Color("#f1c7a0");
const TOP_DAY = new THREE.Color("#6fa8cf");
const TOP_WARM = new THREE.Color("#7f8fb8");

function smoothstep(edge0: number, edge1: number, value: number): number {
  const t = Math.max(0, Math.min(1, (value - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

function Atmosphere({ shadows }: { shadows: boolean }) {
  const dirRef = useRef<THREE.DirectionalLight>(null);
  const hemiRef = useRef<THREE.HemisphereLight>(null);
  const ambientRef = useRef<THREE.AmbientLight>(null);
  const skyRef = useRef<THREE.ShaderMaterial>(null);
  const cloudRef = useRef<THREE.Group>(null);
  const rainRef = useRef<THREE.Points>(null);
  const camera = useThree((state) => state.camera);
  const scene = useThree((state) => state.scene);

  const skyUniforms = useMemo(
    () => ({
      uTop: { value: TOP_DAY.clone() },
      uHorizon: { value: HORIZON_DAY.clone() },
      uSunColor: { value: SUN_COLOR_HIGH.clone() },
      uSunDir: { value: new THREE.Vector3(-0.45, 0.7, 0.35).normalize() },
    }),
    [],
  );

  const clouds = useMemo(() => {
    const random = createRng(915);
    return Array.from({ length: 9 }, () => {
      const angle = random() * Math.PI * 2;
      const radius = 70 + random() * 90;
      return {
        x: Math.cos(angle) * radius,
        y: 55 + random() * 35,
        z: Math.sin(angle) * radius,
        scale: 26 + random() * 30,
        rotation: random() * Math.PI * 2,
      };
    });
  }, []);

  const rain = useMemo(() => {
    const positions = new Float32Array(RAIN_COUNT * 3);
    const speeds = new Float32Array(RAIN_COUNT);
    const random = createRng(4242);
    for (let index = 0; index < RAIN_COUNT; index += 1) {
      positions[index * 3] = (random() * 2 - 1) * 26;
      positions[index * 3 + 1] = random() * 24;
      positions[index * 3 + 2] = (random() * 2 - 1) * 26;
      speeds[index] = 16 + random() * 10;
    }
    return { positions, speeds };
  }, []);

  const tint = useMemo(() => new THREE.Color(), []);
  const horizon = useMemo(() => new THREE.Color(), []);

  useFrame((_, deltaRaw) => {
    const dt = Math.min(deltaRaw, 0.05);
    const phase = ((performance.now() / 1000) % DAY_CYCLE_SECONDS) / DAY_CYCLE_SECONDS;
    // 0 = 黄昏, 1 = 正午
    const sun = 0.5 + 0.5 * Math.sin(phase * Math.PI * 2 - Math.PI / 2);
    const rainIntensity = smoothstep(
      0.8,
      0.98,
      0.5 + 0.5 * Math.sin(phase * Math.PI * 2 * 3 + 1.2),
    );

    if (dirRef.current) {
      dirRef.current.intensity = (1.25 + sun * 0.55) * (1 - rainIntensity * 0.4);
      dirRef.current.color.copy(SUN_COLOR_LOW).lerp(SUN_COLOR_HIGH, sun);
      dirRef.current.position.set(
        -26 + Math.sin(phase * Math.PI * 2) * 10,
        38 + sun * 8,
        16 + Math.cos(phase * Math.PI * 2) * 10,
      );
    }
    if (hemiRef.current) {
      hemiRef.current.intensity = 0.32 + sun * 0.18;
      tint.copy(HORIZON_WARM).lerp(HORIZON_DAY, sun);
      hemiRef.current.color.copy(tint);
    }
    if (ambientRef.current) {
      ambientRef.current.intensity = 0.2 + sun * 0.1;
    }

    horizon.copy(HORIZON_WARM).lerp(HORIZON_DAY, sun);
    if (skyRef.current) {
      const uniforms = skyRef.current.uniforms;
      (uniforms.uTop!.value as THREE.Color).copy(TOP_WARM).lerp(TOP_DAY, sun);
      (uniforms.uHorizon!.value as THREE.Color).copy(horizon);
      (uniforms.uSunColor!.value as THREE.Color)
        .copy(SUN_COLOR_LOW)
        .lerp(SUN_COLOR_HIGH, sun);
      (uniforms.uSunDir!.value as THREE.Vector3)
        .set(-0.5 + Math.sin(phase * Math.PI * 2) * 0.3, 0.35 + sun * 0.5, 0.4)
        .normalize();
    }

    if (scene.fog instanceof THREE.Fog) {
      scene.fog.color.copy(horizon);
      scene.fog.far = 200 - rainIntensity * 70;
    }

    if (cloudRef.current) {
      cloudRef.current.rotation.y += dt * (0.006 + rainIntensity * 0.02);
    }

    if (rainRef.current) {
      const material = rainRef.current.material as THREE.PointsMaterial;
      material.opacity = rainIntensity * 0.6;
      rainRef.current.visible = rainIntensity > 0.02;
      if (rainRef.current.visible) {
        const attribute = rainRef.current.geometry.getAttribute("position") as THREE.BufferAttribute;
        const positions = attribute.array as Float32Array;
        for (let index = 0; index < RAIN_COUNT; index += 1) {
          positions[index * 3 + 1]! -= rain.speeds[index]! * dt;
          if (positions[index * 3 + 1]! < 0) positions[index * 3 + 1] = 24;
        }
        attribute.needsUpdate = true;
        rainRef.current.position.set(camera.position.x, 0, camera.position.z);
      }
    }
  });

  return (
    <>
      <hemisphereLight ref={hemiRef} args={["#ffe7c4", "#546e53", 0.5]} />
      <ambientLight ref={ambientRef} intensity={0.3} />
      <directionalLight
        ref={dirRef}
        castShadow={shadows}
        position={[-24, 42, 18]}
        intensity={1.6}
        color="#fff0cf"
        shadow-mapSize={[2048, 2048]}
        shadow-camera-left={-60}
        shadow-camera-right={60}
        shadow-camera-top={60}
        shadow-camera-bottom={-60}
        shadow-camera-near={1}
        shadow-camera-far={160}
        shadow-bias={-0.0005}
      />
      {/* 天空穹顶：渐变 + 太阳光斑，不参与雾 */}
      <mesh renderOrder={-2} frustumCulled={false}>
        <sphereGeometry args={[210, 24, 16]} />
        <shaderMaterial
          ref={skyRef}
          uniforms={skyUniforms}
          vertexShader={SKY_VERTEX}
          fragmentShader={SKY_FRAGMENT}
          side={THREE.BackSide}
          depthWrite={false}
          fog={false}
        />
      </mesh>
      {/* 程序化云层：同一张 Canvas 云贴图，缓慢绕场景漂移 */}
      {CLOUD_TEX && (
        <group ref={cloudRef}>
          {clouds.map((cloud, index) => (
            <mesh
              key={`cloud-${index}`}
              position={[cloud.x, cloud.y, cloud.z]}
              rotation={[0, cloud.rotation, 0]}
              scale={[cloud.scale, cloud.scale * 0.55, 1]}
            >
              <planeGeometry args={[1, 1]} />
              <meshBasicMaterial
                map={CLOUD_TEX}
                transparent
                opacity={0.55}
                depthWrite={false}
                toneMapped={false}
                side={THREE.DoubleSide}
                fog={false}
              />
            </mesh>
          ))}
        </group>
      )}
      {/* 雨：围绕相机循环下落，雨量由天气相位驱动 */}
      <points ref={rainRef} visible={false} frustumCulled={false}>
        <bufferGeometry>
          <bufferAttribute attach="attributes-position" args={[rain.positions, 3]} />
        </bufferGeometry>
        <pointsMaterial
          color="#b7d3e2"
          size={0.14}
          sizeAttenuation
          transparent
          opacity={0}
          depthWrite={false}
        />
      </points>
    </>
  );
}

/* ========================================================================= */
/* Decorations — 固定种子的草丛 / 石块 / 野花，仅客户端视觉，不参与碰撞        */
/* ========================================================================= */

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

function Decorations() {
  const grass = useMemo(
    () =>
      scatterPoints(101, 240, WORLD_HALF_WIDTH, WORLD_HALF_DEPTH, (x, z) =>
        isDecorBlocked(x, z, true),
      ),
    [],
  );
  const stones = useMemo(
    () =>
      scatterPoints(211, 56, WORLD_HALF_WIDTH, WORLD_HALF_DEPTH, (x, z) =>
        isDecorBlocked(x, z, false),
      ),
    [],
  );
  const flowers = useMemo(
    () =>
      scatterPoints(307, 72, WORLD_HALF_WIDTH, WORLD_HALF_DEPTH, (x, z) =>
        isDecorBlocked(x, z, true),
      ),
    [],
  );

  const grassRef = useRef<THREE.InstancedMesh>(null);
  const stoneRef = useRef<THREE.InstancedMesh>(null);
  const stemRef = useRef<THREE.InstancedMesh>(null);
  const flowerRef = useRef<THREE.InstancedMesh>(null);

  const resources = useMemo(() => {
    const grassGeometry = new THREE.ConeGeometry(0.055, 0.22, 4);
    const stoneGeometry = new THREE.DodecahedronGeometry(0.18, 0);
    const stemGeometry = new THREE.CylinderGeometry(0.015, 0.02, 0.22, 4);
    const flowerGeometry = new THREE.IcosahedronGeometry(0.07, 0);
    const grassMaterial = new THREE.MeshStandardMaterial({ color: "#7ba55f", roughness: 1 });
    const stoneMaterial = new THREE.MeshStandardMaterial({ color: "#9a927f", roughness: 1 });
    const stemMaterial = new THREE.MeshStandardMaterial({ color: "#4f7a43", roughness: 1 });
    const flowerMaterial = new THREE.MeshStandardMaterial({ color: "#ffffff", roughness: 0.8 });
    return {
      grassGeometry,
      stoneGeometry,
      stemGeometry,
      flowerGeometry,
      grassMaterial,
      stoneMaterial,
      stemMaterial,
      flowerMaterial,
    };
  }, []);

  useEffect(() => {
    const dummy = new THREE.Object3D();
    const grassMesh = grassRef.current;
    if (grassMesh) {
      grass.forEach((point, index) => {
        dummy.position.set(point.x, 0.11 * point.scale, point.z);
        dummy.rotation.set(0, point.rotation, 0);
        dummy.scale.set(point.scale, point.scale, point.scale);
        dummy.updateMatrix();
        grassMesh.setMatrixAt(index, dummy.matrix);
      });
      grassMesh.instanceMatrix.needsUpdate = true;
    }
    const stoneMesh = stoneRef.current;
    if (stoneMesh) {
      stones.forEach((point, index) => {
        dummy.position.set(point.x, 0.12 * point.scale, point.z);
        dummy.rotation.set(point.rotation * 0.4, point.rotation, 0);
        dummy.scale.set(point.scale, point.scale * 0.75, point.scale);
        dummy.updateMatrix();
        stoneMesh.setMatrixAt(index, dummy.matrix);
      });
      stoneMesh.instanceMatrix.needsUpdate = true;
    }
    const stemMesh = stemRef.current;
    const flowerMesh = flowerRef.current;
    const palette = ["#e7779b", "#ffd36b", "#c68cff", "#ff8a5c"].map(
      (color) => new THREE.Color(color),
    );
    flowers.forEach((point, index) => {
      if (stemMesh) {
        dummy.position.set(point.x, 0.11 * point.scale, point.z);
        dummy.rotation.set(0, point.rotation, 0);
        dummy.scale.setScalar(point.scale);
        dummy.updateMatrix();
        stemMesh.setMatrixAt(index, dummy.matrix);
      }
      if (flowerMesh) {
        dummy.position.set(point.x, 0.24 * point.scale, point.z);
        dummy.rotation.set(0, point.rotation, 0);
        dummy.scale.setScalar(point.scale);
        dummy.updateMatrix();
        flowerMesh.setMatrixAt(index, dummy.matrix);
        flowerMesh.setColorAt(
          index,
          palette[Math.min(palette.length - 1, Math.floor(point.tint * palette.length))]!,
        );
      }
    });
    if (stemMesh) stemMesh.instanceMatrix.needsUpdate = true;
    if (flowerMesh) {
      flowerMesh.instanceMatrix.needsUpdate = true;
      if (flowerMesh.instanceColor) flowerMesh.instanceColor.needsUpdate = true;
    }
  }, [grass, stones, flowers]);

  useEffect(() => {
    return () => {
      for (const resource of Object.values(resources)) resource.dispose();
    };
  }, [resources]);

  return (
    <>
      {grass.length > 0 && (
        <instancedMesh
          ref={grassRef}
          args={[resources.grassGeometry, resources.grassMaterial, grass.length]}
        />
      )}
      {stones.length > 0 && (
        <instancedMesh
          ref={stoneRef}
          args={[resources.stoneGeometry, resources.stoneMaterial, stones.length]}
        />
      )}
      {flowers.length > 0 && (
        <>
          <instancedMesh
            ref={stemRef}
            args={[resources.stemGeometry, resources.stemMaterial, flowers.length]}
          />
          <instancedMesh
            ref={flowerRef}
            args={[resources.flowerGeometry, resources.flowerMaterial, flowers.length]}
          />
        </>
      )}
    </>
  );
}

/* ========================================================================= */
/* SceneReady — 首帧渲染完成信号，驱动加载动画进入下一阶段                     */
/* ========================================================================= */

function SceneReady({ onReady }: { onReady?: () => void }) {
  const fired = useRef(false);
  useFrame(() => {
    if (fired.current) return;
    fired.current = true;
    onReady?.();
  });
  return null;
}

/* ========================================================================= */
/* CameraRig — 第一人称相机 + 本地输入预测 + 震屏                              */
/* 从 sceneStateRef.current 读数据，永不 re-render                              */
/* ========================================================================= */

function CameraRig({
  sceneStateRef,
  look,
  keys,
  inputTrack,
  shakeRef,
  localStateRef,
}: {
  sceneStateRef: React.MutableRefObject<GameSceneProps["sceneStateRef"]["current"]>;
  look: LookRef;
  keys: Set<string>;
  inputTrack: React.MutableRefObject<{ lastMoveSequence: number }>;
  shakeRef: React.MutableRefObject<HitstopRef["current"]>;
  localStateRef: React.MutableRefObject<LocalMotionState>;
}) {
  const shakeOffset = useMemo(() => new THREE.Vector3(), []);
  /** Walk Bob 相位，随时间累加，仅移动时推进 */
  const bobPhaseRef = useRef(0);
  /** Walk Bob 权重：起停时平滑淡入淡出 */
  const bobWeightRef = useRef(0);
  /** 冲刺视觉权重：bob 幅度/频率与 FOV 一起平滑过渡，避免按住 Shift 瞬间跳变 */
  const sprintBlendRef = useRef(0);
  /** 武器后坐弹簧：射击冲量 → 刚度回弹，比单纯指数衰减更像真枪 */
  const recoilRef = useRef({
    pitch: { value: 0, velocity: 0 },
    yaw: { value: 0, velocity: 0 },
    roll: { value: 0, velocity: 0 },
  });
  /** 已消费的 localShotAt，边沿触发后坐 */
  const lastShotRef = useRef(0);
  /** 平滑 FOV 当前值 */
  const fovRef = useRef(getSettings().fov);
  /** 上一帧 shake intensity —— 边沿触发 view kick */
  const lastShakeRef = useRef(0);

  // priority -1：确保相机先于武器 viewmodel 更新，避免手持枪比镜头晚一帧产生抖动
  useFrame(({ camera }, deltaRaw) => {
    const sid = sceneStateRef.current;
    if (!sid.localPlayerId) return;
    const localActor = sid.actors.find((a) => a.playerId === sid.localPlayerId);
    if (!localActor) return;
    const dt = Math.min(deltaRaw, 0.05);
    const st = localStateRef.current;

    // ---------- 惰性对齐出生点：避免首帧从 (0,0,0) 弹到出生点 ----------
    if (!st.inited) {
      st.pos.set(localActor.position.x, localActor.position.y, localActor.position.z);
      st.inited = true;
    }

    // isBoss 判断
    const isBoss = sid.room?.bossId === sid.localPlayerId;
    const speed = isBoss ? MOVEMENT.BOSS_SPEED_MPS : MOVEMENT.GUARD_SPEED_MPS;
    const radius = isBoss ? MOVEMENT.BOSS_RADIUS_M : MOVEMENT.GUARD_RADIUS_M;

    // =====================================================================
    // 客户端预测 —— 与服务端 applyInput + tick 逐字一致：
    //   move = forward*f + right*s，且长度 > 1 时归一化（服务端 applyInput 同款）
    //   forward = { x: -sin(yaw), z: -cos(yaw) } / right = { x: cos(yaw), z: -sin(yaw) }
    //   Sprint 仅对守卫生效（服务端 tick 的 sprinting 判定带 !isBoss）
    //   先算 X 再算 Z，每步都过 isBlockedAt —— 与服务端 resolve 顺序完全一致
    // =====================================================================
    const yaw = look.current.yaw;
    const f = Number(keys.has("KeyW")) - Number(keys.has("KeyS"));
    const s = Number(keys.has("KeyD")) - Number(keys.has("KeyA"));
    const sprinting =
      !isBoss && (keys.has("ShiftLeft") || keys.has("ShiftRight"));
    const sprint = sprinting ? MOVEMENT.SPRINT_MULTIPLIER : 1;

    let mx = -Math.sin(yaw) * f + Math.cos(yaw) * s;
    let mz = -Math.cos(yaw) * f - Math.sin(yaw) * s;
    const moveLen = Math.hypot(mx, mz);
    const inputActive = moveLen > 0.01;

    let wasMoving = st.moving;
    st.moving = inputActive;

    if (localActor.hp > 0 && inputActive) {
      if (moveLen > 1) {
        mx /= moveLen;
        mz /= moveLen;
      }

      const step = speed * sprint * dt;
      const nextX = clampAxis(st.pos.x + mx * step, radius, WORLD_HALF_WIDTH);
      const nextZ = clampAxis(st.pos.z + mz * step, radius, WORLD_HALF_DEPTH);
      st.pos.x = isBlockedAt(nextX, st.pos.z, radius, st.pos.y) ? st.pos.x : nextX;
      st.pos.z = isBlockedAt(st.pos.x, nextZ, radius, st.pos.y) ? st.pos.z : nextZ;
    }

    // ---------- 跳跃 + walkable 顶面站立 ----------
    // 跳跃速度/重力/最大高度（与设计文档 §8.2 一致）
    const JUMP_VY = MOVEMENT.JUMP_SPEED_MPS;
    const JUMP_GRAVITY = MOVEMENT.GRAVITY_MPS2;
    const WALKABLE_STAND_TOLERANCE = 0.35; // 距离 walkable 顶面此范围内允许"落上去"

    const spaceNow = keys.has("Space");
    const groundY = localActor.position.y; // 服务端权威的当前地面 Y（=0，或上一次的 walkable 顶面 Y）
    if (spaceNow && !st.prevSpace && st.grounded && localActor.hp > 0) {
      st.velY = JUMP_VY;
      st.grounded = false;
      st.jumpBaseY = st.pos.y; // 起跳时的 Y，供下落时检测参考
    }
    st.prevSpace = spaceNow;

    if (!st.grounded) {
      st.velY -= JUMP_GRAVITY * dt;
      st.pos.y += st.velY * dt;

      // --- 落地检测 ---
      let landed = false;

      // 1) 服务端权威地面（始终可落）
      if (st.pos.y <= groundY) {
        st.pos.y = groundY;
        landed = true;
      }

      // 2) walkable 顶面（从上方下落时"踩上去"）
      if (!landed && st.velY <= 0) {
        const walkableTop = findStandableTopY(
          st.pos.x, st.pos.z,
          st.pos.y - WALKABLE_STAND_TOLERANCE * 2,
          st.pos.y + WALKABLE_STAND_TOLERANCE,
        );
        if (walkableTop !== null && st.pos.y <= walkableTop + WALKABLE_STAND_TOLERANCE) {
          st.pos.y = walkableTop;
          landed = true;
        }
      }

      if (landed) {
        st.velY = 0;
        st.grounded = true;
        st.jumpBaseY = st.pos.y; // 记录新的起跳基准面
      }
    } else {
      // 地面状态：让 pos.y 缓慢对齐到权威地面或当前 walkable 顶面
      // 但不做强制对齐（保留上一次 jumpBaseY），只服务端校正时会纠正
      if (Math.abs(st.pos.y - groundY) > 0.01 && groundY === 0) {
        st.pos.y = groundY;
      }
    }

    // =====================================================================
    // 服务端校正 —— 业界标准的 "stop-state correction"：
    //
    // - **移动中（inputActive=true）**：完全不校正。客户端预测自由前进，
    //   服务端始终落后一个快照往返（~0.4m @6m/s），这是预测的本意。
    //   每帧拉一次是"一抽一抽"的根因。
    //
    // - **停止边沿**：不能立刻拿当前快照校正。松开按键时服务端还在处理
    //   最后一批移动输入，快照里的位置落后客户端一个往返；此时校正等于
    //   把角色往回拽，也就是"移动完被轻微拉回"。先记录停止输入的序号，
    //   等快照里的 ack（Actor.sequence）追上后再比对，这时目标位置才是
    //   服务端停稳后的最终位置，残差通常 < 0.2m，不会触发可见的回弹。
    //
    // - **瞬移线以上**（撞墙卡死/传送/击退/复活）：无论在不在移动，
    //   直接对齐，避免穿模。
    // =====================================================================
    const sdx = localActor.position.x - st.pos.x;
    const sdz = localActor.position.z - st.pos.z;
    const sdist = Math.hypot(sdx, sdz);

    if (sdist >= SEPARATION_SNAP_M) {
      // 大偏差 → 直接对齐（撞墙/传送/击退/复活）
      st.pos.x = localActor.position.x;
      st.pos.z = localActor.position.z;
      st.snapStartAt = 0;
      st.stopAckSequence = 0;
    } else if (inputActive) {
      // 移动中 → 自由预测，不触发任何校正。中途按键取消正在进行的落定。
      st.snapStartAt = 0;
      st.stopAckSequence = 0;
    } else if (wasMoving && !st.moving && st.snapStartAt === 0 && st.stopAckSequence === 0) {
      // 停止边沿：只登记「停止输入」的序号，等 ack，不做位置修正
      st.stopAckSequence = inputTrack.current.lastMoveSequence + 1;
      st.stopAckSince = performance.now();
    }

    if (st.snapStartAt > 0) {
      // 落定进行中：400ms smoothstep，起止都没有速度突变
      const elapsed = performance.now() - st.snapStartAt;
      const t = Math.min(1, elapsed / 400);
      const eased = t * t * (3 - 2 * t);
      st.pos.x = st.snapFrom.x + (st.snapTarget.x - st.snapFrom.x) * eased;
      st.pos.z = st.snapFrom.z + (st.snapTarget.z - st.snapFrom.z) * eased;
      if (t >= 1) st.snapStartAt = 0;
    } else if (
      st.stopAckSequence > 0 &&
      (localActor.sequence >= st.stopAckSequence ||
        performance.now() - st.stopAckSince > STOP_ACK_TIMEOUT_MS)
    ) {
      // 服务端已处理停止输入（或超时兜底）→ 此时快照位置才是最终位置
      st.stopAckSequence = 0;
      if (sdist > STOP_CORRECTION_DEADZONE_M) {
        st.snapStartAt = performance.now();
        st.snapFrom.copy(st.pos);
        st.snapTarget.set(localActor.position.x, st.pos.y, localActor.position.z);
      }
    }

    // =====================================================================
    // 6) Walk Bob —— 走路/冲刺时相机做正弦上下 + 左右摆动，角色"活起来"
    //    起停用权重平滑，避免松键瞬间 bob 突然归零造成"跳一下"
    // =====================================================================
    const ads = !!look.current.ads;
    const isSprinting = !isBoss && sprinting;
    const sprintVisual = isSprinting && !ads ? 1 : 0;
    sprintBlendRef.current += (sprintVisual - sprintBlendRef.current) * (1 - Math.exp(-6 * dt));
    const sprintBob = sprintBlendRef.current;
    const bobActive = inputActive && st.grounded && !ads;
    if (bobActive) {
      const bobSpeed = BOB_SPEED_WALK + (BOB_SPEED_SPRINT - BOB_SPEED_WALK) * sprintBob;
      const prevPhase = bobPhaseRef.current;
      bobPhaseRef.current += bobSpeed * dt * Math.PI * 2;
      // 每跨过 π 的整数倍（一步落地）触发一次脚步
      if (Math.floor(prevPhase / Math.PI) !== Math.floor(bobPhaseRef.current / Math.PI)) {
        gameAudio.footstep(isSprinting);
      }
    }
    bobWeightRef.current += ((bobActive ? 1 : 0) - bobWeightRef.current) * (1 - Math.exp(-10 * dt));
    const bobHeight = BOB_HEIGHT_WALK + (BOB_HEIGHT_SPRINT - BOB_HEIGHT_WALK) * sprintBob;
    const bobLateral = BOB_LATERAL_WALK + (BOB_LATERAL_SPRINT - BOB_LATERAL_WALK) * sprintBob;
    const bobY = Math.sin(bobPhaseRef.current) * bobHeight * bobWeightRef.current;
    const bobX = Math.cos(bobPhaseRef.current * 2) * bobLateral * bobWeightRef.current;

    // =====================================================================
    // 7) 武器后坐弹簧 —— 开火边沿注入冲量，刚度/阻尼回弹
    //    水平/垂直/翻滚三轴独立弹簧，准心会「弹一下」再自然归位
    // =====================================================================
    const spring = recoilRef.current;
    const shotAt = sid.localShotAt;
    if (shotAt !== lastShotRef.current) {
      lastShotRef.current = shotAt;
      const cfg = weaponVisual(sid.localShotWeapon);
      spring.pitch.velocity += cfg.recoilPitch * 62;
      spring.yaw.velocity += (Math.random() * 2 - 1) * cfg.recoilYaw * 62;
      spring.roll.velocity += (Math.random() * 2 - 1) * cfg.recoilYaw * 24;
    }
    // 受击震屏也带一点视角上抬，强化被击中的体感
    const curShake = shakeRef.current.intensity;
    if (curShake > 0 && lastShakeRef.current === 0) {
      spring.pitch.velocity += curShake * 1.6;
    }
    lastShakeRef.current = curShake;

    const steps = Math.max(1, Math.min(4, Math.ceil(dt / (1 / 120))));
    const h = dt / steps;
    for (let step = 0; step < steps; step += 1) {
      spring.pitch.velocity +=
        (-RECOIL_STIFFNESS * spring.pitch.value - RECOIL_DAMPING * spring.pitch.velocity) * h;
      spring.pitch.value += spring.pitch.velocity * h;
      spring.yaw.velocity +=
        (-RECOIL_STIFFNESS * spring.yaw.value - RECOIL_DAMPING * spring.yaw.velocity) * h;
      spring.yaw.value += spring.yaw.velocity * h;
      spring.roll.velocity +=
        (-RECOIL_STIFFNESS * spring.roll.value - RECOIL_DAMPING * spring.roll.velocity) * h;
      spring.roll.value += spring.roll.velocity * h;
    }

    // =====================================================================
    // 8) FOV 动态插值 —— ADS 缩小 / Sprint 扩 / 基准值来自玩家设置
    // =====================================================================
    const settings = getSettings();
    const baseFov = ads
      ? settings.fov * ADS_FOV_SCALE
      : isSprinting
        ? settings.fov + SPRINT_FOV_ADD
        : settings.fov;
    const fovLerp = ads ? ADS_FOV_LERP : isSprinting ? SPRINT_FOV_LERP : 8;
    fovRef.current += (baseFov - fovRef.current) * (1 - Math.exp(-fovLerp * dt));
    const persp = camera as THREE.PerspectiveCamera;
    persp.fov = fovRef.current;
    persp.updateProjectionMatrix();

    // =====================================================================
    // 9) 第一人称相机 —— 眼位 + Walk Bob + 后坐/震屏
    //    与服务端弹道同源：EYE_HEIGHT 对齐 GUARD_EYE_HEIGHT_M，
    //    准心指向即摄像机前向，不存在第三人称的视差。
    // =====================================================================
    const aimYaw = look.current.yaw + spring.yaw.value;
    const aimPitch = look.current.pitch + spring.pitch.value;

    // ---------- 震屏 ----------
    const shakeAge = (performance.now() - shakeRef.current.time) / 1000;
    if (shakeAge < 0.35 && shakeRef.current.intensity > 0) {
      const falloff = Math.exp(-shakeAge * 10);
      shakeOffset.set(
        (Math.random() - 0.5) * shakeRef.current.intensity * falloff * 0.35,
        (Math.random() - 0.5) * shakeRef.current.intensity * falloff * 0.3,
        0,
      );
    } else {
      shakeOffset.set(0, 0, 0);
    }

    camera.position.set(st.pos.x, st.pos.y + EYE_HEIGHT + bobY, st.pos.z);
    // YXZ：先偏航再俯仰，roll 只做后坐的轻微侧倾
    camera.rotation.set(aimPitch, aimYaw, spring.roll.value * 0.8, "YXZ");
    // Bob / 震屏在相机局部坐标里叠加，抬头/低头时不会跑偏
    camera.translateX(bobX + shakeOffset.x);
    camera.translateY(shakeOffset.y);
  }, -1);

  return null;
}

/* ========================================================================= */
/* FirstPersonWeapon — 第一人称手持武器                                       */
/* 枪跟随相机；开火后坐、换弹下沉、切枪收枪、移动摆动全部是纯本地表现。         */
/* ========================================================================= */

function FirstPersonWeapon({
  sceneStateRef,
  look,
  keys,
}: {
  sceneStateRef: React.MutableRefObject<GameSceneProps["sceneStateRef"]["current"]>;
  look: LookRef;
  keys: Set<string>;
}) {
  const groupRef = useRef<THREE.Group>(null);
  const innerRef = useRef<THREE.Group>(null);
  const muzzleRef = useRef<THREE.Mesh>(null);
  const muzzleLightRef = useRef<THREE.PointLight>(null);
  /** 后坐剩余量（开火边沿置 1，指数衰减） */
  const kickRef = useRef(0);
  const muzzleUntilRef = useRef(0);
  const reloadStartRef = useRef(0);
  const lastShotSeenRef = useRef(0);
  const lastReloadSeenRef = useRef(0);
  const lastWeaponRef = useRef("");
  const switchStartRef = useRef(0);
  /** 基础挂点，ADS 时向屏幕中轴插值 */
  const mountRef = useRef({ ...VIEWMODEL_BASE });
  /** 镜头转动带来的武器滞后摆动（按角速度算，帧率无关） */
  const swayRef = useRef({ x: 0, y: 0 });
  const lastLookRef = useRef({ yaw: 0, pitch: 0, inited: false });
  /** 冲刺时收枪权重：枪身压低、枪口下压，起停都平滑过渡 */
  const sprintBlendRef = useRef(0);

  useFrame(({ camera }, deltaRaw) => {
    const group = groupRef.current;
    const inner = innerRef.current;
    if (!group || !inner) return;
    const dt = Math.min(deltaRaw, 0.05);
    const sid = sceneStateRef.current;
    const actor = sid.actors.find((a) => a.playerId === sid.localPlayerId);
    if (!actor || actor.hp <= 0) {
      group.visible = false;
      return;
    }
    group.visible = true;

    // 武器挂点 = 相机位置 + 朝向；inner 的偏移全在相机局部坐标里
    group.position.copy(camera.position);
    group.quaternion.copy(camera.quaternion);

    const ads = !!look.current.ads;
    const target = ads ? VIEWMODEL_ADS : VIEWMODEL_BASE;
    const mount = mountRef.current;
    const mountLerp = 1 - Math.exp(-(ads ? 16 : 12) * dt);
    mount.x += (target.x - mount.x) * mountLerp;
    mount.y += (target.y - mount.y) * mountLerp;
    mount.z += (target.z - mount.z) * mountLerp;

    // ---------- 开火 / 换弹 / 切枪边沿 ----------
    if (sid.localShotAt !== lastShotSeenRef.current) {
      lastShotSeenRef.current = sid.localShotAt;
      kickRef.current = 1;
      muzzleUntilRef.current = performance.now() + 55;
      if (muzzleLightRef.current) muzzleLightRef.current.intensity = 3.2;
    }
    if (sid.reloadAt !== lastReloadSeenRef.current) {
      lastReloadSeenRef.current = sid.reloadAt;
      reloadStartRef.current = performance.now();
    }
    if (actor.weapon !== lastWeaponRef.current) {
      if (lastWeaponRef.current) switchStartRef.current = performance.now();
      lastWeaponRef.current = actor.weapon;
    }

    const reloadDuration = Math.max(200, sid.localReloadDurationMs || 650);
    const reloadElapsed = performance.now() - reloadStartRef.current;
    const reloadActive = reloadStartRef.current > 0 && reloadElapsed < reloadDuration;
    let reloadSink = 0;
    let reloadRoll = 0;
    if (reloadActive) {
      const t = reloadElapsed / reloadDuration;
      const envelope = Math.sin(Math.min(1, t) * Math.PI);
      reloadSink = envelope * 0.2;
      reloadRoll = envelope * 0.55;
    }
    const switchElapsed = performance.now() - switchStartRef.current;
    const switchSink =
      switchStartRef.current > 0 && switchElapsed < 260
        ? Math.sin((switchElapsed / 260) * Math.PI) * 0.18
        : 0;

    kickRef.current *= Math.exp(-18 * dt);
    const kick = kickRef.current;

    // ---------- 镜头转动 → 武器滞后摆动（角速度驱动，和帧率无关） ----------
    const lookNow = look.current;
    const prev = lastLookRef.current;
    const yawRate = prev.inited && dt > 0 ? (lookNow.yaw - prev.yaw) / dt : 0;
    const pitchRate = prev.inited && dt > 0 ? (lookNow.pitch - prev.pitch) / dt : 0;
    prev.yaw = lookNow.yaw;
    prev.pitch = lookNow.pitch;
    prev.inited = true;
    const sway = swayRef.current;
    const swayLerp = 1 - Math.exp(-14 * dt);
    const swayScale = ads ? 0.35 : 1;
    const swayTargetX = Math.max(-0.026, Math.min(0.026, -yawRate * 0.0032)) * swayScale;
    const swayTargetY = Math.max(-0.02, Math.min(0.02, -pitchRate * 0.0032)) * swayScale;
    sway.x += (swayTargetX - sway.x) * swayLerp;
    sway.y += (swayTargetY - sway.y) * swayLerp;

    // ---------- 冲刺收枪：压低枪口，起停用权重平滑 ----------
    const sprinting = keys.has("ShiftLeft") || keys.has("ShiftRight");
    const sprintTarget = sprinting && !ads ? 1 : 0;
    sprintBlendRef.current += (sprintTarget - sprintBlendRef.current) * (1 - Math.exp(-9 * dt));
    const sprintBlend = sprintBlendRef.current;

    inner.position.set(
      mount.x + sway.x,
      mount.y + sway.y - reloadSink - switchSink - sprintBlend * 0.075,
      mount.z + kick * 0.06,
    );
    inner.rotation.set(
      kick * 0.16 + reloadSink * 0.6 - sprintBlend * 0.12,
      -sway.x * 0.6,
      reloadRoll + sway.y * 0.5 + sprintBlend * 0.16,
    );

    // ---------- 枪口闪光 / 点光源 ----------
    if (muzzleRef.current) {
      const firing = performance.now() < muzzleUntilRef.current;
      muzzleRef.current.visible = firing;
      if (firing) {
        const mat = muzzleRef.current.material as THREE.MeshBasicMaterial;
        mat.opacity = 0.55 + Math.random() * 0.45;
      }
    }
    if (muzzleLightRef.current && muzzleLightRef.current.intensity > 0.01) {
      muzzleLightRef.current.intensity *= Math.exp(-22 * dt);
    }
  });

  return (
    <group ref={groupRef} visible={false}>
      <group ref={innerRef} position={[VIEWMODEL_BASE.x, VIEWMODEL_BASE.y, VIEWMODEL_BASE.z]}>
        {/* 模型建模朝 +Z，转半圈让枪口朝相机前方 */}
        <group rotation={[0, VIEWMODEL_YAW_OFFSET, 0]} scale={VIEWMODEL_SCALE}>
          <WeaponModel muzzleRef={muzzleRef} muzzleLightRef={muzzleLightRef} />
        </group>
        {/* 补光放在枪与相机之间，照亮朝向镜头的一侧（不改动世界光照） */}
        <pointLight position={[0.15, 0.45, 0.75]} color="#ffe2b8" intensity={2.5} distance={2} decay={2} />
      </group>
    </group>
  );
}

/* ========================================================================= */
/* ShotTracer — 发光弹道 + 弹头                                                  */
/* ========================================================================= */

function ShotTracer({ from, to, hitstopRef }: { from: Vec3; to: Vec3; hitstopRef: HitstopRef }) {
  const refs = useRef<{
    main: THREE.Line | null;
    glow: THREE.Line | null;
    head: THREE.Mesh | null;
    tail: THREE.Mesh | null;
  }>({ main: null, glow: null, head: null, tail: null });
  const startTime = useRef(performance.now());

  const points = useMemo(
    () => [
      new THREE.Vector3(from.x, from.y, from.z),
      new THREE.Vector3(to.x, to.y, to.z),
    ],
    [from, to],
  );

  useFrame(() => {
    const t = (performance.now() - startTime.current) / 180;
    const fade = Math.max(0, 1 - t);
    if (refs.current.main) {
      const m = refs.current.main.material as THREE.LineBasicMaterial;
      m.opacity = fade * 0.9;
    }
    if (refs.current.glow) {
      const m = refs.current.glow.material as THREE.LineBasicMaterial;
      m.opacity = fade * 0.35;
    }
    if (refs.current.head) {
      const m = refs.current.head.material as THREE.MeshBasicMaterial;
      m.opacity = fade;
    }
    if (refs.current.tail) {
      const m = refs.current.tail.material as THREE.MeshBasicMaterial;
      m.opacity = fade * 0.6;
    }
  });

  // 把 refs 写进去
  useEffect(() => {
    // 给下面 primitive 挂 refs
  });

  return (
    <>
      <primitive
        ref={(obj: THREE.Object3D | null) => {
          if (obj instanceof THREE.Line) refs.current.main = obj;
        }}
        object={(() => {
          const geo = new THREE.BufferGeometry().setFromPoints(points);
          return new THREE.Line(
            geo,
            new THREE.LineBasicMaterial({ color: "#fff4b8", transparent: true, opacity: 0.9 }),
          );
        })()}
      />
      <primitive
        ref={(obj: THREE.Object3D | null) => {
          if (obj instanceof THREE.Line) refs.current.glow = obj;
        }}
        object={(() => {
          const geo = new THREE.BufferGeometry().setFromPoints(points);
          return new THREE.Line(
            geo,
            new THREE.LineBasicMaterial({ color: "#ff8c4a", transparent: true, opacity: 0.35 }),
          );
        })()}
      />
      <primitive
        ref={(obj: THREE.Object3D | null) => {
          if (obj instanceof THREE.Mesh) refs.current.head = obj;
        }}
        object={
          new THREE.Mesh(
            new THREE.SphereGeometry(0.12, 8, 6),
            new THREE.MeshBasicMaterial({ color: "#ffe98a", transparent: true, opacity: 1 }),
          )
        }
        position={[to.x, to.y, to.z]}
      />
      <primitive
        ref={(obj: THREE.Object3D | null) => {
          if (obj instanceof THREE.Mesh) refs.current.tail = obj;
        }}
        object={
          new THREE.Mesh(
            new THREE.SphereGeometry(0.1, 8, 6),
            new THREE.MeshBasicMaterial({ color: "#ff8c4a", transparent: true, opacity: 0.6 }),
          )
        }
        position={[from.x, from.y, from.z]}
      />
    </>
  );
}

/* ========================================================================= */
/* HitSpark — 命中时的粒子爆散                                                    */
/* ========================================================================= */

function HitSpark({
  position,
  receivedAt,
  hitstopRef,
}: {
  position: Vec3;
  receivedAt: number;
  hitstopRef: HitstopRef;
}) {
  const particlesRef = useRef<THREE.Points | null>(null);
  const startTime = receivedAt;
  const particleCount = 16;

  const { geometry, material } = useMemo(() => {
    const positions = new Float32Array(particleCount * 3);
    const velocities = new Float32Array(particleCount * 3);
    const colors = new Float32Array(particleCount * 3);
    const palette = [
      new THREE.Color("#ffe98a"),
      new THREE.Color("#ff8c4a"),
      new THREE.Color("#ffffff"),
    ];
    for (let i = 0; i < particleCount; i += 1) {
      positions[i * 3] = 0;
      positions[i * 3 + 1] = 0;
      positions[i * 3 + 2] = 0;
      const theta = Math.random() * Math.PI * 2;
      const phi = Math.acos(2 * Math.random() - 1);
      const speed = 2 + Math.random() * 3;
      velocities[i * 3] = Math.sin(phi) * Math.cos(theta) * speed;
      velocities[i * 3 + 1] = Math.cos(phi) * speed * 0.5 + 1.5;
      velocities[i * 3 + 2] = Math.sin(phi) * Math.sin(theta) * speed;
      const c = palette[Math.floor(Math.random() * palette.length)]!;
      colors[i * 3] = c.r;
      colors[i * 3 + 1] = c.g;
      colors[i * 3 + 2] = c.b;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    geo.setAttribute("color", new THREE.BufferAttribute(colors, 3));
    geo.userData.velocities = velocities;
    const mat = new THREE.PointsMaterial({
      size: 0.28,
      vertexColors: true,
      transparent: true,
      opacity: 1,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    return { geometry: geo, material: mat };
  }, []);

  useFrame((_, delta) => {
    if (!particlesRef.current) return;
    const elapsed = (performance.now() - startTime) / 1000;
    if (elapsed > 0.4) {
      particlesRef.current.visible = false;
      return;
    }
    const vel = geometry.userData.velocities as Float32Array;
    const posAttr = geometry.getAttribute("position") as THREE.BufferAttribute;
    const pos = posAttr.array as Float32Array;
    // noUncheckedIndexedAccess 开了，Float32Array 下标也得加非空断言
    for (let i = 0; i < particleCount; i += 1) {
      vel[i * 3 + 1]! -= 9.8 * delta;
      pos[i * 3]! += vel[i * 3]! * delta;
      pos[i * 3 + 1]! += vel[i * 3 + 1]! * delta;
      pos[i * 3 + 2]! += vel[i * 3 + 2]! * delta;
    }
    posAttr.needsUpdate = true;
    material.opacity = Math.max(0, 1 - elapsed / 0.4);
  });

  useEffect(() => {
    return () => {
      geometry.dispose();
      material.dispose();
    };
  }, [geometry, material]);

  return (
    <primitive
      ref={particlesRef}
      object={new THREE.Points(geometry, material)}
      position={[position.x, position.y, position.z]}
    />
  );
}

/* ========================================================================= */
/* StompWarning — 践踏预警圈（保留）                                             */
/* ========================================================================= */

function StompWarning({
  position,
  startedAt,
  durationMs,
  hitstopRef,
}: {
  position: Vec3;
  startedAt: number;
  durationMs: number;
  hitstopRef: HitstopRef;
}) {
  const mesh = useRef<THREE.Mesh>(null);

  useFrame(() => {
    if (!mesh.current) return;
    const progress = durationMs <= 0 ? 1 : (performance.now() - startedAt) / durationMs;
    const scale = 1.2 + Math.min(1, Math.max(0, progress)) * 6.8;
    mesh.current.scale.setScalar(scale);
  });

  return (
    <mesh ref={mesh} position={[position.x, 0.08, position.z]} rotation={[-Math.PI / 2, 0, 0]}>
      <ringGeometry args={[0.92, 1, 64]} />
      <meshBasicMaterial color="#ff7b5f" transparent opacity={0.8} side={THREE.DoubleSide} />
    </mesh>
  );
}

/* ========================================================================= */
/* PropMesh — 场景道具（保留）                                                  */
/* ========================================================================= */

function PropMesh({
  kind,
  position,
  scale = 1,
  yaw = 0,
}: {
  kind: string;
  position: Vec3;
  scale?: number;
  yaw?: number;
}) {
  // 清单里登记了真实模型就用 GLB，否则（没登记/没加载完/加载失败）回退程序化几何
  const model = usePropModel(kind);
  return (
    <group
      position={[position.x, position.y, position.z]}
      rotation={[0, (yaw * Math.PI) / 180, 0]}
      scale={scale}
    >
      {model ? <primitive object={model} /> : <ProceduralProp kind={kind} />}
    </group>
  );
}

/** 已有程序化几何的道具类型；未登记的类型回退成占位方块，方便发现遗漏。 */
const KNOWN_PROP_KINDS = new Set([
  "fountain",
  "bench",
  "crate",
  "lamp",
  "tree",
  "flowerbox",
  "ammoCrate",
  "weaponRack",
  "planter",
  "bike",
  "trashcan",
  "barrel",
  "cardboard",
  "mailbox",
  "menuboard",
  "sandwichboard",
  "flowercart",
  "icecreamcart",
  "catbed",
  "flagpole",
  "laundry",
  "bush",
  "flowers",
  "rock",
  "log",
  "pottedplant",
  "woodsign",
  "walllamp",
]);

/** 程序化回退几何：接入真实模型管线之前的那套形状，保持零资产时画面不变。 */
function ProceduralProp({ kind }: { kind: string }) {
  const woodMap = WOOD_TEX ?? undefined;
  return (
    <>
      {kind === "fountain" && (
        <>
          <mesh castShadow receiveShadow position={[0, 0.35, 0]}>
            <cylinderGeometry args={[2.1, 2.4, 0.7, 24]} />
            <meshStandardMaterial color="#c9c1ae" roughness={0.9} />
          </mesh>
          <mesh position={[0, 0.72, 0]} rotation={[Math.PI / 2, 0, 0]}>
            <torusGeometry args={[2.0, 0.1, 8, 32]} />
            <meshStandardMaterial color="#e4dcc8" roughness={0.7} />
          </mesh>
          <mesh position={[0, 0.62, 0]}>
            <cylinderGeometry args={[1.8, 1.8, 0.24, 24]} />
            <meshStandardMaterial
              color="#7fc3d6"
              roughness={0.15}
              metalness={0.1}
              transparent
              opacity={0.85}
            />
          </mesh>
          <mesh castShadow position={[0, 1.25, 0]}>
            <cylinderGeometry args={[0.28, 0.4, 1.2, 12]} />
            <meshStandardMaterial color="#d8d1bf" roughness={0.8} />
          </mesh>
          <mesh position={[0, 1.9, 0]}>
            <sphereGeometry args={[0.3, 14, 10]} />
            <meshStandardMaterial color="#d8d1bf" roughness={0.75} />
          </mesh>
          {[0, Math.PI / 2, Math.PI, (Math.PI * 3) / 2].map((angle) => (
            <mesh
              key={`jet-${angle}`}
              position={[Math.cos(angle) * 1.15, 1.02, Math.sin(angle) * 1.15]}
            >
              <cylinderGeometry args={[0.045, 0.06, 0.72, 6]} />
              <meshStandardMaterial color="#bfe8f2" transparent opacity={0.55} roughness={0.1} />
            </mesh>
          ))}
        </>
      )}
      {kind === "bench" && (
        <>
          {[-0.22, 0, 0.22].map((z, index) => (
            <mesh
              key={`seat-${z}`}
              castShadow
              receiveShadow
              position={[0, 0.46, z]}
            >
              <boxGeometry args={[2.4, 0.09, 0.18]} />
              <meshStandardMaterial
                map={woodMap}
                color={woodMap ? "#ffffff" : index % 2 === 0 ? "#c08d63" : "#b8835a"}
                roughness={0.82}
              />
            </mesh>
          ))}
          {[0.66, 0.84].map((y) => (
            <mesh key={`back-${y}`} castShadow position={[0, y, -0.32]}>
              <boxGeometry args={[2.4, 0.13, 0.07]} />
              <meshStandardMaterial
                map={woodMap}
                color={woodMap ? "#ffffff" : "#a5744d"}
                roughness={0.85}
              />
            </mesh>
          ))}
          <mesh position={[-1.05, 0.28, 0]}>
            <boxGeometry args={[0.14, 0.56, 0.55]} />
            <meshStandardMaterial color="#6f5a44" roughness={0.9} />
          </mesh>
          <mesh position={[1.05, 0.28, 0]}>
            <boxGeometry args={[0.14, 0.56, 0.55]} />
            <meshStandardMaterial color="#6f5a44" roughness={0.9} />
          </mesh>
        </>
      )}
      {kind === "crate" && (
        <>
          <mesh castShadow receiveShadow position={[0, 0.45, 0]}>
            <boxGeometry args={[0.9, 0.9, 0.9]} />
            <meshStandardMaterial
              map={woodMap}
              color={woodMap ? "#ffffff" : "#c99a63"}
              roughness={0.9}
            />
          </mesh>
          {(
            [
              [-0.42, -0.42],
              [-0.42, 0.42],
              [0.42, -0.42],
              [0.42, 0.42],
            ] as const
          ).map(([x, z]) => (
            <mesh key={`post-${x}-${z}`} castShadow position={[x, 0.45, z]}>
              <boxGeometry args={[0.09, 0.92, 0.09]} />
              <meshStandardMaterial color="#8a623f" roughness={0.9} />
            </mesh>
          ))}
          <mesh position={[0, 0.45, 0.455]}>
            <boxGeometry args={[0.78, 0.08, 0.02]} />
            <meshStandardMaterial color="#8a623f" roughness={0.9} />
          </mesh>
          <mesh position={[0, 0.45, -0.455]}>
            <boxGeometry args={[0.78, 0.08, 0.02]} />
            <meshStandardMaterial color="#8a623f" roughness={0.9} />
          </mesh>
        </>
      )}
      {kind === "lamp" && (
        <>
          <mesh castShadow receiveShadow position={[0, 0.12, 0]}>
            <cylinderGeometry args={[0.3, 0.36, 0.24, 12]} />
            <meshStandardMaterial color="#3c464a" roughness={0.8} />
          </mesh>
          <mesh castShadow position={[0, 1.8, 0]}>
            <cylinderGeometry args={[0.09, 0.13, 3.6, 10]} />
            <meshStandardMaterial color="#4d5a5e" roughness={0.65} metalness={0.3} />
          </mesh>
          <mesh position={[0, 3.72, 0]} rotation={[Math.PI / 2, 0, 0]}>
            <torusGeometry args={[0.38, 0.035, 6, 16]} />
            <meshStandardMaterial color="#3c464a" roughness={0.7} metalness={0.3} />
          </mesh>
          <mesh position={[0, 3.72, 0]}>
            <sphereGeometry args={[0.32, 12, 10]} />
            <meshStandardMaterial color="#ffe9a8" emissive="#ffcf6a" emissiveIntensity={1.1} />
          </mesh>
        </>
      )}
      {kind === "tree" && (
        <>
          <mesh castShadow receiveShadow position={[0, 0.12, 0]}>
            <cylinderGeometry args={[0.52, 0.62, 0.24, 12]} />
            <meshStandardMaterial color="#9a7d5a" roughness={0.95} />
          </mesh>
          <mesh castShadow position={[0, 1.1, 0]}>
            <cylinderGeometry args={[0.22, 0.34, 2.2, 10]} />
            <meshStandardMaterial color="#8a6544" roughness={0.95} />
          </mesh>
          <mesh castShadow position={[0, 2.9, 0]}>
            <sphereGeometry args={[1.35, 14, 12]} />
            <meshStandardMaterial color="#6faa63" roughness={0.9} />
          </mesh>
          <mesh castShadow position={[0.72, 2.55, 0.26]}>
            <sphereGeometry args={[0.86, 12, 10]} />
            <meshStandardMaterial color="#5f9858" roughness={0.9} />
          </mesh>
          <mesh castShadow position={[-0.66, 2.7, -0.3]}>
            <sphereGeometry args={[0.78, 12, 10]} />
            <meshStandardMaterial color="#7fbb6d" roughness={0.9} />
          </mesh>
        </>
      )}
      {kind === "flowerbox" && (
        <>
          <mesh castShadow receiveShadow position={[0, 0.3, 0]}>
            <boxGeometry args={[1.6, 0.6, 0.6]} />
            <meshStandardMaterial color="#b98a62" roughness={0.9} />
          </mesh>
          <mesh position={[0, 0.54, 0]}>
            <boxGeometry args={[1.42, 0.14, 0.46]} />
            <meshStandardMaterial color="#4a3524" roughness={1} />
          </mesh>
          {[
            [-0.52, -0.1, "#e7779b"],
            [-0.24, 0.12, "#f2c14e"],
            [0, -0.08, "#e7779b"],
            [0.26, 0.1, "#f08a5d"],
            [0.54, -0.06, "#f2c14e"],
          ].map(([x, z, color]) => (
            <mesh key={`flower-${x}`} position={[Number(x), 0.78, Number(z)]}>
              <sphereGeometry args={[0.15, 8, 6]} />
              <meshStandardMaterial color={String(color)} roughness={0.75} />
            </mesh>
          ))}
        </>
      )}
      {kind === "ammoCrate" && (
        <group>
          <mesh castShadow receiveShadow position={[0, 0.45, 0]}>
            <boxGeometry args={[0.8, 0.8, 0.8]} />
            <meshStandardMaterial color="#d4a744" roughness={0.75} emissive="#ffd95a" emissiveIntensity={0.15} />
          </mesh>
          <mesh position={[0, 0.86, 0]}>
            <sphereGeometry args={[0.08, 10, 8]} />
            <meshStandardMaterial color="#ffd95a" emissive="#ffd95a" emissiveIntensity={0.9} />
          </mesh>
        </group>
      )}
      {kind === "weaponRack" && (
        <group>
          <mesh castShadow receiveShadow position={[0, 0.7, 0]}>
            <boxGeometry args={[0.6, 1.4, 0.3]} />
            <meshStandardMaterial
              map={woodMap}
              color={woodMap ? "#d8c39c" : "#6e5c3a"}
              roughness={0.9}
            />
          </mesh>
          <mesh position={[0, 1.4, 0]}>
            <boxGeometry args={[0.7, 0.06, 0.36]} />
            <meshStandardMaterial color="#8e7545" roughness={0.85} />
          </mesh>
        </group>
      )}
      {kind === "planter" && (
        <>
          <mesh castShadow receiveShadow position={[0, 0.28, 0]}>
            <boxGeometry args={[1.3, 0.56, 1.3]} />
            <meshStandardMaterial color="#b9ae98" roughness={0.95} />
          </mesh>
          <mesh position={[0, 0.53, 0]}>
            <boxGeometry args={[1.12, 0.1, 1.12]} />
            <meshStandardMaterial color="#4a3928" roughness={1} />
          </mesh>
          {(
            [
              [-0.28, -0.26, 0.34],
              [0.3, -0.05, 0.42],
              [0.02, 0.3, 0.36],
            ] as const
          ).map(([x, z, r], index) => (
            <mesh key={`shrub-${index}`} castShadow position={[x, 0.66, z]}>
              <sphereGeometry args={[r, 10, 8]} />
              <meshStandardMaterial color={index % 2 === 0 ? "#6f9c5c" : "#84ae6a"} roughness={0.95} />
            </mesh>
          ))}
        </>
      )}

      {kind === "bike" && (
        <group>
          {[-0.62, 0.62].map((x) => (
            <mesh key={`wheel-${x}`} castShadow position={[x, 0.35, 0]} rotation={[Math.PI / 2, 0, 0]}>
              <torusGeometry args={[0.33, 0.045, 8, 20]} />
              <meshStandardMaterial color="#3a3f44" roughness={0.6} metalness={0.35} />
            </mesh>
          ))}
          <mesh castShadow position={[0, 0.62, 0]} rotation={[0, 0, Math.PI / 2.6]}>
            <cylinderGeometry args={[0.035, 0.035, 1.05, 8]} />
            <meshStandardMaterial color="#cc5b4a" roughness={0.5} metalness={0.35} />
          </mesh>
          <mesh castShadow position={[-0.2, 0.5, 0]}>
            <cylinderGeometry args={[0.03, 0.03, 0.62, 8]} />
            <meshStandardMaterial color="#cc5b4a" roughness={0.5} metalness={0.35} />
          </mesh>
          <mesh castShadow position={[0.5, 0.88, 0]} rotation={[0, 0, Math.PI / 2]}>
            <cylinderGeometry args={[0.025, 0.025, 0.5, 8]} />
            <meshStandardMaterial color="#3a3f44" roughness={0.5} metalness={0.4} />
          </mesh>
          <mesh castShadow position={[-0.42, 0.86, 0]}>
            <boxGeometry args={[0.26, 0.08, 0.14]} />
            <meshStandardMaterial color="#4a3a30" roughness={0.85} />
          </mesh>
          <mesh castShadow position={[0.02, 0.78, 0]}>
            <boxGeometry args={[0.42, 0.06, 0.16]} />
            <meshStandardMaterial color="#c9a06a" roughness={0.9} />
          </mesh>
        </group>
      )}

      {kind === "trashcan" && (
        <>
          <mesh castShadow receiveShadow position={[0, 0.5, 0]}>
            <cylinderGeometry args={[0.31, 0.27, 1.0, 14]} />
            <meshStandardMaterial color="#5f6b63" roughness={0.7} metalness={0.25} />
          </mesh>
          {[0.28, 0.72].map((y) => (
            <mesh key={`rib-${y}`} position={[0, y, 0]}>
              <torusGeometry args={[0.31, 0.02, 6, 16]} />
              <meshStandardMaterial color="#7b877f" roughness={0.6} metalness={0.4} />
            </mesh>
          ))}
          <mesh castShadow position={[0, 1.04, 0]}>
            <cylinderGeometry args={[0.34, 0.34, 0.09, 14]} />
            <meshStandardMaterial color="#48534c" roughness={0.65} metalness={0.3} />
          </mesh>
          <mesh position={[0, 1.1, 0]}>
            <cylinderGeometry args={[0.09, 0.09, 0.06, 8]} />
            <meshStandardMaterial color="#2f3833" roughness={0.7} />
          </mesh>
        </>
      )}

      {kind === "barrel" && (
        <>
          <mesh castShadow receiveShadow position={[0, 0.5, 0]}>
            <cylinderGeometry args={[0.34, 0.3, 1.0, 14]} />
            <meshStandardMaterial color="#8a6a44" roughness={0.85} />
          </mesh>
          {[0.18, 0.5, 0.82].map((y) => (
            <mesh key={`hoop-${y}`} position={[0, y, 0]} castShadow>
              <torusGeometry args={[0.34, 0.035, 6, 18]} />
              <meshStandardMaterial color="#59606a" roughness={0.55} metalness={0.5} />
            </mesh>
          ))}
          <mesh position={[0, 1.02, 0]}>
            <cylinderGeometry args={[0.31, 0.31, 0.05, 14]} />
            <meshStandardMaterial color="#6f5335" roughness={0.9} />
          </mesh>
        </>
      )}

      {kind === "cardboard" && (
        <>
          <mesh castShadow receiveShadow position={[0, 0.24, 0]}>
            <boxGeometry args={[0.82, 0.48, 0.62]} />
            <meshStandardMaterial color="#c9a978" roughness={1} />
          </mesh>
          <mesh castShadow position={[0.06, 0.62, 0.04]} rotation={[0, 0.22, 0]}>
            <boxGeometry args={[0.62, 0.28, 0.5]} />
            <meshStandardMaterial color="#d7b98a" roughness={1} />
          </mesh>
          <mesh position={[0, 0.48, 0]}>
            <boxGeometry args={[0.84, 0.03, 0.12]} />
            <meshStandardMaterial color="#dcd0b6" roughness={0.9} />
          </mesh>
        </>
      )}

      {kind === "mailbox" && (
        <>
          <mesh castShadow position={[0, 0.5, 0]}>
            <cylinderGeometry args={[0.07, 0.08, 1.0, 8]} />
            <meshStandardMaterial color="#6c5a48" roughness={0.9} />
          </mesh>
          <mesh castShadow position={[0, 1.2, 0]}>
            <boxGeometry args={[0.44, 0.4, 0.34]} />
            <meshStandardMaterial color="#c05a4c" roughness={0.6} metalness={0.2} />
          </mesh>
          <mesh castShadow position={[0, 1.42, 0]} rotation={[Math.PI / 2, 0, 0]}>
            <cylinderGeometry args={[0.17, 0.17, 0.44, 12, 1, false, 0, Math.PI]} />
            <meshStandardMaterial color="#c05a4c" roughness={0.6} metalness={0.2} />
          </mesh>
          <mesh position={[0, 1.24, 0.18]}>
            <boxGeometry args={[0.3, 0.05, 0.02]} />
            <meshStandardMaterial color="#f0e2c8" roughness={0.8} />
          </mesh>
          <mesh castShadow position={[0.2, 1.4, 0]}>
            <boxGeometry args={[0.04, 0.24, 0.04]} />
            <meshStandardMaterial color="#d9b25f" roughness={0.5} metalness={0.4} />
          </mesh>
        </>
      )}

      {(kind === "menuboard" || kind === "sandwichboard") && (
        <group>
          {[-1, 1].map((sign) => (
            <mesh
              key={`board-${sign}`}
              castShadow
              position={[0, 0.52, sign * 0.16]}
              rotation={[sign * 0.22, 0, 0]}
            >
              <boxGeometry args={[0.82, 1.02, 0.06]} />
              <meshStandardMaterial color="#3f5245" roughness={0.95} />
            </mesh>
          ))}
          <mesh position={[0, 0.58, 0.2]} rotation={[0.22, 0, 0]}>
            <boxGeometry args={[0.6, 0.62, 0.015]} />
            <meshStandardMaterial color="#f1e6cc" roughness={1} />
          </mesh>
          <mesh position={[0, 0.56, -0.2]} rotation={[-0.22, 0, 0]}>
            <boxGeometry args={[0.6, 0.62, 0.015]} />
            <meshStandardMaterial color="#e7dcc2" roughness={1} />
          </mesh>
        </group>
      )}

      {kind === "flowercart" && (
        <group>
          <mesh castShadow receiveShadow position={[0, 0.62, 0]}>
            <boxGeometry args={[1.7, 0.12, 0.9]} />
            <meshStandardMaterial color="#b98a62" roughness={0.9} />
          </mesh>
          {[-0.68, 0.68].map((x) => (
            <mesh key={`cart-wheel-${x}`} castShadow position={[x, 0.28, 0.48]} rotation={[Math.PI / 2, 0, 0]}>
              <torusGeometry args={[0.26, 0.04, 6, 14]} />
              <meshStandardMaterial color="#4a4038" roughness={0.7} />
            </mesh>
          ))}
          {[
            [-0.5, "#e7779b"],
            [-0.16, "#f2c14e"],
            [0.2, "#e7779b"],
            [0.52, "#f08a5d"],
          ].map(([x, color]) => (
            <group key={`cart-flower-${x}`} position={[Number(x), 0.78, 0]}>
              <mesh castShadow>
                <cylinderGeometry args={[0.16, 0.11, 0.22, 8]} />
                <meshStandardMaterial color="#a9744a" roughness={0.95} />
              </mesh>
              <mesh position={[0, 0.2, 0]}>
                <sphereGeometry args={[0.18, 8, 6]} />
                <meshStandardMaterial color={String(color)} roughness={0.8} />
              </mesh>
            </group>
          ))}
        </group>
      )}

      {kind === "icecreamcart" && (
        <group>
          <mesh castShadow receiveShadow position={[0, 0.7, 0]}>
            <boxGeometry args={[2.0, 0.9, 1.05]} />
            <meshStandardMaterial color="#f2e2c8" roughness={0.8} />
          </mesh>
          <mesh position={[0, 0.7, 0.53]}>
            <boxGeometry args={[1.5, 0.5, 0.04]} />
            <meshStandardMaterial color="#8fc6cf" roughness={0.3} metalness={0.15} />
          </mesh>
          {[-0.72, 0.72].map((x) => (
            <mesh key={`ic-wheel-${x}`} castShadow position={[x, 0.26, 0.5]} rotation={[Math.PI / 2, 0, 0]}>
              <torusGeometry args={[0.24, 0.05, 6, 14]} />
              <meshStandardMaterial color="#4a4038" roughness={0.7} />
            </mesh>
          ))}
          {[-0.85, 0.85].map((x) =>
            [-0.45, 0.45].map((z) => (
              <mesh key={`ic-post-${x}-${z}`} position={[x, 1.5, z]}>
                <cylinderGeometry args={[0.03, 0.03, 0.9, 6]} />
                <meshStandardMaterial color="#d9cbb2" roughness={0.8} />
              </mesh>
            )),
          )}
          <mesh castShadow position={[0, 1.98, 0]}>
            <boxGeometry args={[2.1, 0.09, 1.25]} />
            <meshStandardMaterial color="#e06a5a" roughness={0.85} />
          </mesh>
          {/* 冰淇淋招牌 */}
          <group position={[0.6, 2.24, 0]}>
            <mesh castShadow>
              <coneGeometry args={[0.16, 0.34, 10]} />
              <meshStandardMaterial color="#d8ab6a" roughness={0.9} />
            </mesh>
            <mesh position={[0, 0.26, 0]}>
              <sphereGeometry args={[0.17, 10, 8]} />
              <meshStandardMaterial color="#f7d2dc" roughness={0.7} />
            </mesh>
          </group>
        </group>
      )}

      {kind === "catbed" && (
        <>
          <mesh castShadow receiveShadow position={[0, 0.1, 0]} rotation={[Math.PI / 2, 0, 0]}>
            <torusGeometry args={[0.32, 0.1, 8, 18]} />
            <meshStandardMaterial color="#c98a7a" roughness={1} />
          </mesh>
          <mesh receiveShadow position={[0, 0.09, 0]}>
            <cylinderGeometry args={[0.3, 0.3, 0.1, 16]} />
            <meshStandardMaterial color="#f0dccb" roughness={1} />
          </mesh>
          <mesh castShadow position={[0, 0.26, 0]}>
            <sphereGeometry args={[0.2, 12, 10]} />
            <meshStandardMaterial color="#e8b56a" roughness={0.95} />
          </mesh>
          <mesh castShadow position={[0.04, 0.34, 0.14]}>
            <sphereGeometry args={[0.13, 10, 8]} />
            <meshStandardMaterial color="#f0c27d" roughness={0.95} />
          </mesh>
          {[-0.07, 0.07].map((x) => (
            <mesh key={`ear-${x}`} position={[x + 0.04, 0.45, 0.14]} rotation={[0, 0, 0.2]}>
              <coneGeometry args={[0.05, 0.1, 6]} />
              <meshStandardMaterial color="#e8b56a" roughness={0.95} />
            </mesh>
          ))}
        </>
      )}

      {kind === "flagpole" && (
        <group>
          <mesh castShadow position={[0, 2.3, 0]}>
            <cylinderGeometry args={[0.06, 0.08, 4.6, 8]} />
            <meshStandardMaterial color="#d9d2c2" roughness={0.6} metalness={0.2} />
          </mesh>
          <mesh castShadow position={[0.5, 3.9, 0]}>
            <boxGeometry args={[0.9, 0.5, 0.03]} />
            <meshStandardMaterial color="#e06a5a" roughness={0.85} />
          </mesh>
          {[0, 1, 2, 3, 4].map((index) => (
            <mesh
              key={`pennant-${index}`}
              position={[-0.9 + index * 0.45, 3.2 - Math.sin(index / 1.6) * 0.12, 0]}
              rotation={[0, 0, Math.PI]}
            >
              <coneGeometry args={[0.14, 0.3, 4]} />
              <meshStandardMaterial
                color={["#e7779b", "#f2c14e", "#7fc3a6", "#8fb6e0", "#f08a5d"][index]}
                roughness={0.85}
              />
            </mesh>
          ))}
        </group>
      )}

      {kind === "laundry" && (
        <group>
          {[-2.6, 2.6].map((x) => (
            <mesh key={`laundry-post-${x}`} castShadow position={[x, 1.15, 0]}>
              <cylinderGeometry args={[0.05, 0.06, 2.3, 8]} />
              <meshStandardMaterial color="#8a7a63" roughness={0.9} />
            </mesh>
          ))}
          <mesh position={[0, 2.24, 0]} rotation={[0, 0, Math.PI / 2]}>
            <cylinderGeometry args={[0.012, 0.012, 5.2, 6]} />
            <meshStandardMaterial color="#e8e2d2" roughness={0.9} />
          </mesh>
          {[
            [-1.5, "#e8f0f4"],
            [-0.6, "#f2c14e"],
            [0.4, "#8fc6cf"],
            [1.3, "#e7779b"],
          ].map(([x, color]) => (
            <mesh key={`cloth-${x}`} castShadow position={[Number(x), 1.86, 0]}>
              <boxGeometry args={[0.52, 0.72, 0.02]} />
              <meshStandardMaterial color={String(color)} roughness={1} />
            </mesh>
          ))}
        </group>
      )}

      {kind === "bush" && (
        <group>
          {(
            [
              [0, 0.34, 0, 0.44],
              [-0.3, 0.28, 0.16, 0.3],
              [0.28, 0.3, -0.14, 0.32],
            ] as const
          ).map(([x, y, z, r], index) => (
            <mesh key={`bush-${index}`} castShadow receiveShadow position={[x, y, z]}>
              <sphereGeometry args={[r, 10, 8]} />
              <meshStandardMaterial color={index === 0 ? "#5f8a4e" : "#729c5c"} roughness={0.95} />
            </mesh>
          ))}
        </group>
      )}

      {kind === "flowers" && (
        <group>
          {(
            [
              [-0.16, 0.1, "#e7779b"],
              [0.05, -0.12, "#f2c14e"],
              [0.18, 0.12, "#f08a5d"],
              [-0.04, 0.16, "#a98bd6"],
            ] as const
          ).map(([x, z, color], index) => (
            <group key={`flower-${index}`} position={[x, 0, z]}>
              <mesh castShadow position={[0, 0.16, 0]}>
                <cylinderGeometry args={[0.015, 0.02, 0.32, 5]} />
                <meshStandardMaterial color="#5f7f4a" roughness={0.95} />
              </mesh>
              <mesh position={[0, 0.34, 0]}>
                <sphereGeometry args={[0.07, 8, 6]} />
                <meshStandardMaterial color={color} roughness={0.85} />
              </mesh>
            </group>
          ))}
        </group>
      )}

      {kind === "rock" && (
        <mesh castShadow receiveShadow position={[0, 0.24, 0]} scale={[1.25, 0.62, 0.95]}>
          <dodecahedronGeometry args={[0.62, 0]} />
          <meshStandardMaterial color="#9b9a92" roughness={0.98} />
        </mesh>
      )}

      {kind === "log" && (
        <group>
          {[0.16, 0.42].map((y, index) => (
            <mesh
              key={`log-${y}`}
              castShadow
              receiveShadow
              position={[index === 0 ? -0.1 : 0.1, y, 0]}
              rotation={[0, index === 0 ? 0.1 : -0.12, Math.PI / 2]}
            >
              <cylinderGeometry args={[0.16, 0.16, 1.15, 10]} />
              <meshStandardMaterial color="#8a6a48" roughness={0.95} />
            </mesh>
          ))}
        </group>
      )}

      {kind === "pottedplant" && (
        <group>
          <mesh castShadow receiveShadow position={[0, 0.2, 0]}>
            <cylinderGeometry args={[0.22, 0.16, 0.4, 10]} />
            <meshStandardMaterial color="#b5714f" roughness={0.95} />
          </mesh>
          <mesh position={[0, 0.4, 0]}>
            <cylinderGeometry args={[0.2, 0.2, 0.04, 10]} />
            <meshStandardMaterial color="#4a3928" roughness={1} />
          </mesh>
          {(
            [
              [0, 0.62, 0, 0.2],
              [-0.12, 0.54, 0.06, 0.14],
              [0.1, 0.56, -0.08, 0.15],
            ] as const
          ).map(([x, y, z, r], index) => (
            <mesh key={`leaf-${index}`} castShadow position={[x, y, z]}>
              <sphereGeometry args={[r, 8, 6]} />
              <meshStandardMaterial color={index === 0 ? "#5f8a4e" : "#749c5c"} roughness={0.95} />
            </mesh>
          ))}
        </group>
      )}

      {kind === "woodsign" && (
        <group>
          <mesh castShadow position={[0, 0.5, 0]}>
            <boxGeometry args={[0.1, 1.0, 0.1]} />
            <meshStandardMaterial color="#8a6a48" roughness={0.95} />
          </mesh>
          <mesh castShadow position={[0, 0.86, 0.04]}>
            <boxGeometry args={[0.8, 0.34, 0.06]} />
            <meshStandardMaterial color="#c9a978" roughness={0.95} />
          </mesh>
        </group>
      )}

      {kind === "walllamp" && (
        <group>
          <mesh castShadow position={[0, 0.06, 0.1]}>
            <boxGeometry args={[0.08, 0.08, 0.24]} />
            <meshStandardMaterial color="#3f3a34" roughness={0.6} metalness={0.4} />
          </mesh>
          <mesh castShadow position={[0, 0.02, 0.28]}>
            <boxGeometry args={[0.2, 0.22, 0.2]} />
            <meshStandardMaterial color="#3f3a34" roughness={0.6} metalness={0.4} />
          </mesh>
          <mesh position={[0, -0.06, 0.28]}>
            <boxGeometry args={[0.12, 0.1, 0.12]} />
            <meshStandardMaterial color="#ffe0a3" emissive="#ffcf7a" emissiveIntensity={1.1} />
          </mesh>
        </group>
      )}

      {!KNOWN_PROP_KINDS.has(kind) && (
        <mesh castShadow receiveShadow position={[0, 0.4, 0]}>
          <boxGeometry args={[1, 0.8, 1]} />
          <meshStandardMaterial color="#c2b79b" roughness={0.9} />
        </mesh>
      )}
    </>
  );
}

/* ========================================================================= */
/* BreathEffect — Boss 喷射（保留）                                             */
/* ========================================================================= */

function BreathEffect({
  state,
  hitstopRef,
}: {
  state: BreathWarningState;
  hitstopRef: HitstopRef;
}) {
  const ground = useRef<THREE.Mesh>(null);
  const beam = useRef<THREE.Mesh>(null);
  const yaw = Math.atan2(state.direction.x, state.direction.z);
  const width = 3.2;

  useFrame(() => {
    const elapsed = performance.now() - state.startedAt;
    const windup = Math.max(1, state.windupMs);
    const progress = Math.min(1, Math.max(0, elapsed / windup));
    if (ground.current) {
      const material = ground.current.material as THREE.MeshBasicMaterial;
      material.opacity = 0.16 + progress * 0.42 + Math.sin(elapsed / 70) * 0.04;
    }
    if (beam.current) {
      const firing = elapsed >= state.windupMs && elapsed <= state.windupMs + state.effectMs;
      beam.current.visible = firing;
      if (firing) {
        const t = (elapsed - state.windupMs) / Math.max(1, state.effectMs);
        const material = beam.current.material as THREE.MeshBasicMaterial;
        material.opacity = 0.85 * (1 - t * 0.6);
        beam.current.scale.set(1 + t * 0.4, 1 + t * 0.4, 1);
      }
    }
  });

  return (
    <group position={[state.origin.x, 0, state.origin.z]} rotation={[0, yaw, 0]}>
      <mesh
        ref={ground}
        position={[0, 0.07, state.range / 2]}
        rotation={[-Math.PI / 2, 0, 0]}
      >
        <planeGeometry args={[width, state.range]} />
        <meshBasicMaterial
          color="#ff5a3c"
          transparent
          opacity={0.28}
          depthWrite={false}
          side={THREE.DoubleSide}
        />
      </mesh>
      <mesh ref={beam} position={[0, 2.4, state.range / 2]} visible={false}>
        <boxGeometry args={[1.4, 1.4, state.range]} />
        <meshBasicMaterial color="#ffd36b" transparent opacity={0.85} depthWrite={false} />
      </mesh>
    </group>
  );
}

/* ========================================================================= */
/* ActorSlot — 固定 10 个 slot，永不 unmount/mount                          */
/* useFrame 读 sceneStateRef.current，本地走 localStateRef，远端走插值     */
/* ========================================================================= */

function ActorSlot(props: {
  slotIndex: number;
  sceneStateRef: React.MutableRefObject<GameSceneProps["sceneStateRef"]["current"]>;
  look: LookRef;
  keys: Set<string>;
  snapHistory: React.MutableRefObject<SnapshotFrame[]>;
  shakeRef: React.MutableRefObject<HitstopRef["current"]>;
  localStateRef: React.MutableRefObject<LocalMotionState>;
  localPlayerId: string;
}) {
  const { slotIndex, sceneStateRef, look, snapHistory, localStateRef } = props;
  const group = useRef<THREE.Group>(null);
  const burnRingRef = useRef<THREE.Mesh>(null);
  const localRingRef = useRef<THREE.Mesh>(null);
  const weaponRef = useRef<THREE.Group>(null);
  const muzzleRef = useRef<THREE.Mesh>(null);
  const muzzleLightRef = useRef<THREE.PointLight>(null);
  /** 武器动画状态：后坐偏移、开火闪光剩余时间、换弹进度 */
  const weaponKickRef = useRef(0);
  const muzzleUntilRef = useRef(0);
  const reloadStartRef = useRef(0);
  const lastShotSeenRef = useRef(0);
  const lastReloadSeenRef = useRef(0);
  const lastWeaponRef = useRef("");
  const switchStartRef = useRef(0);

  useFrame((_, deltaRaw) => {
    if (!group.current) return;
    const dt = Math.min(deltaRaw, 0.05);
    const sid = sceneStateRef.current;
    const actor = pickActor(sid.actors, "player", slotIndex);

    if (!actor) {
      group.current.visible = false;
      return;
    }

    const isLocal = actor.playerId === sid.localPlayerId;
    group.current.visible = true;

    if (isLocal) {
      // 第一人称：本地身体交给相机（见 FirstPersonWeapon），世界里的模型隐藏，
      // 否则头盔/躯干会挡住视线。远端玩家仍渲染完整身体。
      group.current.visible = false;
      return;
    } else {
      // 远端角色：快照插值
      const snap = snapHistory.current;
      if (snap.length >= 2) {
        const a = snap[snap.length - 2]!;
        const b = snap[snap.length - 1]!;
        const actorA = a.actors.get(actor.playerId);
        const actorB = b.actors.get(actor.playerId);
        if (actorA && actorB) {
          const now = performance.now();
          const elapsed = now - a.receivedAt;
          const interval = Math.max(1, b.receivedAt - a.receivedAt);
          let t = (elapsed - PROTOCOL.INTERP_DELAY_MS) / interval;
          t = Math.max(0, Math.min(1, t));
          group.current.position.set(
            actorA.position.x + (actorB.position.x - actorA.position.x) * t,
            actorA.position.y + (actorB.position.y - actorA.position.y) * t,
            actorA.position.z + (actorB.position.z - actorA.position.z) * t,
          );
          let yawDiff = actorB.yaw - actorA.yaw;
          while (yawDiff > Math.PI) yawDiff -= Math.PI * 2;
          while (yawDiff < -Math.PI) yawDiff += Math.PI * 2;
          group.current.rotation.y = actorA.yaw + yawDiff * t + MODEL_YAW_OFFSET;
        } else {
          group.current.position.set(actor.position.x, actor.position.y, actor.position.z);
          group.current.rotation.y = actor.yaw + MODEL_YAW_OFFSET;
        }
      } else {
        group.current.position.set(actor.position.x, actor.position.y, actor.position.z);
        group.current.rotation.y = actor.yaw + MODEL_YAW_OFFSET;
      }
    }

    // 动态更新灼烧光环 / 本地标识环
    if (burnRingRef.current) burnRingRef.current.visible = actor.burnUntilMs > 0;
    if (localRingRef.current) localRingRef.current.visible = isLocal;

    // ---------- 武器动画（只有本地角色走这套即时反馈）----------
    if (weaponRef.current) {
      const sid2 = sceneStateRef.current;

      if (isLocal) {
        // 开火边沿：后坐 + 枪口闪光 + 点光源
        if (sid2.localShotAt !== lastShotSeenRef.current) {
          lastShotSeenRef.current = sid2.localShotAt;
          weaponKickRef.current = 1;
          muzzleUntilRef.current = performance.now() + 55;
          if (muzzleLightRef.current) muzzleLightRef.current.intensity = 3.2;
        }
        // 换弹边沿：按武器换弹时长驱动下沉旋转
        if (sid2.reloadAt !== lastReloadSeenRef.current) {
          lastReloadSeenRef.current = sid2.reloadAt;
          reloadStartRef.current = performance.now();
        }
        // 切枪边沿：短促收枪动作
        if (actor.weapon !== lastWeaponRef.current) {
          if (lastWeaponRef.current) switchStartRef.current = performance.now();
          lastWeaponRef.current = actor.weapon;
        }
      }

      const reloadDuration = Math.max(200, sid2.localReloadDurationMs || 650);
      const reloadElapsed = performance.now() - reloadStartRef.current;
      const reloadActive = reloadStartRef.current > 0 && reloadElapsed < reloadDuration;
      let reloadSink = 0;
      let reloadRoll = 0;
      if (reloadActive) {
        const t = reloadElapsed / reloadDuration;
        // 先下后上，用正弦包络
        const envelope = Math.sin(Math.min(1, t) * Math.PI);
        reloadSink = envelope * 0.28;
        reloadRoll = envelope * 0.7;
      }
      // 切枪：260ms 的收枪/出枪包络
      const switchElapsed = performance.now() - switchStartRef.current;
      const switchSink =
        switchStartRef.current > 0 && switchElapsed < 260
          ? Math.sin((switchElapsed / 260) * Math.PI) * 0.22
          : 0;

      // 后坐衰减（dt-aware，避免帧率影响手感）
      weaponKickRef.current *= Math.exp(-18 * dt);
      const kick = weaponKickRef.current;

      // ADS 时抬枪，让第三人称模型也更像在瞄准
      const adsRaise = look.current.ads ? 0.06 : 0;
      weaponRef.current.position.set(
        -0.38,                              // 挂在角色右手侧
        1.02 - reloadSink - switchSink + adsRaise, // 胸口高度，换弹/切枪时下沉
        0.42 - kick * 0.12,                 // 略微前伸，后坐时后移
      );
      weaponRef.current.rotation.set(
        -kick * 0.3,                        // 后坐时枪口上扬
        -reloadRoll,                        // 换弹时枪身侧翻
        0,
      );

      // 枪口闪光 + 枪口点光源衰减
      if (muzzleRef.current) {
        const firing = performance.now() < muzzleUntilRef.current;
        muzzleRef.current.visible = firing;
        if (firing) {
          const mat = muzzleRef.current.material as THREE.MeshBasicMaterial;
          mat.opacity = 0.55 + Math.random() * 0.45;
        }
      }
      if (muzzleLightRef.current && muzzleLightRef.current.intensity > 0.01) {
        muzzleLightRef.current.intensity *= Math.exp(-22 * dt);
      }
    }
  });

  return (
    <group ref={group} visible={false}>
      {/* 灼烧光环 — 运行时根据 actor.burnUntilMs 切换 visible */}
      <mesh ref={burnRingRef} rotation={[-Math.PI / 2, 0, 0]} position={[0, 0.045, 0]} visible={false}>
        <ringGeometry args={[0.8, 1.05, 32]} />
        <meshBasicMaterial color="#ff8a3d" transparent opacity={0.85} />
      </mesh>
      {/* 本地标识环 — 运行时根据 isLocal 切换 */}
      <mesh ref={localRingRef} rotation={[-Math.PI / 2, 0, 0]} position={[0, 0.04, 0]} visible={false}>
        <ringGeometry args={[0.75, 0.95, 32]} />
        <meshBasicMaterial color="#fff4a8" transparent opacity={0.9} />
      </mesh>
      {/* ══ 角色：低多边形战术士兵 ══
          躯干用 capsule 打底，外挂胸甲/肩垫/腰带/护目镜/腿靴，
          在不增加贴图与骨骼成本的前提下，把「胶囊 + 球」升级成有装备轮廓的兵。 */}
      {/* 双腿 */}
      <mesh castShadow position={[-0.19, 0.42, 0]}>
        <capsuleGeometry args={[0.16, 0.5, 3, 8]} />
        <meshStandardMaterial color="#2c3a35" roughness={0.85} />
      </mesh>
      <mesh castShadow position={[0.19, 0.42, 0]}>
        <capsuleGeometry args={[0.16, 0.5, 3, 8]} />
        <meshStandardMaterial color="#2c3a35" roughness={0.85} />
      </mesh>
      {/* 靴子 */}
      <mesh castShadow position={[-0.19, 0.1, 0.06]}>
        <boxGeometry args={[0.24, 0.16, 0.36]} />
        <meshStandardMaterial color="#1d2622" roughness={0.9} />
      </mesh>
      <mesh castShadow position={[0.19, 0.1, 0.06]}>
        <boxGeometry args={[0.24, 0.16, 0.36]} />
        <meshStandardMaterial color="#1d2622" roughness={0.9} />
      </mesh>
      {/* 躯干（颜色由 useFrame 按 isBoss/isLocal 覆写） */}
      <mesh castShadow position={[0, 1.05, 0]}>
        <capsuleGeometry args={[0.46, 1.05, 4, 10]} />
        <meshStandardMaterial color="#4f82c3" roughness={0.65} />
      </mesh>
      {/* 胸甲 */}
      <mesh castShadow position={[0, 1.3, 0.1]}>
        <boxGeometry args={[0.66, 0.62, 0.44]} />
        <meshStandardMaterial color="#37474a" roughness={0.55} metalness={0.25} />
      </mesh>
      {/* 腰带 + 弹药包 */}
      <mesh castShadow position={[0, 0.86, 0]}>
        <cylinderGeometry args={[0.47, 0.47, 0.13, 10]} />
        <meshStandardMaterial color="#22292b" roughness={0.9} />
      </mesh>
      <mesh castShadow position={[-0.3, 0.84, 0.36]}>
        <boxGeometry args={[0.16, 0.18, 0.12]} />
        <meshStandardMaterial color="#4a3a28" roughness={0.85} />
      </mesh>
      {/* 肩垫 */}
      <mesh castShadow position={[-0.52, 1.55, 0]}>
        <sphereGeometry args={[0.2, 8, 6]} />
        <meshStandardMaterial color="#37474a" roughness={0.6} metalness={0.2} />
      </mesh>
      <mesh castShadow position={[0.52, 1.55, 0]}>
        <sphereGeometry args={[0.2, 8, 6]} />
        <meshStandardMaterial color="#37474a" roughness={0.6} metalness={0.2} />
      </mesh>
      {/* 头 */}
      <mesh castShadow position={[0, 2.02, 0]}>
        <sphereGeometry args={[0.4, 12, 10]} />
        <meshStandardMaterial color="#f4d2ae" roughness={0.7} />
      </mesh>
      {/* 头盔（略大的上半球，留出脸部） */}
      <mesh castShadow position={[0, 2.12, -0.02]}>
        <sphereGeometry args={[0.43, 12, 8, 0, Math.PI * 2, 0, Math.PI * 0.62]} />
        <meshStandardMaterial color="#2f3d34" roughness={0.75} />
      </mesh>
      {/* 护目镜（自发光，远处也能读出朝向） */}
      <mesh position={[0, 2.04, 0.33]}>
        <boxGeometry args={[0.5, 0.12, 0.1]} />
        <meshStandardMaterial
          color="#7fe0c0"
          emissive="#7fe0c0"
          emissiveIntensity={1.4}
          roughness={0.25}
          metalness={0.4}
        />
      </mesh>

      {/* 武器 + 手臂：挂在角色右手侧，由 useFrame 驱动后坐/换弹动画 */}
      <group ref={weaponRef} position={[-0.38, 1.02, 0.42]}>
        <WeaponModel muzzleRef={muzzleRef} muzzleLightRef={muzzleLightRef} />
      </group>
    </group>
  );
}

/* ========================================================================= */
/* WeaponModel — 步枪 + 双手 + 枪口闪光，第三人称与第一人称共用同一套几何       */
/* ========================================================================= */

function WeaponModel({
  muzzleRef,
  muzzleLightRef,
}: {
  muzzleRef: React.RefObject<THREE.Mesh | null>;
  muzzleLightRef: React.RefObject<THREE.PointLight | null>;
}) {
  return (
    <group>
      {/* 枪身 */}
      <mesh castShadow position={[0, 0, 0]}>
        <boxGeometry args={[0.1, 0.13, 0.52]} />
        <meshStandardMaterial color="#3a3f47" roughness={0.55} metalness={0.35} />
      </mesh>
      {/* 枪管 */}
      <mesh castShadow position={[0, 0.015, 0.42]}>
        <boxGeometry args={[0.055, 0.055, 0.34]} />
        <meshStandardMaterial color="#22262b" roughness={0.4} metalness={0.6} />
      </mesh>
      {/* 弹匣 */}
      <mesh castShadow position={[0, -0.14, 0.02]}>
        <boxGeometry args={[0.075, 0.2, 0.13]} />
        <meshStandardMaterial color="#4a3a28" roughness={0.8} />
      </mesh>
      {/* 握把 */}
      <mesh castShadow position={[0, -0.13, -0.14]} rotation={[0.28, 0, 0]}>
        <boxGeometry args={[0.07, 0.18, 0.1]} />
        <meshStandardMaterial color="#2e3238" roughness={0.85} />
      </mesh>
      {/* 右手 */}
      <mesh castShadow position={[0.045, -0.1, -0.12]}>
        <sphereGeometry args={[0.085, 8, 6]} />
        <meshStandardMaterial color="#f4d2ae" roughness={0.75} />
      </mesh>
      {/* 左手（护木） */}
      <mesh castShadow position={[-0.02, -0.02, 0.3]}>
        <sphereGeometry args={[0.08, 8, 6]} />
        <meshStandardMaterial color="#f4d2ae" roughness={0.75} />
      </mesh>
      {/* 上机匣导轨 */}
      <mesh castShadow position={[0, 0.088, 0.02]}>
        <boxGeometry args={[0.062, 0.04, 0.42]} />
        <meshStandardMaterial color="#1a1d21" roughness={0.5} metalness={0.7} />
      </mesh>
      {/* 红点瞄具：底座 + 镜筒 + 镜片 + 红点 + 护翼 */}
      <mesh castShadow position={[0, 0.15, 0.02]}>
        <boxGeometry args={[0.07, 0.1, 0.11]} />
        <meshStandardMaterial color="#24282d" roughness={0.45} metalness={0.6} />
      </mesh>
      <mesh castShadow position={[0, 0.17, 0.055]} rotation={[Math.PI / 2, 0, 0]}>
        <cylinderGeometry args={[0.042, 0.046, 0.09, 16]} />
        <meshStandardMaterial color="#1b1f24" roughness={0.35} metalness={0.75} />
      </mesh>
      <mesh position={[0, 0.17, 0.102]}>
        <circleGeometry args={[0.036, 18]} />
        <meshBasicMaterial color="#9fe6ff" transparent opacity={0.18} depthWrite={false} />
      </mesh>
      <mesh position={[0, 0.17, 0.108]}>
        <circleGeometry args={[0.0065, 8]} />
        <meshBasicMaterial color="#ff4a3d" transparent opacity={0.95} depthWrite={false} />
      </mesh>
      <mesh castShadow position={[-0.053, 0.17, 0.06]}>
        <boxGeometry args={[0.014, 0.085, 0.075]} />
        <meshStandardMaterial color="#24282d" roughness={0.5} metalness={0.55} />
      </mesh>
      <mesh castShadow position={[0.053, 0.17, 0.06]}>
        <boxGeometry args={[0.014, 0.085, 0.075]} />
        <meshStandardMaterial color="#24282d" roughness={0.5} metalness={0.55} />
      </mesh>
      {/* 护木 */}
      <mesh castShadow position={[0, 0.0, 0.28]}>
        <boxGeometry args={[0.085, 0.08, 0.3]} />
        <meshStandardMaterial color="#2b3036" roughness={0.7} />
      </mesh>
      {/* 枪托 */}
      <mesh castShadow position={[0, -0.01, -0.36]}>
        <boxGeometry args={[0.08, 0.13, 0.26]} />
        <meshStandardMaterial color="#2b3036" roughness={0.75} />
      </mesh>
      {/* 枪口闪光 */}
      <mesh ref={muzzleRef} position={[0, 0.015, 0.62]} visible={false}>
        <sphereGeometry args={[0.16, 8, 6]} />
        <meshBasicMaterial color="#ffe9a8" transparent opacity={0.9} depthWrite={false} />
      </mesh>
      {/* 枪口点光源：开火瞬间照亮周围墙面，落地后指数衰减 */}
      <pointLight
        ref={muzzleLightRef}
        position={[0, 0.015, 0.66]}
        color="#ffd9a0"
        intensity={0}
        distance={7}
        decay={2}
      />
    </group>
  );
}

/* ========================================================================= */
/* MonsterSlot — AI 小怪固定槽位                                              */
/* 模型正面同样按 +Z 建模，渲染时补半圈；只消费快照，不参与任何决策            */
/* ========================================================================= */

function MonsterSlot(props: {
  slotIndex: number;
  sceneStateRef: React.MutableRefObject<GameSceneProps["sceneStateRef"]["current"]>;
  snapHistory: React.MutableRefObject<SnapshotFrame[]>;
}) {
  const { slotIndex, sceneStateRef, snapHistory } = props;
  const group = useRef<THREE.Group>(null);
  const bodyRef = useRef<THREE.Group>(null);
  const eyesRef = useRef<THREE.Group>(null);
  /** 上一帧血量，用于识别「刚被打中」 */
  const lastHpRef = useRef(-1);
  const flashUntilRef = useRef(0);

  useFrame(() => {
    if (!group.current) return;
    const sid = sceneStateRef.current;
    const monster = pickActor(sid.actors, "monster", slotIndex);
    if (!monster || monster.hp <= 0) {
      group.current.visible = false;
      return;
    }
    group.current.visible = true;

    let speed = Math.hypot(monster.velocity.x, monster.velocity.z);
    const snap = snapHistory.current;
    if (snap.length >= 2) {
      const a = snap[snap.length - 2]!;
      const b = snap[snap.length - 1]!;
      const actorA = a.actors.get(monster.playerId);
      const actorB = b.actors.get(monster.playerId);
      if (actorA && actorB) {
        const now = performance.now();
        const elapsed = now - a.receivedAt;
        const interval = Math.max(1, b.receivedAt - a.receivedAt);
        let t = (elapsed - PROTOCOL.INTERP_DELAY_MS) / interval;
        t = Math.max(0, Math.min(1, t));
        group.current.position.set(
          actorA.position.x + (actorB.position.x - actorA.position.x) * t,
          actorA.position.y + (actorB.position.y - actorA.position.y) * t,
          actorA.position.z + (actorB.position.z - actorA.position.z) * t,
        );
        let yawDiff = actorB.yaw - actorA.yaw;
        while (yawDiff > Math.PI) yawDiff -= Math.PI * 2;
        while (yawDiff < -Math.PI) yawDiff += Math.PI * 2;
        group.current.rotation.y = actorA.yaw + yawDiff * t + MODEL_YAW_OFFSET;
        speed = Math.hypot(actorB.velocity.x, actorB.velocity.z);
      } else {
        group.current.position.set(monster.position.x, monster.position.y, monster.position.z);
        group.current.rotation.y = monster.yaw + MODEL_YAW_OFFSET;
      }
    } else {
      group.current.position.set(monster.position.x, monster.position.y, monster.position.z);
      group.current.rotation.y = monster.yaw + MODEL_YAW_OFFSET;
    }

    // 受击瞬间让红眼熄灭一下，配合命中火星形成「打中了」的读数
    if (lastHpRef.current >= 0 && monster.hp < lastHpRef.current) {
      flashUntilRef.current = performance.now() + 90;
    }
    lastHpRef.current = monster.hp;
    if (eyesRef.current) {
      eyesRef.current.visible = performance.now() >= flashUntilRef.current;
    }

    // 移动时躯体起伏 + 前倾；静止时缓慢呼吸，避免像被钉住的模型
    const time = performance.now() / 1000;
    if (bodyRef.current) {
      const moving = speed > 0.4;
      bodyRef.current.position.y = moving
        ? Math.abs(Math.sin(time * 9)) * Math.min(0.09, speed * 0.028)
        : Math.sin(time * 2.2) * 0.02;
      bodyRef.current.rotation.x = -Math.min(0.22, speed * 0.05);
    }
  });

  return (
    <group ref={group} visible={false}>
      {/* 地面红环：远处一眼区分敌我 */}
      <mesh rotation={[-Math.PI / 2, 0, 0]} position={[0, 0.03, 0]}>
        <ringGeometry args={[0.5, 0.72, 20]} />
        <meshBasicMaterial color="#ff3b30" transparent opacity={0.22} depthWrite={false} />
      </mesh>
      <group ref={bodyRef}>
        {/* 双腿：短粗，压低重心 */}
        <mesh castShadow position={[-0.18, 0.26, 0]}>
          <capsuleGeometry args={[0.12, 0.3, 2, 6]} />
          <meshStandardMaterial color="#1b2023" roughness={0.95} />
        </mesh>
        <mesh castShadow position={[0.18, 0.26, 0]}>
          <capsuleGeometry args={[0.12, 0.3, 2, 6]} />
          <meshStandardMaterial color="#1b2023" roughness={0.95} />
        </mesh>
        {/* 躯干：前倾的深色躯体 */}
        <mesh castShadow position={[0, 0.82, 0]}>
          <capsuleGeometry args={[0.33, 0.62, 3, 8]} />
          <meshStandardMaterial color="#2c3236" roughness={0.92} />
        </mesh>
        {/* 背甲 */}
        <mesh castShadow position={[0, 1.02, -0.14]} rotation={[0.25, 0, 0]}>
          <boxGeometry args={[0.56, 0.34, 0.3]} />
          <meshStandardMaterial color="#1d2225" roughness={0.85} metalness={0.15} />
        </mesh>
        {/* 头 */}
        <mesh castShadow position={[0, 1.32, 0.1]}>
          <sphereGeometry args={[0.26, 10, 8]} />
          <meshStandardMaterial color="#363d42" roughness={0.88} />
        </mesh>
        {/* 下颚 */}
        <mesh castShadow position={[0, 1.2, 0.26]}>
          <boxGeometry args={[0.24, 0.12, 0.16]} />
          <meshStandardMaterial color="#d8cfbd" roughness={0.6} />
        </mesh>
        {/* 红眼（受击时短暂熄灭） */}
        <group ref={eyesRef} position={[0, 1.36, 0.28]}>
          <mesh position={[-0.1, 0, 0]}>
            <sphereGeometry args={[0.055, 8, 6]} />
            <meshStandardMaterial
              color="#ff3b30"
              emissive="#ff3b30"
              emissiveIntensity={2.6}
              roughness={0.2}
            />
          </mesh>
          <mesh position={[0.1, 0, 0]}>
            <sphereGeometry args={[0.055, 8, 6]} />
            <meshStandardMaterial
              color="#ff3b30"
              emissive="#ff3b30"
              emissiveIntensity={2.6}
              roughness={0.2}
            />
          </mesh>
        </group>
        {/* 双臂前伸，形成扑抓姿态 */}
        <mesh castShadow position={[-0.38, 0.92, 0.22]} rotation={[1.05, 0, 0.2]}>
          <boxGeometry args={[0.12, 0.5, 0.12]} />
          <meshStandardMaterial color="#262c30" roughness={0.9} />
        </mesh>
        <mesh castShadow position={[0.38, 0.92, 0.22]} rotation={[1.05, 0, -0.2]}>
          <boxGeometry args={[0.12, 0.5, 0.12]} />
          <meshStandardMaterial color="#262c30" roughness={0.9} />
        </mesh>
        {/* 爪尖 */}
        <mesh castShadow position={[-0.4, 0.78, 0.5]}>
          <coneGeometry args={[0.07, 0.18, 6]} />
          <meshStandardMaterial color="#c9c2b2" roughness={0.45} metalness={0.3} />
        </mesh>
        <mesh castShadow position={[0.4, 0.78, 0.5]}>
          <coneGeometry args={[0.07, 0.18, 6]} />
          <meshStandardMaterial color="#c9c2b2" roughness={0.45} metalness={0.3} />
        </mesh>
      </group>
    </group>
  );
}

/* ========================================================================= */
/* Effect — 快照历史管理 + hitstop 触发 + 动态效果对象                        */
/* 一个空 JSX 的 R3F 组件，useFrame 里做所有逻辑                              */
/* ========================================================================= */

/* ========================================================================= */
/* Effect — 快照历史 + 震屏 + 对象池化的弹道/火花/弹孔/弹壳                     */
/* 参考单文件实现的 SoA 粒子池：所有效果对象预先创建，运行时只改属性，          */
/* 不再每次开火 new/dispose，避免高频射击时 GC 抖动。                          */
/* ========================================================================= */

const TRACER_POOL_SIZE = 28;
const SPARK_POOL_SIZE = 16;
const DECAL_POOL_SIZE = 64;
const SHELL_POOL_SIZE = 20;
const SPARK_PARTICLES = 14;
const TRACER_LIFE_MS = 200;
const SPARK_LIFE_MS = 420;
const DECAL_LIFE_MS = 7000;
const SHELL_LIFE_MS = 1400;

interface TracerItem {
  group: THREE.Group;
  main: THREE.Line;
  mainMat: THREE.LineBasicMaterial;
  glow: THREE.Line;
  glowMat: THREE.LineBasicMaterial;
  head: THREE.Mesh;
  headMat: THREE.MeshBasicMaterial;
  tail: THREE.Mesh;
  tailMat: THREE.MeshBasicMaterial;
  startAt: number;
  active: boolean;
}

interface SparkItem {
  points: THREE.Points;
  positions: Float32Array;
  velocities: Float32Array;
  material: THREE.PointsMaterial;
  startAt: number;
  active: boolean;
}

interface DecalItem {
  mesh: THREE.Mesh;
  /** 每种材质一份纹理，运行时根据 surfaceKind 切换 */
  materials: Record<string, THREE.MeshBasicMaterial>;
  startAt: number;
  active: boolean;
  /** 当前贴花的旋转角（绕法线），用于随机化 */
  rotationAngle: number;
}

interface ShellItem {
  mesh: THREE.Mesh;
  velocity: THREE.Vector3;
  spin: THREE.Vector3;
  startAt: number;
  active: boolean;
}

function Effect(props: {
  sceneStateRef: React.MutableRefObject<GameSceneProps["sceneStateRef"]["current"]>;
  snapHistory: React.MutableRefObject<SnapshotFrame[]>;
  lastPushedServerTime: React.MutableRefObject<number>;
  shakeRef: React.MutableRefObject<HitstopRef["current"]>;
  look: LookRef;
}) {
  const { sceneStateRef, snapHistory, lastPushedServerTime, shakeRef, look } = props;
  const effectsGroup = useRef<THREE.Group>(null);
  const camera = useThree((state) => state.camera);
  const muzzleWorld = useRef(new THREE.Vector3());
  /** 弹孔默认朝向 +Z（CircleGeometry 默认面朝 +Z） */
  const DEFAULT_DECAL_FORWARD = useRef(new THREE.Vector3(0, 0, 1));
  /** 帧内复用的临时向量，避免每帧 new */
  const tempVec3 = useRef(new THREE.Vector3());
  const pools = useRef<{
    tracers: TracerItem[];
    sparks: SparkItem[];
    decals: DecalItem[];
    shells: ShellItem[];
  }>({ tracers: [], sparks: [], decals: [], shells: [] });
  const cursor = useRef({ tracer: 0, spark: 0, decal: 0, shell: 0 });
  const lastShotId = useRef(0);
  const lastHitId = useRef(0);
  const lastShellShotAt = useRef(0);

  // ---------- 池初始化（只执行一次）----------
  useEffect(() => {
    const group = effectsGroup.current;
    if (!group) return;
    const disposables: Array<{ dispose(): void }> = [];
    const created: THREE.Object3D[] = [];

    const tracers: TracerItem[] = [];
    for (let index = 0; index < TRACER_POOL_SIZE; index += 1) {
      const mainArr = new Float32Array(6);
      const glowArr = new Float32Array(6);
      const mainGeo = new THREE.BufferGeometry();
      mainGeo.setAttribute("position", new THREE.BufferAttribute(mainArr, 3));
      const glowGeo = new THREE.BufferGeometry();
      glowGeo.setAttribute("position", new THREE.BufferAttribute(glowArr, 3));
      const mainMat = new THREE.LineBasicMaterial({
        color: "#fff4b8",
        transparent: true,
        opacity: 0.9,
        depthWrite: false,
      });
      const glowMat = new THREE.LineBasicMaterial({
        color: "#ff8c4a",
        transparent: true,
        opacity: 0.35,
        depthWrite: false,
      });
      const headMat = new THREE.MeshBasicMaterial({
        color: "#ffe98a",
        transparent: true,
        opacity: 1,
        depthWrite: false,
      });
      const tailMat = new THREE.MeshBasicMaterial({
        color: "#ff8c4a",
        transparent: true,
        opacity: 0.6,
        depthWrite: false,
      });
      const headGeo = new THREE.SphereGeometry(0.11, 6, 5);
      const tailGeo = new THREE.SphereGeometry(0.09, 6, 5);
      const main = new THREE.Line(mainGeo, mainMat);
      const glow = new THREE.Line(glowGeo, glowMat);
      const head = new THREE.Mesh(headGeo, headMat);
      const tail = new THREE.Mesh(tailGeo, tailMat);
      const tracersGroup = new THREE.Group();
      tracersGroup.add(main, glow, head, tail);
      tracersGroup.visible = false;
      group.add(tracersGroup);
      created.push(tracersGroup);
      disposables.push(mainGeo, glowGeo, mainMat, glowMat, headGeo, headMat, tailGeo, tailMat);
      tracers.push({
        group: tracersGroup,
        main,
        mainMat,
        glow,
        glowMat,
        head,
        headMat,
        tail,
        tailMat,
        startAt: 0,
        active: false,
      });
    }

    const palette = [new THREE.Color("#ffe98a"), new THREE.Color("#ff8c4a"), new THREE.Color("#ffffff")];
    const sparks: SparkItem[] = [];
    for (let index = 0; index < SPARK_POOL_SIZE; index += 1) {
      const positions = new Float32Array(SPARK_PARTICLES * 3);
      const colors = new Float32Array(SPARK_PARTICLES * 3);
      const velocities = new Float32Array(SPARK_PARTICLES * 3);
      for (let particle = 0; particle < SPARK_PARTICLES; particle += 1) {
        const color = palette[particle % palette.length]!;
        colors[particle * 3] = color.r;
        colors[particle * 3 + 1] = color.g;
        colors[particle * 3 + 2] = color.b;
      }
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
      geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
      const material = new THREE.PointsMaterial({
        size: 0.26,
        vertexColors: true,
        transparent: true,
        opacity: 1,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      });
      const points = new THREE.Points(geometry, material);
      points.visible = false;
      group.add(points);
      created.push(points);
      disposables.push(geometry, material);
      sparks.push({ points, positions, velocities, material, startAt: 0, active: false });
    }

    const decalGeo = new THREE.CircleGeometry(0.15, 16);
    disposables.push(decalGeo);
    // 为每种 surfaceKind 生成纹理 + 材质，运行时切换
    const decalSurfaces: Record<string, THREE.MeshBasicMaterial> = {};
    const SURFACE_KEYS = ["concrete", "wood", "metal", "grass", "fabric", "plastic", "stone"] as const;
    for (const key of SURFACE_KEYS) {
      const tex = decalTexture(key);
      decalSurfaces[key] = new THREE.MeshBasicMaterial({
        map: tex ?? undefined,
        transparent: true,
        opacity: 1,
        depthWrite: false,
        polygonOffset: true,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -1,
        side: THREE.DoubleSide,
      });
      disposables.push(decalSurfaces[key]);
    }
    const decals: DecalItem[] = [];
    for (let index = 0; index < DECAL_POOL_SIZE; index += 1) {
      const mesh = new THREE.Mesh(decalGeo, decalSurfaces.concrete);
      mesh.visible = false;
      group.add(mesh);
      created.push(mesh);
      decals.push({ mesh, materials: decalSurfaces, startAt: 0, active: false, rotationAngle: 0 });
    }

    const shellGeo = new THREE.BoxGeometry(0.03, 0.03, 0.07);
    const shellMat = new THREE.MeshBasicMaterial({ color: "#e0b455" });
    disposables.push(shellGeo, shellMat);
    const shells: ShellItem[] = [];
    for (let index = 0; index < SHELL_POOL_SIZE; index += 1) {
      const mesh = new THREE.Mesh(shellGeo, shellMat);
      mesh.visible = false;
      group.add(mesh);
      created.push(mesh);
      shells.push({
        mesh,
        velocity: new THREE.Vector3(),
        spin: new THREE.Vector3(),
        startAt: 0,
        active: false,
      });
    }

    pools.current = { tracers, sparks, decals, shells };
    return () => {
      // React StrictMode 开发期会 mount → cleanup → mount，
      // 必须把对象从场景移除再释放，否则第二套池会引用已销毁的几何体。
      for (const object of created) group.remove(object);
      pools.current = { tracers: [], sparks: [], decals: [], shells: [] };
      for (const item of disposables) item.dispose();
    };
  }, []);

  useFrame((_, deltaRaw) => {
    const sid = sceneStateRef.current;
    const now = performance.now();
    const dt = Math.min(deltaRaw, 0.05);
    const pool = pools.current;

    // ---------- 1) 快照历史 ----------
    if (sid.serverNow !== lastPushedServerTime.current) {
      lastPushedServerTime.current = sid.serverNow;
      const map = new Map<string, ActorSnapshot>();
      for (const a of sid.actors) map.set(a.playerId, a);
      snapHistory.current.push({
        actors: map,
        receivedAt: performance.now(),
        serverTimeMs: sid.serverNow,
      });
      // 只保留最近 4 帧（~267ms @15Hz）
      if (snapHistory.current.length > 4) snapHistory.current.shift();
    }

    // ---------- 2) 命中震屏：hits 数组增长时给一次衰减震动 ----------
    if (sid.hits.length > shakeRef.current.lastHitCount) {
      shakeRef.current.intensity = 0.45;
      shakeRef.current.time = performance.now();
      shakeRef.current.lastHitCount = sid.hits.length;
    } else if (sid.hits.length < shakeRef.current.lastHitCount) {
      shakeRef.current.lastHitCount = sid.hits.length;
    }

    // ---------- 3) 新弹道入池 ----------
    for (const shot of sid.shots) {
      if (shot.id <= lastShotId.current) continue;
      lastShotId.current = Math.max(lastShotId.current, shot.id);
      if (pool.tracers.length === 0) break;
      const item = pool.tracers[cursor.current.tracer % pool.tracers.length]!;
      cursor.current.tracer += 1;
      const cfg = weaponVisual(shot.weapon);
      item.mainMat.color.set(cfg.tracer);
      item.glowMat.color.set(cfg.glow);
      item.headMat.color.set(cfg.tracer);
      item.tailMat.color.set(cfg.glow);
      // 本地弹道从枪口出发；远端仍用服务端权威起点，避免每帧同步枪口位姿
      let startX = shot.from.x;
      let startY = shot.from.y;
      let startZ = shot.from.z;
      if (shot.local) {
        const offset = look.current.ads ? MUZZLE_OFFSET_ADS : MUZZLE_OFFSET_HIP;
        muzzleWorld.current.copy(offset).applyQuaternion(camera.quaternion).add(camera.position);
        startX = muzzleWorld.current.x;
        startY = muzzleWorld.current.y;
        startZ = muzzleWorld.current.z;
      }
      const mainAttr = item.main.geometry.getAttribute("position") as THREE.BufferAttribute;
      const glowAttr = item.glow.geometry.getAttribute("position") as THREE.BufferAttribute;
      mainAttr.setXYZ(0, startX, startY, startZ);
      mainAttr.setXYZ(1, shot.to.x, shot.to.y, shot.to.z);
      mainAttr.needsUpdate = true;
      glowAttr.setXYZ(0, startX, startY, startZ);
      glowAttr.setXYZ(1, shot.to.x, shot.to.y, shot.to.z);
      glowAttr.needsUpdate = true;
      item.head.position.set(shot.to.x, shot.to.y, shot.to.z);
      item.tail.position.set(startX, startY, startZ);
      item.group.visible = true;
      item.startAt = now;
      item.active = true;

      // 命中场景 → 弹孔（优先用服务端返回的法线，没有则跳过）
      if (shot.impact && shot.hitNormal && pool.decals.length > 0) {
        const decal = pool.decals[cursor.current.decal % pool.decals.length]!;
        cursor.current.decal += 1;
        // 切材质：优先用服务端返回的 surface，fallback concrete
        const surface = shot.hitSurface ?? "concrete";
        const material = decal.materials[surface] ?? decal.materials.concrete;
        if (decal.mesh.material !== material) decal.mesh.material = material!;
        // 位置 + 微偏移（避免整齐）
        decal.mesh.position.set(
          shot.to.x + (Math.random() - 0.5) * 0.03,
          shot.to.y + (Math.random() - 0.5) * 0.03,
          shot.to.z + (Math.random() - 0.5) * 0.03,
        );
        // 法线 → 贴花朝向（setFromUnitVectors 默认 +Z 方向旋转到法线方向）
        const n = shot.hitNormal;
        const normalVec = tempVec3.current.set(n.x, n.y, n.z);
        decal.mesh.quaternion.setFromUnitVectors(DEFAULT_DECAL_FORWARD.current, normalVec);
        // 绕法线随机旋转（让弹孔不整齐）
        decal.rotationAngle = Math.random() * Math.PI * 2;
        decal.mesh.rotateOnAxis(normalVec, decal.rotationAngle);
        // 尺寸随机
        const scale = 0.6 + Math.random() * 0.7;
        decal.mesh.scale.setScalar(scale);
        decal.mesh.visible = true;
        decal.startAt = now;
        decal.active = true;
      }
    }

    // ---------- 4) 新命中火花入池 ----------
    for (const hit of sid.hits) {
      if (hit.id <= lastHitId.current) continue;
      lastHitId.current = Math.max(lastHitId.current, hit.id);
      if (pool.sparks.length === 0) break;
      const spark = pool.sparks[cursor.current.spark % pool.sparks.length]!;
      cursor.current.spark += 1;
      spark.positions.fill(0);
      for (let particle = 0; particle < SPARK_PARTICLES; particle += 1) {
        const theta = Math.random() * Math.PI * 2;
        const phi = Math.acos(2 * Math.random() - 1);
        const speed = 2 + Math.random() * 3;
        spark.velocities[particle * 3] = Math.sin(phi) * Math.cos(theta) * speed;
        spark.velocities[particle * 3 + 1] = Math.cos(phi) * speed * 0.5 + 1.5;
        spark.velocities[particle * 3 + 2] = Math.sin(phi) * Math.sin(theta) * speed;
      }
      const attr = spark.points.geometry.getAttribute("position") as THREE.BufferAttribute;
      attr.needsUpdate = true;
      spark.points.position.set(hit.position.x, hit.position.y, hit.position.z);
      spark.material.opacity = 1;
      spark.points.visible = true;
      spark.startAt = now;
      spark.active = true;
    }

    // ---------- 5) 本地开火弹壳 ----------
    if (sid.localShotAt !== lastShellShotAt.current) {
      lastShellShotAt.current = sid.localShotAt;
      const local = sid.actors.find(
        (actor) => actor.playerId === sid.localPlayerId && (actor.kind ?? "player") === "player",
      );
      if (local && pool.shells.length > 0) {
        const shell = pool.shells[cursor.current.shell % pool.shells.length]!;
        cursor.current.shell += 1;
        const yaw = local.yaw;
        const rightX = Math.cos(yaw);
        const rightZ = -Math.sin(yaw);
        const forwardX = -Math.sin(yaw);
        const forwardZ = -Math.cos(yaw);
        shell.mesh.position.set(
          local.position.x + rightX * 0.42 + forwardX * 0.3,
          local.position.y + 1.15,
          local.position.z + rightZ * 0.42 + forwardZ * 0.3,
        );
        shell.velocity.set(
          rightX * 2.4 + forwardX * 0.4 + (Math.random() - 0.5) * 0.4,
          2.4 + Math.random() * 0.8,
          rightZ * 2.4 + forwardZ * 0.4 + (Math.random() - 0.5) * 0.4,
        );
        shell.spin.set(Math.random() * 12, Math.random() * 12, Math.random() * 12);
        shell.mesh.visible = true;
        shell.startAt = now;
        shell.active = true;
      }
    }

    // ---------- 6) 动画与回收 ----------
    for (const item of pool.tracers) {
      if (!item.active) continue;
      const age = now - item.startAt;
      if (age >= TRACER_LIFE_MS) {
        item.active = false;
        item.group.visible = false;
        continue;
      }
      const fade = 1 - age / TRACER_LIFE_MS;
      item.mainMat.opacity = fade * 0.9;
      item.glowMat.opacity = fade * 0.35;
      item.headMat.opacity = fade;
      item.tailMat.opacity = fade * 0.6;
    }

    for (const spark of pool.sparks) {
      if (!spark.active) continue;
      const age = now - spark.startAt;
      if (age >= SPARK_LIFE_MS) {
        spark.active = false;
        spark.points.visible = false;
        continue;
      }
      for (let particle = 0; particle < SPARK_PARTICLES; particle += 1) {
        spark.velocities[particle * 3 + 1]! -= 9.8 * dt;
        spark.positions[particle * 3]! += spark.velocities[particle * 3]! * dt;
        spark.positions[particle * 3 + 1]! += spark.velocities[particle * 3 + 1]! * dt;
        spark.positions[particle * 3 + 2]! += spark.velocities[particle * 3 + 2]! * dt;
      }
      (spark.points.geometry.getAttribute("position") as THREE.BufferAttribute).needsUpdate = true;
      spark.material.opacity = Math.max(0, 1 - age / SPARK_LIFE_MS);
    }

    for (const decal of pool.decals) {
      if (!decal.active) continue;
      const age = now - decal.startAt;
      if (age >= DECAL_LIFE_MS) {
        decal.active = false;
        decal.mesh.visible = false;
        continue;
      }
      // 淡出：最后 900ms 线性衰减
      const mat = decal.mesh.material as THREE.MeshBasicMaterial;
      if (age > DECAL_LIFE_MS - 900) {
        mat.opacity = 1 * (1 - (age - (DECAL_LIFE_MS - 900)) / 900);
      } else {
        mat.opacity = 1;
      }
    }

    for (const shell of pool.shells) {
      if (!shell.active) continue;
      const age = now - shell.startAt;
      if (age >= SHELL_LIFE_MS) {
        shell.active = false;
        shell.mesh.visible = false;
        continue;
      }
      shell.velocity.y -= 12 * dt;
      shell.mesh.position.addScaledVector(shell.velocity, dt);
      if (shell.mesh.position.y < 0.04) {
        shell.mesh.position.y = 0.04;
        shell.velocity.y *= -0.32;
        shell.velocity.x *= 0.55;
        shell.velocity.z *= 0.55;
      }
      shell.mesh.rotation.x += shell.spin.x * dt;
      shell.mesh.rotation.y += shell.spin.y * dt;
      shell.mesh.rotation.z += shell.spin.z * dt;
    }
  });

  return <group ref={effectsGroup} />;
}

/* ========================================================================= */
/* PostFX — 画质档位后处理：high 档 SSAO + Bloom，medium/low 直接渲染          */
/* 低性能设备（核显/headless）默认 medium，避免 bloom 把帧率打穿。             */
/* ========================================================================= */

function PostFX({ quality }: { quality: QualityTier }) {
  const preset = QUALITY_PRESETS[quality];
  const gl = useThree((state) => state.gl);
  const scene = useThree((state) => state.scene);
  const camera = useThree((state) => state.camera);
  const size = useThree((state) => state.size);

  const composer = useMemo(() => {
    if (!preset.bloom && !preset.ssao) return null;
    const instance = new EffectComposer(gl);
    instance.addPass(new RenderPass(scene, camera));
    if (preset.ssao) {
      const ssao = new SSAOPass(scene, camera, size.width, size.height);
      ssao.kernelRadius = 0.6;
      ssao.minDistance = 0.002;
      ssao.maxDistance = 0.18;
      instance.addPass(ssao);
    }
    if (preset.bloom) {
      instance.addPass(
        new UnrealBloomPass(new THREE.Vector2(size.width, size.height), 0.28, 0.6, 0.85),
      );
    }
    instance.addPass(new OutputPass());
    return instance;
    // size 变化由下方 effect 处理，这里只在画质切换时重建
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gl, scene, camera, quality]);

  useEffect(() => {
    if (!composer) return;
    composer.setPixelRatio(gl.getPixelRatio());
    composer.setSize(size.width, size.height);
    return () => composer.dispose();
  }, [composer, gl, size]);

  // 关键：composer 为 null 时绝不能注册 priority > 0 的 useFrame，
  // 否则 R3F 会认为「渲染由外部接管」而停止默认渲染，画面只剩清屏色。
  if (!composer) return null;
  return <ComposerDriver composer={composer} gl={gl} size={size} />;
}

function ComposerDriver({
  composer,
  gl,
  size,
}: {
  composer: EffectComposer;
  gl: THREE.WebGLRenderer;
  size: { width: number; height: number };
}) {
  const lastRatio = useRef(gl.getPixelRatio());

  // composer 内部每个 pass 都会触发一次 renderer.render；保持 autoReset=true 会让
  // renderer.info 只剩最后一个全屏 pass（calls=1）。这里改为每帧手动 reset，
  // 让 stats 面板读到整条后处理链的累计 draw calls / triangles。
  useEffect(() => {
    const previous = gl.info.autoReset;
    gl.info.autoReset = false;
    return () => {
      gl.info.autoReset = previous;
    };
  }, [gl]);

  // priority 1 接管 R3F 的默认渲染，otherwise 会被重复渲染一遍
  useFrame(() => {
    // 动态分辨率会修改 renderer 像素比，composer 必须同步尺寸
    const ratio = gl.getPixelRatio();
    if (Math.abs(ratio - lastRatio.current) > 0.001) {
      lastRatio.current = ratio;
      composer.setPixelRatio(ratio);
      composer.setSize(size.width, size.height);
    }
    gl.info.reset();
    composer.render();
  }, 1);

  return null;
}

/* ========================================================================= */
/* RenderBudget — 像素预算 + 动态分辨率 + auto 档降级                          */
/* 显式档位只降 dpr，不篡改用户选择；auto 才允许 high→medium→low。             */
/* ========================================================================= */

function RenderBudget({
  min,
  max,
  pixelBudget,
  dprStep,
  auto,
  onAutoDowngrade,
}: {
  min: number;
  max: number;
  pixelBudget: number;
  dprStep: number;
  auto: boolean;
  onAutoDowngrade: () => void;
}) {
  const gl = useThree((state) => state.gl);
  const size = useThree((state) => state.size);
  const frames = useRef(0);
  const elapsed = useRef(0);
  const lowWindows = useRef(0);
  const highWindows = useRef(0);
  const cooldownUntil = useRef(0);

  // 切档 / resize 后清空窗口计数，避免用上一档的掉帧历史立即触发降级
  useEffect(() => {
    lowWindows.current = 0;
    highWindows.current = 0;
    cooldownUntil.current = 0;
  }, [min, max, pixelBudget]);

  useFrame((_, delta) => {
    if (typeof document !== "undefined" && document.hidden) return;

    // 像素预算上限：4K / 高 DPR 屏幕先压到预算内，再谈动态降档
    const budgetCap = Math.max(
      0.35,
      Math.min(max, Math.sqrt((pixelBudget * 1e6) / Math.max(1, size.width * size.height))),
    );
    const floor = Math.min(budgetCap, Math.max(min, 0.35));
    const apply = (value: number) => {
      gl.setPixelRatio(value);
      gl.setSize(size.width, size.height, false);
    };
    if (gl.getPixelRatio() > budgetCap + 0.001) apply(budgetCap);

    frames.current += 1;
    elapsed.current += delta;
    if (elapsed.current < 1) return;
    const fps = frames.current / elapsed.current;
    frames.current = 0;
    elapsed.current = 0;

    const now = performance.now();
    if (now < cooldownUntil.current) return;

    if (fps < 48) {
      lowWindows.current += 1;
      highWindows.current = 0;
    } else {
      lowWindows.current = 0;
      highWindows.current = fps >= 58 ? highWindows.current + 1 : 0;
    }

    if (lowWindows.current >= 2) {
      lowWindows.current = 0;
      const current = gl.getPixelRatio();
      if (current > floor + 0.05) {
        apply(Math.max(floor, current - dprStep));
        cooldownUntil.current = now + 4000;
      } else if (auto) {
        onAutoDowngrade();
        cooldownUntil.current = now + 4000;
      }
    } else if (highWindows.current >= 8) {
      highWindows.current = 0;
      const current = gl.getPixelRatio();
      if (current < budgetCap - 0.05) {
        apply(Math.min(budgetCap, current + dprStep));
      }
    }
  });

  return null;
}

/* ========================================================================= */
/* StatsOverlay — ?stats=1 渲染指标：GPU / 分辨率 / 档位 / 帧时 / draw calls   */
/* DOM 直写，不触发 React 重渲染；正常游玩时不挂载。                           */
/* ========================================================================= */

function StatsOverlay({ tier, auto }: { tier: QualityTier; auto: boolean }) {
  const gl = useThree((state) => state.gl);
  const samples = useRef<number[]>([]);
  const frames = useRef(0);
  const elapsed = useRef(0);
  const errors = useRef(0);
  const elementRef = useRef<HTMLPreElement | null>(null);
  const buffer = useMemo(() => new THREE.Vector2(), []);
  const gpu = useMemo(() => getGpuInfo().renderer, []);

  useEffect(() => {
    const element = document.createElement("pre");
    element.dataset.testid = "render-stats";
    element.style.cssText =
      "position:fixed;left:12px;top:12px;z-index:120;margin:0;padding:10px 12px;" +
      "font:12px/1.45 ui-monospace,monospace;color:#e9f2d8;background:rgba(8,12,10,.78);" +
      "border:1px solid rgba(232,228,218,.18);border-radius:8px;white-space:pre-wrap;" +
      "pointer-events:none;max-width:min(560px,92vw)";
    document.body.appendChild(element);
    elementRef.current = element;

    const onError = () => {
      errors.current += 1;
    };
    window.addEventListener("error", onError);
    window.addEventListener("unhandledrejection", onError);
    return () => {
      window.removeEventListener("error", onError);
      window.removeEventListener("unhandledrejection", onError);
      element.remove();
      elementRef.current = null;
    };
  }, []);

  useFrame((_, delta) => {
    const ms = delta * 1000;
    if (Number.isFinite(ms) && ms > 0) {
      samples.current.push(ms);
      if (samples.current.length > 300) samples.current.shift();
    }
    frames.current += 1;
    elapsed.current += delta;
    if (elapsed.current < 1) return;

    const list = samples.current.slice().sort((a, b) => a - b);
    const count = list.length;
    const avg = count ? list.reduce((sum, value) => sum + value, 0) / count : 0;
    const median = count ? (list[Math.floor(count * 0.5)] ?? 0) : 0;
    const p99 = count ? (list[Math.min(count - 1, Math.floor(count * 0.99))] ?? 0) : 0;
    const fps = frames.current / elapsed.current;
    gl.getDrawingBufferSize(buffer);
    const programs = gl.info.programs?.length ?? 0;
    const label = `${QUALITY_LABELS[tier]}${auto ? "·自动" : ""}`;
    if (elementRef.current) {
      elementRef.current.textContent = [
        "BOOMTOWN render stats",
        `GPU: ${gpu}`,
        `buffer ${buffer.x}x${buffer.y}  tier ${label}  dpr ${gl.getPixelRatio().toFixed(2)}  fps ${fps.toFixed(0)}`,
        `frame ms avg ${avg.toFixed(1)}  median ${median.toFixed(1)}  p99 ${p99.toFixed(1)}`,
        `calls ${gl.info.render.calls}  tris ${gl.info.render.triangles}  geos ${gl.info.memory.geometries}  programs ${programs}  errors ${errors.current}`,
      ].join("\n");
    }
    frames.current = 0;
    elapsed.current = 0;
  });

  return null;
}

/* ========================================================================= */
/* CrosshairSpread — 准心扩散：移动/跳跃/射击时变大，ADS 时收缩               */
/* 直接写 documentElement 的 CSS 变量，完全绕开 React 渲染                     */
/* ========================================================================= */

function CrosshairSpread(props: {
  sceneStateRef: React.MutableRefObject<GameSceneProps["sceneStateRef"]["current"]>;
  look: LookRef;
  keys: Set<string>;
}) {
  const { sceneStateRef, look, keys } = props;

  useEffect(() => {
    const root = document.documentElement;
    const crosshair = document.querySelector<HTMLElement>(".crosshair");
    let rafId = 0;
    let spread = 0;
    let lastShotAt = 0;
    let lastAds: boolean | null = null;

    const tick = () => {
      const sid = sceneStateRef.current;
      const ads = !!look.current.ads;
      if (ads !== lastAds) {
        lastAds = ads;
        crosshair?.classList.toggle("ads", ads);
      }
      const moving =
        keys.has("KeyW") || keys.has("KeyA") || keys.has("KeyS") || keys.has("KeyD");
      const sprinting = keys.has("ShiftLeft") || keys.has("ShiftRight");
      const airborne = sid.actors.some(
        (a) => a.playerId === sid.localPlayerId && a.position.y > 0.05,
      );

      // 目标扩散量（像素）：ADS 收拢，移动展开，冲刺更大，跳跃最大
      let target = 0;
      if (ads) target = 0;
      else if (airborne) target = 10;
      else if (moving) target = sprinting ? 8 : 4.5;

      // 开火瞬间额外抖开，随后快速回落
      if (sid.localShotAt !== lastShotAt) {
        lastShotAt = sid.localShotAt;
        spread = Math.min(14, spread + 5);
      }

      // 指数趋近目标，开火抖动自然衰减
      spread += (target - spread) * 0.22;
      root.style.setProperty("--xhair-spread", spread.toFixed(2) + "px");

      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [sceneStateRef, look, keys]);

  return null;
}

/* ========================================================================= */
/* VignetteOverlay — Canvas 外面的 HTML div，绕开 React 渲染                */
/* ========================================================================= */

function VignetteOverlay(props: {
  sceneStateRef: React.MutableRefObject<GameSceneProps["sceneStateRef"]["current"]>;
  localPlayerId: string;
}) {
  const { sceneStateRef } = props;
  const divRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let rafId = 0;
    let last = 0;
    const tick = () => {
      // 血色晕影只是视觉提示，10Hz 足够，避免每帧做数组查找
      const now = performance.now();
      if (now - last >= 100) {
        last = now;
        const sid = sceneStateRef.current;
        if (sid.localPlayerId) {
          const actor = sid.actors.find((a) => a.playerId === sid.localPlayerId);
          if (actor && actor.maxHp > 0 && divRef.current) {
            const ratio = actor.hp / actor.maxHp;
            const intensity = Math.max(0, (0.7 - ratio) / 0.7) * 0.55;
            divRef.current.style.setProperty("opacity", intensity.toFixed(3));
          }
        }
      }
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [sceneStateRef]);

  return (
    <div
      ref={divRef}
      aria-hidden="true"
      style={{
        position: "absolute",
        inset: 0,
        pointerEvents: "none",
        opacity: 0,
        boxShadow: "inset 0 0 120px 40px rgba(180,30,20,0.9)",
        zIndex: 5,
      }}
    />
  );
}

/* ========================================================================= */
/* ActorMesh — 本地输入预测 + 远端快照插值                                        */
/* ========================================================================= */

function ActorMesh({
  actor,
  role,
  isLocal,
  connected,
  look,
  keys,
  isLocalBoss,
  snapHistory,
  hitstopRef,
  localState,
}: {
  actor: ActorSnapshot;
  role: "boss" | "guard" | "spectator";
  isLocal: boolean;
  connected: boolean;
  look: LookRef;
  keys: Set<string>;
  isLocalBoss: boolean;
  snapHistory: React.MutableRefObject<SnapshotFrame[]>;
  hitstopRef: HitstopRef;
  /** 本地角色：共享的 LocalMotionState；远端角色传 null */
  localState: React.MutableRefObject<{ pos: THREE.Vector3; grounded: boolean }> | null;
}) {
  const group = useRef<THREE.Group>(null);
  const remotePredicted = useRef(new THREE.Vector3(actor.position.x, actor.position.y, actor.position.z));

  useEffect(() => {
    remotePredicted.current.set(actor.position.x, actor.position.y, actor.position.z);
  }, [actor.playerId]);

  useFrame((_, delta) => {
    if (!group.current) return;
    const snap = snapHistory.current;

    if (isLocal && localState) {
      group.current.position.copy(localState.current.pos);
      group.current.rotation.y = look.current.yaw;
    } else {
      // ---------- 远端 Actor：快照插值 ----------
      if (snap.length >= 2) {
        const a = snap[snap.length - 2]!;
        const b = snap[snap.length - 1]!;
        const actorA = a.actors.get(actor.playerId);
        const actorB = b.actors.get(actor.playerId);
        if (actorA && actorB) {
          const now = performance.now();
          const elapsed = now - a.receivedAt;
          const interval = Math.max(1, b.receivedAt - a.receivedAt);
          let t = (elapsed - PROTOCOL.INTERP_DELAY_MS) / interval;
          t = Math.max(0, Math.min(1, t));
          remotePredicted.current.set(
            actorA.position.x + (actorB.position.x - actorA.position.x) * t,
            actorA.position.y + (actorB.position.y - actorA.position.y) * t,
            actorA.position.z + (actorB.position.z - actorA.position.z) * t,
          );
          group.current.position.copy(remotePredicted.current);
          let yawDiff = actorB.yaw - actorA.yaw;
          while (yawDiff > Math.PI) yawDiff -= Math.PI * 2;
          while (yawDiff < -Math.PI) yawDiff += Math.PI * 2;
          group.current.rotation.y = actorA.yaw + yawDiff * t;
        } else {
          group.current.position.copy(actor.position);
          group.current.rotation.y = actor.yaw;
        }
      } else {
        group.current.position.copy(actor.position);
        group.current.rotation.y = actor.yaw;
      }
    }
  });

  const isBoss = role === "boss";
  const bossPhaseColor = ["#cf6357", "#e08a3f", "#f2c14e"][
    Math.min(2, Math.max(0, actor.bossPhase - 1))
  ];
  const color = isBoss ? bossPhaseColor : isLocal ? "#f5bf4f" : "#4f82c3";

  // 武器朝向：跟随 yaw 旋转
  const gunYaw = isLocal ? look.current.yaw : actor.yaw;
  const gunYawDeg = (gunYaw * 180) / Math.PI;

  return (
    <group
      ref={group}
      position={[actor.position.x, actor.position.y, actor.position.z]}
      visible={connected}
    >
      {/* 灼烧光环 */}
      {actor.burnUntilMs > 0 && (
        <mesh rotation={[-Math.PI / 2, 0, 0]} position={[0, 0.045, 0]}>
          <ringGeometry args={[isBoss ? 2.3 : 0.8, isBoss ? 2.7 : 1.05, 32]} />
          <meshBasicMaterial color="#ff8a3d" transparent opacity={0.85} />
        </mesh>
      )}
      {/* 本地标识环 */}
      {isLocal && (
        <mesh rotation={[-Math.PI / 2, 0, 0]} position={[0, 0.04, 0]}>
          <ringGeometry args={[isBoss ? 2.2 : 0.75, isBoss ? 2.5 : 0.95, 32]} />
          <meshBasicMaterial color="#fff4a8" transparent opacity={0.9} />
        </mesh>
      )}
      {isBoss ? (
        <>
          <mesh castShadow position={[0, 2.1, 0]}>
            <sphereGeometry args={[1.9, 16, 12]} />
            <meshStandardMaterial color={color} roughness={0.65} />
          </mesh>
          <mesh castShadow position={[0, 3.8, -0.2]}>
            <sphereGeometry args={[1.1, 16, 12]} />
            <meshStandardMaterial color="#e78569" roughness={0.7} />
          </mesh>
          {/* 尖角 */}
          <mesh castShadow position={[-0.6, 4.6, -0.4]} rotation={[0.3, 0, 0.4]}>
            <coneGeometry args={[0.22, 0.8, 8]} />
            <meshStandardMaterial color="#6e3a33" />
          </mesh>
          <mesh castShadow position={[0.6, 4.6, -0.4]} rotation={[0.3, 0, -0.4]}>
            <coneGeometry args={[0.22, 0.8, 8]} />
            <meshStandardMaterial color="#6e3a33" />
          </mesh>
        </>
      ) : (
        <>
          {/* 身体 */}
          <mesh castShadow position={[0, 1.05, 0]}>
            <capsuleGeometry args={[0.46, 1.05, 4, 10]} />
            <meshStandardMaterial color={color} roughness={0.65} />
          </mesh>
          {/* 头 */}
          <mesh castShadow position={[0, 2.02, 0]}>
            <sphereGeometry args={[0.4, 12, 10]} />
            <meshStandardMaterial color="#f4d2ae" roughness={0.7} />
          </mesh>
          {/* 武器（挂在身体前侧，跟随 yaw 旋转） */}
          <group
            position={[0, 1.3, 0]}
            rotation={[0, gunYaw, 0]}
          >
            <mesh castShadow position={[0.28, 0, 0.45]} rotation={[-Math.PI / 2, 0, 0]}>
              <boxGeometry args={[0.08, 0.6, 0.08]} />
              <meshStandardMaterial color="#2a2a30" roughness={0.5} metalness={0.3} />
            </mesh>
            <mesh castShadow position={[0.28, -0.05, 0.6]} rotation={[-Math.PI / 2, 0, 0]}>
              <boxGeometry args={[0.06, 0.3, 0.06]} />
              <meshStandardMaterial color="#1a1a20" roughness={0.5} metalness={0.2} />
            </mesh>
          </group>
        </>
      )}
    </group>
  );
}
