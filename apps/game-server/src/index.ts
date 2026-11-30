/**
 * 权威游戏服入口。
 *
 * 传输：geckos.io 走 WebRTC/UDP 不可靠通道（高频位置/输入），
 *       /ws 走 TCP 可靠通道（房间状态/拾取/场景切换）。
 *
 * 房间领域状态机与网络绑定见 server.ts；下一轮接 /ws 可靠通道和权威战斗。
 */
import { GameServer } from "./server.js";

const PORT = Number(process.env.GAME_PORT ?? 9208);

const server = new GameServer();
server.bind(PORT);
server.start();

console.log(`[game-server] boomtown room ready on :${PORT} (UDP geckos.io)`);
