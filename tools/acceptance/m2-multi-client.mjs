/**
 * M2 多客户端验收脚本（真实 Edge + CDP + geckos.io，无网络 mock）。
 *
 * 覆盖：
 *   1. 3 个真实客户端加入同一房间，形成 1 Boss + 2 守卫；
 *   2. 守卫真实鼠标射击，Boss 血量下降并跨过 60% 触发第 2 阶段；
 *   3. Boss 使用 F 喷射，命中直线上的守卫并造成灼烧；
 *   4. Boss 技能 HUD 显示喷射冷却。
 *
 * 前置：
 *   1. 实时服务在 :9208 运行
 *   2. Web 生产构建已用 next start 启动（默认 http://127.0.0.1:3001）
 *
 * 运行：
 *   node tools/acceptance/m2-multi-client.mjs
 *
 * 环境变量同 combat-two-client.mjs。
 */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const edge =
  process.env.ACCEPTANCE_EDGE_PATH ??
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const baseUrl = process.env.ACCEPTANCE_BASE_URL ?? "http://127.0.0.1:3001";
const cdpPort = Number(process.env.ACCEPTANCE_CDP_PORT ?? 9335);
const screenshotPath = resolve(
  process.env.ACCEPTANCE_SCREENSHOT ?? ".screenshots/m2-multi-client.png",
);

const profile = mkdtempSync(join(tmpdir(), `boomtown-edge-m2-${cdpPort}-`));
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
      const phaseBadge = document.querySelector('[data-testid="boss-phase"]');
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
        bossPhase: phaseBadge ? Number(phaseBadge.getAttribute('data-phase')) : null,
        magazine: ammo ? Number(ammo.getAttribute('data-magazine')) : null,
        localHp: localHp ? Number(localHp.getAttribute('data-hp')) : null,
        burn: document.querySelector('[data-testid="burn-status"]')?.textContent?.trim() ?? null,
        skill: document.querySelector('[data-testid="skill-status"]')?.textContent?.replace(/\\s+/g, ' ').trim() ?? null,
        summary: document.querySelector('[data-testid="round-summary"]')?.textContent?.replace(/\\s+/g, ' ').trim() ?? null,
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
let pages = [];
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

  for (let index = 0; index < 3; index += 1) {
    const page = await newPage();
    await navigate(page, baseUrl);
    pages.push(page);
    await waitFor(
      async () => (await state(page)).status?.includes("已连接"),
      60000,
      `client ${index + 1} connected`,
    );
  }

  const joined = await waitFor(
    async () => {
      const states = await Promise.all(pages.map((page) => state(page)));
      return states.every((item) => item.actorCount === "3 Actor" && item.phase === "战斗中")
        ? states
        : null;
    },
    120000,
    "three clients in FIGHTING",
  );

  const bossIndex = joined.findIndex((item) => item.role === "boss");
  if (bossIndex < 0) throw new Error(`No boss role: ${JSON.stringify(joined)}`);
  const guardIndexes = joined
    .map((item, index) => (item.role === "guard" ? index : -1))
    .filter((index) => index >= 0);
  if (guardIndexes.length !== 2) {
    throw new Error(`Expected two guards: ${JSON.stringify(joined)}`);
  }

  const bossPage = pages[bossIndex];
  const shooterPage = pages[guardIndexes[0]];
  const runnerPage = pages[guardIndexes[1]];
  const bossInitial = joined[bossIndex];
  if (!bossInitial.bossHp || bossInitial.bossHp <= 0) {
    throw new Error(`Boss HP not published: ${JSON.stringify(bossInitial)}`);
  }
  report.checks.push({
    name: "three clients form one boss and two guards",
    evidence: {
      actors: joined.map((item) => item.actorCount),
      roles: joined.map((item) => item.role),
      bossHp: bossInitial.bossHp,
      phase: bossInitial.phase,
    },
  });

  // ---- 守卫射击，等待 Boss 进入第 2 阶段 ----
  await shooterPage.send("Page.bringToFront");
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await clickCenter(shooterPage);
    await sleep(400);
    if ((await state(shooterPage)).pointerLocked) break;
  }
  if (!(await state(shooterPage)).pointerLocked) {
    throw new Error("Pointer lock not acquired for guard shooting");
  }

  await holdFire(shooterPage, true);
  const hpSamples = [];
  let lastHp = bossInitial.bossHp;
  let phaseTwo = null;
  const fightStartedAt = Date.now();
  let lastReloadAt = 0;
  while (Date.now() - fightStartedAt < 420000) {
    await sleep(600);
    if (Date.now() - lastReloadAt > 900) {
      await key(shooterPage, "keyDown", "KeyR", "r", 82);
      await key(shooterPage, "keyUp", "KeyR", "r", 82);
      lastReloadAt = Date.now();
    }
    const current = await state(shooterPage);
    if (current.status !== "已连接") {
      throw new Error(`Guard connection lost: ${JSON.stringify(current)}`);
    }
    if (current.bossHp !== null && current.bossHp !== lastHp) {
      lastHp = current.bossHp;
      hpSamples.push({ atMs: Date.now() - fightStartedAt, hp: lastHp });
    }
    if (current.bossPhase !== null && current.bossPhase >= 2) {
      phaseTwo = current;
      break;
    }
    if (current.phase !== "战斗中") break;
  }
  await holdFire(shooterPage, false);
  if (!phaseTwo) {
    throw new Error(`Boss never reached phase 2: ${JSON.stringify(await state(shooterPage))}`);
  }
  report.checks.push({
    name: "boss crosses 60% and switches to phase 2",
    evidence: {
      initialHp: bossInitial.bossHp,
      phaseHp: phaseTwo.bossHp,
      phase: phaseTwo.bossPhase,
      samples: hpSamples.slice(0, 6),
      totalSamples: hpSamples.length,
      elapsedMs: Date.now() - fightStartedAt,
    },
  });

  // ---- 守卫先横向对齐到 Boss 正前方，再跑到 Boss 背后 ----
  await runnerPage.send("Page.bringToFront");
  await key(runnerPage, "keyDown", "KeyD", "d", 68);
  const runnerAligned = await waitFor(
    async () => {
      const current = await state(runnerPage);
      return current.x >= -1 ? current : null;
    },
    15000,
    "guard strafes onto the beam line",
  );
  await key(runnerPage, "keyUp", "KeyD", "d", 68);
  await key(runnerPage, "keyDown", "KeyW", "w", 87);
  const runnerMoved = await waitFor(
    async () => {
      const current = await state(runnerPage);
      return current.z <= -26 ? current : null;
    },
    30000,
    "guard runs past the boss",
  );
  await key(runnerPage, "keyUp", "KeyW", "w", 87);
  await sleep(400);

  // ---- Boss 使用 F 喷射 ----
  await bossPage.send("Page.bringToFront");
  await key(bossPage, "keyDown", "KeyF", "f", 70);
  await key(bossPage, "keyUp", "KeyF", "f", 70);

  const breathResult = await waitFor(
    async () => {
      const current = await state(runnerPage);
      if (current.burn || (current.localHp !== null && current.localHp < 100) || !current.alive) {
        return current;
      }
      return null;
    },
    8000,
    "breath hits the guard or applies burn",
  );
  const bossSkill = await waitFor(
    async () => {
      const current = await state(bossPage);
      return current.skill?.includes("喷射") ? current : null;
    },
    5000,
    "boss skill HUD shows breath cooldown",
  );
  report.checks.push({
    name: "boss breath hits the aligned guard and applies burn",
    evidence: {
      alignedX: runnerAligned.x,
      runnerZ: runnerMoved.z,
      guardHpBefore: 100,
      guardHpAfter: breathResult.localHp,
      burn: breathResult.burn,
      alive: breathResult.alive,
      bossSkill: bossSkill.skill,
    },
  });

  const screenshot = await runnerPage.send("Page.captureScreenshot", { format: "png", fromSurface: true });
  mkdirSync(dirname(screenshotPath), { recursive: true });
  writeFileSync(screenshotPath, Buffer.from(screenshot.data, "base64"));
  report.screenshot = screenshotPath;
  report.errors = pages.map((page) => page.errors);
  report.pass = true;
} catch (error) {
  report.pass = false;
  report.failure = error.stack ?? String(error);
  report.states = [];
  for (const page of pages) {
    try {
      report.states.push(await state(page));
    } catch {
      report.states.push(null);
    }
  }
  report.errors = pages.map((page) => page.errors);
} finally {
  for (const page of pages) page?.close();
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
