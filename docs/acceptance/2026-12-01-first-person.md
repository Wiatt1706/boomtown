# 第一人称视角验收（2026-12-01）

## 改动

- `apps/web/src/app/game-scene.tsx`
  - `CameraRig` 从第三人称跟随改为第一人称：相机放在 `st.pos + EYE_HEIGHT`，`EYE_HEIGHT = 1.55` 与服务端 `COMBAT.GUARD_EYE_HEIGHT_M` 对齐；朝向直接由 `look.yaw/pitch + 后坐弹簧` 写入 `YXZ` 欧拉角，屏幕中心即弹道方向。
  - 移除第三人称的相机距离（8.5m / ADS 4.2m）、距离插值与 `lookAt`，保留 Walk Bob、后坐弹簧、受击震屏、Sprint/ADS FOV。
  - 本地 Actor 的身体模型隐藏（远端玩家不受影响），避免头盔/躯干挡视线。
  - 新增 `FirstPersonWeapon`：武器挂在相机局部坐标，支持开火后坐、枪口闪光/点光源、换弹下沉侧翻、切枪收枪、镜头转动滞后的武器摆动、ADS 收拢并在准心下方压枪，以及枪身补光。
  - 抽出 `WeaponModel`，第一人称与第三人称共用同一套几何，避免两份枪模型漂移。

## 验证环境

- 服务端：已在 `:9208` 运行（`pnpm dev:server`）
- Web：`next dev` 已在 `:3001` 运行，浏览器热更新到最新代码
- 客户端：桌面浏览器 738×426 视口，房间内 4 名玩家（Boss + 3 守卫）

## 断言与结果

| 断言 | 结果 |
| --- | --- |
| 画面进入第一人称（render probe camera y = 1.55） | PASS |
| 本地身体不再出现在画面中，枪械 viewmodel 位于右下方、轮廓完整 | PASS |
| 场景、HUD、准心、Boss 血条正常渲染，无黑屏 | PASS |
| 右键 ADS：`pointerLockElement = canvas`，枪身向中轴收拢并下压，准心区域不被遮挡 | PASS |
| 控制台无 `error`（仅 THREE 弃用警告与 render probe 日志），帧率 58～61 FPS | PASS |

## 证据

- 截图（gitignore 目录）：[`.screenshots/first-person-2026-12-01.jpg`](../../.screenshots/first-person-2026-12-01.jpg)
- 自动化：`pnpm typecheck` 通过；`pnpm test` 54/54 通过。

## 边界与未验证

- 无头 Edge 可直接获得指针锁，已用 CDP 注入鼠标左键/右键验证第一人称与 ADS 构图；但未做真人鼠标的转身手感、快速甩枪与长时间眩晕评估。
- 未在真机 GPU（非 swiftshader）上复测；未验证与墙体紧贴时 viewmodel 的穿墙表现（当前仍是主相机直接渲染，没有独立 viewmodel 相机与深度清理）。
- 生产构建本轮未重跑：验收时 `next dev` 正在 `:3001` 运行并占用 `.next`，仅做了 typecheck + 运行时浏览器验收。

## 追加 · 操作手感优化

针对反馈「操作一阵一阵、有颤抖、像联机延迟」，做了五处调整：

1. `PerformanceGovernor` 改为单向降档：每 2 秒评估，连续两个窗口低于 48FPS 才降 0.15 dpr，不再自动回升。旧逻辑在 58FPS 附近会 1.3 ↔ 1.4 反复改分辨率，每次都要重分配画布缓冲，形成约 1 秒一次的周期性顿挫。
2. Walk Bob 幅度下调（走 2.8cm / 冲刺 5cm，横向 1.4/2.8cm）、频率 8/11Hz，并加入 10/s 的起停权重平滑，消除松键瞬间 bob 骤然归零的「抖一下」。
3. 停止后的服务端校正加入 0.35m 死区，落定时间改为 400ms + smoothstep。原逻辑每次松键都把 0.1～0.3m 的网络领先量拉回，表现为「停下来又往前滑一下」，体感接近联机回弹。
4. HUD 增加关键值签名：HP、弹药、武器、Boss 血量/阶段、回合、玩家列表不变时，从 10Hz 降到 2Hz 刷新；关键值变化时仍保持 10Hz。减少稳定的行走/战斗期间每 100ms 一次的整页 reconciliation。
5. 武器摆动幅度从 3.5cm / 3cm 降到 2.2cm / 1.8cm，响应速率 9/s → 12/s，降低镜头转动时枪械的抖动感。

验证：`pnpm --filter @boomtown/web typecheck` 通过；`pnpm test` 54/54 通过；无头 Edge + CDP 复查场景/HUD/枪械渲染正常，`Runtime.exceptionThrown` 为 0。真人主观手感与弱网环境仍需试玩确认。

## 追加 · 第二轮手感（持枪抖动与冲刺）

针对「手持枪械仍抖、按住冲刺再松手太夸张」：

1. **去掉 viewmodel 额外 bob**：原来用服务端 15Hz 快照的 `actor.velocity` 判断走路/冲刺并推进 bob 相位，速度在阈值附近抖动时相位走走停停，正是持枪抖动的来源。现在枪只继承相机 bob，摆动改由镜头角速度驱动（`yawRate * 0.0032`，低通 14/s），与帧率无关。
2. **相机先于武器更新**：`CameraRig` 的 `useFrame` 设为 priority `-1`，保证武器拿到的是本帧相机姿态而不是上一帧，消除高速转身时枪比镜头慢一帧的抖动。
3. **冲刺不再瞬间跳变**：FOV 增量 12° → 6°，过渡速率 10/s → 5/s；bob 幅度/频率用 `sprintBlend` 在 6/s 内平滑混入（走路 2cm@8Hz ↔ 冲刺 3.2cm@10Hz），不会按住 Shift 的那一帧突然放大。
4. **冲刺收枪**：新增 9/s 的收枪权重，枪身下压 7.5cm、枪口下压约 7°、轻微侧倾，松手平滑回位；ADS 时自动取消，更接近企业级 FPS 的冲刺姿态。

截图证据：[`.screenshots/sprint-pose-2026-12-01.jpg`](../../.screenshots/sprint-pose-2026-12-01.jpg)（按住 W+Shift 时的姿态与 FOV）。

## 追加 · 视角漂移与随机状态修复 + HUD v2

### 现象与根因

| 现象 | 根因 | 处理 |
| --- | --- | --- |
| 旋转时突然漂移、不受控制 | ① 指针锁定切换后部分浏览器会给出异常大的 `movementX`；② 手柄轮询对所有 connected 设备读取 `axes[2]/[3]`，摇杆漂移或方向盘/踏板等非标准设备会让镜头持续自转 | 单次视角增量限幅 ±180px；锁定切换后丢弃 1 个 mousemove；手柄径向死区 0.22 + 二次曲线；只有 `mapping === "standard"` 的手柄才吃右摇杆视角 |
| 有时候不能开枪 | 指针锁定失败时不触发 `pointerlockerror` / 不 reject 的内嵌 WebView 会永远停在「申请锁定」分支；另外 BOSS 身份本身不能开枪 | `requestPointerLock` 的 Promise 失败与 450ms 超时都降级为拖拽视角；BOSS 身份在 HUD 明确展示 Q/F 技能 |
| 有时候没有准星 | 原逻辑 BOSS 角色不渲染准星 | BOSS 也渲染准星，改为橙色圆环样式 |
| 有时候没有怪物 | 小怪只在 FIGHTING 阶段生成，回合间隙/准备阶段本来就没有 | 行动目标文案明确写出阶段；FIGHTING 时显示「机械单位 N」计数 |

### HUD v2

- 顶部：品牌 + 连接状态/人数 + 设置；罗盘保留。
- 左上：行动目标（阶段、回合、倒计时、目标文案、机械单位计数）。
- 左侧：小队列表（角色、存活状态、连接状态，不再显示坐标）。
- 中上：BOSS 名称/阶段/百分比与细血条。
- 左下：生命大数字 + 血条 + 灼烧/复活标签。
- 右下：武器名 + 大号弹药 + 弹匣刻度（BOSS 为 Q/F 技能与冷却）。
- 交互提示移到屏幕下方居中，移除底部整排按键说明与坐标等调试信息。

证据：[`.screenshots/hud-v2-2026-12-01.jpg`](../../.screenshots/hud-v2-2026-12-01.jpg)。验收选择器（`local-hp`/`local-ammo`/`boss-hp`/`local-position` 等）全部保留；typecheck 通过、54/54 测试通过、浏览器复查 0 运行时异常。
