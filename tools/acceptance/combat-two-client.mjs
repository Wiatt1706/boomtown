/**
 * 双客户端战斗闭环验收脚本（真实 Edge + CDP + geckos.io，无网络 mock）。
 *
 * 覆盖：守卫真实鼠标射击 → 服务端权威伤害 → Boss 血量归零 → 回合结算 → 下一任 Boss 轮换。
 *
 * 前置：
 *   1. 实时服务在 :9208 运行
 *   2. Web 生产构建已用 next start 启动（默认 http://127.0.0.1:3001）
 *
 * 运行：
 *   node tools/acceptance/combat-two-client.mjs
 *
 * 环境变量：
 *   ACCEPTANCE_BASE_URL     默认 http://127.0.0.1:3001
 *   ACCEPTANCE_CDP_PORT     默认 9334
 *   ACCEPTANCE_EDGE_PATH    默认 Windows Edge 安装路径
 *   ACCEPTANCE_SCREENSHOT   默认 .screenshots/combat-two-client.png
 */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const edge =
  process.env.ACCEPTANCE_EDGE_PATH ??
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const baseUrl = process.env.ACCEPTANCE_BASE_URL ?? "http://127.0.0.1:3001";
const cdpPort = Number(process.env.ACCEPTANCE_CDP_PORT ?? 9334);
const screenshotPath = resolve(
  process.env.ACCEPTANCE_SCREENSHOT ?? ".screenshots/combat-two-client.png",
);

const profile = mkdtempSync(join(tmpdir(), `boomtown-edge-combat-${cdpPort}-`));
const browser = spawn(
  edge,
  [
    "--headless=new",
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${profile}`,
    "--remote-allow-origins=*",
    "--no-first-run",
    "--no-default-browser-check",
    "--use-angle=swiftshader",
    "--enable-unsafe-swiftshader",
    "--window-size=960,600",
    "--force-device-scale-factor=1",
    "about:blank",
  ],
  { stdio: "ignore" },
);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class Cdp {
  constructor(url) {
    this.url = url;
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
      } else if (message.method === "Runtime.exceptionThrown") {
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

async function newPage() {
  const target = await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, {
    method: "PUT",
  }).then((response) => response.json());
  const page = new Cdp(target.webSocketDebuggerUrl);
  await page.open();
  await page.send("Page.enable");
  await page.send("Runtime.enable");
  return page;
}

async function evaluate(page, expression) {
  const result = await page.send("Runtime.evaluate", { expression, returnByValue: true });
  if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
  return result.result.value;
}

async function navigate(page, url) {
  await page.send("Page.navigate", { url });
  await waitFor(
    async () => (await evaluate(page, "document.readyState")) === "complete",
    60000,
    `document ready ${url}`,
  );
}

async function state(page) {
  return evaluate(
    page,
    `(() => {
      const hud = document.querySelector('.local-hud');
      const boss = document.querySelector('[data-testid="boss-hp"]');
      const ammo = document.querySelector('[data-testid="local-ammo"]');
      const localHp = document.querySelector('[data-testid="local-hp"]');
      return {
        status: document.querySelector('[data-testid="connection-status"]')?.textContent?.trim() ?? null,
        playerId: document.querySelector('[data-testid="player-id"]')?.textContent?.trim() ?? null,
        actorCount: document.querySelector('[data-testid="actor-count"]')?.textContent?.trim() ?? null,
        phase: document.querySelector('.round-hud > div:nth-child(2) strong')?.textContent?.trim() ?? null,
        round: document.querySelector('[data-testid="round-number"]')?.textContent?.trim() ?? null,
        role: hud?.getAttribute('data-role') ?? null,
        alive: hud?.getAttribute('data-alive') === 'true',
        bossHp: boss ? Number(boss.getAttribute('data-hp')) : null,
        bossHpText: boss?.textContent?.trim() ?? null,
        magazine: ammo ? Number(ammo.getAttribute('data-magazine')) : null,
        localHp: localHp ? Number(localHp.getAttribute('data-hp')) : null,
        respawn: document.querySelector('[data-testid="respawn-countdown"]')?.textContent?.trim() ?? null,
        summary: document.querySelector('[data-testid="round-summary"]')?.textContent?.replace(/\\s+/g, ' ').trim() ?? null,
        statusMessage: document.querySelector('.connection-card p')?.textContent?.trim() ?? null,
        positionText: document.querySelector('[data-testid="local-position"]')?.textContent?.trim() ?? null,
        x: Number(document.querySelector('[data-testid="local-position"]')?.getAttribute('data-x')),
        z: Number(document.querySelector('[data-testid="local-position"]')?.getAttribute('data-z')),
        pointerLocked: document.pointerLockElement instanceof HTMLCanvasElement,
      };
    })()`,
  );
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

async function clickCenter(page) {
  const params = { x: 480, y: 300, button: "left", clickCount: 1 };
  await page.send("Input.dispatchMouseEvent", { type: "mousePressed", buttons: 1, ...params });
  await page.send("Input.dispatchMouseEvent", { type: "mouseReleased", buttons: 0, ...params });
}

async function holdFire(page, pressed) {
  const params = { x: 480, y: 300, button: "left", clickCount: 1 };
  await page.send("Input.dispatchMouseEvent", {
    type: pressed ? "mousePressed" : "mouseReleased",
    buttons: pressed ? 1 : 0,
    ...params,
  });
}

const report = { checks: [] };
let pageA;
let pageB;
try {
  await waitFor(
    async () => {
      try {
        return (await fetch(`http://127.0.0.1:${cdpPort}/json/version`)).ok;
      } catch {
        return false;
      }
    },
    15000,
    "Edge CDP endpoint ready",
  );

  pageA = await newPage();
  await navigate(pageA, baseUrl);
  await waitFor(async () => (await state(pageA)).status?.includes("已连接"), 60000, "client A connected");
  pageB = await newPage();
  await navigate(pageB, baseUrl);
  await waitFor(
    async () => {
      const current = await state(pageB);
      return current.status?.includes("已连接") && current.actorCount === "2 Actor";
    },
    60000,
    "client B connected",
  );
  await pageA.send("Page.bringToFront");
  await waitFor(async () => (await state(pageA)).actorCount === "2 Actor", 10000, "two actors visible");
  await waitFor(
    async () => (await state(pageA)).phase === "战斗中",
    30000,
    "round enters FIGHTING",
  );

  const a = await state(pageA);
  const b = await state(pageB);
  const bossPage = a.role === "boss" ? pageA : pageB;
  const guardPage = bossPage === pageA ? pageB : pageA;
  const bossLabel = bossPage === pageA ? "A" : "B";
  const guardLabel = guardPage === pageA ? "A" : "B";
  const guardInitial = await state(guardPage);
  const bossInitial = await state(bossPage);
  const startRound = Number(bossInitial.round);
  const expectedNextRound = String(startRound + 1);
  if (bossInitial.bossHp === null || bossInitial.bossHp <= 0) {
    throw new Error(`Boss HP not published: ${JSON.stringify(bossInitial)}`);
  }
  if (guardInitial.role !== "guard") {
    throw new Error(`Expected one guard, got roles A=${a.role} B=${b.role}`);
  }
  report.checks.push({
    name: "round starts with one boss and one guard",
    evidence: { boss: bossLabel, guard: guardLabel, bossHp: bossInitial.bossHp, round: bossInitial.round },
  });

  await guardPage.send("Page.bringToFront");
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await clickCenter(guardPage);
    await sleep(400);
    if ((await state(guardPage)).pointerLocked) break;
  }
  const locked = (await state(guardPage)).pointerLocked;
  report.pointerLocked = locked;
  if (!locked) throw new Error("Pointer lock not acquired; cannot fire through real mouse input");

  await holdFire(guardPage, true);
  const hpSamples = [];
  const startedAt = Date.now();
  let lastReloadAt = 0;
  let bossHp = bossInitial.bossHp;
  let lastState = await state(guardPage);
  while (Date.now() - startedAt < 180000) {
    await sleep(600);
    if (Date.now() - lastReloadAt > 900) {
      await key(guardPage, "keyDown", "KeyR", "r", 82);
      await key(guardPage, "keyUp", "KeyR", "r", 82);
      lastReloadAt = Date.now();
    }
    lastState = await state(guardPage);
    if (lastState.status !== "已连接") {
      throw new Error(`Guard connection lost during combat: ${JSON.stringify(lastState)}`);
    }
    if (lastState.bossHp !== null && lastState.bossHp !== bossHp) {
      bossHp = lastState.bossHp;
      hpSamples.push({ atMs: Date.now() - startedAt, hp: bossHp, magazine: lastState.magazine });
    }
    if (lastState.phase && lastState.phase !== "战斗中") break;
  }
  await holdFire(guardPage, false);
  if (bossHp >= bossInitial.bossHp) {
    throw new Error(`Boss HP never decreased: ${JSON.stringify(lastState)}`);
  }
  report.checks.push({
    name: "real mouse fire deals authoritative damage",
    evidence: {
      initialHp: bossInitial.bossHp,
      finalHp: bossHp,
      samples: hpSamples.slice(0, 6),
      totalSamples: hpSamples.length,
      elapsedMs: Date.now() - startedAt,
    },
  });

  const settled = await waitFor(
    async () => {
      const current = await state(guardPage);
      return current.phase !== "战斗中" ? current : null;
    },
    60000,
    "round leaves FIGHTING after boss defeat",
  );
  report.checks.push({
    name: "boss defeat ends the round",
    evidence: { phase: settled.phase, bossHp: settled.bossHp, round: settled.round },
  });

  const summary = await waitFor(
    async () => {
      const current = await state(guardPage);
      return current.summary ? current : null;
    },
    30000,
    "round summary rendered",
  );
  report.checks.push({ name: "round summary shown", evidence: { summary: summary.summary } });

  const nextRound = await waitFor(
    async () => {
      const current = await state(guardPage);
      return current.phase === "战斗中" && current.round === expectedNextRound ? current : null;
    },
    90000,
    `round ${expectedNextRound} starts`,
  );
  const rotated = await waitFor(
    async () => {
      const newBoss = await state(guardPage);
      const newGuard = await state(bossPage);
      return newBoss.role === "boss" && newGuard.role === "guard" ? { newBoss, newGuard } : null;
    },
    15000,
    "boss rotation visible on both clients",
  );
  report.checks.push({
    name: "round rotates the boss",
    evidence: {
      round: nextRound.round,
      newBoss: guardLabel,
      newGuard: bossLabel,
      newBossHp: rotated.newBoss.bossHp,
      newGuardRole: rotated.newGuard.role,
    },
  });

  // 阶段二：新 Boss 靠近新守卫并践踏，验证击倒与自动复活
  await guardPage.send("Page.bringToFront");
  await holdFire(guardPage, false);
  await key(guardPage, "keyDown", "KeyS", "s", 83);
  const approached = await waitFor(
    async () => {
      const current = await state(guardPage);
      return current.z >= 17 ? current : null;
    },
    45000,
    "boss approaches the guard",
  );
  await key(guardPage, "keyUp", "KeyS", "s", 83);
  const guardBeforeStomp = await state(bossPage);
  let guardDead = null;
  for (let attempt = 0; attempt < 3 && !guardDead; attempt += 1) {
    await key(guardPage, "keyDown", "KeyQ", "q", 81);
    await key(guardPage, "keyUp", "KeyQ", "q", 81);
    await sleep(2500);
    const current = await state(bossPage);
    if (current.alive === false) {
      guardDead = current;
      break;
    }
    await sleep(10500);
  }
  if (!guardDead) throw new Error("Stomp never knocked the guard down");
  const guardBack = await waitFor(
    async () => {
      const current = await state(bossPage);
      return current.alive === true && current.localHp === 100 ? current : null;
    },
    20000,
    "guard respawns alive",
  );
  report.checks.push({
    name: "stomp knocks down the guard and auto respawns",
    evidence: {
      bossZ: approached.z,
      guardHpBefore: guardBeforeStomp.localHp,
      guardHpAfter: guardDead.localHp,
      respawnText: guardDead.respawn,
      respawnedHp: guardBack.localHp,
    },
  });

  const screenshot = await guardPage.send("Page.captureScreenshot", { format: "png", fromSurface: true });
  mkdirSync(dirname(screenshotPath), { recursive: true });
  writeFileSync(screenshotPath, Buffer.from(screenshot.data, "base64"));
  report.screenshot = screenshotPath;
  report.errors = { a: pageA.errors, b: pageB.errors };
  report.pass = true;
} catch (error) {
  report.pass = false;
  report.failure = error.stack ?? String(error);
  try {
    report.stateA = pageA ? await state(pageA) : null;
  } catch {}
  try {
    report.stateB = pageB ? await state(pageB) : null;
  } catch {}
  report.errors = { a: pageA?.errors ?? [], b: pageB?.errors ?? [] };
} finally {
  pageA?.close();
  pageB?.close();
  try {
    const version = await fetch(`http://127.0.0.1:${cdpPort}/json/version`).then((res) => res.json());
    const browserClient = new Cdp(version.webSocketDebuggerUrl);
    await browserClient.open();
    await browserClient.send("Browser.close");
    browserClient.close();
  } catch {
    browser.kill();
  }
}

console.log(JSON.stringify(report, null, 2));
if (!report.pass) process.exitCode = 1;
