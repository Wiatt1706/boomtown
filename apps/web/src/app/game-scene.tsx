"use client";

import { Canvas, useFrame, useThree } from "@react-three/fiber";
import * as React from "react";
import { useEffect, useMemo, useRef, type ReactNode } from "react";
import * as THREE from "three";
import { EffectComposer } from "three/examples/jsm/postprocessing/EffectComposer.js";
import { RenderPass } from "three/examples/jsm/postprocessing/RenderPass.js";
import { UnrealBloomPass } from "three/examples/jsm/postprocessing/UnrealBloomPass.js";
import type { ActorSnapshot, RoomSnapshot, Vec3 } from "@boomtown/shared";
import { MOVEMENT, PROTOCOL } from "@boomtown/shared";
import { TOWN_SQUARE } from "@boomtown/world";
import type { LookState } from "./game-network";
import { gameAudio } from "./audio";

const BUILDINGS = TOWN_SQUARE.world.buildings.map((building) => {
  const xs = building.footprint.points.map(([x]) => x);
  const zs = building.footprint.points.map(([, z]) => z);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minZ = Math.min(...zs);
  const maxZ = Math.max(...zs);
  return {
    id: building.id,
    x: (minX + maxX) / 2,
    z: (minZ + maxZ) / 2,
    width: maxX - minX,
    depth: maxZ - minZ,
    height: building.levels * building.floorHeight,
    style: building.style,
  };
});

const CAMERA_DISTANCE = 8.5;
const CAMERA_DISTANCE_ADS = 4.2;
const CAMERA_HEIGHT = 2.6;
const BASE_FOV = 70;
const SPRINT_FOV = 82;
const ADS_FOV = 45;
/** Walk Bob 参数 */
const BOB_SPEED_WALK = 10;      // Hz（走路 bob 频率）
const BOB_SPEED_SPRINT = 14;   // Hz（冲刺更快的 bob 频率）
const BOB_HEIGHT_WALK = 0.05;  // 走路上下摆（米）
const BOB_HEIGHT_SPRINT = 0.09;// 冲刺上下摆
const BOB_LATERAL_WALK = 0.025;// 走路左右摆
const BOB_LATERAL_SPRINT = 0.05;
/** View Kick + Recovery（RCS 经典手感） */
const KICK_PITCH_PER_SHOT = 0.012;  // 每次射击视角上抬弧度
const KICK_RECOVERY_RATE = 22;      // 指数衰减速率（rad/s）
/** ADS 过渡速率 */
const ADS_FOV_LERP = 14;
const ADS_DIST_LERP = 12;
const SPRINT_FOV_LERP = 10;

const WORLD_HALF_WIDTH = TOWN_SQUARE.world.area.width / 2;
const WORLD_HALF_DEPTH = TOWN_SQUARE.world.area.depth / 2;

/**
 * 客户端预测的碰撞判定，与服务端 actor-manager.isBlocked 逐字一致：
 * 世界边界 + 建筑 AABB。客户端预测必须做同样的阻挡，
 * 否则贴墙时本地位置会穿进建筑、偏差持续累积、被服务端反复拽回。
 */
function isBlockedAt(x: number, z: number, radius: number): boolean {
  if (
    x - radius < -WORLD_HALF_WIDTH ||
    x + radius > WORLD_HALF_WIDTH ||
    z - radius < -WORLD_HALF_DEPTH ||
    z + radius > WORLD_HALF_DEPTH
  ) {
    return true;
  }
  return BUILDINGS.some(
    (b) =>
      x + radius > b.x - b.width / 2 &&
      x - radius < b.x + b.width / 2 &&
      z + radius > b.z - b.depth / 2 &&
      z - radius < b.z + b.depth / 2,
  );
}

function clampAxis(value: number, radius: number, halfSize: number): number {
  return Math.max(-halfSize + radius, Math.min(halfSize - radius, value));
}

/**
 * 客户端预测与服务端速度、碰撞完全一致。正常移动时两者偏差恒定在
 * 「一个快照往返」的量级（15Hz ≈ 66ms，6m/s 下 ≈ 0.4m），这是预测的本意。
 * 只有撞墙卡死 / 传送 / 击退 / 复活这种大偏差才一次性对齐，避免穿模。
 * 小偏差通过 stop-state correction 在停止时平滑落定。
 */
const SEPARATION_SNAP_M = 3.0;

interface LookRef {
  current: LookState;
}

export interface ShotTracerState {
  id: number;
  from: Vec3;
  to: Vec3;
  /** 客户端接收时间（performance.now），仅用于过期清理 */
  receivedAt: number;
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
    /** 本地角色最近一次换弹按键时间戳（驱动换弹动画） */
    reloadAt: number;
  }>;
  look: LookRef;
  keys: Set<string>;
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

// React.memo：props 引用永远稳定 → GameScene 永不 re-render
export const GameScene = React.memo(function GameScene({ sceneStateRef, look, keys }: GameSceneProps) {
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
  });

  return (
    <div className="game-scene" aria-label="小镇三维游戏场景">
      <Canvas
        dpr={[1, 1.5]}
        gl={{ antialias: true, powerPreference: "high-performance" }}
        camera={{ position: [0, 72, 58], fov: 55, near: 0.1, far: 250 }}
        onCreated={({ camera, gl }) => {
          camera.lookAt(0, 0, 0);
          gl.toneMapping = THREE.ACESFilmicToneMapping;
          gl.outputColorSpace = THREE.SRGBColorSpace;
          gl.shadowMap.enabled = true;
          gl.shadowMap.type = THREE.PCFSoftShadowMap;
        }}
        shadows
      >
        <color attach="background" args={["#c9e5ee"]} />
        <fog attach="fog" args={["#c9e5ee", 100, 200]} />
        <PostFX />
        <hemisphereLight args={["#ffe7c4", "#546e53", 0.7]} />
        <ambientLight intensity={0.6} />
        <directionalLight
          castShadow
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
        {/* 全静态 JSX：props 引用稳定，React.memo 后永不 re-render */}
        <CameraRig sceneStateRef={sceneStateRef} look={look} keys={keys} shakeRef={shakeRef} localStateRef={localStateRef} />
        <mesh receiveShadow rotation={[-Math.PI / 2, 0, 0]} position={[0, -0.03, 0]}>
          <planeGeometry args={[TOWN_SQUARE.world.area.width, TOWN_SQUARE.world.area.depth]} />
          <meshStandardMaterial color={TOWN_SQUARE.world.terrain.baseColor} roughness={0.92} />
        </mesh>
        <mesh rotation={[-Math.PI / 2, 0, 0]} position={[0, 0.01, 0]} receiveShadow>
          <circleGeometry args={[12, 64]} />
          <meshStandardMaterial color="#cbb488" roughness={0.95} />
        </mesh>
        <mesh rotation={[-Math.PI / 2, 0, 0]} position={[0, 0.015, 0]} receiveShadow>
          <ringGeometry args={[12, 14, 64]} />
          <meshStandardMaterial color="#a89270" roughness={1} />
        </mesh>
        {BUILDINGS.map((building) => (
          <Building key={building.id} data={building} />
        ))}
        {TOWN_SQUARE.world.props.map((prop, index) => (
          <PropMesh key={`${prop.kind}-${index}`} kind={prop.kind} position={prop.position} />
        ))}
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
        />
      </Canvas>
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

function Building({ data }: { data: (typeof BUILDINGS)[number] }) {
  const color = data.style === "shop" ? "#e8a17d" : "#8fb6b1";
  const roofColor = data.style === "shop" ? "#c46e50" : "#5d7f7a";
  const windowColor = "#f7ecc9";

  const windows: ReactNode[] = [];
  // 正面窗户（x+ 面，沿 z 方向均匀分布）
  const winCount = Math.max(2, Math.floor(data.width / 2.2));
  for (let i = 0; i < winCount; i += 1) {
    const wx = -data.width / 2 + 1.1 + (i * (data.width - 2.2)) / Math.max(1, winCount - 1);
    // 上两层每层一个窗
    for (let level = 1; level < Math.max(1, data.height / 3); level += 1) {
      windows.push(
        <mesh
          key={`fx-${i}-${level}`}
          position={[wx, level * 3 - 1.2, data.depth / 2 + 0.02]}
          rotation={[0, 0, 0]}
        >
          <planeGeometry args={[0.9, 1.2]} />
          <meshStandardMaterial color={windowColor} emissive="#c9b86b" emissiveIntensity={0.25} />
        </mesh>,
      );
      windows.push(
        <mesh
          key={`bx-${i}-${level}`}
          position={[wx, level * 3 - 1.2, -data.depth / 2 - 0.02]}
          rotation={[0, Math.PI, 0]}
        >
          <planeGeometry args={[0.9, 1.2]} />
          <meshStandardMaterial color={windowColor} emissive="#c9b86b" emissiveIntensity={0.15} />
        </mesh>,
      );
    }
  }

  return (
    <group position={[data.x, 0, data.z]}>
      {/* 主体 */}
      <mesh castShadow receiveShadow position={[0, data.height / 2, 0]}>
        <boxGeometry args={[data.width, data.height, data.depth]} />
        <meshStandardMaterial color={color} roughness={0.82} />
      </mesh>
      {/* 主体描边（卡通风格） */}
      <lineSegments position={[0, data.height / 2, 0]}>
        <edgesGeometry
          args={[new THREE.BoxGeometry(data.width + 0.02, data.height + 0.02, data.depth + 0.02)]}
        />
        <lineBasicMaterial color="#2a2a2a" transparent opacity={0.85} />
      </lineSegments>
      {/* 屋顶 */}
      <mesh castShadow position={[0, data.height + 0.25, 0]}>
        <boxGeometry args={[data.width + 0.6, 0.5, data.depth + 0.6]} />
        <meshStandardMaterial color={roofColor} roughness={0.85} />
      </mesh>
      {/* 屋顶描边 */}
      <lineSegments position={[0, data.height + 0.25, 0]}>
        <edgesGeometry
          args={[
            new THREE.BoxGeometry(data.width + 0.62, 0.52, data.depth + 0.62),
          ]}
        />
        <lineBasicMaterial color="#1a1a1a" transparent opacity={0.9} />
      </lineSegments>
      {/* 窗户 */}
      {data.height >= 3 && windows}
    </group>
  );
}

/* ========================================================================= */
/* CameraRig — 第三人称跟随 + 本地输入预测 + 震屏                              */
/* 从 sceneStateRef.current 读数据，永不 re-render                              */
/* ========================================================================= */

function CameraRig({
  sceneStateRef,
  look,
  keys,
  shakeRef,
  localStateRef,
}: {
  sceneStateRef: React.MutableRefObject<GameSceneProps["sceneStateRef"]["current"]>;
  look: LookRef;
  keys: Set<string>;
  shakeRef: React.MutableRefObject<HitstopRef["current"]>;
  localStateRef: React.MutableRefObject<LocalMotionState>;
}) {
  const focus = useMemo(() => new THREE.Vector3(), []);
  const forward = useMemo(() => new THREE.Vector3(), []);
  const desired = useMemo(() => new THREE.Vector3(), []);
  const shakeOffset = useMemo(() => new THREE.Vector3(), []);
  const initialized = useRef(false);
  /** Walk Bob 相位，随时间累加，仅移动时推进 */
  const bobPhaseRef = useRef(0);
  /** 射击后坐力：视角瞬时上抬，然后以阻尼回落 */
  const kickPitchRef = useRef(0);
  /** 上一帧 firing 状态 —— 边沿触发 kick */
  const lastFiringRef = useRef(false);
  /** 平滑 FOV 当前值 */
  const fovRef = useRef(BASE_FOV);
  /** 平滑相机距离当前值 */
  const distRef = useRef(CAMERA_DISTANCE);
  /** 上一帧 shake intensity —— 边沿触发 view kick */
  const lastShakeRef = useRef(0);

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
      st.pos.x = isBlockedAt(nextX, st.pos.z, radius) ? st.pos.x : nextX;
      st.pos.z = isBlockedAt(st.pos.x, nextZ, radius) ? st.pos.z : nextZ;
    }

    // ---------- 跳跃（Space 边沿触发，仅本地表现层）----------
    const spaceNow = keys.has("Space");
    if (spaceNow && !st.prevSpace && st.grounded && localActor.hp > 0) {
      st.velY = 6;
      st.grounded = false;
    }
    st.prevSpace = spaceNow;
    if (!st.grounded) {
      st.velY -= 18 * dt;
      st.pos.y += st.velY * dt;
      if (st.pos.y <= localActor.position.y) {
        st.pos.y = localActor.position.y;
        st.velY = 0;
        st.grounded = true;
      }
    } else {
      st.pos.y = localActor.position.y;
    }

    // =====================================================================
    // 服务端校正 —— 业界标准的 "stop-state correction"：
    //
    // - **移动中（inputActive=true）**：完全不校正。客户端预测自由前进，
    //   服务端始终落后一个快照往返（~0.4m @6m/s），这是预测的本意。
    //   每帧拉一次是"一抽一抽"的根因。
    //
    // - **从 moving → !moving 的边沿**：启动一次 ~200ms 的 lerp 落定，
    //   把客户端位置平滑收敛到服务端权威位置。落定期间再次按键则取消。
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
    } else if (inputActive) {
      // 移动中 → 自由预测，不触发任何校正。中途按键取消正在进行的落定。
      st.snapStartAt = 0;
    } else if (wasMoving && !st.moving && st.snapStartAt === 0 && sdist > 0.01) {
      // 从 moving 变停止 → 启动一次 200ms 落定
      st.snapStartAt = performance.now();
      st.snapFrom.copy(st.pos);
      st.snapTarget.set(localActor.position.x, st.pos.y, localActor.position.z);
    } else if (st.snapStartAt > 0) {
      // 落定进行中：按进度 lerp
      const elapsed = performance.now() - st.snapStartAt;
      const t = Math.min(1, elapsed / 200);
      st.pos.x = st.snapFrom.x + (st.snapTarget.x - st.snapFrom.x) * t;
      st.pos.z = st.snapFrom.z + (st.snapTarget.z - st.snapFrom.z) * t;
      if (t >= 1) st.snapStartAt = 0;
    }

    // =====================================================================
    // 6) Walk Bob —— 走路/冲刺时相机做正弦上下 + 左右摆动，角色"活起来"
    // =====================================================================
    const ads = !!look.current.ads;
    const isSprinting = !isBoss && sprinting;
    const bobActive = inputActive && st.grounded && !ads;
    if (bobActive) {
      const bobSpeed = isSprinting ? BOB_SPEED_SPRINT : BOB_SPEED_WALK;
      const prevPhase = bobPhaseRef.current;
      bobPhaseRef.current += bobSpeed * dt * Math.PI * 2;
      // 每跨过 π 的整数倍（一步落地）触发一次脚步
      if (Math.floor(prevPhase / Math.PI) !== Math.floor(bobPhaseRef.current / Math.PI)) {
        gameAudio.footstep(isSprinting);
      }
    } else {
      // 不移动时缓慢衰减到 0，让 stop→move 过渡自然
      bobPhaseRef.current *= Math.exp(-3 * dt);
    }
    const bobHeight = isSprinting ? BOB_HEIGHT_SPRINT : BOB_HEIGHT_WALK;
    const bobLateral = isSprinting ? BOB_LATERAL_SPRINT : BOB_LATERAL_WALK;
    const bobY = Math.sin(bobPhaseRef.current) * bobHeight;
    const bobX = Math.cos(bobPhaseRef.current * 2) * bobLateral;

    // =====================================================================
    // 7) View Kick + Recovery —— 射击时视角瞬时上抬 + 指数阻尼回落
    //    边沿触发（shake intensity 从 0 跳到正值），给 RCS 经典打击感
    // =====================================================================
    const curShake = shakeRef.current.intensity;
    if (curShake > 0 && lastShakeRef.current === 0) {
      kickPitchRef.current += KICK_PITCH_PER_SHOT * (curShake / 0.45);
    }
    lastShakeRef.current = curShake;
    // Recovery：指数衰减回到 0
    kickPitchRef.current *= Math.exp(-KICK_RECOVERY_RATE * dt);

    // =====================================================================
    // 8) FOV 动态插值 —— ADS 缩小 / Sprint 扩 / 基准 70°
    // =====================================================================
    const baseFov = ads ? ADS_FOV : (isSprinting ? SPRINT_FOV : BASE_FOV);
    const fovLerp = ads ? ADS_FOV_LERP : (isSprinting ? SPRINT_FOV_LERP : 8);
    fovRef.current += (baseFov - fovRef.current) * (1 - Math.exp(-fovLerp * dt));
    const persp = camera as THREE.PerspectiveCamera;
    persp.fov = fovRef.current;
    persp.updateProjectionMatrix();

    // =====================================================================
    // 9) 相机跟随 —— ADS 拉近 + Walk Bob 叠加 + 震屏 + lerp 插值
    // =====================================================================
    const predictedYaw = look.current.yaw;
    const desiredDist = ads ? CAMERA_DISTANCE_ADS : CAMERA_DISTANCE;
    // 距离也做平滑过渡，ADS/解除 ADS 不会硬切
    distRef.current += (desiredDist - distRef.current) * (1 - Math.exp(-ADS_DIST_LERP * dt));

    forward.set(
      -Math.sin(predictedYaw) * Math.cos(look.current.pitch + kickPitchRef.current),
      Math.sin(look.current.pitch + kickPitchRef.current),
      -Math.cos(predictedYaw) * Math.cos(look.current.pitch + kickPitchRef.current),
    );
    focus.set(st.pos.x, 1.9 + (st.grounded ? 0 : Math.max(0, st.pos.y - localActor.position.y)), st.pos.z);
    // Walk Bob 叠加到相机挂点（相对 focus 的 x/y 偏移）
    desired.set(
      focus.x + Math.sin(predictedYaw) * distRef.current + bobX,
      focus.y + CAMERA_HEIGHT + bobY,
      focus.z + Math.cos(predictedYaw) * distRef.current,
    );

    // ---------- 震屏 ----------
    const shakeAge = (performance.now() - shakeRef.current.time) / 1000;
    if (shakeAge < 0.35 && shakeRef.current.intensity > 0) {
      const falloff = Math.exp(-shakeAge * 10);
      shakeOffset.set(
        (Math.random() - 0.5) * shakeRef.current.intensity * falloff * 0.6,
        (Math.random() - 0.5) * shakeRef.current.intensity * falloff * 0.4,
        (Math.random() - 0.5) * shakeRef.current.intensity * falloff * 0.6,
      );
    } else {
      shakeOffset.set(0, 0, 0);
    }

    // ---------- 相机插值（指数平滑，dt-aware）----------
    // ADS 时相机更"紧"——lerp 系数提高到 10，让瞄准响应更快
    const lerpRate = ads ? 10 : 5;
    const target = desired.add(shakeOffset);
    if (initialized.current) {
      camera.position.lerp(target, 1 - Math.exp(-lerpRate * dt));
    } else {
      camera.position.copy(target);
      initialized.current = true;
    }
    camera.lookAt(focus.addScaledVector(forward, 10));
  });

  return null;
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

function PropMesh({ kind, position }: { kind: string; position: Vec3 }) {
  return (
    <group position={[position.x, position.y, position.z]}>
      {kind === "fountain" && (
        <>
          <mesh castShadow receiveShadow position={[0, 0.35, 0]}>
            <cylinderGeometry args={[2.1, 2.4, 0.7, 24]} />
            <meshStandardMaterial color="#c9c1ae" roughness={0.9} />
          </mesh>
          <mesh position={[0, 0.62, 0]}>
            <cylinderGeometry args={[1.8, 1.8, 0.24, 24]} />
            <meshStandardMaterial color="#7fc3d6" roughness={0.25} metalness={0.1} />
          </mesh>
          <mesh castShadow position={[0, 1.25, 0]}>
            <cylinderGeometry args={[0.28, 0.4, 1.2, 12]} />
            <meshStandardMaterial color="#d8d1bf" roughness={0.8} />
          </mesh>
        </>
      )}
      {kind === "bench" && (
        <>
          <mesh castShadow receiveShadow position={[0, 0.45, 0]}>
            <boxGeometry args={[2.4, 0.16, 0.72]} />
            <meshStandardMaterial color="#b8835a" roughness={0.85} />
          </mesh>
          <mesh castShadow position={[0, 0.82, -0.3]}>
            <boxGeometry args={[2.4, 0.5, 0.12]} />
            <meshStandardMaterial color="#a5744d" roughness={0.85} />
          </mesh>
          <mesh position={[-1, 0.22, 0]}>
            <boxGeometry args={[0.16, 0.45, 0.6]} />
            <meshStandardMaterial color="#77604a" />
          </mesh>
          <mesh position={[1, 0.22, 0]}>
            <boxGeometry args={[0.16, 0.45, 0.6]} />
            <meshStandardMaterial color="#77604a" />
          </mesh>
        </>
      )}
      {kind === "crate" && (
        <mesh castShadow receiveShadow position={[0, 0.45, 0]}>
          <boxGeometry args={[0.9, 0.9, 0.9]} />
          <meshStandardMaterial color="#c99a63" roughness={0.9} />
        </mesh>
      )}
      {kind === "lamp" && (
        <>
          <mesh castShadow position={[0, 1.8, 0]}>
            <cylinderGeometry args={[0.09, 0.13, 3.6, 10]} />
            <meshStandardMaterial color="#4d5a5e" />
          </mesh>
          <mesh position={[0, 3.72, 0]}>
            <sphereGeometry args={[0.32, 12, 10]} />
            <meshStandardMaterial color="#ffe9a8" emissive="#ffcf6a" emissiveIntensity={1.1} />
          </mesh>
        </>
      )}
      {kind === "tree" && (
        <>
          <mesh castShadow position={[0, 1.1, 0]}>
            <cylinderGeometry args={[0.22, 0.32, 2.2, 10]} />
            <meshStandardMaterial color="#8a6544" roughness={0.95} />
          </mesh>
          <mesh castShadow position={[0, 2.9, 0]}>
            <sphereGeometry args={[1.35, 14, 12]} />
            <meshStandardMaterial color="#6faa63" roughness={0.9} />
          </mesh>
        </>
      )}
      {kind === "flowerbox" && (
        <>
          <mesh castShadow receiveShadow position={[0, 0.3, 0]}>
            <boxGeometry args={[1.6, 0.6, 0.6]} />
            <meshStandardMaterial color="#b98a62" roughness={0.9} />
          </mesh>
          <mesh position={[0, 0.68, 0]}>
            <sphereGeometry args={[0.42, 10, 8]} />
            <meshStandardMaterial color="#e7779b" roughness={0.8} />
          </mesh>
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
            <meshStandardMaterial color="#6e5c3a" roughness={0.9} />
          </mesh>
          <mesh position={[0, 1.4, 0]}>
            <boxGeometry args={[0.7, 0.06, 0.36]} />
            <meshStandardMaterial color="#8e7545" roughness={0.85} />
          </mesh>
        </group>
      )}
      {!["fountain", "bench", "crate", "lamp", "tree", "flowerbox", "ammoCrate", "weaponRack"].includes(
        kind,
      ) && (
        <mesh castShadow receiveShadow position={[0, 0.4, 0]}>
          <boxGeometry args={[1, 0.8, 1]} />
          <meshStandardMaterial color="#c2b79b" roughness={0.9} />
        </mesh>
      )}
    </group>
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
  /** 武器动画状态：后坐偏移、开火闪光剩余时间、换弹进度 */
  const weaponKickRef = useRef(0);
  const muzzleUntilRef = useRef(0);
  const reloadStartRef = useRef(0);
  const lastShotSeenRef = useRef(0);
  const lastReloadSeenRef = useRef(0);

  useFrame(() => {
    if (!group.current) return;
    const sid = sceneStateRef.current;
    const actor = pickActor(sid.actors, "player", slotIndex);

    if (!actor) {
      group.current.visible = false;
      return;
    }

    const isLocal = actor.playerId === sid.localPlayerId;
    group.current.visible = true;

    if (isLocal) {
      // 本地角色：从 localStateRef 拿位置（单一真值）
      group.current.position.copy(localStateRef.current.pos);
      group.current.rotation.y = look.current.yaw + MODEL_YAW_OFFSET;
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
        // 开火边沿：触发后坐 + 枪口闪光
        if (sid2.localShotAt !== lastShotSeenRef.current) {
          lastShotSeenRef.current = sid2.localShotAt;
          weaponKickRef.current = 1;
          muzzleUntilRef.current = performance.now() + 55;
        }
        // 换弹边沿：触发 ~650ms 的下沉旋转动画
        if (sid2.reloadAt !== lastReloadSeenRef.current) {
          lastReloadSeenRef.current = sid2.reloadAt;
          reloadStartRef.current = performance.now();
        }
      }

      // 换弹进度 0→1→0（前 40% 下沉，后 60% 回位）
      const reloadElapsed = performance.now() - reloadStartRef.current;
      const reloadActive = reloadStartRef.current > 0 && reloadElapsed < 650;
      let reloadSink = 0;
      let reloadRoll = 0;
      if (reloadActive) {
        const t = reloadElapsed / 650;
        // 先下后上，用正弦包络
        const envelope = Math.sin(Math.min(1, t) * Math.PI);
        reloadSink = envelope * 0.28;
        reloadRoll = envelope * 0.7;
      }

      // 后坐衰减（18/s 指数）
      weaponKickRef.current *= Math.exp(-18 * 0.016);
      const kick = weaponKickRef.current;

      weaponRef.current.position.set(
        -0.38,                 // 挂在角色右手侧
        1.02 - reloadSink,     // 胸口高度，换弹时下沉
        0.42 - kick * 0.12,    // 略微前伸，后坐时后移
      );
      weaponRef.current.rotation.set(
        -kick * 0.28,          // 后坐时枪口上扬
        -reloadRoll,           // 换弹时枪身侧翻
        0,
      );

      // 枪口闪光
      if (muzzleRef.current) {
        const firing = performance.now() < muzzleUntilRef.current;
        muzzleRef.current.visible = firing;
        if (firing) {
          const mat = muzzleRef.current.material as THREE.MeshBasicMaterial;
          mat.opacity = 0.55 + Math.random() * 0.45;
        }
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
        {/* 红点瞄具：底座 + 自发光镜片，远看能读出「这是把有瞄具的枪」 */}
        <mesh castShadow position={[0, 0.15, 0.02]}>
          <boxGeometry args={[0.07, 0.1, 0.11]} />
          <meshStandardMaterial color="#24282d" roughness={0.45} metalness={0.6} />
        </mesh>
        <mesh position={[0, 0.17, 0.075]}>
          <boxGeometry args={[0.05, 0.05, 0.012]} />
          <meshStandardMaterial
            color="#ff4a3d"
            emissive="#ff4a3d"
            emissiveIntensity={2.2}
            roughness={0.2}
          />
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
      </group>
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

function Effect(props: {
  sceneStateRef: React.MutableRefObject<GameSceneProps["sceneStateRef"]["current"]>;
  snapHistory: React.MutableRefObject<SnapshotFrame[]>;
  lastPushedServerTime: React.MutableRefObject<number>;
  shakeRef: React.MutableRefObject<HitstopRef["current"]>;
}) {
  const { sceneStateRef, snapHistory, lastPushedServerTime, shakeRef } = props;
  const effectsGroup = useRef<THREE.Group>(null);
  const shotObjectsRef = useRef<Map<number, THREE.Group>>(new Map());
  const hitObjectsRef = useRef<Map<number, THREE.Points>>(new Map());
  // 缓存上次 shots/hits 引用，避免每帧 new Set + map（GC 热点）
  const lastShotsRef = useRef<ShotTracerState[] | null>(null);
  const lastHitsRef = useRef<HitSparkState[] | null>(null);

  useFrame(() => {
    const sid = sceneStateRef.current;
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

    // ---------- 3) ShotTracer 动态创建/回收 ----------
    // 只在 shots 引用变化时才做 Set 分配 + diff，避免每帧 GC 压力
    const shotsChanged = sid.shots !== lastShotsRef.current;
    if (effectsGroup.current && shotsChanged) {
      lastShotsRef.current = sid.shots;
      const currentShotIds = new Set(sid.shots.map((s) => s.id));
      // 回收过期
      for (const [id, obj] of shotObjectsRef.current) {
        if (!currentShotIds.has(id)) {
          effectsGroup.current.remove(obj);
          shotObjectsRef.current.delete(id);
          obj.traverse((c) => {
            if ((c as THREE.Mesh).geometry) (c as THREE.Mesh).geometry.dispose();
            const m = (c as THREE.Mesh).material as THREE.Material | THREE.Material[] | undefined;
            if (Array.isArray(m)) m.forEach((mm) => mm.dispose());
            else if (m) m.dispose();
          });
        }
      }
      // 新建
      for (const shot of sid.shots) {
        if (shotObjectsRef.current.has(shot.id)) continue;
        const group = new THREE.Group();
        const pts = [
          new THREE.Vector3(shot.from.x, shot.from.y, shot.from.z),
          new THREE.Vector3(shot.to.x, shot.to.y, shot.to.z),
        ];
        const geoMain = new THREE.BufferGeometry().setFromPoints(pts);
        const geoGlow = new THREE.BufferGeometry().setFromPoints(pts);
        const lineMain = new THREE.Line(geoMain, new THREE.LineBasicMaterial({ color: "#fff4b8", transparent: true, opacity: 0.9 }));
        const lineGlow = new THREE.Line(geoGlow, new THREE.LineBasicMaterial({ color: "#ff8c4a", transparent: true, opacity: 0.35 }));
        const head = new THREE.Mesh(
          new THREE.SphereGeometry(0.12, 8, 6),
          new THREE.MeshBasicMaterial({ color: "#ffe98a", transparent: true, opacity: 1 }),
        );
        head.position.set(shot.to.x, shot.to.y, shot.to.z);
        const tail = new THREE.Mesh(
          new THREE.SphereGeometry(0.1, 8, 6),
          new THREE.MeshBasicMaterial({ color: "#ff8c4a", transparent: true, opacity: 0.6 }),
        );
        tail.position.set(shot.from.x, shot.from.y, shot.from.z);
        group.add(lineMain, lineGlow, head, tail);
        effectsGroup.current.add(group);
        shotObjectsRef.current.set(shot.id, group);
      }
    }

    // ---------- 4) HitSpark 动态创建/回收 ----------
    const hitsChanged = sid.hits !== lastHitsRef.current;
    if (effectsGroup.current && hitsChanged) {
      lastHitsRef.current = sid.hits;
      const currentHitIds = new Set(sid.hits.map((h) => h.id));
      for (const [id, obj] of hitObjectsRef.current) {
        if (!currentHitIds.has(id)) {
          effectsGroup.current.remove(obj);
          hitObjectsRef.current.delete(id);
          (obj as THREE.Object3D).traverse((c) => {
            if ((c as THREE.Mesh).geometry) (c as THREE.Mesh).geometry.dispose();
          });
        }
      }
      for (const hit of sid.hits) {
        if (hitObjectsRef.current.has(hit.id)) continue;
        const count = 16;
        const positions = new Float32Array(count * 3);
        const colors = new Float32Array(count * 3);
        const velocities = new Float32Array(count * 3);
        const palette = [new THREE.Color("#ffe98a"), new THREE.Color("#ff8c4a"), new THREE.Color("#ffffff")];
        for (let i = 0; i < count; i += 1) {
          const theta = Math.random() * Math.PI * 2;
          const phi = Math.acos(2 * Math.random() - 1);
          const speed = 2 + Math.random() * 3;
          positions[i * 3] = 0; positions[i * 3 + 1] = 0; positions[i * 3 + 2] = 0;
          velocities[i * 3] = Math.sin(phi) * Math.cos(theta) * speed;
          velocities[i * 3 + 1] = Math.cos(phi) * speed * 0.5 + 1.5;
          velocities[i * 3 + 2] = Math.sin(phi) * Math.sin(theta) * speed;
          const c = palette[Math.floor(Math.random() * palette.length)]!;
          colors[i * 3] = c.r; colors[i * 3 + 1] = c.g; colors[i * 3 + 2] = c.b;
        }
        const geo = new THREE.BufferGeometry();
        geo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
        geo.setAttribute("color", new THREE.BufferAttribute(colors, 3));
        geo.userData.velocities = velocities;
        const mat = new THREE.PointsMaterial({
          size: 0.28, vertexColors: true, transparent: true, opacity: 1, depthWrite: false, blending: THREE.AdditiveBlending,
        });
        const pts = new THREE.Points(geo, mat);
        pts.position.set(hit.position.x, hit.position.y, hit.position.z);
        effectsGroup.current.add(pts);
        hitObjectsRef.current.set(hit.id, pts);
      }
    }
  });

  return <group ref={effectsGroup} />;
}

/* ========================================================================= */
/* PostFX — 可选后处理：低强度 bloom，让枪口/命中/信号灯溢出光晕              */
/* 参考 3A 演示的 bloom 参数后大幅收敛（强度 0.25 / 半径 0.5 / 阈值 0.9）。    */
/*                                                                            */
/* 默认关闭。实测在无 GPU 加速环境（headless / 集显兜底）下，bloom 会把帧率     */
/* 从 57.8 打到 4.2，对操作流畅度是不可接受的损失，因此改为显式开启：           */
/*   ?fx=1   开启 bloom                                                       */
/*   ?fx=0 或默认  关闭                                                       */
/* 保留实现是为了在确认目标设备有充足 GPU 余量时可以按需启用。                 */
/* ========================================================================= */

const POSTFX_ENABLED =
  typeof window === "undefined"
    ? false
    : new URLSearchParams(window.location.search).get("fx") === "1";

function PostFX() {
  const gl = useThree((state) => state.gl);
  const scene = useThree((state) => state.scene);
  const camera = useThree((state) => state.camera);
  const size = useThree((state) => state.size);

  const composer = useMemo(() => {
    if (!POSTFX_ENABLED) return null;
    const instance = new EffectComposer(gl);
    instance.addPass(new RenderPass(scene, camera));
    const bloom = new UnrealBloomPass(
      new THREE.Vector2(size.width, size.height),
      0.25, // strength：只溢出最亮的像素
      0.5,  // radius
      0.9,  // threshold：高于 0.9 的亮度才参与
    );
    instance.addPass(bloom);
    return instance;
  }, [gl, scene, camera]);

  useEffect(() => {
    if (!composer) return;
    composer.setPixelRatio(Math.min(gl.getPixelRatio(), 1.5));
    composer.setSize(size.width, size.height);
  }, [composer, gl, size]);

  // priority 1 接管 R3F 的默认渲染，否则会被重复渲染一遍
  useFrame(() => {
    if (composer) composer.render();
  }, 1);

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
    let rafId = 0;
    let spread = 0;
    let lastShotAt = 0;

    const tick = () => {
      const sid = sceneStateRef.current;
      const ads = !!look.current.ads;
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
