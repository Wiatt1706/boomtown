import geckos from "@geckos.io/server";
import type { GeckosServer, ServerChannel } from "@geckos.io/server";
import { PROTOCOL } from "@boomtown/shared";
import type { ActorSnapshot, ServerEvent } from "@boomtown/shared";
import { PermanentRoom } from "./room.js";
import { ConnectionManager, Dispatcher } from "./connection-manager.js";
import { ActorManager } from "./actor-manager.js";
import { DEFAULT_COMBAT } from "./content.js";
import type { CombatConfig } from "./content.js";

/** 生产与测试共用的最小 channel 接口：GameServer 只依赖这些能力。 */
export interface ChannelLike {
  id: unknown; // geckos 类型为 ChannelId（string | number | undefined）
  emit(eventName: string, data?: unknown): void;
  close(): Promise<void>;
  onDisconnect(cb: (state: string) => void): void;
  join(roomId: string): void;
}

/**
 * 快照量化（只作用于传输层，不影响服务端模拟精度）：
 * 位置/速度保留 1cm、朝向保留 0.001rad。15Hz 高频字段的字符串长度
 * 从十几位小数降到 3~5 位，单帧 JSON 体积约减少两成。
 */
const quantize = (value: number, scale: number): number =>
  Math.round(value * scale) / scale;

function quantizeActors(actors: ActorSnapshot[]): ActorSnapshot[] {
  return actors.map((actor) => ({
    ...actor,
    position: {
      x: quantize(actor.position.x, 100),
      y: quantize(actor.position.y, 100),
      z: quantize(actor.position.z, 100),
    },
    velocity: {
      x: quantize(actor.velocity.x, 100),
      y: quantize(actor.velocity.y, 100),
      z: quantize(actor.velocity.z, 100),
    },
    yaw: quantize(actor.yaw, 1000),
    pitch: quantize(actor.pitch, 1000),
  }));
}

/**
 * 把 geckos.io /ws 和房间状态机绑在一起的入口类。
 * start() 启动 tick / 快照循环；stop() 清理全部连接。
 * 测试可以不绑定网络，直接通过 handleJoinChannel / tickNow / handleDisconnectChannel 驱动。
 */
export class GameServer {
  private readonly room: PermanentRoom;
  private readonly connections: ConnectionManager;
  private readonly actors: ActorManager;
  private readonly dispatcher: Dispatcher;

  private io: GeckosServer | null = null;
  private tickHandle: ReturnType<typeof setInterval> | null = null;
  private snapshotHandle: ReturnType<typeof setInterval> | null = null;
  private tick = 0;

  constructor(
    private readonly now: () => number = () => Date.now(),
    combat: CombatConfig = DEFAULT_COMBAT,
  ) {
    this.room = new PermanentRoom();
    this.connections = new ConnectionManager();
    this.actors = new ActorManager(combat);
    this.dispatcher = new Dispatcher(this.room, this.connections, this.actors);
  }

  getRoom(): PermanentRoom {
    return this.room;
  }

  getConnections(): ConnectionManager {
    return this.connections;
  }

  getActors(): ActorManager {
    return this.actors;
  }

  bind(port: number): void {
    this.io = geckos();
    this.io.listen(port);
    this.io.onConnection((channel) => this.onChannelConnect(channel));
  }

  start(): void {
    const tickIntervalMs = 1000 / PROTOCOL.TICK_RATE;
    const snapshotIntervalMs = 1000 / PROTOCOL.SNAPSHOT_RATE;
    // 单次最多补跑 4 tick：CPU 抖动时追上墙钟，又不会因为长时间挂起而爆发式补帧。
    const maxCatchUpMs = tickIntervalMs * 4;
    let lastAtMs = this.now();
    let accumulatorMs = 0;

    this.tickHandle = setInterval(() => {
      const nowMs = this.now();
      accumulatorMs = Math.min(accumulatorMs + (nowMs - lastAtMs), maxCatchUpMs);
      lastAtMs = nowMs;
      // 固定步长补跑：setInterval 被拖慢（CPU 忙/宿主卡顿）时，模拟速度仍等于真实时间。
      // 否则服务端移动比客户端预测慢，松键校正会把角色往回拽。
      while (accumulatorMs >= tickIntervalMs) {
        this.tickNow();
        accumulatorMs -= tickIntervalMs;
      }
    }, tickIntervalMs);
    this.snapshotHandle = setInterval(() => this.broadcastSnapshot(), snapshotIntervalMs);
  }

  stop(): void {
    if (this.tickHandle) clearInterval(this.tickHandle);
    if (this.snapshotHandle) clearInterval(this.snapshotHandle);
    this.tickHandle = null;
    this.snapshotHandle = null;
    this.io = null;
    this.connections.forEach((conn) => conn.channel.close().then(() => {}, () => {}));
  }

  /** 处理 channel 上的 join 事件（测试与生产共用）。 */
  handleJoinChannel(channel: ChannelLike, rawMessage: string): void {
    const { welcome, broadcast } = this.dispatcher.handleJoin(
      channel as never,
      rawMessage,
      this.now(),
    );
    this.actors.sync(this.room.getSnapshot(), broadcast);
    if (welcome) {
      try {
        channel.emit("server_event", JSON.stringify(welcome));
      } catch {
        // channel already closed
      }
    }
    this.broadcastEvents(broadcast);
  }

  /** 处理 channel 上的 client_event（测试与生产共用）。 */
  handleClientEventChannel(channel: ChannelLike, rawMessage: string): void {
    const { replies, broadcast } = this.dispatcher.dispatch(
      String(channel.id),
      rawMessage,
      this.now(),
    );
    this.actors.sync(this.room.getSnapshot(), broadcast);
    for (const reply of replies) {
      try {
        channel.emit("server_event", JSON.stringify(reply));
      } catch {
        // channel closed mid-handle
      }
    }
    this.broadcastEvents(broadcast);
  }

  /** 处理 channel 断线（测试与生产共用）。 */
  handleDisconnectChannel(channel: ChannelLike): void {
    const events = this.dispatcher.handleDisconnect(String(channel.id), this.now());
    this.actors.sync(this.room.getSnapshot(), events);
    this.broadcastEvents(events);
  }

  /** 手动驱动一帧 tick（测试用）。 */
  tickNow(): void {
    this.tick += 1;
    const nowMs = this.now();
    this.room.tick(nowMs);
    const roomEvents = this.room.drainEvents();
    this.actors.sync(this.room.getSnapshot(), roomEvents);

    const outcome = this.actors.tick(this.room.getSnapshot(), nowMs);
    if (outcome.skillHits > 0) this.room.recordSkillHits(outcome.skillHits);
    for (const guardId of outcome.killedGuards) {
      this.room.killGuard(guardId, nowMs);
    }
    if (outcome.bossDefeated) this.room.defeatBoss(nowMs);

    const combatEvents = this.room.drainEvents();
    if (combatEvents.length > 0) {
      this.actors.sync(this.room.getSnapshot(), combatEvents);
    }
    this.broadcastEvents([...roomEvents, ...outcome.events, ...combatEvents]);
  }

  private broadcastSnapshot(): void {
    const event: ServerEvent = {
      type: "snapshot",
      serverTimeMs: this.now(),
      tick: this.tick,
      room: this.room.getSnapshot(),
      actors: quantizeActors(this.actors.getSnapshot()),
      missiles: this.actors.getMissiles().map((missile) => ({
        id: missile.id,
        position: {
          x: quantize(missile.position.x, 100),
          y: quantize(missile.position.y, 100),
          z: quantize(missile.position.z, 100),
        },
      })),
    };
    this.connections.broadcast(event);
  }

  private broadcastEvents(events: ServerEvent[]): void {
    for (const event of events) this.connections.broadcast(event);
  }

  private onChannelConnect(channel: ServerChannel): void {
    channel.on("join", (raw: unknown) => {
      if (typeof raw !== "string") return;
      this.handleJoinChannel(channel, raw);
    });

    channel.on("client_event", (raw: unknown) => {
      if (typeof raw !== "string") return;
      this.handleClientEventChannel(channel, raw);
    });

    channel.onDisconnect(() => {
      this.handleDisconnectChannel(channel);
    });
  }
}
