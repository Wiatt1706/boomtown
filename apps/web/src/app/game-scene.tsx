"use client";

import { Canvas, useFrame } from "@react-three/fiber";
import { useEffect, useMemo, useRef, type ReactNode } from "react";
import * as THREE from "three";
import type { ActorSnapshot, RoomSnapshot, Vec3 } from "@boomtown/shared";
import { MOVEMENT, PROTOCOL } from "@boomtown/shared";
import { TOWN_SQUARE } from "@boomtown/world";
import type { LookState } from "./game-network";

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
const CAMERA_HEIGHT = 2.6;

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
  actors: ActorSnapshot[];
  room: RoomSnapshot | null;
  localPlayerId: string;
  look: LookRef;
  keys: Set<string>;
  shots: ShotTracerState[];
  stomp: StompWarningState | null;
  breath: BreathWarningState | null;
  hits: HitSparkState[];
  serverNow: number;
}

/** 快照历史：存两帧远端快照做线性插值 */
interface SnapshotFrame {
  actors: Map<string, ActorSnapshot>;
  receivedAt: number;
  serverTimeMs: number;
}

/** 命中停顿共享 ref：所有 useFrame 在 frozenUntil 之前早 return */
interface HitstopRef {
  current: {
    intensity: number;
    time: number;
    frozenUntil: number;
    lastHitCount: number;
  };
}

export function GameScene({
  actors,
  room,
  localPlayerId,
  look,
  keys,
  shots,
  stomp,
  breath,
  hits,
  serverNow,
}: GameSceneProps) {
  const localActor = actors.find((actor) => actor.playerId === localPlayerId);
  const bossActor = room?.bossId
    ? actors.find((actor) => actor.playerId === room.bossId)
    : undefined;

  // ---------- 快照历史 ref（远端插值）----------
  const snapHistory = useRef<SnapshotFrame[]>([]);
  const actorsMap = useMemo(() => {
    const map = new Map<string, ActorSnapshot>();
    for (const actor of actors) map.set(actor.playerId, actor);
    return map;
  }, [actors]);
  // 只有 serverNow 变化时才 push 新帧（避免 React 重渲染反复 push）
  const lastPushedServerTime = useRef(0);
  useEffect(() => {
    if (serverNow <= 0 || serverNow === lastPushedServerTime.current) return;
    lastPushedServerTime.current = serverNow;
    snapHistory.current.push({
      actors: actorsMap,
      receivedAt: performance.now(),
      serverTimeMs: serverNow,
    });
    if (snapHistory.current.length > 4) snapHistory.current.shift();
  }, [serverNow, actorsMap]);

  // ---------- 震屏 + hitstop ref ----------
  const shakeRef = useRef({
    intensity: 0,
    time: 0,
    frozenUntil: 0,
    lastHitCount: 0,
  });
  useEffect(() => {
    if (hits.length === 0) return;
    if (hits.length > shakeRef.current.lastHitCount) {
      shakeRef.current.intensity = 0.45;
      shakeRef.current.time = performance.now();
      shakeRef.current.frozenUntil = performance.now() + 55;
    }
    shakeRef.current.lastHitCount = hits.length;
  }, [hits.length]);

  // ---------- 单一真值：本地角色的运动学状态（位置+速度+跳跃）----------
  // 经验：对速度做低通滤波（desiredVel → curVel），而不是对位移硬拉；
  // 否则每帧被校正 1/3 误差，视觉上就是一卡卡的。
  interface LocalMotionState {
    pos: THREE.Vector3;
    /** XZ 平面速度向量 */
    velXZ: THREE.Vector3;
    /** 跳跃竖直速度（向上为正） */
    velY: number;
    grounded: boolean;
    /** 上次收到的服务端快照位置，用于 soft 校正 */
    lastServerPos: THREE.Vector3;
    /** Space 边沿触发：只在按下瞬间跳一次 */
    prevSpace: boolean;
  }
  const localStateRef = useRef<LocalMotionState>({
    pos: new THREE.Vector3(),
    velXZ: new THREE.Vector3(),
    velY: 0,
    grounded: true,
    lastServerPos: new THREE.Vector3(),
    prevSpace: false,
  });
  const localStateInited = useRef(false);
  useEffect(() => {
    if (!localActor) return;
    if (!localStateInited.current) {
      localStateRef.current.pos.set(localActor.position.x, localActor.position.y, localActor.position.z);
      localStateRef.current.lastServerPos.copy(localStateRef.current.pos);
      localStateInited.current = true;
    }
  }, [localActor?.playerId]);

  // ---------- 低血量 vignette 强度 ----------
  const vignetteAlpha = useMemo(() => {
    if (!localActor || localActor.maxHp <= 0) return 0;
    const ratio = localActor.hp / localActor.maxHp;
    // HP 低于 70% 才开始出现，降到 0 时 vignette 强度 0.55
    return Math.max(0, (0.7 - ratio) / 0.7) * 0.55;
  }, [localActor?.hp, localActor?.maxHp]);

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
        <CameraRig
          actor={localActor}
          look={look}
          keys={keys}
          isBoss={localActor?.playerId === room?.bossId}
          shakeRef={shakeRef}
          localState={localStateRef}
        />
        <mesh receiveShadow rotation={[-Math.PI / 2, 0, 0]} position={[0, -0.03, 0]}>
          <planeGeometry args={[TOWN_SQUARE.world.area.width, TOWN_SQUARE.world.area.depth]} />
          <meshStandardMaterial
            color={TOWN_SQUARE.world.terrain.baseColor}
            roughness={0.92}
          />
        </mesh>
        {/* 广场地砖 */}
        <mesh rotation={[-Math.PI / 2, 0, 0]} position={[0, 0.01, 0]} receiveShadow>
          <circleGeometry args={[12, 64]} />
          <meshStandardMaterial color="#cbb488" roughness={0.95} />
        </mesh>
        {/* 外围石板路 */}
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
        {actors.map((actor) => {
          const player = room?.players.find((candidate) => candidate.id === actor.playerId);
          return (
            <ActorMesh
              key={actor.playerId}
              actor={actor}
              role={player?.role ?? "guard"}
              isLocal={actor.playerId === localPlayerId}
              connected={player?.connection === "connected"}
              look={look}
              keys={keys}
              isLocalBoss={actor.playerId === room?.bossId && actor.playerId === localPlayerId}
              snapHistory={snapHistory}
              hitstopRef={shakeRef}
              localState={actor.playerId === localPlayerId ? localStateRef : null}
            />
          );
        })}
        {shots.map((shot) => (
          <ShotTracer key={shot.id} from={shot.from} to={shot.to} hitstopRef={shakeRef} />
        ))}
        {stomp && bossActor && (
          <StompWarning
            key={stomp.id}
            position={bossActor.position}
            startedAt={stomp.startedAt}
            durationMs={stomp.durationMs}
            hitstopRef={shakeRef}
          />
        )}
        {breath && <BreathEffect key={breath.id} state={breath} hitstopRef={shakeRef} />}
        {hits.map((hit) => (
          <HitSpark
            key={hit.id}
            position={hit.position}
            receivedAt={hit.receivedAt}
            hitstopRef={shakeRef}
          />
        ))}
      </Canvas>
      {/* 低血量 vignette 红屏 —— 用 CSS overlay 而非后处理，轻量 */}
      <div
        className="vignette-overlay"
        style={{ opacity: vignetteAlpha }}
        aria-hidden="true"
      />
    </div>
  );
}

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
/* ========================================================================= */

function CameraRig({
  actor,
  look,
  keys,
  isBoss,
  shakeRef,
  localState,
}: {
  actor: ActorSnapshot | undefined;
  look: LookRef;
  keys: Set<string>;
  isBoss: boolean;
  shakeRef: HitstopRef;
  localState: React.MutableRefObject<{
    pos: THREE.Vector3;
    velXZ: THREE.Vector3;
    velY: number;
    grounded: boolean;
    lastServerPos: THREE.Vector3;
    prevSpace: boolean;
  }>;
}) {
  const focus = useMemo(() => new THREE.Vector3(), []);
  const forward = useMemo(() => new THREE.Vector3(), []);
  const desired = useMemo(() => new THREE.Vector3(), []);
  const shakeOffset = useMemo(() => new THREE.Vector3(), []);
  const desiredVel = useMemo(() => new THREE.Vector3(), []);
  const initialized = useRef(false);

  const speed = isBoss ? MOVEMENT.BOSS_SPEED_MPS : MOVEMENT.GUARD_SPEED_MPS;

  useFrame(({ camera }, deltaRaw) => {
    if (!actor) return;
    if (performance.now() < shakeRef.current.frozenUntil) return;
    const dt = Math.min(deltaRaw, 0.05);
    const st = localState.current;

    // ---------- 1) 输入 → desiredVel（目标速度）----------
    if (actor.hp > 0) {
      const yaw = look.current.yaw;
      const f = Number(keys.has("KeyW")) - Number(keys.has("KeyS"));
      const s = Number(keys.has("KeyD")) - Number(keys.has("KeyA"));
      const sprint = (keys.has("ShiftLeft") || keys.has("ShiftRight")) ? MOVEMENT.SPRINT_MULTIPLIER : 1;
      // 世界坐标：yaw=0 朝 +Z（服务端约定）
      // 前向 = (sin(yaw), 0, cos(yaw))，右向 = (cos(yaw), 0, -sin(yaw))
      desiredVel.set(
        Math.sin(yaw) * f + Math.cos(yaw) * s,
        0,
        Math.cos(yaw) * f - Math.sin(yaw) * s,
      ).multiplyScalar(speed * sprint);
    } else {
      desiredVel.set(0, 0, 0);
    }

    // ---------- 2) 速度低通（desiredVel → curVel），加减速更丝滑 ----------
    // k=10 → 60fps 时每帧 lerp 1/6 误差，30fps 时 lerp 1/2 误差
    const velLerpK = 1 - Math.exp(-10 * dt);
    st.velXZ.x += (desiredVel.x - st.velXZ.x) * velLerpK;
    st.velXZ.z += (desiredVel.z - st.velXZ.z) * velLerpK;

    // ---------- 3) 跳跃（Space 边沿触发）----------
    const spaceNow = keys.has("Space");
    if (spaceNow && !st.prevSpace && st.grounded && actor.hp > 0) {
      st.velY = 6;
      st.grounded = false;
    }
    st.prevSpace = spaceNow;
    if (!st.grounded) {
      st.velY -= 18 * dt;
      st.pos.y += st.velY * dt;
      if (st.pos.y <= actor.position.y) {
        st.pos.y = actor.position.y;
        st.velY = 0;
        st.grounded = true;
      }
    } else {
      st.pos.y = actor.position.y;
    }

    // ---------- 4) 位置积分 ----------
    st.pos.x += st.velXZ.x * dt;
    st.pos.z += st.velXZ.z * dt;

    // ---------- 5) 服务端校正：对速度软收敛 ----------
    if (st.lastServerPos.distanceToSquared(actor.position) > 0.0001) {
      const dx = actor.position.x - st.pos.x;
      const dz = actor.position.z - st.pos.z;
      const dist = Math.hypot(dx, dz);
      if (dist > 0.5) {
        st.pos.x = actor.position.x;
        st.pos.z = actor.position.z;
        st.velXZ.set(0, 0, 0);
      } else if (dist > 0.04) {
        const rttEstimate = 0.12;
        const targetVelX = dx / rttEstimate;
        const targetVelZ = dz / rttEstimate;
        const corrK = 1 - Math.exp(-6 * dt);
        st.velXZ.x += (targetVelX - st.velXZ.x) * corrK;
        st.velXZ.z += (targetVelZ - st.velXZ.z) * corrK;
      }
      st.lastServerPos.copy(actor.position);
    }

    // ---------- 6) 相机跟随 st.pos（唯一真值）----------
    const predictedYaw = look.current.yaw;
    forward.set(
      -Math.sin(predictedYaw) * Math.cos(look.current.pitch),
      Math.sin(look.current.pitch),
      -Math.cos(predictedYaw) * Math.cos(look.current.pitch),
    );
    focus.set(st.pos.x, 1.9 + (st.grounded ? 0 : Math.max(0, st.pos.y - actor.position.y)), st.pos.z);
    // 相机位置在角色后方（朝 -yaw 方向偏移）
    desired.set(
      focus.x + Math.sin(predictedYaw) * CAMERA_DISTANCE,
      focus.y + CAMERA_HEIGHT,
      focus.z + Math.cos(predictedYaw) * CAMERA_DISTANCE,
    );

    // ---------- 7) 震屏 ----------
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

    // ---------- 8) 相机插值（指数平滑，dt-aware）----------
    const target = desired.add(shakeOffset);
    if (initialized.current) {
      camera.position.lerp(target, 1 - Math.exp(-12 * dt));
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
    if (performance.now() < hitstopRef.current.frozenUntil) return;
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
    if (performance.now() < hitstopRef.current.frozenUntil) return;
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
    if (performance.now() < hitstopRef.current.frozenUntil) return;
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
    if (performance.now() < hitstopRef.current.frozenUntil) return;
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
    if (performance.now() < hitstopRef.current.frozenUntil) return;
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
