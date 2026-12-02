import { readFileSync } from "node:fs";
import { z } from "zod";
import type { Vec3, WeaponId } from "@boomtown/shared";

/**
 * content/ 下的静态战斗参数在服务端启动时加载并校验。
 * 客户端只消费快照里的战斗状态，不重复维护数值。
 */

const WeaponConfigSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  damage: z.number().nonnegative(),
  rpm: z.number().positive(),
  magSize: z.number().int().positive(),
  reserve: z.number().int().nonnegative().nullable(),
  reloadMs: z.number().int().nonnegative(),
  switchMs: z.number().int().nonnegative(),
  range: z.number().positive(),
  pool: z.enum(["light", "heavy", "special"]),
});
export type WeaponConfig = z.infer<typeof WeaponConfigSchema>;

const WeaponsFileSchema = z.object({
  v: z.number().int().positive(),
  weapons: z.array(WeaponConfigSchema),
});

const BossPhaseSchema = z.object({
  name: z.string().min(1),
  /** 该阶段的血量比例下界（含上界由上一阶段给出） */
  hpAbove: z.number().min(0).max(1),
  mobSummon: z.boolean(),
  skillCooldownMult: z.number().positive(),
  moveSpeedMult: z.number().positive(),
  damageMult: z.number().positive().optional(),
  /** 预警（前摇）时长系数；狂暴阶段缩短 */
  windupMult: z.number().positive().optional(),
});
export type BossPhaseConfig = z.infer<typeof BossPhaseSchema>;

const BossFileSchema = z.object({
  boss: z.object({
    baseHp: z.number().positive(),
    phases: z.array(BossPhaseSchema).min(1),
    skills: z.array(
      z.object({
        id: z.string().min(1),
        cooldownMs: z.number().int().nonnegative(),
        /** 仅带前摇的技能声明；瞬发技能可省略 */
        windupMs: z.number().int().nonnegative().optional(),
        radius: z.number().positive().optional(),
        centerDamage: z.number().nonnegative().optional(),
        edgeDamage: z.number().nonnegative().optional(),
        /** 喷射：光束持续、半宽、射程与灼烧 */
        beamDurationMs: z.number().int().positive().optional(),
        beamHalfWidthM: z.number().positive().optional(),
        range: z.number().positive().optional(),
        damagePerSec: z.number().nonnegative().optional(),
        burn: z
          .object({
            durationMs: z.number().int().positive(),
            dps: z.number().nonnegative(),
          })
          .optional(),
        /** 导弹：数量、溅射半径、直击伤害、飞行参数 */
        count: z.number().int().positive().optional(),
        splashRadius: z.number().positive().optional(),
        directDamage: z.number().nonnegative().optional(),
        speed: z.number().positive().optional(),
        turnRate: z.number().positive().optional(),
        lifetimeMs: z.number().int().positive().optional(),
        missileRadius: z.number().positive().optional(),
        edgeDamageMult: z.number().min(0).max(1).optional(),
      }),
    ),
    weakpoints: z.array(
      z.object({
        id: z.enum(["head", "back_core"]),
        damageMult: z.number().positive(),
        /** 命中该部位时累计的硬直值系数；缺省 0 = 不积累 */
        stunContribution: z.number().nonnegative().optional(),
        /** Boss 局部坐标偏移：x=右, y=上, z=前 */
        offset: z.object({
          x: z.number(),
          y: z.number(),
          z: z.number(),
        }),
        radius: z.number().positive(),
      }),
    ),
    stun: z.object({
      threshold: z.number().positive(),
      durationMs: z.number().int().positive(),
      /** 硬直结束后的免疫期，防止被连续锁死 */
      immunityMs: z.number().int().nonnegative(),
      /** 硬直期间受到的伤害倍率 */
      damageTakenMult: z.number().positive(),
      /** 硬直值在最后一次核心命中后的衰减 */
      decayDelayMs: z.number().int().nonnegative(),
      decayPerSec: z.number().nonnegative(),
    }),
  }),
});

export interface StompConfig {
  cooldownMs: number;
  windupMs: number;
  radius: number;
  centerDamage: number;
  edgeDamage: number;
}

export interface BreathConfig {
  cooldownMs: number;
  windupMs: number;
  beamDurationMs: number;
  beamHalfWidthM: number;
  range: number;
  damagePerSec: number;
  burnDurationMs: number;
  burnDps: number;
}

export interface MissileConfig {
  cooldownMs: number;
  count: number;
  splashRadius: number;
  directDamage: number;
  speed: number;
  turnRate: number;
  lifetimeMs: number;
  radius: number;
  edgeDamageMult: number;
}

export interface WeakpointConfig {
  id: "head" | "back_core";
  damageMult: number;
  stunContribution: number;
  offset: Vec3;
  radius: number;
}

export interface StunConfig {
  threshold: number;
  durationMs: number;
  immunityMs: number;
  damageTakenMult: number;
  decayDelayMs: number;
  decayPerSec: number;
}

export interface CombatConfig {
  weapons: Record<string, WeaponConfig>;
  bossHp: number;
  /** 按 hpAbove 从高到低排序，阶段编号 = 下标 + 1 */
  bossPhases: BossPhaseConfig[];
  stomp: StompConfig;
  breath: BreathConfig;
  missiles: MissileConfig;
  weakpoints: WeakpointConfig[];
  stun: StunConfig;
}

/** 当前可用的 P0 武器；其余武器仍保留在 content 中，待拾取/刷新系统接入。 */
export const P0_WEAPON_IDS: readonly WeaponId[] = ["pistol", "smg", "rifle"];

function readJson(relativePath: string): unknown {
  return JSON.parse(
    readFileSync(new URL(relativePath, import.meta.url), "utf8"),
  ) as unknown;
}

const weaponsFile = WeaponsFileSchema.parse(
  readJson("../../../content/weapons.json"),
);
const bossFile = BossFileSchema.parse(readJson("../../../content/boss.json"));

const weapons: Record<string, WeaponConfig> = Object.fromEntries(
  weaponsFile.weapons.map((weapon) => [weapon.id, weapon] as const),
);
for (const weaponId of P0_WEAPON_IDS) {
  if (!weapons[weaponId]) {
    throw new Error(`content/weapons.json 缺少 P0 武器 ${weaponId}`);
  }
}

const stompSkill = bossFile.boss.skills.find((skill) => skill.id === "stomp");
if (
  !stompSkill ||
  stompSkill.windupMs === undefined ||
  stompSkill.radius === undefined ||
  stompSkill.centerDamage === undefined ||
  stompSkill.edgeDamage === undefined
) {
  throw new Error("content/boss.json 缺少完整的 stomp 参数");
}

const breathSkill = bossFile.boss.skills.find((skill) => skill.id === "breath");
if (
  !breathSkill ||
  breathSkill.windupMs === undefined ||
  breathSkill.beamDurationMs === undefined ||
  breathSkill.beamHalfWidthM === undefined ||
  breathSkill.range === undefined ||
  breathSkill.damagePerSec === undefined ||
  breathSkill.burn === undefined
) {
  throw new Error("content/boss.json 缺少完整的 breath 参数");
}

const missileSkill = bossFile.boss.skills.find((skill) => skill.id === "missiles");
if (
  !missileSkill ||
  missileSkill.count === undefined ||
  missileSkill.splashRadius === undefined ||
  missileSkill.directDamage === undefined ||
  missileSkill.speed === undefined ||
  missileSkill.turnRate === undefined ||
  missileSkill.lifetimeMs === undefined ||
  missileSkill.missileRadius === undefined ||
  missileSkill.edgeDamageMult === undefined
) {
  throw new Error("content/boss.json 缺少完整的 missiles 参数");
}

const weakpoints: WeakpointConfig[] = bossFile.boss.weakpoints.map((weakpoint) => ({
  id: weakpoint.id,
  damageMult: weakpoint.damageMult,
  stunContribution: weakpoint.stunContribution ?? 0,
  offset: weakpoint.offset,
  radius: weakpoint.radius,
}));
if (!weakpoints.some((weakpoint) => weakpoint.id === "back_core")) {
  throw new Error("content/boss.json weakpoints 必须包含 back_core");
}

const bossPhases = [...bossFile.boss.phases].sort((a, b) => b.hpAbove - a.hpAbove);
if (bossPhases[0]?.hpAbove !== 0.6 || bossPhases.at(-1)?.hpAbove !== 0) {
  throw new Error("content/boss.json phases 必须覆盖 60% 与 0% 阈值");
}

export const DEFAULT_COMBAT: CombatConfig = {
  weapons,
  bossHp: bossFile.boss.baseHp,
  bossPhases,
  stomp: {
    cooldownMs: stompSkill.cooldownMs,
    windupMs: stompSkill.windupMs,
    radius: stompSkill.radius,
    centerDamage: stompSkill.centerDamage,
    edgeDamage: stompSkill.edgeDamage,
  },
  missiles: {
    cooldownMs: missileSkill.cooldownMs,
    count: missileSkill.count,
    splashRadius: missileSkill.splashRadius,
    directDamage: missileSkill.directDamage,
    speed: missileSkill.speed,
    turnRate: missileSkill.turnRate,
    lifetimeMs: missileSkill.lifetimeMs,
    radius: missileSkill.missileRadius,
    edgeDamageMult: missileSkill.edgeDamageMult,
  },
  weakpoints,
  stun: {
    threshold: bossFile.boss.stun.threshold,
    durationMs: bossFile.boss.stun.durationMs,
    immunityMs: bossFile.boss.stun.immunityMs,
    damageTakenMult: bossFile.boss.stun.damageTakenMult,
    decayDelayMs: bossFile.boss.stun.decayDelayMs,
    decayPerSec: bossFile.boss.stun.decayPerSec,
  },
  breath: {
    cooldownMs: breathSkill.cooldownMs,
    windupMs: breathSkill.windupMs,
    beamDurationMs: breathSkill.beamDurationMs,
    beamHalfWidthM: breathSkill.beamHalfWidthM,
    range: breathSkill.range,
    damagePerSec: breathSkill.damagePerSec,
    burnDurationMs: breathSkill.burn.durationMs,
    burnDps: breathSkill.burn.dps,
  },
};
