import assert from "node:assert/strict";
import test from "node:test";
import { ROOM, ROOM_PHASE } from "@boomtown/shared";
import type { ServerEvent } from "@boomtown/shared";
import { PermanentRoom } from "./room.js";

function getPlayer(room: PermanentRoom, playerId: string) {
  const player = room.getSnapshot().players.find((candidate) => candidate.id === playerId);
  assert.ok(player, `missing player ${playerId}`);
  return player;
}

function createFirstFight(players = ["a", "b"]): PermanentRoom {
  const room = new PermanentRoom();
  for (const playerId of players) room.join(playerId, 0);
  room.tick(10_000);
  assert.equal(room.getSnapshot().phase, ROOM_PHASE.FIGHTING);
  assert.equal(room.getSnapshot().round, 1);
  return room;
}

test("房间最多保留 10 个席位，重复加入不会占用新席位", () => {
  const room = new PermanentRoom();

  for (let index = 0; index < ROOM.MAX_PLAYERS; index += 1) {
    assert.equal(room.join(`player-${index}`, 0).accepted, true);
  }

  assert.deepEqual(room.join("overflow", 0), {
    accepted: false,
    reason: "room_full",
  });
  assert.deepEqual(room.join("player-0", 0), {
    accepted: false,
    reason: "already_joined",
  });
  assert.equal(room.getSnapshot().players.length, ROOM.MAX_PLAYERS);
});

test("首位玩家触发 10 秒首次准备期，只有完整经历者获得候选资格", () => {
  const room = new PermanentRoom();
  assert.equal(room.getSnapshot().phaseStartedAtMs, null);

  room.join("a", 0);
  assert.equal(room.getSnapshot().phase, ROOM_PHASE.PREPARING);
  assert.equal(room.getSnapshot().phaseStartedAtMs, 0);
  assert.equal(room.getSnapshot().phaseEndsAtMs, 10_000);
  assert.equal(room.getSnapshot().round, 0);
  assert.equal(room.getSnapshot().bossId, null);

  room.join("late", 5_000);
  room.tick(9_999);
  assert.equal(room.getSnapshot().phase, ROOM_PHASE.PREPARING);
  room.tick(10_000);

  const snapshot = room.getSnapshot();
  assert.equal(snapshot.phase, ROOM_PHASE.FIGHTING);
  assert.equal(snapshot.round, 1);
  assert.equal(snapshot.bossId, "a");
  assert.equal(getPlayer(room, "a").bossEligible, true);
  assert.equal(getPlayer(room, "late").bossEligible, false);
});

test("首次准备期结束后不足 2 人时等待，新玩家到齐后由真实玩家担任 Boss", () => {
  const room = new PermanentRoom();
  room.join("a", 0);
  room.tick(10_000);

  assert.equal(room.getSnapshot().phase, ROOM_PHASE.PREPARING);
  assert.equal(room.getSnapshot().phaseEndsAtMs, null);
  assert.equal(room.getSnapshot().round, 0);
  assert.equal(room.getSnapshot().bossId, null);
  assert.equal(getPlayer(room, "a").bossEligible, true);

  room.join("b", 20_000);
  assert.equal(room.getSnapshot().phase, ROOM_PHASE.FIGHTING);
  assert.equal(room.getSnapshot().round, 1);
  assert.equal(room.getSnapshot().bossId, "a");
});

test("正常回合依次经过六态，无场景系统时不伪造场景应用成功", () => {
  const room = createFirstFight();
  room.drainEvents();

  assert.equal(room.defeatBoss(11_000), true);
  room.tick(21_000);
  const events: ServerEvent[] = room.drainEvents();

  assert.deepEqual(
    events.filter((event) => event.type === "phase_changed").map((event) => event.phase),
    [
      ROOM_PHASE.BOSS_DEFEATED,
      ROOM_PHASE.INTERMISSION,
      ROOM_PHASE.APPLYING_SCENE,
      ROOM_PHASE.NEXT_ROUND,
      ROOM_PHASE.FIGHTING,
    ],
  );
  assert.equal(events.some((event) => event.type === "scene_applied"), false);
  assert.equal(events.filter((event) => event.type === "round_ended").length, 1);
  assert.equal(room.getSnapshot().round, 2);
  assert.equal(room.getSnapshot().bossId, "b");
});

test("战斗中与间隙中途加入者都要等待一个完整间隙", () => {
  const room = createFirstFight();
  room.join("during-fight", 11_000);
  room.defeatBoss(12_000);
  room.join("during-gap", 13_000);
  room.tick(22_000);

  assert.equal(room.getSnapshot().bossId, "b");
  assert.equal(getPlayer(room, "during-fight").bossEligible, true);
  assert.equal(getPlayer(room, "during-gap").bossEligible, false);

  room.defeatBoss(23_000);
  room.tick(33_000);
  assert.equal(getPlayer(room, "during-gap").bossEligible, true);
});

test("守卫自动无限复活，读秒递增并在 8 秒封顶，全部倒地也不结束回合", () => {
  const room = createFirstFight();
  let nowMs = 10_000;

  for (let death = 0; death < 20; death += 1) {
    assert.equal(room.killGuard("b", nowMs), true);
    const expectedDelay = Math.min(
      ROOM.GUARD_RESPAWN_BASE_MS + death * ROOM.GUARD_RESPAWN_STEP_MS,
      ROOM.GUARD_RESPAWN_CAP_MS,
    );
    assert.equal(getPlayer(room, "b").respawnAtMs, nowMs + expectedDelay);
    assert.equal(getPlayer(room, "b").alive, false);
    assert.equal(room.getSnapshot().phase, ROOM_PHASE.FIGHTING);
    assert.equal(room.getSnapshot().round, 1);

    room.tick(nowMs + expectedDelay - 1);
    assert.equal(getPlayer(room, "b").alive, false);
    nowMs += expectedDelay;
    room.tick(nowMs);
    assert.equal(getPlayer(room, "b").alive, true);
    assert.equal(
      getPlayer(room, "b").protectedUntilMs,
      nowMs + ROOM.SPAWN_PROTECTION_MS,
    );
  }
});

test("公平队列优先未任职者，再按最久未任职和加入顺序轮换，积分不影响顺序", () => {
  const room = createFirstFight(["a", "b", "c"]);
  room.addBossScore("b", 1_000);
  room.addBossScore("c", 0);

  assert.equal(room.getSnapshot().bossId, "a");
  room.defeatBoss(10_000);
  room.tick(20_000);
  assert.equal(room.getSnapshot().bossId, "b");

  room.defeatBoss(20_000);
  room.tick(30_000);
  assert.equal(room.getSnapshot().bossId, "c");

  room.defeatBoss(30_000);
  room.tick(40_000);
  assert.equal(room.getSnapshot().bossId, "a");
});

test("两名玩家可逐回合交替，旧两轮硬冷却不会阻塞公平轮换", () => {
  const room = createFirstFight();
  assert.equal(room.getSnapshot().bossId, "a");

  room.defeatBoss(11_000);
  room.tick(21_000);
  assert.equal(room.getSnapshot().round, 2);
  assert.equal(room.getSnapshot().bossId, "b");

  room.defeatBoss(22_000);
  room.tick(32_000);
  assert.equal(room.getSnapshot().round, 3);
  assert.equal(room.getSnapshot().bossId, "a");
});

test("Boss 主动退出只执行一次特殊离场结算", () => {
  const room = createFirstFight();
  room.drainEvents();

  assert.equal(room.leave("a", 11_000), true);
  assert.equal(room.getSnapshot().phase, ROOM_PHASE.INTERMISSION);
  assert.equal(room.getSnapshot().bossId, null);
  assert.equal(room.getSnapshot().players.some((player) => player.id === "a"), false);
  assert.equal(room.defeatBoss(11_000), false);
  assert.equal(room.leave("a", 11_000), false);

  const ended = room.drainEvents().filter((event) => event.type === "round_ended");
  assert.equal(ended.length, 1);
  assert.equal(ended[0].reason, "boss_left");
  assert.equal(ended[0].bossId, "a");

  room.join("c", 12_000);
  room.tick(21_000);
  assert.equal(room.getSnapshot().round, 2);
  assert.equal(room.getSnapshot().bossId, "b");
  assert.equal(room.drainEvents().filter((event) => event.type === "round_ended").length, 0);
});

test("Boss 断线保留 30 秒，超时只执行一次特殊离场结算", () => {
  const room = createFirstFight();
  room.disconnect("a", 11_000);
  room.drainEvents();

  room.tick(41_000);
  assert.equal(room.getSnapshot().phase, ROOM_PHASE.FIGHTING);
  assert.equal(room.getSnapshot().bossId, "a");
  assert.equal(getPlayer(room, "a").connection, "disconnected");

  room.tick(41_001);
  assert.equal(room.getSnapshot().phase, ROOM_PHASE.INTERMISSION);
  assert.equal(room.getSnapshot().bossId, null);
  assert.equal(room.getSnapshot().players.some((player) => player.id === "a"), false);
  assert.equal(room.defeatBoss(41_001), false);

  const ended = room.drainEvents().filter((event) => event.type === "round_ended");
  assert.equal(ended.length, 1);
  assert.equal(ended[0].reason, "boss_reconnect_expired");
  room.tick(51_001);
  assert.equal(room.drainEvents().filter((event) => event.type === "round_ended").length, 0);
});

test("30 秒内可重连并保留席位，超时后席位释放", () => {
  const room = new PermanentRoom();
  room.join("player", 0);
  room.disconnect("player", 1_000);

  assert.equal(room.reconnect("player", 31_000), true);
  assert.equal(getPlayer(room, "player").connection, "connected");

  room.disconnect("player", 31_000);
  assert.equal(room.reconnect("player", 61_001), false);
  assert.equal(room.getSnapshot().players.length, 0);
  assert.equal(
    room.drainEvents().some(
      (event) => event.type === "player_left" && event.reason === "reconnect_expired",
    ),
    true,
  );
});

test("候选断线时 NEXT_ROUND 等待且不使用 AI，重连后可继续", () => {
  const room = createFirstFight(["a", "b", "c"]);
  room.defeatBoss(10_000);
  room.tick(20_000);
  assert.equal(room.getSnapshot().bossId, "b");

  room.disconnect("a", 21_000);
  room.disconnect("c", 21_000);
  room.defeatBoss(22_000);
  room.tick(32_000);

  assert.equal(room.getSnapshot().phase, ROOM_PHASE.NEXT_ROUND);
  assert.equal(room.getSnapshot().bossId, null);
  assert.equal(room.getSnapshot().round, 2);

  assert.equal(room.reconnect("c", 33_000), true);
  assert.equal(room.getSnapshot().phase, ROOM_PHASE.FIGHTING);
  assert.equal(room.getSnapshot().round, 3);
  assert.equal(room.getSnapshot().bossId, "c");
});

test("没有合格候选时开启新的完整准备期恢复，不会永久卡死或启用 AI", () => {
  const room = createFirstFight();
  room.leave("b", 11_000);
  room.defeatBoss(12_000);
  room.join("new-player", 13_000);
  room.tick(22_000);

  assert.equal(room.getSnapshot().phase, ROOM_PHASE.PREPARING);
  assert.equal(room.getSnapshot().phaseEndsAtMs, 32_000);
  assert.equal(room.getSnapshot().bossId, null);
  assert.equal(getPlayer(room, "new-player").bossEligible, false);

  room.tick(32_000);
  assert.equal(room.getSnapshot().phase, ROOM_PHASE.FIGHTING);
  assert.equal(room.getSnapshot().round, 2);
  assert.equal(room.getSnapshot().bossId, "new-player");
});

test("回合结算记录存活时长、击倒与技能命中", () => {
  const room = createFirstFight();
  room.drainEvents();

  room.killGuard("b", 12_000);
  room.recordSkillHits(1);
  assert.equal(room.defeatBoss(13_000), true);

  const ended = room.drainEvents().filter((event) => event.type === "round_ended");
  assert.equal(ended.length, 1);
  assert.deepEqual(ended[0].stats, { survivalMs: 3_000, kills: 1, skillHits: 1 });
});
