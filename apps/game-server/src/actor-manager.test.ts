import assert from "node:assert/strict";
import test from "node:test";
import type { ClientEvent } from "@boomtown/shared";
import { INPUT_BUTTON, PROTOCOL } from "@boomtown/shared";
import {
  TOWN_SQUARE,
  WORLD_SOLIDS,
  WORLD_WALKABLES,
  buildBuildingWalls,
  getBuildingBounds,
} from "@boomtown/world";
import { ActorManager, MOVEMENT, balanceForGuards, rayWallDistance, rayWallHit } from "./actor-manager.js";
import { PermanentRoom } from "./room.js";
import { DEFAULT_COMBAT } from "./content.js";
import type { CombatConfig } from "./content.js";

type InputEvent = Extract<ClientEvent, { type: "input" }>;

function input(
  sequence: number,
  move: { x: number; z: number },
  buttons = 0,
): InputEvent {
  return {
    type: "input",
    sequence,
    clientTimeMs: 0,
    move,
    yaw: 0,
    pitch: 0,
    buttons,
  };
}

function setup(playerId = "p1") {
  const room = new PermanentRoom();
  const actors = new ActorManager();
  room.join(playerId, 0);
  actors.sync(room.getSnapshot(), room.drainEvents());
  return { room, actors, playerId };
}

function actorOf(actors: ActorManager, playerId = "p1") {
  const actor = actors.getSnapshot().find((candidate) => candidate.playerId === playerId);
  assert.ok(actor);
  return actor;
}

function closeTo(actual: number, expected: number, epsilon = 1e-8) {
  assert.ok(Math.abs(actual - expected) <= epsilon, `${actual} != ${expected}`);
}

test("Actor 在出生点生成，输入仅由 tick 积分且回执已处理序列", () => {
  const { room, actors, playerId } = setup();
  assert.deepEqual(actorOf(actors).position, { x: 0, y: 0, z: 24 });

  assert.equal(actors.applyInput(playerId, input(1, { x: 1, z: 0 }), 0), true);
  actors.tick(room.getSnapshot(), 0);

  // 首 tick 只加速到加速度上限（60 / 30 = 2 m/s），不会瞬间满速
  const first = actorOf(actors);
  const firstTickSpeed = MOVEMENT.GROUND_ACCEL_MPS2 / PROTOCOL.TICK_RATE;
  closeTo(first.velocity.x, firstTickSpeed);
  closeTo(first.position.x, firstTickSpeed / PROTOCOL.TICK_RATE);
  closeTo(first.position.z, 24);
  assert.equal(first.sequence, 1);

  // 持续按住方向键约 0.2s 后达到最高速度，此后保持稳定
  for (let tick = 0; tick < 8; tick += 1) actors.tick(room.getSnapshot(), 0);
  const settled = actorOf(actors);
  closeTo(settled.velocity.x, MOVEMENT.GUARD_SPEED_MPS, 1e-6);
});

test("乱序和重复输入不会倒推 Actor，超长对角输入会被归一化", () => {
  const { room, actors, playerId } = setup();
  actors.applyInput(playerId, input(10, { x: 1, z: 0 }), 0);
  assert.equal(actors.applyInput(playerId, input(10, { x: 0, z: 1 }), 0), false);
  assert.equal(actors.applyInput(playerId, input(9, { x: 0, z: 1 }), 0), false);
  actors.tick(room.getSnapshot(), 0);
  assert.equal(actorOf(actors).position.z, 24);

  assert.equal(actors.applyInput(playerId, input(11, { x: 10, z: 10 }), 1), true);
  for (let tick = 0; tick < 24; tick += 1) {
    actors.tick(room.getSnapshot(), 1 + tick);
    actors.applyInput(playerId, input(12 + tick, { x: 10, z: 10 }), 1 + tick);
  }
  const actor = actorOf(actors);
  // 超长对角输入被归一化：两轴速度趋于相等，且总速度不超过最高速度
  assert.ok(
    Math.abs(actor.velocity.x - actor.velocity.z) < 0.05,
    `对角归一化失败：vx=${actor.velocity.x} vz=${actor.velocity.z}`,
  );
  closeTo(
    Math.hypot(actor.velocity.x, actor.velocity.z),
    MOVEMENT.GUARD_SPEED_MPS,
    0.01,
  );
});

test("Shift 仅提高守卫速度，输入超时后立即停止", () => {
  const { room, actors, playerId } = setup();
  actors.applyInput(playerId, input(1, { x: 1, z: 0 }, INPUT_BUTTON.SPRINT), 0);
  actors.tick(room.getSnapshot(), 0);
  // 首 tick 受加速度限制，尚未到冲刺速度
  closeTo(
    actorOf(actors).velocity.x,
    MOVEMENT.GROUND_ACCEL_MPS2 / PROTOCOL.TICK_RATE,
  );

  // 持续按住 Shift 约 0.35s 后达到冲刺最高速
  for (let tick = 0; tick < 10; tick += 1) actors.tick(room.getSnapshot(), 0);
  closeTo(
    actorOf(actors).velocity.x,
    MOVEMENT.GUARD_SPEED_MPS * MOVEMENT.SPRINT_MULTIPLIER,
    1e-6,
  );

  const before = { ...actorOf(actors).position };
  actors.tick(room.getSnapshot(), MOVEMENT.INPUT_TIMEOUT_MS + 1);
  const stopped = actorOf(actors);
  closeTo(stopped.position.x, before.x);
  assert.deepEqual(stopped.velocity, { x: 0, y: 0, z: 0 });
});

test("地图边界与建筑碰撞由服务端阻止", () => {
  const { room, actors, playerId } = setup();
  let sequence = 0;
  // 先向西走到 x=-14 的空旷车道，绕开中央喷泉，再向北直到地图边界
  // 用冲刺走位：测试覆盖边界钳制，不把「基础移速」写死在帧数里
  for (let frame = 0; frame < 70; frame += 1) {
    actors.applyInput(
      playerId,
      input(++sequence, { x: -1, z: 0 }, INPUT_BUTTON.SPRINT),
      frame * 34,
    );
    actors.tick(room.getSnapshot(), frame * 34);
  }
  for (let frame = 70; frame < 620; frame += 1) {
    actors.applyInput(
      playerId,
      input(++sequence, { x: 0, z: -1 }, INPUT_BUTTON.SPRINT),
      frame * 34,
    );
    actors.tick(room.getSnapshot(), frame * 34);
  }
  const atBoundary = actorOf(actors);
  closeTo(atBoundary.position.z, -TOWN_SQUARE.world.area.depth / 2 + MOVEMENT.GUARD_RADIUS_M);
  assert.equal(atBoundary.velocity.z, 0);
});

test("门口可以走进室内，门侧墙段仍然阻挡", () => {
  const { room, actors, playerId } = setup("door-walker");
  const walker = "door-walker";
  const step = (move: { x: number; z: number }, frames: number, from: number) => {
    let frame = from;
    for (let index = 0; index < frames; index += 1, frame += 1) {
      actors.applyInput(
        walker,
        input(frame + 1, move, INPUT_BUTTON.SPRINT),
        frame * 34,
      );
      actors.tick(room.getSnapshot(), frame * 34);
    }
    return frame;
  };

  // spawn(0,24) → 西行到 x≈-22 → 北行到 z=-19（门洞北侧墙面前）
  let frame = step({ x: -1, z: 0 }, 105, 0);
  frame = step({ x: 0, z: -1 }, 205, frame);
  frame = step({ x: -1, z: 0 }, 58, frame);
  const atWall = actorOf(actors, walker).position;
  assert.ok(atWall.x >= -33.5 && atWall.x <= -33.2, `应贴住面包店东墙，x=${atWall.x}`);

  // 退开一点，沿墙走到门洞中心 z=-14，再向西——应穿门进入室内
  frame = step({ x: 1, z: 0 }, 6, frame);
  frame = step({ x: 0, z: 1 }, 24, frame);
  frame = step({ x: -1, z: 0 }, 68, frame);
  const inside = actorOf(actors, walker).position;
  assert.ok(inside.x < -40, `应从门口进入室内，x=${inside.x}`);
  assert.ok(inside.x > -45.9, `不应穿过室内西墙，x=${inside.x}`);
  assert.equal(playerId, "door-walker");
});

test("门楣挡子弹，门口贴地可通行", () => {
  // 面包店门洞：z ∈ [-14.9, -13.1]，高 2.4，墙厚 0.4（x ∈ [-34, -33.6]）
  const through = rayWallHit({ x: -30, y: 1.4, z: -14 }, { x: -1, y: 0, z: 0 }, 40);
  assert.ok(through, "门口应有命中（室内西墙）");
  assert.ok(through.parentId === "b_bakery", `门口不应被外墙挡住：${through.parentId}`);

  const lintel = rayWallHit({ x: -30, y: 3.0, z: -14 }, { x: -1, y: 0, z: 0 }, 40);
  assert.ok(lintel, "门楣应挡住高处子弹");
  assert.equal(lintel.parentId, "b_bakery_lintel");
  assert.ok(lintel.point.x > -34.2 && lintel.point.x < -33.4, `门楣命中 x=${lintel.point.x}`);
});

test("道具碰撞由服务端阻止：中央喷泉不可穿过", () => {
  const { room, actors, playerId } = setup();
  let sequence = 0;
  for (let frame = 0; frame < 200; frame += 1) {
    actors.applyInput(playerId, input(++sequence, { x: 0, z: -1 }), frame * 34);
    actors.tick(room.getSnapshot(), frame * 34);
  }
  const blocked = actorOf(actors);
  assert.ok(blocked.position.z > 2.4 && blocked.position.z < 3.2, `z=${blocked.position.z}`);
});

test("断线冻结并保留位置，重连后从序列 1 继续输入", () => {
  const { room, actors, playerId } = setup();
  actors.applyInput(playerId, input(50, { x: 1, z: 0 }), 0);
  actors.tick(room.getSnapshot(), 0);
  const beforeDisconnect = { ...actorOf(actors).position };

  room.disconnect(playerId, 10);
  actors.sync(room.getSnapshot(), room.drainEvents());
  actors.tick(room.getSnapshot(), 10);
  assert.deepEqual(actorOf(actors).position, beforeDisconnect);
  assert.deepEqual(actorOf(actors).velocity, { x: 0, y: 0, z: 0 });

  room.reconnect(playerId, 100);
  actors.sync(room.getSnapshot(), room.drainEvents());
  assert.equal(actorOf(actors).sequence, 0);
  assert.equal(actors.applyInput(playerId, input(1, { x: 0, z: 1 }), 100), true);
  actors.tick(room.getSnapshot(), 100);
  assert.equal(actorOf(actors).position.x, beforeDisconnect.x);
  closeTo(
    actorOf(actors).position.z,
    beforeDisconnect.z + MOVEMENT.GROUND_ACCEL_MPS2 / PROTOCOL.TICK_RATE / PROTOCOL.TICK_RATE,
  );

  room.leave(playerId, 200);
  actors.sync(room.getSnapshot(), room.drainEvents());
  assert.equal(actors.getSnapshot().length, 0);
});

test("回合开始按新角色重置出生点和 HP，并按地图配置生成小怪", () => {
  const room = new PermanentRoom();
  const actors = new ActorManager();
  room.join("a", 0);
  actors.sync(room.getSnapshot(), room.drainEvents());
  room.join("b", 0);
  actors.sync(room.getSnapshot(), room.drainEvents());

  room.tick(10_000);
  const snapshot = room.getSnapshot();
  actors.sync(snapshot, room.drainEvents());
  actors.tick(snapshot, 10_000);

  const boss = actorOf(actors, "a");
  const guard = actorOf(actors, "b");
  assert.equal(snapshot.bossId, "a");
  assert.deepEqual(boss.position, TOWN_SQUARE.gameLayer.bossNest.position);
  assert.deepEqual(guard.position, { x: 0, y: 0, z: 24 });
  assert.equal(boss.hp, Math.round(DEFAULT_COMBAT.bossHp * balanceForGuards(1).hpFactor));
  assert.equal(guard.hp, 100);

  const all = actors.getSnapshot();
  assert.equal(all.filter((actor) => actor.kind === "player").length, 2);
  const monsters = all.filter((actor) => actor.kind === "monster");
  const expectedMonsters = TOWN_SQUARE.gameLayer.spawners.reduce(
    (total, spawner) => total + spawner.count,
    0,
  );
  assert.equal(monsters.length, expectedMonsters);
  assert.ok(monsters.every((monster) => monster.maxHp > 0 && monster.hp === monster.maxHp));
});

function createFight(config?: CombatConfig) {
  const room = new PermanentRoom();
  const actors = new ActorManager(config);
  room.join("a", 0);
  actors.sync(room.getSnapshot(), room.drainEvents());
  room.join("b", 0);
  actors.sync(room.getSnapshot(), room.drainEvents());
  room.tick(10_000);
  actors.sync(room.getSnapshot(), room.drainEvents());
  return { room, actors };
}

const STOMP_EVENT: Extract<ClientEvent, { type: "skill" }> = {
  type: "skill",
  skill: "stomp",
  clientTimeMs: 0,
  aim: { x: 0, y: 0, z: 0 },
};

test("守卫射击受射速限制、消耗弹匣并造成服务端权威伤害", () => {
  const { room, actors } = createFight();
  const bossHpBefore = actorOf(actors, "a").hp;

  actors.applyInput("b", input(1, { x: 0, z: 0 }, INPUT_BUTTON.FIRE), 11_000);
  const first = actors.tick(room.getSnapshot(), 11_000);
  const shot = first.events.find((event) => event.type === "shot_fired");
  assert.ok(shot && shot.type === "shot_fired");
  assert.equal(shot.hitPlayerId, "a");
  assert.equal(shot.damage, 34);
  assert.equal(actorOf(actors, "a").hp, bossHpBefore - 34);
  assert.equal(actorOf(actors, "b").magazine, 11);

  const early = actors.tick(room.getSnapshot(), 11_050);
  assert.equal(early.events.length, 0);

  const second = actors.tick(room.getSnapshot(), 11_200);
  assert.equal(second.events.filter((event) => event.type === "shot_fired").length, 1);
  assert.equal(actorOf(actors, "b").magazine, 10);
});

test("换弹期间不能射击，完成后按备弹补满弹匣", () => {
  const { room, actors } = createFight();
  actors.applyInput("b", input(1, { x: 0, z: 0 }, INPUT_BUTTON.FIRE), 11_000);
  actors.tick(room.getSnapshot(), 11_000);
  assert.equal(actorOf(actors, "b").magazine, 11);

  actors.applyInput("b", input(2, { x: 0, z: 0 }, INPUT_BUTTON.RELOAD), 11_000);
  actors.tick(room.getSnapshot(), 11_000);
  assert.equal(actorOf(actors, "b").reloadingUntilMs, 12_100);

  actors.applyInput("b", input(3, { x: 0, z: 0 }, INPUT_BUTTON.FIRE), 11_500);
  const blocked = actors.tick(room.getSnapshot(), 11_500);
  assert.equal(blocked.events.length, 0);
  assert.equal(actorOf(actors, "b").magazine, 11);

  actors.applyInput("b", input(4, { x: 0, z: 0 }), 12_100);
  actors.tick(room.getSnapshot(), 12_100);
  const reloaded = actorOf(actors, "b");
  assert.equal(reloaded.magazine, 12);
  assert.equal(reloaded.reloadingUntilMs, 0);
  assert.equal(reloaded.reserve, null);
});

test("建筑遮挡射击与高于屋顶的弹道由服务端判定", () => {
  // 钟楼前墙在 z=-30、高 16m；x=4 处不是门洞
  assert.equal(
    rayWallDistance({ x: 4, y: 1.6, z: -20 }, { x: 0, y: 0, z: -1 }, 60),
    10,
  );
  assert.equal(
    rayWallDistance({ x: 4, y: 20, z: -20 }, { x: 0, y: 0, z: -1 }, 60),
    null,
  );
});

test("Boss 践踏按服务端时间轴结算，出生保护免疫，击倒守卫可复活", () => {
  const config: CombatConfig = {
    ...DEFAULT_COMBAT,
    stomp: {
      ...DEFAULT_COMBAT.stomp,
      radius: 60,
      centerDamage: 200,
      edgeDamage: 200,
    },
  };
  const { room, actors } = createFight(config);

  const first = actors.applySkill("a", STOMP_EVENT, room.getSnapshot(), 10_000);
  assert.ok(first && first.type === "skill_started");
  actors.tick(room.getSnapshot(), 10_900);
  assert.equal(actorOf(actors, "b").hp, 100);

  assert.equal(actors.applySkill("a", STOMP_EVENT, room.getSnapshot(), 15_000), null);
  const second = actors.applySkill("a", STOMP_EVENT, room.getSnapshot(), 21_300);
  assert.ok(second && second.type === "skill_started");
  const outcome = actors.tick(room.getSnapshot(), 22_200);
  assert.deepEqual(outcome.killedGuards, ["b"]);
  assert.equal(actorOf(actors, "b").hp, 0);

  room.killGuard("b", 22_200);
  actors.sync(room.getSnapshot(), room.drainEvents());
  room.tick(26_200);
  actors.sync(room.getSnapshot(), room.drainEvents());
  const respawned = actorOf(actors, "b");
  assert.equal(respawned.hp, 100);
  assert.deepEqual(respawned.position, { x: 0, y: 0, z: 24 });
});

let sequenceCounter = 50_000;

function walkTo(
  actors: ActorManager,
  room: PermanentRoom,
  playerId: string,
  target: { x: number; z: number },
  startMs: number,
): number {
  let now = startMs;
  for (let frame = 0; frame < 900; frame += 1) {
    const position = actorOf(actors, playerId).position;
    const dx = target.x - position.x;
    const dz = target.z - position.z;
    const distance = Math.hypot(dx, dz);
    if (distance <= 1) return now;
    actors.applyInput(
      playerId,
      input(
        ++sequenceCounter,
        { x: dx / distance, z: dz / distance },
        INPUT_BUTTON.SPRINT,
      ),
      now,
    );
    actors.tick(room.getSnapshot(), now);
    now += 34;
  }
  return now;
}

test("回合开始时按守卫人数锁定 Boss 血量与践踏冷却", () => {
  const room = new PermanentRoom();
  const actors = new ActorManager();
  for (const playerId of ["a", "b", "c", "d"]) {
    room.join(playerId, 0);
    actors.sync(room.getSnapshot(), room.drainEvents());
  }
  room.tick(10_000);
  actors.sync(room.getSnapshot(), room.drainEvents());

  const balance = balanceForGuards(3);
  assert.equal(actorOf(actors, "a").maxHp, Math.round(DEFAULT_COMBAT.bossHp * balance.hpFactor));
  const started = actors.applySkill("a", STOMP_EVENT, room.getSnapshot(), 11_000);
  assert.ok(started && started.type === "skill_started");
  assert.equal(
    started.cooldownEndsAtMs - started.startedAtMs,
    Math.round(DEFAULT_COMBAT.stomp.cooldownMs * balance.stompCooldownMult),
  );

  closeTo(balance.hpFactor, 1 / 3);
  closeTo(balance.stompCooldownMult, 1.1875);
});

test("武器架拾取与弹药箱补给按服务端距离和冷却结算", () => {
  const { room, actors } = createFight();
  let now = walkTo(actors, room, "b", { x: 6, z: 2 }, 10_500);

  const picked = actors.handleInteract(
    "b",
    { type: "interact", action: "pickup", targetId: "w1" },
    now,
  );
  assert.equal(picked.accepted, true);
  let guard = actorOf(actors, "b");
  assert.equal(guard.weapon, "smg");
  assert.equal(guard.magazine, 32);
  assert.equal(guard.reserve, 192);

  const again = actors.handleInteract(
    "b",
    { type: "interact", action: "pickup", targetId: "w1" },
    now,
  );
  assert.equal(again.accepted, false);
  assert.equal(again.reason, "cooldown");

  // 4 发后换弹，使备弹低于上限
  now += 400;
  for (let shot = 0; shot < 4; shot += 1) {
    actors.applyInput(
      "b",
      input(++sequenceCounter, { x: 0, z: 0 }, INPUT_BUTTON.FIRE),
      now,
    );
    actors.tick(room.getSnapshot(), now);
    now += 80;
  }
  assert.equal(actorOf(actors, "b").magazine, 28);

  actors.applyInput("b", input(++sequenceCounter, { x: 0, z: 0 }, INPUT_BUTTON.RELOAD), now);
  actors.tick(room.getSnapshot(), now);
  now += 1_700;
  actors.applyInput("b", input(++sequenceCounter, { x: 0, z: 0 }), now);
  actors.tick(room.getSnapshot(), now);
  guard = actorOf(actors, "b");
  assert.equal(guard.magazine, 32);
  assert.equal(guard.reserve, 188);

  now = walkTo(actors, room, "b", { x: -12, z: 8 }, now);
  const supplied = actors.handleInteract(
    "b",
    { type: "interact", action: "ammo", targetId: "a1" },
    now,
  );
  assert.equal(supplied.accepted, true);
  assert.equal(actorOf(actors, "b").reserve, 192);

  const cooled = actors.handleInteract(
    "b",
    { type: "interact", action: "ammo", targetId: "a1" },
    now,
  );
  assert.equal(cooled.accepted, false);
  assert.equal(cooled.reason, "cooldown");
});

test("人数平衡按守卫人数线性缩放：1 人 = 1/9，9 人 = 1", () => {
  closeTo(balanceForGuards(1).hpFactor, 1 / 9);
  closeTo(balanceForGuards(5).hpFactor, 5 / 9);
  closeTo(balanceForGuards(9).hpFactor, 1);
  closeTo(balanceForGuards(1).stompCooldownMult, 1.25);
  closeTo(balanceForGuards(9).stompCooldownMult, 1);
});

function createFightWithGuards(ids: string[], config?: CombatConfig) {
  const room = new PermanentRoom();
  const actors = new ActorManager(config);
  for (const playerId of ids) {
    room.join(playerId, 0);
    actors.sync(room.getSnapshot(), room.drainEvents());
  }
  room.tick(10_000);
  actors.sync(room.getSnapshot(), room.drainEvents());
  return { room, actors };
}

const BREATH_EVENT: Extract<ClientEvent, { type: "skill" }> = {
  type: "skill",
  skill: "breath",
  clientTimeMs: 0,
  aim: { x: 0, y: 0, z: 1 },
};

test("Boss 喷射锁定方向，命中直线内守卫并附加灼烧，偏离方向不受影响", () => {
  const config: CombatConfig = {
    ...DEFAULT_COMBAT,
    breath: {
      ...DEFAULT_COMBAT.breath,
      range: 80,
      windupMs: 1_000,
      beamDurationMs: 300,
      damagePerSec: 200,
      burnDurationMs: 3_000,
      burnDps: 30,
    },
  };
  const { room, actors } = createFightWithGuards(["a", "b", "c"], config);
  assert.equal(room.getSnapshot().bossId, "a");
  assert.deepEqual(actorOf(actors, "b").position, { x: 0, y: 0, z: 24 });
  assert.deepEqual(actorOf(actors, "c").position, { x: -14, y: 0, z: 22 });

  const started = actors.applySkill("a", BREATH_EVENT, room.getSnapshot(), 12_000);
  assert.ok(started && started.type === "skill_started");
  assert.equal(started.skill, "breath");
  assert.equal(started.windupEndsAtMs, 13_000);
  assert.equal(started.effectEndsAtMs, 13_300);
  assert.deepEqual(started.aim, { x: 0, y: 0, z: 1 });
  assert.equal(started.range, 80);

  actors.tick(room.getSnapshot(), 12_900);
  assert.equal(actorOf(actors, "b").hp, 100);

  const outcome = actors.tick(room.getSnapshot(), 13_000);
  const hit = actorOf(actors, "b");
  assert.equal(hit.hp, 40);
  assert.equal(hit.burnUntilMs, 16_000);
  assert.equal(outcome.skillHits, 1);
  assert.equal(actorOf(actors, "c").hp, 100);
  assert.equal(actorOf(actors, "c").burnUntilMs, 0);

  let now = 13_000;
  for (let frame = 0; frame < 30; frame += 1) {
    now += 1000 / 30;
    actors.tick(room.getSnapshot(), now);
  }
  const burning = actorOf(actors, "b");
  assert.ok(burning.hp < 40);
  assert.ok(burning.hp > 0);

  actors.tick(room.getSnapshot(), 16_100);
  assert.equal(actorOf(actors, "b").burnUntilMs, 0);
});

test("灼烧持续伤害可击倒守卫并计入本 tick 击杀", () => {
  const config: CombatConfig = {
    ...DEFAULT_COMBAT,
    breath: {
      ...DEFAULT_COMBAT.breath,
      range: 80,
      windupMs: 500,
      beamDurationMs: 300,
      damagePerSec: 60,
      burnDurationMs: 2_000,
      burnDps: 60,
    },
  };
  const { room, actors } = createFight(config);
  const started = actors.applySkill("a", BREATH_EVENT, room.getSnapshot(), 12_000);
  assert.ok(started && started.type === "skill_started");

  let now = 12_500;
  const impact = actors.tick(room.getSnapshot(), now);
  assert.equal(impact.skillHits, 1);
  assert.ok(actorOf(actors, "b").hp > 0);

  let killed: string[] = [];
  for (let frame = 0; frame < 90; frame += 1) {
    now += 1000 / 30;
    const outcome = actors.tick(room.getSnapshot(), now);
    if (outcome.killedGuards.includes("b")) killed = outcome.killedGuards;
  }
  assert.equal(actorOf(actors, "b").hp, 0);
  assert.deepEqual(killed, ["b"]);
});

test("Boss 跨过 60% 与 30% 血量时由服务端切换阶段并缩短前摇", () => {
  const config: CombatConfig = {
    ...DEFAULT_COMBAT,
    bossHp: 900,
    weapons: {
      ...DEFAULT_COMBAT.weapons,
      pistol: { ...DEFAULT_COMBAT.weapons.pistol!, damage: 10 },
    },
  };
  const { room, actors } = createFight(config);
  assert.equal(actorOf(actors, "a").maxHp, 100);

  const phases: number[] = [];
  let now = 11_000;
  let sequence = 0;
  for (let shot = 0; shot < 7; shot += 1) {
    actors.applyInput("b", input(++sequence, { x: 0, z: 0 }, INPUT_BUTTON.FIRE), now);
    const outcome = actors.tick(room.getSnapshot(), now);
    for (const event of outcome.events) {
      if (event.type === "boss_phase_changed") phases.push(event.phase);
    }
    now += 210;
  }
  assert.equal(actorOf(actors, "a").hp, 30);
  assert.deepEqual(phases, [2, 3]);

  const started = actors.applySkill("a", STOMP_EVENT, room.getSnapshot(), now);
  assert.ok(started && started.type === "skill_started");
  // 狂暴阶段前摇按 0.85 缩短
  assert.equal(
    started.windupEndsAtMs - started.startedAtMs,
    Math.round(DEFAULT_COMBAT.stomp.windupMs * 0.85),
  );
});

test("弹匣打空后服务端自动换弹，备弹耗尽后保持空仓", () => {
  const config: CombatConfig = {
    ...DEFAULT_COMBAT,
    weapons: {
      ...DEFAULT_COMBAT.weapons,
      pistol: {
        ...DEFAULT_COMBAT.weapons.pistol!,
        magSize: 2,
        reserve: 1,
        reloadMs: 1_000,
        rpm: 60_000,
      },
    },
  };
  const { room, actors } = createFightWithGuards(["a", "b"], config);
  let now = 10_000;
  let sequence = 0;
  const fireOnce = () => {
    actors.applyInput("b", input(++sequence, { x: 0, z: 0 }, INPUT_BUTTON.FIRE), now);
    actors.tick(room.getSnapshot(), now);
    now += 200;
  };

  fireOnce();
  assert.equal(actorOf(actors, "b").magazine, 1);
  assert.equal(actorOf(actors, "b").reloadingUntilMs, 0);

  // 第二发打空弹匣：同一 tick 内自动开始换弹
  fireOnce();
  const emptied = actorOf(actors, "b");
  assert.equal(emptied.magazine, 0);
  assert.equal(emptied.reloadingUntilMs, 11_200);

  // 换弹完成：只补进剩余的 1 发备弹
  actors.tick(room.getSnapshot(), 11_200);
  const reloaded = actorOf(actors, "b");
  assert.equal(reloaded.magazine, 1);
  assert.equal(reloaded.reserve, 0);
  assert.equal(reloaded.reloadingUntilMs, 0);

  // 备弹为 0 时打空不再自动换弹，保持空仓
  now = 11_400;
  fireOnce();
  const dry = actorOf(actors, "b");
  assert.equal(dry.magazine, 0);
  assert.equal(dry.reserve, 0);
  assert.equal(dry.reloadingUntilMs, 0);
});

const MISSILE_EVENT: Extract<ClientEvent, { type: "skill" }> = {
  type: "skill",
  skill: "missiles",
  clientTimeMs: 0,
  aim: { x: 0, y: 0, z: -1 },
};

test("Boss 导弹进入快照，可被守卫子弹拦截", () => {
  const { room, actors } = createFight();
  const started = actors.applySkill("a", MISSILE_EVENT, room.getSnapshot(), 11_000);
  assert.ok(started && started.type === "skill_started");
  assert.equal(started.skill, "missiles");
  const missiles = actors.getMissiles();
  assert.equal(missiles.length, 4);

  // 瞄准离守卫最近的一枚，确保弹道上没有 Boss 躯体/建筑先挡住
  const guard = actorOf(actors, "b");
  const eyeY = guard.position.y + 1.55;
  const target = [...missiles].sort(
    (left, right) =>
      Math.hypot(left.position.x - guard.position.x, left.position.z - guard.position.z) -
      Math.hypot(right.position.x - guard.position.x, right.position.z - guard.position.z),
  )[0]!;
  const dx = target.position.x - guard.position.x;
  const dy = target.position.y - eyeY;
  const dz = target.position.z - guard.position.z;
  const horizontal = Math.hypot(dx, dz);
  actors.applyInput(
    "b",
    {
      ...input(1, { x: 0, z: 0 }, INPUT_BUTTON.FIRE),
      yaw: Math.atan2(-dx, -dz),
      pitch: Math.atan2(dy, horizontal),
    },
    11_000,
  );
  const outcome = actors.tick(room.getSnapshot(), 11_000);
  const shot = outcome.events.find((event) => event.type === "shot_fired");
  assert.ok(shot && shot.type === "shot_fired");
  assert.equal(shot.hitZone, "missile");
  assert.equal(shot.damage, 0);
  assert.equal(actors.getMissiles().length, 3);
  const boom = outcome.events.find((event) => event.type === "missile_detonated");
  assert.ok(boom && boom.type === "missile_detonated");
  assert.equal(boom.intercepted, true);
});

test("命中 Boss 头部按倍率结算，弱点硬直值满后进入硬直并封锁技能", () => {
  const config: CombatConfig = {
    ...DEFAULT_COMBAT,
    weapons: {
      ...DEFAULT_COMBAT.weapons,
      pistol: { ...DEFAULT_COMBAT.weapons.pistol!, damage: 100, rpm: 60_000 },
    },
    // 测试只验证硬直管线：把头部临时设为硬直部位
    weakpoints: DEFAULT_COMBAT.weakpoints.map((weakpoint) =>
      weakpoint.id === "head" ? { ...weakpoint, stunContribution: 1 } : weakpoint,
    ),
    stun: { ...DEFAULT_COMBAT.stun, threshold: 100, durationMs: 6_000 },
  };
  const { room, actors } = createFight(config);
  const boss = actorOf(actors, "a");
  const guard = actorOf(actors, "b");
  // 头部弱点位置从配置推导，避免模型/数值调整后测试与实现脱节
  const headWeak = config.weakpoints.find((weakpoint) => weakpoint.id === "head")!;
  const forwardX = -Math.sin(boss.yaw);
  const forwardZ = -Math.cos(boss.yaw);
  const rightX = Math.cos(boss.yaw);
  const rightZ = -Math.sin(boss.yaw);
  const headX = boss.position.x + rightX * headWeak.offset.x + forwardX * headWeak.offset.z;
  const headY = boss.position.y + headWeak.offset.y;
  const headZ = boss.position.z + rightZ * headWeak.offset.x + forwardZ * headWeak.offset.z;
  const eyeY = guard.position.y + 1.55;
  const dy = headY - eyeY;
  const dx = headX - guard.position.x;
  const dz = headZ - guard.position.z;
  const before = boss.hp;

  actors.applyInput(
    "b",
    {
      ...input(1, { x: 0, z: 0 }, INPUT_BUTTON.FIRE),
      yaw: Math.atan2(-dx, -dz),
      pitch: Math.atan2(dy, Math.hypot(dx, dz)),
    },
    11_000,
  );
  const outcome = actors.tick(room.getSnapshot(), 11_000);
  const shot = outcome.events.find((event) => event.type === "shot_fired");
  assert.ok(shot && shot.type === "shot_fired");
  assert.equal(shot.hitZone, "head");
  assert.equal(shot.damage, 220);
  assert.equal(actorOf(actors, "a").hp, before - 220);

  const stunned = outcome.events.find((event) => event.type === "boss_stunned");
  assert.ok(stunned && stunned.type === "boss_stunned");
  assert.equal(actorOf(actors, "a").stunnedUntilMs, 17_000);
  // 硬直期间技能被服务端拒绝
  assert.equal(
    actors.applySkill("a", STOMP_EVENT, room.getSnapshot(), 12_000),
    null,
  );
});

test("Boss 进入召唤阶段会补充小怪，且总数不超过 14", () => {
  const config: CombatConfig = {
    ...DEFAULT_COMBAT,
    bossHp: 9_000,
    weapons: {
      ...DEFAULT_COMBAT.weapons,
      pistol: { ...DEFAULT_COMBAT.weapons.pistol!, damage: 600, rpm: 60_000 },
    },
  };
  const { room, actors } = createFight(config);
  const before = actors
    .getSnapshot()
    .filter((actor) => actor.kind === "monster").length;

  actors.applyInput("b", input(1, { x: 0, z: 0 }, INPUT_BUTTON.FIRE), 11_000);
  const outcome = actors.tick(room.getSnapshot(), 11_000);
  const phaseEvent = outcome.events.find(
    (event) => event.type === "boss_phase_changed",
  );
  assert.ok(phaseEvent && phaseEvent.type === "boss_phase_changed");
  assert.equal(phaseEvent.phase, 2);

  const after = actors
    .getSnapshot()
    .filter((actor) => actor.kind === "monster").length;
  assert.equal(after, Math.min(14, before + 2));
  assert.ok(actorOf(actors, "monster:summon:2:0").hp > 0);
});

test("同一时间只允许一个技能前摇，冷却期间拒绝再次施放", () => {
  const { room, actors } = createFight();
  assert.ok(actors.applySkill("a", STOMP_EVENT, room.getSnapshot(), 12_000));
  assert.equal(actors.applySkill("a", STOMP_EVENT, room.getSnapshot(), 12_100), null);
  assert.equal(actors.applySkill("a", BREATH_EVENT, room.getSnapshot(), 12_100), null);
});

test("小怪侦测到守卫后追击，并按服务端间隔造成近战伤害", () => {
  const { room, actors } = createFight();
  let now = walkTo(actors, room, "b", { x: -24, z: -14 }, 10_500);

  const hpBefore = actorOf(actors, "b").hp;
  let attacks = 0;
  let damage = 0;
  for (let frame = 0; frame < 150; frame += 1) {
    now += 1000 / 30;
    const outcome = actors.tick(room.getSnapshot(), now);
    for (const event of outcome.events) {
      if (event.type !== "monster_attack" || event.playerId !== "b") continue;
      attacks += 1;
      damage += event.damage;
    }
  }

  assert.ok(attacks > 0, "小怪应当追击并命中守卫");
  // 伤害只由服务端结算，客户端无法自报
  assert.equal(actorOf(actors, "b").hp, Math.max(0, hpBefore - damage));
});

test("守卫射击可击杀小怪，小怪按复活冷却重新出现", () => {
  const { room, actors } = createFight();
  let now = walkTo(actors, room, "b", { x: -24, z: -14 }, 10_500);
  const monsterId = "monster:s1:0";

  for (let attempt = 0; attempt < 8; attempt += 1) {
    if (actorOf(actors, monsterId).hp <= 0) break;
    const guardPosition = actorOf(actors, "b").position;
    const monsterPosition = actorOf(actors, monsterId).position;
    const dx = monsterPosition.x - guardPosition.x;
    const dz = monsterPosition.z - guardPosition.z;
    // 每发重新对准移动中的小怪
    actors.applyInput(
      "b",
      { ...input(++sequenceCounter, { x: 0, z: 0 }, INPUT_BUTTON.FIRE), yaw: Math.atan2(-dx, -dz) },
      now,
    );
    for (let frame = 0; frame < 10; frame += 1) {
      now += 1000 / 30;
      actors.tick(room.getSnapshot(), now);
    }
  }

  assert.equal(actorOf(actors, monsterId).hp, 0);

  now += 5_500;
  actors.tick(room.getSnapshot(), now);
  const revived = actorOf(actors, monsterId);
  assert.equal(revived.hp, revived.maxHp);
});

test("非战斗阶段清空小怪，避免下回合残留", () => {
  const { room, actors } = createFight();
  const expectedMonsters = TOWN_SQUARE.gameLayer.spawners.reduce(
    (total, spawner) => total + spawner.count,
    0,
  );
  assert.equal(
    actors.getSnapshot().filter((actor) => actor.kind === "monster").length,
    expectedMonsters,
  );

  actors.sync(room.getSnapshot(), [
    {
      type: "phase_changed",
      phase: "INTERMISSION",
      round: 1,
      atMs: 20_000,
      endsAtMs: null,
    },
  ]);
  assert.equal(
    actors.getSnapshot().filter((actor) => actor.kind === "monster").length,
    0,
  );
});

test("跳跃由服务端权威积分：最高点接近 MAX_JUMP_HEIGHT_M 并落回地面", () => {
  const { room, actors, playerId } = setup();
  assert.equal(
    actors.applyInput(playerId, input(1, { x: 0, z: 0 }, INPUT_BUTTON.JUMP), 0),
    true,
  );

  let apex = 0;
  for (let tick = 0; tick < 40; tick += 1) {
    actors.tick(room.getSnapshot(), 0);
    apex = Math.max(apex, actorOf(actors).position.y);
  }

  assert.ok(apex > MOVEMENT.MAX_JUMP_HEIGHT_M * 0.9, `跳跃最高点过低：${apex}`);
  assert.ok(apex <= MOVEMENT.MAX_JUMP_HEIGHT_M + 0.05, `跳跃高度超上限：${apex}`);
  closeTo(actorOf(actors).position.y, 0, 1e-6);
});

test("长按跳跃只起跳一次：落地后保持在地面", () => {
  const { room, actors, playerId } = setup();
  actors.applyInput(playerId, input(1, { x: 0, z: 0 }, INPUT_BUTTON.JUMP), 0);

  // 先跳完一轮（约 20 tick 落地）
  for (let tick = 0; tick < 40; tick += 1) actors.tick(room.getSnapshot(), 0);
  closeTo(actorOf(actors).position.y, 0, 1e-6);

  // 仍按住跳跃键，不应再次起跳
  for (let tick = 0; tick < 10; tick += 1) {
    actors.tick(room.getSnapshot(), 0);
    closeTo(actorOf(actors).position.y, 0, 1e-6);
  }
});

test("实心装饰建筑不生成墙段，碰撞为整块且屋顶可站立", () => {
  const stall = TOWN_SQUARE.world.buildings.find((building) => building.id === "b_stall_a");
  assert.ok(stall);
  assert.equal(stall.solid, true);
  assert.equal(buildBuildingWalls(stall).length, 0);

  const bounds = getBuildingBounds(stall);
  const body = WORLD_SOLIDS.find(
    (box) =>
      box.minX === bounds.minX &&
      box.maxX === bounds.maxX &&
      box.minZ === bounds.minZ &&
      box.maxZ === bounds.maxZ,
  );
  assert.ok(body, "实心建筑应有整块 footprint 碰撞");
  closeTo(body.height, stall.levels * stall.floorHeight);

  const roof = WORLD_WALKABLES.filter((box) => box.parentId === "b_stall_a_roof");
  assert.equal(roof.length, 1);
  closeTo(roof[0]!.topY, stall.levels * stall.floorHeight);
});

test("窗户真正开洞：窗台挡人、窗楣挡子弹，洞口高度与数据一致", () => {
  const bakery = TOWN_SQUARE.world.buildings.find((building) => building.id === "b_bakery");
  assert.ok(bakery);
  const segments = buildBuildingWalls(bakery).filter(
    (wall) => wall.openingId === "w_bakery_r1",
  );
  const sill = segments.find((wall) => !wall.lintel);
  const lintel = segments.find((wall) => wall.lintel);
  assert.ok(sill, "窗下应有窗台墙段");
  assert.ok(lintel, "窗上应有窗楣");
  closeTo(sill.bottomY, 0);
  closeTo(sill.topY, 1.2);
  closeTo(lintel.bottomY, 1.2 + 1.5);
  closeTo(lintel.topY, bakery.levels * bakery.floorHeight);
});



