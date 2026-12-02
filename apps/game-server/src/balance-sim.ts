/**
 * W5-02 确定性平衡模拟。
 *
 * 不使用浏览器与网络，直接用 PermanentRoom + ActorManager 跑服务端权威 tick，
 * 在同一份代码上测量 1 / 3 / 9 名守卫的回合时长与阶段到达时间。
 *
 * 运行：pnpm --filter @boomtown/game-server balance
 *
 * 说明：模拟只覆盖「服务端能观测到的机制」（射程、遮挡、换弹、复活、技能）。
 * 真人走位失误、沟通延迟与瞄准抖动由 aimJitterDeg 近似，结论必须与真实联机验收分开写。
 */
import { INPUT_BUTTON, PROTOCOL, ROOM, ROOM_PHASE } from "@boomtown/shared";
import type { ClientEvent, RoomSnapshot, Vec3 } from "@boomtown/shared";
import { ActorManager, COMBAT } from "./actor-manager.js";
import { DEFAULT_COMBAT } from "./content.js";
import type { CombatConfig } from "./content.js";
import { PermanentRoom } from "./room.js";

type InputEvent = Extract<ClientEvent, { type: "input" }>;

/** 守卫推进后保持的射击距离（米）。 */
const ASSAULT_RANGE_M = 20;
/** 守卫被 Boss 贴脸后退避的距离（米）。 */
const RETREAT_RANGE_M = 12;

export interface SimOptions {
  guardCount?: number;
  /** Boss 是否使用践踏/喷射 */
  bossAi?: boolean;
  /** 守卫是否向前推进到 ASSAULT_RANGE_M；false 表示原地站桩 */
  assault?: boolean;
  /** 瞄准抖动（度），用于近似真人精度 */
  aimJitterDeg?: number;
  seed?: number;
  maxDurationMs?: number;
  config?: CombatConfig;
}

export interface SimResult {
  guardCount: number;
  bossAi: boolean;
  assault: boolean;
  aimJitterDeg: number;
  bossMaxHp: number;
  /** Boss 被击破耗时；超时未击破为 null */
  durationMs: number | null;
  p2AtMs: number | null;
  p3AtMs: number | null;
  guardDeaths: number;
  shotsFired: number;
  shotsHit: number;
  damageDealt: number;
  /** 守卫平均有效输出（每名守卫每秒） */
  guardDps: number;
  finalHp: number;
}

/** 可复现的伪随机数；避免模拟结果随运行次数漂移。 */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function normalizeXZ(x: number, z: number): { x: number; z: number } {
  const length = Math.hypot(x, z);
  if (length < 1e-6) return { x: 0, z: 0 };
  return { x: x / length, z: z / length };
}

/** 守卫瞄准 Boss 伤害球心的 yaw/pitch（与 lookDirection 相反运算）。 */
function aimAt(from: Vec3, to: Vec3): { yaw: number; pitch: number } {
  const eyeY = from.y + COMBAT.GUARD_EYE_HEIGHT_M;
  const targetY = to.y + COMBAT.BOSS_HIT_CENTER_Y_M;
  const dx = to.x - from.x;
  const dy = targetY - eyeY;
  const dz = to.z - from.z;
  const length = Math.hypot(dx, dy, dz);
  return {
    yaw: Math.atan2(-dx, -dz),
    pitch: Math.asin(Math.max(-1, Math.min(1, dy / length))),
  };
}

function guardInput(
  sequence: number,
  move: { x: number; z: number },
  aim: { yaw: number; pitch: number },
  fire: boolean,
  reload: boolean,
): InputEvent {
  let buttons = 0;
  if (fire) buttons |= INPUT_BUTTON.FIRE;
  if (reload) buttons |= INPUT_BUTTON.RELOAD;
  return {
    type: "input",
    sequence,
    clientTimeMs: 0,
    move,
    yaw: aim.yaw,
    pitch: aim.pitch,
    buttons,
  };
}

/**
 * 跑一回合到 Boss 被击破或超时。
 * 时序与 GameServer.tickNow 保持一致：room.tick → sync → 输入 → actors.tick → 结算。
 */
export function simulate(options: SimOptions = {}): SimResult {
  const config = options.config ?? DEFAULT_COMBAT;
  const guardCount = options.guardCount ?? 9;
  const bossAi = options.bossAi ?? true;
  const assault = options.assault ?? true;
  const aimJitterDeg = options.aimJitterDeg ?? 0;
  const jitterRad = (aimJitterDeg * Math.PI) / 180;
  const random = mulberry32(options.seed ?? 20_261_130);
  const maxDurationMs = options.maxDurationMs ?? 900_000;

  const room = new PermanentRoom();
  const actors = new ActorManager(config);
  const bossId = "boss";
  const guardIds = Array.from({ length: guardCount }, (_, index) => `guard${index + 1}`);

  room.join(bossId, 0);
  actors.sync(room.getSnapshot(), room.drainEvents());
  for (const id of guardIds) {
    room.join(id, 0);
    actors.sync(room.getSnapshot(), room.drainEvents());
  }

  const dtMs = 1000 / PROTOCOL.TICK_RATE;
  const startMs = ROOM.GAP_SECONDS_MIN * 1000;
  const sequences = new Map<string, number>();
  const deathStreak = new Map<string, number>();

  let durationMs: number | null = null;
  let p2AtMs: number | null = null;
  let p3AtMs: number | null = null;
  let guardDeaths = 0;
  let shotsFired = 0;
  let shotsHit = 0;
  let damageDealt = 0;
  let bossMaxHp = 0;
  let finalHp = 0;

  for (let frame = 0; ; frame += 1) {
    const nowMs = Math.round(startMs + frame * dtMs);
    if (nowMs - startMs > maxDurationMs) break;

    room.tick(nowMs);
    const roomEvents = room.drainEvents();
    actors.sync(room.getSnapshot(), roomEvents);

    const roomSnapshot: RoomSnapshot = room.getSnapshot();
    if (roomSnapshot.phase !== ROOM_PHASE.FIGHTING) break;

    const actorMap = new Map(
      actors.getSnapshot().map((actor) => [actor.playerId, actor] as const),
    );
    const boss = actorMap.get(bossId);
    if (!boss) break;
    bossMaxHp = boss.maxHp;
    finalHp = boss.hp;

    const ratio = boss.maxHp > 0 ? boss.hp / boss.maxHp : 0;
    if (p2AtMs === null && ratio <= 0.6) p2AtMs = nowMs - startMs;
    if (p3AtMs === null && ratio <= 0.3) p3AtMs = nowMs - startMs;

    const aliveGuards = guardIds
      .map((id) => actorMap.get(id))
      .filter((guard): guard is NonNullable<typeof guard> => Boolean(guard) && guard!.hp > 0);

    // ---- 守卫输入 ----
    for (const guard of aliveGuards) {
      const player = roomSnapshot.players.find((item) => item.id === guard.playerId);
      if (!player || !player.alive) continue;

      const dx = boss.position.x - guard.position.x;
      const dz = boss.position.z - guard.position.z;
      const distance = Math.hypot(dx, dz);
      const toward = normalizeXZ(dx, dz);

      let move = { x: 0, z: 0 };
      if (assault) {
        // 提前 1.2m 收脚：地面有摩擦，松开方向键后会滑行约 v/friction，模拟真人提前刹车
        if (distance > ASSAULT_RANGE_M + 1.2) move = toward;
        else if (distance < RETREAT_RANGE_M) move = { x: -toward.x, z: -toward.z };
      }

      const aim = aimAt(guard.position, boss.position);
      const sequence = (sequences.get(guard.playerId) ?? 0) + 1;
      sequences.set(guard.playerId, sequence);
      const jittered = {
        yaw: aim.yaw + (random() - 0.5) * 2 * jitterRad,
        pitch: aim.pitch + (random() - 0.5) * 2 * jitterRad,
      };
      actors.applyInput(
        guard.playerId,
        guardInput(sequence, move, jittered, true, guard.magazine === 0),
        nowMs,
      );
    }

    // ---- Boss 输入与技能 ----
    let bossSequence = (sequences.get(bossId) ?? 0) + 1;
    sequences.set(bossId, bossSequence);
    let bossMove = { x: 0, z: 0 };
    let bossAim = { yaw: boss.yaw, pitch: boss.pitch };
    let nearest: { distance: number; dx: number; dz: number } | null = null;
    if (aliveGuards.length > 0) {
      const centerX =
        aliveGuards.reduce((sum, guard) => sum + guard.position.x, 0) / aliveGuards.length;
      const centerZ =
        aliveGuards.reduce((sum, guard) => sum + guard.position.z, 0) / aliveGuards.length;
      const towardCenter = normalizeXZ(centerX - boss.position.x, centerZ - boss.position.z);
      if (bossAi) bossMove = towardCenter;

      for (const guard of aliveGuards) {
        const dx = guard.position.x - boss.position.x;
        const dz = guard.position.z - boss.position.z;
        const distance = Math.hypot(dx, dz);
        if (!nearest || distance < nearest.distance) nearest = { distance, dx, dz };
      }
      const target = nearest;
      if (target) {
        bossAim = {
          yaw: Math.atan2(-target.dx, -target.dz),
          pitch: 0,
        };
      }
    }
    actors.applyInput(
      bossId,
      guardInput(bossSequence, bossMove, bossAim, false, false),
      nowMs,
    );

    if (bossAi && nearest) {
      const aim = normalizeXZ(nearest.dx, nearest.dz);
      if (nearest.distance <= config.stomp.radius * 0.9) {
        actors.applySkill(
          bossId,
          { type: "skill", skill: "stomp", clientTimeMs: 0, aim: { x: 0, y: 0, z: 0 } },
          roomSnapshot,
          nowMs,
        );
      } else {
        actors.applySkill(
          bossId,
          { type: "skill", skill: "breath", clientTimeMs: 0, aim: { x: aim.x, y: 0, z: aim.z } },
          roomSnapshot,
          nowMs,
        );
      }
    }

    const outcome = actors.tick(roomSnapshot, nowMs);

    for (const event of outcome.events) {
      if (event.type !== "shot_fired") continue;
      shotsFired += 1;
      if (event.damage > 0) {
        shotsHit += 1;
        damageDealt += event.damage;
      }
    }
    if (outcome.skillHits > 0) room.recordSkillHits(outcome.skillHits);
    for (const guardId of outcome.killedGuards) {
      guardDeaths += 1;
      deathStreak.set(guardId, (deathStreak.get(guardId) ?? 0) + 1);
      room.killGuard(guardId, nowMs);
    }
    if (outcome.bossDefeated) {
      durationMs = nowMs - startMs;
      room.defeatBoss(nowMs);
    }
  }

  const seconds = durationMs === null ? null : durationMs / 1000;
  return {
    guardCount,
    bossAi,
    assault,
    aimJitterDeg,
    bossMaxHp,
    durationMs,
    p2AtMs,
    p3AtMs,
    guardDeaths,
    shotsFired,
    shotsHit,
    damageDealt,
    guardDps: seconds ? damageDealt / seconds / guardCount : 0,
    finalHp,
  };
}

function formatSeconds(ms: number | null): string {
  return ms === null ? "未达成" : `${(ms / 1000).toFixed(1)}s`;
}

function pad(value: string, width: number): string {
  return value.padEnd(width);
}

function printTable(results: readonly SimResult[]): void {
  const header = [
    pad("场景", 34),
    pad("人数", 4),
    pad("BossHP", 8),
    pad("TTK", 9),
    pad("P2 60%", 9),
    pad("P3 30%", 9),
    pad("阵亡", 6),
    pad("命中率", 8),
    pad("守卫DPS", 9),
  ].join(" ");
  console.log(header);
  console.log("-".repeat(header.length));
  for (const result of results) {
    const label = [
      result.assault ? "推进20m" : "原地站桩",
      result.bossAi ? "Boss用技能" : "Boss不还手",
      result.aimJitterDeg > 0 ? `抖动${result.aimJitterDeg}°` : "完美瞄准",
    ].join("·");
    const accuracy =
      result.shotsFired > 0 ? `${((result.shotsHit / result.shotsFired) * 100).toFixed(1)}%` : "-";
    console.log(
      [
        pad(label, 34),
        pad(String(result.guardCount), 4),
        pad(String(result.bossMaxHp), 8),
        pad(formatSeconds(result.durationMs), 9),
        pad(formatSeconds(result.p2AtMs), 9),
        pad(formatSeconds(result.p3AtMs), 9),
        pad(String(result.guardDeaths), 6),
        pad(accuracy, 8),
        pad(result.guardDps.toFixed(1), 9),
      ].join(" "),
    );
  }
}

function main(): void {
  const scenarios: SimOptions[] = [
    { guardCount: 9, assault: false, bossAi: false },
    { guardCount: 9, assault: true, bossAi: false },
    { guardCount: 9, assault: true, bossAi: true },
    { guardCount: 9, assault: true, bossAi: true, aimJitterDeg: 3 },
    { guardCount: 9, assault: true, bossAi: true, aimJitterDeg: 6 },
    { guardCount: 3, assault: true, bossAi: true },
    { guardCount: 1, assault: true, bossAi: true },
  ];

  const results = scenarios.map((scenario) => simulate(scenario));
  console.log("\nW5-02 确定性平衡模拟（服务端真实 tick，无浏览器）\n");
  printTable(results);

  const mechanical = results[2];
  if (mechanical && mechanical.durationMs !== null) {
    const seconds = mechanical.durationMs / 1000;
    console.log(
      `\n机械上界（推进 20m、完美瞄准、Boss 用技能）：TTK ${seconds.toFixed(1)}s。` +
        `真人会因走位、阵亡、补弹与沟通变长，所以这是回合时长的**下限**；` +
        `目标区间 180～360s 意味着机械上界落在 150～200s 附近，当前 baseHp=${DEFAULT_COMBAT.bossHp}。`,
    );
  }
}

const entry = process.argv[1] ?? "";
if (entry.endsWith("balance-sim.ts") || entry.endsWith("balance-sim.js")) {
  main();
}
