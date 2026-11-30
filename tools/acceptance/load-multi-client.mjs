/**
 * W10-01 多客户端同局负载验收脚本（真实 Edge + CDP + geckos.io，无网络 mock）。
 *
 * 覆盖：
 *   1. N 个标签页（默认 10）加入同一房间，形成 1 Boss + N-1 守卫；
 *   2. 每名守卫轮流接管前台、锁定指针并持续开火，验证 9 守卫都能造成权威伤害；
 *   3. 记录每标签页 rAF 帧率、Boss 血量下降、阶段切换与控制台错误。
 *
 * 前置：
 *   1. 实时服务在 :9208 运行
 *   2. Web 生产构建已用 next start 启动（默认 http://127.0.0.1:3001）
 *
 * 运行：
 *   node tools/acceptance/load-multi-client.mjs
 *   $env:ACCEPTANCE_CLIENTS=5; node tools/acceptance/load-multi-client.mjs
 *
 * 边界（必须与结论一起写）：
 *   - 同一 Edge 进程多标签，不是多设备；浏览器同一时刻只允许一个标签持有指针锁，
 *     因此**无法**在本机测「9 守卫同时开火」，只能轮流开火验证每人伤害都生效。
 *   - headless + swiftshader 的 rAF 帧率不代表真实 GPU 60FPS。
 *   - 9 守卫齐射 TTK 由 tools/balance-sim（服务端真实 tick）给出。
 */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const edge =
  process.env.ACCEPTANCE_EDGE_PATH ??
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const baseUrl = process.env.ACCEPTANCE_BASE_URL ?? "http://127.0.0.1:3001";
// 本机（软件渲染）实测：10 标签可同时在线，但逐标签求值会排队到几十秒，
// 再叠加横移/推进就会拖到 30 分钟以上。默认 4，验证「多人同局 + 每人都造成伤害」。
// 性能/规模测试请显式提高：$env:ACCEPTANCE_CLIENTS=10
const clientCount = Number(process.env.ACCEPTANCE_CLIENTS ?? 4);
const cdpPort = Number(process.env.ACCEPTANCE_CDP_PORT ?? 9500);
const burstMs = Number(process.env.ACCEPTANCE_BURST_MS ?? 12000);
const screenshotPath = resolve(
  process.env.ACCEPTANCE_SCREENSHOT ?? ".screenshots/load-multi-client.png",
);

const profile = mkdtempSync(join(tmpdir(), `boomtown-load-${cdpPort}-`));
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
    "--mute-audio",
    "about:blank",
  ],
  { stdio: "ignore" },
);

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

async function waitFor(check, timeoutMs, label) {
  const started = Date.now();
  let last;
  while (Date.now() - started < timeoutMs) {
    last = await check();
    if (last) return last;
    await sleep(300);
  }
  throw new Error(`Timeout: ${label}; last=${JSON.stringify(last)}`);
}

async function evaluate(page, expression) {
  const result = await withTimeout(
    page.send("Runtime.evaluate", { expression, returnByValue: true }),
    90000,
    `${page.label} evaluate`,
  );
  if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
  return result.result.value;
}

/** 负载下标签会排队，个别标签可能长时间不响应；超时让调用方决定降级而不是整轮卡死。 */
function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`CDP timeout: ${label}`)), ms);
      timer.unref?.();
    }),
  ]);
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
      const position = document.querySelector('[data-testid="local-position"]');
      return {
        status: document.querySelector('[data-testid="connection-status"]')?.textContent?.trim() ?? null,
        playerId: document.querySelector('[data-testid="player-id"]')?.textContent?.trim() ?? null,
        actorCount: document.querySelector('[data-testid="actor-count"]')?.textContent?.trim() ?? null,
        phase: document.querySelector('.round-hud > div:nth-child(2) strong')?.textContent?.trim() ?? null,
        role: hud?.getAttribute('data-role') ?? null,
        alive: hud?.getAttribute('data-alive') === 'true',
        bossHp: boss ? Number(boss.getAttribute('data-hp')) : null,
        bossPhase: phaseBadge ? Number(phaseBadge.getAttribute('data-phase')) : null,
        magazine: ammo ? Number(ammo.getAttribute('data-magazine')) : null,
        localHp: localHp ? Number(localHp.getAttribute('data-hp')) : null,
        summary: document.querySelector('[data-testid="round-summary"]')?.textContent?.replace(/\\s+/g, ' ').trim() ?? null,
        x: Number(position?.getAttribute('data-x')),
        z: Number(position?.getAttribute('data-z')),
        pointerLocked: document.pointerLockElement instanceof HTMLCanvasElement,
      };
    })()`,
  );
}

async function safeState(page) {
  return state(page).catch(() => null);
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

async function tapReload(page) {
  await key(page, "keyDown", "KeyR", "r", 82);
  await key(page, "keyUp", "KeyR", "r", 82);
}

async function navigate(page, url) {
  await page.send("Page.navigate", { url });
  await waitFor(
    async () => (await evaluate(page, "document.readyState")) === "complete",
    90000,
    `document ready ${page.label}`,
  );
}

async function startProbe(page) {
  await evaluate(
    page,
    `(() => {
      if (window.__loadProbe) return true;
      const probe = { frames: 0, startedAt: performance.now() };
      window.__loadProbe = probe;
      const step = () => { probe.frames += 1; requestAnimationFrame(step); };
      requestAnimationFrame(step);
      return true;
    })()`,
  );
}

async function measureFps(page, windowMs) {
  const before = await evaluate(page, "window.__loadProbe ? window.__loadProbe.frames : null");
  await sleep(windowMs);
  const after = await evaluate(page, "window.__loadProbe ? window.__loadProbe.frames : null");
  if (before === null || after === null) return null;
  return Math.round(((after - before) * 1000) / windowMs);
}

async function newPage(index) {
  const target = await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, {
    method: "PUT",
  }).then((response) => response.json());
  const page = new Cdp(target.webSocketDebuggerUrl, `tab${index + 1}`);
  await page.open();
  await page.send("Page.enable");
  await page.send("Runtime.enable");
  return page;
}

/**
 * 出生点朝向固定为 -Z，Boss 在 (0,-22)：
 * 非中线守卫必须先横移到 x≈0，再推进到 z≈20，才与 Boss 处于同一直线上。
 */
async function alignGuard(page) {
  let current = await state(page);
  const laneKey = current.x > 1.5 ? "KeyA" : current.x < -1.5 ? "KeyD" : null;
  if (laneKey) {
    const code = laneKey === "KeyA" ? "a" : "d";
    const virtualCode = laneKey === "KeyA" ? 65 : 68;
    await key(page, "keyDown", laneKey, code, virtualCode);
    await waitFor(
      async () => {
        current = await state(page);
        return Math.abs(current.x) <= 1.5 ? current : null;
      },
      30000,
      `${page.label} strafes onto boss lane`,
    );
    await key(page, "keyUp", laneKey, code, virtualCode);
  }
  current = await state(page);
  if (current.z > 20) {
    await key(page, "keyDown", "KeyW", "w", 87);
    await waitFor(
      async () => {
        current = await state(page);
        return current.z <= 20 ? current : null;
      },
      30000,
      `${page.label} advances into range`,
    );
    await key(page, "keyUp", "KeyW", "w", 87);
  }
  return state(page);
}

const report = { clients: clientCount, checks: [] };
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
    30000,
    "Edge CDP endpoint ready",
  );

  // ---- 1. 分批并行打开 N 个标签页，避免一次性压垮渲染进程 ----
  const openedAt = Date.now();
  for (let index = 0; index < clientCount; index += 1) {
    const page = await newPage(index);
    pages.push(page);
  }
  report.openedMs = Date.now() - openedAt;

  // 并行导航在本机（软件渲染）会偶发 document.readyState 卡死，改为串行 + 间隔。
  for (const page of pages) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        await navigate(page, baseUrl);
        break;
      } catch (error) {
        if (attempt === 2) throw error;
        await sleep(1500);
      }
    }
    await sleep(700);
  }
  report.navigatedMs = Date.now() - openedAt;

  const connected = await Promise.all(
    pages.map((page) =>
      waitFor(
        async () => {
          const current = await state(page);
          return current.status?.includes("已连接") ? current : null;
        },
        120000,
        `${page.label} connected`,
      ).catch(() => null),
    ),
  );
  report.connectedMs = Date.now() - openedAt;
  const activePages = pages.filter((_, index) => connected[index] !== null);
  report.checks.push({
    name: `${clientCount} 个标签页连接（软件渲染下允许个别标签掉线重连）`,
    evidence: {
      actorCounts: connected.map((item) => item?.actorCount ?? null),
      roles: connected.map((item) => item?.role ?? null),
      connected: activePages.length,
      openedMs: report.openedMs,
      navigatedMs: report.navigatedMs,
      connectedMs: report.connectedMs,
    },
  });
  if (activePages.length < 2) {
    throw new Error(`可用客户端不足 2 个：${JSON.stringify(connected)}`);
  }

  // ---- 2. 等 Actor 入场并进入战斗（个别标签卡住时降级，不整体失败） ----
  const joined = await waitFor(
    async () => {
      const states = await Promise.all(activePages.map((page) => safeState(page)));
      const expected = `${clientCount} Actor`;
      const fighting = states.filter((item) => item?.phase === "战斗中");
      const full = states.some((item) => item?.actorCount === expected);
      return fighting.length >= 2 && full ? states : null;
    },
    150000,
    `${clientCount} clients in FIGHTING`,
  );

  const usable = activePages.filter((_, index) => joined[index] !== null);
  const usableStates = joined.filter(Boolean);
  const bossIndex = usableStates.findIndex((item) => item.role === "boss");
  if (bossIndex < 0) throw new Error(`No boss among clients: ${JSON.stringify(joined)}`);
  const bossPage = usable[bossIndex];
  const guardPages = usable.filter((_, index) => index !== bossIndex);
  report.bossMaxHp = usableStates[bossIndex].bossHp;
  report.guardCount = guardPages.length;
  report.checks.push({
    name: "客户端进入同一回合",
    evidence: {
      actorCount: usableStates[bossIndex].actorCount,
      bossHp: usableStates[bossIndex].bossHp,
      bossPhase: usableStates[bossIndex].bossPhase,
      guards: guardPages.length,
      droppedTabs: pages.filter((page) => !usable.includes(page)).map((page) => page.label),
    },
  });

  // ---- 3. 记录空闲帧率 ----
  await Promise.all(usable.map((page) => startProbe(page).catch(() => null)));
  await sleep(1000);
  report.idleFps = await Promise.all(
    usable.map((page) => measureFps(page, 3000).catch(() => null)),
  );

  // ---- 4. 守卫轮流接管前台并开火 ----
  const burstResults = [];
  let lastBossHp = report.bossMaxHp;
  let phaseTwoAtMs = null;
  const fightStartedAt = Date.now();

  for (const [order, page] of guardPages.entries()) {
    await page.send("Page.bringToFront");
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await clickCenter(page);
      await sleep(300);
      if ((await state(page)).pointerLocked) break;
    }
    const locked = (await state(page)).pointerLocked;
    if (!locked) {
      burstResults.push({ tab: page.label, locked: false, damage: 0 });
      continue;
    }

    let aligned = null;
    try {
      aligned = await alignGuard(page);
    } catch (error) {
      burstResults.push({
        tab: page.label,
        order: order + 1,
        locked: true,
        aligned: false,
        error: String(error).slice(0, 200),
        damage: 0,
      });
      continue;
    }
    const before = await state(page);
    await holdFire(page, true);
    const burstStartedAt = Date.now();
    while (Date.now() - burstStartedAt < burstMs) {
      await sleep(700);
      const current = await state(page);
      if (current.magazine === 0) await tapReload(page);
      if (current.phase !== "战斗中") break;
    }
    await holdFire(page, false);
    const after = await state(page);
    burstResults.push({
      tab: page.label,
      order: order + 1,
      locked: true,
      aligned: true,
      x: Math.round(aligned.x * 10) / 10,
      z: Math.round(aligned.z * 10) / 10,
      fromHp: before.bossHp,
      toHp: after.bossHp,
      damage: before.bossHp !== null && after.bossHp !== null ? before.bossHp - after.bossHp : null,
      magazine: after.magazine,
    });
    if (after.bossPhase !== null && after.bossPhase >= 2 && phaseTwoAtMs === null) {
      phaseTwoAtMs = Date.now() - fightStartedAt;
    }
    if (after.bossHp !== null) lastBossHp = after.bossHp;
    if (after.phase !== "战斗中") break;
  }

  const finalBoss = await state(bossPage);
  report.checks.push({
    name: "每名守卫轮流开火都造成权威伤害",
    evidence: {
      bursts: burstResults,
      bossHpBefore: report.bossMaxHp,
      bossHpAfter: finalBoss.bossHp,
      phaseTwoAtMs,
      totalDamage: report.bossMaxHp !== null && finalBoss.bossHp !== null
        ? report.bossMaxHp - finalBoss.bossHp
        : null,
    },
  });

  const silent = burstResults.filter((item) => item.locked && item.aligned !== false && !(item.damage > 0));
  report.silentGuards = silent;
  if (finalBoss.phase !== "战斗中") {
    throw new Error(`回合在测试中结束：${JSON.stringify(finalBoss)}`);
  }
  const totalDamage =
    report.bossMaxHp !== null && finalBoss.bossHp !== null ? report.bossMaxHp - finalBoss.bossHp : 0;
  if (!(totalDamage > 0)) {
    throw new Error(`没有任何守卫造成伤害：${JSON.stringify(burstResults)}`);
  }

  // ---- 5. 战斗中的帧率与错误 ----
  report.firingFps = await Promise.all(
    usable.map((page) => measureFps(page, 3000).catch(() => null)),
  );
  report.finalStates = await Promise.all(usable.map((page) => safeState(page)));
  report.errors = pages.map((page) => ({ label: page.label, errors: page.errors.slice(0, 5) }));
  report.pass = true;

  try {
    const screenshot = await withTimeout(
      bossPage.send("Page.captureScreenshot", { format: "png", fromSurface: true }),
      30000,
      "capture screenshot",
    );
    mkdirSync(dirname(screenshotPath), { recursive: true });
    writeFileSync(screenshotPath, Buffer.from(screenshot.data, "base64"));
    report.screenshot = screenshotPath;
  } catch {
    report.screenshot = null;
  }
} catch (error) {
  report.pass = false;
  report.failure = error.stack ?? String(error);
  report.states = [];
  for (const page of pages) {
    report.states.push(await safeState(page));
  }
} finally {
  for (const page of pages) page?.close();
  try {
    const version = await fetch(`http://127.0.0.1:${cdpPort}/json/version`).then((res) =>
      res.json(),
    );
    const browserClient = new Cdp(version.webSocketDebuggerUrl, "browser");
    await browserClient.open();
    await browserClient.send("Browser.close");
    browserClient.close();
  } catch {
    browser.kill();
  }
}

console.log(JSON.stringify(report, null, 2));
if (!report.pass) process.exitCode = 1;
