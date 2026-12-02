import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  ClientEventSchema,
  ErrorEventSchema,
  ServerEventSchema,
  type ServerEvent,
} from "@boomtown/shared";
import { PermanentRoom } from "./room.js";
import type { ActorManager } from "./actor-manager.js";
import type { ChannelLike } from "./server.js";

export interface Connection {
  channel: ChannelLike;
  playerId: string;
  reconnectToken: string;
  joinedAtMs: number;
}

/**
 * 测试指令开关：本地开发默认开放，生产环境必须显式设置 BOOMTOWN_TEST=1 才开放。
 * 角色切换等调试能力只用于联调，不进入正式对局逻辑。
 */
const TEST_MODE_ENABLED =
  process.env.BOOMTOWN_TEST === "1" || process.env.NODE_ENV !== "production";

/**
 * 把 geckos.io channel 和房间席位关联起来。
 * 匿名会话以服务端签发的 reconnectToken 恢复身份；sessionToken 只标识登录会话。
 */
export class ConnectionManager {
  private readonly connections = new Map<string, Connection>();
  private readonly channels = new Map<string, string>(); // channelId → playerId

  getByChannel(channelId: string): Connection | undefined {
    const playerId = this.channels.get(channelId);
    return playerId ? this.connections.get(playerId) : undefined;
  }

  getByPlayer(playerId: string): Connection | undefined {
    return this.connections.get(playerId);
  }

  getOrCreate(channelId: string): Connection | undefined {
    return this.getByChannel(channelId);
  }

  register(channel: ChannelLike, playerId: string, reconnectToken: string, nowMs: number): Connection {
    const existing = this.connections.get(playerId);
    if (existing) {
      // 同一 playerId 再次加入：旧 channel 关闭，新 channel 接管
      const oldConnectionId = [...this.channels.entries()].find(
        ([, pid]) => pid === playerId,
      )?.[0];
      if (oldConnectionId) this.channels.delete(oldConnectionId);
      existing.channel.close().then(() => {}, () => undefined);
    }

    const connection: Connection = {
      channel,
      playerId,
      reconnectToken,
      joinedAtMs: nowMs,
    };
    this.connections.set(playerId, connection);
    this.channels.set(channel.id as string, playerId);
    return connection;
  }

  unregisterByChannel(channelId: string): string | null {
    const playerId = this.channels.get(channelId);
    if (!playerId) return null;
    this.channels.delete(channelId);
    return playerId;
  }

  hasPlayer(playerId: string): boolean {
    return this.connections.has(playerId);
  }

  removePlayer(playerId: string): void {
    this.connections.delete(playerId);
    for (const [channelId, connectedPlayerId] of this.channels) {
      if (connectedPlayerId === playerId) this.channels.delete(channelId);
    }
  }

  forEach(fn: (conn: Connection) => void): void {
    for (const conn of this.connections.values()) fn(conn);
  }

  broadcast(event: ServerEvent): void {
    const json = JSON.stringify(event);
    for (const conn of this.connections.values()) {
      try {
        conn.channel.emit("server_event", json);
      } catch {
        // 连接已关闭，忽略
      }
    }
  }
}

/**
 * 消息分派器：把 channel 上来的 JSON → ClientEvent → 房间操作 → ServerEvent 队列。
 */
export class Dispatcher {
  private readonly room: PermanentRoom;
  private readonly connections: ConnectionManager;
  private readonly actors: ActorManager;

  constructor(room: PermanentRoom, connections: ConnectionManager, actors: ActorManager) {
    this.room = room;
    this.connections = connections;
    this.actors = actors;
  }

  /** 解析并分派一条原始 JSON 消息，区分直接回复与房间广播。 */
  dispatch(
    channelId: string,
    rawMessage: string,
    nowMs: number,
  ): { replies: ServerEvent[]; broadcast: ServerEvent[] } {
    const connection = this.connections.getByChannel(channelId);
    if (!connection) return { replies: [], broadcast: [] };

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawMessage);
    } catch {
      return {
        replies: [this.error("invalid_message", "JSON parse failed")],
        broadcast: [],
      };
    }

    const parsedEvent = ClientEventSchema.safeParse(parsed);
    if (!parsedEvent.success) {
      return {
        replies: [
          this.error(
            "invalid_message",
            parsedEvent.error.issues[0]?.message ?? "validation failed",
          ),
        ],
        broadcast: [],
      };
    }
    const event = parsedEvent.data;

    const replies: ServerEvent[] = [];
    const broadcast: ServerEvent[] = [];
    switch (event.type) {
      case "input":
        this.actors.applyInput(connection.playerId, event, nowMs);
        break;
      case "select_weapon":
        if (!this.actors.selectWeapon(connection.playerId, event.weapon, nowMs)) {
          replies.push(this.error("forbidden", "weapon unavailable"));
        }
        break;
      case "skill": {
        const started = this.actors.applySkill(
          connection.playerId,
          event,
          this.room.getSnapshot(),
          nowMs,
        );
        if (started) broadcast.push(started);
        else replies.push(this.error("forbidden", "skill unavailable"));
        break;
      }
      case "interact": {
        broadcast.push(
          this.actors.handleInteract(connection.playerId, event, nowMs),
        );
        break;
      }
      case "ping":
        replies.push({
          type: "pong",
          clientTimeMs: event.clientTimeMs,
          serverTimeMs: nowMs,
        });
        break;
      case "leave":
        if (this.room.leave(connection.playerId, nowMs)) {
          this.connections.removePlayer(connection.playerId);
          broadcast.push(...this.room.drainEvents());
        }
        break;
      case "debug_set_role": {
        if (!TEST_MODE_ENABLED) {
          replies.push(this.error("forbidden", "test mode disabled"));
          break;
        }
        if (this.room.debugSetRole(connection.playerId, event.role, nowMs)) {
          broadcast.push(...this.room.drainEvents());
        } else {
          replies.push(this.error("forbidden", "role switch unavailable"));
        }
        break;
      }
      case "join":
        break; // join 在 handleJoin 层处理，这里不应再收到
    }
    return { replies, broadcast };
  }

  /** 处理新 channel 的 join/reconnect。返回需要发给该 channel 的事件。 */
  handleJoin(
    channel: ChannelLike,
    rawMessage: string,
    nowMs: number,
  ): { welcome: ServerEvent | null; broadcast: ServerEvent[] } {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawMessage);
    } catch {
      return { welcome: this.error("invalid_message", "JSON parse failed"), broadcast: [] };
    }

    const parsedEvent = ClientEventSchema.safeParse(parsed);
    if (!parsedEvent.success || parsedEvent.data.type !== "join") {
      return { welcome: this.error("invalid_message", "expected join event"), broadcast: [] };
    }
    const event = parsedEvent.data;

    const existingConnection = this.connections.getByPlayer(event.playerId);

    if (event.reconnectToken) {
      if (!existingConnection) {
        return { welcome: this.error("reconnect_expired", "session expired"), broadcast: [] };
      }
      if (existingConnection.reconnectToken !== event.reconnectToken) {
        return { welcome: this.error("forbidden", "invalid reconnect token"), broadcast: [] };
      }

      const result = this.room.reconnect(event.playerId, nowMs);
      if (!result) {
        return { welcome: this.error("reconnect_expired", "session expired"), broadcast: [] };
      }
      const reconnectToken = this.generateReconnectToken(event.playerId);
      this.connections.register(channel, event.playerId, reconnectToken, nowMs);

      const roomSnapshot = this.room.getSnapshot();
      return {
        welcome: {
          type: "welcome",
          protocolVersion: event.protocolVersion,
          playerId: event.playerId,
          reconnectToken,
          serverTimeMs: nowMs,
          room: roomSnapshot,
        },
        broadcast: this.room.drainEvents(),
      };
    }

    // 新加入路径
    const joinResult = this.room.join(event.playerId, nowMs);
    if (!joinResult.accepted) {
      return { welcome: this.error(joinResult.reason, joinResult.reason), broadcast: [] };
    }
    const reconnectToken = this.generateReconnectToken(event.playerId);
    this.connections.register(channel, event.playerId, reconnectToken, nowMs);

    const roomSnapshot = this.room.getSnapshot();
    return {
      welcome: {
        type: "welcome",
        protocolVersion: event.protocolVersion,
        playerId: event.playerId,
        reconnectToken,
        serverTimeMs: nowMs,
        room: roomSnapshot,
      },
      broadcast: this.room.drainEvents(),
    };
  }

  /** channel 断开 → 房间标记断线 + 广播 player_disconnected。 */
  handleDisconnect(channelId: string, nowMs: number): ServerEvent[] {
    const playerId = this.connections.unregisterByChannel(channelId);
    if (!playerId) return [];
    const result = this.room.disconnect(playerId, nowMs);
    if (!result) return [];
    return this.room.drainEvents();
  }

  getRoom(): PermanentRoom {
    return this.room;
  }

  getConnections(): ConnectionManager {
    return this.connections;
  }

  private generateReconnectToken(playerId: string): string {
    return `${playerId}:${randomUUID()}`;
  }

  private error(
    code: z.infer<typeof ErrorEventSchema>["code"],
    message: string,
  ): ServerEvent {
    return { type: "error", code, message };
  }
}
