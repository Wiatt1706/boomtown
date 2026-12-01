/**
 * 客户端武器表现参数（不属于权威协议）。
 * 服务端只下发 weapon id / 弹匣 / 备弹 / 换弹完成时间，
 * 这里补齐弹药条、曳光颜色、后坐冲量、音色等纯表现数据。
 */
export type WeaponSound =
  | "pistol"
  | "smg"
  | "rifle"
  | "shotgun"
  | "sniper"
  | "gatling"
  | "rocket";

export interface WeaponVisual {
  label: string;
  magSize: number;
  reloadMs: number;
  /** 连发间隔，仅用于本地表现节流 */
  fireIntervalMs: number;
  sound: WeaponSound;
  /** 曳光主色 / 辉光色 */
  tracer: string;
  glow: string;
  /** 单发视角后坐冲量（弧度） */
  recoilPitch: number;
  recoilYaw: number;
  /** 枪腔低频比例 */
  punch: number;
}

export const WEAPON_VISUALS: Record<string, WeaponVisual> = {
  pistol: {
    label: "小手枪",
    magSize: 12,
    reloadMs: 1100,
    fireIntervalMs: 200,
    sound: "pistol",
    tracer: "#ffe9a8",
    glow: "#ff9a4a",
    recoilPitch: 0.009,
    recoilYaw: 0.004,
    punch: 0.8,
  },
  smg: {
    label: "冲锋枪",
    magSize: 32,
    reloadMs: 1600,
    fireIntervalMs: 75,
    sound: "smg",
    tracer: "#ffe28a",
    glow: "#ff8c4a",
    recoilPitch: 0.006,
    recoilYaw: 0.007,
    punch: 0.7,
  },
  rifle: {
    label: "战斗步枪",
    magSize: 30,
    reloadMs: 1800,
    fireIntervalMs: 100,
    sound: "rifle",
    tracer: "#fff4b8",
    glow: "#ff8c4a",
    recoilPitch: 0.012,
    recoilYaw: 0.005,
    punch: 1,
  },
  shotgun: {
    label: "霰弹枪",
    magSize: 6,
    reloadMs: 2200,
    fireIntervalMs: 800,
    sound: "shotgun",
    tracer: "#ffd27a",
    glow: "#ff6a3c",
    recoilPitch: 0.028,
    recoilYaw: 0.011,
    punch: 1.4,
  },
  sniper: {
    label: "狙击枪",
    magSize: 5,
    reloadMs: 2400,
    fireIntervalMs: 1200,
    sound: "sniper",
    tracer: "#d8f4ff",
    glow: "#7fd8ff",
    recoilPitch: 0.042,
    recoilYaw: 0.008,
    punch: 1.3,
  },
  gatling: {
    label: "加特林",
    magSize: 150,
    reloadMs: 3000,
    fireIntervalMs: 67,
    sound: "gatling",
    tracer: "#ffd9a0",
    glow: "#ff7a3c",
    recoilPitch: 0.004,
    recoilYaw: 0.009,
    punch: 0.6,
  },
  rocket: {
    label: "火箭筒",
    magSize: 1,
    reloadMs: 2800,
    fireIntervalMs: 1500,
    sound: "rocket",
    tracer: "#ffb066",
    glow: "#ff5a2c",
    recoilPitch: 0.036,
    recoilYaw: 0.006,
    punch: 1.5,
  },
};

const FALLBACK = WEAPON_VISUALS.pistol!;

export function weaponVisual(id: string | undefined | null): WeaponVisual {
  return (id ? WEAPON_VISUALS[id] : undefined) ?? FALLBACK;
}
