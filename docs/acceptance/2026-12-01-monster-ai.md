# 验收：AI 小怪（服务端权威）（2026-12-01）

## 目标

参考项目里有成群的杂兵，本作此前只有「Boss + 守卫」二元角色，广场因此显得空。
本次新增**服务端权威的小怪 AI**：小怪由服务端 tick 决策（巡逻 → 侦测 → 追击 → 近战 → 脱战返回），
客户端只按快照渲染，不参与任何决策、不产生本地伤害。

## 实现

### 协议（`packages/shared/src/protocol.ts`）

- `ActorSnapshotSchema` 新增 `kind: "player" | "monster"`，**带 `.default("player")`**，旧服务端快照仍可解析。
- 新增服务端事件 `monster_attack { monsterId, playerId, damage, atMs, origin }`，只用于客户端反馈（受击音效）。
- 新增 `MONSTER` 常量（`packages/shared/src/index.ts`）：侦测半径 18m、视锥半角 0.55π、贴身必察觉 4m、
  追击记忆 3.5s、脱战半径 26m、巡逻 1.5 m/s、追击 3.4 m/s、转向 7 rad/s、HP 64、近战 1.9m / 8 伤害 / 1.2s 间隔、复活 5s。

### 服务端（`apps/game-server/src/actor-manager.ts`）

- 小怪与玩家 Actor 分表（`monsters` Map），**不进入 `room.players`**，因此不影响席位、复活、Boss 轮换等既有逻辑。
- 生成数据来自地图 `TOWN_SQUARE.gameLayer.spawners`（现为 2 组 × 3 只 = 6 只），回合 `round_started` 时生成，
  `phase_changed` 到非 `FIGHTING` 阶段时清空。
- 状态机：`patrol`（出生点半径 5m 四个路点循环）→ `chase`（追最近的守卫）→ `attack`（进入 1.9m 后按 1.2s 间隔结算）
  → `return`（离家超过 26m 或丢失目标 3.5s 后回出生点）。玩家处于出生保护期时不会被锁定。
- 侦测需要**视线无遮挡**（复用 `rayWallDistance`），所以隔墙不会被发现；贴身 4m 内忽略视锥。
- 伤害只走服务端：`monsterStrike` 直接扣 `ActorState.hp`，归零时把 `playerId` 塞进 `CombatOutcome.killedGuards`，
  与践踏击倒走同一条 `guard_down` / 复活链路。
- 守卫射击：小怪与 Boss **共享同一条弹道**，取最近命中，再与墙体距离比较；命中后按武器伤害扣血，
  死亡的扣 `respawnAtMs = now + 5000`，到点在原地满血复活（`mode = return`，走回出生点）。

### 客户端（`apps/web/src/app/game-scene.tsx`）

- 新增 `MonsterSlot`（6 个固定槽位 + `pickActor(actors, "monster", i)`），与玩家槽位分开分配，互不挤占。
  模型：低重心深色躯体 + 背甲 + 獠牙下颚 + 两枚自发光红眼 + 前伸双臂与爪尖 + 地面红环；移动时躯体起伏与前倾，
  静止时缓慢呼吸；受击瞬间红眼熄灭 90ms。
- 小怪位置走与远端玩家相同的快照插值（`INTERP_DELAY_MS`），因此没有额外的新抖动来源。
- HUD/预测链路不受影响：玩家 Actor 槽位改为 `pickActor(..., "player", i)`，与原先按索引取数组等价。

### 顺带修复：角色模型朝向

建模时正面朝 `+Z`（护目镜、枪口、靴尖都在 `+Z`），而玩法约定的前向是 `-Z`（`lookDirection` 与相机都在 `-Z` 侧）。
原先 `rotation.y = yaw` 会让角色**背对移动方向、枪口对着镜头**。现统一补 `MODEL_YAW_OFFSET = π`，
玩家与小怪共用同一约定。

## 验证

`pnpm verify:full`：typecheck ok · **test 54/54**（新增 3 条）· `next build` ok。

新增测试（`apps/game-server/src/actor-manager.test.ts`）：

| 用例 | 结论 |
|---|---|
| 回合开始按新角色重置出生点和 HP，并按地图配置生成小怪 | 6 只，全部满血 |
| 小怪侦测到守卫后追击，并按服务端间隔造成近战伤害 | 追击成立，扣血总量与 `monster_attack` 事件伤害之和逐点相等 |
| 守卫射击可击杀小怪，小怪按复活冷却重新出现 | 2 发手枪击杀，5.5s 后满血复活 |
| 非战斗阶段清空小怪，避免下回合残留 | 6 → 0 |

真实客户端验收（`tools/acceptance/monster-ai-two-client.mjs`，Edge + CDP + 真实 geckos.io，无网络 mock；
生产构建 `next start` :3001 + `dev:server` :9208，两次独立运行）：

| 指标 | 运行 1 | 运行 2 |
|---|---|---|
| Actor 总数（玩家 + 6 小怪） | 9 | 10 |
| 守卫血量（未使用任何 Boss 技能） | 100 → **92** | 100 → **92** |
| 平均 FPS | 56.4 | 57.4 |
| 中位帧间隔 / p95 | 16.7ms / 16.8ms | 16.7ms / 16.8ms |
| 运行时异常 / 控制台错误 | 0 | 0 |

说明：守卫全程没有放技能、Boss 客户端也没有操作，因此掉血只可能来自服务端小怪 AI；`monster_attack`
事件与快照扣血一致，证明伤害链路是权威的。

## 边界与未验证

- **视觉未取证**：本机当前没有可交互桌面会话，`Page.captureScreenshot` 抓不到 WebGL 合成层
  （基线构建同样抓不到，`CopyFromScreen` 报 `The handle is invalid`），因此小怪外观、角色朝向修复
  都没能截图确认，需要有人在有显示的环境里看一眼。逻辑与数值部分不受影响。
- 小怪不阻挡玩家移动、不互相阻挡，也没有寻路（撞墙时按 X/Z 分轴滑行），因此绕大型建筑可能贴墙。
- 小怪不攻击 Boss，Boss 技能（践踏/喷射）也不对小怪结算。
- 未验收：多人同屏（4+ 名守卫）时的小怪仇恨分散、弱网下的追击表现、真人试玩手感。
- `MONSTER` 数值均为首版，等真人试玩后再调 TTK 与压力。
