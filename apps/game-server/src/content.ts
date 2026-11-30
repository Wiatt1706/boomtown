import { readFileSync } from "node:fs";
import { z } from "zod";
import type { WeaponId } from "@boomtown/shared";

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

const BossFileSchema = z.object({
  boss: z.object({
    baseHp: z.number().positive(),
    skills: z.array(
      z.object({
        id: z.string().min(1),
        cooldownMs: z.number().int().nonnegative(),
        /** 仅带前摇的技能声明；瞬发技能可省略 */
        windupMs: z.number().int().nonnegative().optional(),
        radius: z.number().positive().optional(),
        centerDamage: z.number().nonnegative().optional(),
        edgeDamage: z.number().nonnegative().optional(),
      }),
    ),
  }),
});

export interface StompConfig {
  cooldownMs: number;
  windupMs: number;
  radius: number;
  centerDamage: number;
  edgeDamage: number;
}

export interface CombatConfig {
  weapons: Record<string, WeaponConfig>;
  bossHp: number;
  stomp: StompConfig;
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

export const DEFAULT_COMBAT: CombatConfig = {
  weapons,
  bossHp: bossFile.boss.baseHp,
  stomp: {
    cooldownMs: stompSkill.cooldownMs,
    windupMs: stompSkill.windupMs,
    radius: stompSkill.radius,
    centerDamage: stompSkill.centerDamage,
    edgeDamage: stompSkill.edgeDamage,
  },
};
