/**
 * AI 小怪双客户端验收（真实 Edge + CDP + geckos.io，无网络 mock）。
 *
 * 覆盖：
 *   1. 回合开始时快照里出现小怪（kind=monster），客户端 Actor 数 = 玩家数 + 地图 spawners 总数
 *   2. 守卫走向小怪区域后，在没有释放任何 Boss 技能的情况下掉血 —— 只可能来自服务端小怪 AI
 *   3. 有小怪在场的帧率样本（headless + swiftshader，仅作回归对比参考）
 *
 * 前置：
 *   1. 实时服务在 :9208 运行（pnpm dev:server）
 *   2. Web 生产构建已用 next start 启动（默认 http://127.0.0.1:3001）
 *
 * 运行：
 *   node tools/acceptance/monster-ai-two-client.mjs
 */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const edge =
  process.env.ACCEPTANCE_EDGE_PATH ??
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const baseUrl = process.env.ACCEPTANCE_BASE_URL ?? "http://127.0.0.1:3001";
const cdpPort = Number(process.env.ACCEPTANCE_CDP_PORT ?? 9336);
const screenshotPath = resolve(
  process.env.ACCEPTANCE_SCREENSHOT ?? ".screenshots/monster-ai-two-client.png",
);

const headless = process.env.ACCEPTANCE_HEADED !== "1";
const profile = mkdtempSync(join(tmpdir(), `boomtown-edge-monster-${cdpPort}-`));
const browser = spawn(
  edge,
  [
    ...(headless
      ? ["--headless=new", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"]
      : []),
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${profile}`,
    "--remote-allow-origins=*",
    "--no-first-run",
    "--no-default-browser-check",
    "--window-size=960,600",
    "--force-device-scale-factor=1",
    "about:blank",
  ],
  { stdio: "ignore" },
);

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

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
    await new Promise((done, fail) => {
      this.ws.addEventListener("open", done, { once: true });
      this.ws.addEventListener("error", fail, { once: true });
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((done, fail) => {
      this.pending.set(id, { resolve: done, reject: fail });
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

async function state(page) {
  return evaluate(
    page,
    `(() => {
      const hud = document.querySelector('.local-hud');
      const localHp = document.querySelector('[data-testid="local-hp"]');
      const position = document.querySelector('[data-testid="local-position"]');
      return {
        status: document.querySelector('[data-testid="connection-status"]')?.textContent?.trim() ?? null,
        actorCount: document.querySelector('[data-testid="actor-count"]')?.textContent?.trim() ?? null,
        phase: document.querySelector('.round-hud > div:nth-child(2) strong')?.textContent?.trim() ?? null,
        role: hud?.getAttribute('data-role') ?? null,
        alive: hud?.getAttribute('data-alive') === 'true',
        localHp: localHp ? Number(localHp.getAttribute('data-hp')) : null,
        x: position ? Number(position.getAttribute('data-x')) : null,
        z: position ? Number(position.getAttribute('data-z')) : null,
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

async function holdKey(page, code, keyValue, virtualCode, durationMs) {
  await key(page, "keyDown", code, keyValue, virtualCode);
  await sleep(durationMs);
  await key(page, "keyUp", code, keyValue, virtualCode);
}

async function navigate(page, url) {
  await page.send("Page.navigate", { url });
  await waitFor(
    async () => (await evaluate(page, "document.readyState")) === "complete",
    60000,
    `document ready ${url}`,
  );
}

async function readFrames(page) {
  return evaluate(
    page,
    `(() => {
      const times = (window.__monsterFrameTimes ?? []).slice(5);
      const sorted = [...times].sort((x, y) => x - y);
      const pick = (q) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] ?? 0;
      const elapsed = times.reduce((sum, value) => sum + value, 0);
      return {
        frames: times.length,
        fps: elapsed > 0 ? Math.round((times.length / elapsed) * 1000 * 10) / 10 : 0,
        medianMs: Math.round(pick(0.5) * 10) / 10,
        p95Ms: Math.round(pick(0.95) * 10) / 10,
      };
    })()`,
  );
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
  await waitFor(async () => (await state(pageB)).status?.includes("已连接"), 60000, "client B connected");
  await pageA.send("Page.bringToFront");

  // 2 名玩家 + 地图 2 组 × 3 只 = 8 个 Actor（若已有其他玩家在线会更多）
  const populated = await waitFor(
    async () => {
      const current = await state(pageA);
      const count = Number((current.actorCount ?? "").split(" ")[0]);
      return count >= 8 ? current : null;
    },
    40000,
    "snapshot carries monsters (>= 8 actors)",
  );
  report.checks.push({
    name: "快照里包含 AI 小怪：玩家 + 6 只小怪",
    evidence: { actorCount: populated.actorCount },
  });

  await waitFor(
    async () => (await state(pageA)).phase === "战斗中",
    40000,
    "round enters FIGHTING",
  );

  const a = await state(pageA);
  const b = await state(pageB);
  const guardPage = a.role === "guard" ? pageA : pageB;
  const bossPage = guardPage === pageA ? pageB : pageA;
  const guardInitial = await state(guardPage);
  if (guardInitial.role !== "guard") {
    throw new Error(`Expected one guard, got roles A=${a.role} B=${b.role}`);
  }

  await guardPage.send("Page.bringToFront");
  // 帧率采样：有小怪在场时是否有明显掉帧（swiftshader 软件渲染，仅作回归参考）
  await evaluate(
    guardPage,
    `(() => {
      window.__monsterFrames = 0;
      window.__monsterFrameTimes = [];
      let last = performance.now();
      const loop = (now) => {
        window.__monsterFrames += 1;
        window.__monsterFrameTimes.push(now - last);
        last = now;
        requestAnimationFrame(loop);
      };
      requestAnimationFrame(loop);
      return true;
    })()`,
  );
  await sleep(2500);
  report.framesEarly = await readFrames(guardPage);
  // 出生点开阔视角截图：用于人工确认角色朝向与场景观感
  const earlyShot = await guardPage.send("Page.captureScreenshot", { format: "png", fromSurface: true });
  mkdirSync(dirname(screenshotPath), { recursive: true });
  writeFileSync(screenshotPath.replace(/\.png$/, "-spawn.png"), Buffer.from(earlyShot.data, "base64"));

  // 走向西侧小怪巢穴。headless swiftshader 帧率低，客户端输入发送频率被拖慢，
  // 因此按「每次按住 6 秒 + 读坐标」自适应推进，而不是一次长按。
  let damaged = null;
  await key(guardPage, "keyDown", "ShiftLeft", "Shift", 16);
  for (let attempt = 0; attempt < 15 && !damaged; attempt += 1) {
    const current = await state(guardPage);
    if (current.localHp !== null && current.localHp < guardInitial.localHp) {
      damaged = current;
      break;
    }
    if (current.z !== null && current.z > -16) {
      await holdKey(guardPage, "KeyW", "w", 87, 6000);
    } else if (current.x !== null && current.x > -18) {
      await holdKey(guardPage, "KeyA", "a", 65, 6000);
    } else {
      break;
    }
  }
  await key(guardPage, "keyUp", "ShiftLeft", "Shift", 16);

  // 走到位后原地等待，让巡逻/追击的小怪自己贴上来
  if (!damaged) {
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline && !damaged) {
      const current = await state(guardPage);
      if (current.localHp !== null && current.localHp < guardInitial.localHp) damaged = current;
      await sleep(500);
    }
  }
  const arrived = await state(guardPage);
  report.guardPosition = { x: arrived.x, z: arrived.z };
  if (!damaged) {
    throw new Error(
      `守卫生存但未被小怪命中（可能没走到巢穴附近）: ${JSON.stringify(arrived)}`,
    );
  }
  report.checks.push({
    name: "小怪由服务端 AI 追击并造成权威近战伤害（守卫未使用任何 Boss 技能）",
    evidence: {
      hpBefore: guardInitial.localHp,
      hpAfter: damaged.localHp,
      guardX: damaged.x,
      guardZ: damaged.z,
      alive: damaged.alive,
    },
  });

  const frames = await readFrames(guardPage);
  report.checks.push({
    name: "小怪在场时的帧率样本（headless Edge）",
    evidence: frames,
  });

  const shot = await guardPage.send("Page.captureScreenshot", { format: "png", fromSurface: true });
  mkdirSync(dirname(screenshotPath), { recursive: true });
  writeFileSync(screenshotPath, Buffer.from(shot.data, "base64"));
  report.screenshot = screenshotPath;
  report.bossPageRole = (await state(bossPage)).role;
  report.errors = { a: pageA.errors, b: pageB.errors };
  report.pass = true;

  // 该机器上 CDP 截图抓不到 WebGL 合成层，可用 ACCEPTANCE_HOLD_MS 挂住窗口做人工/系统截图取证
  const holdMs = Number(process.env.ACCEPTANCE_HOLD_MS ?? 0);
  if (holdMs > 0) await sleep(holdMs);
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
    const client = new Cdp(version.webSocketDebuggerUrl);
    await client.open();
    await client.send("Browser.close");
    client.close();
  } catch {
    browser.kill();
  }
}

console.log(JSON.stringify(report, null, 2));
if (!report.pass) process.exitCode = 1;
