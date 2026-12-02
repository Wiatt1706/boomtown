import {
  CONNECTION_STATE,
  ROLE,
  ROOM,
  ROOM_PHASE,
  ROUND_END_REASON,
} from "@boomtown/shared";
import type {
  ConnectionState,
  RoomPhase,
  RoomPlayerSnapshot,
  RoomSnapshot,
  RoundEndReason,
  ServerEvent,
} from "@boomtown/shared";

type ActiveRole = typeof ROLE.BOSS | typeof ROLE.GUARD;

interface PlayerSeat {
  id: string;
  role: ActiveRole;
  connection: ConnectionState;
  alive: boolean;
  respawnAtMs: number | null;
  protectedUntilMs: number;
  bossEligible: boolean;
  lastBossRound: number | null;
  bossScore: number;
  joinedAtMs: number;
  disconnectedAtMs: number | null;
  deathStreak: number;
  qualifiesForGap: boolean;
}

export type JoinResult =
  | { accepted: true; player: RoomPlayerSnapshot }
  | { accepted: false; reason: "room_full" | "already_joined" };

export type PermanentRoomEvent = Extract<
  ServerEvent,
  {
    type:
      | "phase_changed"
      | "player_joined"
      | "player_disconnected"
      | "player_reconnected"
      | "player_left"
      | "guard_down"
      | "player_respawned"
      | "round_ended"
      | "round_started";
  }
>;

/**
 * 永久房间领域状态机。网络传输、伤害计算与场景渲染均在此层之外。
 * 只有真实玩家可以担任 Boss；候选或人数不足时保持等待。
 */
export class PermanentRoom {
  private phase: RoomPhase = ROOM_PHASE.PREPARING;
  private round = 0;
  private bossId: string | null = null;
  private previousBossId: string | null = null;
  private phaseStartedAtMs: number | null = null;
  private phaseEndsAtMs: number | null = null;
  private readonly players = new Map<string, PlayerSeat>();
  private events: PermanentRoomEvent[] = [];
  private roundStartedAtMs: number | null = null;
  private roundBossKills = 0;
  private roundSkillHits = 0;

  join(playerId: string, nowMs: number): JoinResult {
    this.expireDisconnected(nowMs);

    if (this.players.has(playerId)) {
      return { accepted: false, reason: "already_joined" };
    }
    if (this.players.size >= ROOM.MAX_PLAYERS) {
      return { accepted: false, reason: "room_full" };
    }

    const seat: PlayerSeat = {
      id: playerId,
      role: ROLE.GUARD,
      connection: CONNECTION_STATE.CONNECTED,
      alive: true,
      respawnAtMs: null,
      protectedUntilMs:
        this.phase === ROOM_PHASE.FIGHTING ? nowMs + ROOM.JOIN_PROTECTION_MS : 0,
      bossEligible: false,
      lastBossRound: null,
      bossScore: 0,
      joinedAtMs: nowMs,
      disconnectedAtMs: null,
      deathStreak: 0,
      qualifiesForGap: false,
    };
    this.players.set(playerId, seat);
    this.events.push({ type: "player_joined", playerId, atMs: nowMs });

    if (this.phase === ROOM_PHASE.PREPARING) {
      if (this.phaseEndsAtMs === null) {
        if (!this.tryStartRound(nowMs)) this.beginPreparing(nowMs);
      }
    } else if (this.phase === ROOM_PHASE.NEXT_ROUND) {
      this.tryStartOrRecover(nowMs);
    }

    return { accepted: true, player: this.toPlayerSnapshot(seat) };
  }

  leave(playerId: string, nowMs: number): boolean {
    const seat = this.players.get(playerId);
    if (!seat) return false;

    const wasActiveBoss = this.phase === ROOM_PHASE.FIGHTING && this.bossId === playerId;
    this.players.delete(playerId);
    this.events.push({
      type: "player_left",
      playerId,
      atMs: nowMs,
      reason: "left",
    });

    if (wasActiveBoss) {
      this.endRound(nowMs, ROUND_END_REASON.BOSS_LEFT, playerId);
    } else if (this.phase === ROOM_PHASE.NEXT_ROUND) {
      this.tryStartOrRecover(nowMs);
    }
    return true;
  }

  disconnect(playerId: string, nowMs: number): boolean {
    const seat = this.players.get(playerId);
    if (!seat || seat.connection === CONNECTION_STATE.DISCONNECTED) return false;

    seat.connection = CONNECTION_STATE.DISCONNECTED;
    seat.disconnectedAtMs = nowMs;
    seat.qualifiesForGap = false;
    this.events.push({
      type: "player_disconnected",
      playerId,
      atMs: nowMs,
      reconnectDeadlineMs: nowMs + ROOM.RECONNECT_GRACE_MS,
    });
    return true;
  }

  reconnect(playerId: string, nowMs: number): boolean {
    const seat = this.players.get(playerId);
    if (!seat || seat.connection !== CONNECTION_STATE.DISCONNECTED) return false;
    if (seat.disconnectedAtMs === null) return false;

    if (nowMs - seat.disconnectedAtMs > ROOM.RECONNECT_GRACE_MS) {
      this.expireDisconnected(nowMs);
      return false;
    }

    seat.connection = CONNECTION_STATE.CONNECTED;
    seat.disconnectedAtMs = null;
    this.events.push({ type: "player_reconnected", playerId, atMs: nowMs });

    if (this.phase === ROOM_PHASE.PREPARING) {
      this.tryStartRound(nowMs);
    } else if (this.phase === ROOM_PHASE.NEXT_ROUND) {
      this.tryStartOrRecover(nowMs);
    }
    return true;
  }

  killGuard(playerId: string, nowMs: number): boolean {
    const seat = this.players.get(playerId);
    if (
      this.phase !== ROOM_PHASE.FIGHTING ||
      !seat ||
      seat.connection !== CONNECTION_STATE.CONNECTED ||
      seat.role !== ROLE.GUARD ||
      !seat.alive
    ) {
      return false;
    }

    seat.deathStreak += 1;
    this.roundBossKills += 1;
    const delayMs = Math.min(
      ROOM.GUARD_RESPAWN_BASE_MS + (seat.deathStreak - 1) * ROOM.GUARD_RESPAWN_STEP_MS,
      ROOM.GUARD_RESPAWN_CAP_MS,
    );
    seat.alive = false;
    seat.respawnAtMs = nowMs + delayMs;
    this.events.push({
      type: "guard_down",
      playerId,
      respawnAtMs: seat.respawnAtMs,
    });
    return true;
  }

  defeatBoss(nowMs: number): boolean {
    if (this.phase !== ROOM_PHASE.FIGHTING || this.bossId === null) return false;
    return this.endRound(nowMs, ROUND_END_REASON.BOSS_DEFEATED, this.bossId);
  }

  /**
   * 测试模式：把指定玩家切换为 Boss 或守卫。
   * 只在战斗阶段可用；角色变化通过 round_started 事件驱动 ActorManager 重置全部 Actor。
   */
  debugSetRole(playerId: string, role: "boss" | "guard", nowMs: number): boolean {
    if (this.phase !== ROOM_PHASE.FIGHTING) return false;
    const seat = this.players.get(playerId);
    if (!seat || seat.connection !== CONNECTION_STATE.CONNECTED) return false;

    let nextBossId: string;
    if (role === "boss") {
      if (this.bossId === playerId) return false;
      nextBossId = playerId;
    } else {
      if (this.bossId !== playerId) return false;
      const candidate = this.connectedPlayers()
        .filter((other) => other.id !== playerId)
        .sort((a, b) => a.joinedAtMs - b.joinedAtMs)[0];
      if (!candidate) return false;
      nextBossId = candidate.id;
    }

    if (this.bossId) this.previousBossId = this.bossId;
    this.bossId = nextBossId;
    for (const member of this.players.values()) {
      member.role = member.id === nextBossId ? ROLE.BOSS : ROLE.GUARD;
      member.alive = true;
      member.respawnAtMs = null;
      member.deathStreak = 0;
      member.protectedUntilMs = nowMs + ROOM.SPAWN_PROTECTION_MS;
      member.qualifiesForGap = false;
      if (member.id === nextBossId) member.lastBossRound = this.round;
    }

    // 复用 round_started：ActorManager 会按新角色重置位置/血量并清场重新召唤小怪。
    this.events.push({
      type: "round_started",
      round: this.round,
      bossId: nextBossId,
      startedAtMs: nowMs,
    });
    return true;
  }

  addBossScore(playerId: string, points: number): boolean {
    const seat = this.players.get(playerId);
    if (!seat) return false;
    seat.bossScore += points;
    return true;
  }

  /** 记录 Boss 技能有效命中守卫的次数，用于回合结算。 */
  recordSkillHits(count: number): void {
    if (this.phase !== ROOM_PHASE.FIGHTING || count <= 0) return;
    this.roundSkillHits += count;
  }

  tick(nowMs: number): void {
    this.expireDisconnected(nowMs);

    if (this.phase === ROOM_PHASE.FIGHTING) {
      for (const seat of this.players.values()) {
        if (seat.alive || seat.respawnAtMs === null || seat.respawnAtMs > nowMs) continue;
        seat.alive = true;
        seat.respawnAtMs = null;
        seat.protectedUntilMs = nowMs + ROOM.SPAWN_PROTECTION_MS;
        this.events.push({
          type: "player_respawned",
          playerId: seat.id,
          atMs: nowMs,
          protectedUntilMs: seat.protectedUntilMs,
        });
      }
      return;
    }

    if (this.phase === ROOM_PHASE.PREPARING) {
      if (this.phaseEndsAtMs !== null && nowMs >= this.phaseEndsAtMs) {
        this.completePreparing(nowMs);
      } else if (this.phaseEndsAtMs === null) {
        this.tryStartRound(nowMs);
      }
      return;
    }

    if (
      this.phase === ROOM_PHASE.INTERMISSION &&
      this.phaseEndsAtMs !== null &&
      nowMs >= this.phaseEndsAtMs
    ) {
      this.completeIntermission(nowMs);
    } else if (this.phase === ROOM_PHASE.NEXT_ROUND) {
      this.tryStartOrRecover(nowMs);
    }
  }

  getSnapshot(): RoomSnapshot {
    const players = [...this.players.values()]
      .sort((a, b) => a.joinedAtMs - b.joinedAtMs || a.id.localeCompare(b.id))
      .map((seat) => this.toPlayerSnapshot(seat));

    return {
      phase: this.phase,
      round: this.round,
      bossId: this.bossId,
      phaseStartedAtMs: this.phaseStartedAtMs,
      phaseEndsAtMs: this.phaseEndsAtMs,
      players,
    };
  }

  drainEvents(): PermanentRoomEvent[] {
    const drained = this.events;
    this.events = [];
    return drained;
  }

  private expireDisconnected(nowMs: number): void {
    for (const seat of [...this.players.values()]) {
      if (
        seat.connection !== CONNECTION_STATE.DISCONNECTED ||
        seat.disconnectedAtMs === null ||
        nowMs - seat.disconnectedAtMs <= ROOM.RECONNECT_GRACE_MS
      ) {
        continue;
      }

      const wasActiveBoss = this.phase === ROOM_PHASE.FIGHTING && this.bossId === seat.id;
      this.players.delete(seat.id);
      this.events.push({
        type: "player_left",
        playerId: seat.id,
        atMs: nowMs,
        reason: "reconnect_expired",
      });
      if (wasActiveBoss) {
        this.endRound(nowMs, ROUND_END_REASON.BOSS_RECONNECT_EXPIRED, seat.id);
      }
    }

    if (this.phase === ROOM_PHASE.NEXT_ROUND) this.tryStartOrRecover(nowMs);
  }

  private beginPreparing(nowMs: number): void {
    for (const seat of this.players.values()) {
      seat.qualifiesForGap = seat.connection === CONNECTION_STATE.CONNECTED;
    }
    this.setPhase(ROOM_PHASE.PREPARING, nowMs, nowMs + ROOM.GAP_SECONDS_MIN * 1000);
  }

  private completePreparing(nowMs: number): void {
    this.phaseEndsAtMs = null;
    this.grantGapEligibility();
    if (this.tryStartRound(nowMs)) return;

    if (this.connectedPlayers().length > 0 && !this.selectBoss()) {
      this.beginPreparing(nowMs);
    }
  }

  private endRound(nowMs: number, reason: RoundEndReason, bossId: string): boolean {
    if (this.phase !== ROOM_PHASE.FIGHTING || this.bossId !== bossId) return false;

    this.previousBossId = bossId;
    this.setPhase(ROOM_PHASE.BOSS_DEFEATED, nowMs, null);
    const nextRoundAtMs = nowMs + ROOM.GAP_SECONDS_MIN * 1000;
    this.events.push({
      type: "round_ended",
      round: this.round,
      bossId,
      reason,
      endedAtMs: nowMs,
      nextRoundAtMs,
      stats: {
        survivalMs: Math.max(0, nowMs - (this.roundStartedAtMs ?? nowMs)),
        kills: this.roundBossKills,
        skillHits: this.roundSkillHits,
      },
    });

    this.bossId = null;
    for (const seat of this.players.values()) {
      seat.qualifiesForGap = seat.connection === CONNECTION_STATE.CONNECTED;
    }
    this.setPhase(ROOM_PHASE.INTERMISSION, nowMs, nextRoundAtMs);
    return true;
  }

  private completeIntermission(nowMs: number): void {
    this.grantGapEligibility();
    this.setPhase(ROOM_PHASE.APPLYING_SCENE, nowMs, null);
    // 场景版本系统尚未接入；当前没有待应用版本，因此这里仅进行空转换。
    this.setPhase(ROOM_PHASE.NEXT_ROUND, nowMs, null);
    this.tryStartOrRecover(nowMs);
  }

  private tryStartOrRecover(nowMs: number): void {
    if (this.tryStartRound(nowMs)) return;
    if (
      this.phase === ROOM_PHASE.NEXT_ROUND &&
      this.connectedPlayers().length >= 2 &&
      !this.selectBoss()
    ) {
      this.beginPreparing(nowMs);
    }
  }

  private tryStartRound(nowMs: number): boolean {
    if (this.phase !== ROOM_PHASE.PREPARING && this.phase !== ROOM_PHASE.NEXT_ROUND) {
      return false;
    }
    if (this.phase === ROOM_PHASE.PREPARING && this.phaseEndsAtMs !== null) return false;
    if (this.connectedPlayers().length < 2) return false;

    const nextBoss = this.selectBoss();
    if (!nextBoss) return false;

    this.round += 1;
    this.bossId = nextBoss.id;
    this.roundStartedAtMs = nowMs;
    this.roundBossKills = 0;
    this.roundSkillHits = 0;
    this.setPhase(ROOM_PHASE.FIGHTING, nowMs, null);

    for (const seat of this.players.values()) {
      seat.role = seat.id === nextBoss.id ? ROLE.BOSS : ROLE.GUARD;
      seat.alive = true;
      seat.respawnAtMs = null;
      seat.protectedUntilMs = nowMs + ROOM.SPAWN_PROTECTION_MS;
      seat.deathStreak = 0;
      seat.qualifiesForGap = false;
      if (seat.id === nextBoss.id) seat.lastBossRound = this.round;
    }

    this.events.push({
      type: "round_started",
      round: this.round,
      bossId: nextBoss.id,
      startedAtMs: nowMs,
    });
    return true;
  }

  private grantGapEligibility(): void {
    for (const seat of this.players.values()) {
      if (seat.qualifiesForGap && seat.connection === CONNECTION_STATE.CONNECTED) {
        seat.bossEligible = true;
      }
      seat.qualifiesForGap = false;
    }
  }

  private connectedPlayers(): PlayerSeat[] {
    return [...this.players.values()].filter(
      (seat) => seat.connection === CONNECTION_STATE.CONNECTED,
    );
  }

  private selectBoss(): PlayerSeat | undefined {
    return this.connectedPlayers()
      .filter(
        (seat) =>
          seat.bossEligible &&
          seat.id !== this.previousBossId,
      )
      .sort((a, b) => {
        const neverBossOrder =
          a.lastBossRound === null && b.lastBossRound === null
            ? 0
            : a.lastBossRound === null
              ? -1
              : b.lastBossRound === null
                ? 1
                : 0;
        return (
          neverBossOrder ||
          (a.lastBossRound ?? 0) - (b.lastBossRound ?? 0) ||
          a.joinedAtMs - b.joinedAtMs ||
          a.id.localeCompare(b.id)
        );
      })[0];
  }

  private setPhase(phase: RoomPhase, startedAtMs: number, endsAtMs: number | null): void {
    this.phase = phase;
    this.phaseStartedAtMs = startedAtMs;
    this.phaseEndsAtMs = endsAtMs;
    this.events.push({
      type: "phase_changed",
      phase,
      round: this.round,
      atMs: startedAtMs,
      endsAtMs,
    });
  }

  private toPlayerSnapshot(seat: PlayerSeat): RoomPlayerSnapshot {
    return {
      id: seat.id,
      role: seat.role,
      connection: seat.connection,
      alive: seat.alive,
      respawnAtMs: seat.respawnAtMs,
      protectedUntilMs: seat.protectedUntilMs,
      reconnectDeadlineMs:
        seat.disconnectedAtMs === null
          ? null
          : seat.disconnectedAtMs + ROOM.RECONNECT_GRACE_MS,
      bossEligible: seat.bossEligible,
      lastBossRound: seat.lastBossRound,
      bossScore: seat.bossScore,
    };
  }
}
