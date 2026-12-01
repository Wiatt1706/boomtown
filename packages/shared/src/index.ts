/**
 * 协议、常量、数学工具的共享层。
 * web / game-server / client / editor 都依赖这里，保证「客户端与服务端说同一种语言」。
 */

export const PROTOCOL = {
  /** 服务端逻辑 tick（Hz） */
  TICK_RATE: 30,
  /** 快照广播频率（Hz） */
  SNAPSHOT_RATE: 15,
  /** 客户端插值延迟（ms） */
  INTERP_DELAY_MS: 100,
  /** lag compensation 回退窗口（ms） */
  REWIND_WINDOW_MS: 150,
} as const;

export const ROOM = {
  MAX_PLAYERS: 10,
  GUARD_RESPAWN_BASE_MS: 4000,
  GUARD_RESPAWN_STEP_MS: 500,
  GUARD_RESPAWN_CAP_MS: 8000,
  SPAWN_PROTECTION_MS: 1500,
  JOIN_PROTECTION_MS: 3000,
  GAP_SECONDS_MIN: 10,
  GAP_SECONDS_MAX: 15,
  /** 断线保留原席位的窗口（ms） */
  RECONNECT_GRACE_MS: 30_000,
} as const;

/** 交互距离（米）；服务端校验，客户端仅用于提示。 */
export const INTERACT = {
  RANGE_M: 3,
} as const;

export const ROLE = {
  BOSS: "boss",
  GUARD: "guard",
  SPECTATOR: "spectator",
} as const;
export type Role = (typeof ROLE)[keyof typeof ROLE];

/** 弹药口径三池 */
export const AMMO_POOL = {
  LIGHT: "light",
  HEAVY: "heavy",
  SPECIAL: "special",
} as const;
export type AmmoPool = (typeof AMMO_POOL)[keyof typeof AMMO_POOL];

/** Boss 阶段阈值（按剩余 HP 比例） */
export const BOSS_PHASE = {
  P1: 0.6,
  P2: 0.3,
} as const;

/** 武器 id 枚举（与 content/weapons.json 对齐） */
export const WEAPON_ID = {
  PISTOL: "pistol",
  SMG: "smg",
  RIFLE: "rifle",
  SHOTGUN: "shotgun",
  SNIPER: "sniper",
  GATLING: "gatling",
  ROCKET: "rocket",
} as const;
export type WeaponId = (typeof WEAPON_ID)[keyof typeof WEAPON_ID];

/** 客户端预测与服务端权威共享的移动参数（§2 网络手感） */
export const MOVEMENT = {
  GUARD_SPEED_MPS: 6,
  BOSS_SPEED_MPS: 4.2,
  SPRINT_MULTIPLIER: 1.4,
  GUARD_RADIUS_M: 0.55,
  BOSS_RADIUS_M: 1.8,
  INPUT_TIMEOUT_MS: 250,
} as const;

/** 二维向量（XZ 平面） */
export interface Vec2 {
  x: number;
  z: number;
}
/** 三维向量 */
export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export * from "./protocol";
