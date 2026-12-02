"use client";

import geckos from "@geckos.io/client";
import type { ClientChannel } from "@geckos.io/client";
import {
  INPUT_BUTTON,
  INTERACT,
  PROTOCOL,
  PROTOCOL_VERSION,
  ServerEventSchema,
} from "@boomtown/shared";
import type { ClientEvent, ServerEvent, Vec3 } from "@boomtown/shared";
import { TOWN_SQUARE } from "@boomtown/world";
import { getSettings } from "./settings";
import {
  NetworkTelemetry,
  clearNetDebug,
  installNetDebug,
  readNetConditions,
  type NetDebugHandle,
} from "./net-sim";

export type ConnectionStatus = "connecting" | "connected" | "reconnecting" | "error";
export type WelcomeEvent = Extract<ServerEvent, { type: "welcome" }>;
export type SnapshotEvent = Extract<ServerEvent, { type: "snapshot" }>;
export type ShotEvent = Extract<ServerEvent, { type: "shot_fired" }>;
export type MonsterAttackEvent = Extract<ServerEvent, { type: "monster_attack" }>;
export type SkillStartedEvent = Extract<ServerEvent, { type: "skill_started" }>;
export type BossPhaseChangedEvent = Extract<ServerEvent, { type: "boss_phase_changed" }>;
export type InteractResolvedEvent = Extract<ServerEvent, { type: "interact_resolved" }>;
export type RoundEndedEvent = Extract<ServerEvent, { type: "round_ended" }>;
export type GuardDownEvent = Extract<ServerEvent, { type: "guard_down" }>;
export type PlayerRespawnedEvent = Extract<ServerEvent, { type: "player_respawned" }>;
export type RoundStartedEvent = Extract<ServerEvent, { type: "round_started" }>;
export type PhaseChangedEvent = Extract<ServerEvent, { type: "phase_changed" }>;
export type MissileDetonatedEvent = Extract<ServerEvent, { type: "missile_detonated" }>;
export type BossStunnedEvent = Extract<ServerEvent, { type: "boss_stunned" }>;

/** 客户端瞄准状态；由镜头写入，渲染与输入共用同一份朝向。 */
export interface LookState {
  yaw: number;
  pitch: number;
  /** 右键 ADS 瞄准中 */
  ads: boolean;
}

export interface InteractTarget {
  action: "ammo" | "pickup";
  targetId: string;
  label: string;
}

/** 距离最近的弹药箱/武器架；仅用于 E 键提示与请求，是否接受由服务端裁决。 */
export function findInteractable(position: Vec3 | null | undefined): InteractTarget | null {
  if (!position) return null;
  const candidates: Array<{ target: InteractTarget; distance: number }> = [];
  for (const crate of TOWN_SQUARE.gameLayer.ammoCrates) {
    candidates.push({
      target: { action: "ammo", targetId: crate.id, label: "补充弹药" },
      distance: Math.hypot(position.x - crate.position.x, position.z - crate.position.z),
    });
  }
  for (const rack of TOWN_SQUARE.gameLayer.weaponRacks) {
    candidates.push({
      target: { action: "pickup", targetId: rack.id, label: "拾取武器" },
      distance: Math.hypot(position.x - rack.position.x, position.z - rack.position.z),
    });
  }
  candidates.sort((a, b) => a.distance - b.distance);
  const nearest = candidates[0];
  return nearest && nearest.distance <= INTERACT.RANGE_M ? nearest.target : null;
}

interface NetworkCallbacks {
  onIdentity(playerId: string): void;
  onWelcome(event: WelcomeEvent): void;
  onSnapshot(event: SnapshotEvent): void;
  onShot(event: ShotEvent): void;
  onMissileDetonated(event: MissileDetonatedEvent): void;
  onBossStunned(event: BossStunnedEvent): void;
  onMonsterAttack(event: MonsterAttackEvent): void;
  onSkillStarted(event: SkillStartedEvent): void;
  onBossPhaseChanged(event: BossPhaseChangedEvent): void;
  onInteractResolved(event: InteractResolvedEvent): void;
  onRoundEnded(event: RoundEndedEvent): void;
  onGuardDown(event: GuardDownEvent): void;
  onPlayerRespawned(event: PlayerRespawnedEvent): void;
  onRoundStarted(event: RoundStartedEvent): void;
  onPhaseChanged(event: PhaseChangedEvent): void;
  onStatus(status: ConnectionStatus, message: string): void;
}

const STORAGE_PREFIX = "boomtown.movement.v1";
const LOOK_SENSITIVITY = 0.0022;

/**
 * 局域网 IP + HTTP 属于非安全上下文，crypto.randomUUID 不存在；
 * 用 getRandomValues 生成同格式 UUID 兜底，保证局域网设备也能开局。
 */
function createClientId(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * 某些隐私 / 广告拦截扩展、或浏览器策略会把顶层 window 上的
 * WebRTC 全局（RTCPeerConnection / RTCSessionDescription / RTCIceCandidate）
 * 直接删掉。这类扩展通常只处理顶层页面，因此从同源 iframe 里取回并补回。
 *
 * 注意：RTCPeerConnection 的构造器绑定在它所属的 Document 上，
 * iframe 一旦被移除就会报 "PeerConnections may not be created in detached documents"，
 * 所以必须保留这个隐藏 iframe，不能 remove。
 */
let rtcHostFrame: HTMLIFrameElement | null = null;

const WEBRTC_GLOBALS = ["RTCPeerConnection", "RTCSessionDescription", "RTCIceCandidate"] as const;

/**
 * Chrome 新版本 / 隐私扩展可能不再暴露 RTCSessionDescription、RTCIceCandidate
 * 构造器，但 setLocalDescription / setRemoteDescription 依然接受普通字典
 * （{ type, sdp }）。geckos 内部会 new RTCSessionDescription(...)，
 * 因此缺失时补一个等价的最小实现。
 */
function installDictionaryPolyfills(): void {
  const runtime = window as unknown as Record<string, unknown>;
  if (typeof runtime.RTCSessionDescription !== "function") {
    class SessionDescriptionPolyfill {
      type: RTCSdpType;
      sdp: string;

      constructor(init?: RTCSessionDescriptionInit) {
        this.type = init?.type ?? "answer";
        this.sdp = init?.sdp ?? "";
      }

      toJSON(): RTCSessionDescriptionInit {
        return { type: this.type, sdp: this.sdp };
      }
    }
    try {
      Object.defineProperty(window, "RTCSessionDescription", {
        value: SessionDescriptionPolyfill,
        configurable: true,
        writable: true,
      });
      console.info("[boomtown] RTCSessionDescription polyfill installed");
    } catch {
      // 属性不可写时忽略
    }
  }
  if (typeof runtime.RTCIceCandidate !== "function") {
    class IceCandidatePolyfill {
      candidate: string;
      sdpMid: string | null;
      sdpMLineIndex: number | null;
      usernameFragment: string | null;

      constructor(init?: RTCIceCandidateInit) {
        this.candidate = init?.candidate ?? "";
        this.sdpMid = init?.sdpMid ?? null;
        this.sdpMLineIndex = init?.sdpMLineIndex ?? null;
        this.usernameFragment = init?.usernameFragment ?? null;
      }

      toJSON(): RTCIceCandidateInit {
        return {
          candidate: this.candidate,
          sdpMid: this.sdpMid,
          sdpMLineIndex: this.sdpMLineIndex,
          usernameFragment: this.usernameFragment,
        };
      }
    }
    try {
      Object.defineProperty(window, "RTCIceCandidate", {
        value: IceCandidatePolyfill,
        configurable: true,
        writable: true,
      });
    } catch {
      // 属性不可写时忽略
    }
  }
}

function resolveRtcConstructor(): typeof RTCPeerConnection | null {
  const runtime = window as unknown as Record<string, unknown>;
  const pcAvailable =
    typeof runtime.RTCPeerConnection === "function" ||
    typeof runtime.webkitRTCPeerConnection === "function";
  const globalsComplete =
    pcAvailable &&
    typeof runtime.RTCSessionDescription === "function" &&
    typeof runtime.RTCIceCandidate === "function";
  if (globalsComplete) {
    return (runtime.RTCPeerConnection ??
      runtime.webkitRTCPeerConnection) as typeof RTCPeerConnection;
  }

  try {
    if (!rtcHostFrame) {
      const iframe = document.createElement("iframe");
      iframe.setAttribute("aria-hidden", "true");
      iframe.tabIndex = -1;
      iframe.style.cssText =
        "position:fixed;left:-9999px;top:0;width:0;height:0;border:0;opacity:0;pointer-events:none;";
      document.body.appendChild(iframe);
      rtcHostFrame = iframe;
    } else if (!rtcHostFrame.isConnected) {
      document.body.appendChild(rtcHostFrame);
    }
    const frameWindow = rtcHostFrame.contentWindow as unknown as Record<string, unknown> | null;
    if (!frameWindow) return null;
    let recovered = false;
    for (const name of WEBRTC_GLOBALS) {
      if (typeof runtime[name] === "function") continue;
      const candidate = frameWindow[name];
      if (typeof candidate !== "function") continue;
      try {
        Object.defineProperty(window, name, {
          value: candidate,
          configurable: true,
          writable: true,
        });
        recovered = true;
      } catch {
        // 属性不可写时忽略
      }
    }
    if (recovered) {
      console.info("[boomtown] WebRTC globals recovered from iframe", {
        rtc: typeof runtime.RTCPeerConnection,
        description: typeof runtime.RTCSessionDescription,
        candidate: typeof runtime.RTCIceCandidate,
      });
    }
    // 构造器可能连 iframe 里都没有（新版本 Chrome / 全面拦截），
    // 用字典对象 polyfill 兜底，保证 geckos 的 new RTCSessionDescription 可执行。
    installDictionaryPolyfills();
    const constructor =
      (runtime.RTCPeerConnection ?? runtime.webkitRTCPeerConnection) as
        | typeof RTCPeerConnection
        | undefined;
    return typeof constructor === "function" ? constructor : null;
  } catch {
    // iframe 不可用，按不支持处理
  }
  return null;
}

/** geckos.io 浏览器会话；刷新当前标签页时保留身份和重连凭证。 */
export class GameNetwork {
  private readonly callbacks: NetworkCallbacks;
  private readonly look: { current: LookState };
  private readonly position: { current: Vec3 | null };
  /**
   * 最近一条「带移动」输入的序号。渲染层用它判断服务端是否已经处理完
   * 停止输入，避免拿落后的快照位置做减速校正（否则每次停步都会被拉回）。
   */
  private readonly inputTrack: { current: { lastMoveSequence: number } };
  private channel: ClientChannel | null = null;
  private playerId = "";
  private sessionToken = "";
  private reconnectToken: string | null = null;
  private sequence = 0;
  readonly keys: Set<string> = new Set<string>();
  private inputHandle: number | null = null;
  private retryHandle: number | null = null;
  private ready = false;
  private disposed = false;
  private firing = false;
  private pendingReload = false;
  /** 本地玩家角色：Boss 的 R 键是导弹技能，守卫的 R 键是换弹。 */
  private localRole: "boss" | "guard" | "spectator" = "guard";
  /** 已发送加入请求的通道，避免 geckos 重复触发 onConnect 时重复 join */
  private joinedChannel: ClientChannel | null = null;
  /** 触屏/手柄的移动输入，与键盘 WASD 叠加后一起发给服务端 */
  private touchMove = { x: 0, z: 0 };
  private padMove = { x: 0, z: 0 };
  private padFiring = false;
  private padAds = false;
  private padJumpPrev = false;
  private mouseAds = false;
  private mouseDown = false;
  /** 指针锁定失败时退化为「按住拖拽转视角」 */
  private dragLook = false;
  /** 锁定切换后要丢弃的 mousemove 数量，防止 movementX 尖峰把视角甩飞 */
  private skipLookEvents = 0;
  private padHandle: number | null = null;
  /** 环境信息只打印一次，便于在 dev 终端定位 WebRTC/WebGL 缺失 */
  private envLogged = false;
  /** 弱网注入与网络遥测（?net= 开启注入，否则只统计） */
  private readonly telemetry = new NetworkTelemetry(readNetConditions());
  /** 测试模式（?test=1）：允许 T 键自由切换 Boss / 守卫 */
  private readonly testMode =
    typeof window !== "undefined" &&
    new URLSearchParams(window.location.search).get("test") === "1";
  private pingHandle: number | null = null;
  private readonly netDebug: NetDebugHandle = {
    conditions: this.telemetry.conditions,
    stats: () => this.telemetry.stats(),
    reset: () => this.telemetry.reset(),
  };

  constructor(
    callbacks: NetworkCallbacks,
    look: { current: LookState },
    position: { current: Vec3 | null },
    inputTrack: { current: { lastMoveSequence: number } },
  ) {
    this.callbacks = callbacks;
    this.look = look;
    this.position = position;
    this.inputTrack = inputTrack;
  }

  start(): void {
    this.playerId = this.restore("playerId") ?? createClientId();
    this.sessionToken = this.restore("sessionToken") ?? createClientId();
    this.reconnectToken = this.restore("reconnectToken");
    sessionStorage.setItem(`${STORAGE_PREFIX}.playerId`, this.playerId);
    sessionStorage.setItem(`${STORAGE_PREFIX}.sessionToken`, this.sessionToken);
    this.callbacks.onIdentity(this.playerId);

    window.addEventListener("keydown", this.onKeyDown);
    window.addEventListener("keyup", this.onKeyUp);
    window.addEventListener("blur", this.onBlur);
    window.addEventListener("mousedown", this.onMouseDown);
    window.addEventListener("mouseup", this.onMouseUp);
    window.addEventListener("mousemove", this.onMouseMove);
    window.addEventListener("unhandledrejection", this.onUnhandledRejection);
    document.addEventListener("pointerlockchange", this.onPointerLockChange);
    document.addEventListener("pointerlockerror", this.onPointerLockError);
    this.inputHandle = window.setInterval(() => this.sendInput(), 1000 / PROTOCOL.TICK_RATE);
    this.padHandle = window.requestAnimationFrame(this.pollGamepad);
    installNetDebug(this.netDebug);
    // 只有开启弱网注入时才发 ping：用 pong 的往返时间验证注入是否生效。
    if (this.telemetry.conditions.enabled) {
      this.pingHandle = window.setInterval(() => this.sendPing(), 1000);
    }
    this.connect();
  }

  destroy(): void {
    this.disposed = true;
    this.ready = false;
    window.removeEventListener("keydown", this.onKeyDown);
    window.removeEventListener("keyup", this.onKeyUp);
    window.removeEventListener("blur", this.onBlur);
    window.removeEventListener("mousedown", this.onMouseDown);
    window.removeEventListener("mouseup", this.onMouseUp);
    window.removeEventListener("mousemove", this.onMouseMove);
    window.removeEventListener("unhandledrejection", this.onUnhandledRejection);
    document.removeEventListener("pointerlockchange", this.onPointerLockChange);
    document.removeEventListener("pointerlockerror", this.onPointerLockError);
    if (this.inputHandle !== null) window.clearInterval(this.inputHandle);
    if (this.padHandle !== null) window.cancelAnimationFrame(this.padHandle);
    if (this.retryHandle !== null) window.clearTimeout(this.retryHandle);
    if (this.pingHandle !== null) window.clearInterval(this.pingHandle);
    clearNetDebug(this.netDebug);
    this.inputHandle = null;
    this.padHandle = null;
    this.retryHandle = null;
    this.pingHandle = null;
    this.closeChannel(this.channel);
    this.channel = null;
  }

  retry(): void {
    this.scheduleReconnect(0, "正在重新连接");
  }

  /** 触屏摇杆：x 为右、z 为前，范围 -1~1 */
  setTouchMove(x: number, z: number): void {
    this.touchMove.x = Math.max(-1, Math.min(1, x));
    this.touchMove.z = Math.max(-1, Math.min(1, z));
  }

  setFiring(firing: boolean): void {
    this.firing = firing;
  }

  setAds(ads: boolean): void {
    this.mouseAds = ads;
    this.look.current.ads = ads || this.padAds;
  }

  requestReload(): void {
    this.pendingReload = true;
  }

  /** 触屏跳跃：跳跃是纯客户端表现，借 Space 键触发一次边沿 */
  requestJump(): void {
    this.keys.add("Space");
    window.setTimeout(() => this.keys.delete("Space"), 140);
  }

  /** 触屏/手柄/拖拽视角的增量旋转，dx/dy 为像素增量。 */
  applyLookDelta(dx: number, dy: number, scale = 1): void {
    const settings = getSettings();
    // 单次事件限幅：部分浏览器在锁定切换时会给出巨大 movementX，
    // 不限幅就会表现为「视角突然漂移/甩飞」。
    const clampedX = Math.max(-180, Math.min(180, dx));
    const clampedY = Math.max(-180, Math.min(180, dy));
    const sens = LOOK_SENSITIVITY * settings.sensitivity * (this.look.current.ads ? 0.55 : 1) * scale;
    this.look.current.yaw -= clampedX * sens;
    const dir = settings.invertY ? -1 : 1;
    this.look.current.pitch = Math.max(
      -1.2,
      Math.min(1.2, this.look.current.pitch - clampedY * sens * dir),
    );
  }

  private connect(): void {
    if (this.disposed) return;
    this.ready = false;

    // geckos.io 依赖 WebRTC；IDE 内置预览 / 受限 WebView 里 RTCPeerConnection
    // 可能不存在，此时 geckos 会抛 "RTCPc is not a constructor"。
    // 先做能力检测，给出明确提示而不是让异常冒到控制台。
    const rtcWindow = window as unknown as {
      RTCPeerConnection?: unknown;
      webkitRTCPeerConnection?: unknown;
    };
    const rtcConstructor = resolveRtcConstructor();
    if (typeof rtcConstructor !== "function") {
      // 把宿主环境打到 dev 终端（Next 会以 [browser] 前缀转发），
      // 方便区分「浏览器没有 WebRTC」和「页面被嵌在受限 WebView 里」。
      console.warn("[boomtown] WebRTC unavailable", {
        rtc: typeof rtcWindow.RTCPeerConnection,
        webkit: typeof rtcWindow.webkitRTCPeerConnection,
        secureContext: window.isSecureContext,
        userAgent: navigator.userAgent,
        href: window.location.href,
      });
      this.callbacks.onStatus(
        "error",
        `当前浏览器禁用了 WebRTC（RTCPeerConnection=${typeof rtcWindow.RTCPeerConnection}，secureContext=${window.isSecureContext}）。请关闭 WebRTC/隐私拦截类扩展，或改用 Edge 打开本页`,
      );
      return;
    }
    if (!this.envLogged) {
      this.envLogged = true;
      console.info("[boomtown] WebRTC ready", {
        secureContext: window.isSecureContext,
        userAgent: navigator.userAgent,
        href: window.location.href,
      });
    }

    this.callbacks.onStatus(
      this.reconnectToken ? "reconnecting" : "connecting",
      this.reconnectToken ? "正在恢复玩家席位" : "正在连接游戏服务器",
    );

    let endpoint: URL;
    try {
      endpoint = new URL(
        process.env.NEXT_PUBLIC_GAME_SERVER_URL ??
          `${window.location.protocol}//${window.location.hostname}:9208`,
      );
    } catch {
      this.callbacks.onStatus("error", "游戏服务器地址无效");
      return;
    }

    let channel: ClientChannel;
    try {
      channel = geckos({
        url: `${endpoint.protocol}//${endpoint.hostname}`,
        port: endpoint.port ? Number(endpoint.port) : 9208,
      });
    } catch {
      this.callbacks.onStatus("error", "WebRTC 初始化失败，请更换浏览器后重试");
      return;
    }
    this.channel = channel;

    channel.on("server_event", (data: unknown) => this.onServerEvent(channel, data));
    channel.onDisconnect(() => {
      if (!this.isCurrent(channel)) return;
      if (this.joinedChannel === channel) this.joinedChannel = null;
      this.ready = false;
      this.keys.clear();
      this.firing = false;
      this.scheduleReconnect(800, "连接中断，正在恢复席位");
    });
    void channel.onConnect((error) => {
      if (!this.isCurrent(channel)) return;
      if (error) {
        console.warn("[boomtown] geckos connect error", {
          message: error.message,
          userAgent: navigator.userAgent,
          href: window.location.href,
        });
        this.scheduleReconnect(1_000, `连接失败：${error.message}`);
        return;
      }
      if (this.joinedChannel === channel) return;
      this.joinedChannel = channel;
      this.sendJoin(channel);
    });
  }

  private sendJoin(channel: ClientChannel): void {
    const event: ClientEvent = {
      type: "join",
      protocolVersion: PROTOCOL_VERSION,
      playerId: this.playerId,
      displayName: `玩家-${this.playerId.slice(0, 8)}`,
      sessionToken: this.sessionToken,
      ...(this.reconnectToken ? { reconnectToken: this.reconnectToken } : {}),
    };
    channel.emit("join", JSON.stringify(event), { reliable: true });
  }

  private onServerEvent(channel: ClientChannel, raw: unknown): void {
    if (!this.isCurrent(channel) || typeof raw !== "string") return;
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      return;
    }
    const parsed = ServerEventSchema.safeParse(json);
    if (!parsed.success) return;
    const event = parsed.data;

    // 弱网注入：除 welcome/error 这类控制事件外，全部服务端事件延迟交付，
    // 与真实链路一致（ping/pong 的 RTT 才会等于 2 × 单程延迟）。
    if (event.type === "snapshot") this.telemetry.recordRawSnapshot();
    const delayMs =
      event.type === "welcome" || event.type === "error" ? 0 : this.telemetry.delayMs();
    if (delayMs <= 0) {
      this.handleServerEvent(event);
      return;
    }
    const scheduledAt = performance.now();
    window.setTimeout(() => {
      if (this.disposed || !this.isCurrent(channel)) return;
      this.telemetry.recordDelayLag(performance.now() - scheduledAt - delayMs);
      this.handleServerEvent(event);
    }, delayMs);
  }

  private handleServerEvent(event: ServerEvent): void {
    switch (event.type) {
      case "welcome":
        this.ready = true;
        this.sequence = 0;
        this.inputTrack.current.lastMoveSequence = 0;
        this.reconnectToken = event.reconnectToken;
        sessionStorage.setItem(`${STORAGE_PREFIX}.reconnectToken`, event.reconnectToken);
        this.callbacks.onStatus("connected", "已连接 · 服务端权威同步");
        this.callbacks.onWelcome(event);
        break;
      case "snapshot":
        this.receiveSnapshot(event);
        break;
      case "pong":
        this.telemetry.recordRtt(Date.now() - event.clientTimeMs);
        break;
      case "shot_fired":
        this.callbacks.onShot(event);
        break;
      case "missile_detonated":
        this.callbacks.onMissileDetonated(event);
        break;
      case "boss_stunned":
        this.callbacks.onBossStunned(event);
        break;
      case "monster_attack":
        this.callbacks.onMonsterAttack(event);
        break;
      case "skill_started":
        this.callbacks.onSkillStarted(event);
        break;
      case "boss_phase_changed":
        this.callbacks.onBossPhaseChanged(event);
        break;
      case "interact_resolved":
        this.callbacks.onInteractResolved(event);
        break;
      case "round_ended":
        this.callbacks.onRoundEnded(event);
        break;
      case "guard_down":
        this.callbacks.onGuardDown(event);
        break;
      case "player_respawned":
        this.callbacks.onPlayerRespawned(event);
        break;
      case "round_started":
        this.callbacks.onRoundStarted(event);
        break;
      case "phase_changed":
        this.callbacks.onPhaseChanged(event);
        break;
      case "error":
        if (event.code === "reconnect_expired") {
          this.ready = false;
          this.reconnectToken = null;
          sessionStorage.removeItem(`${STORAGE_PREFIX}.reconnectToken`);
          this.scheduleReconnect(0, "原席位已过期，正在重新加入");
        } else if (event.code === "forbidden" || event.code === "invalid_message") {
          // 操作级拒绝（如非 Boss 释放技能）不中断连接
        } else if (event.code === "already_joined") {
          // 席位已存在说明本玩家的加入已经生效，重复 join 不应中断会话
          if (!this.ready) this.scheduleReconnect(600, "席位已存在，正在恢复会话");
        } else {
          this.ready = false;
          this.callbacks.onStatus("error", event.message);
        }
        break;
      default:
        break;
    }
  }

  /**
   * 下行弱网注入：快照按概率丢弃；延迟已在 onServerEvent 统一处理。
   * 遥测记录的是「交付给渲染层」的快照，因此丢包与延迟都会体现在间隔分布里。
   */
  private receiveSnapshot(event: SnapshotEvent): void {
    if (this.telemetry.shouldDrop()) {
      this.telemetry.recordSnapshotDrop();
      return;
    }
    this.deliverSnapshot(event);
  }

  private deliverSnapshot(event: SnapshotEvent): void {
    if (this.disposed) return;
    const ownPlayer = event.room.players.find((player) => player.id === this.playerId);
    if (ownPlayer) this.localRole = ownPlayer.role;
    const own = event.actors.find(
      (actor) => actor.playerId === this.playerId && actor.kind !== "monster",
    );
    const { stale } = this.telemetry.recordSnapshot({
      serverTimeMs: event.serverTimeMs,
      tick: event.tick,
      ownSequence: own ? own.sequence : null,
    });
    // 乱序旧快照会把手感拽回过去，渲染层不收（HUD 侧还有一层同规则过滤）。
    if (stale) return;
    this.callbacks.onSnapshot(event);
  }

  private sendPing(): void {
    if (!this.ready || !this.channel || this.disposed) return;
    this.sendShaped(this.channel, { type: "ping", clientTimeMs: Date.now() });
  }

  /**
   * 上行弱网注入：input / ping 这类不可靠事件按概率丢弃并延迟发出；
   * 射击/切枪/技能/交互走 reliable 通道，不参与丢包。
   */
  private sendShaped(channel: ClientChannel, event: ClientEvent): void {
    const dropped = this.telemetry.shouldDrop();
    // 只统计 input 流；ping 只是延迟探针，不计入 30Hz 输入吞吐。
    if (event.type === "input") this.telemetry.recordInput(dropped);
    if (dropped) return;
    const delayMs = this.telemetry.delayMs();
    if (delayMs <= 0) {
      channel.emit("client_event", JSON.stringify(event));
      return;
    }
    window.setTimeout(() => {
      if (this.disposed || !this.ready || this.channel !== channel) return;
      channel.emit("client_event", JSON.stringify(event));
    }, delayMs);
  }

  private sendInput(): void {
    if (!this.ready || !this.channel || this.disposed) return;
    const clamp = (value: number) => Math.max(-1, Math.min(1, value));
    const forwardAmount = clamp(
      Number(this.keys.has("KeyW")) - Number(this.keys.has("KeyS")) +
        this.touchMove.z +
        this.padMove.z,
    );
    const strafeAmount = clamp(
      Number(this.keys.has("KeyD")) - Number(this.keys.has("KeyA")) +
        this.touchMove.x +
        this.padMove.x,
    );
    const yaw = this.look.current.yaw;
    const forward = { x: -Math.sin(yaw), z: -Math.cos(yaw) };
    const right = { x: Math.cos(yaw), z: -Math.sin(yaw) };
    const move = {
      x: forward.x * forwardAmount + right.x * strafeAmount,
      z: forward.z * forwardAmount + right.z * strafeAmount,
    };
    const hasMovement = Math.hypot(move.x, move.z) > 0.01;
    const sequence = ++this.sequence;
    if (hasMovement) this.inputTrack.current.lastMoveSequence = sequence;
    let buttons = this.firing || this.padFiring ? INPUT_BUTTON.FIRE : 0;
    if (this.keys.has("ShiftLeft") || this.keys.has("ShiftRight")) {
      buttons |= INPUT_BUTTON.SPRINT;
    }
    if (this.pendingReload) {
      buttons |= INPUT_BUTTON.RELOAD;
      this.pendingReload = false;
    }
    // 跳跃改由服务端权威积分：按住 Space 时上送 JUMP 位，服务端做边沿检测。
    if (this.keys.has("Space")) buttons |= INPUT_BUTTON.JUMP;
    const event: ClientEvent = {
      type: "input",
      sequence,
      clientTimeMs: Date.now(),
      move,
      yaw: this.look.current.yaw,
      pitch: this.look.current.pitch,
      buttons,
    };
    this.sendShaped(this.channel, event);
  }

  /** 测试模式：请求把本地玩家切换为 Boss / 守卫（服务端仅非生产环境接受）。 */
  requestDebugRole(role: "boss" | "guard"): void {
    if (!this.ready || !this.channel || !this.testMode) return;
    const event: ClientEvent = { type: "debug_set_role", role };
    this.channel.emit("client_event", JSON.stringify(event), { reliable: true });
  }

  private sendSelectWeapon(weapon: "pistol" | "smg" | "rifle"): void {
    if (!this.ready || !this.channel) return;
    const event: ClientEvent = { type: "select_weapon", weapon };
    this.channel.emit("client_event", JSON.stringify(event));
  }

  private sendSkill(skill: "stomp" | "breath" | "missiles"): void {
    if (!this.ready || !this.channel) return;
    const { yaw, pitch } = this.look.current;
    const event: ClientEvent = {
      type: "skill",
      skill,
      clientTimeMs: Date.now(),
      // 喷射方向锁定为当前镜头朝向；践踏忽略方向。
      aim: {
        x: -Math.sin(yaw) * Math.cos(pitch),
        y: Math.sin(pitch),
        z: -Math.cos(yaw) * Math.cos(pitch),
      },
    };
    this.channel.emit("client_event", JSON.stringify(event), { reliable: true });
  }

  private sendInteract(action: "ammo" | "pickup", targetId: string): void {
    if (!this.ready || !this.channel) return;
    const event: ClientEvent = { type: "interact", action, targetId };
    this.channel.emit("client_event", JSON.stringify(event), { reliable: true });
  }

  private scheduleReconnect(delayMs: number, message: string): void {
    if (this.disposed || this.retryHandle !== null) return;
    this.ready = false;
    this.callbacks.onStatus("reconnecting", message);
    this.retryHandle = window.setTimeout(() => {
      this.retryHandle = null;
      const previous = this.channel;
      this.channel = null;
      this.closeChannel(previous);
      this.connect();
    }, delayMs);
  }

  /**
   * geckos 通道在握手未完成时内部对象可能为空，close() 会抛异常；
   * 重连流程不能被这个异常打断，否则会永远停在「重连中」。
   */
  private closeChannel(channel: ClientChannel | null): void {
    try {
      channel?.close();
    } catch {
      // 通道本就不可用，忽略
    }
  }

  private isCurrent(channel: ClientChannel): boolean {
    return !this.disposed && this.channel === channel;
  }

  private restore(key: string): string | null {
    return sessionStorage.getItem(`${STORAGE_PREFIX}.${key}`);
  }

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    if (this.isMovementKey(event.code)) {
      this.keys.add(event.code);
      event.preventDefault();
      return;
    }
    if (event.repeat) return;
    switch (event.code) {
      case "KeyR":
        if (this.localRole === "boss") this.sendSkill("missiles");
        else this.pendingReload = true;
        event.preventDefault();
        break;
      case "Digit1":
        this.sendSelectWeapon("pistol");
        break;
      case "Digit2":
        this.sendSelectWeapon("smg");
        break;
      case "Digit3":
        this.sendSelectWeapon("rifle");
        break;
      case "KeyQ":
        this.sendSkill("stomp");
        break;
      case "KeyF":
        this.sendSkill("breath");
        break;
      case "KeyT":
        if (this.testMode) {
          this.requestDebugRole(this.localRole === "boss" ? "guard" : "boss");
          event.preventDefault();
        }
        break;
      case "KeyE": {
        const target = findInteractable(this.position.current);
        if (target) {
          this.sendInteract(target.action, target.targetId);
          event.preventDefault();
        }
        break;
      }
      default:
        break;
    }
  };

  private readonly onKeyUp = (event: KeyboardEvent): void => {
    if (this.isMovementKey(event.code)) {
      this.keys.delete(event.code);
      event.preventDefault();
    }
  };

  private readonly onBlur = (): void => {
    this.keys.clear();
    this.firing = false;
    this.mouseDown = false;
    this.touchMove.x = 0;
    this.touchMove.z = 0;
  };

  private readonly onMouseDown = (event: MouseEvent): void => {
    const canvas = event.target;
    if (!(canvas instanceof HTMLCanvasElement)) return;
    if (event.button === 2) {
      // 右键 ADS：切换瞄准状态 + 请求锁定
      this.mouseAds = true;
      this.look.current.ads = true;
      this.requestLock(canvas);
      event.preventDefault();
      return;
    }
    if (event.button !== 0) return;
    this.mouseDown = true;
    // 已锁定或已降级为拖拽视角时立即开火；否则先申请锁定（下一击再开火）。
    if (document.pointerLockElement === canvas || this.dragLook) {
      this.firing = true;
      return;
    }
    this.requestLock(canvas);
  };

  /**
   * 申请指针锁定。requestPointerLock 返回 Promise 时，失败必须捕获并降级为
   * 拖拽视角，否则点击只会反复申请锁定、永远不进入开火分支。
   */
  private readonly requestLock = (canvas: HTMLCanvasElement): void => {
    if (document.pointerLockElement === canvas) return;
    try {
      const result = canvas.requestPointerLock() as unknown as Promise<void> | undefined;
      if (result && typeof result.catch === "function") {
        void result.catch(() => {
          this.dragLook = true;
        });
      }
    } catch {
      this.dragLook = true;
      return;
    }
    // 某些内嵌 WebView 既不 resolve 也不触发 pointerlockerror，给一个短超时兜底
    window.setTimeout(() => {
      if (document.pointerLockElement !== canvas) this.dragLook = true;
    }, 450);
  };

  private readonly onMouseUp = (event: MouseEvent): void => {
    if (event.button === 0) {
      this.firing = false;
      this.mouseDown = false;
    }
    if (event.button === 2) {
      this.mouseAds = false;
      this.look.current.ads = this.padAds;
    }
  };

  private readonly onMouseMove = (event: MouseEvent): void => {
    // 进入/退出指针锁定后的第一个 movement 事件在部分浏览器会给出异常大值，
    // 直接丢弃一跳，避免视角瞬间甩飞。
    if (this.skipLookEvents > 0) {
      this.skipLookEvents -= 1;
      return;
    }
    const locked = document.pointerLockElement instanceof HTMLCanvasElement;
    // 指针锁定不可用时（内嵌 iframe / 权限被拒），按住左键拖拽也能转视角
    if (!locked && !(this.dragLook && this.mouseDown)) return;
    this.applyLookDelta(event.movementX, event.movementY);
  };

  private readonly onPointerLockChange = (): void => {
    if (!(document.pointerLockElement instanceof HTMLCanvasElement)) {
      this.firing = false;
      this.mouseDown = false;
      this.look.current.ads = this.padAds;
    } else {
      this.skipLookEvents = 1;
    }
  };

  private readonly onPointerLockError = (): void => {
    // 锁定失败后永久退化为拖拽视角，避免玩家完全无法转视角
    this.dragLook = true;
  };

  /**
   * geckos.io 在 WebRTC 不可用时会以未处理的 Promise rejection 抛出
   * "RTCPc is not a constructor"。这里拦截并转成可读状态，避免控制台红错。
   */
  private readonly onUnhandledRejection = (event: PromiseRejectionEvent): void => {
    const reason = event.reason as { message?: string } | string | undefined;
    const message =
      typeof reason === "string" ? reason : (reason?.message ?? "");
    // 连接关闭后 geckos 仍会轮询 ICE 候选，这类报错是良性噪音
    if (/signalingState is 'closed'|Cannot add ICE candidate/i.test(message)) {
      event.preventDefault();
      return;
    }
    // 只有 WebRTC 构造器缺失才是真正的环境不支持
    if (!/is not a constructor|may not be created in detached documents/i.test(message)) {
      return;
    }
    event.preventDefault();
    this.ready = false;
    console.warn("[boomtown] WebRTC connect failed", {
      message,
      rtc: typeof (window as unknown as { RTCPeerConnection?: unknown }).RTCPeerConnection,
      secureContext: window.isSecureContext,
      userAgent: navigator.userAgent,
      href: window.location.href,
    });
    this.callbacks.onStatus(
      "error",
      "WebRTC 连接初始化失败：当前浏览器移除了 WebRTC 接口，请关闭隐私拦截类扩展后重试",
    );
  };

  /** 手柄轮询：左摇杆移动、右摇杆视角、RT 开火、LT 瞄准、X 换弹、A 跳跃。 */
  private readonly pollGamepad = (): void => {
    if (this.disposed) return;
    this.padHandle = window.requestAnimationFrame(this.pollGamepad);
    const nav = navigator as Navigator & {
      getGamepads?: () => Array<Gamepad | null>;
    };
    const pads = nav.getGamepads ? nav.getGamepads() : [];
    const pad = pads.find(
      (candidate): candidate is Gamepad =>
        !!candidate && candidate.connected && candidate.axes.length >= 4,
    );
    if (!pad) {
      this.padMove.x = 0;
      this.padMove.z = 0;
      this.padFiring = false;
      if (this.padAds) {
        this.padAds = false;
        this.look.current.ads = this.mouseAds;
      }
      return;
    }
    // 径向死区 + 二次响应：摇杆回中不准/漂移时不会让镜头自己缓慢转动。
    const stick = (value: number | undefined): number => {
      if (typeof value !== "number" || !Number.isFinite(value)) return 0;
      const magnitude = Math.abs(value);
      if (magnitude < 0.22) return 0;
      const normalized = (magnitude - 0.22) / 0.78;
      return Math.sign(value) * normalized * normalized;
    };
    this.padMove.x = stick(pad.axes[0]);
    this.padMove.z = -stick(pad.axes[1]);
    // 只有标准映射的手柄才吃右摇杆视角：方向盘/踏板等设备也可能有 4 个轴，
    // 直接读 axes[2]/[3] 会让镜头自己缓慢漂移。
    const lookX = pad.mapping === "standard" ? stick(pad.axes[2]) : 0;
    const lookY = pad.mapping === "standard" ? stick(pad.axes[3]) : 0;
    if (lookX !== 0 || lookY !== 0) this.applyLookDelta(lookX * 13, lookY * 13);
    this.padFiring = (pad.buttons[7]?.value ?? 0) > 0.4;
    this.padAds = (pad.buttons[6]?.value ?? 0) > 0.4;
    this.look.current.ads = this.mouseAds || this.padAds;
    if (pad.buttons[2]?.pressed) this.pendingReload = true;
    const jump = !!pad.buttons[0]?.pressed;
    if (jump && !this.padJumpPrev) this.requestJump();
    this.padJumpPrev = jump;
  };

  private isMovementKey(code: string): boolean {
    return [
      "KeyW",
      "KeyA",
      "KeyS",
      "KeyD",
      "Space",
      "ShiftLeft",
      "ShiftRight",
    ].includes(code);
  }
}
