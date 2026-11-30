/**
 * 世界 IR 类型层。
 * 一份 IR + 一个 variantSeed → 编译器产出三份数据：
 *   1. 渲染数据（给 client）
 *   2. 碰撞体（给 client 与 game-server，保证「看到的墙=打不到的墙」）
 *   3. 分层导航图（给 game-server 的 AI 与爬楼梯判定）
 *
 * 编译器实现留待下一轮；本轮先把类型契约定死。
 */
import type { AmmoPool, Vec2, Vec3, WeaponId } from "@boomtown/shared";
import { z } from "zod";
import townSquareJson from "./town-square.json" with { type: "json" };

/* ------------------------------------------------------------------ */
/* 几何 IR（沿用 deepcosmo World IR 的坐标约定：米、XZ 平面、+Y 向上） */
/* ------------------------------------------------------------------ */

export interface Footprint {
  /** 首尾不重复的点数组 [[x,z], ...] */
  points: [number, number][];
}

export interface BuildingIR {
  id: string;
  footprint: Footprint;
  /** 楼层数 */
  levels: number;
  /** 层高（米） */
  floorHeight: number;
  style: string;
  /** polyfork 套件引用 + 旋钮参数（运行时重建变体） */
  polyfork?: {
    kit: string;
    seed: number;
    knobs: Record<string, number | string | boolean>;
  };
}

export interface WorldIR {
  v: 2;
  meta: { name: string };
  area: { width: number; depth: number };
  terrain: { kind: "flat"; baseColor: string; accentColor: string };
  buildings: BuildingIR[];
  props: Array<{ kind: string; position: Vec3; scale?: number }>;
  environment: { seed: number; timeOfDay: "day" | "dusk" | "night" };
}

/* ------------------------------------------------------------------ */
/* 玩法层 gameLayer：编辑器摆放的锚点，全是数据不是硬编码               */
/* ------------------------------------------------------------------ */

export interface SpawnPoint {
  id: string;
  position: Vec3;
  floor: number;
  role: "guard" | "boss";
}

export interface Spawner {
  id: string;
  kind: string;
  position: Vec3;
  floor: number;
  /** 每波数量 */
  count: number;
  /** 刷新间隔（秒） */
  interval: number;
}

export interface AmmoCrate {
  id: string;
  position: Vec3;
  pool: AmmoPool;
  /** 刷新间隔（秒） */
  respawn: number;
}

export interface WeaponRack {
  id: string;
  position: Vec3;
  weapon: WeaponId;
  /** 刷新间隔（秒） */
  respawn: number;
}

export interface ClimbPoint {
  id: string;
  /** 攀爬入口类型：雨棚/木箱堆/外挂梯/藤蔓/低屋檐 */
  kind: "awning" | "crate_stack" | "ladder" | "vine" | "ledge";
  position: Vec3;
  /** 目标屋顶锚点 id */
  to: string;
}

export interface DoorLock {
  doorId: string;
  default: "open" | "closed" | "locked";
}

export interface Breakable {
  id: string;
  kind: string;
  position: Vec3;
  hp: number;
}

export interface BossArena {
  center: Vec2;
  radius: number;
}

export interface GameLayer {
  spawnpoints: SpawnPoint[];
  bossNest: { id: string; position: Vec3; floor: number };
  spawners: Spawner[];
  ammoCrates: AmmoCrate[];
  weaponRacks: WeaponRack[];
  climbPoints: ClimbPoint[];
  doorLocks: DoorLock[];
  breakables: Breakable[];
  bossArena: BossArena;
  /** 驱动 Polyfork 运行时变体：同一份 IR 不同 seed 出不同观感 */
  variantSeed: number;
}

export interface LevelPackage {
  v: 2;
  world: WorldIR;
  gameLayer: GameLayer;
}

/** 客户端渲染与服务端碰撞共用的权威小镇数据。 */
export const TOWN_SQUARE = townSquareJson as unknown as LevelPackage;

/* ------------------------------------------------------------------ */
/* zod 校验：编辑器保存前跑                                            */
/* ------------------------------------------------------------------ */

const Vec3Schema = z.object({ x: z.number(), y: z.number(), z: z.number() });
const Vec2Schema = z.object({ x: z.number(), z: z.number() });

export const LevelPackageSchema = z.object({
  v: z.literal(2),
  world: z.object({
    meta: z.object({ name: z.string() }),
    area: z.object({ width: z.number().positive(), depth: z.number().positive() }),
    buildings: z.array(z.any()),
  }),
  gameLayer: z.object({
    spawnpoints: z.array(z.object({ role: z.enum(["guard", "boss"]) })),
    bossNest: z.any(),
    variantSeed: z.number(),
  }),
});

/** 保存前的可玩性校验（占位，下一轮补全：出生点卡墙/攀爬断裂/巢穴可达） */
export function validateLevel(pkg: LevelPackage): string[] {
  const errors: string[] = [];
  const guards = pkg.gameLayer.spawnpoints.filter((s) => s.role === "guard");
  const boss = pkg.gameLayer.spawnpoints.filter((s) => s.role === "boss");
  if (guards.length < 1) errors.push("缺少守卫出生点");
  if (boss.length < 1) errors.push("缺少 Boss 出生点");
  if (pkg.gameLayer.ammoCrates.length < 2) errors.push("弹药箱少于 2 个");
  return errors;
}

export type { LevelPackage as default };
