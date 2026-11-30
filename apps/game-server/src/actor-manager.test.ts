import assert from "node:assert/strict";
import test from "node:test";
import { INPUT_BUTTON } from "@boomtown/shared";
import type { ClientEvent } from "@boomtown/shared";
import { ActorManager, MOVEMENT, balanceForGuards, rayWallDistance } from "./actor-manager.js";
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

  const actor = actorOf(actors);
  closeTo(actor.position.x, MOVEMENT.GUARD_SPEED_MPS / 30);
  closeTo(actor.position.z, 24);
  closeTo(actor.velocity.x, MOVEMENT.GUARD_SPEED_MPS);
  assert.equal(actor.sequence, 1);
});

test("乱序和重复输入不会倒推 Actor，超长对角输入会被归一化", () => {
  const { room, actors, playerId } = setup();
  actors.applyInput(playerId, input(10, { x: 1, z: 0 }), 0);
  assert.equal(actors.applyInput(playerId, input(10, { x: 0, z: 1 }), 0), false);
  assert.equal(actors.applyInput(playerId, input(9, { x: 0, z: 1 }), 0), false);
  actors.tick(room.getSnapshot(), 0);
  assert.equal(actorOf(actors).position.z, 24);

  assert.equal(actors.applyInput(playerId, input(11, { x: 10, z: 10 }), 1), true);
  actors.tick(room.getSnapshot(), 1);
  const actor = actorOf(actors);
  const expectedStep = MOVEMENT.GUARD_SPEED_MPS / 30 / Math.sqrt(2);
  closeTo(actor.position.x, MOVEMENT.GUARD_SPEED_MPS / 30 + expectedStep);
  closeTo(actor.position.z, 24 + expectedStep);
  closeTo(Math.hypot(actor.velocity.x, actor.velocity.z), MOVEMENT.GUARD_SPEED_MPS);
});

test("Shift 仅提高守卫速度，输入超时后立即停止", () => {
  const { room, actors, playerId } = setup();
  actors.applyInput(playerId, input(1, { x: 1, z: 0 }, INPUT_BUTTON.SPRINT), 0);
  actors.tick(room.getSnapshot(), 0);
  closeTo(
    actorOf(actors).position.x,
    (MOVEMENT.GUARD_SPEED_MPS * MOVEMENT.SPRINT_MULTIPLIER) / 30,
  );

  actors.tick(room.getSnapshot(), MOVEMENT.INPUT_TIMEOUT_MS + 1);
  const stopped = actorOf(actors);
  closeTo(stopped.position.x, (MOVEMENT.GUARD_SPEED_MPS * MOVEMENT.SPRINT_MULTIPLIER) / 30);
  assert.deepEqual(stopped.velocity, { x: 0, y: 0, z: 0 });
});

test("地图边界与建筑碰撞由服务端阻止", () => {
  const { room, actors, playerId } = setup();
  let sequence = 0;
  for (let frame = 0; frame < 500; frame += 1) {
    actors.applyInput(playerId, input(++sequence, { x: 0, z: -1 }), frame * 34);
    actors.tick(room.getSnapshot(), frame * 34);
  }
  const atBoundary = actorOf(actors);
  closeTo(atBoundary.position.z, -40 + MOVEMENT.GUARD_RADIUS_M);
  assert.equal(atBoundary.velocity.z, 0);

  const buildingSetup = setup("a-first");
  // 第二名玩家使用 guard2 出生点，便于接近面包店侧面。
  buildingSetup.room.join("builder", 0);
  buildingSetup.actors.sync(
    buildingSetup.room.getSnapshot(),
    buildingSetup.room.drainEvents(),
  );
  const builder = "builder";
  for (let frame = 0; frame < 80; frame += 1) {
    buildingSetup.actors.applyInput(builder, input(++sequence, { x: 0, z: -1 }), frame * 34);
    buildingSetup.actors.tick(buildingSetup.room.getSnapshot(), frame * 34);
  }
  assert.ok(actorOf(buildingSetup.actors, builder).position.z <= 6.5);
  for (let frame = 80; frame < 130; frame += 1) {
    buildingSetup.actors.applyInput(builder, input(++sequence, { x: -1, z: 0 }), frame * 34);
    buildingSetup.actors.tick(buildingSetup.room.getSnapshot(), frame * 34);
  }
  const atWall = actorOf(buildingSetup.actors, builder).position;
  assert.ok(atWall.x >= -20 + MOVEMENT.GUARD_RADIUS_M - 0.2);
  assert.ok(atWall.x < -19);
  assert.ok(atWall.z < 6.55);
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
  closeTo(actorOf(actors).position.z, beforeDisconnect.z + MOVEMENT.GUARD_SPEED_MPS / 30);

  room.leave(playerId, 200);
  actors.sync(room.getSnapshot(), room.drainEvents());
  assert.equal(actors.getSnapshot().length, 0);
});

test("回合开始按新角色重置出生点和 HP，不生成 AI Actor", () => {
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
  assert.deepEqual(boss.position, { x: 0, y: 0, z: -22 });
  assert.deepEqual(guard.position, { x: 0, y: 0, z: 24 });
  assert.equal(boss.hp, Math.round(DEFAULT_COMBAT.bossHp * 0.65));
  assert.equal(guard.hp, 100);
  assert.equal(actors.getSnapshot().length, 2);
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
  assert.equal(
    rayWallDistance({ x: 0, y: 1.6, z: -8 }, { x: -1, y: 0, z: 0 }, 60),
    20,
  );
  assert.equal(
    rayWallDistance({ x: 0, y: 10, z: -8 }, { x: -1, y: 0, z: 0 }, 60),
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
  for (let frame = 0; frame < 400; frame += 1) {
    const position = actorOf(actors, playerId).position;
    const dx = target.x - position.x;
    const dz = target.z - position.z;
    const distance = Math.hypot(dx, dz);
    if (distance <= 1) return now;
    actors.applyInput(
      playerId,
      input(++sequenceCounter, { x: dx / distance, z: dz / distance }),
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

  assert.equal(actorOf(actors, "a").maxHp, Math.round(DEFAULT_COMBAT.bossHp * 0.725));
  const started = actors.applySkill("a", STOMP_EVENT, room.getSnapshot(), 11_000);
  assert.ok(started && started.type === "skill_started");
  assert.equal(started.cooldownEndsAtMs - started.startedAtMs, 10_800);

  const balance = balanceForGuards(3);
  closeTo(balance.hpFactor, 0.725);
  closeTo(balance.stompCooldownMult, 1.2);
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

