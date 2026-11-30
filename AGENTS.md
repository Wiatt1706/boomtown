# AGENTS.md — 跨会话/跨设备开工入口

本文件是任何 AI 助手或新设备进入本仓库的第一入口，只放"必须知道的最小事实"和"开工/收工流程"，不重复需求细节。
本文**不写进度**，避免与 `docs/status.md` 形成两份事实。

## 1. 必读顺序

1. 本文件
2. [`docs/status.md`](./docs/status.md) — 当前阶段、正在做、下一步
3. [`docs/project-plan.md`](./docs/project-plan.md) 第 11 节 — 工作流矩阵（W1～W10）与验收边界
4. 需要改动产品规则时再读 [`docs/game-design.md`](./docs/game-design.md)（V3.0，唯一需求基准）

## 2. 仓库结构

| 路径 | 职责 |
|---|---|
| `apps/game-server` | 权威实时服务，独立进程；geckos.io，30Hz tick / 15Hz 快照 |
| `apps/web` | Next.js + React Three Fiber 浏览器客户端 |
| `packages/shared` | 协议、常量、Zod 契约 |
| `packages/world` | 世界 IR 与共享地图 `src/town-square.json`（服务端碰撞与客户端渲染共用） |
| `content` | Boss、武器等静态参数 |
| `docs` | 需求、计划、当前状态、交接、验收记录 |
| `tools/acceptance` | 可复现的浏览器验收脚本 |

## 3. 环境与命令

Node 24（`.nvmrc`、`engines`），pnpm 11.9（`packageManager`）。

```bash
pnpm install --frozen-lockfile
pnpm dev:server        # 实时服务，默认 :9208
pnpm dev:web           # Web 开发，默认 :3000
pnpm verify            # typecheck + test
pnpm verify:full       # verify + build
```

Windows 下 `pnpm` 不在 PATH 时：

```powershell
$env:PATH = "D:\shenbo\Setup\nvm\v24.9.0;$env:PATH"
& "D:\shenbo\Setup\nvm\v24.9.0\corepack.cmd" pnpm verify
```

端口：实时服务 `GAME_PORT`（默认 9208），Web 开发 3000，生产验收用 `next start` 配合 `PORT`。

## 4. 硬约束（不得擅自变更）

- V3.0 是唯一需求基准；游戏核心状态以服务端为准。
- 保持 pnpm monorepo、实时服务独立进程、geckos.io 传输。
- 不引入 Socket.IO、AI Boss 或第二套协议通道。
- 不把游戏 Tick 放进 Serverless / API Route。
- 不为已有能力引入第三方依赖。
- 不实现未确认的产品规则；有歧义先提问。
- 自动化测试通过 ≠ 真实联机验收，两者在结论里必须分开写。

## 5. 开工流程（新会话 / 新设备）

1. `git status` → `git pull --ff-only`
2. 读本文件 → `docs/status.md` → `docs/project-plan.md` §11
3. lockfile 有变化才 `pnpm install --frozen-lockfile`
4. 跑基线 `pnpm verify`
5. 复述 `status.md` 的 `next` 与改法，再开始修改

## 6. 收工流程

1. `pnpm verify:full`
2. 做了真实客户端验收 → 写 `docs/acceptance/<日期>-<主题>.md`（命令、环境、数据、结论、边界）
3. 更新 `docs/status.md`
4. 在 `docs/handoff/<日期>.md` 追加五行：改了什么 / 未验证什么 / 踩过的坑 / 下一步第一条命令 / 证据位置
5. 提交 `<type>(<W编号>): <说明>`，再 push

## 7. 完成度用语

| 用语 | 含义 |
|---|---|
| 已配置 | 仅有依赖、常量或静态数据 |
| 骨架 | 类型或入口存在，未达到可玩 |
| 已实现 | 运行时逻辑存在且有自动化测试覆盖 |
| 已验收 | 真实客户端按验收脚本跑通，并有验收记录 |

不得用"已实现"描述"已验收"，也不得用"测试通过"代替真实联机结论。
