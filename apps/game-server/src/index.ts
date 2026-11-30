/**
 * 权威游戏服入口。
 *
 * 传输：geckos.io 走 WebRTC/UDP 不可靠通道（高频位置/输入），
 *       /ws 走 TCP 可靠通道（房间状态/拾取/场景切换）。
 *
 * 房间领域状态机与网络绑定见 server.ts；权威移动与战斗见 actor-manager.ts。
 */
import { GameServer } from "./server.js";
import { DEFAULT_COMBAT } from "./content.js";

const PORT = Number(process.env.GAME_PORT ?? 9208);

/** 仅用于验收/调试的 Boss 血量覆盖；不设置时使用 content/boss.json 基准值。 */
const bossHpOverride = Number(process.env.BOSS_HP_OVERRIDE ?? "");
const combat =
  Number.isFinite(bossHpOverride) && bossHpOverride > 0
    ? { ...DEFAULT_COMBAT, bossHp: bossHpOverride }
    : DEFAULT_COMBAT;

const server = new GameServer(() => Date.now(), combat);
server.bind(PORT);
server.start();

console.log(`[game-server] boomtown room ready on :${PORT} (UDP geckos.io)`);
