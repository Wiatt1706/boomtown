# 局域网可玩性与 M2 复验（2026-12-01）

## 结论

两处客户端缺陷已修复，局域网设备可通过 HTTP 直接进入游戏：

1. 首连失败后 `channel.close()` 抛 `Cannot read properties of undefined (reading 'close')`，异常发生在重连定时回调里，导致 `connect()` 不再执行、界面永久停在「重连中」。
2. 局域网 IP + HTTP 属于非安全上下文，`crypto.randomUUID` 不存在，页面在 `GameNetwork.start()` 直接抛 `Uncaught TypeError: crypto.randomUUID is not a function`，无法开局。

修复后：`m2-multi-client.mjs` 在 `baseHp=180000` 下通过；以 `http://10.51.200.87:3001` 打开页面，`window.isSecureContext === false`、连接状态为「已连接」、控制台 0 错误。

自动化测试与真实浏览器结论分开：51/51 自动化测试、typecheck、生产构建通过；真实浏览器仅验证「局域网非安全上下文能连接并开局」，多人对战手感仍需真人试玩。

## 环境

- 实时服务：`pnpm dev:server`，`:9208`（TCP 信令 + UDP 数据）。
- Web：`next start`，`PORT=3001`，监听 `0.0.0.0` / `[::]`。
- 局域网地址：`http://10.51.200.87:3001`（WLAN，网络配置文件为「公用」）。
- 已加两条入站防火墙规则：TCP 3001/9208、UDP 9208，`Profile=Any`。
- 浏览器：Microsoft Edge `--headless=new` + swiftshader，CDP 驱动。

## 复现命令

```powershell
$env:PATH = "D:\shenbo\Setup\nvm\v24.9.0;$env:PATH"
pnpm verify
pnpm --filter @boomtown/web build
$env:PORT=3001; pnpm --filter @boomtown/web start
pnpm dev:server
node tools/acceptance/m2-multi-client.mjs
```

## 结果

| 检查 | 结果 | 证据 |
|---|---|---|
| 三客户端组局 | 通过 | 三个标签页均 `3 Actor`，角色 `boss`/`guard`/`guard`，阶段「战斗中」 |
| 回合锁定血量 | 通过 | Boss `20000`（按 1 名守卫锁定，每名守卫 20000） |
| 二阶段切换 | 通过 | 135.3s 时 Boss `20000 → 11942`，`boss-phase` 变为 `2`，血量采样 106 次 |
| 喷射命中与灼烧 | 通过 | 守卫对齐到 `x=-0.4`、跑到 `z=-26.2`，Boss `F` 后守卫 `100 → 27`，HUD「灼烧中 · 3s」 |
| 技能冷却 HUD | 通过 | `Q 践踏：就绪 · F 喷射：冷却 15s` |
| 控制台错误 | 通过 | 三个页面 `errors` 均为空 |
| 局域网 HTTP 开局 | 通过 | `isSecureContext:false`、状态「已连接」、0 错误 |

截图：`.screenshots/m2-multi-client.png`。

## 变更摘要

- [`game-network.ts`](../../apps/web/src/app/game-network.ts)：新增 `closeChannel()` 封装，`scheduleReconnect` 与 `destroy` 不再被 `close()` 异常打断；新增 `createClientId()`，`crypto.randomUUID` 缺失时用 `crypto.getRandomValues` 生成同格式 ID。

## 边界与已知问题

- 前述「局域网 HTTP」结论只覆盖单客户端连接与开局，不是多设备对局验收。
- 同一 Edge 进程多标签，不是多台真实设备。
- headless + swiftshader 的帧率不代表真实 GPU。
- 未验证：9 守卫同时开火、60FPS、100～200ms 延迟与 5% 丢包、真人 3～4 人试玩手感。
- 局域网 HTTP 下 `crypto.subtle`、`navigator.clipboard` 等安全上下文 API 仍不可用；当前代码未使用。
