"use client";

import { useEffect, useRef, useState } from "react";
import type { ActorSnapshot, RoomSnapshot, Vec3 } from "@boomtown/shared";
import { GameNetwork, findInteractable } from "./game-network";
import type {
  ConnectionStatus,
  InteractResolvedEvent,
  LookState,
  MonsterAttackEvent,
  RoundEndedEvent,
} from "./game-network";
import { GameScene } from "./game-scene";
import type {
  BreathWarningState,
  HitSparkState,
  ShotTracerState,
  StompWarningState,
} from "./game-scene";
import { gameAudio } from "./audio";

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

/** Canvas 只读的游戏状态快照 —— 单一 ref，永不触发 React re-render */
interface SceneSnapshotRef {
  actors: ActorSnapshot[];
  room: RoomSnapshot | null;
  shots: ShotTracerState[];
  stomp: StompWarningState | null;
  breath: BreathWarningState | null;
  hits: HitSparkState[];
  serverNow: number;
  localPlayerId: string;
  lastShotsCullAt: number;
  lastHitsCullAt: number;
  /** 本地角色最近一次开火的时间戳，驱动武器后坐动画 */
  localShotAt: number;
  /** 本地角色最近一次换弹按键的时间戳，驱动换弹动画 */
  reloadAt: number;
}

export default function Home() {
  const network = useRef<GameNetwork | null>(null);
  const look = useRef<LookState>({ yaw: 0, pitch: 0, ads: false });
  const localPosition = useRef<Vec3 | null>(null);
  const shotId = useRef(0);
  const stompId = useRef(0);
  const breathId = useRef(0);
  const previousHp = useRef(0);
  const playerIdRef = useRef("");
  /** 上次刷新 HUD 的时间，用于把 setState 节流到 ~10Hz */
  const hudThrottleRef = useRef(0);

  // Canvas 驱动 ref —— 所有回调只更新这个 ref，不触发 Canvas re-render
  const sceneStateRef = useRef<SceneSnapshotRef>({
    actors: [],
    room: null,
    shots: [],
    stomp: null,
    breath: null,
    hits: [],
    serverNow: 0,
    localPlayerId: "",
    lastShotsCullAt: 0,
    lastHitsCullAt: 0,
    localShotAt: 0,
    reloadAt: 0,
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
  const [hits, setHits] = useState<HitSparkState[]>([]);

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

          const nowMs = performance.now();
          // Canvas ref：每帧 useFrame 直接读，不参与 React 渲染
          sceneStateRef.current.actors = event.actors;
          sceneStateRef.current.room = event.room;
          sceneStateRef.current.serverNow = event.serverTimeMs;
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
          }

          // 以下 setState 只给 HUD 面板（Crosshair、HP、冷却、结算）用，节流到 ~10Hz
          if (nowMs - hudThrottleRef.current < HUD_INTERVAL_MS) return;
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
          if (event.room.phase === "FIGHTING") {
            setRoundSummary((previous) => (previous ? null : previous));
          }
        },
        onShot: (event) => {
          const receivedAt = performance.now();
          // Canvas ref（useFrame 立刻可见）
          sceneStateRef.current.shots = [
            ...sceneStateRef.current.shots.filter((s) => s.receivedAt >= receivedAt - TRACER_LIFETIME_MS),
            { id: ++shotId.current, from: event.from, to: event.to, receivedAt },
          ];
          if (event.hitPlayerId) {
            sceneStateRef.current.hits = [
              ...sceneStateRef.current.hits,
              { id: ++shotId.current, position: event.to, receivedAt },
            ];
          }
          // setState 留给 HUD
          setShots((previous) => [
            ...previous.filter((shot) => shot.receivedAt >= receivedAt - TRACER_LIFETIME_MS),
            { id: ++shotId.current, from: event.from, to: event.to, receivedAt },
          ]);
          if (event.playerId === playerIdRef.current) {
            sceneStateRef.current.localShotAt = performance.now();
            gameAudio.shot();
          }
          if (event.hitPlayerId) {
            setHits((previous) => [
              ...previous,
              { id: ++shotId.current, position: event.to, receivedAt },
            ]);
            setHitMarkerAt(receivedAt);
            gameAudio.hit();
          }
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
          if (event.playerId === playerIdRef.current) gameAudio.hurt();
        },
        onRoundEnded: (event: RoundEndedEvent) => {
          setRoundSummary(event);
          gameAudio.roundEnd();
        },
        onStatus: (nextStatus, message) => {
          setStatus(nextStatus);
          setStatusMessage(message);
        },
      },
      look,
      localPosition,
    );
    network.current = client;
    client.start();
    // R 换弹的视觉/音效反馈（服务端另行权威处理换弹）
    const onReloadKey = (event: KeyboardEvent) => {
      if (event.code !== "KeyR" || event.repeat) return;
      sceneStateRef.current.reloadAt = performance.now();
      gameAudio.reload();
    };
    window.addEventListener("keydown", onReloadKey);
    return () => {
      window.removeEventListener("keydown", onReloadKey);
      client.destroy();
      network.current = null;
    };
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

  return (
    <main className="game-shell">
      <GameScene
        sceneStateRef={sceneStateRef}
        look={look}
        keys={network.current?.keys ?? new Set<string>()}
      />

      {!isBoss && <div className={`crosshair ${hitMarker ? "hit" : ""}`} aria-hidden="true" />}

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

      <header className="top-hud">
        <div>
          <p className="eyebrow">BOOMTOWN · 小镇初步成型</p>
          <h1>怪兽小镇大作战</h1>
        </div>
        <div className={`status-pill ${status}`} data-testid="connection-status">
          <span className="status-dot" />
          {STATUS_TEXT[status]}
        </div>
      </header>

      {bossActor && (
        <section className="boss-hud" aria-label="Boss 状态">
          <div className="boss-heading">
            <span>
              BOSS · {bossActor.playerId.slice(0, 8)} · 第{" "}
              <b data-testid="boss-phase" data-phase={bossPhase}>
                {bossPhase}
              </b>{" "}
              阶段
            </span>
            <strong data-testid="boss-hp" data-hp={bossActor.hp}>
              {Math.ceil(bossActor.hp).toLocaleString()} /{" "}
              {Math.ceil(bossActor.maxHp).toLocaleString()}
            </strong>
          </div>
          <div className="hp-track boss">
            <div className="hp-fill boss" style={{ width: `${bossPercent}%` }} />
          </div>
        </section>
      )}

      <section className="round-hud" aria-label="房间状态">
        <div>
          <span>回合</span>
          <strong data-testid="round-number">{room?.round ?? 0}</strong>
        </div>
        <div>
          <span>阶段</span>
          <strong>{room ? PHASE_TEXT[room.phase] : "同步中"}</strong>
        </div>
        <div>
          <span>在线 / 容量</span>
          <strong>{connectedCount} / 10</strong>
        </div>
      </section>

      <aside className="players-hud" aria-label="玩家列表">
        <div className="panel-heading">
          <span>房间玩家</span>
          <span data-testid="actor-count">{actors.length} Actor</span>
        </div>
        <div className="player-rows">
          {room?.players.map((player) => {
            const actor = actors.find((candidate) => candidate.playerId === player.id);
            return (
              <div
                className={`player-row ${player.id === playerId ? "local" : ""}`}
                key={player.id}
                data-player-id={player.id}
              >
                <span className="player-name">
                  {player.id === playerId ? "你" : player.id.slice(0, 8)}
                  <small>{player.role === "boss" ? "BOSS" : "守卫"}</small>
                </span>
                <span className="player-position">
                  {actor ? `${actor.position.x.toFixed(1)}, ${actor.position.z.toFixed(1)}` : "等待快照"}
                </span>
                <span className={`connection-mark ${player.connection}`} />
              </div>
            );
          })}
        </div>
      </aside>

      <section
        className="local-hud"
        data-role={isBoss ? "boss" : "guard"}
        data-alive={localPlayer?.alive ?? false}
      >
        <span className="local-label">
          {isBoss ? "本地玩家 · BOSS" : "本地玩家 · 守卫"}
        </span>
        <strong data-testid="player-id">{playerId || "正在分配"}</strong>

        <div className="hp-track local">
          <div className="hp-fill local" style={{ width: `${hpPercent}%` }} />
        </div>
        <span data-testid="local-hp" data-hp={localActor?.hp ?? ""}>
          生命 {localActor ? `${Math.ceil(localActor.hp)} / ${Math.ceil(localActor.maxHp)}` : "等待快照"}
        </span>

        {isBoss ? (
          <span data-testid="skill-status">
            <kbd>Q</kbd> 践踏：{stompRemaining > 0 ? `冷却 ${stompRemaining}s` : "就绪"}
            {" · "}
            <kbd>F</kbd> 喷射：{breathRemaining > 0 ? `冷却 ${breathRemaining}s` : "就绪"}
          </span>
        ) : (
          <span data-testid="local-ammo" data-magazine={localActor?.magazine ?? ""}>
            {localActor ? `${localActor.weaponName} · ${localActor.magazine} / ${localActor.reserve ?? "∞"}` : "武器等待快照"}
            {localActor && localActor.reloadingUntilMs > serverNow ? " · 换弹中" : ""}
          </span>
        )}

        {burningSeconds !== null && (
          <span className="burn-status" data-testid="burn-status">
            灼烧中 · {burningSeconds}s
          </span>
        )}

        {respawnSeconds !== null && (
          <span className="respawn-countdown" data-testid="respawn-countdown">
            已倒下 · {respawnSeconds}s 后复活
          </span>
        )}

        {interactTarget && (
          <span className="interact-hint" data-testid="interact-hint" data-target={interactTarget.targetId}>
            <kbd>E</kbd> {interactTarget.label}
          </span>
        )}

        {notice && (
          <span className="interact-notice" data-testid="interact-notice">
            {notice.text}
          </span>
        )}

        <span>
          坐标 XZ：
          <output
            data-testid="local-position"
            data-x={localActor?.position.x ?? ""}
            data-z={localActor?.position.z ?? ""}
          >
            {localActor
              ? `${localActor.position.x.toFixed(2)}, ${localActor.position.z.toFixed(2)}`
              : "等待快照"}
          </output>
        </span>
        <span className="status-message">{statusMessage}</span>
      </section>

      <footer className="controls-hud">
        <span><kbd>W</kbd><kbd>A</kbd><kbd>S</kbd><kbd>D</kbd> 移动</span>
        <span><kbd>Shift</kbd> 加速</span>
        <span><kbd>左键</kbd> 射击</span>
        <span><kbd>R</kbd> 换弹</span>
        <span><kbd>E</kbd> 拾取 / 补给</span>
        <span><kbd>1</kbd><kbd>2</kbd><kbd>3</kbd> 切枪</span>
        <span><kbd>Q</kbd> 践踏（Boss）</span>
        <span><kbd>F</kbd> 喷射（Boss）</span>
        <span>点击画面锁定视角</span>
      </footer>

      {(status === "connecting" || status === "reconnecting" || status === "error") && (
        <div className="connection-overlay">
          <div className="connection-card">
            <span className={`status-pill ${status}`}>{STATUS_TEXT[status]}</span>
            <h2>{status === "error" ? "暂时无法进入小镇" : "正在进入小镇"}</h2>
            <p>{statusMessage}</p>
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
