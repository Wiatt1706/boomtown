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

/** 建筑朝向：front = +Z 面，back = -Z 面，left = -X 面，right = +X 面。 */
export type BuildingWallSide = "front" | "back" | "left" | "right";

/** 门窗开口：沿墙面中心线偏移，渲染与碰撞共用同一份数据。 */
export interface BuildingOpening {
  id: string;
  kind: "door" | "window";
  side: BuildingWallSide;
  /** 沿墙面中心线的偏移（米），0 = 居中 */
  offset: number;
  width: number;
  height: number;
  /** 洞底相对地面的高度；门缺省 0，窗缺省 1.0 */
  bottom?: number;
}

export interface BuildingPalette {
  wall: string;
  trim: string;
  roof: string;
  door: string;
}

export interface BuildingIR {
  id: string;
  footprint: Footprint;
  /** 楼层数 */
  levels: number;
  /** 层高（米） */
  floorHeight: number;
  style: string;
  /** 外墙厚度（米），缺省 0.4 */
  wallThickness?: number;
  /** 门窗开口；带贴地门的墙会被切成两段 + 门楣，玩家可以走进去 */
  openings?: BuildingOpening[];
  palette?: BuildingPalette;
  /** 屋顶形式与出檐 */
  roof?: { type: "flat" | "gable"; overhang?: number };
  /** 生活化与攀爬特征 */
  features?: {
    awning?: boolean;
    balcony?: boolean;
    ladder?: boolean;
    sign?: string;
    interior?: boolean;
    /** 钟楼表盘（画在正立面顶部） */
    clock?: boolean;
  };
  /** polyfork 套件引用 + 旋钮参数（运行时重建变体） */
  polyfork?: {
    kit: string;
    seed: number;
    knobs: Record<string, number | string | boolean>;
  };
  /**
   * 实心装饰建筑：不可进入、不生成墙体/门窗，碰撞为整块 footprint，
   * 屋顶可站立（配合矮模型跳板可跳上去）。用于纯装饰用的小建筑。
   */
  solid?: boolean;
  /** 实心建筑的 Polyfork 模型路径（相对 public，如 /models/xxx.glb） */
  model?: string;
  /** 模型统一缩放（模型米制高度与 footprint 高度不一致时校正） */
  modelScale?: number;
}

export interface WorldIR {
  v: 2;
  meta: { name: string };
  area: { width: number; depth: number };
  terrain: { kind: "flat"; baseColor: string; accentColor: string };
  buildings: BuildingIR[];
  props: Array<{ kind: string; position: Vec3; scale?: number; /** 绕 Y 轴朝向（度） */ yaw?: number }>;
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

export interface WorldSolidBox {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  height: number;
}

/** 弹孔/命中表面材质（用于贴花样式）。 */
export const SURFACE_KIND = {
  CONCRETE: "concrete",
  WOOD: "wood",
  METAL: "metal",
  GRASS: "grass",
  FABRIC: "fabric",
  PLASTIC: "plastic",
  STONE: "stone",
} as const;
export type SurfaceKind = (typeof SURFACE_KIND)[keyof typeof SURFACE_KIND];

/** 碰撞体类型：决定射线阻挡和跳跃站立行为。 */
export const SOLID_KIND = {
  /** 建筑墙身/基座——阻挡移动，侧面可被子弹命中，不可站立 */
  BUILDING_WALL: "building_wall",
  /** 建筑屋顶——阻挡移动，顶面可站立（跳跃上去），侧面墙身也可被命中 */
  BUILDING_ROOF: "building_roof",
  /** 道具整体——阻挡移动，顶面可站立（木箱/长椅） */
  PROP: "prop",
  /** 弹药箱/武器架交互物——阻挡移动，顶面可站立 */
  INTERACTABLE: "interactable",
  /** 攀爬锚点——低平面，可跳跃站立（雨棚/花台） */
  LEDGE: "ledge",
} as const;
export type SolidKind = (typeof SOLID_KIND)[keyof typeof SOLID_KIND];

/**
 * 完整 3D AABB 碰撞盒：用于射线精确命中（返回表面法线）和跳跃站立检测。
 * 与 WorldSolidBox（简化平面盒）并存——后者用于旧的 isBlocked 快速检测。
 */
export interface CollisionBox {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  /** 顶面高度（y） */
  topY: number;
  /** 底面高度（y） */
  bottomY: number;
  /** 命中材质类型（用于弹孔贴花样式） */
  surfaceKind: SurfaceKind;
  /** 是否可被站立（玩家/小怪可跳到顶面） */
  walkable: boolean;
  /** 碰撞体分类 */
  solidKind: SolidKind;
  /** 所属父实体 id（弹孔归属用） */
  parentId: string;
}

/* ------------------------------------------------------------------ */
/* 建筑墙体分段：门洞两侧墙段 + 门楣，服务端碰撞与客户端渲染共用          */
/* ------------------------------------------------------------------ */

export const DEFAULT_WALL_THICKNESS_M = 0.4;

export interface BuildingBounds {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  width: number;
  depth: number;
}

export function getBuildingBounds(building: BuildingIR): BuildingBounds {
  const xs = building.footprint.points.map(([x]) => x);
  const zs = building.footprint.points.map(([, z]) => z);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minZ = Math.min(...zs);
  const maxZ = Math.max(...zs);
  return { minX, maxX, minZ, maxZ, width: maxX - minX, depth: maxZ - minZ };
}

/** 一段外墙（或门楣）。坐标已是世界坐标，渲染直接用 box 画。 */
export interface WallSegment {
  buildingId: string;
  side: BuildingWallSide;
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  bottomY: number;
  topY: number;
  surfaceKind: SurfaceKind;
  /** 门洞上方的过梁：不阻挡贴地移动，但挡子弹 */
  lintel: boolean;
  openingId?: string;
}

/**
 * 把建筑外墙切成若干段：遇到门/窗开口就断开，开口上方补过梁、下方补窗台。
 * 这是「可以走进房屋 / 可以透过窗户射击」的唯一真源——
 * 渲染、服务端 isBlocked、射线命中都用它。
 */
export function buildBuildingWalls(building: BuildingIR): WallSegment[] {
  // 实心装饰建筑没有内部空间，不生成任何墙段（碰撞由整块 footprint 负责）。
  if (building.solid) return [];

  const bounds = getBuildingBounds(building);
  const thickness = Math.min(
    building.wallThickness ?? DEFAULT_WALL_THICKNESS_M,
    Math.min(bounds.width, bounds.depth) / 3,
  );
  const wallTopY = building.levels * building.floorHeight;
  const surfaceKind: SurfaceKind = SURFACE_KIND.CONCRETE;
  const openings = building.openings ?? [];
  const walls: WallSegment[] = [];

  const sides: BuildingWallSide[] = ["front", "back", "left", "right"];
  for (const side of sides) {
    const horizontal = side === "front" || side === "back";
    const start = horizontal ? bounds.minX : bounds.minZ;
    const end = horizontal ? bounds.maxX : bounds.maxZ;
    // 左右墙让出转角，避免与前后墙重叠后产生双层碰撞
    const spanStart = horizontal ? start : start + thickness;
    const spanEnd = horizontal ? end : end - thickness;
    const center = (start + end) / 2;

    const clamp = (value: number) => Math.max(start, Math.min(end, value));
    // 门与窗都开洞：门贴地、窗离地（下方保留窗台墙体，阻挡贴地移动）
    const holes = openings
      .filter((opening) => opening.side === side)
      .map((opening) => {
        const bottom = Math.max(0, opening.bottom ?? 0);
        return {
          id: opening.id,
          from: clamp(center + opening.offset - opening.width / 2),
          to: clamp(center + opening.offset + opening.width / 2),
          bottom,
          top: Math.min(bottom + opening.height, wallTopY),
        };
      })
      .filter((hole) => hole.to - hole.from > 0.05 && hole.top - hole.bottom > 0.05)
      .sort((a, b) => a.from - b.from);

    const segment = (
      from: number,
      to: number,
      bottomY: number,
      topY: number,
      lintel: boolean,
      openingId?: string,
    ): WallSegment => {
      const rect = horizontal
        ? side === "front"
          ? { minX: from, maxX: to, minZ: bounds.maxZ - thickness, maxZ: bounds.maxZ }
          : { minX: from, maxX: to, minZ: bounds.minZ, maxZ: bounds.minZ + thickness }
        : side === "right"
          ? { minX: bounds.maxX - thickness, maxX: bounds.maxX, minZ: from, maxZ: to }
          : { minX: bounds.minX, maxX: bounds.minX + thickness, minZ: from, maxZ: to };
      return {
        buildingId: building.id,
        side,
        ...rect,
        bottomY,
        topY,
        surfaceKind,
        lintel,
        openingId,
      };
    };

    let cursor = spanStart;
    for (const hole of holes) {
      if (hole.from > cursor) walls.push(segment(cursor, hole.from, 0, wallTopY, false));
      // 窗台：开口下沿以下是实心墙，挡住贴地移动
      if (hole.bottom > 0.05) {
        walls.push(segment(hole.from, hole.to, 0, hole.bottom, false, hole.id));
      }
      // 门楣 / 窗楣：开口上沿到墙顶，挡子弹但不挡贴地移动
      if (hole.top < wallTopY) {
        walls.push(segment(hole.from, hole.to, hole.top, wallTopY, true, hole.id));
      }
      cursor = Math.max(cursor, hole.to);
    }
    if (cursor < spanEnd) walls.push(segment(cursor, spanEnd, 0, wallTopY, false));
  }

  return walls;
}

/**
 * 道具碰撞体（半宽/半深/高度，米）；只覆盖会明显挡路的道具。
 * 导出给客户端做「真实模型包围盒 vs 碰撞盒」的开发期比对（见 apps/web/src/app/assets.ts）。
 */
export const PROP_SOLIDS: Record<string, {
  halfX: number;
  halfZ: number;
  height: number;
  /** 底面 Y（非零时表示道具悬浮/有基座） */
  baseY?: number;
  surfaceKind: SurfaceKind;
}> = {
  fountain: { halfX: 2.3, halfZ: 2.3, height: 1.2, surfaceKind: SURFACE_KIND.STONE },
  bench: { halfX: 1.2, halfZ: 0.4, height: 1.0, baseY: 0.45, surfaceKind: SURFACE_KIND.WOOD },
  crate: { halfX: 0.46, halfZ: 0.46, height: 0.95, surfaceKind: SURFACE_KIND.WOOD },
  lamp: { halfX: 0.2, halfZ: 0.2, height: 3.9, surfaceKind: SURFACE_KIND.METAL },
  tree: { halfX: 0.38, halfZ: 0.38, height: 3.2, surfaceKind: SURFACE_KIND.GRASS },
  flowerbox: { halfX: 0.82, halfZ: 0.32, height: 0.75, surfaceKind: SURFACE_KIND.CONCRETE },
  // --- 生活化道具（§4.3）：会明显挡路的才有体积，晾衣绳/彩旗等高处装饰不占位 ---
  planter: { halfX: 0.7, halfZ: 0.7, height: 0.62, surfaceKind: SURFACE_KIND.STONE },
  bike: { halfX: 0.95, halfZ: 0.28, height: 1.05, surfaceKind: SURFACE_KIND.METAL },
  trashcan: { halfX: 0.33, halfZ: 0.33, height: 1.05, surfaceKind: SURFACE_KIND.METAL },
  barrel: { halfX: 0.35, halfZ: 0.35, height: 1.05, surfaceKind: SURFACE_KIND.METAL },
  cardboard: { halfX: 0.42, halfZ: 0.32, height: 0.6, surfaceKind: SURFACE_KIND.WOOD },
  mailbox: { halfX: 0.22, halfZ: 0.22, height: 1.3, surfaceKind: SURFACE_KIND.METAL },
  menuboard: { halfX: 0.5, halfZ: 0.16, height: 1.1, surfaceKind: SURFACE_KIND.WOOD },
  icecreamcart: { halfX: 1.15, halfZ: 0.62, height: 1.75, surfaceKind: SURFACE_KIND.METAL },
  catbed: { halfX: 0.38, halfZ: 0.28, height: 0.28, surfaceKind: SURFACE_KIND.FABRIC },
  flowercart: { halfX: 0.9, halfZ: 0.55, height: 1.15, surfaceKind: SURFACE_KIND.WOOD },
  sandwichboard: { halfX: 0.42, halfZ: 0.28, height: 1.0, surfaceKind: SURFACE_KIND.WOOD },
  flagpole: { halfX: 0.14, halfZ: 0.14, height: 4.6, surfaceKind: SURFACE_KIND.METAL },
  // --- 真实模型引入的自然道具（Kenney CC0）---
  rock: { halfX: 0.8, halfZ: 1.0, height: 0.55, surfaceKind: SURFACE_KIND.STONE },
  log: { halfX: 0.55, halfZ: 0.9, height: 0.85, surfaceKind: SURFACE_KIND.WOOD },
  pottedplant: { halfX: 0.24, halfZ: 0.28, height: 1.25, surfaceKind: SURFACE_KIND.STONE },
  woodsign: { halfX: 0.3, halfZ: 0.12, height: 1.0, surfaceKind: SURFACE_KIND.WOOD },
};

/** 交互物碰撞体定义。 */
const INTERACT_DEFS = {
  ammoCrate: { halfX: 0.45, halfZ: 0.45, height: 0.9, surfaceKind: SURFACE_KIND.METAL },
  weaponRack: { halfX: 0.35, halfZ: 0.22, height: 1.45, surfaceKind: SURFACE_KIND.METAL },
} as const;

/**
 * 服务端移动碰撞、客户端预测与射线遮挡共用同一份世界实体，
 * 避免「看到的墙 = 打不到的墙」再次漂移。
 *
 * 旧的 WORLD_SOLIDS 保留（用于 isBlockedAt 快速 2D AABB 检测），
 * 新的 WORLD_COLLIDABLES 用于射线精确命中 + 表面法线 + 跳跃站立。
 */
export const WORLD_SOLIDS: WorldSolidBox[] = [
  // 建筑按墙段切分：门/窗开口处留空，玩家可以走进室内、子弹可以穿过窗户；
  // 过梁不参与贴地阻挡。实心装饰建筑用整块 footprint 阻挡。
  ...TOWN_SQUARE.world.buildings.flatMap((building) => {
    if (building.solid) {
      const bounds = getBuildingBounds(building);
      return [
        {
          minX: bounds.minX,
          maxX: bounds.maxX,
          minZ: bounds.minZ,
          maxZ: bounds.maxZ,
          height: building.levels * building.floorHeight,
        },
      ];
    }
    return buildBuildingWalls(building)
      .filter((wall) => !wall.lintel)
      .map((wall) => ({
        minX: wall.minX,
        maxX: wall.maxX,
        minZ: wall.minZ,
        maxZ: wall.maxZ,
        height: wall.topY,
      }));
  }),
  ...TOWN_SQUARE.world.props.flatMap((prop) => {
    const def = PROP_SOLIDS[prop.kind];
    if (!def) return [];
    const scale = prop.scale ?? 1;
    return [
      {
        minX: prop.position.x - def.halfX * scale,
        maxX: prop.position.x + def.halfX * scale,
        minZ: prop.position.z - def.halfZ * scale,
        maxZ: prop.position.z + def.halfZ * scale,
        height: prop.position.y + def.height * scale,
      },
    ];
  }),
  // 交互物也应有体积，避免身体穿过弹药箱/武器架
  ...TOWN_SQUARE.gameLayer.ammoCrates.map((crate) => ({
    minX: crate.position.x - INTERACT_DEFS.ammoCrate.halfX,
    maxX: crate.position.x + INTERACT_DEFS.ammoCrate.halfX,
    minZ: crate.position.z - INTERACT_DEFS.ammoCrate.halfZ,
    maxZ: crate.position.z + INTERACT_DEFS.ammoCrate.halfZ,
    height: crate.position.y + INTERACT_DEFS.ammoCrate.height,
  })),
  ...TOWN_SQUARE.gameLayer.weaponRacks.map((rack) => ({
    minX: rack.position.x - INTERACT_DEFS.weaponRack.halfX,
    maxX: rack.position.x + INTERACT_DEFS.weaponRack.halfX,
    minZ: rack.position.z - INTERACT_DEFS.weaponRack.halfZ,
    maxZ: rack.position.z + INTERACT_DEFS.weaponRack.halfZ,
    height: rack.position.y + INTERACT_DEFS.weaponRack.height,
  })),
];

/* ------------------------------------------------------------------ */
/* WORLD_COLLIDABLES — 多面碰撞体（精确射线 + 站立检测）                 */
/* ------------------------------------------------------------------ */

function buildCollisionBoxes(): CollisionBox[] {
  const boxes: CollisionBox[] = [];

  // --- 建筑 ---
  for (const building of TOWN_SQUARE.world.buildings) {
    const bounds = getBuildingBounds(building);
    const wallTopY = building.levels * building.floorHeight;
    // 实心建筑的屋顶面就是墙顶（模型顶面与墙顶对齐），不带 0.5m 屋顶帽。
    const roofTopY = building.solid ? wallTopY : wallTopY + 0.5;
    const overhang = building.roof?.overhang ?? 0.3;

    if (building.solid) {
      // 实心装饰建筑：整块实体，不可进入，但屋顶可站立。
      boxes.push({
        minX: bounds.minX,
        maxX: bounds.maxX,
        minZ: bounds.minZ,
        maxZ: bounds.maxZ,
        bottomY: 0,
        topY: wallTopY,
        surfaceKind: SURFACE_KIND.CONCRETE,
        walkable: false,
        solidKind: SOLID_KIND.BUILDING_WALL,
        parentId: building.id,
      });
    } else {
      // 墙段：与 WORLD_SOLIDS / 客户端渲染共用 buildBuildingWalls 的结果
      for (const wall of buildBuildingWalls(building)) {
        boxes.push({
          minX: wall.minX,
          maxX: wall.maxX,
          minZ: wall.minZ,
          maxZ: wall.maxZ,
          bottomY: wall.bottomY,
          topY: wall.topY,
          surfaceKind: wall.surfaceKind,
          walkable: false,
          solidKind: SOLID_KIND.BUILDING_WALL,
          parentId: wall.lintel ? `${building.id}_lintel` : building.id,
        });
      }
    }

    // 屋顶平台：顶面 roofTopY；可站立（玩家能跳上来）
    boxes.push({
      minX: bounds.minX - overhang, maxX: bounds.maxX + overhang, // 屋顶帽略出沿
      minZ: bounds.minZ - overhang, maxZ: bounds.maxZ + overhang,
      bottomY: wallTopY, topY: roofTopY,
      surfaceKind: SURFACE_KIND.CONCRETE,
      walkable: true,
      solidKind: SOLID_KIND.BUILDING_ROOF,
      parentId: `${building.id}_roof`,
    });
  }

  // --- 道具 ---
  for (const prop of TOWN_SQUARE.world.props) {
    const def = PROP_SOLIDS[prop.kind];
    if (!def) continue;
    const scale = prop.scale ?? 1;
    const halfX = def.halfX * scale;
    const halfZ = def.halfZ * scale;
    const topY = prop.position.y + def.height * scale;
    const bottomY = prop.position.y + (def.baseY ?? 0);

    const walkable = ["crate", "bench", "flowerbox", "planter", "barrel", "cardboard"].includes(
      prop.kind,
    ); // 木箱、长椅、花台、矮桶顶面可站

    boxes.push({
      minX: prop.position.x - halfX,
      maxX: prop.position.x + halfX,
      minZ: prop.position.z - halfZ,
      maxZ: prop.position.z + halfZ,
      bottomY, topY,
      surfaceKind: def.surfaceKind,
      walkable,
      solidKind: SOLID_KIND.PROP,
      parentId: prop.kind,
    });
  }

  // --- 交互物 ---
  for (const crate of TOWN_SQUARE.gameLayer.ammoCrates) {
    const d = INTERACT_DEFS.ammoCrate;
    boxes.push({
      minX: crate.position.x - d.halfX,
      maxX: crate.position.x + d.halfX,
      minZ: crate.position.z - d.halfZ,
      maxZ: crate.position.z + d.halfZ,
      bottomY: crate.position.y,
      topY: crate.position.y + d.height,
      surfaceKind: d.surfaceKind,
      walkable: true,
      solidKind: SOLID_KIND.INTERACTABLE,
      parentId: crate.id,
    });
  }
  for (const rack of TOWN_SQUARE.gameLayer.weaponRacks) {
    const d = INTERACT_DEFS.weaponRack;
    boxes.push({
      minX: rack.position.x - d.halfX,
      maxX: rack.position.x + d.halfX,
      minZ: rack.position.z - d.halfZ,
      maxZ: rack.position.z + d.halfZ,
      bottomY: rack.position.y,
      topY: rack.position.y + d.height,
      surfaceKind: d.surfaceKind,
      walkable: false,
      solidKind: SOLID_KIND.INTERACTABLE,
      parentId: rack.id,
    });
  }

  // --- 攀爬锚点生成 ledge（矮平面，可跳跃站立）---
  for (const cp of TOWN_SQUARE.gameLayer.climbPoints) {
    const ledgeH = 2.8; // 雨棚/花台高度
    const ledgeHalf = cp.kind === "awning" ? 2.2 : 0.8;
    boxes.push({
      minX: cp.position.x - ledgeHalf,
      maxX: cp.position.x + ledgeHalf,
      minZ: cp.position.z - ledgeHalf,
      maxZ: cp.position.z + ledgeHalf,
      bottomY: ledgeH - 0.2,
      topY: ledgeH,
      surfaceKind: SURFACE_KIND.FABRIC,
      walkable: true,
      solidKind: SOLID_KIND.LEDGE,
      parentId: cp.id,
    });
  }

  return boxes;
}

/**
 * 多面碰撞盒数组：射线精确命中 + 表面法线 + 站立检测。
 * 与 WORLD_SOLIDS 并存，服务端移动阻挡仍用旧的 WORLD_SOLIDS（快速 2D AABB）。
 */
export const WORLD_COLLIDABLES: CollisionBox[] = buildCollisionBoxes();

/** 可站立表面（walkable=true）的子集，跳跃/落地检测用。 */
export const WORLD_WALKABLES: CollisionBox[] = WORLD_COLLIDABLES.filter((b) => b.walkable);

/**
 * 检测给定点 (x, z) + 期望高度 y 附近是否有可站立的顶面。
 * 返回最高的合适顶面 Y 值，或 null 表示没有合适平面。
 * 跳跃落地时调用此函数决定角色能"站到"哪个物体上。
 *
 * 注意：这里遍历全部碰撞体（而不只是 walkable=true 的子集）。
 * 水平碰撞允许脚底在顶面 12cm 内时进入其 footprint，若落地只看 walkable，
 * 角色会掉进自行车/垃圾桶/喷泉这类不可站立道具内部被卡死。任何实心顶面
 * 都应该能"踩住"，才能保证「能跳上去的地方就不会卡进去」。
 */
export function findStandableTopY(
  x: number,
  z: number,
  /** 角色当前所在的 Y（地面）或起跳前的 Y */
  baseY: number,
  /** 允许的最大站立顶面 Y（角色能跳多高） */
  maxAllowedY: number,
): number | null {
  let best: number | null = null;
  for (const box of WORLD_COLLIDABLES) {
    if (
      x >= box.minX && x <= box.maxX &&
      z >= box.minZ && z <= box.maxZ &&
      box.topY > baseY &&
      box.topY <= maxAllowedY
    ) {
      if (best === null || box.topY > best) best = box.topY;
    }
  }
  return best;
}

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
