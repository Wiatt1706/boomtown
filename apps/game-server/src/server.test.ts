import assert from "node:assert/strict";
import test from "node:test";
import {
  INPUT_BUTTON,
  PROTOCOL_VERSION,
  ROOM,
  ROOM_PHASE,
  ServerEventSchema,
} from "@boomtown/shared";
import type { ServerEvent } from "@boomtown/shared";
import { GameServer } from "./server.js";
import { DEFAULT_COMBAT } from "./content.js";

class MockChannel {
  id = Math.random().toString(36).slice(2, 10);
  closed = false;
  events: ServerEvent[] = [];
  roomId: string | null = null;

  emit(eventName: string, data?: unknown) {
    if (eventName === "server_event" && typeof data === "string") {
      this.events.push(JSON.parse(data) as ServerEvent);
    }
  }

  async close() {
    this.closed = true;
  }

  join(roomId: string) {
    this.roomId = roomId;
  }

  onDisconnect(_cb: (state: string) => void) {}
}

function makeJoin(playerId: string, reconnectToken?: string) {
  return JSON.stringify({
    type: "join",
    protocolVersion: PROTOCOL_VERSION,
    playerId,
    displayName: `Player ${playerId}`,
    sessionToken: `session-${playerId}`,
    ...(reconnectToken ? { reconnectToken } : {}),
  });
}

function joinPlayer(server: GameServer, channel: MockChannel, playerId: string) {
  server.handleJoinChannel(channel, makeJoin(playerId));
  const welcome = channel.events.find((event) => event.type === "welcome");
  assert.ok(welcome && welcome.type === "welcome");
  return welcome;
}

function eventsOf<T extends ServerEvent["type"]>(channel: MockChannel, type: T) {
  return channel.events.filter((event) => event.type === type) as Extract<ServerEvent, { type: T }>[];
}

test("匿名玩家无设备指纹也可 join，welcome 返回首次准备期快照", () => {
  const server = new GameServer(() => 1_000);
  const channel = new MockChannel();
  const welcome = joinPlayer(server, channel, "p1");

  assert.equal(welcome.playerId, "p1");
  assert.equal(welcome.protocolVersion, PROTOCOL_VERSION);
  assert.ok(welcome.reconnectToken.length > 0);
  assert.equal(welcome.room.phase, ROOM_PHASE.PREPARING);
  assert.equal(welcome.room.round, 0);
  assert.equal(welcome.room.phaseStartedAtMs, 1_000);
  assert.equal(welcome.room.phaseEndsAtMs, 11_000);
  assert.equal(server.getRoom().getSnapshot().players.length, 1);
});

test("正确 Token 可在断线后由新 channel 重连接管，并轮换 Token", () => {
  let now = 1_000;
  const server = new GameServer(() => now);
  const channelA = new MockChannel();
  const channelB = new MockChannel();
  const firstWelcome = joinPlayer(server, channelA, "rc-player");

  server.handleDisconnectChannel(channelA);
  assert.equal(server.getRoom().getSnapshot().players.length, 1);

  now = 2_000;
  server.handleJoinChannel(channelB, makeJoin("rc-player", firstWelcome.reconnectToken));
  const secondWelcome = eventsOf(channelB, "welcome")[0];
  assert.ok(secondWelcome);
  assert.equal(secondWelcome.playerId, "rc-player");
  assert.notEqual(secondWelcome.reconnectToken, firstWelcome.reconnectToken);
  assert.equal(channelA.closed, true);
  assert.equal(server.getRoom().getSnapshot().players.length, 1);
  assert.equal(server.getConnections().hasPlayer("rc-player"), true);
});

test("错误 reconnectToken 被拒绝，且不会消耗原会话", () => {
  let now = 1_000;
  const server = new GameServer(() => now);
  const original = new MockChannel();
  const attacker = new MockChannel();
  const welcome = joinPlayer(server, original, "secure-player");
  server.handleDisconnectChannel(original);

  now = 2_000;
  server.handleJoinChannel(attacker, makeJoin("secure-player", "forged-token"));
  assert.equal(eventsOf(attacker, "welcome").length, 0);
  assert.equal(eventsOf(attacker, "error")[0]?.code, "forbidden");
  assert.equal(server.getRoom().getSnapshot().players[0]?.connection, "disconnected");

  const recovery = new MockChannel();
  server.handleJoinChannel(recovery, makeJoin("secure-player", welcome.reconnectToken));
  assert.equal(eventsOf(recovery, "welcome").length, 1);
  assert.equal(server.getRoom().getSnapshot().players[0]?.connection, "connected");
});

test("重连超时后原 Token 收到 reconnect_expired", () => {
  let now = 0;
  const server = new GameServer(() => now);
  const original = new MockChannel();
  const welcome = joinPlayer(server, original, "expired-player");
  server.handleDisconnectChannel(original);

  now = ROOM.RECONNECT_GRACE_MS + 1;
  server.tickNow();
  const lateChannel = new MockChannel();
  server.handleJoinChannel(lateChannel, makeJoin("expired-player", welcome.reconnectToken));

  assert.equal(eventsOf(lateChannel, "welcome").length, 0);
  assert.equal(eventsOf(lateChannel, "error")[0]?.code, "reconnect_expired");
  assert.equal(server.getRoom().getSnapshot().players.length, 0);
});

test("第 11 个玩家 join 收到 room_full error，房间仍保持 10 人", () => {
  const server = new GameServer(() => 1_000);
  for (let index = 0; index < ROOM.MAX_PLAYERS; index += 1) {
    joinPlayer(server, new MockChannel(), `p${index}`);
  }

  const overflow = new MockChannel();
  server.handleJoinChannel(overflow, makeJoin("overflow"));
  assert.equal(eventsOf(overflow, "welcome").length, 0);
  assert.equal(eventsOf(overflow, "error")[0]?.code, "room_full");
  assert.equal(server.getRoom().getSnapshot().players.length, ROOM.MAX_PLAYERS);
});

test("ping 请求收到 pong 回包且携带原始 clientTimeMs", () => {
  const server = new GameServer(() => 2_000);
  const channel = new MockChannel();
  joinPlayer(server, channel, "ping-me");

  server.handleClientEventChannel(channel, JSON.stringify({ type: "ping", clientTimeMs: 12_345 }));
  const pong = eventsOf(channel, "pong")[0];
  assert.ok(pong);
  assert.equal(pong.clientTimeMs, 12_345);
  assert.equal(pong.serverTimeMs, 2_000);
});

test("无效 JSON 收到 invalid_message", () => {
  const server = new GameServer(() => 3_000);
  const channel = new MockChannel();
  joinPlayer(server, channel, "bad");

  server.handleClientEventChannel(channel, "not json");
  assert.equal(eventsOf(channel, "error")[0]?.code, "invalid_message");
});

test("tick 驱动断线玩家过期释放并广播原因", () => {
  let now = 100_000;
  const server = new GameServer(() => now);
  const expiring = new MockChannel();
  const observer = new MockChannel();
  joinPlayer(server, expiring, "expire-me");
  joinPlayer(server, observer, "observer");
  server.handleDisconnectChannel(expiring);

  now = 130_001;
  server.tickNow();
  assert.equal(server.getRoom().getSnapshot().players.some((player) => player.id === "expire-me"), false);
  assert.equal(
    eventsOf(observer, "player_left").some(
      (event) => event.playerId === "expire-me" && event.reason === "reconnect_expired",
    ),
    true,
  );
});

test("手动 tickNow 驱动首次准备期和完整回合循环", () => {
  let now = 0;
  const server = new GameServer(() => now);
  const a = new MockChannel();
  const b = new MockChannel();
  joinPlayer(server, a, "a");
  joinPlayer(server, b, "b");

  now = 10_000;
  server.tickNow();
  assert.equal(server.getRoom().getSnapshot().round, 1);
  assert.equal(server.getRoom().getSnapshot().bossId, "a");

  now = 11_000;
  assert.equal(server.getRoom().defeatBoss(now), true);
  server.tickNow();
  now = 21_000;
  server.tickNow();

  assert.equal(server.getRoom().getSnapshot().round, 2);
  assert.equal(server.getRoom().getSnapshot().bossId, "b");
  assert.deepEqual(eventsOf(b, "round_started").map((event) => event.round), [1, 2]);
  assert.equal(eventsOf(b, "round_ended")[0]?.reason, "boss_defeated");
});

test("Boss 主动 leave 广播一次特殊结算并释放网络会话", () => {
  let now = 0;
  const server = new GameServer(() => now);
  const a = new MockChannel();
  const b = new MockChannel();
  joinPlayer(server, a, "a");
  joinPlayer(server, b, "b");
  now = 10_000;
  server.tickNow();

  now = 11_000;
  server.handleClientEventChannel(a, JSON.stringify({ type: "leave" }));
  server.tickNow();
  server.handleDisconnectChannel(a);

  assert.equal(server.getConnections().hasPlayer("a"), false);
  assert.equal(server.getRoom().getSnapshot().players.some((player) => player.id === "a"), false);
  assert.equal(server.getRoom().getSnapshot().phase, ROOM_PHASE.INTERMISSION);
  const ended = eventsOf(b, "round_ended");
  assert.equal(ended.length, 1);
  assert.equal(ended[0].reason, "boss_left");
  assert.equal(ended[0].bossId, "a");
  assert.equal(eventsOf(b, "player_left").some((event) => event.playerId === "a"), true);
});

test("快照广播携带真实 Actor 状态和已处理输入序列", () => {
  const server = new GameServer(() => 0);
  const a = new MockChannel();
  const b = new MockChannel();
  joinPlayer(server, a, "snap-a");
  joinPlayer(server, b, "snap-b");
  server.handleClientEventChannel(
    a,
    JSON.stringify({
      type: "input",
      sequence: 1,
      clientTimeMs: 0,
      move: { x: 1, z: 0 },
      yaw: 0,
      pitch: 0,
      buttons: 0,
    }),
  );
  server.tickNow();

  server["broadcastSnapshot"]();
  const snapshot = eventsOf(b, "snapshot").at(-1);
  assert.ok(snapshot);
  assert.equal(snapshot.room.players.length, 2);
  assert.equal(snapshot.room.round, 0);
  assert.equal(snapshot.room.phase, ROOM_PHASE.PREPARING);
  assert.equal(snapshot.actors.length, 2);
  const movingActor = snapshot.actors.find((actor) => actor.playerId === "snap-a");
  assert.ok(movingActor);
  assert.equal(movingActor.sequence, 1);
  assert.ok(movingActor.position.x > 0);
  assert.equal(movingActor.position.z, 24);
  assert.equal(ServerEventSchema.safeParse(snapshot).success, true);
});

test("GameServer.start/stop 管理定时循环且可重复停止", async () => {
  const server = new GameServer(() => 0);
  server.start();
  await new Promise((resolve) => setTimeout(resolve, 120));
  server.stop();
  server.stop();
  assert.ok(server);
});

test("守卫射击击破 Boss 后只结算一次并广播权威伤害", () => {
  let now = 0;
  const combat = { ...DEFAULT_COMBAT, bossHp: 34 };
  const server = new GameServer(() => now, combat);
  const bossChannel = new MockChannel();
  const guardChannel = new MockChannel();
  joinPlayer(server, bossChannel, "boss");
  joinPlayer(server, guardChannel, "guard");

  now = 10_000;
  server.tickNow();
  assert.equal(server.getRoom().getSnapshot().bossId, "boss");

  now = 11_000;
  server.handleClientEventChannel(
    guardChannel,
    JSON.stringify({
      type: "input",
      sequence: 1,
      clientTimeMs: now,
      move: { x: 0, z: 0 },
      yaw: 0,
      pitch: 0,
      buttons: INPUT_BUTTON.FIRE,
    }),
  );
  server.tickNow();

  const shot = eventsOf(guardChannel, "shot_fired")[0];
  assert.ok(shot);
  assert.equal(shot.hitPlayerId, "boss");
  assert.equal(server.getRoom().getSnapshot().phase, ROOM_PHASE.INTERMISSION);
  assert.equal(server.getActors().getSnapshot().find((actor) => actor.playerId === "boss")?.hp, 0);
  const ended = eventsOf(bossChannel, "round_ended");
  assert.equal(ended.length, 1);
  assert.equal(ended[0].reason, "boss_defeated");
  assert.equal(ended[0].stats.survivalMs, 1_000);
  assert.equal(ended[0].stats.kills, 0);
  assert.equal(ended[0].stats.skillHits, 0);

  server.tickNow();
  assert.equal(eventsOf(bossChannel, "round_ended").length, 1);
});
