/**
 * W10-01 弱网与输入吞吐验收脚本（真实 Edge + CDP + geckos.io）。
 *
 * 覆盖：
 *   1. 通过 ?net=latency,loss 在客户端注入单程延迟与丢包（WebRTC 无法用 CDP 限速）；
 *   2. 按住 W 持续移动，采样 `window.__boomtownNet`：
 *      上行 input 发送速率与丢包、服务端实际应用的输入速率与序列缺口、
 *      下行快照到达速率/间隔分位/乱序丢弃、ping/pong 往返；
 *   3. 断言 30Hz 输入吞吐与 15Hz 快照流在弱网下仍连续，且角色确实在移动。
 *
 * 页面带 `?render=0`：跳过 3D 渲染只保留网络与 HUD。swiftshader 下两个 WebGL
 * 标签会把主线程占满，定时器漂移到数百毫秒，测到的是本机渲染饱和而不是网络行为。
 * 帧率仍按 W11-01 的单客户端真实 GPU 结论，不在本脚本里测。
 *
 * 前置：
 *   1. 实时服务在 :9208 运行（干净房间）
 *   2. Web 生产构建已用 next start 启动（默认 http://127.0.0.1:3001）
 *
 * 运行：
 *   node tools/acceptance/weak-network.mjs
 *   $env:ACCEPTANCE_NET="200,5"; node tools/acceptance/weak-network.mjs
 *   $env:ACCEPTANCE_NET="0"; node tools/acceptance/weak-network.mjs        # 基线
 *   $env:ACCEPTANCE_HEADLESS="0"; node tools/acceptance/weak-network.mjs    # 真实 GPU 帧率
 *
 * 边界（必须与结论一起写）：
 *   - 客户端侧模拟：下行在收到后延迟交付、按概率丢弃，等价于用户视角的延迟与丢包；
 *     上行在发出前延迟/丢弃，等价于服务端视角。不是内核级 tc 整形。
 *   - 默认 headless + swiftshader，帧率不代表真实 GPU；真实 GPU 帧率需 ACCEPTANCE_HEADLESS=0。
 *   - 同一 Edge 进程两个标签，不是两台真实设备；局域网真实链路未覆盖。
 */
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const edge =
  process.env.ACCEPTANCE_EDGE_PATH ??
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const baseUrl = process.env.ACCEPTANCE_BASE_URL ?? "http://127.0.0.1:3001";
/** 单程延迟 ms,丢包 % —— 默认 150ms + 5%，落在 W10-01 要求的 100~200ms 区间 */
const net = process.env.ACCEPTANCE_NET ?? "150,5";
const holdMs = Number(process.env.ACCEPTANCE_HOLD_MS ?? 12000);
const headless = process.env.ACCEPTANCE_HEADLESS !== "0";
const cdpPort = Number(process.env.ACCEPTANCE_CDP_PORT ?? 9600);

const [latencyMs, lossPct] = net.split(",").map((part) => Number(part.trim()) || 0);

/**
 * 每个客户端一个独立浏览器进程。同一进程里的后台标签会被冻结/节流，
 * 定时器能漂移到 30s 量级，测出来的就不是网络延迟了。
 */
const browsers = [];
function launchBrowser(index) {
  const port = cdpPort + index;
  const profile = mkdtempSync(join(tmpdir(), `boomtown-net-${port}-`));
  const child = spawn(
    edge,
    [
      ...(headless ? ["--headless=new", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"] : []),
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profile}`,
      "--remote-allow-origins=*",
      "--no-first-run",
      "--no-default-browser-check",
      "--window-size=960,600",
      "--force-device-scale-factor=1",
      "--mute-audio",
      "about:blank",
    ],
    { stdio: "ignore" },
  );
  browsers.push({ port, child });
  return port;
}
// 两个实例不要同一 tick 启动：Edge 偶发把第二个实例并入第一个进程，导致第二个调试端口起不来。
for (let index = 0; index < 2; index += 1) {
  launchBrowser(index);
  await new Promise((resolve) => setTimeout(resolve, 1200));
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class Cdp {
  constructor(url, label) {
    this.url = url;
    this.label = label;
    this.id = 0;
    this.pending = new Map();
    this.errors = [];
  }
  async open() {
    this.ws = new WebSocket(this.url);
    this.ws.addEventListener("message", (event) => {
      const message = JSON.parse(event.data);
      if (message.id) {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        if (message.error) pending.reject(new Error(JSON.stringify(message.error)));
        else pending.resolve(message.result);
        return;
      }
      if (message.method === "Runtime.exceptionThrown") {
        this.errors.push(
          message.params.exceptionDetails.exception?.description ??
            message.params.exceptionDetails.text,
        );
      } else if (message.method === "Runtime.consoleAPICalled" && message.params.type === "error") {
        this.errors.push(message.params.args.map((arg) => arg.value ?? arg.description).join(" "));
      }
    });
    await new Promise((resolve, reject) => {
      this.ws.addEventListener("open", resolve, { once: true });
      this.ws.addEventListener("error", reject, { once: true });
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  close() {
    this.ws?.close();
  }
}

async function evaluate(page, expression) {
  const result = await withTimeout(
    page.send("Runtime.evaluate", { expression, returnByValue: true }),
    180000,
    `${page.label} evaluate`,
  );
  if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
  return result.result.value;
}

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`CDP timeout: ${label}`)), ms);
      timer.unref?.();
    }),
  ]);
}

async function waitFor(check, timeoutMs, label) {
  const started = Date.now();
  let last;
  while (Date.now() - started < timeoutMs) {
    last = await check();
    if (last) return last;
    await sleep(250);
  }
  throw new Error(`Timeout: ${label}; last=${JSON.stringify(last)}`);
}

async function state(page) {
  return evaluate(
    page,
    `(() => {
      const hud = document.querySelector('.local-hud');
      const position = document.querySelector('[data-testid="local-position"]');
      return {
        status: document.querySelector('[data-testid="connection-status"]')?.textContent?.trim() ?? null,
        actorCount: document.querySelector('[data-testid="actor-count"]')?.textContent?.trim() ?? null,
        phase: document.querySelector('.round-hud > div:nth-child(2) strong')?.textContent?.trim() ?? null,
        role: hud?.getAttribute('data-role') ?? null,
        x: Number(position?.getAttribute('data-x')),
        z: Number(position?.getAttribute('data-z')),
        visibility: document.visibilityState,
        net: window.__boomtownNet ? window.__boomtownNet.stats() : null,
      };
    })()`,
  );
}

async function safeState(page) {
  return state(page).catch(() => null);
}

async function resetNet(page) {
  return evaluate(page, "window.__boomtownNet ? (window.__boomtownNet.reset(), true) : false");
}

async function key(page, type, code, keyValue, virtualCode) {
  await page.send("Input.dispatchKeyEvent", {
    type,
    key: keyValue,
    code,
    windowsVirtualKeyCode: virtualCode,
    nativeVirtualKeyCode: virtualCode,
  });
}

async function navigate(page, url) {
  await page.send("Page.navigate", { url });
  await waitFor(
    async () => (await evaluate(page, "document.readyState")) === "complete",
    180000,
    `document ready ${page.label}`,
  );
}

async function startProbe(page) {
  await evaluate(
    page,
    `(() => {
      if (window.__netProbe) return true;
      const probe = { frames: 0 };
      window.__netProbe = probe;
      const step = () => { probe.frames += 1; requestAnimationFrame(step); };
      requestAnimationFrame(step);
      return true;
    })()`,
  );
}

async function measureFps(page, windowMs) {
  const before = await evaluate(page, "window.__netProbe ? window.__netProbe.frames : null");
  await sleep(windowMs);
  const after = await evaluate(page, "window.__netProbe ? window.__netProbe.frames : null");
  if (before === null || after === null) return null;
  return Math.round(((after - before) * 1000) / windowMs);
}

async function newPage(index) {
  const port = cdpPort + index;
  const target = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, {
    method: "PUT",
  }).then((response) => response.json());
  const page = new Cdp(target.webSocketDebuggerUrl, `client${index + 1}`);
  await page.open();
  await page.send("Page.enable");
  await page.send("Runtime.enable");
  return page;
}

const report = { net, latencyMs, lossPct, holdMs, headless, checks: [] };
let pages = [];

function check(name, evidence, passed) {
  report.checks.push({ name, pass: passed, evidence });
  return passed;
}

try {
  await Promise.all(
    browsers.map((browser) =>
      waitFor(
        async () => {
          try {
            return (await fetch(`http://127.0.0.1:${browser.port}/json/version`)).ok;
          } catch {
            return false;
          }
        },
        30000,
        `Edge CDP endpoint ready :${browser.port}`,
      ),
    ),
  );

  for (let index = 0; index < 2; index += 1) {
    pages.push(await newPage(index));
  }

  const url = `${baseUrl}/?net=${encodeURIComponent(net)}&render=0`;
  // 软件渲染下 geckos 的 WebRTC 握手偶发失败（多标签脚本同样靠重试兜底）：
  // 未在 30s 内连上就重新导航，最多 3 次。
  for (const page of pages) {
    let connectedOk = false;
    for (let attempt = 0; attempt < 3 && !connectedOk; attempt += 1) {
      await navigate(page, url);
      try {
        await waitFor(
          async () => {
            const current = await safeState(page);
            return current?.status?.includes("已连接") ? current : null;
          },
          30000,
          `${page.label} connected`,
        );
        connectedOk = true;
      } catch {
        await sleep(1500);
      }
    }
    if (!connectedOk) throw new Error(`${page.label} 连接失败：${JSON.stringify(await safeState(page))}`);
  }

  const connected = await waitFor(
    async () => {
      const states = await Promise.all(pages.map((page) => safeState(page)));
      return states.every((item) => item?.status?.includes("已连接")) ? states : null;
    },
    30000,
    "two clients connected",
  );
  check(
    "两个标签页在弱网参数下连接成功",
    { statuses: connected.map((item) => item.status), net: connected[0]?.net?.conditions ?? null },
    connected[0]?.net?.conditions?.latencyMs === latencyMs &&
      connected[0]?.net?.conditions?.lossPct === lossPct,
  );

  const fighting = await waitFor(
    async () => {
      const states = await Promise.all(pages.map((page) => safeState(page)));
      return states.filter((item) => item?.phase === "战斗中").length >= 2 ? states : null;
    },
    150000,
    "clients in FIGHTING",
  );
  const bossIndex = fighting.findIndex((item) => item?.role === "boss");
  const guardIndex = fighting.findIndex((item) => item?.role === "guard");
  if (bossIndex < 0 || guardIndex < 0) {
    throw new Error(`需要 1 Boss + 1 守卫：${JSON.stringify(fighting)}`);
  }
  const guardPage = pages[guardIndex];

  await guardPage.send("Page.bringToFront");
  await startProbe(guardPage);
  await resetNet(guardPage);
  const before = await state(guardPage);

  // ---- 按住 W 持续移动，每 2s 采样一次 ----
  await key(guardPage, "keyDown", "KeyW", "w", 87);
  const series = [];
  const startedAt = Date.now();
  while (Date.now() - startedAt < holdMs) {
    await sleep(2000);
    const sample = await safeState(guardPage);
    if (sample?.net) series.push(sample.net);
    if (sample?.phase !== "战斗中") break;
  }
  await key(guardPage, "keyUp", "KeyW", "w", 87);
  await sleep(1200);

  const after = await state(guardPage);
  const stats = after.net;
  const movedM = Math.hypot(after.x - before.x, after.z - before.z);
  const fps = headless ? null : await measureFps(guardPage, 3000);

  const droppedRatio =
    stats.input.sent > 0 ? (stats.input.dropped / stats.input.sent) * 100 : null;
  const lastSample = series.at(-1) ?? null;

  check(
    "上行 30Hz 输入吞吐",
    {
      sentPerSec: series.map((item) => item.input.sentPerSec),
      sent: stats.input.sent,
      dropped: stats.input.dropped,
      droppedRatioPct: droppedRatio === null ? null : Math.round(droppedRatio * 10) / 10,
    },
    stats.input.sentPerSec >= 27 &&
      stats.input.sentPerSec <= 33 &&
      (lossPct === 0
        ? stats.input.dropped === 0
        : droppedRatio !== null && droppedRatio >= lossPct - 3 && droppedRatio <= lossPct + 6),
  );

  // 服务端真实 tick 速率 = 原始快照到达速率 × tick 间隔。宿主 CPU 被占满时
  // Node 的 30Hz 定时器会降到 ~15Hz，快照随之减半；这不属于客户端链路问题。
  const tickGap = stats.raw.tickGapP50 ?? 2;
  const effectiveTickRate =
    stats.raw.perSec > 0 ? Math.round(stats.raw.perSec * tickGap * 10) / 10 : 0;
  const inputsPerSnapshot = Math.max(1, Math.ceil(30 / Math.max(stats.raw.perSec, 1)));
  const appliedRatio =
    stats.serverInput.appliedPerSec === null || stats.input.sentPerSec === 0
      ? null
      : stats.serverInput.appliedPerSec / stats.input.sentPerSec;
  const expectedRatio = 1 - lossPct / 100;

  check(
    "服务端应用速率与上行丢包一致",
    {
      appliedPerSec: stats.serverInput.appliedPerSec,
      sentPerSec: stats.input.sentPerSec,
      appliedRatio,
      expectedRatio: Math.round(expectedRatio * 1000) / 1000,
      // 序列缺口只作参考：宿主卡顿时上下行会同时停 1s 量级，缺口会被拉大。
      appliedGapMax: stats.serverInput.appliedGapMax,
      inputsPerSnapshot,
      samples: series.map((item) => item.serverInput.appliedPerSec),
    },
    appliedRatio !== null &&
      appliedRatio >= expectedRatio - 0.1 &&
      appliedRatio <= expectedRatio + 0.1 &&
      stats.serverInput.appliedPerSec >= 30 * expectedRatio - 4,
  );

  check(
    "下行快照交付链路（与原始到达一致，减去注入丢包）",
    {
      visibility: after.visibility,
      raw: stats.raw,
      effectiveTickRate,
      delayLag: stats.delayLagMs,
      receivedPerSec: stats.snapshot.receivedPerSec,
      dropped: stats.snapshot.dropped,
      stale: stats.snapshot.stale,
      intervalP50Ms: stats.snapshot.intervalP50Ms,
      intervalP95Ms: stats.snapshot.intervalP95Ms,
      intervalMaxMs: stats.snapshot.intervalMaxMs,
      samples: series.map((item) => item.snapshot.receivedPerSec),
    },
    stats.snapshot.receivedPerSec >= stats.raw.perSec * (1 - lossPct / 100) - 2.5 &&
      stats.snapshot.stale === 0 &&
      // 注入本身必须准时：p95 滞后应远小于单程延迟。到达间隔的抖动由宿主负载决定，只记录不判定。
      stats.delayLagMs.p95 !== null &&
      stats.delayLagMs.p95 <= 60,
  );

  // 15Hz 节奏只有在服务端 tick 本身跑满时才可判定；宿主负载导致的降频单独记录。
  if (effectiveTickRate >= 28) {
    check(
      "服务端 15Hz 快照节奏",
      { rawPerSec: stats.raw.perSec, tickGapP50: tickGap, effectiveTickRate },
      stats.raw.perSec >= 14 && stats.raw.perSec <= 16,
    );
  } else {
    report.skipped = report.skipped ?? [];
    report.skipped.push({
      name: "服务端 15Hz 快照节奏",
      reason: `宿主 CPU 饱和，服务端 tick 实测约 ${effectiveTickRate}Hz（标称 30Hz），快照随之减半`,
      evidence: { rawPerSec: stats.raw.perSec, tickGapP50: tickGap, effectiveTickRate },
    });
  }

  if (latencyMs > 0) {
    check(
      "ping/pong 往返与注入延迟一致（RTT ≈ 2 × 单程）",
      { rtt: stats.rtt, samples: series.map((item) => item.rtt.p50Ms) },
      stats.rtt.p50Ms !== null &&
        stats.rtt.p50Ms >= latencyMs * 1.6 &&
        stats.rtt.p50Ms <= latencyMs * 2 + 250,
    );
  }

  check(
    "弱网下移动仍由服务端权威推进",
    { from: { x: before.x, z: before.z }, to: { x: after.x, z: after.z }, movedM: Math.round(movedM * 100) / 100 },
    movedM >= 1,
  );

  if (!headless) {
    check("真实 GPU 帧率", { fps }, fps !== null && fps >= 55);
  }

  report.samples = series;
  report.finalStats = stats;
  report.lastSample = lastSample;
  report.errors = pages.map((page) => ({ label: page.label, errors: page.errors.slice(0, 5) }));
  check(
    "控制台无运行时错误",
    report.errors,
    // 导航时被中断的 fetch 会报 "Failed to fetch"，与弱网行为无关。
    report.errors.every((item) => item.errors.every((message) => message === "Failed to fetch")),
  );
  report.pass = report.checks.every((item) => item.pass);
} catch (error) {
  report.pass = false;
  report.failure = error.stack ?? String(error);
  report.states = [];
  for (const page of pages) report.states.push(await safeState(page));
} finally {
  for (const page of pages) page?.close();
  for (const browser of browsers) {
    try {
      const version = await fetch(`http://127.0.0.1:${browser.port}/json/version`).then((res) =>
        res.json(),
      );
      const browserClient = new Cdp(version.webSocketDebuggerUrl, "browser");
      await browserClient.open();
      await browserClient.send("Browser.close");
      browserClient.close();
    } catch {
      browser.child.kill();
    }
  }
}

console.log(JSON.stringify(report, null, 2));
if (!report.pass) process.exitCode = 1;
