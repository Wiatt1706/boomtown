import { useFrame, useThree } from "@react-three/fiber";
import * as React from "react";
import { useEffect, useRef } from "react";
import * as THREE from "three";
import type { ActorSnapshot, MissileSnapshot, Vec3 } from "@boomtown/shared";

import { weaponVisual } from "../weapons";
import { decalTexture } from "../procedural";
import type { SnapshotFrame } from "./characters";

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
  /** 是否由本地玩家开火造成（只对本地命中做震屏反馈） */
  local?: boolean;
}

/** 导弹爆炸的客户端表现（由 missile_detonated 事件驱动）。 */
export interface MissileBlastState {
  id: number;
  position: Vec3;
  receivedAt: number;
  intercepted: boolean;
}

/**
 * Effect 需要的场景状态（结构类型，与 game-scene 的 sceneStateRef 兼容）。
 * 只声明用到的字段，避免与主模块产生运行时依赖。
 */
interface EffectSceneState {
  actors: ActorSnapshot[];
  room: { bossId: string | null } | null;
  stomp: StompWarningState | null;
  breath: BreathWarningState | null;
  shots: ShotTracerState[];
  hits: HitSparkState[];
  missiles: MissileSnapshot[];
  blasts: MissileBlastState[];
  serverNow: number;
  localPlayerId: string;
  localShotAt: number;
}

/** 命中震屏共享 ref 的结构类型（与 game-scene 的 HitstopRef["current"] 一致）。 */
interface ShakeState {
  intensity: number;
  time: number;
  lastHitId: number;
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
const MISSILE_POOL_SIZE = 8;
const BLAST_POOL_SIZE = 6;
const SPARK_PARTICLES = 14;
const TRACER_LIFE_MS = 200;
const SPARK_LIFE_MS = 420;
const DECAL_LIFE_MS = 7000;
const SHELL_LIFE_MS = 1400;
const BLAST_LIFE_MS = 420;
/** 弹孔基础半径（米）：直径约 12cm，木质/金属略小，草地略大 */
const DECAL_GEOMETRY_RADIUS = 0.06;
const DECAL_SURFACE_SCALE: Record<string, number> = {
  concrete: 1,
  stone: 1,
  wood: 0.9,
  metal: 0.78,
  grass: 1.15,
  fabric: 0.9,
  plastic: 0.8,
};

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
}

interface ShellItem {
  mesh: THREE.Mesh;
  velocity: THREE.Vector3;
  spin: THREE.Vector3;
  startAt: number;
  active: boolean;
}

interface EffectPools {
  tracers: TracerItem[];
  sparks: SparkItem[];
  decals: DecalItem[];
  shells: ShellItem[];
  missiles: THREE.Mesh[];
  blasts: THREE.Mesh[];
}

/** 按材质配置命中火花：颜色、粒子大小、初速、锥形散开度 */
const SURFACE_SPARK: Record<
  string,
  { colors: THREE.Color[]; size: number; speed: number; spread: number }
> = {
  metal: { colors: [new THREE.Color("#fff6d8"), new THREE.Color("#ffd166"), new THREE.Color("#ff9d3c")], size: 0.16, speed: 4.6, spread: 0.75 },
  concrete: { colors: [new THREE.Color("#d8d2c2"), new THREE.Color("#b3ab98"), new THREE.Color("#ffd98a")], size: 0.26, speed: 2.8, spread: 1.05 },
  stone: { colors: [new THREE.Color("#cfc8b8"), new THREE.Color("#a89f8c"), new THREE.Color("#ffe28a")], size: 0.26, speed: 2.8, spread: 1.05 },
  wood: { colors: [new THREE.Color("#a8763e"), new THREE.Color("#7a4f26"), new THREE.Color("#ffcf7a")], size: 0.22, speed: 3.4, spread: 0.95 },
  grass: { colors: [new THREE.Color("#7f8f4e"), new THREE.Color("#5b6a3a"), new THREE.Color("#d8c58a")], size: 0.3, speed: 2.4, spread: 1.1 },
  fabric: { colors: [new THREE.Color("#9a8c9e"), new THREE.Color("#6f6373"), new THREE.Color("#ffe0a8")], size: 0.2, speed: 2.0, spread: 1.0 },
  plastic: { colors: [new THREE.Color("#c9c9d2"), new THREE.Color("#9a9aa6"), new THREE.Color("#ffe9b0")], size: 0.2, speed: 2.6, spread: 1.0 },
  flesh: { colors: [new THREE.Color("#ff7a5c"), new THREE.Color("#ffb38a"), new THREE.Color("#ffe6c9")], size: 0.2, speed: 2.6, spread: 1.1 },
  default: { colors: [new THREE.Color("#ffe98a"), new THREE.Color("#ff8c4a"), new THREE.Color("#ffffff")], size: 0.24, speed: 3.2, spread: 1.0 },
};

/**
 * 命中火花爆散。
 * - 有法线（打墙/地面）：沿法线锥形喷出 + 前 3 颗粒低速尘土，方向与弹孔一致；
 * - 无法线（打中角色）：球面爆散。
 */
function spawnSparkBurst(
  pool: EffectPools,
  cursor: { spark: number },
  now: number,
  position: { x: number; y: number; z: number },
  normal: THREE.Vector3 | null,
  surface: string,
): void {
  if (pool.sparks.length === 0) return;
  const cfg = SURFACE_SPARK[surface] ?? SURFACE_SPARK.default!;
  const spark = pool.sparks[cursor.spark % pool.sparks.length]!;
  cursor.spark += 1;
  spark.positions.fill(0);
  const colorAttr = spark.points.geometry.getAttribute("color") as THREE.BufferAttribute;
  for (let particle = 0; particle < SPARK_PARTICLES; particle += 1) {
    let dx: number;
    let dy: number;
    let dz: number;
    if (normal) {
      const spread = particle < 3 ? 0.95 : cfg.spread;
      dx = normal.x + (Math.random() * 2 - 1) * spread;
      dy = normal.y + (Math.random() * 2 - 1) * spread;
      dz = normal.z + (Math.random() * 2 - 1) * spread;
      const length = Math.hypot(dx, dy, dz) || 1;
      dx /= length;
      dy /= length;
      dz /= length;
    } else {
      const theta = Math.random() * Math.PI * 2;
      const phi = Math.acos(2 * Math.random() - 1);
      dx = Math.sin(phi) * Math.cos(theta);
      dy = Math.cos(phi);
      dz = Math.sin(phi) * Math.sin(theta);
    }
    const speed = cfg.speed * (particle < 3 ? 0.22 : 0.55 + Math.random() * 0.9);
    spark.velocities[particle * 3] = dx * speed;
    spark.velocities[particle * 3 + 1] = dy * speed + (normal ? 0.35 : 1.5);
    spark.velocities[particle * 3 + 2] = dz * speed;
    const color = cfg.colors[particle % cfg.colors.length]!;
    colorAttr.setXYZ(particle, color.r, color.g, color.b);
  }
  colorAttr.needsUpdate = true;
  (spark.points.geometry.getAttribute("position") as THREE.BufferAttribute).needsUpdate = true;
  spark.material.size = cfg.size;
  spark.material.opacity = 1;
  spark.points.position.set(position.x, position.y, position.z);
  spark.points.visible = true;
  spark.startAt = now;
  spark.active = true;
}

export function Effect(props: {
  sceneStateRef: React.MutableRefObject<EffectSceneState>;
  snapHistory: React.MutableRefObject<SnapshotFrame[]>;
  lastPushedServerTime: React.MutableRefObject<number>;
  shakeRef: React.MutableRefObject<ShakeState>;
}) {
  const { sceneStateRef, snapHistory, lastPushedServerTime, shakeRef } = props;
  const effectsGroup = useRef<THREE.Group>(null);
  const camera = useThree((state) => state.camera);
  const aimDir = useRef(new THREE.Vector3());
  const visualPoint = useRef(new THREE.Vector3());
  /** 弹孔朝向计算用的临时量（avoid per-frame allocation） */
  const decalNormal = useRef(new THREE.Vector3());
  const decalUpHint = useRef(new THREE.Vector3());
  const decalRight = useRef(new THREE.Vector3());
  const decalUp = useRef(new THREE.Vector3());
  const decalBasis = useRef(new THREE.Matrix4());
  const pools = useRef<EffectPools>({
    tracers: [],
    sparks: [],
    decals: [],
    shells: [],
    missiles: [],
    blasts: [],
  });
  const cursor = useRef({ tracer: 0, spark: 0, decal: 0, shell: 0, blast: 0 });
  const lastShotId = useRef(0);
  const lastHitId = useRef(0);
  const lastShellShotAt = useRef(0);
  const lastBlastId = useRef(0);
  const missileTarget = useRef(new THREE.Vector3());
  const skillFxRef = useRef<{
    stomp: THREE.Mesh;
    stompMat: THREE.MeshBasicMaterial;
    breathGroup: THREE.Group;
    corridor: THREE.Mesh;
    corridorMat: THREE.MeshBasicMaterial;
    beam: THREE.Mesh;
    beamMat: THREE.MeshBasicMaterial;
  } | null>(null);
  const lastStompImpactId = useRef(0);
  const lastBreathFireId = useRef(0);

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

    const decalGeo = new THREE.CircleGeometry(DECAL_GEOMETRY_RADIUS, 20);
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
        polygonOffsetFactor: -4,
        polygonOffsetUnits: -4,
        side: THREE.FrontSide,
      });
      disposables.push(decalSurfaces[key]);
    }
    const decals: DecalItem[] = [];
    for (let index = 0; index < DECAL_POOL_SIZE; index += 1) {
      const mesh = new THREE.Mesh(decalGeo, decalSurfaces.concrete);
      mesh.visible = false;
      group.add(mesh);
      created.push(mesh);
      decals.push({ mesh, materials: decalSurfaces, startAt: 0, active: false });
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

    // Boss 导弹：发光弹体；位置由快照驱动并在本地平滑跟随。
    const missileGeo = new THREE.SphereGeometry(0.3, 8, 6);
    const missileMat = new THREE.MeshBasicMaterial({
      color: "#ffb066",
      transparent: true,
      opacity: 0.95,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    disposables.push(missileGeo, missileMat);
    const missiles: THREE.Mesh[] = [];
    for (let index = 0; index < MISSILE_POOL_SIZE; index += 1) {
      const mesh = new THREE.Mesh(missileGeo, missileMat);
      mesh.visible = false;
      group.add(mesh);
      created.push(mesh);
      missiles.push(mesh);
    }

    // 导弹爆炸冲击波：独立材质以支持逐个淡出。
    const blastGeo = new THREE.RingGeometry(0.7, 1.05, 28);
    disposables.push(blastGeo);
    const blasts: THREE.Mesh[] = [];
    for (let index = 0; index < BLAST_POOL_SIZE; index += 1) {
      const material = new THREE.MeshBasicMaterial({
        color: "#ffb066",
        transparent: true,
        opacity: 0,
        depthWrite: false,
        side: THREE.DoubleSide,
      });
      disposables.push(material);
      const mesh = new THREE.Mesh(blastGeo, material);
      mesh.rotation.x = -Math.PI / 2;
      mesh.visible = false;
      mesh.userData.startAt = 0;
      group.add(mesh);
      created.push(mesh);
      blasts.push(mesh);
    }

    // 技能预警：践踏红圈 + 喷射地面走廊 + 光束（常驻 3 个对象，不随事件创建）
    const stompMat = new THREE.MeshBasicMaterial({
      color: "#ff5a3c",
      transparent: true,
      opacity: 0,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    const stomp = new THREE.Mesh(new THREE.RingGeometry(0.94, 1, 64), stompMat);
    stomp.rotation.x = -Math.PI / 2;
    stomp.visible = false;
    group.add(stomp);
    created.push(stomp);
    disposables.push(stompMat, stomp.geometry);

    const breathGroup = new THREE.Group();
    breathGroup.visible = false;
    const corridorMat = new THREE.MeshBasicMaterial({
      color: "#ff6a3c",
      transparent: true,
      opacity: 0,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    const corridor = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), corridorMat);
    corridor.rotation.x = -Math.PI / 2;
    breathGroup.add(corridor);
    const beamMat = new THREE.MeshBasicMaterial({
      color: "#ffd36b",
      transparent: true,
      opacity: 0,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    const beam = new THREE.Mesh(new THREE.BoxGeometry(1.4, 2.4, 1), beamMat);
    beam.position.y = 1.4;
    breathGroup.add(beam);
    group.add(breathGroup);
    created.push(breathGroup);
    disposables.push(corridorMat, beamMat, corridor.geometry, beam.geometry);
    skillFxRef.current = { stomp, stompMat, breathGroup, corridor, corridorMat, beam, beamMat };

    pools.current = { tracers, sparks, decals, shells, missiles, blasts };
    return () => {
      // React StrictMode 开发期会 mount → cleanup → mount，
      // 必须把对象从场景移除再释放，否则第二套池会引用已销毁的几何体。
      for (const object of created) group.remove(object);
      pools.current = {
        tracers: [],
        sparks: [],
        decals: [],
        shells: [],
        missiles: [],
        blasts: [],
      };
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

    // ---------- 2) 命中震屏：只对本地玩家造成的命中给一次衰减震动 ----------
    for (const hit of sid.hits) {
      if (hit.id <= shakeRef.current.lastHitId) continue;
      shakeRef.current.lastHitId = hit.id;
      if (hit.local) {
        shakeRef.current.intensity = 0.45;
        shakeRef.current.time = now;
      }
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
      // 本地弹道重投影到「相机前向 × 服务端命中距离」：
      // 准心、曳光、弹孔、火花全部落在同一条视线，彻底消除贴墙/墙角的视差。
      let startX = shot.from.x;
      let startY = shot.from.y;
      let startZ = shot.from.z;
      let toX = shot.to.x;
      let toY = shot.to.y;
      let toZ = shot.to.z;
      if (shot.local) {
        // 用服务端权威方向（开火瞬间的瞄准线）从相机位置重新投影；
        // 不用当前相机朝向，避免开火后转身导致曳光跟着转。
        const dx = shot.to.x - shot.from.x;
        const dy = shot.to.y - shot.from.y;
        const dz = shot.to.z - shot.from.z;
        const distance = Math.hypot(dx, dy, dz) || 1;
        const dirX = dx / distance;
        const dirY = dy / distance;
        const dirZ = dz / distance;
        startX = camera.position.x + dirX * 0.18;
        startY = camera.position.y + dirY * 0.18;
        startZ = camera.position.z + dirZ * 0.18;
        toX = camera.position.x + dirX * distance;
        toY = camera.position.y + dirY * distance;
        toZ = camera.position.z + dirZ * distance;
      }
      const mainAttr = item.main.geometry.getAttribute("position") as THREE.BufferAttribute;
      const glowAttr = item.glow.geometry.getAttribute("position") as THREE.BufferAttribute;
      mainAttr.setXYZ(0, startX, startY, startZ);
      mainAttr.setXYZ(1, toX, toY, toZ);
      mainAttr.needsUpdate = true;
      glowAttr.setXYZ(0, startX, startY, startZ);
      glowAttr.setXYZ(1, toX, toY, toZ);
      glowAttr.needsUpdate = true;
      item.head.position.set(toX, toY, toZ);
      item.tail.position.set(startX, startY, startZ);
      item.group.visible = true;
      item.startAt = now;
      item.active = true;

      // 命中场景 → 弹孔 + 沿法线的火花（优先用服务端返回的法线，没有则跳过）
      if (shot.impact && shot.hitNormal) {
        const surface = shot.hitSurface ?? "concrete";
        const normal = decalNormal.current
          .set(shot.hitNormal.x, shot.hitNormal.y, shot.hitNormal.z)
          .normalize();
        spawnSparkBurst(
          pool,
          cursor.current,
          now,
          { x: toX, y: toY, z: toZ },
          normal,
          surface,
        );

        if (pool.decals.length > 0) {
          const decal = pool.decals[cursor.current.decal % pool.decals.length]!;
          cursor.current.decal += 1;
          // 切材质：优先用服务端返回的 surface，fallback concrete
          const material = decal.materials[surface] ?? decal.materials.concrete;
          if (decal.mesh.material !== material) decal.mesh.material = material!;
          // 严格沿法线抬升 + 切向随机：不会陷进表面，也不会在斜面上被裁掉
          const lift = 0.006 + Math.random() * 0.004;
          decal.mesh.position.set(
            toX + normal.x * lift + (Math.random() - 0.5) * 0.012,
            toY + normal.y * lift + (Math.random() - 0.5) * 0.012,
            toZ + normal.z * lift + (Math.random() - 0.5) * 0.012,
          );
          // 用「法线 + 世界竖直」构造稳定基：本地 +Z 对齐法线，+Y 尽量朝上。
          // 这样墙/顶/地板上的弹孔纹理朝向一致，不会出现翻面/镜像的差异观感。
          const upHint =
            Math.abs(normal.y) > 0.95
              ? decalUpHint.current.set(0, 0, 1)
              : decalUpHint.current.set(0, 1, 0);
          decalRight.current.copy(upHint).cross(normal).normalize();
          decalUp.current.copy(normal).cross(decalRight.current).normalize();
          decalBasis.current.makeBasis(decalRight.current, decalUp.current, normal);
          decal.mesh.quaternion.setFromRotationMatrix(decalBasis.current);
          // 绕法线随机滚转（让弹孔不整齐）
          decal.mesh.rotateOnAxis(normal, Math.random() * Math.PI * 2);
          // 尺寸：按材质微调 + 轻微随机
          const scale = (DECAL_SURFACE_SCALE[surface] ?? 1) * (0.88 + Math.random() * 0.24);
          decal.mesh.scale.setScalar(scale);
          decal.mesh.visible = true;
          decal.startAt = now;
          decal.active = true;
        }
      }
    }

    // ---------- 4) 命中角色火花（球面爆散）----------
    for (const hit of sid.hits) {
      if (hit.id <= lastHitId.current) continue;
      lastHitId.current = Math.max(lastHitId.current, hit.id);
      let point = hit.position;
      if (hit.local) {
        // 本地命中同样重投影到准心视线，保持「打哪冒哪」的直觉
        camera.getWorldDirection(aimDir.current);
        const distance = camera.position.distanceTo(
          visualPoint.current.set(hit.position.x, hit.position.y, hit.position.z),
        );
        point = {
          x: camera.position.x + aimDir.current.x * distance,
          y: camera.position.y + aimDir.current.y * distance,
          z: camera.position.z + aimDir.current.z * distance,
        };
      }
      spawnSparkBurst(pool, cursor.current, now, point, null, "flesh");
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

    // ---------- 6) Boss 导弹：快照位置 + 本地平滑跟随 ----------
    for (let index = 0; index < pool.missiles.length; index += 1) {
      const mesh = pool.missiles[index]!;
      const missile = sid.missiles[index];
      if (!missile) {
        mesh.visible = false;
        continue;
      }
      missileTarget.current.set(
        missile.position.x,
        missile.position.y,
        missile.position.z,
      );
      if (!mesh.visible) {
        mesh.visible = true;
        mesh.position.copy(missileTarget.current);
      } else {
        mesh.position.lerp(missileTarget.current, 1 - Math.exp(-22 * dt));
      }
      mesh.scale.setScalar(0.9 + Math.sin(now / 90 + index) * 0.08);
    }

    // ---------- 7) 导弹爆炸：冲击波 + 金属火花 ----------
    for (const blast of sid.blasts) {
      if (blast.id <= lastBlastId.current) continue;
      lastBlastId.current = blast.id;
      spawnSparkBurst(pool, cursor.current, now, blast.position, null, "metal");
      if (pool.blasts.length === 0) continue;
      const mesh = pool.blasts[cursor.current.blast % pool.blasts.length]!;
      cursor.current.blast += 1;
      mesh.position.set(
        blast.position.x,
        Math.max(0.08, blast.position.y),
        blast.position.z,
      );
      mesh.scale.setScalar(1);
      mesh.visible = true;
      mesh.userData.startAt = now;
      (mesh.material as THREE.MeshBasicMaterial).opacity = 0.9;
    }
    for (const mesh of pool.blasts) {
      if (!mesh.visible) continue;
      const age = now - (mesh.userData.startAt as number);
      if (age >= BLAST_LIFE_MS) {
        mesh.visible = false;
        continue;
      }
      const t = age / BLAST_LIFE_MS;
      mesh.scale.setScalar(1 + t * 6);
      (mesh.material as THREE.MeshBasicMaterial).opacity = 0.9 * (1 - t);
    }

    // ---------- 8) 技能预警：践踏红圈 / 喷射走廊与光束 ----------
    const skillFx = skillFxRef.current;
    if (skillFx) {
      const bossId = sid.room?.bossId;
      const boss = bossId
        ? sid.actors.find((actor) => actor.playerId === bossId)
        : undefined;
      if (sid.stomp && boss) {
        skillFx.stomp.visible = true;
        const duration = Math.max(1, sid.stomp.durationMs);
        const progress = Math.min(1, Math.max(0, (now - sid.stomp.startedAt) / duration));
        skillFx.stomp.position.set(boss.position.x, 0.07, boss.position.z);
        skillFx.stomp.scale.setScalar(1.2 + progress * 6.8);
        skillFx.stompMat.opacity =
          0.16 +
          progress * 0.4 +
          (progress > 0.92 ? Math.abs(Math.sin(now / 40)) * 0.3 : 0);

        // 践踏落地：地面冲击波 + 尘土火花 + Boss 操作者震屏
        if (progress >= 0.98 && sid.stomp.id !== lastStompImpactId.current) {
          lastStompImpactId.current = sid.stomp.id;
          const center = { x: boss.position.x, y: 0.5, z: boss.position.z };
          spawnSparkBurst(pool, cursor.current, now, center, null, "concrete");
          if (pool.blasts.length > 0) {
            const ring = pool.blasts[cursor.current.blast % pool.blasts.length]!;
            cursor.current.blast += 1;
            ring.position.set(center.x, 0.09, center.z);
            ring.scale.setScalar(1.5);
            ring.visible = true;
            ring.userData.startAt = now;
            (ring.material as THREE.MeshBasicMaterial).opacity = 0.85;
          }
          if (sid.room?.bossId === sid.localPlayerId) {
            shakeRef.current.intensity = 0.55;
            shakeRef.current.time = now;
          }
        }
      } else {
        skillFx.stomp.visible = false;
      }

      if (sid.breath) {
        const breath = sid.breath;
        const elapsed = now - breath.startedAt;
        skillFx.breathGroup.visible =
          elapsed <= breath.windupMs + breath.effectMs + 80;
        skillFx.breathGroup.position.set(breath.origin.x, 0, breath.origin.z);
        skillFx.breathGroup.rotation.y = Math.atan2(
          breath.direction.x,
          breath.direction.z,
        );
        skillFx.corridor.scale.set(3.2, Math.max(1, breath.range), 1);
        skillFx.corridor.position.set(0, 0.08, breath.range / 2);
        const firing =
          elapsed >= breath.windupMs &&
          elapsed <= breath.windupMs + breath.effectMs;
        const windup = Math.min(1, Math.max(0, elapsed / Math.max(1, breath.windupMs)));
        skillFx.corridorMat.opacity = firing ? 0.5 : 0.12 + windup * 0.28;
        skillFx.beam.visible = firing;
        if (firing) {
          const t = (elapsed - breath.windupMs) / Math.max(1, breath.effectMs);
          skillFx.beam.scale.set(1, 1, Math.max(1, breath.range));
          skillFx.beam.position.set(0, 1.4, breath.range / 2);
          skillFx.beamMat.opacity = 0.8 * (1 - t * 0.5);
          if (sid.breath.id !== lastBreathFireId.current) {
            lastBreathFireId.current = sid.breath.id;
            if (sid.room?.bossId === sid.localPlayerId) {
              shakeRef.current.intensity = 0.4;
              shakeRef.current.time = now;
            }
          }
        }
      } else {
        skillFx.breathGroup.visible = false;
      }
    }

    // ---------- 9) 动画与回收 ----------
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

    // 弹孔共用每种材质一份材质实例，不能逐个改 opacity（会把同材质的弹孔一起淡出）。
    // 到期直接回收即可，12 秒后的远距离消失肉眼不可察。
    for (const decal of pool.decals) {
      if (decal.active && now - decal.startAt >= DECAL_LIFE_MS) {
        decal.active = false;
        decal.mesh.visible = false;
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
