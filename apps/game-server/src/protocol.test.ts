import assert from "node:assert/strict";
import test from "node:test";
import {
  ClientEventSchema,
  INPUT_BUTTON,
  PROTOCOL_VERSION,
  ROOM_PHASE,
  RoundEndedEventSchema,
  RoundStartedEventSchema,
  RoomSnapshotSchema,
  ServerEventSchema,
} from "@boomtown/shared";
import { PermanentRoom } from "./room.js";

test("匿名加入不强制设备指纹，仍校验协议版本和会话字段", () => {
  const join = {
    type: "join",
    protocolVersion: PROTOCOL_VERSION,
    playerId: "player-1",
    displayName: "守卫一",
    sessionToken: "session-token",
  };

  assert.equal(ClientEventSchema.safeParse(join).success, true);
  assert.equal(
    ClientEventSchema.safeParse({ ...join, deviceFingerprint: "optional-risk-signal" }).success,
    true,
  );
  assert.equal(
    ClientEventSchema.safeParse({ ...join, protocolVersion: PROTOCOL_VERSION + 1 }).success,
    false,
  );
  assert.equal(ClientEventSchema.safeParse({ ...join, sessionToken: "" }).success, false);
  assert.equal(ClientEventSchema.safeParse({ type: "leave" }).success, true);
});

test("移动输入携带按键位掩码并拒绝非法数值", () => {
  const input = {
    type: "input",
    sequence: 1,
    clientTimeMs: 100,
    move: { x: 1, z: 0 },
    yaw: 0.5,
    pitch: -0.1,
    buttons: INPUT_BUTTON.FIRE | INPUT_BUTTON.SPRINT,
  };

  assert.equal(ClientEventSchema.safeParse(input).success, true);
  assert.equal(ClientEventSchema.safeParse({ ...input, buttons: -1 }).success, false);
  assert.equal(
    ClientEventSchema.safeParse({ ...input, move: { x: Number.NaN, z: 0 } }).success,
    false,
  );
});

test("快照只接受 V3 六态，并允许首轮开始前 round 为 0", () => {
  const room = new PermanentRoom();
  const emptySnapshot = room.getSnapshot();
  assert.equal(RoomSnapshotSchema.safeParse(emptySnapshot).success, true);
  assert.equal(emptySnapshot.round, 0);
  assert.equal(emptySnapshot.phase, ROOM_PHASE.PREPARING);

  for (const phase of Object.values(ROOM_PHASE)) {
    assert.equal(RoomSnapshotSchema.safeParse({ ...emptySnapshot, phase }).success, true);
  }
  assert.equal(RoomSnapshotSchema.safeParse({ ...emptySnapshot, phase: "combat" }).success, false);
  assert.equal(RoomSnapshotSchema.safeParse({ ...emptySnapshot, phase: "gap" }).success, false);
});

test("回合事件要求真实玩家 Boss 和明确的结算原因", () => {
  const started = {
    type: "round_started",
    round: 1,
    bossId: "player-a",
    startedAtMs: 10_000,
  };
  const ended = {
    type: "round_ended",
    round: 1,
    bossId: "player-a",
    reason: "boss_left",
    endedAtMs: 11_000,
    nextRoundAtMs: 21_000,
    stats: { survivalMs: 1_000, kills: 0, skillHits: 0 },
  };

  assert.equal(RoundStartedEventSchema.safeParse(started).success, true);
  assert.equal(RoundStartedEventSchema.safeParse({ ...started, bossId: null }).success, false);
  assert.equal(RoundEndedEventSchema.safeParse(ended).success, true);
  assert.equal(
    RoundEndedEventSchema.safeParse({ ...ended, reason: "boss_reconnect_expired" }).success,
    true,
  );
  assert.equal(RoundEndedEventSchema.safeParse({ ...ended, reason: "ai_takeover" }).success, false);
  assert.equal(
    RoundEndedEventSchema.safeParse({ ...ended, stats: { survivalMs: 1_000 } }).success,
    false,
  );
});

test("完整房间循环的输出可直接通过快照与线上事件协议校验", () => {
  const room = new PermanentRoom();
  room.join("a", 0);
  room.join("b", 0);
  room.tick(10_000);
  room.defeatBoss(11_000);
  room.tick(21_000);
  room.disconnect("b", 22_000);
  const snapshot = room.getSnapshot();

  assert.equal(RoomSnapshotSchema.safeParse(snapshot).success, true);
  assert.equal(
    ServerEventSchema.safeParse({
      type: "snapshot",
      serverTimeMs: 22_000,
      tick: 3,
      room: snapshot,
      actors: [],
    }).success,
    true,
  );

  const events = room.drainEvents();
  assert.ok(events.some((event) => event.type === "phase_changed"));
  assert.ok(events.some((event) => event.type === "round_ended"));
  for (const event of events) {
    assert.equal(ServerEventSchema.safeParse(event).success, true);
  }
});
