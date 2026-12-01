import {
  BOSS_SKILL,
  INPUT_BUTTON,
  INTERACT,
  PROTOCOL,
  ROLE,
  ROOM_PHASE,
} from "@boomtown/shared";
import type {
  ActorSnapshot,
  ClientEvent,
  RoomSnapshot,
  ServerEvent,
  Vec3,
  WeaponId,
} from "@boomtown/shared";
import { TOWN_SQUARE } from "@boomtown/world";
import { DEFAULT_COMBAT, P0_WEAPON_IDS } from "./content.js";
import type { BossPhaseConfig, CombatConfig } from "./content.js";

export const MOVEMENT = {
  GUARD_SPEED_MPS: 6,
  BOSS_SPEED_MPS: 4.2,
  SPRINT_MULTIPLIER: 1.4,
  GUARD_RADIUS_M: 0.55,
  BOSS_RADIUS_M: 1.8,
  INPUT_TIMEOUT_MS: 250,
} as const;
// TODO: 服务端也用 shared 包的 MOVEMENT，消除双源；当前保留本文件定义避免破坏既有引用。

export const COMBAT = {
  GUARD_MAX_HP: 100,
  GUARD_EYE_HEIGHT_M: 1.55,
  BOSS_HIT_CENTER_Y_M: 2.4,
  BOSS_HIT_RADIUS_M: 2.6,
} as const;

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

const SOLID_BOXES: SolidBox[] = TOWN_SQUARE.world.buildings.map((building) => {
  const xs = building.footprint.points.map(([x]) => x);
  const zs = building.footprint.points.map(([, z]) => z);
  return {
    minX: Math.min(...xs),
    maxX: Math.max(...xs),
    minZ: Math.min(...zs),
    maxZ: Math.max(...zs),
    height: building.levels * building.floorHeight + 0.5,
  };
});

/** 二维射线与建筑体的最近命中距离；高于屋顶的射击不被遮挡。 */
export function rayWallDistance(
  origin: Vec3,
  direction: Vec3,
  maxDistance: number,
): number | null {
  let nearest: number | null = null;
  for (const box of SOLID_BOXES) {
    let tMin = 0;
    let tMax = maxDistance;

    if (Math.abs(direction.x) < 1e-8) {
      if (origin.x < box.minX || origin.x > box.maxX) continue;
    } else {
      const t1 = (box.minX - origin.x) / direction.x;
      const t2 = (box.maxX - origin.x) / direction.x;
      tMin = Math.max(tMin, Math.min(t1, t2));
      tMax = Math.min(tMax, Math.max(t1, t2));
      if (tMin > tMax) continue;
    }

    if (Math.abs(direction.z) < 1e-8) {
      if (origin.z < box.minZ || origin.z > box.maxZ) continue;
    } else {
      const t1 = (box.minZ - origin.z) / direction.z;
      const t2 = (box.maxZ - origin.z) / direction.z;
      tMin = Math.max(tMin, Math.min(t1, t2));
      tMax = Math.min(tMax, Math.max(t1, t2));
      if (tMin > tMax) continue;
    }

    if (tMin > tMax) continue;
    if (origin.y + direction.y * tMin > box.height) continue;
    if (nearest === null || tMin < nearest) nearest = tMin;
  }
  return nearest;
}

function raySphereDistance(
  origin: Vec3,
  direction: Vec3,
  center: Vec3,
  radius: number,
): number | null {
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
  if (near >= 0) return near;
  const far = -projection + root;
  return far >= 0 ? 0 : null;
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
  private readonly ammoCrateReadyAt = new Map<string, number>();
  private readonly weaponRackReadyAt = new Map<string, number>();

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
        (INPUT_BUTTON.SPRINT | INPUT_BUTTON.FIRE | INPUT_BUTTON.RELOAD),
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

    // 追踪导弹尚未实现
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

      if (!actor.input || nowMs - actor.lastInputAtMs > MOVEMENT.INPUT_TIMEOUT_MS) {
        this.stop(actor);
        continue;
      }

      const isBoss = actor.role === ROLE.BOSS;
      const sprinting =
        !isBoss && (actor.input.buttons & INPUT_BUTTON.SPRINT) !== 0;
      const phaseMoveMult = isBoss ? this.phaseFor(actor).config.moveSpeedMult : 1;
      const speed =
        (isBoss ? MOVEMENT.BOSS_SPEED_MPS : MOVEMENT.GUARD_SPEED_MPS) *
        (sprinting ? MOVEMENT.SPRINT_MULTIPLIER : 1) *
        phaseMoveMult;
      const radius = isBoss ? MOVEMENT.BOSS_RADIUS_M : MOVEMENT.GUARD_RADIUS_M;
      const nextX = this.clampToWorld(
        actor.position.x + actor.input.move.x * speed * dt,
        radius,
        TOWN_SQUARE.world.area.width / 2,
      );
      const nextZ = this.clampToWorld(
        actor.position.z + actor.input.move.z * speed * dt,
        radius,
        TOWN_SQUARE.world.area.depth / 2,
      );
      const resolvedX = this.isBlocked(nextX, actor.position.z, radius)
        ? actor.position.x
        : nextX;
      const resolvedZ = this.isBlocked(resolvedX, nextZ, radius)
        ? actor.position.z
        : nextZ;

      actor.velocity = {
        x: (resolvedX - actor.position.x) / dt,
        y: 0,
        z: (resolvedZ - actor.position.z) / dt,
      };
      actor.position.x = resolvedX;
      actor.position.z = resolvedZ;
      actor.yaw = actor.input.yaw;
      actor.pitch = actor.input.pitch;

      if (room.phase === ROOM_PHASE.FIGHTING) {
        if ((actor.input.buttons & INPUT_BUTTON.RELOAD) !== 0) {
          this.startReload(actor, nowMs);
        }
        if ((actor.input.buttons & INPUT_BUTTON.FIRE) !== 0) {
          this.tryFire(actor, room, nowMs, outcome);
        }
      }
    }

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
      }
    }

    return outcome;
  }

  getSnapshot(): ActorSnapshot[] {
    return [...this.actors.values()]
      .sort((a, b) => a.playerId.localeCompare(b.playerId))
      .map((actor) => {
        const ammo = actor.ammo.get(actor.weapon);
        return {
          playerId: actor.playerId,
          sequence: actor.sequence,
          position: { ...actor.position },
          velocity: { ...actor.velocity },
          yaw: actor.yaw,
          pitch: actor.pitch,
          hp: actor.hp,
          maxHp: actor.maxHp,
          weapon: actor.weapon,
          weaponName: this.config.weapons[actor.weapon]?.name ?? actor.weapon,
          magazine: ammo?.magazine ?? 0,
          reserve: ammo?.reserve ?? null,
          reloadingUntilMs: actor.reloadingUntilMs,
          bossPhase: actor.role === ROLE.BOSS ? actor.bossPhase : 1,
          burnUntilMs: actor.burnUntilMs > 0 ? actor.burnUntilMs : 0,
        };
      });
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
    if (!weapon || !ammo || ammo.magazine <= 0) return;

    ammo.magazine -= 1;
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
    if (target && target.hp > 0) {
      const hitDistance = raySphereDistance(
        origin,
        direction,
        {
          x: target.position.x,
          y: target.position.y + COMBAT.BOSS_HIT_CENTER_Y_M,
          z: target.position.z,
        },
        COMBAT.BOSS_HIT_RADIUS_M,
      );
      if (hitDistance !== null && hitDistance <= weapon.range) {
        distance = hitDistance;
        hit = target;
      }
    }

    const wallDistance = rayWallDistance(origin, direction, weapon.range);
    if (wallDistance !== null && wallDistance < distance) {
      distance = wallDistance;
      hit = null;
    }

    let damage = 0;
    if (hit) {
      damage = weapon.damage;
      hit.hp = Math.max(0, hit.hp - damage);
      if (hit.hp <= 0) outcome.bossDefeated = true;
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
      hitPlayerId: hit?.playerId ?? null,
      damage,
      atMs: nowMs,
    });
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

  private isBlocked(x: number, z: number, radius: number): boolean {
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
    return SOLID_BOXES.some(
      (box) =>
        x + radius > box.minX &&
        x - radius < box.maxX &&
        z + radius > box.minZ &&
        z - radius < box.maxZ,
    );
  }

  private stop(actor: ActorState): void {
    actor.input = null;
    actor.velocity = { x: 0, y: 0, z: 0 };
  }
}
