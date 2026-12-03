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
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import type { ActorSnapshot, MissileSnapshot, RoomSnapshot, Vec3 } from "@boomtown/shared";
import {
  MOVEMENT,
  accelerateHorizontal,
  depenetrateCircle,
  resolvePlanarMove,
} from "@boomtown/shared";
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
import { usePropModel, useStaticModel, preloadAllModels } from "./assets";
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
import {
  awningTexture,
  createRng,
  createTerrainMaterial,
  grainTexture,
  plazaTexture,
  signTexture,
  woodTexture,
} from "./procedural";
import { PROCEDURAL_FOLIAGE_KINDS, VEGETATION_STATE, Vegetation } from "./scene/vegetation";
import { BossVisual, CharacterInstancer, GuardAvatars, WeaponModel, type SnapshotFrame } from "./scene/characters";
import {
  Effect,
  type BreathWarningState,
  type HitSparkState,
  type MissileBlastState,
  type ShotTracerState,
  type StompWarningState,
} from "./scene/effects";

export type {
  BreathWarningState,
  HitSparkState,
  MissileBlastState,
  ShotTracerState,
  StompWarningState,
} from "./scene/effects";

const BUILDINGS = TOWN_SQUARE.world.buildings;

/** 眼位高度：与服务端 COMBAT.GUARD_EYE_HEIGHT_M 对齐，准心与弹道同源。 */
const EYE_HEIGHT = 1.55;
const ADS_FOV_SCALE = 0.64;
const SPRINT_FOV_ADD = 4;
/** Walk Bob 参数（第一人称：幅度比第三人称更克制，避免镜头抖动） */
const BOB_SPEED_WALK = 1.9;    // Hz（走路 bob 频率，约合 1.9 步/秒）
const BOB_SPEED_SPRINT = 2.6;  // Hz（冲刺 bob 频率，约合 2.6 步/秒）
const BOB_HEIGHT_WALK = 0.016; // 走路上下摆（米，第一人称取克制值）
const BOB_HEIGHT_SPRINT = 0.024;// 冲刺上下摆
const BOB_LATERAL_WALK = 0.008;// 走路左右摆
const BOB_LATERAL_SPRINT = 0.014;
/** 落地音效的最小下落速度：小台阶/短距离掉落不触发，避免频繁“咚咚”声 */
const LAND_SOUND_MIN_VY = -3;
/**
 * Boss 第三人称相机（贴近越肩，第三人称但不失巨兽压迫感）：
 * - 8.6m 镜头臂 + 胸口枢轴：巨兽占画面四成以上，不再是远处的小点；
 * - 俯仰直接驱动轨道仰角：低头从上方看战场，抬头从低处仰视巨兽；
 * - 镜头臂沿建筑做球体采样，被遮挡时立刻收镜、并把机位抬高（贴墙时改为俯视），
 *   解除遮挡后缓慢拉回；肩部偏移让巨兽偏画面左侧，中心留给准心与技能方向。
 */
const BOSS_CAM_DISTANCE = 8.6;
const BOSS_CAM_PIVOT_HEIGHT = 3.25;
/** 中性俯仰下的轨道仰角（弧度） */
const BOSS_CAM_BASE_ELEVATION = 0.14;
const BOSS_CAM_SHOULDER = 0.85;
/** 镜头臂最短比例：再短会穿进巨兽身体 */
const BOSS_CAM_MIN_T = 0.3;
/** 相机碰撞球半径：给镜头留出贴墙余量，避免近裁剪面啃进墙体 */
const BOSS_CAM_RADIUS = 0.32;
const BOSS_CAM_LERP = 16;
/** 解除遮挡后的回拉速度（比收镜慢，避免镜头来回"呼吸"） */
const BOSS_CAM_RECOVER_LERP = 7;
const BOSS_CAM_FOV_BONUS = -2;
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
/** Boss 移动碰撞集：与服务端 BOSS_SOLID_BOXES 使用同一过滤规则。 */
const BOSS_WORLD_SOLIDS = WORLD_SOLIDS.filter(
  (box) =>
    box.height > MOVEMENT.BOSS_STEP_OVER_M &&
    !(box.maxX - box.minX < 0.9 && box.maxZ - box.minZ < 0.9),
);

function isBlockedAt(
  x: number,
  z: number,
  radius: number,
  baseY = 0,
  boxes: typeof WORLD_SOLIDS = WORLD_SOLIDS,
): boolean {
  if (
    x - radius < -WORLD_HALF_WIDTH ||
    x + radius > WORLD_HALF_WIDTH ||
    z - radius < -WORLD_HALF_DEPTH ||
    z + radius > WORLD_HALF_DEPTH
  ) {
    return true;
  }
  // 与服务端一致：圆 vs AABB，角点按圆弧处理，避免贴角时被方形盒卡住。
  for (const box of boxes) {
    if (box.height <= baseY + MOVEMENT.STAND_TOLERANCE_M) continue;
    const nearestX = Math.max(box.minX, Math.min(x, box.maxX));
    const nearestZ = Math.max(box.minZ, Math.min(z, box.maxZ));
    const dx = x - nearestX;
    const dz = z - nearestZ;
    if (dx * dx + dz * dz < radius * radius) return true;
  }
  return false;
}

function clampAxis(value: number, radius: number, halfSize: number): number {
  return Math.max(-halfSize + radius, Math.min(halfSize - radius, value));
}

/** 第三人称相机点是否被建筑/地图边界吞掉（用于把镜头拉近，避免穿墙）。
 *  radius 为相机碰撞球半径：先按球体膨胀建筑，再做采样。 */
function isCameraBlocked(x: number, y: number, z: number, radius = 0): boolean {
  if (
    x < -WORLD_HALF_WIDTH + 0.3 + radius ||
    x > WORLD_HALF_WIDTH - 0.3 - radius ||
    z < -WORLD_HALF_DEPTH + 0.3 + radius ||
    z > WORLD_HALF_DEPTH - 0.3 - radius ||
    y < 0.55 + radius
  ) {
    return true;
  }
  for (const box of WORLD_SOLIDS) {
    if (y - radius > box.height) continue;
    if (
      x > box.minX - 0.3 - radius &&
      x < box.maxX + 0.3 + radius &&
      z > box.minZ - 0.3 - radius &&
      z < box.maxZ + 0.3 + radius
    ) {
      return true;
    }
  }
  return false;
}

/** 沿镜头臂做球体采样，返回第一个撞墙点之前的展开比例（1 = 完全展开）。 */
function sampleCameraArm(
  pivotX: number,
  pivotY: number,
  pivotZ: number,
  armX: number,
  armY: number,
  armZ: number,
): number {
  const length = Math.hypot(armX, armY, armZ);
  const steps = Math.max(6, Math.ceil(length / 0.3));
  for (let step = 1; step <= steps; step += 1) {
    const s = step / steps;
    if (
      isCameraBlocked(
        pivotX + armX * s,
        pivotY + armY * s,
        pivotZ + armZ * s,
        BOSS_CAM_RADIUS,
      )
    ) {
      return Math.max(BOSS_CAM_MIN_T, (step - 1) / steps);
    }
  }
  return 1;
}

/**
 * 客户端预测与服务端速度、碰撞完全一致。正常移动时两者偏差恒定在
 * 「一个快照往返」的量级（15Hz ≈ 66ms，5m/s 下 ≈ 0.33m），这是预测的本意。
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

interface GameSceneProps {
  /** 整个游戏状态的单一 ref —— 引用永远不变，内部字段随时更新 */
  sceneStateRef: React.MutableRefObject<{
    actors: ActorSnapshot[];
    room: RoomSnapshot | null;
    shots: ShotTracerState[];
    stomp: StompWarningState | null;
    breath: BreathWarningState | null;
    hits: HitSparkState[];
    missiles: MissileSnapshot[];
    blasts: MissileBlastState[];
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


/** 命中震屏共享 ref：本地命中时给一次衰减震动，不再冻结任何模拟/渲染 */
interface HitstopRef {
  current: {
    intensity: number;
    time: number;
    lastHitId: number;
  };
}

/** 本地角色运动学 */
interface LocalMotionState {
  pos: THREE.Vector3;
  /** 水平速度（m/s），与服务端共用 CS 风格加速/摩擦模型 */
  velX: number;
  velZ: number;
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
    lastHitId: 0,
  });

  // ---------- 本地角色单一真值 ----------
  // 位置在 CameraRig 的 useFrame 里逐帧预测推进；
  // 首次拿到本地 actor 时惰性对齐服务端出生点（见 CameraRig）。
  const localStateRef = useRef<LocalMotionState>({
    pos: new THREE.Vector3(),
    velX: 0,
    velZ: 0,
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
  });
  /** 静态场景根节点：交给 StaticBatcher 做几何合批 */
  const staticGroupRef = useRef<THREE.Group>(null);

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
          gl.toneMappingExposure = 1.04;
          gl.outputColorSpace = THREE.SRGBColorSpace;
          gl.shadowMap.enabled = preset.shadows;
          gl.shadowMap.type = THREE.PCFShadowMap;
        }}
        shadows={preset.shadows}
      >
        <color attach="background" args={["#f4d7b3"]} />
        <fog attach="fog" args={["#f4d7b3", 90, 230]} />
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
        <Atmosphere
          shadows={preset.shadows}
          shadowMapSize={preset.shadowMapSize}
          quality={tier}
        />
        {/* 全静态 JSX：props 引用稳定，React.memo 后永不 re-render */}
        <CameraRig sceneStateRef={sceneStateRef} look={look} keys={keys} inputTrack={inputTrack} shakeRef={shakeRef} localStateRef={localStateRef} />
        <FirstPersonWeapon sceneStateRef={sceneStateRef} look={look} keys={keys} />
        <mesh receiveShadow rotation={[-Math.PI / 2, 0, 0]} position={[0, -0.03, 0]} material={TERRAIN_MATERIAL}>
          {/* 视觉地面比可玩区域大三倍，避免俯瞰时看到地图硬边界；碰撞仍由 WORLD_SOLIDS 与边界钳制负责 */}
          <planeGeometry args={[TOWN_SQUARE.world.area.width * 6, TOWN_SQUARE.world.area.depth * 6]} />
        </mesh>
        <group ref={staticGroupRef}>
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
          {TOWN_SQUARE.world.props.map((prop, index) =>
            PROCEDURAL_FOLIAGE_KINDS.has(prop.kind) ? null : (
              <PropMesh
                key={`${prop.kind}-${index}`}
                kind={prop.kind}
                position={prop.position}
                scale={prop.scale ?? 1}
                yaw={prop.yaw ?? 0}
                variant={index}
              />
            ),
          )}
          <Vegetation quality={tier} sceneStateRef={sceneStateRef} />
        </group>
        <StaticBatcher target={staticGroupRef} />
        <SceneReady onReady={onSceneReady} />
        {/* 玩家身体/武器、小怪、光环：InstancedMesh 跨槽位实例化（draw call 恒定） */}
        <CharacterInstancer sceneStateRef={sceneStateRef} snapHistory={snapHistory} />
        {/* 守卫骨骼角色：GLB + 动画状态机，就绪后接管程序化身体 */}
        <GuardAvatars sceneStateRef={sceneStateRef} snapHistory={snapHistory} />
        {/* Boss 独立大体型渲染：背鳍阶段色、核心弱点与硬直闪烁 */}
        <BossVisual
          sceneStateRef={sceneStateRef}
          snapHistory={snapHistory}
          look={look}
          localState={localStateRef}
        />
        {/* Effect 组件：useFrame 里处理快照历史 + hitstop + ShotTracer/HitSpark/Stomp/Breath 动态对象 */}
        <Effect
          sceneStateRef={sceneStateRef}
          snapHistory={snapHistory}
          lastPushedServerTime={lastPushedServerTime}
          shakeRef={shakeRef}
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
  varying vec3 vWorldPosition;
  void main() {
    vec4 world = modelMatrix * vec4(position, 1.0);
    vWorldPosition = world.xyz;
    gl_Position = projectionMatrix * viewMatrix * world;
  }
`;

/**
 * 企业级天空：单 pass 物理近似渐变 + 程序化体积感云层。
 * 云不是贴图 billboard，而是与高空平面求交后做 FBM 域扭曲，
 * 自带太阳银边与暖色阴影；画质档位控制噪声倍频，避免核显掉帧。
 */
const SKY_FRAGMENT = /* glsl */ `
  varying vec3 vWorldPosition;
  uniform vec3 uTop;
  uniform vec3 uHorizon;
  uniform vec3 uSunColor;
  uniform vec3 uSunDir;
  uniform float uTime;
  uniform float uCloudQuality;
  uniform float uCloudCover;

  float hash21(vec2 p) {
    p = fract(p * vec2(123.34, 456.21));
    p += dot(p, p + 45.32);
    return fract(p.x * p.y);
  }

  float valueNoise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    float a = hash21(i);
    float b = hash21(i + vec2(1.0, 0.0));
    float c = hash21(i + vec2(0.0, 1.0));
    float d = hash21(i + vec2(1.0, 1.0));
    return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
  }

  float fbm(vec2 p, int octaves) {
    float value = 0.0;
    float amplitude = 0.55;
    for (int i = 0; i < 5; i++) {
      if (i >= octaves) break;
      value += amplitude * valueNoise(p);
      p = p * 2.03 + vec2(13.7, 7.9);
      amplitude *= 0.5;
    }
    return value;
  }

  // 域扭曲后的云密度：两次低频噪声把团块推成卷曲状，比纯 FBM 更像真实云
  float cloudDensity(vec2 p, int octaves, bool warp) {
    vec2 w = vec2(0.0);
    if (warp) {
      w = vec2(
        fbm(p * 0.55 + vec2(3.1, 1.3), 2),
        fbm(p * 0.55 + vec2(8.7, 4.9), 2)
      ) - 0.5;
    }
    return fbm(p + w * 1.7, octaves);
  }

  void main() {
    vec3 dir = normalize(vWorldPosition - cameraPosition);
    vec3 sunDir = normalize(uSunDir);
    float sunDot = max(dot(dir, sunDir), 0.0);
    float up = clamp(dir.y, 0.0, 1.0);

    // 天空：天顶深蓝 → 地平线暖奶油，加一层贴地的柔光带抹平天地接缝
    vec3 sky = mix(uHorizon, uTop, pow(up, 0.62));
    sky = mix(sky, uHorizon * 0.99, exp(-up * 6.5) * 0.5);
    sky += uSunColor * pow(sunDot, 8.0) * 0.18;
    sky += uSunColor * pow(sunDot, 900.0) * 1.25;

    int octaves = uCloudQuality < 0.5 ? 2 : (uCloudQuality < 1.5 ? 3 : 4);
    bool warp = uCloudQuality >= 0.5;
    float silver = pow(sunDot, 4.0);
    // 云的明暗必须和天空拉开：阴影侧偏冷灰蓝、受光侧接近纯白，
    // 否则云和天空亮度接近，在画面里直接「消失」（之前看不到云的原因）
    vec3 cloudLit = mix(vec3(1.04, 1.03, 0.99), uSunColor, 0.22);
    vec3 cloudShadow = mix(vec3(0.40, 0.46, 0.60), uHorizon * 0.66, 0.35);

    vec3 color = sky;

    // ---- 高空云层：与 y=110 的平面求交，缓慢漂移 ----
    if (dir.y > 0.004) {
      float t = (110.0 - cameraPosition.y) / max(dir.y, 0.02);
      vec2 p = cameraPosition.xz + dir.xz * t;
      vec2 wind = vec2(uTime * 0.011, uTime * 0.0045);
      vec2 coords = p * 0.017 + wind;
      float density = cloudDensity(coords, octaves, warp);
      float mask = smoothstep(uCloudCover, uCloudCover + 0.10, density);
      // 朝太阳方向偏移采样一次：密度差就是云团的自阴影，是最省体积感的一步
      float ahead = cloudDensity(coords + normalize(uSunDir.xz) * 0.22, 2, false);
      float lit = clamp(1.0 - (ahead - density) * 3.0, 0.0, 1.0);
      vec3 cloudColor = mix(cloudShadow, cloudLit, lit * 0.85 + silver * 0.35);
      cloudColor += uSunColor * silver * (1.0 - density) * 0.9;
      // 云底压暗，顶部提亮，读起来有厚度而不是一块灰斑
      cloudColor *= 0.84 + density * 0.3;
      float horizonFade = smoothstep(0.0, 0.05, dir.y);
      color = mix(color, cloudColor, mask * horizonFade * 0.96);
    }

    // ---- 低空碎云：更快的漂移，贴着地平线飘过，保证平视也能看见云 ----
    if (uCloudQuality >= 0.5 && dir.y > 0.004) {
      float t2 = (52.0 - cameraPosition.y) / max(dir.y, 0.04);
      vec2 p2 = cameraPosition.xz + dir.xz * t2;
      vec2 wind2 = vec2(uTime * 0.028, uTime * 0.013);
      vec2 coords2 = p2 * 0.042 + wind2;
      float d2 = cloudDensity(coords2, 3, true);
      float m2 = smoothstep(uCloudCover + 0.06, uCloudCover + 0.24, d2);
      // 只保留地平线上方一段，接近天顶处淡出，避免「糊上一层」
      m2 *= smoothstep(0.005, 0.06, dir.y) * (1.0 - smoothstep(0.26, 0.55, dir.y));
      vec3 c2 = mix(cloudShadow * 1.12, cloudLit, 0.42 + silver * 0.4);
      color = mix(color, c2, m2 * 0.55);
    }

    // 地平线雾带：与 fog 颜色一致，天地衔接不再有硬边
    // 过渡带压得很窄：太宽会把整条低空云带一起洗成地平线色
    color = mix(uHorizon, color, smoothstep(-0.03, 0.075, dir.y));
    gl_FragColor = vec4(color, 1.0);
    // 天空也走与场景一致的 tone mapping + 输出色彩空间，
    // 否则手写 shader 会偏暗偏灰，和雾/地面永远对不上（廉价感的根源之一）
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

const DAY_CYCLE_SECONDS = 480;
const RAIN_COUNT = 420;
const SUN_COLOR_HIGH = new THREE.Color("#fff6dc");
const SUN_COLOR_LOW = new THREE.Color("#ffc07a");
const HORIZON_DAY = new THREE.Color("#ffe6c4");
const HORIZON_WARM = new THREE.Color("#ffcf9e");
const TOP_DAY = new THREE.Color("#5c99d6");
const TOP_WARM = new THREE.Color("#8f9ecb");

function smoothstep(edge0: number, edge1: number, value: number): number {
  const t = Math.max(0, Math.min(1, (value - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

function Atmosphere({
  shadows,
  shadowMapSize,
  quality,
}: {
  shadows: boolean;
  shadowMapSize: number;
  quality: QualityTier;
}) {
  const dirRef = useRef<THREE.DirectionalLight>(null);
  const hemiRef = useRef<THREE.HemisphereLight>(null);
  const ambientRef = useRef<THREE.AmbientLight>(null);
  const skyRef = useRef<THREE.ShaderMaterial>(null);
  /** 天空穹顶：每帧跟随相机，避免玩家移动到边界时穹顶被裁剪出现硬边 */
  const skyMeshRef = useRef<THREE.Mesh>(null);
  const rainRef = useRef<THREE.Points>(null);
  const camera = useThree((state) => state.camera);
  const scene = useThree((state) => state.scene);
  /** 阴影焦点：跟随本地镜头，把有限的分辨率集中在玩家周围 */
  const shadowTarget = useMemo(() => new THREE.Object3D(), []);

  const skyUniforms = useMemo(
    () => ({
      uTop: { value: TOP_DAY.clone() },
      uHorizon: { value: HORIZON_DAY.clone() },
      uSunColor: { value: SUN_COLOR_HIGH.clone() },
      uSunDir: { value: new THREE.Vector3(-0.45, 0.7, 0.35).normalize() },
      uTime: { value: 0 },
      uCloudQuality: { value: 1 },
      uCloudCover: { value: 0.56 },
    }),
    [],
  );

  // 画质档位控制云层噪声倍频：低=2、中=3、高=4
  useEffect(() => {
    const uniforms = skyRef.current?.uniforms;
    if (!uniforms) return;
    uniforms.uCloudQuality!.value =
      quality === "high" ? 2 : quality === "medium" ? 1 : 0;
    // 云量阈值取在噪声均值之上：低于这个值整片天空会糊成一层灰，
    // 高于它才有清晰的云块轮廓与留蓝的间隙
    uniforms.uCloudCover!.value = quality === "low" ? 0.62 : 0.56;
  }, [quality]);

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
    // 温馨明亮的常昼：太阳强度在 0.64～1.0 之间缓慢呼吸，不再出现昏暗黄昏
    const sun = 0.82 + 0.18 * Math.sin(phase * Math.PI * 2 - Math.PI / 2);
    // 天气只保留偶发细雨，避免整体变暗（最高 22% 强度）
    const rainIntensity =
      smoothstep(
        0.8,
        0.98,
        0.5 + 0.5 * Math.sin(phase * Math.PI * 2 * 3 + 1.2),
      ) * 0.22;

    const dirX = -26 + Math.sin(phase * Math.PI * 2) * 10;
    const dirY = 44 + sun * 8;
    const dirZ = 16 + Math.cos(phase * Math.PI * 2) * 10;
    if (dirRef.current) {
      dirRef.current.intensity = (2.1 + sun * 0.9) * (1 - rainIntensity * 0.3);
      dirRef.current.color.copy(SUN_COLOR_LOW).lerp(SUN_COLOR_HIGH, sun);
      // 阴影相机跟随镜头（2m 对齐避免边缘闪烁），同样 40m 视锥下分辨率提升约 2.25 倍
      const focusX = Math.round(camera.position.x / 2) * 2;
      const focusZ = Math.round(camera.position.z / 2) * 2;
      shadowTarget.position.set(focusX, 0, focusZ);
      shadowTarget.updateMatrixWorld();
      dirRef.current.target = shadowTarget;
      dirRef.current.position.set(focusX + dirX, dirY, focusZ + dirZ);
    }
    if (hemiRef.current) {
      hemiRef.current.intensity = 0.62 + sun * 0.28;
      tint.copy(HORIZON_WARM).lerp(HORIZON_DAY, sun);
      hemiRef.current.color.copy(tint);
    }
    if (ambientRef.current) {
      ambientRef.current.intensity = 0.3 + sun * 0.14;
    }

    horizon.copy(HORIZON_WARM).lerp(HORIZON_DAY, sun);
    if (skyRef.current) {
      const uniforms = skyRef.current.uniforms;
      (uniforms.uTop!.value as THREE.Color).copy(TOP_WARM).lerp(TOP_DAY, sun);
      (uniforms.uHorizon!.value as THREE.Color).copy(horizon);
      (uniforms.uSunColor!.value as THREE.Color)
        .copy(SUN_COLOR_LOW)
        .lerp(SUN_COLOR_HIGH, sun);
      // 天空太阳方向与主光方向一致，云层银边与投影阴影同源
      (uniforms.uSunDir!.value as THREE.Vector3)
        .set(dirX, dirY, dirZ)
        .normalize();
      uniforms.uTime!.value = performance.now() / 1000;
    }
    if (skyMeshRef.current) {
      skyMeshRef.current.position.copy(camera.position);
    }

    if (scene.fog instanceof THREE.Fog) {
      scene.fog.color.copy(horizon);
      scene.fog.far = 220 - rainIntensity * 50;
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
      <hemisphereLight ref={hemiRef} args={["#ffe9c8", "#7a6a4f", 0.9]} />
      <ambientLight ref={ambientRef} intensity={0.42} />
      {/* 反向暖色补光：柔化背光面，避免阴影死黑显得廉价 */}
      <directionalLight position={[28, 20, -24]} intensity={0.42} color="#ffd9b0" />
      <primitive object={shadowTarget} />
      <directionalLight
        ref={dirRef}
        castShadow={shadows}
        target={shadowTarget}
        position={[-24, 44, 18]}
        intensity={2.6}
        color="#fff3d6"
        shadow-mapSize={[shadowMapSize, shadowMapSize]}
        shadow-camera-left={-40}
        shadow-camera-right={40}
        shadow-camera-top={40}
        shadow-camera-bottom={-40}
        shadow-camera-near={1}
        shadow-camera-far={150}
        shadow-bias={-0.0002}
        shadow-normalBias={0.03}
      />
      {/* 天空穹顶：跟随相机的渐变 + 双层程序化云，不参与雾 */}
      <mesh ref={skyMeshRef} renderOrder={-2} frustumCulled={false}>
        <sphereGeometry args={[190, 24, 16]} />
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
      {/* 云层已并入天空 shader：单 draw call、无贴图、支持太阳银边 */}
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
/* StaticBatcher — 静态场景合批                                              */
/* 建筑/道具/广场是上千个独立 Mesh（还各自有材质实例），每个 Mesh 在主 pass  */
/* 和阴影 pass 各画一次。这里把「材质参数 + 阴影标记 + 顶点属性结构」相同的   */
/* 静态 Mesh 烘焙成少量合并网格，draw call 可降一个数量级。                   */
/* ========================================================================= */

const SOLID_MODEL_FILES = TOWN_SQUARE.world.buildings
  .map((building) => building.model)
  .filter((file): file is string => typeof file === "string" && file.length > 0);

/** 角色 GLB：与静态资产一起预加载，减少首帧空角色/换模型。 */
const CHARACTER_MODEL_FILES = ["/models/guard-cartoon.glb", "/models/boss-robot.glb"] as const;

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

function materialSignature(material: THREE.Material): string {
  const m = material as THREE.MeshStandardMaterial;
  return [
    material.type,
    m.color?.getHexString() ?? "-",
    m.map?.uuid ?? "-",
    m.alphaMap?.uuid ?? "-",
    m.normalMap?.uuid ?? "-",
    m.emissive?.getHexString() ?? "-",
    m.emissiveIntensity ?? "-",
    m.roughness ?? "-",
    m.metalness ?? "-",
    m.opacity,
    material.transparent ? 1 : 0,
    material.alphaTest,
    material.side,
    material.depthWrite ? 1 : 0,
    material.depthTest ? 1 : 0,
    material.blending,
    material.toneMapped ? 1 : 0,
    m.flatShading ? 1 : 0,
    m.vertexColors ? 1 : 0,
  ].join("|");
}

interface MergeBucket {
  material: THREE.Material;
  castShadow: boolean;
  receiveShadow: boolean;
  meshes: THREE.Mesh[];
}

/** 合并 group 下所有静态 Mesh；返回新建的合并网格与被隐藏的原始网格。 */
function mergeStaticMeshes(group: THREE.Group): { merged: THREE.Mesh[]; hidden: THREE.Mesh[] } {
  group.updateMatrixWorld(true);
  const buckets = new Map<string, MergeBucket>();

  const walk = (object: THREE.Object3D) => {
    const mesh = object as THREE.Mesh & { isInstancedMesh?: boolean };
    if (mesh.isMesh && !mesh.isInstancedMesh && mesh.visible && !mesh.userData.noMerge) {
      const material = mesh.material;
      const geometry = mesh.geometry;
      if (
        geometry &&
        !Array.isArray(material) &&
        material.type !== "ShaderMaterial" &&
        material.type !== "RawShaderMaterial" &&
        !geometry.morphAttributes.position &&
        !geometry.attributes.skinIndex
      ) {
        const attrs = Object.keys(geometry.attributes)
          .sort()
          .map((name) => `${name}${geometry.attributes[name]!.itemSize}`)
          .join(",");
        const key = `${materialSignature(material)}|${mesh.castShadow ? 1 : 0}${mesh.receiveShadow ? 1 : 0}|${attrs}`;
        const bucket = buckets.get(key);
        if (bucket) {
          bucket.meshes.push(mesh);
        } else {
          buckets.set(key, {
            material,
            castShadow: mesh.castShadow,
            receiveShadow: mesh.receiveShadow,
            meshes: [mesh],
          });
        }
      }
    }
    for (const child of object.children) walk(child);
  };
  walk(group);

  const merged: THREE.Mesh[] = [];
  const hidden: THREE.Mesh[] = [];
  for (const bucket of buckets.values()) {
    if (bucket.meshes.length < 2) continue; // 单个网格没有合批收益
    const geometries: THREE.BufferGeometry[] = [];
    for (const mesh of bucket.meshes) {
      // 统一转非索引，保证 mergeGeometries 的属性布局一致
      const source = mesh.geometry.index ? mesh.geometry.toNonIndexed() : mesh.geometry.clone();
      source.applyMatrix4(mesh.matrixWorld);
      geometries.push(source);
    }
    const geometry = mergeGeometries(geometries, false);
    for (const source of geometries) source.dispose();
    if (!geometry) continue;

    const mesh = new THREE.Mesh(geometry, bucket.material);
    mesh.castShadow = bucket.castShadow;
    mesh.receiveShadow = bucket.receiveShadow;
    mesh.matrixAutoUpdate = false;
    merged.push(mesh);
    for (const original of bucket.meshes) {
      original.visible = false;
      hidden.push(original);
    }
  }
  return { merged, hidden };
}

function StaticBatcher({ target }: { target: React.MutableRefObject<THREE.Group | null> }) {
  const gl = useThree((state) => state.gl);

  useEffect(() => {
    let cancelled = false;
    let mergedMeshes: THREE.Mesh[] = [];
    let hiddenMeshes: THREE.Mesh[] = [];

    const run = async () => {
      // 等所有 GLB 落进场景再合并：否则会先合并程序化占位，模型后到就叠两份
      await preloadAllModels([...SOLID_MODEL_FILES, ...CHARACTER_MODEL_FILES]);
      if (cancelled) return;
      await nextFrame();
      await nextFrame();
      if (cancelled) return;
      const group = target.current;
      if (!group) return;
      const result = mergeStaticMeshes(group);
      mergedMeshes = result.merged;
      hiddenMeshes = result.hidden;
      if (mergedMeshes.length > 0) {
        group.add(...mergedMeshes);
        gl.shadowMap.needsUpdate = true;
      }
    };
    void run();

    return () => {
      cancelled = true;
      const group = target.current;
      for (const mesh of mergedMeshes) {
        group?.remove(mesh);
        mesh.geometry.dispose();
      }
      for (const mesh of hiddenMeshes) mesh.visible = true;
      mergedMeshes = [];
      hiddenMeshes = [];
    };
  }, [gl, target]);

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
  /** 平滑 FOV 当前值 */
  const fovRef = useRef(getSettings().fov);
  /** Boss 第三人称相机当前位置 / 是否已初始化 */
  const bossCamPosRef = useRef(new THREE.Vector3());
  const bossCamInitRef = useRef(false);
  const bossOrbitYawRef = useRef<number | null>(null);
  /** Boss 镜头臂当前展开比例（1 = 完全展开），贴墙时用于抬高仰角 */
  const bossBoomRef = useRef(1);
  const cameraTargetRef = useRef(new THREE.Vector3());
  const lastStompIdRef = useRef(0);
  const lastBreathIdRef = useRef(0);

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
    // 本地 Boss 施法时给一次短促震屏，强化技能重量感（守卫仍由命中事件驱动）
    if (sid.stomp && sid.stomp.id !== lastStompIdRef.current) {
      lastStompIdRef.current = sid.stomp.id;
      if (isBoss) {
        shakeRef.current.intensity = 0.3;
        shakeRef.current.time = performance.now();
      }
    }
    if (sid.breath && sid.breath.id !== lastBreathIdRef.current) {
      lastBreathIdRef.current = sid.breath.id;
      if (isBoss) {
        shakeRef.current.intensity = Math.max(shakeRef.current.intensity, 0.2);
        shakeRef.current.time = performance.now();
      }
    }
    const speed = isBoss ? MOVEMENT.BOSS_SPEED_MPS : MOVEMENT.GUARD_SPEED_MPS;
    const radius = isBoss ? MOVEMENT.BOSS_RADIUS_M : MOVEMENT.GUARD_RADIUS_M;
    const solidBoxes = isBoss ? BOSS_WORLD_SOLIDS : WORLD_SOLIDS;

    // 与服务端 identically：异常重叠时先推出，防止卡在模型里无法移动。
    if (isBlockedAt(st.pos.x, st.pos.z, radius, st.pos.y, solidBoxes)) {
      const fixed = depenetrateCircle(
        st.pos.x,
        st.pos.z,
        radius,
        solidBoxes,
        st.pos.y,
      );
      st.pos.x = clampAxis(fixed.x, radius, WORLD_HALF_WIDTH);
      st.pos.z = clampAxis(fixed.z, radius, WORLD_HALF_DEPTH);
      st.velX = 0;
      st.velZ = 0;
    }

    // =====================================================================
    // 客户端预测 —— 与服务端 applyInput + tick 逐字一致：
    //   move = forward*f + right*s（方向归一化在 accelerateHorizontal 内完成）
    //   forward = { x: -sin(yaw), z: -cos(yaw) } / right = { x: cos(yaw), z: -sin(yaw) }
    //   Sprint 仅对守卫生效（服务端 tick 的 sprinting 判定带 !isBoss）
    //   水平速度走 CS 风格「地面摩擦 + 加速度 / 空中保留动量」模型，
    //   先算 X 再算 Z，每步都过 isBlockedAt —— 与服务端 resolve 顺序完全一致
    // =====================================================================
    const yaw = look.current.yaw;
    const f = Number(keys.has("KeyW")) - Number(keys.has("KeyS"));
    const s = Number(keys.has("KeyD")) - Number(keys.has("KeyA"));
    const sprinting =
      !isBoss && (keys.has("ShiftLeft") || keys.has("ShiftRight"));
    const sprint = sprinting ? MOVEMENT.SPRINT_MULTIPLIER : 1;

    const wishX = -Math.sin(yaw) * f + Math.cos(yaw) * s;
    const wishZ = -Math.cos(yaw) * f - Math.sin(yaw) * s;
    const moveLen = Math.hypot(wishX, wishZ);
    const inputActive = moveLen > 0.01;

    let wasMoving = st.moving;
    st.moving = inputActive;

    if (localActor.hp > 0) {
      const vel = accelerateHorizontal(
        { x: st.velX, z: st.velZ },
        { x: wishX, z: wishZ },
        speed * sprint,
        st.grounded,
        dt,
      );
      const desiredX = st.pos.x + vel.x * dt;
      const desiredZ = st.pos.z + vel.z * dt;
      const nextX = clampAxis(desiredX, radius, WORLD_HALF_WIDTH);
      const nextZ = clampAxis(desiredZ, radius, WORLD_HALF_DEPTH);
      // 与服务端共用 resolvePlanarMove：轴向滑动 + 绕角辅助，避免贴箱子角卡死。
      const move = resolvePlanarMove(
        st.pos.x,
        st.pos.z,
        nextX - st.pos.x,
        nextZ - st.pos.z,
        (candidateX, candidateZ) =>
          isBlockedAt(candidateX, candidateZ, radius, st.pos.y, solidBoxes),
      );
      if (move.hitX || nextX !== desiredX) vel.x = 0;
      if (move.hitZ || nextZ !== desiredZ) vel.z = 0;
      st.pos.x = move.x;
      st.pos.z = move.z;
      st.velX = vel.x;
      st.velZ = vel.z;
    } else {
      st.velX = 0;
      st.velZ = 0;
    }

    // ---------- 跳跃 + walkable 顶面站立 ----------
    // 与服务端 stepVertical 逐字一致：跳跃边沿、重力、落地、走出边缘下落。
    // 注意：落地参考只能来自本地的支撑面检测（0 平面 + walkable 顶面），
    // 不能用快照里的 y——快照滞后一个往返，下落时服务端还停在半空，
    // 拿它当"地面"会让角色在下降瞬间吸附到半空，表现为"瞬间卡着落地"。
    const JUMP_VY = MOVEMENT.JUMP_SPEED_MPS;
    const JUMP_GRAVITY = MOVEMENT.GRAVITY_MPS2;
    const STAND_TOL = MOVEMENT.STAND_TOLERANCE_M;

    const spaceNow = keys.has("Space");
    if (spaceNow && !st.prevSpace && st.grounded && localActor.hp > 0) {
      st.velY = JUMP_VY;
      st.grounded = false;
      gameAudio.jump();
    }
    st.prevSpace = spaceNow;

    // 站在地面：脚下失去支撑（走出屋顶/箱顶边缘）时开始下落，与服务端同款判定
    if (st.grounded) {
      const supported =
        st.pos.y <= 1e-4 ||
        findStandableTopY(
          st.pos.x, st.pos.z,
          st.pos.y - STAND_TOL,
          st.pos.y + STAND_TOL,
        ) !== null;
      if (!supported) {
        st.grounded = false;
        st.velY = 0;
      }
    }

    if (!st.grounded) {
      st.velY -= JUMP_GRAVITY * dt;
      const prevY = st.pos.y;
      const nextY = prevY + st.velY * dt;
      if (st.velY > 0) {
        st.pos.y = nextY;
      } else {
        // 下落：检测本帧是否穿过某块顶面（带宽防穿透）。
        // 上限带 STAND_TOL：水平碰撞允许脚底在顶面 12cm 内进入 footprint，
        // 落地判定必须同样宽容，否则会掉进道具内部被卡住。
        const landedTop = findStandableTopY(
          st.pos.x, st.pos.z,
          nextY - 0.05,
          prevY + STAND_TOL + 1e-3,
        );
        let landed = false;
        if (nextY <= 0) {
          st.pos.y = 0;
          landed = true;
        } else if (landedTop !== null && nextY <= landedTop) {
          st.pos.y = landedTop;
          landed = true;
        } else {
          st.pos.y = nextY;
        }
        if (landed) {
          if (st.velY < LAND_SOUND_MIN_VY) gameAudio.land();
          st.velY = 0;
          st.grounded = true;
        }
      }
    } else {
      // 地面状态：仅当客户端自己没踩到支撑面、而服务端 y 恰好落在某个支撑面
      // （0 平面/顶面）上时才兜底对齐；快照滞后的半空 y 和双方各自踩到不同
      // 顶面的分歧都不参与，避免把跳跃轨迹拉断或凭空抬落。
      const clientOnSurface =
        st.pos.y <= 1e-4 ||
        findStandableTopY(st.pos.x, st.pos.z, st.pos.y - 1e-3, st.pos.y + 1e-3) !== null;
      const serverY = localActor.position.y;
      const serverOnSurface =
        serverY <= 1e-4 ||
        findStandableTopY(
          localActor.position.x, localActor.position.z,
          serverY - 1e-3,
          serverY + 1e-3,
        ) !== null;
      if (!clientOnSurface && serverOnSurface && Math.abs(st.pos.y - serverY) > 0.01) {
        st.pos.y = serverY;
      }
    }

    // =====================================================================
    // 服务端校正 —— 业界标准的 "stop-state correction"：
    //
    // - **移动中（inputActive=true）**：完全不校正。客户端预测自由前进，
    //   服务端始终落后一个快照往返（~0.33m @5m/s），这是预测的本意。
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
      // 大偏差 → 直接对齐（撞墙/传送/击退/复活），Y 也以服务端为准
      st.pos.x = localActor.position.x;
      st.pos.z = localActor.position.z;
      st.pos.y = localActor.position.y;
      st.velX = 0;
      st.velZ = 0;
      st.velY = 0;
      st.grounded = true;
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
    // 植被交互：把脚下位置与水平速度交给植被 shader（草被推开 + 拖尾），
    // 每帧只写一个普通对象，不触发 React 更新。
    VEGETATION_STATE.x = st.pos.x;
    VEGETATION_STATE.z = st.pos.z;
    VEGETATION_STATE.vx = st.velX;
    VEGETATION_STATE.vz = st.velZ;
    VEGETATION_STATE.strength = isBoss ? 1.9 : 1;
    const ads = !!look.current.ads;
    const isSprinting = !isBoss && sprinting;
    const sprintVisual = isSprinting && !ads ? 1 : 0;
    sprintBlendRef.current += (sprintVisual - sprintBlendRef.current) * (1 - Math.exp(-6 * dt));
    const sprintBob = sprintBlendRef.current;
    // 用实际水平速度驱动 bob/脚步：松开方向键后会随摩擦滑行一小段，不会“人停了腿还在走”
    const planarSpeed = Math.hypot(st.velX, st.velZ);
    const bobActive = planarSpeed > 0.6 && st.grounded && !ads;
    if (bobActive) {
      const bobSpeed = BOB_SPEED_WALK + (BOB_SPEED_SPRINT - BOB_SPEED_WALK) * sprintBob;
      const prevPhase = bobPhaseRef.current;
      bobPhaseRef.current += bobSpeed * dt * Math.PI * 2;
      // 每跨过 2π（一个完整步幅 = 一次落脚）触发一次脚步，频率即 bob Hz
      if (Math.floor(prevPhase / (Math.PI * 2)) !== Math.floor(bobPhaseRef.current / (Math.PI * 2))) {
        gameAudio.footstep(isSprinting);
      }
    }
    bobWeightRef.current += ((bobActive ? 1 : 0) - bobWeightRef.current) * (1 - Math.exp(-10 * dt));
    const bobHeight = BOB_HEIGHT_WALK + (BOB_HEIGHT_SPRINT - BOB_HEIGHT_WALK) * sprintBob;
    const bobLateral = BOB_LATERAL_WALK + (BOB_LATERAL_SPRINT - BOB_LATERAL_WALK) * sprintBob;
    const bobY = Math.sin(bobPhaseRef.current) * bobHeight * bobWeightRef.current;
    const bobX = Math.cos(bobPhaseRef.current) * bobLateral * bobWeightRef.current;

    // 后坐只作用于武器视图模型（FirstPersonWeapon），不改变相机朝向。
    // 这样「准心 = 相机前向 = 服务端弹道方向」始终一致，不会出现看着准心却打偏。

    // =====================================================================
    // 8) FOV 动态插值 —— ADS 缩小 / Sprint 扩 / 基准值来自玩家设置
    // =====================================================================
    const settings = getSettings();
    // Boss 移动时轻微扩 FOV + 拉远镜头，强化巨兽的位移体量感
    const bossSpeedFov = isBoss ? Math.min(3, planarSpeed * 0.55) : 0;
    const baseFov = isBoss
      ? settings.fov + BOSS_CAM_FOV_BONUS + bossSpeedFov
      : ads
        ? settings.fov * ADS_FOV_SCALE
        : isSprinting
          ? settings.fov + SPRINT_FOV_ADD
          : settings.fov;
    const fovLerp = isBoss ? 6 : ads ? ADS_FOV_LERP : isSprinting ? SPRINT_FOV_LERP : 8;
    fovRef.current += (baseFov - fovRef.current) * (1 - Math.exp(-fovLerp * dt));
    const persp = camera as THREE.PerspectiveCamera;
    persp.fov = fovRef.current;
    persp.updateProjectionMatrix();

    // =====================================================================
    // 9) 第一人称相机 —— 眼位 + Walk Bob + 震屏
    //    准心 = 相机前向 = 服务端弹道方向，三者严格同源。
    // =====================================================================
    const aimYaw = look.current.yaw;
    const aimPitch = look.current.pitch;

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

    if (isBoss) {
      // ===================================================================
      // 10) Boss 第三人称相机 —— 贴近越肩：轨道球坐标 + 镜头臂球体采样
      // ===================================================================
      const bossPitch = THREE.MathUtils.clamp(aimPitch, -0.95, 0.8);
      const pivotX = st.pos.x;
      const pivotY = st.pos.y + BOSS_CAM_PIVOT_HEIGHT;
      const pivotZ = st.pos.z;
      // 轨道偏航平滑：略慢于鼠标，保留巨兽的重量感但不拖手
      if (bossOrbitYawRef.current === null) {
        bossOrbitYawRef.current = aimYaw;
      } else {
        let orbitDiff = aimYaw - bossOrbitYawRef.current;
        while (orbitDiff > Math.PI) orbitDiff -= Math.PI * 2;
        while (orbitDiff < -Math.PI) orbitDiff += Math.PI * 2;
        bossOrbitYawRef.current += orbitDiff * (1 - Math.exp(-26 * dt));
      }
      const orbitYaw = bossOrbitYawRef.current;
      const backX = Math.sin(orbitYaw);
      const backZ = Math.cos(orbitYaw);
      const rightX = Math.cos(orbitYaw);
      const rightZ = -Math.sin(orbitYaw);

      // 上一帧被建筑压缩的比例：压缩时抬高仰角，变成从上方俯视而不是贴墙
      const compression = 1 - bossBoomRef.current;
      const elevation = THREE.MathUtils.clamp(
        BOSS_CAM_BASE_ELEVATION - bossPitch * 0.62 + compression * 0.32,
        -0.2,
        0.68,
      );
      const orbitDistance =
        BOSS_CAM_DISTANCE + Math.min(0.8, planarSpeed * 0.14) + compression * 0.6;
      const horizontal = Math.cos(elevation) * orbitDistance;
      let armX = backX * horizontal + rightX * BOSS_CAM_SHOULDER;
      let armY = Math.sin(elevation) * orbitDistance;
      let armZ = backZ * horizontal + rightZ * BOSS_CAM_SHOULDER;

      // 沿镜头臂做球体采样：命中建筑就停在上一段安全位置
      let safeT = sampleCameraArm(pivotX, pivotY, pivotZ, armX, armY, armZ);
      // 退路：贴墙时抬成更陡的俯视臂（跨过矮墙/屋檐），取两者中更展开的一个
      if (safeT < 0.62) {
        const liftElevation = Math.min(1.05, elevation + 0.6);
        const liftHorizontal = Math.cos(liftElevation) * orbitDistance;
        const liftX = backX * liftHorizontal + rightX * BOSS_CAM_SHOULDER;
        const liftY = Math.sin(liftElevation) * orbitDistance;
        const liftZ = backZ * liftHorizontal + rightZ * BOSS_CAM_SHOULDER;
        const liftT = sampleCameraArm(pivotX, pivotY, pivotZ, liftX, liftY, liftZ);
        if (liftT > safeT) {
          armX = liftX;
          armY = liftY;
          armZ = liftZ;
          safeT = liftT;
        }
      }
      // 收镜快、回拉慢，避免在遮挡边缘来回「呼吸」
      const boomLerp = safeT < bossBoomRef.current ? 26 : BOSS_CAM_RECOVER_LERP;
      bossBoomRef.current += (safeT - bossBoomRef.current) * (1 - Math.exp(-boomLerp * dt));
      if (bossBoomRef.current > safeT) bossBoomRef.current = safeT;

      const targetX = pivotX + armX * bossBoomRef.current;
      const targetY = pivotY + armY * bossBoomRef.current;
      const targetZ = pivotZ + armZ * bossBoomRef.current;
      if (!bossCamInitRef.current) {
        bossCamPosRef.current.set(targetX, targetY, targetZ);
        bossCamInitRef.current = true;
      } else {
        bossCamPosRef.current.lerp(
          cameraTargetRef.current.set(targetX, targetY, targetZ),
          1 - Math.exp(-BOSS_CAM_LERP * dt),
        );
        // 偏航变化仍可能让平滑后的位置切进墙角：兜底贴回安全点
        if (
          isCameraBlocked(
            bossCamPosRef.current.x,
            bossCamPosRef.current.y,
            bossCamPosRef.current.z,
            BOSS_CAM_RADIUS,
          )
        ) {
          bossCamPosRef.current.set(targetX, targetY, targetZ);
        }
      }
      // 步态起伏：只做巨兽体量反馈，不改变瞄准方向
      const strideBob = Math.sin(bobPhaseRef.current * 0.62) * 0.075 * bobWeightRef.current;
      camera.position.copy(bossCamPosRef.current);
      camera.position.y += strideBob;
      // 视线沿 Boss 的瞄准方向，准心与技能方向同源
      const dirX = -Math.sin(aimYaw) * Math.cos(aimPitch);
      const dirY = Math.sin(aimPitch);
      const dirZ = -Math.cos(aimYaw) * Math.cos(aimPitch);
      cameraTargetRef.current.set(
        camera.position.x + dirX * 30,
        camera.position.y + dirY * 30,
        camera.position.z + dirZ * 30,
      );
      camera.lookAt(cameraTargetRef.current);
      // 轻微侧倾：只做体量反馈，不干扰瞄准
      camera.rotateZ(Math.sin(bobPhaseRef.current * 0.62) * 0.006 * bobWeightRef.current);
      camera.translateX(shakeOffset.x + bobX * 0.35);
      camera.translateY(shakeOffset.y);
      if (camera.position.y < 1.2) camera.position.y = 1.2;
    } else {
      bossCamInitRef.current = false;
      bossOrbitYawRef.current = null;
      bossBoomRef.current = 1;
      camera.position.set(st.pos.x, st.pos.y + EYE_HEIGHT + bobY, st.pos.z);
      // YXZ：先偏航再俯仰，roll 只做后坐的轻微侧倾
      camera.rotation.set(aimPitch, aimYaw, 0, "YXZ");
      // Bob / 震屏在相机局部坐标里叠加，抬头/低头时不会跑偏
      camera.translateX(bobX + shakeOffset.x);
      camera.translateY(shakeOffset.y);
    }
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
    // Boss 没有枪械视图模型；第一人称只保留准心与技能 HUD。
    const localIsBoss = sid.room?.bossId === sid.localPlayerId;
    if (!actor || actor.hp <= 0 || localIsBoss) {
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
/* PropMesh — 场景道具（保留）                                                  */
/* ========================================================================= */

function PropMesh({
  kind,
  position,
  scale = 1,
  yaw = 0,
  variant = 0,
}: {
  kind: string;
  position: Vec3;
  scale?: number;
  yaw?: number;
  /** 道具序号：给同类模型不同朝向/尺寸，避免一排复制品 */
  variant?: number;
}) {
  // 清单里登记了真实模型就用 GLB，否则（没登记/没加载完/加载失败）回退程序化几何
  const model = usePropModel(kind, variant);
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
        new UnrealBloomPass(new THREE.Vector2(size.width, size.height), 0.26, 0.7, 1.15),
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
        cooldownUntil.current = now + 6000;
      } else if (auto) {
        onAutoDowngrade();
        cooldownUntil.current = now + 6000;
      }
    } else if (highWindows.current >= 12) {
      // 连续 12 秒稳定高帧才升分辨率，并进入 8 秒冷却：
      // 避免在 60FPS 边缘来回缩放（分辨率反复重建会带来周期性卡顿/闪烁）。
      highWindows.current = 0;
      const current = gl.getPixelRatio();
      if (current < budgetCap - 0.05) {
        apply(Math.min(budgetCap, current + dprStep));
        cooldownUntil.current = now + 8000;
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
