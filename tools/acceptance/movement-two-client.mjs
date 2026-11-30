/**
 * 双客户端移动同步验收脚本（真实 Edge + CDP + geckos.io，无网络 mock）。
 *
 * 前置：
 *   1. 实时服务在 :9208 运行
 *   2. Web 生产构建已用 next start 启动（默认断言地址 http://127.0.0.1:3001）
 *
 * 运行：
 *   node tools/acceptance/movement-two-client.mjs
 *
 * 环境变量：
 *   ACCEPTANCE_BASE_URL     默认 http://127.0.0.1:3001
 *   ACCEPTANCE_CDP_PORT     默认 9333
 *   ACCEPTANCE_EDGE_PATH    默认 Windows Edge 安装路径
 *   ACCEPTANCE_SCREENSHOT   默认 .screenshots/movement-two-client.png
 *
 * 输出：stdout 的 JSON 报告；退出码 0 表示全部断言通过。
 */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const edge =
  process.env.ACCEPTANCE_EDGE_PATH ??
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const baseUrl = process.env.ACCEPTANCE_BASE_URL ?? "http://127.0.0.1:3001";
const ports = [Number(process.env.ACCEPTANCE_CDP_PORT ?? 9333)];
const screenshotPath = resolve(
  process.env.ACCEPTANCE_SCREENSHOT ?? ".screenshots/movement-two-client.png",
);

function launchEdge(port) {
  const profile = mkdtempSync(join(tmpdir(), `boomtown-edge-${port}-`));
  return spawn(edge, [
    "--headless=new",
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    "--remote-allow-origins=*",
    "--no-first-run",
    "--no-default-browser-check",
    "--use-angle=swiftshader",
    "--enable-unsafe-swiftshader",
    "--window-size=640,480",
    "--force-device-scale-factor=1",
    "about:blank",
  ], { stdio: "ignore" });
}

const browserProcesses = ports.map(launchEdge);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class Cdp {
  constructor(url) {
    this.url = url;
    this.id = 0;
    this.pending = new Map();
    this.errors = [];
    this.network = [];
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
      } else if (message.method === "Runtime.consoleAPICalled" && ["error", "warning"].includes(message.params.type)) {
        this.errors.push(message.params.args.map((arg) => arg.value ?? arg.description).join(" "));
      } else if (message.method === "Network.requestWillBeSent" && message.params.request.url.includes(".wrtc")) {
        this.network.push(`${message.params.request.method} ${message.params.request.url}`);
      } else if (message.method === "Network.responseReceived" && message.params.response.url.includes(".wrtc")) {
        this.network.push(`${message.params.response.status} ${message.params.response.url}`);
      } else if (message.method === "Network.loadingFailed") {
        this.network.push(`FAILED ${message.params.errorText} ${message.params.blockedReason ?? ""}`);
      } else if (message.method === "Runtime.exceptionThrown") {
        this.errors.push(message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text);
      } else if (message.method === "Log.entryAdded" && message.params.entry.level === "error") {
        this.errors.push(message.params.entry.text);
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

async function newPage(cdpPort) {
  const target = await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: "PUT" }).then((res) => res.json());
  const page = new Cdp(target.webSocketDebuggerUrl);
  await page.open();
  await page.send("Page.enable");
  await page.send("Runtime.enable");
  await page.send("Log.enable");
  await page.send("Network.enable");
  return page;
}

async function navigate(page, url) {
  await page.send("Page.navigate", { url });
  await waitFor(async () => {
    const result = await page.send("Runtime.evaluate", {
      expression: "document.readyState",
      returnByValue: true,
    });
    return result.result.value === "complete";
  }, 60000, `document ready ${url}`);
}

async function installInputProbe(page) {
  await page.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `window.__inputSendLog = [];
      window.__focusLog = [];
      for (const type of ['blur', 'focus']) {
        window.addEventListener(type, () => window.__focusLog.push({ type, at: performance.now() }));
      }
      const originalSend = RTCDataChannel.prototype.send;
      RTCDataChannel.prototype.send = function(data) {
        try {
          const wrapper = JSON.parse(data);
          const raw = wrapper.client_event;
          if (typeof raw === 'string') {
            const event = JSON.parse(raw);
            if (event.type === 'input') {
              window.__inputSendLog.push({
                at: performance.now(),
                sequence: event.sequence,
                move: event.move,
                readyState: this.readyState,
                bufferedAmount: this.bufferedAmount
              });
            }
          }
        } catch {}
        return originalSend.call(this, data);
      };`,
  });
}

async function state(page) {
  const result = await page.send("Runtime.evaluate", {
    expression: `(() => ({
      title: document.title,
      status: document.querySelector('[data-testid="connection-status"]')?.textContent?.trim() ?? null,
      playerId: document.querySelector('[data-testid="player-id"]')?.textContent?.trim() ?? null,
      actorCount: document.querySelector('[data-testid="actor-count"]')?.textContent?.trim() ?? null,
      phase: document.querySelector('.round-hud > div:nth-child(2) strong')?.textContent?.trim() ?? null,
      round: document.querySelector('[data-testid="round-number"]')?.textContent?.trim() ?? null,
      x: Number(document.querySelector('[data-testid="local-position"]')?.getAttribute('data-x')),
      z: Number(document.querySelector('[data-testid="local-position"]')?.getAttribute('data-z')),
      positionText: document.querySelector('[data-testid="local-position"]')?.textContent?.trim() ?? null,
      overlay: document.querySelector('.connection-card')?.textContent?.trim() ?? null,
      players: Array.from(document.querySelectorAll('[data-player-id]')).map((row) => ({
        id: row.getAttribute('data-player-id'),
        text: row.textContent?.replace(/\\s+/g, ' ').trim()
      }))
    }))()`,
    returnByValue: true,
  });
  if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
  return result.result.value;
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

const report = { checks: [], errors: {} };
let pageA;
let pageB;
try {
  await waitFor(async () => {
    try {
      const responses = await Promise.all(
        ports.map((port) => fetch(`http://127.0.0.1:${port}/json/version`)),
      );
      return responses.every((response) => response.ok);
    } catch {
      return false;
    }
  }, 15000, "Edge CDP endpoint ready");

  pageA = await newPage(ports[0]);
  await installInputProbe(pageA);
  await navigate(pageA, baseUrl);
  await waitFor(async () => (await state(pageA)).status?.includes("已连接"), 60000, "client A connected");
  const aJoined = await state(pageA);
  report.checks.push({ name: "client A joins", evidence: aJoined });

  pageB = await newPage(ports[0]);
  await navigate(pageB, baseUrl);
  await waitFor(async () => {
    const current = await state(pageB);
    return current.status?.includes("已连接") && current.actorCount === "2 Actor";
  }, 60000, "client B connected with two actors");
  await pageA.send("Page.bringToFront");
  await waitFor(async () => (await state(pageA)).actorCount === "2 Actor", 10000, "client A sees two actors");
  const bJoined = await state(pageB);
  const aTwoActors = await state(pageA);
  if (aJoined.playerId === bJoined.playerId) throw new Error("Clients share a player ID");
  report.checks.push({ name: "two independent clients and actors", evidence: { a: aTwoActors, b: bJoined } });

  await waitFor(async () => (await state(pageA)).phase === "战斗中", 20000, "round fighting before movement");
  await sleep(300);
  const beforeMove = await state(pageA);
  await pageA.send("Runtime.evaluate", {
    expression: `window.__acceptanceKeys = [];
      window.__inputSendLog = [];
      window.__focusLog = [];
      for (const type of ['keydown', 'keyup']) {
        window.addEventListener(type, (event) => window.__acceptanceKeys.push({
          type,
          key: event.key,
          code: event.code,
          trusted: event.isTrusted,
          prevented: event.defaultPrevented,
          focused: document.hasFocus(),
          visibility: document.visibilityState
        }));
      }`,
  });
  await key(pageA, "keyDown", "KeyW", "w", 87);
  const afterMove = await waitFor(async () => {
    const current = await state(pageA);
    return current.z < beforeMove.z - 2 ? current : null;
  }, 15000, `client A server movement from Z ${beforeMove.z}`);
  await key(pageA, "keyUp", "KeyW", "w", 87);
  const keyEvidence = await pageA.send("Runtime.evaluate", {
    expression: `({
      events: window.__acceptanceKeys,
      focusEvents: window.__focusLog,
      sends: window.__inputSendLog,
      focused: document.hasFocus(),
      visibility: document.visibilityState
    })`,
    returnByValue: true,
  });
  report.keyEvidence = keyEvidence.result.value;
  await sleep(1000);
  const settledMove = await state(pageA);

  await pageB.send("Page.bringToFront");
  const bObserved = await waitFor(async () => {
    const current = await state(pageB);
    const remote = current.players.find((player) => player.id === beforeMove.playerId);
    return remote?.text.includes(settledMove.z.toFixed(1)) ? current : null;
  }, 10000, `client B observes A at Z ${settledMove.z}`);
  const remoteA = bObserved.players.find((player) => player.id === beforeMove.playerId);
  report.checks.push({
    name: "real W input moves A and replicates to B",
    evidence: {
      before: { x: beforeMove.x, z: beforeMove.z },
      thresholdCrossed: { x: afterMove.x, z: afterMove.z },
      settled: { x: settledMove.x, z: settledMove.z },
      remoteA,
    },
  });

  const beforeReload = await state(pageA);
  await pageA.send("Page.bringToFront");
  await pageA.send("Page.reload", { ignoreCache: true });
  await waitFor(async () => {
    const current = await state(pageA);
    return current.status?.includes("已连接") && current.actorCount === "2 Actor" && current.phase === "战斗中";
  }, 60000, "client A reconnects after reload");
  const reconnected = await state(pageA);
  if (reconnected.playerId !== beforeReload.playerId) {
    throw new Error(`Player ID changed after reload: ${beforeReload.playerId} -> ${reconnected.playerId}`);
  }
  if (Math.abs(reconnected.x - beforeReload.x) > 0.2 || Math.abs(reconnected.z - beforeReload.z) > 0.2) {
    throw new Error(`Actor position changed after reload: ${JSON.stringify({ beforeReload, reconnected })}`);
  }
  await key(pageA, "keyDown", "KeyD", "d", 68);
  const movedAfterReconnect = await waitFor(async () => {
    const current = await state(pageA);
    return current.x > reconnected.x + 1.5 ? current : null;
  }, 15000, `client A movement after reconnect from X ${reconnected.x}`);
  await key(pageA, "keyUp", "KeyD", "d", 68);
  report.checks.push({
    name: "reload restores identity and movement",
    evidence: {
      playerId: reconnected.playerId,
      beforeReconnect: { x: beforeReload.x, z: beforeReload.z },
      reconnected: { x: reconnected.x, z: reconnected.z },
      movedAfterReconnect: { x: movedAfterReconnect.x, z: movedAfterReconnect.z },
    },
  });

  const screenshot = await pageA.send("Page.captureScreenshot", { format: "png", fromSurface: true });
  mkdirSync(dirname(screenshotPath), { recursive: true });
  writeFileSync(screenshotPath, Buffer.from(screenshot.data, "base64"));
  report.screenshot = screenshotPath;
  report.errors.a = pageA.errors;
  report.errors.b = pageB.errors;
  report.pass = true;
} catch (error) {
  report.pass = false;
  report.failure = error.stack ?? String(error);
  try { report.stateA = pageA ? await state(pageA) : null; } catch {}
  try { report.stateB = pageB ? await state(pageB) : null; } catch {}
  report.errors.a = pageA?.errors ?? [];
  report.errors.b = pageB?.errors ?? [];
} finally {
  pageA?.close();
  pageB?.close();
  for (const [index, port] of ports.entries()) {
    try {
      const version = await fetch(`http://127.0.0.1:${port}/json/version`).then((res) => res.json());
      const browser = new Cdp(version.webSocketDebuggerUrl);
      await browser.open();
      await browser.send("Browser.close");
      browser.close();
    } catch {
      browserProcesses[index]?.kill();
    }
  }
}

if (report.keyEvidence?.sends) {
  const sends = report.keyEvidence.sends;
  report.keyEvidence.sends = {
    count: sends.length,
    firstSequence: sends[0]?.sequence,
    lastSequence: sends.at(-1)?.sequence,
    movingCount: sends.filter((send) => send.move.x !== 0 || send.move.z !== 0).length,
    maxBufferedAmount: Math.max(...sends.map((send) => send.bufferedAmount)),
  };
}
console.log(JSON.stringify(report, null, 2));
if (!report.pass) process.exitCode = 1;
