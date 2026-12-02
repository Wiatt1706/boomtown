"use client";

/**
 * 弱网模拟与网络遥测（W10-01）。
 *
 * WebRTC DataChannel 走 UDP，CDP 的 Network.emulateNetworkConditions 只作用于
 * HTTP/WebSocket，无法给 geckos 注入延迟与丢包。因此在客户端做等价模拟：
 *   - 下行：收到快照后延迟交付，按概率丢弃；到达顺序与丢失特征与真实弱网一致。
 *   - 上行：input 事件延迟发出，按概率丢弃；服务端看到的输入流同样有缺口。
 *
 * URL 参数：?net=150（单程 150ms）、?net=150,5（单程 150ms + 5% 丢包）、
 *          ?net=latency:120,loss:5,jitter:20（键值写法）。单程延迟，RTT ≈ 2×。
 *
 * 遥测不改变默认行为：未带 ?net 时只做统计（30Hz 输入、15Hz 快照、乱序丢弃）。
 */

export interface NetConditions {
  enabled: boolean;
  /** 单程延迟（毫秒），RTT ≈ 2 × latencyMs */
  latencyMs: number;
  /** 单程抖动上限（毫秒），实际延迟在 [latency, latency + jitter] 均匀分布 */
  jitterMs: number;
  /** 丢包百分比（0~50），作用于 input 与 snapshot */
  lossPct: number;
}

export interface NetRuntimeStats {
  conditions: NetConditions;
  /** 上行 input 流 */
  input: { sent: number; dropped: number; sentPerSec: number };
  /** 注入前原始到达的快照流（用于区分链路问题与注入实现问题） */
  raw: {
    perSec: number;
    intervalP50Ms: number | null;
    intervalMaxMs: number | null;
    /** 相邻快照的服务端 tick 间隔中位数；正常应为 2（30Hz tick / 15Hz 快照） */
    tickGapP50: number | null;
  };
  /** 注入延迟的实际滞后（应为 0 附近；持续偏大说明定时器被节流） */
  delayLagMs: { p50: number | null; p95: number | null; maxMs: number | null; samples: number };
  /** 下行快照流 */
  snapshot: {
    received: number;
    dropped: number;
    stale: number;
    receivedPerSec: number;
    intervalP50Ms: number | null;
    intervalP95Ms: number | null;
    intervalMaxMs: number | null;
    tickGapMax: number;
  };
  /** 服务端实际应用的输入序列（来自自己 Actor 的 sequence 字段） */
  serverInput: {
    appliedPerSec: number | null;
    appliedGapMax: number;
    appliedLoss: number;
  };
  /** ping/pong 往返（仅弱网模拟开启时发 ping） */
  rtt: { samples: number; p50Ms: number | null; p95Ms: number | null; lastMs: number | null };
  windowMs: number;
}

const DEFAULT_WINDOW_MS = 3000;

function clampNumber(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/** 解析 ?net=150 / ?net=150,5 / ?net=latency:120,loss:5,jitter:20。 */
export function parseNetConditions(search: string): NetConditions {
  const raw = new URLSearchParams(search).get("net");
  const conditions: NetConditions = {
    enabled: false,
    latencyMs: 0,
    jitterMs: 0,
    lossPct: 0,
  };
  if (!raw) return conditions;

  const parts = raw.split(",").map((part) => part.trim()).filter(Boolean);
  const positional: number[] = [];
  for (const part of parts) {
    const [key, value] = part.split(":");
    if (value === undefined) {
      const numeric = Number(key);
      if (Number.isFinite(numeric)) positional.push(numeric);
      continue;
    }
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) continue;
    if (key === "latency") conditions.latencyMs = numeric;
    else if (key === "loss") conditions.lossPct = numeric;
    else if (key === "jitter") conditions.jitterMs = numeric;
  }
  if (positional.length > 0) conditions.latencyMs = positional[0] ?? 0;
  if (positional.length > 1) conditions.lossPct = positional[1] ?? 0;
  if (positional.length > 2) conditions.jitterMs = positional[2] ?? 0;

  conditions.latencyMs = clampNumber(conditions.latencyMs, 0, 1000);
  conditions.lossPct = clampNumber(conditions.lossPct, 0, 50);
  conditions.jitterMs = clampNumber(conditions.jitterMs, 0, 500);
  conditions.enabled = conditions.latencyMs > 0 || conditions.lossPct > 0;
  return conditions;
}

export function readNetConditions(search?: string): NetConditions {
  if (typeof window === "undefined") {
    return { enabled: false, latencyMs: 0, jitterMs: 0, lossPct: 0 };
  }
  return parseNetConditions(search ?? window.location.search);
}

export function percentile(sortedAsc: readonly number[], ratio: number): number | null {
  if (sortedAsc.length === 0) return null;
  const index = Math.min(
    sortedAsc.length - 1,
    Math.max(0, Math.round((sortedAsc.length - 1) * ratio)),
  );
  return sortedAsc[index] ?? null;
}

function round(value: number | null): number | null {
  return value === null ? null : Math.round(value * 10) / 10;
}

/**
 * 采样式网络遥测 + 弱网注入。所有时间戳都用 performance.now()，
 * 避免系统时钟跳变影响速率统计。
 */
export class NetworkTelemetry {
  readonly conditions: NetConditions;
  private readonly random: () => number;
  private readonly windowMs = DEFAULT_WINDOW_MS;

  private inputSent = 0;
  private inputDropped = 0;
  private snapshotReceived = 0;
  private snapshotDropped = 0;
  private staleDropped = 0;

  private readonly sentAt: number[] = [];
  private readonly snapshotAt: number[] = [];
  private readonly rawSnapshotAt: number[] = [];
  private readonly tickGaps: number[] = [];
  private readonly delayLagSamples: number[] = [];
  private readonly rttSamples: number[] = [];
  private readonly seqSamples: Array<{ at: number; seq: number }> = [];

  private lastServerTimeMs = 0;
  private lastTick = -1;
  private tickGapMax = 0;
  private appliedGapMax = 0;
  private appliedLoss = 0;

  constructor(conditions: NetConditions, random: () => number = Math.random) {
    this.conditions = conditions;
    this.random = random;
  }

  /** 按概率丢弃一个包（input / snapshot 共用同一丢包率）。 */
  shouldDrop(): boolean {
    return this.conditions.lossPct > 0 && this.random() * 100 < this.conditions.lossPct;
  }

  /** 单程延迟（含抖动）。 */
  delayMs(): number {
    const base = this.conditions.latencyMs;
    if (base <= 0) return 0;
    const jitter = this.conditions.jitterMs > 0 ? this.random() * this.conditions.jitterMs : 0;
    return base + jitter;
  }

  recordInput(dropped: boolean): void {
    const now = performance.now();
    this.inputSent += 1;
    this.sentAt.push(now);
    if (dropped) this.inputDropped += 1;
    this.trim();
  }

  recordSnapshot(event: {
    serverTimeMs: number;
    tick: number;
    ownSequence: number | null;
  }): { stale: boolean; receivedAt: number } {
    const now = performance.now();
    const stale = this.lastServerTimeMs > 0 && event.serverTimeMs <= this.lastServerTimeMs;
    this.snapshotReceived += 1;
    this.snapshotAt.push(now);
    if (stale) this.staleDropped += 1;
    else this.lastServerTimeMs = event.serverTimeMs;

    if (this.lastTick >= 0 && event.tick > this.lastTick) {
      const gap = event.tick - this.lastTick;
      this.tickGapMax = Math.max(this.tickGapMax, gap);
      this.tickGaps.push(gap);
      if (this.tickGaps.length > 600) this.tickGaps.splice(0, this.tickGaps.length - 600);
    }
    if (event.tick > this.lastTick) this.lastTick = event.tick;

    if (event.ownSequence !== null) {
      const previous = this.seqSamples[this.seqSamples.length - 1];
      if (previous && event.ownSequence < previous.seq) {
        // 重连后服务端输入序号归零，旧样本会让速率算成负数，直接换一段序列。
        this.seqSamples.length = 0;
      } else if (previous && event.ownSequence > previous.seq) {
        const step = event.ownSequence - previous.seq;
        if (step > 1) {
          this.appliedGapMax = Math.max(this.appliedGapMax, step);
          this.appliedLoss += step - 1;
        }
      }
      this.seqSamples.push({ at: now, seq: event.ownSequence });
    }
    this.trim();
    return { stale, receivedAt: now };
  }

  recordSnapshotDrop(): void {
    this.snapshotDropped += 1;
  }

  /** 原始到达（注入前），用来区分「链路本身」与「注入延迟的实现」。 */
  recordRawSnapshot(): void {
    this.rawSnapshotAt.push(performance.now());
    this.trim();
  }

  /** 延迟交付的实际滞后：实际触发时间 - 计划触发时间。 */
  recordDelayLag(ms: number): void {
    this.delayLagSamples.push(ms);
    if (this.delayLagSamples.length > 600) {
      this.delayLagSamples.splice(0, this.delayLagSamples.length - 600);
    }
  }

  recordRtt(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) return;
    this.rttSamples.push(ms);
    if (this.rttSamples.length > 600) this.rttSamples.splice(0, this.rttSamples.length - 600);
  }

  stats(): NetRuntimeStats {
    this.trim();
    const now = performance.now();

    const intervals = this.intervals(this.snapshotAt);
    const rttSorted = [...this.rttSamples].sort((a, b) => a - b);
    const applied = this.appliedPerSec(now);
    const rawIntervals = this.intervals(this.rawSnapshotAt);
    const lagSorted = [...this.delayLagSamples].sort((a, b) => a - b);

    return {
      conditions: { ...this.conditions },
      input: {
        sent: this.inputSent,
        dropped: this.inputDropped,
        sentPerSec: ratePerSec(this.sentAt),
      },
      raw: {
        perSec: ratePerSec(this.rawSnapshotAt),
        intervalP50Ms: round(percentile(rawIntervals, 0.5)),
        intervalMaxMs: round(rawIntervals.at(-1) ?? null),
        tickGapP50: percentile([...this.tickGaps].sort((a, b) => a - b), 0.5),
      },
      delayLagMs: {
        p50: round(percentile(lagSorted, 0.5)),
        p95: round(percentile(lagSorted, 0.95)),
        maxMs: round(lagSorted.at(-1) ?? null),
        samples: lagSorted.length,
      },
      snapshot: {
        received: this.snapshotReceived,
        dropped: this.snapshotDropped,
        stale: this.staleDropped,
        receivedPerSec: ratePerSec(this.snapshotAt),
        intervalP50Ms: round(percentile(intervals, 0.5)),
        intervalP95Ms: round(percentile(intervals, 0.95)),
        intervalMaxMs: round(intervals.at(-1) ?? null),
        tickGapMax: this.tickGapMax,
      },
      serverInput: {
        appliedPerSec: applied,
        appliedGapMax: this.appliedGapMax,
        appliedLoss: this.appliedLoss,
      },
      rtt: {
        samples: this.rttSamples.length,
        p50Ms: round(percentile(rttSorted, 0.5)),
        p95Ms: round(percentile(rttSorted, 0.95)),
        lastMs: round(this.rttSamples.at(-1) ?? null),
      },
      windowMs: this.windowMs,
    };
  }

  reset(): void {
    this.inputSent = 0;
    this.inputDropped = 0;
    this.snapshotReceived = 0;
    this.snapshotDropped = 0;
    this.staleDropped = 0;
    this.sentAt.length = 0;
    this.snapshotAt.length = 0;
    this.rawSnapshotAt.length = 0;
    this.tickGaps.length = 0;
    this.delayLagSamples.length = 0;
    this.rttSamples.length = 0;
    this.seqSamples.length = 0;
    this.lastServerTimeMs = 0;
    this.lastTick = -1;
    this.tickGapMax = 0;
    this.appliedGapMax = 0;
    this.appliedLoss = 0;
  }

  private appliedPerSec(nowMs: number): number | null {
    if (this.seqSamples.length < 2) return null;
    const first = this.seqSamples[0];
    const last = this.seqSamples[this.seqSamples.length - 1];
    if (!first || !last) return null;
    const spanMs = last.at - first.at;
    if (spanMs <= 0) return null;
    // 快照本身会被丢弃，用首末序列差 / 首末时间差还原服务端真实应用速率。
    const rate = ((last.seq - first.seq) * 1000) / spanMs;
    const cutoff = nowMs - this.windowMs;
    if (last.at < cutoff) return null;
    return Math.round(rate * 10) / 10;
  }

  private intervals(timestamps: readonly number[]): number[] {
    const result: number[] = [];
    for (let index = 1; index < timestamps.length; index += 1) {
      const current = timestamps[index];
      const previous = timestamps[index - 1];
      if (current === undefined || previous === undefined) continue;
      result.push(current - previous);
    }
    result.sort((a, b) => a - b);
    return result;
  }

  private trim(): void {
    const cutoff = performance.now() - this.windowMs;
    while (this.sentAt.length > 0 && (this.sentAt[0] ?? 0) < cutoff) this.sentAt.shift();
    while (this.snapshotAt.length > 0 && (this.snapshotAt[0] ?? 0) < cutoff) this.snapshotAt.shift();
    while (this.rawSnapshotAt.length > 0 && (this.rawSnapshotAt[0] ?? 0) < cutoff) {
      this.rawSnapshotAt.shift();
    }
    while (this.seqSamples.length > 0 && (this.seqSamples[0]?.at ?? 0) < cutoff) this.seqSamples.shift();
  }
}

/** 用首末时间差还原速率，避免窗口边界和采样起点把速率算偏。 */
function ratePerSec(timestamps: readonly number[]): number {
  if (timestamps.length < 2) return 0;
  const first = timestamps[0];
  const last = timestamps[timestamps.length - 1];
  if (first === undefined || last === undefined) return 0;
  const spanMs = last - first;
  if (spanMs <= 0) return 0;
  return Math.round(((timestamps.length - 1) * 1000 * 10) / spanMs) / 10;
}

/** 页面上的调试句柄，验收脚本用 CDP 直接读 window.__boomtownNet。 */
export interface NetDebugHandle {
  conditions: NetConditions;
  stats(): NetRuntimeStats;
  reset(): void;
}

type NetDebugWindow = { __boomtownNet?: NetDebugHandle };

export function installNetDebug(handle: NetDebugHandle): void {
  if (typeof window === "undefined") return;
  (window as unknown as NetDebugWindow).__boomtownNet = handle;
}

export function clearNetDebug(handle: NetDebugHandle): void {
  if (typeof window === "undefined") return;
  const target = window as unknown as NetDebugWindow;
  if (target.__boomtownNet === handle) delete target.__boomtownNet;
}
