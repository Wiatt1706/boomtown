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
  /** 守卫基础移速：比 Boss 略快，但不再追求高速冲刺，给瞄准与走位留反应时间。 */
  GUARD_SPEED_MPS: 5,
  BOSS_SPEED_MPS: 4.2,
  /** 冲刺倍率：仅用于拉开距离，不做长距离高速位移。 */
  SPRINT_MULTIPLIER: 1.25,
  GUARD_RADIUS_M: 0.55,
  /** Boss 移动碰撞半径：按躯干/腿部占地，不再用整个模型的包围圆（1.8m 会到处卡）。 */
  BOSS_RADIUS_M: 1.15,
  /** Boss 可跨过/碾过低矮道具的高度；高于此值的建筑与墙体仍然阻挡。 */
  BOSS_STEP_OVER_M: 1.5,
  INPUT_TIMEOUT_MS: 250,
  /** 起跳初速度（m/s），服务端与客户端预测共用，避免两份常量漂移。 */
  JUMP_SPEED_MPS: 7.2,
  /** 重力加速度（m/s²）。 */
  GRAVITY_MPS2: 18,
  /** 最大跳跃高度 = v²/2g ≈ 1.44m，场景跳板分级的依据。 */
  MAX_JUMP_HEIGHT_M: (7.2 * 7.2) / (2 * 18),
  /** 站立支撑判定容差：顶面高度与脚下 Y 差在此范围内视为"踩在上面"。 */
  STAND_TOLERANCE_M: 0.12,
  /** 地面加速度（m/s²）：约 0.1s 达到最高速度，起步有重量但不拖沓。 */
  GROUND_ACCEL_MPS2: 50,
  /** 地面摩擦（1/s）：松开方向键后约 0.7m 滑行距离停稳；终端速度需高于冲刺上限。 */
  GROUND_FRICTION_PER_S: 7,
  /** 空中加速度（m/s²）：仅用于极小幅度的高空修正。 */
  AIR_ACCEL_MPS2: 8,
  /** 空中可加速到的意图速度上限（m/s）：限制空中急转变向。 */
  AIR_MAX_WISH_SPEED_MPS: 1,
} as const;

export interface HorizontalVelocity {
  x: number;
  z: number;
}

/** 圆形角色与 AABB 实心体的最小结构；服务端/客户端共用同一份推出逻辑。 */
export interface CircleSolidBox {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  height: number;
}

/**
 * 圆形角色与实心体重叠时的推出（防「卡进模型里」）。
 * 正常情况下移动碰撞会阻止进入实心体；只有出生/传送/贴角残留等异常才会重叠，
 * 此时沿最近表面把圆心推到半径之外，保证下一帧可以继续移动。
 */
export interface PlanarMoveResult extends HorizontalVelocity {
  hitX: boolean;
  hitZ: boolean;
}

function tryAxisMove(
  x: number,
  z: number,
  dx: number,
  dz: number,
  blocked: (x: number, z: number) => boolean,
): PlanarMoveResult {
  // X 先，再 Z
  const xFirst = dx !== 0 ? (blocked(x + dx, z) ? 0 : dx) : 0;
  const zSecond = dz !== 0 ? (blocked(x + xFirst, z + dz) ? 0 : dz) : 0;
  // Z 先，再 X（绕角时常常只有这个顺序能滑过去）
  const zFirst = dz !== 0 ? (blocked(x, z + dz) ? 0 : dz) : 0;
  const xSecond = dx !== 0 ? (blocked(x + dx, z + zFirst) ? 0 : dx) : 0;
  const firstDistance = xFirst * xFirst + zSecond * zSecond;
  const secondDistance = xSecond * xSecond + zFirst * zFirst;
  if (secondDistance > firstDistance + 1e-9) {
    return {
      x: x + xSecond,
      z: z + zFirst,
      hitX: dx !== 0 && xSecond === 0,
      hitZ: dz !== 0 && zFirst === 0,
    };
  }
  return {
    x: x + xFirst,
    z: z + zSecond,
    hitX: dx !== 0 && xFirst === 0,
    hitZ: dz !== 0 && zSecond === 0,
  };
}

/**
 * 圆形角色的平面位移解析：轴向滑动 + 绕角辅助。
 * 正面顶住箱子角时，按 ±35°/±70° 尝试切向滑动，避免玩家被方角「卡住」。
 * 服务端与客户端必须共用本函数，否则预测会分叉。
 */
export function resolvePlanarMove(
  x: number,
  z: number,
  dx: number,
  dz: number,
  blocked: (x: number, z: number) => boolean,
): PlanarMoveResult {
  const direct = tryAxisMove(x, z, dx, dz, blocked);
  // 只有「两个轴都被挡住」才启用绕角辅助：
  // 正面顶墙（单轴受阻）保持停住，避免自动沿着大掩体滑走。
  if (!direct.hitX || !direct.hitZ) return direct;

  let best = direct;
  let bestDistance = (direct.x - x) ** 2 + (direct.z - z) ** 2;
  for (const angle of [0.6, -0.6, 1.2, -1.2]) {
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    const candidate = tryAxisMove(
      x,
      z,
      dx * cos - dz * sin,
      dx * sin + dz * cos,
      blocked,
    );
    const distance =
      (candidate.x - x) ** 2 + (candidate.z - z) ** 2;
    if (distance > bestDistance + 1e-6) {
      best = candidate;
      bestDistance = distance;
    }
  }
  return best;
}

export function depenetrateCircle(
  x: number,
  z: number,
  radius: number,
  boxes: readonly CircleSolidBox[],
  baseY = 0,
): HorizontalVelocity {
  let px = x;
  let pz = z;
  for (const box of boxes) {
    if (box.height <= baseY + MOVEMENT.STAND_TOLERANCE_M) continue;
    const nearestX = Math.max(box.minX, Math.min(px, box.maxX));
    const nearestZ = Math.max(box.minZ, Math.min(pz, box.maxZ));
    const dx = px - nearestX;
    const dz = pz - nearestZ;
    const distance = Math.hypot(dx, dz);
    if (distance >= radius) continue;
    if (distance > 1e-4) {
      const push = (radius - distance) / distance;
      px += dx * push;
      pz += dz * push;
      continue;
    }
    // 圆心已经在盒内：选最近的一条边推出
    const left = px - box.minX;
    const right = box.maxX - px;
    const back = pz - box.minZ;
    const front = box.maxZ - pz;
    const nearest = Math.min(left, right, back, front);
    if (nearest === left) px = box.minX - radius;
    else if (nearest === right) px = box.maxX + radius;
    else if (nearest === back) pz = box.minZ - radius;
    else pz = box.maxZ + radius;
  }
  return { x: px, z: pz };
}

/**
 * CS 风格的水平速度积分，服务端 tick 与客户端预测共用同一实现：
 * - 地面：先按摩擦减速，再朝输入方向加速（有加速度上限，不会瞬间满速/瞬间反向）。
 * - 空中：不受摩擦影响、保留起跳动量；输入只能提供极小的方向修正，
 *   且空中速度不会超过起跳时的速度上限（杜绝违和的空中加速/急转）。
 */
export function accelerateHorizontal(
  velocity: HorizontalVelocity,
  wish: HorizontalVelocity,
  maxSpeed: number,
  grounded: boolean,
  dt: number,
): HorizontalVelocity {
  let vx = velocity.x;
  let vz = velocity.z;

  // 1) 地面摩擦：按当前速度比例衰减，速度越快衰减越多（CS 同款线性阻尼）
  if (grounded) {
    const speed = Math.hypot(vx, vz);
    if (speed > 1e-4) {
      const scale = Math.max(0, speed - speed * MOVEMENT.GROUND_FRICTION_PER_S * dt) / speed;
      vx *= scale;
      vz *= scale;
    }
  }

  // 2) 朝输入方向加速：addSpeed 决定上限，避免超过期望速度
  const wishLength = Math.hypot(wish.x, wish.z);
  if (wishLength > 1e-4) {
    const dirX = wish.x / wishLength;
    const dirZ = wish.z / wishLength;
    const wishSpeed = grounded
      ? maxSpeed
      : Math.min(maxSpeed, MOVEMENT.AIR_MAX_WISH_SPEED_MPS);
    const forwardSpeed = vx * dirX + vz * dirZ;
    const addSpeed = wishSpeed - forwardSpeed;
    if (addSpeed > 0) {
      const accel = grounded ? MOVEMENT.GROUND_ACCEL_MPS2 : MOVEMENT.AIR_ACCEL_MPS2;
      const accelSpeed = Math.min(accel * dt, addSpeed);
      vx += dirX * accelSpeed;
      vz += dirZ * accelSpeed;
    }
  }

  // 3) 空中速度封顶：不许靠空中转向“泵”出额外速度（CS 的空中加速属于技巧，这里去掉）
  if (!grounded) {
    const speed = Math.hypot(vx, vz);
    const entrySpeed = Math.hypot(velocity.x, velocity.z);
    const cap = Math.max(maxSpeed, entrySpeed);
    if (speed > cap && speed > 1e-4) {
      const scale = cap / speed;
      vx *= scale;
      vz *= scale;
    }
  }

  return { x: vx, z: vz };
}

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
