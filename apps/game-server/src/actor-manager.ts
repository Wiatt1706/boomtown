import {
  BOSS_SKILL,
  INPUT_BUTTON,
  INTERACT,
  MONSTER,
  MOVEMENT,
  PROTOCOL,
  ROLE,
  ROOM_PHASE,
  accelerateHorizontal,
  depenetrateCircle,
  resolvePlanarMove,
} from "@boomtown/shared";
import type {
  ActorSnapshot,
  ClientEvent,
  RoomSnapshot,
  ServerEvent,
  Vec3,
  WeaponId,
} from "@boomtown/shared";
import { TOWN_SQUARE, WORLD_COLLIDABLES, WORLD_SOLIDS, findStandableTopY, type CollisionBox, type SurfaceKind, type WorldSolidBox } from "@boomtown/world";
import { DEFAULT_COMBAT, P0_WEAPON_IDS } from "./content.js";
import type { BossPhaseConfig, CombatConfig } from "./content.js";

/** 运动常量统一来自 shared 包，服务端与客户端预测共用同一份。 */
export { MOVEMENT };

export const COMBAT = {
  GUARD_MAX_HP: 100,
  GUARD_EYE_HEIGHT_M: 1.55,
  /** 兼容旧调试：躯干中心（实际命中由 BOSS_BODY_SPHERES 多球体组成） */
  BOSS_HIT_CENTER_Y_M: 2.4,
  BOSS_HIT_RADIUS_M: 2.6,
} as const;

/**
 * Boss 身体命中体：按机械领主的人形体积拆成多个球体，覆盖头/胸/躯干/四肢/背部核心。
 * 之前用一个 2.6m 大球，导致「看起来没打中也能命中」；
 * 多球体让弹着点与模型轮廓一致，弱点球仍单独优先结算。
 */
const BOSS_BODY_SPHERES: ReadonlyArray<{
  x: number;
  y: number;
  z: number;
  radius: number;
}> = [
  { x: 0, y: 2.6, z: 0.05, radius: 1.25 },
  { x: 0, y: 1.7, z: 0, radius: 1.0 },
  { x: 0, y: 3.6, z: 0.05, radius: 0.95 },
  { x: 0, y: 4.55, z: 0.15, radius: 0.72 },
  { x: 1.0, y: 3.45, z: 0, radius: 0.6 },
  { x: -1.0, y: 3.45, z: 0, radius: 0.6 },
  { x: 1.3, y: 2.6, z: 0.05, radius: 0.45 },
  { x: -1.3, y: 2.6, z: 0.05, radius: 0.45 },
  { x: 0.65, y: 1.0, z: 0, radius: 0.5 },
  { x: -0.65, y: 1.0, z: 0, radius: 0.5 },
  { x: 0, y: 2.7, z: -0.75, radius: 0.65 },
  { x: 0, y: 0.45, z: 0.1, radius: 0.45 },
];

/** 小怪总数上限（关卡初始 10 只 + Boss 两阶段各召唤 2 只），与客户端实例槽位一致。 */
const MAX_MONSTERS = 14;

/**
 * Boss 移动碰撞集：忽略 1.5m 以下道具与细杆（路灯/树/长椅），只保留建筑与厚墙。
 * 巨兽不应被脚边的小道具卡住；客户端必须使用同一份过滤规则。
 */
const BOSS_SOLID_BOXES = WORLD_SOLIDS.filter(
  (box) =>
    box.height > MOVEMENT.BOSS_STEP_OVER_M &&
    !(box.maxX - box.minX < 0.9 && box.maxZ - box.minZ < 0.9),
);

type InputEvent = Extract<ClientEvent, { type: "input" }>;
type SkillEvent = Extract<ClientEvent, { type: "skill" }>;
type InteractEvent = Extract<ClientEvent, { type: "interact" }>;
type InteractResolved = Extract<ServerEvent, { type: "interact_resolved" }>;
type ActorRole = RoomSnapshot["players"][number]["role"];

/**
 * §2.7 人数动态平衡：回合开始时锁定。
 * 总血量与守卫人数线性缩放，保证「每名守卫需要打掉的血量」恒定，
 * 这样 1 人切片与 9 人局的 TTK 不会因为人数变化而失真。
 * 1 名守卫 = 9 人基准的 1/9；9 名守卫 = 1.0。
 */
export interface RoundBalance {
  hpFactor: number;
  stompCooldownMult: number;
}

const BALANCE_TABLE: readonly {
  guards: number;
  hpFactor: number;
  stompCooldownMult: number;
}[] = [
  { guards: 1, hpFactor: 1 / 9, stompCooldownMult: 1.25 },
  { guards: 9, hpFactor: 1, stompCooldownMult: 1 },
];

export function balanceForGuards(guardCount: number): RoundBalance {
  const first = BALANCE_TABLE[0];
  const last = BALANCE_TABLE[BALANCE_TABLE.length - 1];
  if (!first || !last) return { hpFactor: 1, stompCooldownMult: 1 };
  if (guardCount <= first.guards) {
    return { hpFactor: first.hpFactor, stompCooldownMult: first.stompCooldownMult };
  }
  if (guardCount >= last.guards) {
    return { hpFactor: last.hpFactor, stompCooldownMult: last.stompCooldownMult };
  }
  for (let index = 1; index < BALANCE_TABLE.length; index += 1) {
    const upper = BALANCE_TABLE[index];
    const lower = BALANCE_TABLE[index - 1];
    if (!upper || !lower || guardCount > upper.guards) continue;
    const ratio = (guardCount - lower.guards) / (upper.guards - lower.guards);
    return {
      hpFactor: lower.hpFactor + (upper.hpFactor - lower.hpFactor) * ratio,
      stompCooldownMult:
        lower.stompCooldownMult +
        (upper.stompCooldownMult - lower.stompCooldownMult) * ratio,
    };
  }
  return { hpFactor: last.hpFactor, stompCooldownMult: last.stompCooldownMult };
}

interface AmmoState {
  magazine: number;
  reserve: number | null;
}

interface ActorState {
  playerId: string;
  role: ActorRole;
  sequence: number;
  position: Vec3;
  velocity: Vec3;
  yaw: number;
  pitch: number;
  hp: number;
  maxHp: number;
  weapon: WeaponId;
  ammo: Map<WeaponId, AmmoState>;
  reloadingUntilMs: number;
  nextFireAtMs: number;
  stompReadyAtMs: number;
  stompCooldownMult: number;
  stompImpactAtMs: number | null;
  breathReadyAtMs: number;
  breathImpactAtMs: number | null;
  breathEffectEndsAtMs: number;
  breathDirection: Vec3 | null;
  /** 当前 Boss 阶段（1~3）；守卫恒为 1。 */
  bossPhase: number;
  /** 灼烧：结束时间与每秒伤害；0 表示未灼烧。 */
  burnUntilMs: number;
  burnDps: number;
  input: InputEvent | null;
  lastInputAtMs: number;
  /** 垂直速度（m/s），服务端权威跳跃积分。 */
  velY: number;
  /** 是否站在地面或可站立顶面上。 */
  grounded: boolean;
  /** 上一 tick 是否按住跳跃键，用于边沿检测（防止长按连跳）。 */
  jumpHeld: boolean;
  /** 导弹技能冷却完成时间。 */
  missileReadyAtMs: number;
  /** 硬直结束时间；> now 时 Boss 无法移动/施法。 */
  stunUntilMs: number;
  /** 弱点累计的硬直值，达到阈值触发硬直。 */
  stunMeter: number;
  /** 最近一次核心命中的时间，用于硬直值延迟衰减。 */
  stunLastHitAtMs: number;
  /** 硬直免疫结束时间，防止连续锁死。 */
  stunImmuneUntilMs: number;
  /** 已触发过召唤的阶段编号，避免同一阶段重复召唤。 */
  summonedPhases: number[];
}

/** 小怪状态机：巡逻 → 追击 → 攻击 → 返回。决策只在服务端 tick 内发生。 */
type MonsterMode = "patrol" | "chase" | "attack" | "return";

interface MonsterState {
  id: string;
  spawnerId: string;
  /** 出生点，也是脱战返回点 */
  home: Vec3;
  /** 围绕 home 的巡逻路点 */
  patrol: Vec3[];
  patrolIndex: number;
  position: Vec3;
  velocity: Vec3;
  yaw: number;
  hp: number;
  maxHp: number;
  mode: MonsterMode;
  targetId: string | null;
  /** 最近一次确认看到目标的时间，用于追击记忆 */
  lastSeenAtMs: number;
  nextAttackAtMs: number;
  /** >0 表示已死亡，到点复活 */
  respawnAtMs: number;
}

/** Boss 追踪导弹：服务端权威积分，客户端只按快照渲染。 */
interface MissileState {
  id: string;
  ownerId: string;
  position: Vec3;
  velocity: Vec3;
  targetId: string | null;
  /** 目标最后已知位置（目标死亡/断线后继续飞向此处） */
  target: Vec3;
  bornAtMs: number;
  detonateAtMs: number;
}

interface SolidBox {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  height: number;
}

/** 服务端权威 tick 的战斗产出；房间结算由 GameServer 依此驱动。 */
export interface CombatOutcome {
  events: ServerEvent[];
  killedGuards: string[];
  bossDefeated: boolean;
  /** 本 tick Boss 技能实际命中的守卫次数（用于回合结算） */
  skillHits: number;
}

const SOLID_BOXES: SolidBox[] = WORLD_SOLIDS;

/** 射线命中场景碰撞体的完整信息（精确表面 + 法线 + 材质）。 */
export interface RayHit {
  /** 沿射线的距离（t 值） */
  distance: number;
  /** 命中表面的单位外法线 */
  normal: Vec3;
  /** 命中的材质类型（用于客户端弹孔贴花样式） */
  surfaceKind: SurfaceKind;
  /** 命中的碰撞体分类 */
  solidKind: string;
  /** 命中的父实体 id */
  parentId: string;
  /** 精确命中点坐标 */
  point: Vec3;
  /** 命中的是顶面 / 侧面 / 底面 */
  face: "top" | "side" | "bottom";
  /** 命中的具体碰撞体（调试用） */
  box: CollisionBox;
}

/**
 * 完整 3D slab 射线检测：对 WORLD_COLLIDABLES 中的每个 box 计算精确 t 值，
 * 返回最小正 t 对应的命中面、表面法线和材质。
 *
 * 性能：当前 ~20-40 个 CollisionBox，O(n) 简单比较在 30Hz tick 中完全可忽略。
 */
export function rayWallHit(
  origin: Vec3,
  direction: Vec3,
  maxDistance: number,
): RayHit | null {
  let nearest: RayHit | null = null;
  const invDx = Math.abs(direction.x) < 1e-10 ? 1e30 : 1 / direction.x;
  const invDy = Math.abs(direction.y) < 1e-10 ? 1e30 : 1 / direction.y;
  const invDz = Math.abs(direction.z) < 1e-10 ? 1e30 : 1 / direction.z;

  for (const box of WORLD_COLLIDABLES) {
    // 3D slab 法：计算每个轴的 tMin/tMax
    let tMin = -Infinity;
    let tMax = Infinity;

    let faceMin: "xmin" | "xmax" | "zmin" | "zmax" | "ymin" | "ymax" | null = null;

    // X 轴 slab
    let t1 = (box.minX - origin.x) * invDx;
    let t2 = (box.maxX - origin.x) * invDx;
    let xmin = Math.min(t1, t2);
    let xmax = Math.max(t1, t2);
    if (xmin > tMin) { tMin = xmin; faceMin = t1 < t2 ? "xmin" : "xmax"; }
    tMax = Math.min(tMax, xmax);
    if (tMin > tMax) continue;

    // Z 轴 slab
    t1 = (box.minZ - origin.z) * invDz;
    t2 = (box.maxZ - origin.z) * invDz;
    xmin = Math.min(t1, t2);
    xmax = Math.max(t1, t2);
    if (xmin > tMin) { tMin = xmin; faceMin = t1 < t2 ? "zmin" : "zmax"; }
    tMax = Math.min(tMax, xmax);
    if (tMin > tMax) continue;

    // Y 轴 slab（新增：完整的顶面+底面检测）
    t1 = (box.bottomY - origin.y) * invDy;
    t2 = (box.topY - origin.y) * invDy;
    xmin = Math.min(t1, t2);
    xmax = Math.max(t1, t2);
    if (xmin > tMin) { tMin = xmin; faceMin = t1 < t2 ? "ymin" : "ymax"; }
    tMax = Math.min(tMax, xmax);
    if (tMin > tMax) continue;

    // 跳过射线起点就在 box 内部的情况（tMin < 0）—— 这种不算"新命中"
    if (tMin < 0) continue;
    if (tMin > maxDistance) continue;

    // 判定 face 和 normal
    let normal: Vec3;
    let face: RayHit["face"];
    switch (faceMin) {
      case "xmin": normal = { x: -1, y: 0, z: 0 }; face = "side"; break;
      case "xmax": normal = { x: 1, y: 0, z: 0 }; face = "side"; break;
      case "zmin": normal = { x: 0, y: 0, z: -1 }; face = "side"; break;
      case "zmax": normal = { x: 0, y: 0, z: 1 }; face = "side"; break;
      case "ymax": normal = { x: 0, y: 1, z: 0 }; face = "top"; break;
      case "ymin": normal = { x: 0, y: -1, z: 0 }; face = "bottom"; break;
      default: normal = { x: 0, y: 1, z: 0 }; face = "top";
    }

    if (nearest === null || tMin < nearest.distance) {
      nearest = {
        distance: tMin,
        normal,
        surfaceKind: box.surfaceKind,
        solidKind: box.solidKind,
        parentId: box.parentId,
        point: {
          x: origin.x + direction.x * tMin,
          y: origin.y + direction.y * tMin,
          z: origin.z + direction.z * tMin,
        },
        face,
        box,
      };
    }
  }
  return nearest;
}

/**
 * 旧接口兼容层：返回射线到建筑的最近距离。
 * 内部调用 rayWallHit，保留给 Boss 喷射、怪物视野遮挡等 2D 场景使用。
 */
export function rayWallDistance(
  origin: Vec3,
  direction: Vec3,
  maxDistance: number,
): number | null {
  const hit = rayWallHit(origin, direction, maxDistance);
  return hit === null ? null : hit.distance;
}

/** 射线与球体的进/出距离；用于区分「躯干表面」与「躯干背面之后」。 */
function raySphereRange(
  origin: Vec3,
  direction: Vec3,
  center: Vec3,
  radius: number,
): { near: number; far: number } | null {
  const offsetX = origin.x - center.x;
  const offsetY = origin.y - center.y;
  const offsetZ = origin.z - center.z;
  const projection =
    offsetX * direction.x + offsetY * direction.y + offsetZ * direction.z;
  const distanceSquared =
    offsetX * offsetX + offsetY * offsetY + offsetZ * offsetZ;
  const discriminant = projection * projection - (distanceSquared - radius * radius);
  if (discriminant < 0) return null;
  const root = Math.sqrt(discriminant);
  const near = -projection - root;
  const far = -projection + root;
  if (far < 0) return null;
  return { near: Math.max(0, near), far };
}

function raySphereDistance(
  origin: Vec3,
  direction: Vec3,
  center: Vec3,
  radius: number,
): number | null {
  const range = raySphereRange(origin, direction, center, radius);
  return range ? range.near : null;
}

function lookDirection(yaw: number, pitch: number): Vec3 {
  return {
    x: -Math.sin(yaw) * Math.cos(pitch),
    y: Math.sin(pitch),
    z: -Math.cos(yaw) * Math.cos(pitch),
  };
}

/** 服务端唯一的角色位置与战斗状态真源；客户端输入不会直接修改这些数值。 */
export class ActorManager {
  private readonly actors = new Map<string, ActorState>();
  private readonly monsters = new Map<string, MonsterState>();
  private readonly ammoCrateReadyAt = new Map<string, number>();
  private readonly weaponRackReadyAt = new Map<string, number>();
  private readonly missiles = new Map<string, MissileState>();
  private missileSeq = 0;

  constructor(private readonly config: CombatConfig = DEFAULT_COMBAT) {}

  applyInput(playerId: string, event: InputEvent, nowMs: number): boolean {
    const actor = this.actors.get(playerId);
    if (!actor || event.sequence <= actor.sequence) return false;

    const moveLength = Math.hypot(event.move.x, event.move.z);
    const moveScale = moveLength > 1 ? 1 / moveLength : 1;
    actor.sequence = event.sequence;
    actor.input = {
      ...event,
      move: {
        x: event.move.x * moveScale,
        z: event.move.z * moveScale,
      },
      yaw: Math.atan2(Math.sin(event.yaw), Math.cos(event.yaw)),
      pitch: Math.max(-1.4, Math.min(1.4, event.pitch)),
      buttons:
        event.buttons &
        (INPUT_BUTTON.SPRINT | INPUT_BUTTON.FIRE | INPUT_BUTTON.RELOAD | INPUT_BUTTON.JUMP),
    };
    actor.lastInputAtMs = nowMs;
    return true;
  }

  selectWeapon(playerId: string, weapon: WeaponId, nowMs: number): boolean {
    const actor = this.actors.get(playerId);
    if (!actor || actor.role !== ROLE.GUARD || actor.hp <= 0) return false;
    const config = this.config.weapons[weapon];
    if (!P0_WEAPON_IDS.includes(weapon) || !config || !actor.ammo.has(weapon)) {
      return false;
    }
    if (actor.weapon === weapon) return true;
    actor.weapon = weapon;
    actor.reloadingUntilMs = 0;
    actor.nextFireAtMs = nowMs + config.switchMs;
    return true;
  }

  /** Boss 技能请求：服务端校验角色、阶段与冷却，返回带预警的权威时间轴。 */
  applySkill(
    playerId: string,
    event: SkillEvent,
    room: RoomSnapshot,
    nowMs: number,
  ): ServerEvent | null {
    const actor = this.actors.get(playerId);
    if (!actor || actor.role !== ROLE.BOSS || actor.hp <= 0) return null;
    if (room.phase !== ROOM_PHASE.FIGHTING || room.bossId !== playerId) return null;
    // 硬直期间不能施法，这是守卫打核心的回报窗口。
    if (actor.stunUntilMs > nowMs) return null;

    // 同一时间只允许一个技能前摇，避免客户端连续按键叠加时间轴。
    if (actor.stompImpactAtMs !== null || actor.breathImpactAtMs !== null) {
      return null;
    }

    const phase = this.phaseFor(actor);
    const windupMult = phase.config.windupMult ?? 1;
    const cooldownMult = phase.config.skillCooldownMult * actor.stompCooldownMult;
    const origin: Vec3 = { ...actor.position };

    if (event.skill === BOSS_SKILL.STOMP) {
      const { stomp } = this.config;
      if (nowMs < actor.stompReadyAtMs) return null;
      const impactAtMs = nowMs + Math.round(stomp.windupMs * windupMult);
      actor.stompReadyAtMs = nowMs + Math.round(stomp.cooldownMs * cooldownMult);
      actor.stompImpactAtMs = impactAtMs;
      return {
        type: "skill_started",
        casterId: playerId,
        skill: event.skill,
        startedAtMs: nowMs,
        windupEndsAtMs: impactAtMs,
        effectEndsAtMs: impactAtMs,
        cooldownEndsAtMs: actor.stompReadyAtMs,
        origin,
        aim: event.aim,
        range: stomp.radius,
      };
    }

    if (event.skill === BOSS_SKILL.BREATH) {
      const { breath } = this.config;
      if (nowMs < actor.breathReadyAtMs) return null;
      const direction = this.aimDirection(actor, event.aim);
      const impactAtMs = nowMs + Math.round(breath.windupMs * windupMult);
      const effectEndsAtMs = impactAtMs + breath.beamDurationMs;
      actor.breathReadyAtMs = nowMs + Math.round(breath.cooldownMs * cooldownMult);
      actor.breathImpactAtMs = impactAtMs;
      actor.breathEffectEndsAtMs = effectEndsAtMs;
      actor.breathDirection = direction;
      return {
        type: "skill_started",
        casterId: playerId,
        skill: event.skill,
        startedAtMs: nowMs,
        windupEndsAtMs: impactAtMs,
        effectEndsAtMs,
        cooldownEndsAtMs: actor.breathReadyAtMs,
        origin,
        aim: direction,
        range: breath.range,
      };
    }

    if (event.skill === BOSS_SKILL.MISSILES) {
      const { missiles } = this.config;
      if (nowMs < actor.missileReadyAtMs) return null;
      actor.missileReadyAtMs = nowMs + Math.round(missiles.cooldownMs * cooldownMult);
      const guards = [...this.actors.values()].filter(
        (candidate) => candidate.role === ROLE.GUARD && candidate.hp > 0,
      );
      const fallback = this.aimDirection(actor, event.aim);
      for (let index = 0; index < missiles.count; index += 1) {
        const angle = actor.yaw + (Math.PI * 2 * index) / missiles.count;
        // 出膛点必须在 Boss 躯干命中球之外，否则子弹会先判定命中 Boss。
        const position: Vec3 = {
          x: actor.position.x + Math.cos(angle) * 3.2,
          y: actor.position.y + 3.4,
          z: actor.position.z + Math.sin(angle) * 3.2,
        };
        const targetActor = guards.length > 0 ? guards[index % guards.length] : undefined;
        const target: Vec3 = targetActor
          ? { x: targetActor.position.x, y: targetActor.position.y + 1.1, z: targetActor.position.z }
          : {
              x: position.x + fallback.x * 30,
              y: 1.1,
              z: position.z + fallback.z * 30,
            };
        const dx = target.x - position.x;
        const dy = target.y - position.y;
        const dz = target.z - position.z;
        const length = Math.hypot(dx, dy, dz) || 1;
        const id = `${playerId}:missile:${++this.missileSeq}`;
        this.missiles.set(id, {
          id,
          ownerId: playerId,
          position,
          velocity: {
            x: (dx / length) * missiles.speed,
            y: (dy / length) * missiles.speed,
            z: (dz / length) * missiles.speed,
          },
          targetId: targetActor?.playerId ?? null,
          target,
          bornAtMs: nowMs,
          detonateAtMs: nowMs + missiles.lifetimeMs,
        });
      }
      return {
        type: "skill_started",
        casterId: playerId,
        skill: event.skill,
        startedAtMs: nowMs,
        windupEndsAtMs: nowMs,
        effectEndsAtMs: nowMs + missiles.lifetimeMs,
        cooldownEndsAtMs: actor.missileReadyAtMs,
        origin,
        aim: fallback,
        range: 60,
      };
    }

    return null;
  }

  /** 弹药箱与武器架交互：由服务端校验距离、所属池与冷却。 */
  handleInteract(
    playerId: string,
    event: InteractEvent,
    nowMs: number,
  ): InteractResolved {
    const reply = (accepted: boolean, reason?: string): InteractResolved => ({
      type: "interact_resolved",
      playerId,
      action: event.action,
      targetId: event.targetId,
      accepted,
      ...(reason ? { reason } : {}),
    });

    const actor = this.actors.get(playerId);
    if (!actor || actor.role !== ROLE.GUARD || actor.hp <= 0) {
      return reply(false, "forbidden");
    }

    if (event.action === "pickup") {
      const rack = TOWN_SQUARE.gameLayer.weaponRacks.find(
        (item) => item.id === event.targetId,
      );
      if (!rack) return reply(false, "not_found");
      if (!this.inRange(actor, rack.position)) return reply(false, "out_of_range");
      const weapon = this.config.weapons[rack.weapon];
      if (!weapon || !P0_WEAPON_IDS.includes(rack.weapon)) {
        return reply(false, "unavailable");
      }
      if (nowMs < (this.weaponRackReadyAt.get(rack.id) ?? 0)) {
        return reply(false, "cooldown");
      }

      actor.ammo.set(rack.weapon, {
        magazine: weapon.magSize,
        reserve: weapon.reserve,
      });
      actor.weapon = rack.weapon;
      actor.reloadingUntilMs = 0;
      actor.nextFireAtMs = nowMs + weapon.switchMs;
      this.weaponRackReadyAt.set(rack.id, nowMs + rack.respawn * 1000);
      return reply(true);
    }

    if (event.action === "ammo") {
      const crate = TOWN_SQUARE.gameLayer.ammoCrates.find(
        (item) => item.id === event.targetId,
      );
      if (!crate) return reply(false, "not_found");
      if (!this.inRange(actor, crate.position)) return reply(false, "out_of_range");
      if (nowMs < (this.ammoCrateReadyAt.get(crate.id) ?? 0)) {
        return reply(false, "cooldown");
      }

      let refilled = false;
      for (const [weaponId, ammo] of actor.ammo) {
        const weapon = this.config.weapons[weaponId];
        if (!weapon || weapon.pool !== crate.pool) continue;
        if (ammo.reserve === null || weapon.reserve === null) continue;
        if (ammo.reserve >= weapon.reserve) continue;
        ammo.reserve = weapon.reserve;
        refilled = true;
      }
      if (!refilled) return reply(false, "no_need");
      this.ammoCrateReadyAt.set(crate.id, nowMs + crate.respawn * 1000);
      return reply(true);
    }

    return reply(false, "unsupported");
  }

  private inRange(actor: ActorState, position: { x: number; z: number }): boolean {
    return (
      Math.hypot(actor.position.x - position.x, actor.position.z - position.z) <=
      INTERACT.RANGE_M
    );
  }

  sync(room: RoomSnapshot, events: ServerEvent[] = []): void {
    for (const event of events) {
      if (event.type === "round_started") {
        const guardCount = room.players.filter(
          (player) => player.role === ROLE.GUARD && player.connection === "connected",
        ).length;
        const balance = balanceForGuards(guardCount);
        for (const actor of this.actors.values()) {
          this.resetActor(actor, room, balance);
        }
        this.spawnMonsters();
      } else if (
        event.type === "phase_changed" &&
        event.phase !== ROOM_PHASE.FIGHTING
      ) {
        // 非战斗阶段清场，避免守卫视角里残留上一回合的小怪/导弹
        this.monsters.clear();
        this.missiles.clear();
      } else if (event.type === "player_respawned") {
        const actor = this.actors.get(event.playerId);
        if (actor) this.resetActor(actor, room);
      } else if (event.type === "guard_down") {
        const actor = this.actors.get(event.playerId);
        if (actor) {
          actor.hp = 0;
          this.stop(actor);
        }
      } else if (
        event.type === "player_disconnected" ||
        event.type === "player_reconnected"
      ) {
        const actor = this.actors.get(event.playerId);
        if (actor) {
          this.stop(actor);
          if (event.type === "player_reconnected") actor.sequence = 0;
        }
      }
    }

    const playerIds = new Set(room.players.map((player) => player.id));
    for (const playerId of this.actors.keys()) {
      if (!playerIds.has(playerId)) this.actors.delete(playerId);
    }

    for (const player of room.players) {
      const existing = this.actors.get(player.id);
      if (existing) {
        existing.role = player.role;
        continue;
      }
      const actor: ActorState = {
        playerId: player.id,
        role: player.role,
        sequence: 0,
        position: { x: 0, y: 0, z: 0 },
        velocity: { x: 0, y: 0, z: 0 },
        yaw: 0,
        pitch: 0,
        hp: COMBAT.GUARD_MAX_HP,
        maxHp: COMBAT.GUARD_MAX_HP,
        weapon: "pistol",
        ammo: new Map(),
        reloadingUntilMs: 0,
        nextFireAtMs: 0,
        stompReadyAtMs: 0,
        stompCooldownMult: 1,
        stompImpactAtMs: null,
        breathReadyAtMs: 0,
        breathImpactAtMs: null,
        breathEffectEndsAtMs: 0,
        breathDirection: null,
        bossPhase: 1,
        burnUntilMs: 0,
        burnDps: 0,
        input: null,
        lastInputAtMs: 0,
        velY: 0,
        grounded: true,
        jumpHeld: false,
        missileReadyAtMs: 0,
        stunUntilMs: 0,
        stunMeter: 0,
        stunLastHitAtMs: 0,
        stunImmuneUntilMs: 0,
        summonedPhases: [],
      };
      this.resetActor(actor, room);
      this.actors.set(player.id, actor);
    }
  }

  tick(room: RoomSnapshot, nowMs: number): CombatOutcome {
    const outcome: CombatOutcome = {
      events: [],
      killedGuards: [],
      bossDefeated: false,
      skillHits: 0,
    };
    const dt = 1 / PROTOCOL.TICK_RATE;
    const players = new Map(room.players.map((player) => [player.id, player]));

    for (const actor of this.actors.values()) {
      const player = players.get(actor.playerId);
      if (
        !player ||
        player.connection !== "connected" ||
        !player.alive ||
        actor.hp <= 0
      ) {
        this.stop(actor);
        continue;
      }

      if (actor.reloadingUntilMs > 0 && nowMs >= actor.reloadingUntilMs) {
        this.finishReload(actor);
      }

      // 灼烧按 tick 扣血；出生保护期间免疫，且不依赖玩家是否仍在发送输入。
      if (actor.role === ROLE.GUARD) {
        if (actor.burnUntilMs > 0 && nowMs >= actor.burnUntilMs) {
          actor.burnUntilMs = 0;
          actor.burnDps = 0;
        }
        if (actor.burnUntilMs > nowMs && player.protectedUntilMs <= nowMs) {
          actor.hp = Math.max(0, actor.hp - actor.burnDps * dt);
          if (actor.hp <= 0) {
            actor.hp = 0;
            actor.burnUntilMs = 0;
            this.stop(actor);
            outcome.killedGuards.push(actor.playerId);
            continue;
          }
        }
      }

      // 硬直结束时清空字段，保证快照语义恒为「>0 即正在硬直」。
      if (
        actor.role === ROLE.BOSS &&
        actor.stunUntilMs > 0 &&
        nowMs >= actor.stunUntilMs
      ) {
        actor.stunUntilMs = 0;
      }

      // 硬直值延迟衰减：停火一段时间后自动回落，避免长期残留在临界值。
      if (
        actor.role === ROLE.BOSS &&
        actor.stunMeter > 0 &&
        actor.stunUntilMs <= nowMs &&
        nowMs - actor.stunLastHitAtMs > this.config.stun.decayDelayMs
      ) {
        actor.stunMeter = Math.max(
          0,
          actor.stunMeter - this.config.stun.decayPerSec * dt,
        );
      }

      if (!actor.input || nowMs - actor.lastInputAtMs > MOVEMENT.INPUT_TIMEOUT_MS) {
        this.stop(actor);
        // 输入断流时仍要让角色把重力走完，避免悬停在空中。
        this.stepVertical(actor, dt, nowMs);
        continue;
      }

      const isBoss = actor.role === ROLE.BOSS;
      // 硬直：Boss 原地瘫痪，期间无法移动、跳跃或施法。
      const stunned = isBoss && actor.stunUntilMs > nowMs;
      const sprinting =
        !isBoss && (actor.input.buttons & INPUT_BUTTON.SPRINT) !== 0;
      const phaseMoveMult = isBoss ? this.phaseFor(actor).config.moveSpeedMult : 1;
      const speed = stunned
        ? 0
        : (isBoss ? MOVEMENT.BOSS_SPEED_MPS : MOVEMENT.GUARD_SPEED_MPS) *
          (sprinting ? MOVEMENT.SPRINT_MULTIPLIER : 1) *
          phaseMoveMult;
      const radius = isBoss ? MOVEMENT.BOSS_RADIUS_M : MOVEMENT.GUARD_RADIUS_M;
      const solidBoxes = isBoss ? BOSS_SOLID_BOXES : SOLID_BOXES;
      // 异常重叠保护：出生/传送/贴角残留时先推出实心体，避免原地卡死。
      if (
        this.isBlocked(
          actor.position.x,
          actor.position.z,
          radius,
          actor.position.y,
          solidBoxes,
        )
      ) {
        const fixed = depenetrateCircle(
          actor.position.x,
          actor.position.z,
          radius,
          solidBoxes,
          actor.position.y,
        );
        actor.position.x = this.clampToWorld(
          fixed.x,
          radius,
          TOWN_SQUARE.world.area.width / 2,
        );
        actor.position.z = this.clampToWorld(
          fixed.z,
          radius,
          TOWN_SQUARE.world.area.depth / 2,
        );
      }
      // CS 风格水平运动：地面摩擦 + 加速度上限，空中保留动量、只留极弱修正。
      // 与服务端/客户端共用 accelerateHorizontal，保证预测与权威逐字一致。
      const nextVel = accelerateHorizontal(
        { x: actor.velocity.x, z: actor.velocity.z },
        actor.input.move,
        speed,
        actor.grounded,
        dt,
      );
      const desiredX = actor.position.x + nextVel.x * dt;
      const desiredZ = actor.position.z + nextVel.z * dt;
      const clampedX = this.clampToWorld(
        desiredX,
        radius,
        TOWN_SQUARE.world.area.width / 2,
      );
      const clampedZ = this.clampToWorld(
        desiredZ,
        radius,
        TOWN_SQUARE.world.area.depth / 2,
      );
      // 阻挡判定带当前高度：站在屋顶/箱顶上时，不再被脚下的墙体或箱子卡住。
      // resolvePlanarMove 内建轴向滑动与绕角辅助，贴住箱子角时不会完全停死。
      const move = resolvePlanarMove(
        actor.position.x,
        actor.position.z,
        clampedX - actor.position.x,
        clampedZ - actor.position.z,
        (candidateX, candidateZ) =>
          this.isBlocked(
            candidateX,
            candidateZ,
            radius,
            actor.position.y,
            solidBoxes,
          ),
      );
      // 撞墙或撞地图边界时该轴速度归零，避免贴墙持续蓄速
      if (move.hitX || clampedX !== desiredX) nextVel.x = 0;
      if (move.hitZ || clampedZ !== desiredZ) nextVel.z = 0;

      actor.velocity = {
        x: nextVel.x,
        y: 0,
        z: nextVel.z,
      };
      actor.position.x = move.x;
      actor.position.z = move.z;
      actor.yaw = actor.input.yaw;
      actor.pitch = actor.input.pitch;

      // 垂直方向：跳跃边沿 + 重力 + 落地 + 走出边缘坠落（服务端权威）。
      this.stepVertical(actor, dt, nowMs);
      actor.velocity.y = actor.velY;

      if (room.phase === ROOM_PHASE.FIGHTING) {
        if ((actor.input.buttons & INPUT_BUTTON.RELOAD) !== 0) {
          this.startReload(actor, nowMs);
        }
        if ((actor.input.buttons & INPUT_BUTTON.FIRE) !== 0) {
          this.tryFire(actor, room, nowMs, outcome);
        }
      }
    }

    // 导弹飞行、追踪与结算：在玩家开火（拦截）之后推进。
    this.stepMissiles(players, nowMs, outcome);

    // AI 小怪在玩家移动之后决策：追击 / 攻击 / 脱战返回。
    this.tickMonsters(room, players, nowMs, outcome);

    for (const actor of this.actors.values()) {
      if (actor.stompImpactAtMs === null || nowMs < actor.stompImpactAtMs) continue;
      actor.stompImpactAtMs = null;
      if (room.phase !== ROOM_PHASE.FIGHTING || actor.hp <= 0) continue;
      this.resolveStomp(actor, room, players, nowMs, outcome);
    }

    for (const actor of this.actors.values()) {
      if (actor.breathImpactAtMs === null || nowMs < actor.breathImpactAtMs) continue;
      actor.breathImpactAtMs = null;
      if (room.phase !== ROOM_PHASE.FIGHTING || actor.hp <= 0) continue;
      this.resolveBreath(actor, room, players, nowMs, outcome);
    }

    // 阶段切换由服务端按血量比例判定；只在阶段前进时广播一次。
    const boss = this.bossActor(room);
    if (boss && boss.hp > 0 && room.phase === ROOM_PHASE.FIGHTING) {
      const nextPhase = this.phaseFor(boss).index;
      if (nextPhase > boss.bossPhase) {
        boss.bossPhase = nextPhase;
        outcome.events.push({
          type: "boss_phase_changed",
          bossId: boss.playerId,
          phase: nextPhase,
          hpRatio: boss.maxHp > 0 ? boss.hp / boss.maxHp : 0,
          atMs: nowMs,
        });
        // 阶段配置声明 mobSummon 时，召唤小怪强化场面压力。
        const phaseConfig = this.config.bossPhases[nextPhase - 1];
        if (phaseConfig?.mobSummon) this.summonMinions(boss, nextPhase);
      }
    }

    return outcome;
  }

  getSnapshot(): ActorSnapshot[] {
    const players: ActorSnapshot[] = [...this.actors.values()]
      .sort((a, b) => a.playerId.localeCompare(b.playerId))
      .map((actor) => {
        const ammo = actor.ammo.get(actor.weapon);
        return {
          playerId: actor.playerId,
          kind: "player" as const,
          sequence: actor.sequence,
          position: { ...actor.position },
          velocity: { ...actor.velocity },
          yaw: actor.yaw,
          pitch: actor.pitch,
          hp: actor.hp,
          maxHp: actor.maxHp,
          weapon: actor.weapon,
          magazine: ammo?.magazine ?? 0,
          reserve: ammo?.reserve ?? null,
          reloadingUntilMs: actor.reloadingUntilMs,
          bossPhase: actor.role === ROLE.BOSS ? actor.bossPhase : 1,
          burnUntilMs: actor.burnUntilMs > 0 ? actor.burnUntilMs : 0,
          stunnedUntilMs: actor.stunUntilMs > 0 ? actor.stunUntilMs : 0,
        };
      });

    // 小怪排在玩家之后：客户端按 kind 分配到不同的渲染槽位。
    const monsters: ActorSnapshot[] = [...this.monsters.values()]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((monster) => ({
        playerId: monster.id,
        kind: "monster" as const,
        sequence: 0,
        position: { ...monster.position },
        velocity: { ...monster.velocity },
        yaw: monster.yaw,
        pitch: 0,
        hp: monster.hp,
        maxHp: monster.maxHp,
        weapon: "pistol" as WeaponId,
        magazine: 0,
        reserve: null,
        reloadingUntilMs: 0,
        bossPhase: 1,
        burnUntilMs: 0,
        stunnedUntilMs: 0,
      }));

    return [...players, ...monsters];
  }

  /** 飞行中的导弹快照；空数组表示当前没有导弹。 */
  getMissiles(): Array<{ id: string; position: Vec3 }> {
    return [...this.missiles.values()].map((missile) => ({
      id: missile.id,
      position: { ...missile.position },
    }));
  }

  private tryFire(
    actor: ActorState,
    room: RoomSnapshot,
    nowMs: number,
    outcome: CombatOutcome,
  ): void {
    if (actor.role !== ROLE.GUARD || actor.hp <= 0) return;
    if (actor.reloadingUntilMs > 0 || nowMs < actor.nextFireAtMs) return;
    const weapon = this.config.weapons[actor.weapon];
    const ammo = actor.ammo.get(actor.weapon);
    if (!weapon || !ammo) return;
    // 空仓仍按住开火时直接进入换弹；备弹耗尽则保持空仓（干火无反馈）。
    if (ammo.magazine <= 0) {
      this.startReload(actor, nowMs);
      return;
    }

    ammo.magazine -= 1;
    // 打空即自动换弹：客户端由快照里的 reloadingUntilMs 驱动动画与机械音。
    if (ammo.magazine <= 0) this.startReload(actor, nowMs);
    actor.nextFireAtMs = nowMs + 60_000 / weapon.rpm;

    const origin: Vec3 = {
      x: actor.position.x,
      y: actor.position.y + COMBAT.GUARD_EYE_HEIGHT_M,
      z: actor.position.z,
    };
    const direction = lookDirection(actor.yaw, actor.pitch);
    const target = this.bossActor(room);

    let distance = weapon.range;
    let hit: ActorState | null = null;
    let hitMonster: MonsterState | null = null;
    let hitMissile: MissileState | null = null;
    let hitZone: "body" | "head" | "core" | "missile" | undefined;
    let damageMult = 1;
    let stunContribution = 0;
    if (target && target.hp > 0) {
      // 多球体身体命中：取最近的一个球面作为弹着点，尽量贴合模型轮廓。
      let bodyFar: number | null = null;
      for (const sphere of BOSS_BODY_SPHERES) {
        const range = raySphereRange(
          origin,
          direction,
          this.weakpointPosition(target, sphere),
          sphere.radius,
        );
        if (!range || range.near > weapon.range) continue;
        if (range.near < distance) {
          distance = range.near;
          hit = target;
          hitZone = "body";
          damageMult = 1;
          stunContribution = 0;
        }
        bodyFar = bodyFar === null ? range.far : Math.max(bodyFar, range.far);
      }
      // 弱点优先：瞄到头/核心就算命中弱点，即使躯干表面更近。
      // 但弱点必须在身体远侧表面之前，禁止隔着身体打背后的核心。
      let bestWeakpoint: { distance: number; index: number } | null = null;
      for (const [index, weakpoint] of this.config.weakpoints.entries()) {
        const point = this.weakpointPosition(target, weakpoint.offset);
        const range = raySphereRange(origin, direction, point, weakpoint.radius);
        if (!range || range.near > weapon.range) continue;
        if (bodyFar !== null && range.near > bodyFar + 0.01) continue;
        if (!bestWeakpoint || range.near < bestWeakpoint.distance) {
          bestWeakpoint = { distance: range.near, index };
        }
      }
      if (bestWeakpoint) {
        const weakpoint = this.config.weakpoints[bestWeakpoint.index]!;
        distance = bestWeakpoint.distance;
        hit = target;
        hitZone = weakpoint.id === "head" ? "head" : "core";
        damageMult = weakpoint.damageMult;
        stunContribution = weakpoint.stunContribution;
      }
    }

    // 小怪与 Boss 共享同一条弹道，取最近命中；被墙挡住则以墙为准。
    for (const monster of this.monsters.values()) {
      if (monster.hp <= 0) continue;
      const hitDistance = raySphereDistance(
        origin,
        direction,
        {
          x: monster.position.x,
          y: monster.position.y + MONSTER.HIT_CENTER_Y_M,
          z: monster.position.z,
        },
        MONSTER.HIT_RADIUS_M,
      );
      if (hitDistance !== null && hitDistance <= weapon.range && hitDistance < distance) {
        distance = hitDistance;
        hit = null;
        hitMonster = monster;
      }
    }

    // 可拦截导弹：与角色共用一条弹道，最近命中优先。
    for (const missile of this.missiles.values()) {
      const missileDistance = raySphereDistance(
        origin,
        direction,
        missile.position,
        this.config.missiles.radius,
      );
      if (
        missileDistance === null ||
        missileDistance > weapon.range ||
        missileDistance >= distance
      ) {
        continue;
      }
      distance = missileDistance;
      hit = null;
      hitMonster = null;
      hitMissile = missile;
      hitZone = "missile";
      damageMult = 1;
      stunContribution = 0;
    }

    const wallHit = rayWallHit(origin, direction, weapon.range);
    let hitNormal: Vec3 | undefined;
    let hitSurface: "concrete" | "wood" | "metal" | "grass" | "fabric" | "plastic" | "stone" | undefined;
    if (wallHit !== null && wallHit.distance < distance) {
      distance = wallHit.distance;
      hit = null;
      hitMonster = null;
      hitMissile = null;
      hitZone = undefined;
      hitNormal = wallHit.normal;
      hitSurface = wallHit.surfaceKind as typeof hitSurface;
    }

    // 地面 y=0：碰撞体列表里没有地板，朝地面射击必须单独求交，
    // 否则街道上不会出现弹孔/火花（广场 12m 内是石板，外面是草地）。
    if (direction.y < -1e-4) {
      const groundDistance = -origin.y / direction.y;
      if (groundDistance > 0 && groundDistance < distance) {
        distance = groundDistance;
        hit = null;
        hitMonster = null;
        hitMissile = null;
        hitZone = undefined;
        const px = origin.x + direction.x * groundDistance;
        const pz = origin.z + direction.z * groundDistance;
        hitNormal = { x: 0, y: 1, z: 0 };
        hitSurface = Math.hypot(px, pz) <= 12 ? "stone" : "grass";
      }
    }

    let damage = 0;
    if (hitMissile) {
      this.missiles.delete(hitMissile.id);
      outcome.events.push({
        type: "missile_detonated",
        missileId: hitMissile.id,
        position: { ...hitMissile.position },
        radius: this.config.missiles.radius,
        intercepted: true,
        atMs: nowMs,
      });
    } else if (hit) {
      const stunned = hit.stunUntilMs > nowMs;
      damage = Math.round(
        weapon.damage *
          damageMult *
          (stunned ? this.config.stun.damageTakenMult : 1),
      );
      hit.hp = Math.max(0, hit.hp - damage);
      // 带 stunContribution 的弱点累积硬直；硬直期间免疫，结束后有免疫期，避免连续锁死。
      if (stunContribution > 0 && hit.hp > 0) {
        hit.stunMeter += weapon.damage * stunContribution;
        hit.stunLastHitAtMs = nowMs;
        if (
          hit.stunMeter >= this.config.stun.threshold &&
          nowMs >= hit.stunImmuneUntilMs
        ) {
          const stun = this.config.stun;
          hit.stunMeter = 0;
          hit.stunUntilMs = nowMs + stun.durationMs;
          hit.stunImmuneUntilMs = hit.stunUntilMs + stun.immunityMs;
          // 硬直打断当前技能前摇
          hit.stompImpactAtMs = null;
          hit.breathImpactAtMs = null;
          outcome.events.push({
            type: "boss_stunned",
            bossId: hit.playerId,
            untilMs: hit.stunUntilMs,
            atMs: nowMs,
          });
        }
      }
      if (hit.hp <= 0) outcome.bossDefeated = true;
    } else if (hitMonster) {
      damage = weapon.damage;
      hitMonster.hp = Math.max(0, hitMonster.hp - damage);
      if (hitMonster.hp <= 0) {
        hitMonster.hp = 0;
        hitMonster.respawnAtMs = nowMs + MONSTER.RESPAWN_MS;
        this.haltMonster(hitMonster);
      }
    }

    outcome.events.push({
      type: "shot_fired",
      playerId: actor.playerId,
      weapon: actor.weapon,
      from: origin,
      to: {
        x: origin.x + direction.x * distance,
        y: origin.y + direction.y * distance,
        z: origin.z + direction.z * distance,
      },
      hitPlayerId: hit?.playerId ?? hitMonster?.id ?? null,
      damage,
      atMs: nowMs,
      hitNormal,
      hitSurface,
      ...(hitZone ? { hitZone } : {}),
    });
  }

  /** Boss 局部偏移 → 世界坐标（x=右、y=上、z=前；服务端前向为 -Z）。 */
  private weakpointPosition(
    boss: ActorState,
    offset: { x: number; y: number; z: number },
  ): Vec3 {
    const forwardX = -Math.sin(boss.yaw);
    const forwardZ = -Math.cos(boss.yaw);
    const rightX = Math.cos(boss.yaw);
    const rightZ = -Math.sin(boss.yaw);
    return {
      x: boss.position.x + rightX * offset.x + forwardX * offset.z,
      y: boss.position.y + offset.y,
      z: boss.position.z + rightZ * offset.x + forwardZ * offset.z,
    };
  }

  private resolveStomp(
    boss: ActorState,
    room: RoomSnapshot,
    players: Map<string, RoomSnapshot["players"][number]>,
    nowMs: number,
    outcome: CombatOutcome,
  ): void {
    const { stomp } = this.config;
    const damageMult = this.phaseFor(boss).config.damageMult ?? 1;
    for (const target of this.actors.values()) {
      if (target.role !== ROLE.GUARD || target.hp <= 0) continue;
      const player = players.get(target.playerId);
      if (!player || !player.alive || player.connection !== "connected") continue;
      if (player.protectedUntilMs > nowMs) continue;

      const distance = Math.hypot(
        target.position.x - boss.position.x,
        target.position.z - boss.position.z,
      );
      if (distance > stomp.radius) continue;

      const ratio = distance / stomp.radius;
      const damage = Math.round(
        (stomp.centerDamage + (stomp.edgeDamage - stomp.centerDamage) * ratio) *
          damageMult,
      );
      target.hp = Math.max(0, target.hp - damage);
      outcome.skillHits += 1;
      if (target.hp <= 0) {
        target.hp = 0;
        this.stop(target);
        outcome.killedGuards.push(target.playerId);
      }
    }
  }

  /** 喷射：方向已在前摇开始时锁定，命中视线内的守卫并附加灼烧。 */
  private resolveBreath(
    boss: ActorState,
    _room: RoomSnapshot,
    players: Map<string, RoomSnapshot["players"][number]>,
    nowMs: number,
    outcome: CombatOutcome,
  ): void {
    const direction = boss.breathDirection;
    if (!direction) return;
    const { breath } = this.config;
    const damageMult = this.phaseFor(boss).config.damageMult ?? 1;
    const damage = Math.round(
      breath.damagePerSec * (breath.beamDurationMs / 1000) * damageMult,
    );
    const origin: Vec3 = {
      x: boss.position.x,
      y: boss.position.y + COMBAT.BOSS_HIT_CENTER_Y_M,
      z: boss.position.z,
    };

    for (const target of this.actors.values()) {
      if (target.role !== ROLE.GUARD || target.hp <= 0) continue;
      const player = players.get(target.playerId);
      if (!player || !player.alive || player.connection !== "connected") continue;
      if (player.protectedUntilMs > nowMs) continue;

      const dx = target.position.x - origin.x;
      const dz = target.position.z - origin.z;
      const along = dx * direction.x + dz * direction.z;
      if (along < 0 || along > breath.range) continue;
      const perpendicular = Math.abs(-dx * direction.z + dz * direction.x);
      if (perpendicular > breath.beamHalfWidthM + MOVEMENT.GUARD_RADIUS_M) continue;

      const distance = Math.hypot(dx, dz);
      if (distance > 1e-4) {
        const wall = rayWallDistance(
          origin,
          { x: dx / distance, y: 0, z: dz / distance },
          distance,
        );
        if (wall !== null && wall < distance - 0.1) continue;
      }

      target.hp = Math.max(0, target.hp - damage);
      target.burnUntilMs = nowMs + breath.burnDurationMs;
      target.burnDps = breath.burnDps;
      outcome.skillHits += 1;
      if (target.hp <= 0) {
        target.hp = 0;
        this.stop(target);
        outcome.killedGuards.push(target.playerId);
      }
    }
  }

  /* --------------------------- Boss 导弹 --------------------------- */

  /** 导弹飞行一步：追踪目标、撞墙/落地/直击/超时后爆炸。 */
  private stepMissiles(
    players: Map<string, RoomSnapshot["players"][number]>,
    nowMs: number,
    outcome: CombatOutcome,
  ): void {
    if (this.missiles.size === 0) return;
    const dt = 1 / PROTOCOL.TICK_RATE;
    const config = this.config.missiles;

    for (const missile of [...this.missiles.values()]) {
      const targetActor = missile.targetId
        ? this.actors.get(missile.targetId)
        : undefined;
      if (targetActor && targetActor.role === ROLE.GUARD && targetActor.hp > 0) {
        missile.target = {
          x: targetActor.position.x,
          y: targetActor.position.y + 1.1,
          z: targetActor.position.z,
        };
      }

      // 转向：指数收敛到目标方向，保留弧线追踪手感。
      const dx = missile.target.x - missile.position.x;
      const dy = missile.target.y - missile.position.y;
      const dz = missile.target.z - missile.position.z;
      const length = Math.hypot(dx, dy, dz);
      if (length > 1e-4) {
        const steer = 1 - Math.exp(-config.turnRate * dt);
        missile.velocity.x += ((dx / length) * config.speed - missile.velocity.x) * steer;
        missile.velocity.y += ((dy / length) * config.speed - missile.velocity.y) * steer;
        missile.velocity.z += ((dz / length) * config.speed - missile.velocity.z) * steer;
      }

      const stepX = missile.velocity.x * dt;
      const stepY = missile.velocity.y * dt;
      const stepZ = missile.velocity.z * dt;
      const stepLength = Math.hypot(stepX, stepY, stepZ);
      if (stepLength <= 1e-5) {
        this.detonateMissile(missile, { ...missile.position }, players, nowMs, outcome, false);
        continue;
      }

      // 撞墙：沿本帧位移做射线，命中点即爆炸点。
      const wallHit = rayWallHit(
        missile.position,
        { x: stepX / stepLength, y: stepY / stepLength, z: stepZ / stepLength },
        stepLength,
      );
      if (wallHit !== null) {
        this.detonateMissile(
          missile,
          {
            x: missile.position.x + (stepX / stepLength) * wallHit.distance,
            y: missile.position.y + (stepY / stepLength) * wallHit.distance,
            z: missile.position.z + (stepZ / stepLength) * wallHit.distance,
          },
          players,
          nowMs,
          outcome,
          false,
        );
        continue;
      }

      missile.position = {
        x: missile.position.x + stepX,
        y: missile.position.y + stepY,
        z: missile.position.z + stepZ,
      };

      // 落地或直击守卫 → 原地爆炸；到达寿命同样爆炸。
      let touched = missile.position.y <= 0.2;
      if (!touched) {
        for (const guard of this.actors.values()) {
          if (guard.role !== ROLE.GUARD || guard.hp <= 0) continue;
          const dist = Math.hypot(
            guard.position.x - missile.position.x,
            guard.position.y + 1.1 - missile.position.y,
            guard.position.z - missile.position.z,
          );
          if (dist <= 0.95) {
            touched = true;
            break;
          }
        }
      }
      if (touched || nowMs >= missile.detonateAtMs) {
        this.detonateMissile(
          missile,
          { ...missile.position, y: Math.max(0.2, missile.position.y) },
          players,
          nowMs,
          outcome,
          false,
        );
      }
    }
  }

  /** 导弹爆炸：按距离衰减结算溅射伤害，并广播爆炸表现。 */
  private detonateMissile(
    missile: MissileState,
    position: Vec3,
    players: Map<string, RoomSnapshot["players"][number]>,
    nowMs: number,
    outcome: CombatOutcome,
    intercepted: boolean,
  ): void {
    this.missiles.delete(missile.id);
    const config = this.config.missiles;
    const owner = this.actors.get(missile.ownerId);
    const damageMult = owner ? (this.phaseFor(owner).config.damageMult ?? 1) : 1;
    let hits = 0;

    if (!intercepted) {
      for (const target of this.actors.values()) {
        if (target.role !== ROLE.GUARD || target.hp <= 0) continue;
        const player = players.get(target.playerId);
        if (!player || !player.alive || player.connection !== "connected") continue;
        if (player.protectedUntilMs > nowMs) continue;
        const distance = Math.hypot(
          target.position.x - position.x,
          target.position.y + 1.1 - position.y,
          target.position.z - position.z,
        );
        if (distance > config.splashRadius) continue;
        const falloff =
          1 - (distance / config.splashRadius) * (1 - config.edgeDamageMult);
        const damage = Math.max(
          1,
          Math.round(config.directDamage * falloff * damageMult),
        );
        target.hp = Math.max(0, target.hp - damage);
        hits += 1;
        if (target.hp <= 0) {
          target.hp = 0;
          this.stop(target);
          outcome.killedGuards.push(target.playerId);
        }
      }
    }

    outcome.skillHits += hits;
    outcome.events.push({
      type: "missile_detonated",
      missileId: missile.id,
      position,
      radius: config.splashRadius,
      intercepted,
      atMs: nowMs,
    });
  }

  /** 阶段推进时召唤小怪：围绕 Boss 出生，受总数上限约束。 */
  private summonMinions(boss: ActorState, phase: number): void {
    if (boss.summonedPhases.includes(phase)) return;
    boss.summonedPhases.push(phase);
    const count = Math.min(2, MAX_MONSTERS - this.monsters.size);
    const halfWidth = TOWN_SQUARE.world.area.width / 2;
    const halfDepth = TOWN_SQUARE.world.area.depth / 2;

    for (let index = 0; index < count; index += 1) {
      const angle = (Math.PI * 2 * index) / Math.max(1, count) + phase * 1.7;
      const home: Vec3 = {
        x: this.clampToWorld(
          boss.position.x + Math.cos(angle) * 6,
          MONSTER.RADIUS_M,
          halfWidth,
        ),
        y: 0,
        z: this.clampToWorld(
          boss.position.z + Math.sin(angle) * 6,
          MONSTER.RADIUS_M,
          halfDepth,
        ),
      };
      const patrol: Vec3[] = [0, 1, 2, 3].map((step) => {
        const ring = (Math.PI * 2 * step) / 4 + angle;
        return {
          x: home.x + Math.cos(ring) * MONSTER.PATROL_RADIUS_M,
          y: 0,
          z: home.z + Math.sin(ring) * MONSTER.PATROL_RADIUS_M,
        };
      });
      const id = `monster:summon:${phase}:${index}`;
      this.monsters.set(id, {
        id,
        spawnerId: `summon:${phase}`,
        home,
        patrol,
        patrolIndex: index % patrol.length,
        position: { ...home },
        velocity: { x: 0, y: 0, z: 0 },
        yaw: Math.atan2(home.x, home.z),
        hp: MONSTER.MAX_HP,
        maxHp: MONSTER.MAX_HP,
        mode: "patrol",
        targetId: null,
        lastSeenAtMs: 0,
        nextAttackAtMs: 0,
        respawnAtMs: 0,
      });
    }
  }

  /** 当前血量比例对应的阶段编号与配置。 */
  private phaseFor(actor: ActorState): { index: number; config: BossPhaseConfig } {
    const phases = this.config.bossPhases;
    const ratio = actor.maxHp > 0 ? actor.hp / actor.maxHp : 0;
    let index = phases.findIndex((phase) => ratio > phase.hpAbove);
    if (index < 0) index = phases.length - 1;
    const config = phases[index] ?? phases[phases.length - 1]!;
    return { index: index + 1, config };
  }

  /** 技能方向：优先使用客户端瞄准方向（投影到 XZ），否则回退到角色朝向。 */
  private aimDirection(actor: ActorState, aim: Vec3): Vec3 {
    const length = Math.hypot(aim.x, aim.z);
    if (length > 1e-4) {
      return { x: aim.x / length, y: 0, z: aim.z / length };
    }
    return { x: -Math.sin(actor.yaw), y: 0, z: -Math.cos(actor.yaw) };
  }

  private startReload(actor: ActorState, nowMs: number): void {
    if (actor.role !== ROLE.GUARD || actor.reloadingUntilMs > 0) return;
    const weapon = this.config.weapons[actor.weapon];
    const ammo = actor.ammo.get(actor.weapon);
    if (!weapon || !ammo || ammo.magazine >= weapon.magSize) return;
    if (ammo.reserve !== null && ammo.reserve <= 0) return;
    actor.reloadingUntilMs = nowMs + weapon.reloadMs;
  }

  private finishReload(actor: ActorState): void {
    actor.reloadingUntilMs = 0;
    const weapon = this.config.weapons[actor.weapon];
    const ammo = actor.ammo.get(actor.weapon);
    if (!weapon || !ammo) return;
    const needed = weapon.magSize - ammo.magazine;
    const available =
      ammo.reserve === null ? needed : Math.min(needed, ammo.reserve);
    ammo.magazine += available;
    if (ammo.reserve !== null) ammo.reserve -= available;
  }

  /* --------------------------- AI 小怪 --------------------------- */

  /** 回合开始按地图 spawners 配置生成小怪：数量与位置完全由关卡数据驱动。 */
  private spawnMonsters(): void {
    this.monsters.clear();
    this.missiles.clear();
    for (const spawner of TOWN_SQUARE.gameLayer.spawners) {
      const count = Math.max(1, spawner.count);
      for (let index = 0; index < count; index += 1) {
        const ring = (Math.PI * 2 * index) / count;
        const x = spawner.position.x + Math.cos(ring) * 2.4;
        const z = spawner.position.z + Math.sin(ring) * 2.4;
        const home: Vec3 = { x, y: 0, z };
        const patrol: Vec3[] = [0, 1, 2, 3].map((step) => {
          const angle = (Math.PI * 2 * step) / 4 + ring;
          return {
            x: home.x + Math.cos(angle) * MONSTER.PATROL_RADIUS_M,
            y: 0,
            z: home.z + Math.sin(angle) * MONSTER.PATROL_RADIUS_M,
          };
        });
        const id = `monster:${spawner.id}:${index}`;
        this.monsters.set(id, {
          id,
          spawnerId: spawner.id,
          home,
          patrol,
          patrolIndex: (index * 2) % patrol.length,
          position: { ...home },
          velocity: { x: 0, y: 0, z: 0 },
          // 出生时朝向广场中心，避免一开始就背对守卫
          yaw: Math.atan2(x, z),
          hp: MONSTER.MAX_HP,
          maxHp: MONSTER.MAX_HP,
          mode: "patrol",
          targetId: null,
          lastSeenAtMs: 0,
          nextAttackAtMs: 0,
          respawnAtMs: 0,
        });
      }
    }
  }

  private tickMonsters(
    room: RoomSnapshot,
    players: Map<string, RoomSnapshot["players"][number]>,
    nowMs: number,
    outcome: CombatOutcome,
  ): void {
    if (this.monsters.size === 0) return;
    const dt = 1 / PROTOCOL.TICK_RATE;
    const fighting = room.phase === ROOM_PHASE.FIGHTING;

    for (const monster of this.monsters.values()) {
      if (monster.hp <= 0) {
        if (fighting && monster.respawnAtMs > 0 && nowMs >= monster.respawnAtMs) {
          this.reviveMonster(monster);
        }
        continue;
      }
      if (!fighting) {
        this.haltMonster(monster);
        continue;
      }

      const seen = this.pickMonsterTarget(monster, players, nowMs);
      if (seen) {
        monster.targetId = seen.playerId;
        monster.lastSeenAtMs = nowMs;
      }

      const targetId = monster.targetId;
      const targetActor =
        targetId !== null && nowMs - monster.lastSeenAtMs <= MONSTER.CHASE_MEMORY_MS
          ? this.actors.get(targetId)
          : undefined;
      const targetAlive = targetActor && targetActor.hp > 0 ? targetActor : null;

      const homeDistance = Math.hypot(
        monster.position.x - monster.home.x,
        monster.position.z - monster.home.z,
      );
      if (homeDistance > MONSTER.LEASH_RADIUS_M) {
        monster.targetId = null;
        monster.mode = "return";
      }

      if (monster.mode === "return") {
        if (this.moveMonster(monster, monster.home, MONSTER.CHASE_SPEED_MPS, dt)) {
          monster.mode = "patrol";
        }
        continue;
      }

      if (targetAlive) {
        const distance = Math.hypot(
          targetAlive.position.x - monster.position.x,
          targetAlive.position.z - monster.position.z,
        );
        if (distance <= MONSTER.ATTACK_RANGE_M) {
          monster.mode = "attack";
          this.haltMonster(monster);
          this.turnMonster(monster, targetAlive.position, dt);
          if (nowMs >= monster.nextAttackAtMs) {
            monster.nextAttackAtMs = nowMs + MONSTER.ATTACK_INTERVAL_MS;
            this.monsterStrike(monster, targetAlive, players, nowMs, outcome);
          }
        } else {
          monster.mode = "chase";
          this.moveMonster(monster, targetAlive.position, MONSTER.CHASE_SPEED_MPS, dt);
        }
        continue;
      }

      monster.mode = "patrol";
      monster.targetId = null;
      const waypoint = monster.patrol[monster.patrolIndex] ?? monster.home;
      if (this.moveMonster(monster, waypoint, MONSTER.PATROL_SPEED_MPS, dt)) {
        monster.patrolIndex = (monster.patrolIndex + 1) % monster.patrol.length;
      }
    }
  }

  /** 视锥内最近的守卫；贴身距离与视锥外都需要视线无遮挡。 */
  private pickMonsterTarget(
    monster: MonsterState,
    players: Map<string, RoomSnapshot["players"][number]>,
    nowMs: number,
  ): ActorState | null {
    const facingX = -Math.sin(monster.yaw);
    const facingZ = -Math.cos(monster.yaw);
    let best: ActorState | null = null;
    let bestDistance: number = MONSTER.SENSE_RADIUS_M;

    for (const candidate of this.actors.values()) {
      if (candidate.role !== ROLE.GUARD || candidate.hp <= 0) continue;
      const player = players.get(candidate.playerId);
      if (!player || !player.alive || player.connection !== "connected") continue;
      if (player.protectedUntilMs > nowMs) continue;

      const dx = candidate.position.x - monster.position.x;
      const dz = candidate.position.z - monster.position.z;
      const distance = Math.hypot(dx, dz);
      if (distance > bestDistance) continue;

      if (distance > MONSTER.SENSE_NEAR_M && distance > 1e-4) {
        const forward = (dx * facingX + dz * facingZ) / distance;
        if (forward < Math.cos(MONSTER.SENSE_HALF_ANGLE_RAD)) continue;
        const wall = rayWallDistance(
          { x: monster.position.x, y: MONSTER.HIT_CENTER_Y_M, z: monster.position.z },
          { x: dx / distance, y: 0, z: dz / distance },
          distance,
        );
        if (wall !== null && wall < distance - 0.2) continue;
      }

      best = candidate;
      bestDistance = distance;
    }
    return best;
  }

  private monsterStrike(
    monster: MonsterState,
    target: ActorState,
    players: Map<string, RoomSnapshot["players"][number]>,
    nowMs: number,
    outcome: CombatOutcome,
  ): void {
    const player = players.get(target.playerId);
    if (!player || !player.alive || player.connection !== "connected") return;
    if (player.protectedUntilMs > nowMs) return;

    const distance = Math.hypot(
      target.position.x - monster.position.x,
      target.position.z - monster.position.z,
    );
    if (distance > MONSTER.ATTACK_RANGE_M + 0.4) return;

    target.hp = Math.max(0, target.hp - MONSTER.ATTACK_DAMAGE);
    outcome.events.push({
      type: "monster_attack",
      monsterId: monster.id,
      playerId: target.playerId,
      damage: MONSTER.ATTACK_DAMAGE,
      atMs: nowMs,
      origin: { ...monster.position },
    });
    if (target.hp <= 0) {
      target.hp = 0;
      this.stop(target);
      outcome.killedGuards.push(target.playerId);
    }
  }

  private reviveMonster(monster: MonsterState): void {
    monster.hp = monster.maxHp;
    monster.respawnAtMs = 0;
    monster.targetId = null;
    monster.lastSeenAtMs = 0;
    monster.nextAttackAtMs = 0;
    monster.mode = "return";
    monster.velocity = { x: 0, y: 0, z: 0 };
  }

  /** 朝目标平移一步；返回 true 表示已到达。 */
  private moveMonster(
    monster: MonsterState,
    target: Vec3,
    speed: number,
    dt: number,
  ): boolean {
    const dx = target.x - monster.position.x;
    const dz = target.z - monster.position.z;
    const distance = Math.hypot(dx, dz);
    if (distance < 0.35) {
      this.haltMonster(monster);
      return true;
    }

    this.turnMonster(monster, target, dt);
    const radius = MONSTER.RADIUS_M;
    // 贴角/出生重叠时先推出，避免小怪被建筑角永久卡住。
    if (this.isBlocked(monster.position.x, monster.position.z, radius, monster.position.y)) {
      const fixed = depenetrateCircle(
        monster.position.x,
        monster.position.z,
        radius,
        SOLID_BOXES,
        monster.position.y,
      );
      monster.position.x = this.clampToWorld(
        fixed.x,
        radius,
        TOWN_SQUARE.world.area.width / 2,
      );
      monster.position.z = this.clampToWorld(
        fixed.z,
        radius,
        TOWN_SQUARE.world.area.depth / 2,
      );
    }
    const step = speed * dt;
    const nextX = this.clampToWorld(
      monster.position.x + (dx / distance) * step,
      radius,
      TOWN_SQUARE.world.area.width / 2,
    );
    const nextZ = this.clampToWorld(
      monster.position.z + (dz / distance) * step,
      radius,
      TOWN_SQUARE.world.area.depth / 2,
    );
    const resolvedX = this.isBlocked(nextX, monster.position.z, radius, monster.position.y)
      ? monster.position.x
      : nextX;
    const resolvedZ = this.isBlocked(resolvedX, nextZ, radius, monster.position.y)
      ? monster.position.z
      : nextZ;
    monster.velocity = {
      x: (resolvedX - monster.position.x) / dt,
      y: 0,
      z: (resolvedZ - monster.position.z) / dt,
    };
    monster.position.x = resolvedX;
    monster.position.z = resolvedZ;
    return false;
  }

  private turnMonster(monster: MonsterState, target: Vec3, dt: number): void {
    const dx = target.x - monster.position.x;
    const dz = target.z - monster.position.z;
    if (Math.hypot(dx, dz) < 1e-4) return;
    const desired = Math.atan2(-dx, -dz);
    let diff = desired - monster.yaw;
    while (diff > Math.PI) diff -= Math.PI * 2;
    while (diff < -Math.PI) diff += Math.PI * 2;
    const maxStep = MONSTER.TURN_RATE * dt;
    monster.yaw += Math.max(-maxStep, Math.min(maxStep, diff));
  }

  private haltMonster(monster: MonsterState): void {
    monster.velocity = { x: 0, y: 0, z: 0 };
  }

  private bossActor(room: RoomSnapshot): ActorState | undefined {
    if (!room.bossId) return undefined;
    const actor = this.actors.get(room.bossId);
    return actor && actor.role === ROLE.BOSS ? actor : undefined;
  }

  private resetActor(
    actor: ActorState,
    room: RoomSnapshot,
    balance: RoundBalance = { hpFactor: 1, stompCooldownMult: 1 },
  ): void {
    const player = room.players.find((candidate) => candidate.id === actor.playerId);
    if (!player) return;
    actor.role = player.role;
    actor.position = this.spawnPosition(actor.playerId, player.role, room);
    // 出生朝向：Boss 面朝广场（+Z），守卫面朝 Boss（-Z），核心弱点在 Boss 背后。
    actor.yaw = player.role === ROLE.BOSS ? Math.PI : 0;
    actor.pitch = 0;
    actor.maxHp =
      player.role === ROLE.BOSS
        ? Math.round(this.config.bossHp * balance.hpFactor)
        : COMBAT.GUARD_MAX_HP;
    actor.hp = actor.maxHp;
    actor.weapon = "pistol";
    actor.stompCooldownMult = balance.stompCooldownMult;
    // 守卫只携带手枪出生；冲锋枪/步枪需要从地图武器架拾取。
    actor.ammo = new Map<WeaponId, AmmoState>();
    const pistol = this.config.weapons.pistol;
    if (pistol) {
      actor.ammo.set("pistol", {
        magazine: pistol.magSize,
        reserve: pistol.reserve,
      });
    }
    actor.reloadingUntilMs = 0;
    actor.nextFireAtMs = 0;
    actor.stompReadyAtMs = 0;
    actor.stompImpactAtMs = null;
    actor.breathReadyAtMs = 0;
    actor.breathImpactAtMs = null;
    actor.breathEffectEndsAtMs = 0;
    actor.breathDirection = null;
    actor.bossPhase = 1;
    actor.burnUntilMs = 0;
    actor.burnDps = 0;
    actor.velY = 0;
    actor.grounded = true;
    actor.jumpHeld = false;
    actor.missileReadyAtMs = 0;
    actor.stunUntilMs = 0;
    actor.stunMeter = 0;
    actor.stunLastHitAtMs = 0;
    actor.stunImmuneUntilMs = 0;
    actor.summonedPhases = [];
    this.stop(actor);
  }

  private spawnPosition(playerId: string, role: ActorRole, room: RoomSnapshot): Vec3 {
    const spawnRole = role === ROLE.BOSS ? ROLE.BOSS : ROLE.GUARD;
    const points = TOWN_SQUARE.gameLayer.spawnpoints.filter(
      (point) => point.role === spawnRole,
    );
    const peers = room.players
      .filter((player) => (player.role === ROLE.BOSS ? ROLE.BOSS : ROLE.GUARD) === spawnRole)
      .map((player) => player.id);
    const index = Math.max(0, peers.indexOf(playerId));
    const point = points[index % points.length] ?? TOWN_SQUARE.gameLayer.spawnpoints[0];
    if (!point) return { x: 0, y: 0, z: 0 };
    const lap = Math.floor(index / points.length);
    return {
      x: point.position.x + lap * 1.5,
      y: point.position.y,
      z: point.position.z + lap * 1.5,
    };
  }

  private clampToWorld(value: number, radius: number, halfSize: number): number {
    return Math.max(-halfSize + radius, Math.min(halfSize - radius, value));
  }

  /**
   * 垂直运动：跳跃边沿、重力、落地与边缘坠落。
   * 站立检测复用 world 包的 findStandableTopY，与客户端预测同源。
   */
  private stepVertical(actor: ActorState, dt: number, nowMs: number): void {
    const stunned = actor.role === ROLE.BOSS && actor.stunUntilMs > nowMs;
    const jumpPressed =
      !stunned &&
      actor.input !== null &&
      (actor.input.buttons & INPUT_BUTTON.JUMP) !== 0;
    if (jumpPressed && !actor.jumpHeld && actor.grounded && actor.hp > 0) {
      actor.velY = MOVEMENT.JUMP_SPEED_MPS;
      actor.grounded = false;
    }
    actor.jumpHeld = jumpPressed;

    if (actor.grounded) {
      const supported =
        actor.position.y <= 1e-4 ||
        findStandableTopY(
          actor.position.x,
          actor.position.z,
          actor.position.y - MOVEMENT.STAND_TOLERANCE_M,
          actor.position.y + MOVEMENT.STAND_TOLERANCE_M,
        ) !== null;
      if (supported) return;
      // 脚下已经没有可站立面：走出屋顶/箱顶边缘，开始下落。
      actor.grounded = false;
      actor.velY = 0;
    }

    const prevY = actor.position.y;
    actor.velY -= MOVEMENT.GRAVITY_MPS2 * dt;
    const nextY = prevY + actor.velY * dt;
    if (actor.velY > 0) {
      actor.position.y = nextY;
      return;
    }

    // 下落：检测本 tick 是否穿过某块顶面（带宽防穿透）。
    // 上限带 STAND_TOLERANCE：水平碰撞允许脚底在顶面 12cm 内进入 footprint，
    // 落地判定必须同样宽容，否则会掉进道具内部被卡住。
    const landedTop = findStandableTopY(
      actor.position.x,
      actor.position.z,
      nextY - 0.05,
      prevY + MOVEMENT.STAND_TOLERANCE_M + 1e-3,
    );
    if (nextY <= 0) {
      actor.position.y = 0;
      actor.velY = 0;
      actor.grounded = true;
    } else if (landedTop !== null && nextY <= landedTop) {
      actor.position.y = landedTop;
      actor.velY = 0;
      actor.grounded = true;
    } else {
      actor.position.y = nextY;
    }
  }

  /**
   * 平面阻挡判定。带 baseY：只有比当前高度更高的障碍才阻挡，
   * 因此站在屋顶/箱顶上时不会被脚下的墙体或箱子卡住。
   */
  private isBlocked(
    x: number,
    z: number,
    radius: number,
    baseY = 0,
    boxes: readonly WorldSolidBox[] = SOLID_BOXES,
  ): boolean {
    const halfWidth = TOWN_SQUARE.world.area.width / 2;
    const halfDepth = TOWN_SQUARE.world.area.depth / 2;
    if (
      x - radius < -halfWidth ||
      x + radius > halfWidth ||
      z - radius < -halfDepth ||
      z + radius > halfDepth
    ) {
      return true;
    }
    // 圆 vs AABB：角点按真实圆弧处理，贴墙/绕角时不会再被方形碰撞盒卡住。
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

  private stop(actor: ActorState): void {
    actor.input = null;
    actor.velocity = { x: 0, y: 0, z: 0 };
  }
}
