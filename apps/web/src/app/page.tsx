"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import type { ActorSnapshot, MissileSnapshot, RoomSnapshot, Vec3 } from "@boomtown/shared";
import { TOWN_SQUARE } from "@boomtown/world";
import { GameNetwork, findInteractable } from "./game-network";
import type {
  ConnectionStatus,
  InteractResolvedEvent,
  LookState,
  MonsterAttackEvent,
  MissileDetonatedEvent,
  BossStunnedEvent,
  RoundEndedEvent,
  GuardDownEvent,
  PlayerRespawnedEvent,
  RoundStartedEvent,
  PhaseChangedEvent,
} from "./game-network";
import { GameScene } from "./game-scene";
import { TestRoleSwitch } from "./TestRoleSwitch";
import type {
  BreathWarningState,
  HitSparkState,
  ShotTracerState,
  StompWarningState,
} from "./game-scene";
import { gameAudio } from "./audio";
import {
  QUALITY_LABELS,
  getGpuInfo,
  getSettings,
  useGameSettings,
} from "./settings";
import { weaponVisual } from "./weapons";

const STATUS_TEXT: Record<ConnectionStatus, string> = {
  connecting: "连接中",
  connected: "已连接",
  reconnecting: "重连中",
  error: "连接错误",
};

const PHASE_TEXT: Record<RoomSnapshot["phase"], string> = {
  PREPARING: "准备中",
  FIGHTING: "战斗中",
  BOSS_DEFEATED: "Boss 已击败",
  INTERMISSION: "回合间隙",
  APPLYING_SCENE: "应用场景",
  NEXT_ROUND: "分配回合",
};

const INTERACT_REASON: Record<string, string> = {
  cooldown: "补给冷却中",
  no_need: "无需补给",
  out_of_range: "距离太远",
  unavailable: "暂不可用",
  forbidden: "无法交互",
  not_found: "目标不存在",
  unsupported: "暂不支持",
};

const TRACER_LIFETIME_MS = 180;
const NOTICE_LIFETIME_MS = 2400;
/**
 * HUD 面板的刷新间隔。15Hz 快照如果每次都全量 setState，
 * 会每 66ms 触发一次整页 React reconciliation，造成周期性主线程抖动；
 * HUD 只需人眼可读，10Hz 足够，Canvas 仍用 ref 每帧读取不受影响。
 */
const HUD_INTERVAL_MS = 100;
/**
 * 即使 HUD 关键值没变，也用低频刷新坐标/倒计时这类"慢信息"，
 * 避免每 100ms 做一次全页 reconciliation 造成 10Hz 规律性掉帧。
 */
const HUD_SLOW_INTERVAL_MS = 500;

/** Canvas 只读的游戏状态快照 —— 单一 ref，永不触发 React re-render */
interface SceneSnapshotRef {
  actors: ActorSnapshot[];
  room: RoomSnapshot | null;
  shots: ShotTracerState[];
  stomp: StompWarningState | null;
  breath: BreathWarningState | null;
  hits: HitSparkState[];
  /** 飞行中的 Boss 导弹（服务端快照） */
  missiles: MissileSnapshot[];
  /** 已爆炸的导弹，给渲染层做一次性冲击波 */
  blasts: MissileBlast[];
  serverNow: number;
  localPlayerId: string;
  lastShotsCullAt: number;
  lastHitsCullAt: number;
  /** 本地角色最近一次开火的时间戳，驱动武器后坐动画 */
  localShotAt: number;
  /** 最近一次开火的武器 id，决定后坐与曳光颜色 */
  localShotWeapon: string;
  /** 本地角色最近一次换弹按键的时间戳，驱动换弹动画 */
  reloadAt: number;
  /** 本次换弹总时长（ms） */
  localReloadDurationMs: number;
}

interface MissileBlast {
  id: number;
  position: Vec3;
  receivedAt: number;
  intercepted: boolean;
}

interface KillFeedItem {
  id: number;
  text: string;
  kind: "kill" | "down" | "info";
  at: number;
}

interface DamageMark {
  id: number;
  /** 危险来源的世界方位角（与 look.yaw 同一坐标系） */
  bearing: number;
  at: number;
}

interface BannerState {
  text: string;
  sub: string;
  at: number;
}

/** 受击方向标记的存活时长 */
const DAMAGE_MARK_LIFETIME_MS = 1400;
/** 回合横幅的展示时长 */
const BANNER_LIFETIME_MS = 3600;
/** 击杀提示的展示时长 */
const KILL_FEED_LIFETIME_MS = 5200;
/** 加载界面的轮播提示 */
const LOADING_TIPS = [
  "WASD 移动 · Shift 冲刺 · 空格跳跃",
  "左键射击 · 右键瞄准 · R 换弹",
  "E 拾取武器 / 补充弹药",
  "1 / 2 / 3 切换手枪、冲锋枪、步枪",
  "Boss 按 Q 践踏 · F 喷射 · R 导弹",
  "支持手柄与触屏：设置里可调灵敏度",
];

function shortName(id: string): string {
  return id.slice(0, 8);
}

/** 归一化到 (-π, π] */
function normalizeAngle(angle: number): number {
  let value = angle;
  while (value > Math.PI) value -= Math.PI * 2;
  while (value < -Math.PI) value += Math.PI * 2;
  return value;
}

export default function Home() {
  const network = useRef<GameNetwork | null>(null);
  const look = useRef<LookState>({ yaw: 0, pitch: 0, ads: false });
  const localPosition = useRef<Vec3 | null>(null);
  /** 最近一条带移动的输入序号：渲染层据此等待服务端 ack 后再做停止校正 */
  const inputTrack = useRef({ lastMoveSequence: 0 });
  const shotId = useRef(0);
  const stompId = useRef(0);
  const breathId = useRef(0);
  const blastId = useRef(0);
  const previousHp = useRef(0);
  const playerIdRef = useRef("");
  /** 上次刷新 HUD 的时间，用于把 setState 节流到 ~10Hz */
  const hudThrottleRef = useRef(0);
  /** 上一次 HUD 关键值签名：没变化时只做 2Hz 慢刷新 */
  const hudSignatureRef = useRef("");
  /** 击杀提示自增 id */
  const killFeedId = useRef(0);
  /** 受击方向自增 id */
  const damageMarkId = useRef(0);
  /** 上一次快照里的换弹完成时间，用于识别换弹边沿 */
  const lastReloadingRef = useRef(0);
  /** 上一次看到的本地武器，用于识别切枪 */
  const lastWeaponRef = useRef("");
  /** 小怪血量缓存，用于推断击杀 */
  const monsterHpRef = useRef<Map<string, number>>(new Map());

  const [settings] = useGameSettings();

  // Canvas 驱动 ref —— 所有回调只更新这个 ref，不触发 Canvas re-render
  const sceneStateRef = useRef<SceneSnapshotRef>({
    actors: [],
    room: null,
    shots: [],
    stomp: null,
    breath: null,
    hits: [],
    missiles: [],
    blasts: [],
    serverNow: 0,
    localPlayerId: "",
    lastShotsCullAt: 0,
    lastHitsCullAt: 0,
    localShotAt: 0,
    localShotWeapon: "",
    reloadAt: 0,
    localReloadDurationMs: 0,
  });

  const [playerId, setPlayerId] = useState("");
  const [room, setRoom] = useState<RoomSnapshot | null>(null);
  const [actors, setActors] = useState<ActorSnapshot[]>([]);
  const [status, setStatus] = useState<ConnectionStatus>("connecting");
  const [statusMessage, setStatusMessage] = useState("正在启动游戏客户端");
  const [serverNow, setServerNow] = useState(0);
  const [shots, setShots] = useState<ShotTracerState[]>([]);
  const [stomp, setStomp] = useState<StompWarningState | null>(null);
  const [breath, setBreath] = useState<BreathWarningState | null>(null);
  const [skillCooldowns, setSkillCooldowns] = useState<Record<string, number>>({});
  const [notice, setNotice] = useState<{ text: string; receivedAt: number } | null>(null);
  const [roundSummary, setRoundSummary] = useState<RoundEndedEvent | null>(null);
  const [hitMarkerAt, setHitMarkerAt] = useState(0);
  const [hitKind, setHitKind] = useState<"hit" | "crit">("hit");
  const [hits, setHits] = useState<HitSparkState[]>([]);
  const [killFeed, setKillFeed] = useState<KillFeedItem[]>([]);
  const [damageMarks, setDamageMarks] = useState<DamageMark[]>([]);
  const [banner, setBanner] = useState<BannerState | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [sceneReady, setSceneReady] = useState(false);
  const [renderEnabled, setRenderEnabled] = useState(true);
  const [snapshotReady, setSnapshotReady] = useState(false);
  const snapshotReadyRef = useRef(false);
  const [loadingDone, setLoadingDone] = useState(false);
  const [loadingHidden, setLoadingHidden] = useState(false);
  /** 触屏控件依赖 localStorage 设置，挂载后再渲染，避免 SSR/CSR 水合不一致 */
  const [touchReady, setTouchReady] = useState(false);
  const [tipIndex, setTipIndex] = useState(0);
  const [envInfo, setEnvInfo] = useState("");
  const handleSceneReady = useCallback(() => setSceneReady(true), []);
  const handleSceneError = useCallback(() => setLoadingDone(true), []);

  const pushKillFeed = (text: string, kind: KillFeedItem["kind"]) => {
    setKillFeed((previous) => [
      ...previous.slice(-4),
      { id: ++killFeedId.current, text, kind, at: performance.now() },
    ]);
  };

  const pushDamageMark = (origin: Vec3) => {
    if (!getSettings().damageDirection) return;
    const local = localPosition.current;
    const dx = origin.x - (local?.x ?? 0);
    const dz = origin.z - (local?.z ?? 0);
    setDamageMarks((previous) => [
      ...previous.slice(-3),
      {
        id: ++damageMarkId.current,
        bearing: Math.atan2(-dx, -dz),
        at: performance.now(),
      },
    ]);
  };

  /** R 键 / 触屏换弹：立刻给本地表现反馈，服务端另行权威处理 */
  const triggerReload = () => {
    const sid = sceneStateRef.current;
    // Boss 的 R 是导弹技能，不触发换弹动画/音效
    if (sid.room?.bossId === sid.localPlayerId) return;
    const local = sid.actors.find(
      (actor) => actor.playerId === sid.localPlayerId,
    );
    const cfg = weaponVisual(local?.weapon);
    sceneStateRef.current.reloadAt = performance.now();
    sceneStateRef.current.localReloadDurationMs = cfg.reloadMs;
    gameAudio.reloadStart(cfg.sound);
    window.setTimeout(() => gameAudio.reloadEnd(cfg.sound), Math.max(140, cfg.reloadMs - 120));
    network.current?.requestReload();
  };

  const triggerJump = () => {
    network.current?.requestJump();
  };

  useEffect(() => {
    const client = new GameNetwork(
      {
        onIdentity: (id) => {
          playerIdRef.current = id;
          sceneStateRef.current.localPlayerId = id;
          setPlayerId(id);
        },
        onWelcome: (event) => {
          playerIdRef.current = event.playerId;
          sceneStateRef.current.localPlayerId = event.playerId;
          sceneStateRef.current.room = event.room;
          setPlayerId(event.playerId);
          setRoom(event.room);
        },
        onSnapshot: (event) => {
          // UDP 不保证到达顺序：丢弃比已处理更旧的快照，
          // 否则乱序的旧快照会把本地角色位置拽回过去（表现为回弹）。
          if (event.serverTimeMs <= sceneStateRef.current.serverNow) return;
          if (!snapshotReadyRef.current) {
            snapshotReadyRef.current = true;
            setSnapshotReady(true);
          }

          const nowMs = performance.now();
          // Canvas ref：每帧 useFrame 直接读，不参与 React 渲染
          sceneStateRef.current.actors = event.actors;
          sceneStateRef.current.room = event.room;
          sceneStateRef.current.missiles = event.missiles;
          sceneStateRef.current.serverNow = event.serverTimeMs;
          if (sceneStateRef.current.blasts.length > 0) {
            sceneStateRef.current.blasts = sceneStateRef.current.blasts.filter(
              (blast) => nowMs - blast.receivedAt <= 500,
            );
          }
          // 过期清理：用时间间隔阈值，避免每帧都过滤
          if (nowMs - sceneStateRef.current.lastShotsCullAt > 50) {
            sceneStateRef.current.shots = sceneStateRef.current.shots.filter(
              (s) => nowMs - s.receivedAt <= TRACER_LIFETIME_MS,
            );
            sceneStateRef.current.lastShotsCullAt = nowMs;
          }
          if (nowMs - sceneStateRef.current.lastHitsCullAt > 100) {
            sceneStateRef.current.hits = sceneStateRef.current.hits.filter(
              (h) => nowMs - h.receivedAt <= 500,
            );
            sceneStateRef.current.lastHitsCullAt = nowMs;
          }
          if (sceneStateRef.current.stomp && nowMs - sceneStateRef.current.stomp.startedAt > sceneStateRef.current.stomp.durationMs) {
            sceneStateRef.current.stomp = null;
          }
          if (sceneStateRef.current.breath && nowMs - sceneStateRef.current.breath.startedAt > sceneStateRef.current.breath.windupMs + sceneStateRef.current.breath.effectMs + 80) {
            sceneStateRef.current.breath = null;
          }

          // E 键交互距离与倒地音效必须即时，不能被 HUD 节流拖慢
          const localNow = event.actors.find((actor) => actor.playerId === playerIdRef.current);
          localPosition.current = localNow?.position ?? null;
          if (localNow) {
            if (previousHp.current > 0 && localNow.hp <= 0) gameAudio.down();
            previousHp.current = localNow.hp;

            // 换弹边沿（含服务端自动换弹）：同步动画时长与机械音
            if (localNow.reloadingUntilMs > 0 && lastReloadingRef.current <= 0) {
              const sinceKey = nowMs - sceneStateRef.current.reloadAt;
              if (sinceKey > 180) {
                const cfg = weaponVisual(localNow.weapon);
                sceneStateRef.current.reloadAt = nowMs;
                sceneStateRef.current.localReloadDurationMs = cfg.reloadMs;
                gameAudio.reloadStart(cfg.sound);
                window.setTimeout(
                  () => gameAudio.reloadEnd(cfg.sound),
                  Math.max(140, cfg.reloadMs - 120),
                );
              }
            }
            lastReloadingRef.current = localNow.reloadingUntilMs;

            // 切枪反馈
            if (lastWeaponRef.current && lastWeaponRef.current !== localNow.weapon) {
              gameAudio.switchWeapon();
            }
            lastWeaponRef.current = localNow.weapon;
          }

          // 小怪血量归零 → 记一条击杀提示（服务端没有单独的击杀事件）
          for (const actor of event.actors) {
            if ((actor.kind ?? "player") !== "monster") continue;
            const previousHp = monsterHpRef.current.get(actor.playerId);
            if (previousHp !== undefined && previousHp > 0 && actor.hp <= 0) {
              pushKillFeed("击倒一只小怪", "kill");
            }
            monsterHpRef.current.set(actor.playerId, actor.hp);
          }

          // 以下 setState 只给 HUD 面板用。关键值没变时降到 2Hz 慢刷新，
          // 避免稳定的战斗/行走期间每 100ms 全页 reconciliation 带来的规律性卡顿。
          const bossNow = event.room.bossId
            ? event.actors.find((actor) => actor.playerId === event.room.bossId)
            : undefined;
          const hudSignature = [
            localNow?.hp,
            localNow?.weapon,
            localNow?.magazine,
            localNow?.reserve,
            localNow?.reloadingUntilMs ? 1 : 0,
            localNow && localNow.burnUntilMs > event.serverTimeMs ? 1 : 0,
            bossNow?.hp,
            bossNow?.bossPhase,
            event.room.phase,
            event.room.round,
            event.room.players
              .map((player) => `${player.id}:${player.role}:${player.connection}:${player.alive}`)
              .join(","),
          ].join("|");
          const sinceHud = nowMs - hudThrottleRef.current;
          if (
            hudSignature === hudSignatureRef.current
              ? sinceHud < HUD_SLOW_INTERVAL_MS
              : sinceHud < HUD_INTERVAL_MS
          ) {
            return;
          }
          hudSignatureRef.current = hudSignature;
          hudThrottleRef.current = nowMs;

          setRoom(event.room);
          setActors(event.actors);
          setServerNow(event.serverTimeMs);
          const cutoff = nowMs - TRACER_LIFETIME_MS;
          setShots((previous) =>
            previous.some((shot) => shot.receivedAt < cutoff)
              ? previous.filter((shot) => shot.receivedAt >= cutoff)
              : previous,
          );
          setStomp((previous) =>
            previous && nowMs - previous.startedAt > previous.durationMs
              ? null
              : previous,
          );
          setBreath((previous) =>
            previous &&
            nowMs - previous.startedAt > previous.windupMs + previous.effectMs + 80
              ? null
              : previous,
          );
          setNotice((previous) =>
            previous && nowMs - previous.receivedAt > NOTICE_LIFETIME_MS
              ? null
              : previous,
          );
          setHits((previous) =>
            previous.length > 0 && previous.every((hit) => nowMs - hit.receivedAt > 500)
              ? previous.filter((hit) => nowMs - hit.receivedAt <= 500)
              : previous,
          );
          setKillFeed((previous) =>
            previous.some((item) => nowMs - item.at > KILL_FEED_LIFETIME_MS)
              ? previous.filter((item) => nowMs - item.at <= KILL_FEED_LIFETIME_MS)
              : previous,
          );
          setDamageMarks((previous) =>
            previous.some((mark) => nowMs - mark.at > DAMAGE_MARK_LIFETIME_MS)
              ? previous.filter((mark) => nowMs - mark.at <= DAMAGE_MARK_LIFETIME_MS)
              : previous,
          );
          setBanner((previous) =>
            previous && nowMs - previous.at > BANNER_LIFETIME_MS ? null : previous,
          );
          if (event.room.phase === "FIGHTING") {
            setRoundSummary((previous) => (previous ? null : previous));
          }
        },
        onShot: (event) => {
          const receivedAt = performance.now();
          const isLocalShooter = event.playerId === playerIdRef.current;
          // Canvas ref（useFrame 立刻可见）
          sceneStateRef.current.shots = [
            ...sceneStateRef.current.shots.filter((s) => s.receivedAt >= receivedAt - TRACER_LIFETIME_MS),
            {
              id: ++shotId.current,
              from: event.from,
              to: event.to,
              receivedAt,
              weapon: event.weapon,
              impact: !event.hitPlayerId,
              local: isLocalShooter,
              hitNormal: event.hitNormal,
              hitSurface: event.hitSurface,
            },
          ];
          if (event.hitPlayerId) {
            sceneStateRef.current.hits = [
              ...sceneStateRef.current.hits,
              { id: ++shotId.current, position: event.to, receivedAt, local: isLocalShooter },
            ];
          }
          // setState 留给 HUD
          setShots((previous) => [
            ...previous.filter((shot) => shot.receivedAt >= receivedAt - TRACER_LIFETIME_MS),
            {
              id: ++shotId.current,
              from: event.from,
              to: event.to,
              receivedAt,
              weapon: event.weapon,
              impact: !event.hitPlayerId,
              local: isLocalShooter,
              hitNormal: event.hitNormal,
              hitSurface: event.hitSurface,
            },
          ]);

          // 枪声：本地满音量，远端按距离衰减
          const local = localPosition.current;
          const distance = local
            ? Math.hypot(
                event.from.x - local.x,
                event.from.y - local.y,
                event.from.z - local.z,
              )
            : 20;
          if (isLocalShooter) {
            sceneStateRef.current.localShotAt = receivedAt;
            sceneStateRef.current.localShotWeapon = event.weapon;
            gameAudio.shot(weaponVisual(event.weapon).sound, { local: true });
          } else {
            gameAudio.shot(weaponVisual(event.weapon).sound, {
              local: false,
              distance,
            });
          }

          // 命中场景（墙/地面/道具）：按材质给出冲击声；远端按距离衰减
          if (!event.hitPlayerId && event.hitSurface) {
            const strength = isLocalShooter
              ? 1
              : Math.max(0, 0.55 * (1 - distance / 40));
            gameAudio.impact(event.hitSurface, strength);
          }

          if (event.hitZone === "missile" && isLocalShooter) {
            // 打爆导弹：轻量命中提示，爆炸表现由 missile_detonated 驱动
            setHitKind("hit");
            setHitMarkerAt(receivedAt);
            gameAudio.hit(false);
          }
          if (event.hitPlayerId) {
            setHits((previous) => [
              ...previous,
              { id: ++shotId.current, position: event.to, receivedAt, local: isLocalShooter },
            ]);
            if (event.hitPlayerId === playerIdRef.current) {
              // 自己被打中：伤害方向弧 + 受击音
              pushDamageMark(event.from);
              gameAudio.hurt();
            } else if (isLocalShooter) {
              // 自己打中别人：弱点/核心与高伤害用更重的暴击样式
              const critical =
                event.damage >= 80 ||
                event.hitZone === "head" ||
                event.hitZone === "core";
              setHitKind(critical ? "crit" : "hit");
              setHitMarkerAt(receivedAt);
              gameAudio.hit(critical);
            }
          }
        },
        onMissileDetonated: (event: MissileDetonatedEvent) => {
          sceneStateRef.current.blasts.push({
            id: ++blastId.current,
            position: event.position,
            receivedAt: performance.now(),
            intercepted: event.intercepted,
          });
          const local = localPosition.current;
          const distance = local
            ? Math.hypot(
                event.position.x - local.x,
                event.position.y - local.y,
                event.position.z - local.z,
              )
            : 30;
          gameAudio.impact("metal", Math.max(0, 0.9 * (1 - distance / 45)));
        },
        onBossStunned: (event: BossStunnedEvent) => {
          setNotice({
            text: `核心过载！Boss 硬直 ${Math.round((event.untilMs - event.atMs) / 1000)}s`,
            receivedAt: performance.now(),
          });
          gameAudio.phase();
        },
        onSkillStarted: (event) => {
          setSkillCooldowns((previous) => ({
            ...previous,
            [event.skill]: event.cooldownEndsAtMs,
          }));
          const startedAt = performance.now();
          if (event.skill === "stomp") {
            const s: StompWarningState = {
              id: ++stompId.current,
              startedAt,
              durationMs: Math.max(0, event.windupEndsAtMs - event.startedAtMs),
            };
            sceneStateRef.current.stomp = s;
            setStomp(s);
            gameAudio.stomp();
          } else if (event.skill === "breath") {
            const b: BreathWarningState = {
              id: ++breathId.current,
              origin: event.origin,
              direction: event.aim,
              startedAt,
              windupMs: Math.max(0, event.windupEndsAtMs - event.startedAtMs),
              effectMs: Math.max(0, event.effectEndsAtMs - event.windupEndsAtMs),
              range: event.range ?? 45,
            };
            sceneStateRef.current.breath = b;
            setBreath(b);
            gameAudio.breath();
          } else if (event.skill === "missiles") {
            setNotice({ text: "追踪导弹已发射", receivedAt: performance.now() });
          }
        },
        onBossPhaseChanged: (event) => {
          setNotice({
            text: `Boss 进入第 ${event.phase} 阶段`,
            receivedAt: performance.now(),
          });
          gameAudio.phase();
        },
        onInteractResolved: (event: InteractResolvedEvent) => {
          const text = event.accepted
            ? event.action === "pickup"
              ? "已拾取武器"
              : "已补充弹药"
            : INTERACT_REASON[event.reason ?? ""] ?? "交互失败";
          setNotice({ text, receivedAt: performance.now() });
        },
        onMonsterAttack: (event: MonsterAttackEvent) => {
          // 只有打到自己身上才给反馈；伤害数字仍以服务端快照为准
          if (event.playerId === playerIdRef.current) {
            gameAudio.hurt();
            pushDamageMark(event.origin);
          }
        },
        onRoundEnded: (event: RoundEndedEvent) => {
          setRoundSummary(event);
          gameAudio.roundEnd();
        },
        onGuardDown: (event: GuardDownEvent) => {
          pushKillFeed(`${shortName(event.playerId)} 被击倒`, "down");
          if (event.playerId === playerIdRef.current) gameAudio.down();
        },
        onPlayerRespawned: (event: PlayerRespawnedEvent) => {
          pushKillFeed(`${shortName(event.playerId)} 已复活`, "info");
        },
        onRoundStarted: (event: RoundStartedEvent) => {
          setBanner({
            text: `第 ${event.round} 回合`,
            sub: "Boss 已就位 · 守住小镇",
            at: performance.now(),
          });
          gameAudio.roundStart();
        },
        onPhaseChanged: (event: PhaseChangedEvent) => {
          if (event.phase === "BOSS_DEFEATED") {
            setBanner({
              text: "BOSS 被击败",
              sub: "小镇暂时安全",
              at: performance.now(),
            });
          }
        },
        onStatus: (nextStatus, message) => {
          setStatus(nextStatus);
          setStatusMessage(message);
        },
      },
      look,
      localPosition,
      inputTrack,
    );
    network.current = client;
    client.start();
    // R 换弹 / Space 起跳的本地表现反馈（服务端另行权威处理换弹）
    const onReloadKey = (event: KeyboardEvent) => {
      if (event.repeat) return;
      if (event.code === "KeyR") triggerReload();
    };
    window.addEventListener("keydown", onReloadKey);
    return () => {
      window.removeEventListener("keydown", onReloadKey);
      client.destroy();
      network.current = null;
    };
  }, []);

  useEffect(() => {
    const runtime = window as unknown as {
      RTCPeerConnection?: unknown;
      webkitRTCPeerConnection?: unknown;
    };
    setEnvInfo(
      `RTC=${typeof runtime.RTCPeerConnection}/${typeof runtime.webkitRTCPeerConnection}` +
        ` · secure=${window.isSecureContext}` +
        ` · url=${window.location.host}` +
        ` · ${navigator.userAgent}`,
    );
  }, []);

  const localActor = actors.find((actor) => actor.playerId === playerId);
  const localPlayer = room?.players.find((player) => player.id === playerId);
  const bossActor = room?.bossId
    ? actors.find((actor) => actor.playerId === room.bossId)
    : undefined;
  const connectedCount =
    room?.players.filter((player) => player.connection === "connected").length ?? 0;

  const hpPercent = localActor
    ? Math.max(0, Math.min(100, (localActor.hp / localActor.maxHp) * 100))
    : 0;
  const bossPercent = bossActor
    ? Math.max(0, Math.min(100, (bossActor.hp / bossActor.maxHp) * 100))
    : 0;
  const respawnSeconds =
    localPlayer && !localPlayer.alive && localPlayer.respawnAtMs !== null
      ? Math.max(0, Math.ceil((localPlayer.respawnAtMs - serverNow) / 1000))
      : null;
  const stompRemaining = Math.max(
    0,
    Math.ceil(((skillCooldowns.stomp ?? 0) - serverNow) / 1000),
  );
  const breathRemaining = Math.max(
    0,
    Math.ceil(((skillCooldowns.breath ?? 0) - serverNow) / 1000),
  );
  const missileRemaining = Math.max(
    0,
    Math.ceil(((skillCooldowns.missiles ?? 0) - serverNow) / 1000),
  );
  const bossStunnedSeconds =
    bossActor && bossActor.stunnedUntilMs > serverNow
      ? Math.ceil((bossActor.stunnedUntilMs - serverNow) / 1000)
      : 0;
  const bossPhase = bossActor?.bossPhase ?? 1;
  const burningSeconds =
    localActor && localActor.burnUntilMs > serverNow
      ? Math.max(0, Math.ceil((localActor.burnUntilMs - serverNow) / 1000))
      : null;
  const isBoss = localPlayer?.role === "boss";
  const interactTarget = isBoss ? null : findInteractable(localActor?.position ?? null);
  const showSummary = roundSummary !== null && room !== null && room.phase !== "FIGHTING";
  const nextRoundSeconds =
    room?.phaseEndsAtMs != null
      ? Math.max(0, Math.ceil((room.phaseEndsAtMs - serverNow) / 1000))
      : null;
  const hitMarker = hitMarkerAt > 0 && performance.now() - hitMarkerAt < 200;
  const localWeaponCfg = localActor ? weaponVisual(localActor.weapon) : null;
  const magSegments = localWeaponCfg ? Math.min(localWeaponCfg.magSize, 30) : 0;
  const magFilled =
    localActor && localWeaponCfg
      ? Math.round(
          Math.min(1, localActor.magazine / localWeaponCfg.magSize) * magSegments,
        )
      : 0;
  const nowForHud = performance.now();
  /** 场上存活机械单位数量：HUD 明示，避免「怎么没有怪」的误解 */
  const monsterCount = actors.filter(
    (actor) => (actor.kind ?? "player") === "monster" && actor.hp > 0,
  ).length;

  /** 行动目标文案：把「为什么没怪 / 为什么不能开枪」这类阶段信息说清楚 */
  const objectiveText = (() => {
    if (!room) return "正在同步战场状态";
    switch (room.phase) {
      case "PREPARING":
        return connectedCount >= 2
          ? "守卫集结完毕，准备迎战"
          : `等待守卫加入（${connectedCount}/2）`;
      case "FIGHTING":
        return isBoss ? "击倒全部守卫，维持压制" : "守住广场，击破 Boss";
      case "BOSS_DEFEATED":
        return "Boss 已被击败 · 小镇暂时安全";
      case "INTERMISSION":
        return "回合间隙 · 机械小怪已撤离";
      case "APPLYING_SCENE":
        return "正在应用场景";
      case "NEXT_ROUND":
        return "正在分配下一回合角色";
      default:
        return "";
    }
  })();

  // 加载动画：真实阶段推进（场景首帧 → 连接 → 首帧快照）
  const loadingStage = !sceneReady
    ? "正在构建小镇场景"
    : status !== "connected"
      ? STATUS_TEXT[status]
      : !snapshotReady
        ? "正在同步玩家与怪物"
        : "准备完成";
  const loadingProgress = !sceneReady
    ? 0.32
    : status !== "connected"
      ? 0.6
      : !snapshotReady
        ? 0.85
        : 1;

  useEffect(() => {
    if (loadingDone) return;
    if (loadingProgress >= 1 || status === "error") {
      const timer = window.setTimeout(
        () => setLoadingDone(true),
        loadingProgress >= 1 ? 450 : 250,
      );
      return () => window.clearTimeout(timer);
    }
    return undefined;
  }, [loadingProgress, status, loadingDone]);

  useEffect(() => {
    if (!loadingDone) return;
    const timer = window.setTimeout(() => setLoadingHidden(true), 800);
    return () => window.clearTimeout(timer);
  }, [loadingDone]);

  // 兜底：WebGL 不可用 / 服务端无响应时，不让加载层永远挡住界面
  useEffect(() => {
    const timer = window.setTimeout(() => setLoadingDone(true), 10000);
    return () => window.clearTimeout(timer);
  }, []);

  // ?render=0：弱网验收用，跳过 3D 渲染只保留网络与 HUD。
  // 软件渲染（swiftshader）下两个 WebGL 标签会把主线程占满，定时器漂移到数百毫秒，
  // 那样测到的是本机渲染饱和，不是网络行为。
  useEffect(() => {
    if (new URLSearchParams(window.location.search).get("render") !== "0") return;
    setRenderEnabled(false);
    setSceneReady(true);
  }, []);

  useEffect(() => {
    setTouchReady(true);
  }, []);

  useEffect(() => {
    if (loadingHidden) return;
    const timer = window.setInterval(
      () => setTipIndex((index) => (index + 1) % LOADING_TIPS.length),
      2600,
    );
    return () => window.clearInterval(timer);
  }, [loadingHidden]);

  return (
    <main className="game-shell">
      {renderEnabled && (
        <GameScene
          sceneStateRef={sceneStateRef}
          look={look}
          keys={network.current?.keys ?? new Set<string>()}
          inputTrack={inputTrack}
          onSceneReady={handleSceneReady}
          onSceneError={handleSceneError}
        />
      )}

      <Compass sceneStateRef={sceneStateRef} look={look} />
      <TestRoleSwitch
        network={network}
        isBoss={isBoss}
        canSwitch={room?.phase === "FIGHTING"}
      />

      {/* BOSS 也有准心（不同样式），避免出现「随机没有准星」的困惑 */}
      <div
        className={`crosshair ${isBoss ? "boss" : ""} ${hitMarker ? `hit ${hitKind}` : ""}`}
        aria-hidden="true"
      >
        <span className="ch-dot" />
        <i className="ch-arm ch-up" />
        <i className="ch-arm ch-down" />
        <i className="ch-arm ch-left" />
        <i className="ch-arm ch-right" />
      </div>

      {settings.damageDirection &&
        damageMarks.map((mark) => {
          const rel = normalizeAngle(mark.bearing - look.current.yaw);
          const opacity = Math.max(0, 1 - (nowForHud - mark.at) / DAMAGE_MARK_LIFETIME_MS);
          return (
            <div
              key={mark.id}
              className="damage-arc"
              style={{
                opacity,
                transform: `rotate(${(rel * 180) / Math.PI}deg)`,
              }}
              aria-hidden="true"
            >
              <span />
            </div>
          );
        })}

      {banner && (
        <section className="event-banner" aria-live="polite">
          <strong>{banner.text}</strong>
          <span>{banner.sub}</span>
        </section>
      )}

      {killFeed.length > 0 && (
        <section className="kill-feed" aria-label="战况">
          {killFeed.map((item) => (
            <div key={item.id} className={`kill-feed-row ${item.kind}`}>
              {item.text}
            </div>
          ))}
        </section>
      )}

      {showSummary && roundSummary && (
        <section
          className="round-summary"
          aria-label="回合结算"
          data-testid="round-summary"
          data-survival={roundSummary.stats.survivalMs}
          data-kills={roundSummary.stats.kills}
          data-skill-hits={roundSummary.stats.skillHits}
        >
          <span className="summary-eyebrow">
            {roundSummary.reason === "boss_defeated" ? "BOSS 被击败" : "Boss 离场"}
          </span>
          <h2>第 {roundSummary.round} 回合结算</h2>
          <dl>
            <div>
              <dt>存活时长</dt>
              <dd>{(roundSummary.stats.survivalMs / 1000).toFixed(1)}s</dd>
            </div>
            <div>
              <dt>击倒守卫</dt>
              <dd>{roundSummary.stats.kills}</dd>
            </div>
            <div>
              <dt>技能命中</dt>
              <dd>{roundSummary.stats.skillHits}</dd>
            </div>
          </dl>
          {nextRoundSeconds !== null && (
            <p className="summary-countdown">下一回合 {nextRoundSeconds}s</p>
          )}
        </section>
      )}

      <header className="hud-topbar">
        <div className="hud-brand">
          <span className="hud-brand-name">BOOMTOWN</span>
          <span className="hud-brand-sub">04 号哨站 · 实时防御</span>
        </div>
        <div className="hud-top-actions">
          <div className={`hud-chip ${status}`} data-testid="connection-status">
            <i className="hud-dot" />
            <span>{STATUS_TEXT[status]}</span>
            <b>{connectedCount}/10</b>
          </div>
          <button
            type="button"
            className="hud-icon-button"
            aria-label="游戏设置"
            data-testid="settings-toggle"
            onClick={() => {
              gameAudio.uiClick();
              setSettingsOpen((open) => !open);
            }}
          >
            设置
          </button>
        </div>
      </header>

      {bossActor && (
        <section className="hud-boss" aria-label="Boss 状态">
          <div className="hud-boss-head">
            <span className="hud-boss-name">
              机械领主
              <em data-testid="boss-phase" data-phase={bossPhase}>
                第 {bossPhase} 阶段
              </em>
              {bossActor.stunnedUntilMs > serverNow && (
                <em className="hud-tag alarm" data-testid="boss-stunned">
                  硬直 {Math.ceil((bossActor.stunnedUntilMs - serverNow) / 1000)}s
                </em>
              )}
            </span>
            <span className="hud-boss-value" data-testid="boss-hp" data-hp={bossActor.hp}>
              {bossPercent.toFixed(0)}%
            </span>
          </div>
          <div className="hud-boss-bar">
            <i style={{ width: `${bossPercent}%` }} />
          </div>
        </section>
      )}

      <section className="hud-objective" aria-label="行动目标">
        <div className="hud-objective-head">
          <span className="hud-phase">{room ? PHASE_TEXT[room.phase] : "同步中"}</span>
          <span className="hud-round">
            第 <b>{room?.round ?? 0}</b> 回合
          </span>
          {nextRoundSeconds !== null && room?.phase !== "FIGHTING" && (
            <span className="hud-timer">{nextRoundSeconds}s</span>
          )}
        </div>
        <p className="hud-objective-line">{objectiveText}</p>
        {room?.phase === "FIGHTING" && (
          <span className="hud-tag hud-enemies">
            <i />
            机械单位 {monsterCount}
          </span>
        )}
        <span className="hud-sr" data-testid="actor-count">
          {actors.length} Actor
        </span>
      </section>

      <aside className="hud-squad" aria-label="玩家列表">
        <div className="hud-squad-head">
          <span>小队</span>
          <span>{connectedCount}/10</span>
        </div>
        {room?.players.map((player) => (
          <div
            className={`hud-squad-row ${player.id === playerId ? "is-local" : ""} ${
              player.alive ? "" : "is-down"
            }`}
            key={player.id}
            data-player-id={player.id}
          >
            <i className={`hud-dot ${player.connection}`} />
            <span className="hud-squad-name">
              {player.id === playerId ? "你" : player.id.slice(0, 6)}
            </span>
            <em className={player.role === "boss" ? "is-boss" : ""}>
              {player.role === "boss" ? "BOSS" : "守卫"}
            </em>
          </div>
        ))}
      </aside>

      <section
        className="hud-vitals"
        data-role={isBoss ? "boss" : "guard"}
        data-alive={localPlayer?.alive ?? false}
      >
        <div className="hud-vitals-line">
          <span className="hud-vitals-label">{isBoss ? "首领" : "生命"}</span>
          <strong
            className="hud-vitals-value"
            data-testid="local-hp"
            data-hp={localActor?.hp ?? ""}
          >
            {localActor ? Math.ceil(localActor.hp) : "--"}
            <small> / {localActor ? Math.ceil(localActor.maxHp) : "--"}</small>
          </strong>
        </div>
        <div className="hud-vitals-bar">
          <i style={{ width: `${hpPercent}%` }} />
        </div>
        <div className="hud-vitals-tags">
          <span className="hud-tag" data-testid="player-id">
            {playerId ? `${isBoss ? "BOSS" : "守卫"} · ${playerId.slice(0, 8)}` : "正在分配"}
          </span>
          {burningSeconds !== null && (
            <span className="hud-tag alarm" data-testid="burn-status">
              灼烧 {burningSeconds}s
            </span>
          )}
          {respawnSeconds !== null && (
            <span className="hud-tag alarm" data-testid="respawn-countdown">
              {respawnSeconds}s 后复活
            </span>
          )}
        </div>
        <output
          className="hud-sr"
          data-testid="local-position"
          data-x={localActor?.position.x ?? ""}
          data-z={localActor?.position.z ?? ""}
        >
          {localActor
            ? `${localActor.position.x.toFixed(2)}, ${localActor.position.z.toFixed(2)}`
            : "等待快照"}
        </output>
      </section>

      {isBoss ? (
        <section
          className="hud-boss-panel"
          data-testid="skill-status"
          data-boss-panel="1"
        >
          <header>
            <strong>巨兽作战面板</strong>
            <span>第 {bossPhase} 阶段</span>
          </header>
          <div className="hud-boss-skill-grid">
            <div className="hud-skill" data-ready={stompRemaining <= 0}>
              <kbd>Q</kbd>
              <span>践踏 · 8m</span>
              <b>{stompRemaining > 0 ? `${stompRemaining}s` : "就绪"}</b>
            </div>
            <div className="hud-skill" data-ready={breathRemaining <= 0}>
              <kbd>F</kbd>
              <span>喷射 · 45m</span>
              <b>{breathRemaining > 0 ? `${breathRemaining}s` : "就绪"}</b>
            </div>
            <div className="hud-skill" data-ready={missileRemaining <= 0}>
              <kbd>R</kbd>
              <span>导弹 · 4 枚</span>
              <b>{missileRemaining > 0 ? `${missileRemaining}s` : "就绪"}</b>
            </div>
          </div>
          <footer>
            {bossStunnedSeconds > 0
              ? `核心过载 · 硬直 ${bossStunnedSeconds}s`
              : "Q 践踏 · F 喷射 · R 导弹｜绕后核心是唯一威胁"}
          </footer>
        </section>
      ) : (
        <section className="hud-weapon">
          <span className="hud-weapon-name">
            {localActor ? weaponVisual(localActor.weapon).label : "武器同步中"}
          </span>
          <div className="hud-ammo-line">
            <strong data-testid="local-ammo" data-magazine={localActor?.magazine ?? ""}>
              {localActor ? localActor.magazine : "--"}
            </strong>
            <span className="hud-ammo-reserve">/ {localActor?.reserve ?? "∞"}</span>
          </div>
          {localActor && magSegments > 0 && (
            <div className="hud-mag" aria-hidden="true">
              {Array.from({ length: magSegments }).map((_, index) => (
                <span key={index} className={index < magFilled ? "on" : ""} />
              ))}
            </div>
          )}
          <span className="hud-reload-hint">
            {localActor && localActor.reloadingUntilMs > serverNow ? "换弹中" : "R 换弹"}
          </span>
        </section>
      )}

      {(interactTarget || notice) && (
        <div className="hud-prompt">
          {interactTarget && (
            <span data-testid="interact-hint" data-target={interactTarget.targetId}>
              <kbd>E</kbd> {interactTarget.label}
            </span>
          )}
          {notice && <span data-testid="interact-notice">{notice.text}</span>}
        </div>
      )}

      {/* 验收脚本兼容层：保留旧选择器与 data 属性，视觉上完全隐藏 */}
      <div className="hud-sr" aria-hidden="true">
        <section className="round-hud">
          <div>
            <strong data-testid="round-number">{room?.round ?? 0}</strong>
          </div>
          <div>
            <strong>{room ? PHASE_TEXT[room.phase] : "同步中"}</strong>
          </div>
        </section>
        <section
          className="local-hud"
          data-role={isBoss ? "boss" : "guard"}
          data-alive={localPlayer?.alive ?? false}
        />
      </div>

      {touchReady && (
        <TouchControls
          network={network}
          onReload={triggerReload}
          onJump={triggerJump}
        />
      )}

      {settingsOpen && <SettingsPanel onClose={() => setSettingsOpen(false)} />}

      {!loadingHidden && (
        <div
          className={`loading-screen ${loadingDone ? "done" : ""}`}
          data-testid="loading-screen"
          aria-live="polite"
        >
          <div className="loading-grid" aria-hidden="true" />
          <div className="loading-panel">
            <span className="loading-eyebrow">BOOMTOWN · REALTIME DEFENSE</span>
            <h2>怪兽小镇大作战</h2>
            <div className="loading-bar">
              <div
                className="loading-fill"
                style={{ width: `${Math.round(loadingProgress * 100)}%` }}
              />
            </div>
            <div className="loading-meta">
              <span>{loadingStage}</span>
              <b>{Math.round(loadingProgress * 100)}%</b>
            </div>
            <p className="loading-tip">{LOADING_TIPS[tipIndex]}</p>
          </div>
        </div>
      )}

      {(status === "connecting" || status === "reconnecting" || status === "error") && (
        <div className="connection-overlay">
          <div className="connection-card">
            <span className={`status-pill ${status}`}>{STATUS_TEXT[status]}</span>
            <h2>{status === "error" ? "暂时无法进入小镇" : "正在进入小镇"}</h2>
            <p>{statusMessage}</p>
            {status === "error" && envInfo && (
              <p className="env-diagnostics">{envInfo}</p>
            )}
            {status === "error" && (
              <button type="button" onClick={() => network.current?.retry()}>
                重新连接
              </button>
            )}
          </div>
        </div>
      )}
    </main>
  );
}

/* ========================================================================= */
/* Compass — 顶部罗盘：刻度条 + BOSS / 交互目标方位标记                        */
/* 每 66ms 用 DOM 直接写入，完全绕开 React 渲染                                */
/* ========================================================================= */

const COMPASS_TICKS = Array.from({ length: 49 }, (_, index) => index * 15);
const COMPASS_LABELS: Record<number, string> = { 0: "N", 90: "E", 180: "S", 270: "W" };

function Compass(props: {
  sceneStateRef: { current: SceneSnapshotRef };
  look: { current: LookState };
}) {
  const { sceneStateRef, look } = props;
  const stripRef = useRef<HTMLDivElement>(null);
  const bossMarkRef = useRef<HTMLDivElement>(null);
  const interactMarkRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let rafId = 0;
    let last = 0;

    const place = (
      element: HTMLDivElement | null,
      target: Vec3 | null,
      local: ActorSnapshot | undefined,
      yawDeg: number,
      yaw: number,
    ) => {
      if (!element) return;
      if (!target || !local) {
        element.style.opacity = "0";
        return;
      }
      const dx = target.x - local.position.x;
      const dz = target.z - local.position.z;
      if (Math.hypot(dx, dz) < 2) {
        element.style.opacity = "0";
        return;
      }
      const bearing = Math.atan2(-dx, -dz);
      const rel = normalizeAngle(bearing - yaw);
      if (Math.abs(rel) > Math.PI / 2.4) {
        element.style.opacity = "0";
        return;
      }
      element.style.opacity = "1";
      element.style.left = `${(yawDeg + (rel * 180) / Math.PI) * 2}px`;
    };

    const tick = () => {
      rafId = requestAnimationFrame(tick);
      const now = performance.now();
      if (now - last < 66) return;
      last = now;
      const sid = sceneStateRef.current;
      const yaw = look.current.yaw;
      const yawDeg = (((yaw * 180) / Math.PI) % 360 + 360) % 360;
      if (stripRef.current) {
        stripRef.current.style.transform = `translateX(${-yawDeg * 2}px)`;
      }
      const local = sid.actors.find((actor) => actor.playerId === sid.localPlayerId);
      const bossId = sid.room?.bossId;
      const boss = bossId ? sid.actors.find((actor) => actor.playerId === bossId) : undefined;
      place(bossMarkRef.current, boss ? boss.position : null, local, yawDeg, yaw);

      const target = findInteractable(local?.position ?? null);
      let worldTarget: Vec3 | null = null;
      if (target) {
        const source =
          target.action === "ammo"
            ? TOWN_SQUARE.gameLayer.ammoCrates
            : TOWN_SQUARE.gameLayer.weaponRacks;
        worldTarget = source.find((entry) => entry.id === target.targetId)?.position ?? null;
      }
      place(interactMarkRef.current, worldTarget, local, yawDeg, yaw);
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [sceneStateRef, look]);

  return (
    <div className="compass" aria-hidden="true">
      <div ref={stripRef} className="compass-strip">
        {COMPASS_TICKS.map((deg) => {
          const label = COMPASS_LABELS[deg % 360] ?? "";
          return (
            <span
              key={deg}
              className={`compass-tick ${label ? "major" : ""}`}
              style={{ left: `${deg * 2}px` }}
            >
              {label}
            </span>
          );
        })}
        <div ref={bossMarkRef} className="compass-mark boss" />
        <div ref={interactMarkRef} className="compass-mark interact" />
      </div>
      <span className="compass-center" />
    </div>
  );
}

/* ========================================================================= */
/* SettingsPanel — 音量 / 灵敏度 / 反转 / FOV / 画质 / 触屏，localStorage 持久化 */
/* ========================================================================= */

function SettingsPanel({ onClose }: { onClose: () => void }) {
  const [settings, update] = useGameSettings();
  const [muted, setMuted] = useState(false);
  const autoGpu = settings.quality === "auto" ? getGpuInfo() : null;

  return (
    <section className="settings-panel" aria-label="游戏设置">
      <header>
        <h2>游戏设置</h2>
        <button type="button" className="hud-button" onClick={onClose}>
          关闭
        </button>
      </header>

      <label>
        <span>主音量</span>
        <input
          type="range"
          min={0}
          max={1}
          step={0.05}
          value={settings.volume}
          onChange={(event) => update({ volume: Number(event.target.value) })}
        />
        <output>{Math.round(settings.volume * 100)}%</output>
      </label>

      <label>
        <span>灵敏度</span>
        <input
          type="range"
          min={0.4}
          max={2.5}
          step={0.05}
          value={settings.sensitivity}
          onChange={(event) => update({ sensitivity: Number(event.target.value) })}
        />
        <output>{settings.sensitivity.toFixed(2)}x</output>
      </label>

      <label>
        <span>基础 FOV</span>
        <input
          type="range"
          min={55}
          max={95}
          step={1}
          value={settings.fov}
          onChange={(event) => update({ fov: Number(event.target.value) })}
        />
        <output>{settings.fov}°</output>
      </label>

      <label>
        <span>画质</span>
        <select
          value={settings.quality}
          onChange={(event) =>
            update({ quality: event.target.value as typeof settings.quality })
          }
        >
          <option value="auto">自动（按设备）</option>
          <option value="low">低（省电 / 核显）</option>
          <option value="medium">中（推荐）</option>
          <option value="high">高（SSAO + Bloom）</option>
        </select>
      </label>

      {autoGpu && (
        <p className="settings-hint" data-testid="quality-auto-hint">
          自动：当前 {QUALITY_LABELS[autoGpu.tier]} · GPU {autoGpu.renderer}
        </p>
      )}

      <label>
        <span>触屏控件</span>
        <select
          value={settings.touchControls}
          onChange={(event) =>
            update({
              touchControls: event.target.value as typeof settings.touchControls,
            })
          }
        >
          <option value="auto">自动</option>
          <option value="on">始终显示</option>
          <option value="off">关闭</option>
        </select>
      </label>

      <label className="checkbox">
        <input
          type="checkbox"
          checked={settings.invertY}
          onChange={(event) => update({ invertY: event.target.checked })}
        />
        <span>垂直视角反转</span>
      </label>

      <label className="checkbox">
        <input
          type="checkbox"
          checked={settings.damageDirection}
          onChange={(event) => update({ damageDirection: event.target.checked })}
        />
        <span>显示受击方向</span>
      </label>

      <label className="checkbox">
        <input
          type="checkbox"
          checked={muted}
          onChange={(event) => {
            setMuted(event.target.checked);
            gameAudio.setMuted(event.target.checked);
          }}
        />
        <span>静音</span>
      </label>

      <button
        type="button"
        className="settings-fullscreen"
        onClick={() => {
          if (document.fullscreenElement) {
            void document.exitFullscreen().catch(() => undefined);
          } else {
            void document.documentElement.requestFullscreen?.().catch(() => undefined);
          }
        }}
      >
        切换全屏
      </button>
    </section>
  );
}

/* ========================================================================= */
/* TouchControls — 移动端摇杆 + 视角拖拽 + 开火/瞄准/换弹/跳跃                 */
/* ========================================================================= */

function TouchControls(props: {
  network: { current: GameNetwork | null };
  onReload: () => void;
  onJump: () => void;
}) {
  const { network, onReload, onJump } = props;
  const [settings] = useGameSettings();
  const [coarse, setCoarse] = useState(false);
  const [adsOn, setAdsOn] = useState(false);
  const baseRef = useRef<HTMLDivElement>(null);
  const knobRef = useRef<HTMLDivElement>(null);
  const stickId = useRef<number | null>(null);
  const lookLast = useRef({ x: 0, y: 0, id: -1 });

  useEffect(() => {
    setCoarse(window.matchMedia("(pointer: coarse)").matches);
  }, []);

  if (settings.touchControls === "off") return null;
  if (settings.touchControls === "auto" && !coarse) return null;

  const moveStick = (event: ReactPointerEvent<HTMLDivElement>) => {
    const base = baseRef.current;
    if (!base) return;
    const rect = base.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const max = rect.width / 2;
    let dx = event.clientX - cx;
    let dy = event.clientY - cy;
    const length = Math.hypot(dx, dy) || 1;
    const scale = Math.min(1, max / length);
    dx *= scale;
    dy *= scale;
    if (knobRef.current) {
      knobRef.current.style.transform = `translate(${dx}px, ${dy}px)`;
    }
    network.current?.setTouchMove(dx / max, -dy / max);
  };

  const endStick = () => {
    stickId.current = null;
    if (knobRef.current) knobRef.current.style.transform = "translate(0, 0)";
    network.current?.setTouchMove(0, 0);
  };

  return (
    <div className="touch-controls" aria-hidden="true">
      <div
        className="touch-look"
        onPointerDown={(event) => {
          event.currentTarget.setPointerCapture(event.pointerId);
          lookLast.current = { x: event.clientX, y: event.clientY, id: event.pointerId };
        }}
        onPointerMove={(event) => {
          if (lookLast.current.id !== event.pointerId) return;
          const dx = event.clientX - lookLast.current.x;
          const dy = event.clientY - lookLast.current.y;
          lookLast.current.x = event.clientX;
          lookLast.current.y = event.clientY;
          network.current?.applyLookDelta(dx * 1.6, dy * 1.6);
        }}
        onPointerUp={() => {
          lookLast.current.id = -1;
        }}
        onPointerCancel={() => {
          lookLast.current.id = -1;
        }}
      />

      <div
        ref={baseRef}
        className="touch-stick"
        onPointerDown={(event) => {
          event.currentTarget.setPointerCapture(event.pointerId);
          stickId.current = event.pointerId;
          moveStick(event);
        }}
        onPointerMove={(event) => {
          if (stickId.current === event.pointerId) moveStick(event);
        }}
        onPointerUp={endStick}
        onPointerCancel={endStick}
      >
        <div ref={knobRef} className="touch-knob" />
      </div>

      <div className="touch-buttons">
        <button
          type="button"
          className={`touch-btn ${adsOn ? "active" : ""}`}
          onPointerDown={() => {
            const next = !adsOn;
            setAdsOn(next);
            network.current?.setAds(next);
          }}
        >
          瞄准
        </button>
        <button
          type="button"
          className="touch-btn"
          onPointerDown={() => {
            onJump();
          }}
        >
          跳跃
        </button>
        <button
          type="button"
          className="touch-btn"
          onPointerDown={() => {
            onReload();
          }}
        >
          换弹
        </button>
        <button
          type="button"
          className="touch-btn fire"
          onPointerDown={(event) => {
            event.currentTarget.setPointerCapture(event.pointerId);
            network.current?.setFiring(true);
          }}
          onPointerUp={() => network.current?.setFiring(false)}
          onPointerCancel={() => network.current?.setFiring(false)}
        >
          开火
        </button>
      </div>
    </div>
  );
}
