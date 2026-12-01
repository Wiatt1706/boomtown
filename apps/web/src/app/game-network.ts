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

export type ConnectionStatus = "connecting" | "connected" | "reconnecting" | "error";
export type WelcomeEvent = Extract<ServerEvent, { type: "welcome" }>;
export type SnapshotEvent = Extract<ServerEvent, { type: "snapshot" }>;
export type ShotEvent = Extract<ServerEvent, { type: "shot_fired" }>;
export type MonsterAttackEvent = Extract<ServerEvent, { type: "monster_attack" }>;
export type SkillStartedEvent = Extract<ServerEvent, { type: "skill_started" }>;
export type BossPhaseChangedEvent = Extract<ServerEvent, { type: "boss_phase_changed" }>;
export type InteractResolvedEvent = Extract<ServerEvent, { type: "interact_resolved" }>;
export type RoundEndedEvent = Extract<ServerEvent, { type: "round_ended" }>;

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
  onMonsterAttack(event: MonsterAttackEvent): void;
  onSkillStarted(event: SkillStartedEvent): void;
  onBossPhaseChanged(event: BossPhaseChangedEvent): void;
  onInteractResolved(event: InteractResolvedEvent): void;
  onRoundEnded(event: RoundEndedEvent): void;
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

/** geckos.io 浏览器会话；刷新当前标签页时保留身份和重连凭证。 */
export class GameNetwork {
  private readonly callbacks: NetworkCallbacks;
  private readonly look: { current: LookState };
  private readonly position: { current: Vec3 | null };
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
  /** 已发送加入请求的通道，避免 geckos 重复触发 onConnect 时重复 join */
  private joinedChannel: ClientChannel | null = null;

  constructor(
    callbacks: NetworkCallbacks,
    look: { current: LookState },
    position: { current: Vec3 | null },
  ) {
    this.callbacks = callbacks;
    this.look = look;
    this.position = position;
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
    document.addEventListener("pointerlockchange", this.onPointerLockChange);
    this.inputHandle = window.setInterval(() => this.sendInput(), 1000 / PROTOCOL.TICK_RATE);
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
    document.removeEventListener("pointerlockchange", this.onPointerLockChange);
    if (this.inputHandle !== null) window.clearInterval(this.inputHandle);
    if (this.retryHandle !== null) window.clearTimeout(this.retryHandle);
    this.inputHandle = null;
    this.retryHandle = null;
    this.closeChannel(this.channel);
    this.channel = null;
  }

  retry(): void {
    this.scheduleReconnect(0, "正在重新连接");
  }

  private connect(): void {
    if (this.disposed) return;
    this.ready = false;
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

    const channel = geckos({
      url: `${endpoint.protocol}//${endpoint.hostname}`,
      port: endpoint.port ? Number(endpoint.port) : 9208,
    });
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

    switch (event.type) {
      case "welcome":
        this.ready = true;
        this.sequence = 0;
        this.reconnectToken = event.reconnectToken;
        sessionStorage.setItem(`${STORAGE_PREFIX}.reconnectToken`, event.reconnectToken);
        this.callbacks.onStatus("connected", "已连接 · 服务端权威同步");
        this.callbacks.onWelcome(event);
        break;
      case "snapshot":
        this.callbacks.onSnapshot(event);
        break;
      case "shot_fired":
        this.callbacks.onShot(event);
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

  private sendInput(): void {
    if (!this.ready || !this.channel || this.disposed) return;
    const forwardAmount = Number(this.keys.has("KeyW")) - Number(this.keys.has("KeyS"));
    const strafeAmount = Number(this.keys.has("KeyD")) - Number(this.keys.has("KeyA"));
    const yaw = this.look.current.yaw;
    const forward = { x: -Math.sin(yaw), z: -Math.cos(yaw) };
    const right = { x: Math.cos(yaw), z: -Math.sin(yaw) };
    const move = {
      x: forward.x * forwardAmount + right.x * strafeAmount,
      z: forward.z * forwardAmount + right.z * strafeAmount,
    };
    let buttons = this.firing ? INPUT_BUTTON.FIRE : 0;
    if (this.keys.has("ShiftLeft") || this.keys.has("ShiftRight")) {
      buttons |= INPUT_BUTTON.SPRINT;
    }
    if (this.pendingReload) {
      buttons |= INPUT_BUTTON.RELOAD;
      this.pendingReload = false;
    }
    const event: ClientEvent = {
      type: "input",
      sequence: ++this.sequence,
      clientTimeMs: Date.now(),
      move,
      yaw: this.look.current.yaw,
      pitch: this.look.current.pitch,
      buttons,
    };
    this.channel.emit("client_event", JSON.stringify(event));
  }

  private sendSelectWeapon(weapon: "pistol" | "smg" | "rifle"): void {
    if (!this.ready || !this.channel) return;
    const event: ClientEvent = { type: "select_weapon", weapon };
    this.channel.emit("client_event", JSON.stringify(event));
  }

  private sendSkill(skill: "stomp" | "breath"): void {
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
        this.pendingReload = true;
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
  };

  private readonly onMouseDown = (event: MouseEvent): void => {
    const canvas = event.target;
    if (!(canvas instanceof HTMLCanvasElement)) return;
    if (event.button === 2) {
      // 右键 ADS：切换瞄准状态 + 请求锁定
      this.look.current.ads = true;
      if (document.pointerLockElement !== canvas) {
        try {
          void canvas.requestPointerLock();
        } catch {
          // 忽略
        }
      }
      event.preventDefault();
      return;
    }
    if (event.button !== 0) return;
    if (document.pointerLockElement !== canvas) {
      try {
        void canvas.requestPointerLock();
      } catch {
        // 忽略
      }
      return;
    }
    this.firing = true;
  };

  private readonly onMouseUp = (event: MouseEvent): void => {
    if (event.button === 0) this.firing = false;
    if (event.button === 2) this.look.current.ads = false;
  };

  private readonly onMouseMove = (event: MouseEvent): void => {
    if (!(document.pointerLockElement instanceof HTMLCanvasElement)) return;
    const sens = LOOK_SENSITIVITY * (this.look.current.ads ? 0.35 : 1);
    this.look.current.yaw -= event.movementX * sens;
    this.look.current.pitch = Math.max(
      -1.2,
      Math.min(1.2, this.look.current.pitch - event.movementY * sens),
    );
  };

  private readonly onPointerLockChange = (): void => {
    if (!(document.pointerLockElement instanceof HTMLCanvasElement)) {
      this.firing = false;
    }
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
