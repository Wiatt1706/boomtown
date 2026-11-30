"use client";

import geckos from "@geckos.io/client";
import type { ClientChannel } from "@geckos.io/client";
import { INPUT_BUTTON, PROTOCOL, PROTOCOL_VERSION, ServerEventSchema } from "@boomtown/shared";
import type { ClientEvent, ServerEvent } from "@boomtown/shared";

export type ConnectionStatus = "connecting" | "connected" | "reconnecting" | "error";
export type WelcomeEvent = Extract<ServerEvent, { type: "welcome" }>;
export type SnapshotEvent = Extract<ServerEvent, { type: "snapshot" }>;

interface NetworkCallbacks {
  onIdentity(playerId: string): void;
  onWelcome(event: WelcomeEvent): void;
  onSnapshot(event: SnapshotEvent): void;
  onStatus(status: ConnectionStatus, message: string): void;
}

const STORAGE_PREFIX = "boomtown.movement.v1";

/** geckos.io 浏览器会话；刷新当前标签页时保留身份和重连凭证。 */
export class GameNetwork {
  private readonly callbacks: NetworkCallbacks;
  private channel: ClientChannel | null = null;
  private playerId = "";
  private sessionToken = "";
  private reconnectToken: string | null = null;
  private sequence = 0;
  private readonly keys = new Set<string>();
  private inputHandle: number | null = null;
  private retryHandle: number | null = null;
  private ready = false;
  private disposed = false;

  constructor(callbacks: NetworkCallbacks) {
    this.callbacks = callbacks;
  }

  start(): void {
    this.playerId = this.restore("playerId") ?? crypto.randomUUID();
    this.sessionToken = this.restore("sessionToken") ?? crypto.randomUUID();
    this.reconnectToken = this.restore("reconnectToken");
    sessionStorage.setItem(`${STORAGE_PREFIX}.playerId`, this.playerId);
    sessionStorage.setItem(`${STORAGE_PREFIX}.sessionToken`, this.sessionToken);
    this.callbacks.onIdentity(this.playerId);

    window.addEventListener("keydown", this.onKeyDown);
    window.addEventListener("keyup", this.onKeyUp);
    window.addEventListener("blur", this.onBlur);
    this.inputHandle = window.setInterval(() => this.sendInput(), 1000 / PROTOCOL.TICK_RATE);
    this.connect();
  }

  destroy(): void {
    this.disposed = true;
    this.ready = false;
    window.removeEventListener("keydown", this.onKeyDown);
    window.removeEventListener("keyup", this.onKeyUp);
    window.removeEventListener("blur", this.onBlur);
    if (this.inputHandle !== null) window.clearInterval(this.inputHandle);
    if (this.retryHandle !== null) window.clearTimeout(this.retryHandle);
    this.inputHandle = null;
    this.retryHandle = null;
    this.channel?.close();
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
      this.ready = false;
      this.keys.clear();
      this.scheduleReconnect(800, "连接中断，正在恢复席位");
    });
    void channel.onConnect((error) => {
      if (!this.isCurrent(channel)) return;
      if (error) {
        this.scheduleReconnect(1_000, `连接失败：${error.message}`);
        return;
      }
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
      case "error":
        if (event.code === "reconnect_expired") {
          this.ready = false;
          this.reconnectToken = null;
          sessionStorage.removeItem(`${STORAGE_PREFIX}.reconnectToken`);
          this.scheduleReconnect(0, "原席位已过期，正在重新加入");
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
    const move = {
      x: Number(this.keys.has("KeyD")) - Number(this.keys.has("KeyA")),
      z: Number(this.keys.has("KeyS")) - Number(this.keys.has("KeyW")),
    };
    const event: ClientEvent = {
      type: "input",
      sequence: ++this.sequence,
      clientTimeMs: Date.now(),
      move,
      yaw: 0,
      pitch: 0,
      buttons: this.keys.has("ShiftLeft") || this.keys.has("ShiftRight")
        ? INPUT_BUTTON.SPRINT
        : 0,
    };
    this.channel.emit("client_event", JSON.stringify(event));
  }

  private scheduleReconnect(delayMs: number, message: string): void {
    if (this.disposed || this.retryHandle !== null) return;
    this.ready = false;
    this.callbacks.onStatus("reconnecting", message);
    this.retryHandle = window.setTimeout(() => {
      this.retryHandle = null;
      const previous = this.channel;
      this.channel = null;
      previous?.close();
      this.connect();
    }, delayMs);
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
  };

  private isMovementKey(code: string): boolean {
    return ["KeyW", "KeyA", "KeyS", "KeyD", "ShiftLeft", "ShiftRight"].includes(code);
  }
}
