import { z } from "zod";

/**
 * V3 JSON 协议契约。高频输入后续可改为二进制编码，但事件语义保持不变。
 * IP 由服务端从连接读取，客户端消息不接受自报 IP。
 */
export const PROTOCOL_VERSION = 5;

export const ROOM_PHASE = {
  PREPARING: "PREPARING",
  FIGHTING: "FIGHTING",
  BOSS_DEFEATED: "BOSS_DEFEATED",
  INTERMISSION: "INTERMISSION",
  APPLYING_SCENE: "APPLYING_SCENE",
  NEXT_ROUND: "NEXT_ROUND",
} as const;
export const RoomPhaseSchema = z.enum([
  ROOM_PHASE.PREPARING,
  ROOM_PHASE.FIGHTING,
  ROOM_PHASE.BOSS_DEFEATED,
  ROOM_PHASE.INTERMISSION,
  ROOM_PHASE.APPLYING_SCENE,
  ROOM_PHASE.NEXT_ROUND,
]);
export type RoomPhase = z.infer<typeof RoomPhaseSchema>;

export const ROUND_END_REASON = {
  BOSS_DEFEATED: "boss_defeated",
  BOSS_LEFT: "boss_left",
  BOSS_RECONNECT_EXPIRED: "boss_reconnect_expired",
} as const;
export const RoundEndReasonSchema = z.enum([
  ROUND_END_REASON.BOSS_DEFEATED,
  ROUND_END_REASON.BOSS_LEFT,
  ROUND_END_REASON.BOSS_RECONNECT_EXPIRED,
]);
export type RoundEndReason = z.infer<typeof RoundEndReasonSchema>;

export const CONNECTION_STATE = {
  CONNECTED: "connected",
  DISCONNECTED: "disconnected",
} as const;
export const ConnectionStateSchema = z.enum([
  CONNECTION_STATE.CONNECTED,
  CONNECTION_STATE.DISCONNECTED,
]);
export type ConnectionState = z.infer<typeof ConnectionStateSchema>;

export const INPUT_BUTTON = {
  FIRE: 1 << 0,
  JUMP: 1 << 1,
  SPRINT: 1 << 2,
  INTERACT: 1 << 3,
  RELOAD: 1 << 4,
} as const;

export const BOSS_SKILL = {
  STOMP: "stomp",
  BREATH: "breath",
  MISSILES: "missiles",
} as const;
export const BossSkillSchema = z.enum([
  BOSS_SKILL.STOMP,
  BOSS_SKILL.BREATH,
  BOSS_SKILL.MISSILES,
]);
export type BossSkill = z.infer<typeof BossSkillSchema>;

export const Vec2MessageSchema = z.object({
  x: z.number().finite(),
  z: z.number().finite(),
});
export const Vec3MessageSchema = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
  z: z.number().finite(),
});

export const RoleMessageSchema = z.enum(["boss", "guard", "spectator"]);
export const WeaponMessageSchema = z.enum([
  "pistol",
  "smg",
  "rifle",
  "shotgun",
  "sniper",
  "gatling",
  "rocket",
]);

export const RoomPlayerSnapshotSchema = z.object({
  id: z.string().min(1),
  role: RoleMessageSchema,
  connection: ConnectionStateSchema,
  alive: z.boolean(),
  respawnAtMs: z.number().int().nonnegative().nullable(),
  protectedUntilMs: z.number().int().nonnegative(),
  reconnectDeadlineMs: z.number().int().nonnegative().nullable(),
  bossEligible: z.boolean(),
  lastBossRound: z.number().int().positive().nullable(),
  bossScore: z.number().int().nonnegative(),
});
export type RoomPlayerSnapshot = z.infer<typeof RoomPlayerSnapshotSchema>;

export const RoomSnapshotSchema = z.object({
  phase: RoomPhaseSchema,
  round: z.number().int().nonnegative(),
  bossId: z.string().min(1).nullable(),
  phaseStartedAtMs: z.number().int().nonnegative().nullable(),
  phaseEndsAtMs: z.number().int().nonnegative().nullable(),
  players: z.array(RoomPlayerSnapshotSchema),
});
export type RoomSnapshot = z.infer<typeof RoomSnapshotSchema>;

/** Actor 类型：玩家角色或服务端 AI 小怪；老客户端缺省按玩家处理。 */
export const ACTOR_KIND = {
  PLAYER: "player",
  MONSTER: "monster",
} as const;
export const ActorKindSchema = z.enum([ACTOR_KIND.PLAYER, ACTOR_KIND.MONSTER]);
export type ActorKind = z.infer<typeof ActorKindSchema>;

export const ActorSnapshotSchema = z.object({
  playerId: z.string().min(1),
  /** 缺省 player，保证未升级的旧服务端快照仍可解析 */
  kind: ActorKindSchema.default(ACTOR_KIND.PLAYER),
  sequence: z.number().int().nonnegative(),
  position: Vec3MessageSchema,
  velocity: Vec3MessageSchema,
  yaw: z.number().finite(),
  pitch: z.number().finite(),
  hp: z.number().nonnegative(),
  maxHp: z.number().positive(),
  weapon: WeaponMessageSchema,
  magazine: z.number().int().nonnegative(),
  reserve: z.number().int().nonnegative().nullable(),
  /** 0 表示未换弹；否则为完成换弹的服务端时间 */
  reloadingUntilMs: z.number().int().nonnegative(),
  /** Boss 当前阶段（1~3）；守卫固定为 1。由服务端按血量比例判定。 */
  bossPhase: z.number().int().min(1).max(3),
  /** 灼烧结束的服务端时间；0 表示未处于灼烧。 */
  burnUntilMs: z.number().int().nonnegative(),
  /** Boss 硬直结束的服务端时间；0 表示未硬直，其他角色恒为 0。 */
  stunnedUntilMs: z.number().int().nonnegative().default(0),
});
export type ActorSnapshot = z.infer<typeof ActorSnapshotSchema>;

/** 飞行中的 Boss 导弹（服务端权威，客户端只负责渲染与本地插值）。 */
export const MissileSnapshotSchema = z.object({
  id: z.string().min(1),
  position: Vec3MessageSchema,
});
export type MissileSnapshot = z.infer<typeof MissileSnapshotSchema>;

/* ----------------------------- Client events ----------------------------- */

export const JoinEventSchema = z.object({
  type: z.literal("join"),
  protocolVersion: z.literal(PROTOCOL_VERSION),
  playerId: z.string().min(1).max(64),
  displayName: z.string().min(1).max(24),
  sessionToken: z.string().min(1).max(256),
  deviceFingerprint: z.string().min(1).max(256).optional(),
  reconnectToken: z.string().min(1).max(256).optional(),
});

export const InputEventSchema = z.object({
  type: z.literal("input"),
  sequence: z.number().int().nonnegative(),
  clientTimeMs: z.number().int().nonnegative(),
  move: Vec2MessageSchema,
  yaw: z.number().finite(),
  pitch: z.number().finite(),
  buttons: z.number().int().nonnegative(),
});

export const SkillEventSchema = z.object({
  type: z.literal("skill"),
  skill: BossSkillSchema,
  clientTimeMs: z.number().int().nonnegative(),
  aim: Vec3MessageSchema,
});

export const SelectWeaponEventSchema = z.object({
  type: z.literal("select_weapon"),
  weapon: WeaponMessageSchema,
});

export const InteractEventSchema = z.object({
  type: z.literal("interact"),
  action: z.enum(["pickup", "ammo", "door", "climb", "rescue"]),
  targetId: z.string().min(1).max(128),
});

export const PingEventSchema = z.object({
  type: z.literal("ping"),
  clientTimeMs: z.number().int().nonnegative(),
});

export const LeaveEventSchema = z.object({
  type: z.literal("leave"),
});

/**
 * 测试模式专用：自由切换 Boss / 守卫角色。
 * 服务端仅在非生产环境接受；用于本地联调与验收，不参与正式玩法。
 */
export const DebugSetRoleEventSchema = z.object({
  type: z.literal("debug_set_role"),
  role: z.enum(["boss", "guard"]),
});

export const ClientEventSchema = z.discriminatedUnion("type", [
  JoinEventSchema,
  InputEventSchema,
  SkillEventSchema,
  SelectWeaponEventSchema,
  InteractEventSchema,
  PingEventSchema,
  LeaveEventSchema,
  DebugSetRoleEventSchema,
]);
export type ClientEvent = z.infer<typeof ClientEventSchema>;

/* ----------------------------- Server events ----------------------------- */

export const WelcomeEventSchema = z.object({
  type: z.literal("welcome"),
  protocolVersion: z.literal(PROTOCOL_VERSION),
  playerId: z.string().min(1),
  reconnectToken: z.string().min(1),
  serverTimeMs: z.number().int().nonnegative(),
  room: RoomSnapshotSchema,
});

export const SnapshotEventSchema = z.object({
  type: z.literal("snapshot"),
  serverTimeMs: z.number().int().nonnegative(),
  tick: z.number().int().nonnegative(),
  room: RoomSnapshotSchema,
  actors: z.array(ActorSnapshotSchema),
  /** 飞行中的 Boss 导弹；空数组时客户端不渲染任何导弹。 */
  missiles: z.array(MissileSnapshotSchema).default([]),
});

export const PhaseChangedEventSchema = z.object({
  type: z.literal("phase_changed"),
  phase: RoomPhaseSchema,
  round: z.number().int().nonnegative(),
  atMs: z.number().int().nonnegative(),
  endsAtMs: z.number().int().nonnegative().nullable(),
});

export const PlayerJoinedEventSchema = z.object({
  type: z.literal("player_joined"),
  playerId: z.string().min(1),
  atMs: z.number().int().nonnegative(),
});

export const PlayerDisconnectedEventSchema = z.object({
  type: z.literal("player_disconnected"),
  playerId: z.string().min(1),
  atMs: z.number().int().nonnegative(),
  reconnectDeadlineMs: z.number().int().nonnegative(),
});

export const PlayerReconnectedEventSchema = z.object({
  type: z.literal("player_reconnected"),
  playerId: z.string().min(1),
  atMs: z.number().int().nonnegative(),
});

export const PlayerLeftEventSchema = z.object({
  type: z.literal("player_left"),
  playerId: z.string().min(1),
  atMs: z.number().int().nonnegative(),
  reason: z.enum(["left", "reconnect_expired"]),
});

export const GuardDownEventSchema = z.object({
  type: z.literal("guard_down"),
  playerId: z.string().min(1),
  respawnAtMs: z.number().int().nonnegative(),
});

export const PlayerRespawnedEventSchema = z.object({
  type: z.literal("player_respawned"),
  playerId: z.string().min(1),
  atMs: z.number().int().nonnegative(),
  protectedUntilMs: z.number().int().nonnegative(),
});

export const RoundStatsSchema = z.object({
  /** Boss 本回合存活时长（ms） */
  survivalMs: z.number().int().nonnegative(),
  /** Boss 击倒守卫次数 */
  kills: z.number().int().nonnegative(),
  /** Boss 技能命中守卫次数 */
  skillHits: z.number().int().nonnegative(),
});
export type RoundStats = z.infer<typeof RoundStatsSchema>;

export const RoundEndedEventSchema = z.object({
  type: z.literal("round_ended"),
  round: z.number().int().positive(),
  bossId: z.string().min(1),
  reason: RoundEndReasonSchema,
  endedAtMs: z.number().int().nonnegative(),
  nextRoundAtMs: z.number().int().nonnegative(),
  stats: RoundStatsSchema,
});

export const RoundStartedEventSchema = z.object({
  type: z.literal("round_started"),
  round: z.number().int().positive(),
  bossId: z.string().min(1),
  startedAtMs: z.number().int().nonnegative(),
});

export const SkillStartedEventSchema = z.object({
  type: z.literal("skill_started"),
  casterId: z.string().min(1),
  skill: BossSkillSchema,
  startedAtMs: z.number().int().nonnegative(),
  windupEndsAtMs: z.number().int().nonnegative(),
  /** 技能实际效果结束时间（践踏为命中瞬间，喷射为光束结束）。 */
  effectEndsAtMs: z.number().int().nonnegative(),
  cooldownEndsAtMs: z.number().int().nonnegative(),
  /** 技能起点（Boss 位置），供客户端渲染预警与光束。 */
  origin: Vec3MessageSchema,
  /** 施法方向（单位向量），供客户端渲染方向预警。 */
  aim: Vec3MessageSchema,
  /** 技能作用距离（米），供客户端绘制地面预警长度。 */
  range: z.number().positive().optional(),
});

export const BossPhaseChangedEventSchema = z.object({
  type: z.literal("boss_phase_changed"),
  bossId: z.string().min(1),
  phase: z.number().int().min(1).max(3),
  /** 切换时的剩余血量比例（0~1） */
  hpRatio: z.number().min(0).max(1),
  atMs: z.number().int().nonnegative(),
});

export const ShotFiredEventSchema = z.object({
  type: z.literal("shot_fired"),
  playerId: z.string().min(1),
  weapon: WeaponMessageSchema,
  from: Vec3MessageSchema,
  to: Vec3MessageSchema,
  hitPlayerId: z.string().min(1).nullable(),
  damage: z.number().nonnegative(),
  atMs: z.number().int().nonnegative(),
  /** 仅命中场景（hitPlayerId === null）且实际撞墙时返回：表面法线（世界坐标，单位向量） */
  hitNormal: Vec3MessageSchema.optional(),
  /** 命中的表面材质类型（用于客户端弹孔贴花样式） */
  hitSurface: z.enum(["concrete", "wood", "metal", "grass", "fabric", "plastic", "stone"]).optional(),
  /** 命中部位：弱点/核心/拦截导弹，用于差异化命中反馈。 */
  hitZone: z.enum(["body", "head", "core", "missile"]).optional(),
});

/** Boss 导弹爆炸：命中、撞墙或被打爆时广播，客户端据此播放爆炸表现。 */
export const MissileDetonatedEventSchema = z.object({
  type: z.literal("missile_detonated"),
  missileId: z.string().min(1),
  position: Vec3MessageSchema,
  radius: z.number().positive(),
  /** true 表示被守卫子弹拦截，未造成伤害 */
  intercepted: z.boolean(),
  atMs: z.number().int().nonnegative(),
});

/** Boss 弱点被持续命中后进入硬直：服务端权威，客户端用于 HUD 与音效。 */
export const BossStunnedEventSchema = z.object({
  type: z.literal("boss_stunned"),
  bossId: z.string().min(1),
  untilMs: z.number().int().nonnegative(),
  atMs: z.number().int().nonnegative(),
});

/** AI 小怪近战命中守卫：服务端权威伤害，客户端只做反馈。 */
export const MonsterAttackEventSchema = z.object({
  type: z.literal("monster_attack"),
  monsterId: z.string().min(1),
  playerId: z.string().min(1),
  damage: z.number().nonnegative(),
  atMs: z.number().int().nonnegative(),
  origin: Vec3MessageSchema,
});

export const InteractResolvedEventSchema = z.object({
  type: z.literal("interact_resolved"),
  playerId: z.string().min(1),
  action: z.enum(["pickup", "ammo", "door", "climb", "rescue"]),
  targetId: z.string().min(1),
  accepted: z.boolean(),
  reason: z.string().min(1).optional(),
});

export const ScenePendingEventSchema = z.object({
  type: z.literal("scene_pending"),
  sceneVersion: z.string().min(1),
  queuedAtMs: z.number().int().nonnegative(),
});

export const SceneAppliedEventSchema = z.object({
  type: z.literal("scene_applied"),
  sceneVersion: z.string().min(1),
  appliedAtMs: z.number().int().nonnegative(),
});

export const ErrorEventSchema = z.object({
  type: z.literal("error"),
  code: z.enum([
    "protocol_version_mismatch",
    "room_full",
    "already_joined",
    "reconnect_expired",
    "invalid_message",
    "forbidden",
    "not_found",
  ]),
  message: z.string().min(1),
});

export const PongEventSchema = z.object({
  type: z.literal("pong"),
  clientTimeMs: z.number().int().nonnegative(),
  serverTimeMs: z.number().int().nonnegative(),
});

export const ServerEventSchema = z.discriminatedUnion("type", [
  WelcomeEventSchema,
  SnapshotEventSchema,
  PhaseChangedEventSchema,
  PlayerJoinedEventSchema,
  PlayerDisconnectedEventSchema,
  PlayerReconnectedEventSchema,
  PlayerLeftEventSchema,
  GuardDownEventSchema,
  PlayerRespawnedEventSchema,
  RoundEndedEventSchema,
  RoundStartedEventSchema,
  SkillStartedEventSchema,
  BossPhaseChangedEventSchema,
  ShotFiredEventSchema,
  MissileDetonatedEventSchema,
  BossStunnedEventSchema,
  MonsterAttackEventSchema,
  InteractResolvedEventSchema,
  ScenePendingEventSchema,
  SceneAppliedEventSchema,
  ErrorEventSchema,
  PongEventSchema,
]);
export type ServerEvent = z.infer<typeof ServerEventSchema>;
