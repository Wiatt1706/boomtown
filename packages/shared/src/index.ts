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
  /** 起跳初速度（m/s），服务端与客户端预测共用，避免两份常量漂移。 */
  JUMP_SPEED_MPS: 6,
  /** 重力加速度（m/s²）。 */
  GRAVITY_MPS2: 18,
  /** 最大跳跃高度 = v²/2g ≈ 1.0m，场景跳板分级的依据。 */
  MAX_JUMP_HEIGHT_M: (6 * 6) / (2 * 18),
  /** 站立支撑判定容差：顶面高度与脚下 Y 差在此范围内视为"踩在上面"。 */
  STAND_TOLERANCE_M: 0.12,
} as const;

/**
 * AI 小怪参数：服务端权威决策，客户端只按 kind 渲染。
 * 数值目标——单个守卫用手枪（34 伤害）两枪打死一只，站着不动约 15 秒被贴死。
 */
export const MONSTER = {
  /** 侦测半径（米） */
  SENSE_RADIUS_M: 18,
  /** 视锥半角（弧度）：约 100°，只漏掉正后方 */
  SENSE_HALF_ANGLE_RAD: Math.PI * 0.55,
  /** 贴身必察觉距离，避免从背后贴脸却看不见 */
  SENSE_NEAR_M: 4,
  /** 丢失视线后的追击记忆 */
  CHASE_MEMORY_MS: 3500,
  /** 脱战半径：离出生点超过该距离就放弃追击返回 */
  LEASH_RADIUS_M: 26,
  PATROL_SPEED_MPS: 1.5,
  CHASE_SPEED_MPS: 3.4,
  /** 转向速率（弧度/秒） */
  TURN_RATE: 7,
  RADIUS_M: 0.6,
  MAX_HP: 64,
  /** 受击判定球心高度与半径 */
  HIT_CENTER_Y_M: 0.95,
  HIT_RADIUS_M: 0.8,
  /** 近战：进入距离即挥击，按间隔扣血 */
  ATTACK_RANGE_M: 1.9,
  ATTACK_DAMAGE: 8,
  ATTACK_INTERVAL_MS: 1200,
  /** 死亡后复活时间 */
  RESPAWN_MS: 5000,
  /** 巡逻半径（相对出生点） */
  PATROL_RADIUS_M: 5,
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
