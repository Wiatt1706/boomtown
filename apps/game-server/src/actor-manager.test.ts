import assert from "node:assert/strict";
import test from "node:test";
import { INPUT_BUTTON } from "@boomtown/shared";
import type { ClientEvent } from "@boomtown/shared";
import { ActorManager, MOVEMENT } from "./actor-manager.js";
import { PermanentRoom } from "./room.js";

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
  assert.equal(boss.hp, 1_200_000);
  assert.equal(guard.hp, 100);
  assert.equal(actors.getSnapshot().length, 2);
});
