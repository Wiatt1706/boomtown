# 当前状态

```yaml
updated: 2026-12-03
phase: W12-10 草原生态系统移植已实现（草叶几何 + 弹簧阻尼踩踏场 + 实例化野花）
next_id: W12-11
gate: test 65/65 · typecheck ok · 浏览器 medium 档 calls 313 / tris 738k / programs 52 / errors 0 · 踩踏手感未做真人复核
blocked: none
```

## 本阶段已完成

- **W1** 协议升级到 v3：快照含 `bossPhase`/`burnUntilMs`，`skill_started` 含起点、效果结束与作用距离，新增 `boss_phase_changed`。
- **W2** 10 秒首次准备、2 人开战、公平队列轮换、一次性特殊结算、守卫无限复活。
- **W3** 30 秒席位保留、Token 校验与轮换；浏览器 `sessionStorage` 刷新恢复；重复 `join` 已幂等。
- **W4** 服务端权威 Actor 移动、射击、践踏；客户端第三人称瞄准、弹道与践踏预警；双端已验收射击扣血、Boss 击破结算、Boss 轮换、践踏击倒与自动复活。
- **W5** 三把枪的伤害/射速/弹匣/备弹/换弹/射程、武器架拾取、弹药箱补弹；喷射（方向锁定、直线命中、灼烧 DoT）与 60%/30% 阶段切换。**W5-02 平衡校准**：`baseHp` 36000 → 180000（每名守卫 20000），依据确定性模拟把 9 守卫机械上界 TTK 锁到 170s（旧值仅 34s）；1/3/9 守卫分别为 265s / 184s / 170s，线性缩放成立。
- **W6** 同一份 `TOWN_SQUARE` 驱动服务端碰撞与 R3F 渲染；补齐 9 个守卫出生点、5 个弹药箱、4 个武器架与喷泉/长椅/路灯/树木/花箱渲染。
- **W9** 连接状态、六态、在线人数、角色、坐标、Boss 血条与阶段、本地血量、弹药、换弹、复活倒计时、践踏/喷射双技能冷却、灼烧状态、命中反馈、回合结算面板与合成音效已验收。
- **W10** 51 个自动化测试通过（新增 `balance.test.ts` 平衡回归）；移动、战斗、M2 三客户端与多客户端负载脚本入库；10 标签同局 `10 Actor`、控制台 0 错误已验证。
- **W10 客户端缺陷修复（2026-12-01）**：重连定时回调里的 `channel.close()` 异常不再打断重连链；局域网 IP + HTTP（非安全上下文）下 `crypto.randomUUID` 缺失时改用 `crypto.getRandomValues` 兜底。`baseHp=180000` 下三端 M2 验收复跑通过（135s 触发二阶段、喷射命中 100→27 并灼烧）。
- **W10 移动回弹修复（2026-12-01）**：客户端预测 + 服务端快照校正改为「大偏差才吸附」（`SEPARATION_SNAP_M = 1.2`），消除每 15Hz 快照把角色往回拽 0.3～0.6m 的周期性回弹；客户端预测补齐与服务端逐字一致的建筑/边界碰撞、对角线归一化、Boss 不享受 Sprint；出生点改为惰性对齐；`Space` 纳入移动键集合（跳跃生效）。已验收：按住 W 逐帧坐标单调不增、松开无回弹。见 [`docs/acceptance/2026-12-01-movement-snapback.md`](./acceptance/2026-12-01-movement-snapback.md)。
- **W10 移动二次修复（2026-12-01）**：真人复测仍报卡顿/回弹，再修三处确定性来源——① 丢弃 UDP 乱序旧快照（旧快照会把本地位置拽回过去）；② 移除命中 `frozenUntil` 冻结（射击/被击时角色与镜头硬停 55ms）；③ HUD 的 setState 从 15Hz 节流到 10Hz（Canvas 仍用 ref 每帧读取）。校正策略改为「死区 0.8m 内不动 / 超出缓速消化 / 3m 以上瞬移」。定量验收：57.8～58.2 FPS、中位帧间隔 16.7ms、前进期与松键后 Z 回退均为 0 次。

- **W10 射击手感升级（2026-12-01）**：Walk Bob（走路 10Hz ±5cm / 冲刺 14Hz ±9cm）、右键 ADS（FOV 70°→45°、相机 8.5→4.2、灵敏度 0.35x、禁用 Bob）、View Kick + Recovery（0.012 rad 上抬，22/s 指数回落）、动态 FOV（基准 70° / 冲刺 82° / ADS 45°）。随后补齐：角色手持武器模型（枪身/枪管/弹匣/握把/双手）、开火后坐与枪口闪光、R 换弹 650ms 下沉侧翻动画、准心扩散（idle 0 / 行走 4.5px / 冲刺 8px / 跳跃 10px / ADS 0px + 开火抖开）、脚步与换弹音效。验收 PASS：武器可见、准心扩散三态正确、换弹动画生效。

- **W10 视角稳定性 + HUD v2（2026-12-01）**：① 视角漂移：mousemove 单次增量限幅 ±180px、锁定切换后丢弃首帧；手柄改径向死区 0.22 + 二次曲线，且仅标准映射设备读取右摇杆；② 不能开枪：`requestPointerLock` 的 Promise 失败与 450ms 超时都会降级为拖拽视角；③ BOSS 也渲染准心（橙色圆环），并在 HUD 明示 Q/F 技能；④ 目标文案写出战斗阶段，FIGHTING 显示「机械单位 N」；⑤ HUD 重做为极简战斗布局：顶部品牌/状态、左上目标、左侧小队、中上 Boss 血条、左下生命、右下弹药/技能，移除坐标与底部按键条。typecheck 通过、54/54 测试通过、浏览器复查 0 异常。见 [`docs/acceptance/2026-12-01-first-person.md`](./acceptance/2026-12-01-first-person.md)。

- **W10 手感第二轮（2026-12-01）**：① 去掉 viewmodel 基于服务端 `actor.velocity` 的额外 bob（15Hz 阈值抖动会让枪走走停停），摆动改为镜头角速度驱动；② `CameraRig` 的 `useFrame` 设 priority `-1`，保证武器使用本帧相机姿态；③ 冲刺 FOV 增量 12°→6°、过渡 10/s→5/s，bob 幅度/频率用 `sprintBlend` 平滑混入（2cm@8Hz ↔ 3.2cm@10Hz）；④ 新增冲刺收枪姿态（下压 7.5cm、枪口约 7°、轻微侧倾，ADS 自动取消）。typecheck 通过、浏览器复查 0 异常。截图见 [`.screenshots/sprint-pose-2026-12-01.jpg`](../.screenshots/sprint-pose-2026-12-01.jpg)。

- **W10 操作手感优化（2026-12-01）**：针对「操作一阵一阵、颤抖、像联机延迟」反馈：① `PerformanceGovernor` 改为只降不升（2 秒窗口、连续两次 <48FPS 才降 0.15 dpr），消除 58FPS 附近 dpr 反复调整造成的周期性重建画布；② Walk Bob 下调到 2.8/5cm、8/11Hz，并做起停权重平滑；③ 停止后的服务端校正加 0.35m 死区、400ms smoothstep，消除松键后向前滑动的回弹感；④ HUD 关键值签名，未变化时从 10Hz 降到 2Hz 刷新，减少全页 reconciliation；⑤ 武器摆动幅度与响应下调。typecheck 通过、54/54 测试通过、浏览器复查 0 异常。见 [`docs/acceptance/2026-12-01-first-person.md`](./acceptance/2026-12-01-first-person.md)。

- **W10 第一人称视角（2026-12-01）**：守卫（含本地 Boss）视角从第三人称跟随改为第一人称：相机固定在眼位 `1.55m`（与服务端 `GUARD_EYE_HEIGHT_M` 一致，准心与弹道同源），移除第三人称距离/插值，本地身体模型隐藏；新增 `FirstPersonWeapon` 枪械 viewmodel（开火后坐、枪口闪光、换弹/切枪动画、镜头滞后摆动、ADS 拉回中轴、近距离补光），并抽出 `WeaponModel` 与第三人称共用几何。桌面浏览器验收：render probe `camera y = 1.55`、枪械可见、HUD 正常、控制台 0 error、58～61 FPS。见 [`docs/acceptance/2026-12-01-first-person.md`](./acceptance/2026-12-01-first-person.md)。

- **W10 视觉体系移植（2026-12-01）**：参考 `几猫国产3A大作_V1.html` 的设计资产。已落地：① 设计 token（`--ink/--bone/--signal/--alarm/--steel`、统一动效曲线 `cubic-bezier(.2,.7,.2,1)`、中文优先字体栈）；② 全屏胶片颗粒（SVG feTurbulence，零依赖）；③ 低血量晕影升级为双层渐变 + 1.5s 心跳脉冲；④ `local-hud` 与所有 HUD 卡片统一为暗色玻璃 + 信号橙 + tabular-nums。⑤ `PostFX`（three 自带 EffectComposer + UnrealBloomPass）**默认关闭**，`?fx=1` 开启——实测无 GPU 加速时 bloom 使 57.8→4.2 FPS，故流畅度优先。验收：默认配置 59.9 FPS / 帧间隔 16.6～16.8ms。

- **W10 AI 小怪（2026-12-01）**：新增服务端权威小怪：协议 `ActorSnapshot.kind`（缺省 `player`，兼容旧服务端）+ `monster_attack` 事件 + `MONSTER` 常量；服务端小怪独立分表，按地图 `spawners`（2 组 × 3 只）在回合开始生成，状态机 `patrol → chase → attack → return`（侦测 18m / 视锥 0.55π / 贴身 4m / 视线遮挡 / 脱战 26m / 复活 5s），近战伤害走既有 `killedGuards` 链路，守卫子弹与小怪共享弹道取最近命中。客户端 `MonsterSlot` 固定 6 槽位渲染（红眼、红环、起伏待机、受击熄灭）。顺带修复角色模型朝向（建模正面朝 +Z，补 `π` 才对上 `-Z` 前向，原先是背对移动方向）。已验收：9～10 Actor 同屏、守卫被小怪扣血 100→92、56.4/57.4 FPS、p95 16.8ms、0 运行时错误；视觉因本机无交互桌面会话未能截图取证。见 [`docs/acceptance/2026-12-01-monster-ai.md`](./acceptance/2026-12-01-monster-ai.md)。

- **W11-01 渲染基线与自动画质（2026-12-02）**：画质从「低/中/高」扩展为「自动/低/中/高」；`settings.ts` 新增 GPU 探测（SwiftShader/移动 GPU→low，Intel→medium，NVIDIA/AMD/Apple→high）与像素预算（low 1.5M / medium 4.2M / high 6.0M）；`game-scene.tsx` 用 `RenderBudget` 替换只降不升的 `PerformanceGovernor`（显式档位只降 dpr，auto 才允许 high→medium→low），并新增 `?stats=1` 指标覆盖层（GPU/buffer/档位/dpr/avg/median/p99/calls/tris/programs/errors）。修复 composer 每个 pass 重置 `renderer.info` 导致高画质 `calls=1` 的统计问题。实测：Intel UHD 单客户端 medium `dpr 1.40 / 60FPS / p99 23.4ms`；auto 正确落「中」；high `dpr 1.50 / 57FPS`，low `dpr 1.00 / 60FPS`，errors 0；SwiftShader auto 落「低」并把 dpr 从 1.00 降到 0.80；4K 模拟下 medium canvas 压到 `2732×1537`（约 419.9 万像素，未超 4.2M 预算）。边界：auto 的 high→medium→low 档位降级未实测；双客户端脚本因 :9208 遗留房间已有 7～8 人未能作为本次结论。见 [`docs/acceptance/2026-12-02-quality-auto.md`](./acceptance/2026-12-02-quality-auto.md)。

- **W11-03/04 弹道起点、准心与道具碰撞（2026-12-02）**：本地弹道改为从枪口世界坐标出发（`ShotTracerState.local` + 相机局部枪口偏移），不再从屏幕中心/脸部射出；准心重做为四臂 + 中心点 + 外环，ADS 时变橙、间隙 4→2px、外环 26→22px，修复 `--signal-hot` 未定义导致 ADS 四臂透明；红点镜增加镜筒/镜片/红点/护翼。`packages/world` 新增 `WORLD_SOLIDS`（建筑 + 喷泉/长椅/木箱/路灯/树/花箱/弹药箱/武器架 AABB），服务端移动与射线、客户端预测共用同一份数据；新增「中央喷泉不可穿过」测试。场景加建筑基座/门框/雨棚/招牌/屋顶女儿墙、喷泉池沿/水柱、长椅板条、木箱边框、多层树冠、花箱土壤与多色花。`pnpm verify` 55/55，浏览器 errors 0。边界：未做真人完整对局与客户端/服务端逐帧碰撞对比；曳光线完整帧未截图；喷泉只挡移动、不挡 1.55m 子弹；道具 AABB 四角有轻微空气墙。见 [`docs/acceptance/2026-12-02-combat-visual-collision.md`](./acceptance/2026-12-02-combat-visual-collision.md)。

- **W10-01 弱网注入与网络遥测（2026-12-02）**：WebRTC DataChannel 走 UDP，CDP 的 `Network.emulateNetworkConditions` 只作用于 HTTP/WebSocket，因此改为客户端等价注入——新增 [`net-sim.ts`](../apps/web/src/app/net-sim.ts)：`?net=150,5`（单程 150ms + 5% 丢包，`?net=latency:200,loss:5,jitter:20` 亦可）让下行服务端事件统一延迟交付、其中快照再按概率丢弃，上行 input 与 ping 延迟发出/按概率丢弃（reliable 的射击/切枪/技能/交互不参与丢包）。遥测经 `window.__boomtownNet.stats()` 暴露：上行发送速率/丢包、服务端应用速率（读自己 Actor 的 `sequence`）、下行原始到达与交付速率、间隔分位、tick 间隔、乱序丢弃、注入滞后、ping/pong RTT。新增 [`tools/acceptance/weak-network.mjs`](../tools/acceptance/weak-network.mjs)（两个独立浏览器进程 + `?render=0` 去掉软件渲染干扰）。**150ms/5% 七项检查全部通过**：输入 26.7~30.3 次/秒、发送端丢包 3.6%、服务端应用 30.6 次/秒、注入滞后 p95 50.5ms、RTT p50 486ms（≈2×150 + 宿主开销）、交付/原始快照比 7.4/7.9 且乱序 0、12s 位移 13.4m、0 控制台错误。**未判定**：服务端 15Hz 快照节奏——测量期间整机 CPU ≈91%，服务端 tick 实测降到 7.9Hz；**未取得**：200ms/5% 数据点（该次浏览器被 CPU 饿死，数据无效）。见 [`docs/acceptance/2026-12-02-weak-network.md`](./acceptance/2026-12-02-weak-network.md)。

- **W12-01 场景道具模型资产管线（2026-12-02）**：新增 [`apps/web/public/models/manifest.json`](../apps/web/public/models/manifest.json)（`kind → { file, scale, yawDeg, yOffset, shadows }`）与 [`apps/web/src/app/assets.ts`](../apps/web/src/app/assets.ts)：清单运行时拉取、`three` 自带 `GLTFLoader` 加载（不新增依赖）、同文件共享缓存、克隆实例化（缩放/朝向/阴影）、失败静默回退；`PropMesh` 命中清单渲染 GLB，否则走原 `ProceduralProp`，零资产时画面与接入前等价。开发期用 `PROP_SOLIDS`（`packages/world` 新导出）比对模型包围盒与碰撞盒并告警，碰撞数据仍由服务端权威。已用临时测试 GLB 在真实客户端跑通全链路（控制台打出 `fountain 模型 0.84×0.95×0.84m / 碰撞 4.60×1.20×4.60m`），测试资产已删、`props` 保持为空。见 [`docs/acceptance/2026-12-02-model-asset-pipeline.md`](./acceptance/2026-12-02-model-asset-pipeline.md)。

- **W12-10 草原生态系统移植（2026-12-03）**：把参考单文件 `botw_stylized_grassland_diorama.html` 的草地做法落到本仓库，新增 [`scene/grassland.tsx`](../apps/web/src/app/scene/grassland.tsx)，替换原「贴图卡片」草地与野花（旧 `GrassField` / `WildflowerField` 及草/花图集代码已删除，约 700 行）。① **真草叶几何**：分段带状面（主草 4 段 / 高草 5 段）+ `InstancedMesh`，逐株朝向、倾角、宽度、高度、色相；主草层贴地铺满、高草穗只长在开阔草甸且草尖泛暖金。顶点着色器实现世界坐标多阶阵风、根部 AO 渐变、叶片法线与向上法线融合、逆光/侧逆光次表面透光，末尾接 `tonemapping_fragment` + `colorspace_fragment` 与场景色调一致。② **2D 弹簧阻尼踩踏场（160×160，`DataTexture`）**：所有角色（守卫 / Boss / 小怪）每帧按速度施加径向 + 拖曳冲量，草被压弯后按胡克定律回弹；Boss 半径 2.9m、守卫 1.05m，力度按弹簧稳态反推到全速约 0.5m 压弯。③ **撒点与地表一致**：0.5m 预计算遮罩（广场 / 十字主路 / 环城路 / 建筑 / 道具）双线性采样，草线不出现在石板与道路上，边缘按遮罩系数自然变矮；树冠下草色转深。④ **实例化野花**：雏菊 / 薰衣草 / 金凤花 / 粉花四种低面数几何（茎 + 花冠 + 花芯烘焙顶点色），与草共用风场时钟摆动，4 个 draw call。⑤ 数量按画质档位：low 16k+1.8k、medium 30k+3.6k、high 46k+5.8k 草叶，野花 400/700/1000；场景状态改由 `game-scene` 的 `sceneStateRef` 传入。验证：`tsc --noEmit` 通过；浏览器（headless Edge / Vega 8 / medium）截图确认草叶与薰衣草可见、GPU errors 0、programs 52、calls 313 / tris 738k。**未验证**：真人跑动时的踩踏拖尾与回弹手感、真实 GPU 帧率、低/高画质档位实机表现。

- **W12-09 Boss 镜头跟随与动态模糊（2026-12-03）**：① 镜头轨道偏航改 18/s 平滑，快速转身时相机围绕 Boss 的角度略慢于鼠标，不再硬甩；② 移动时镜头距离 +1.2m、FOV +3°（指数插值），强化巨兽位移体量；③ 新增 Boss 专属动态模糊：`ShaderPass` 7 采样屏幕空间方向模糊，方向/强度由镜头角速度逐帧驱动，静止时整 pass 关闭；medium/high 档启用，low 档关闭。④ medium 档仅在 Boss 视角创建 composer，守卫视角保持直接渲染，避免常驻后处理开销。实机验证：转向帧出现方向性拖影、静止帧恢复锐利，60fps / calls 418 / 0 shader 错误。

- **W12-08 Boss 可见性修复与测试模式（2026-12-03）**：① 定位并修复 Boss「永远不可见」的根因——`BossAvatar` 外层容器写死 `visible={false}`，运行时代码只打开了子节点；移除后 T-Rex 在正式对局与第三人称视角正常出现（`?stats=1` 下 60fps / calls 365 / tris 415k / errors 0）。② Boss 材质新增「积木砖缝」：用蒙皮前的绑定空间 `position` 生成约 0.5m 砖格，逐格 ±9% 亮度差 + 边缘 12% 暗缝，动画时纹理随网格变形；flatShading + 玩具配色叠加后形成积木恐龙质感。③ 守卫恢复投影（单材质后阴影 draw call 仅 9 次）。④ 新增测试模式 `?test=1`：底部面板或 T 键在 Boss/守卫间自由切换；服务端新增 `debug_set_role`，仅在非生产环境接受，切换后经 `round_started` 重置 Actor 与怪物，至少 2 名玩家进入 FIGHTING 后可用。已实机验证：面板切成 Boss → 第三人称绿色 T-Rex + 巨兽面板；切回守卫 → 第一人称手枪视图；两端 console 0 error。

- **W12-07 骨骼角色与植被质感（2026-12-03）**：① 守卫改用 Quaternius 卡通小镇人物 GLB（CC0，11 段骨骼动画），9 套配色；材质分组烘焙进顶点色，draw call 45→9；按速度/离地/死亡/复活切换 Idle/Walk/Run/Jump/Death，动画时间随移速缩放。② Boss 改用 Quaternius T-Rex GLB，flatShading + 玩具塑料配色，按技能事件触发 Attack，死亡/跳跃/移动全骨骼驱动；旧程序化 Boss 仅作加载后备；背部弱点独立发光体随 Boss 位姿；本地 Boss 朝向做 18/s 平滑，巨兽转身有重量。③ Boss 第三人称相机专业化：越肩偏移 1.15m、俯仰自适应高度、遮挡时 34/s 即时收镜/解除后 11/s 拉回、FOV +6、低频步态起伏与侧倾；移动速度由预测位移反推驱动 Walk/Run。④ 植被重做（`scene/vegetation.tsx`）：3800 簇 6 叶低面数草 + 三种野花（雏菊/罂粟/薰衣草）全部 InstancedMesh；顶点着色器两级风摆（世界坐标相位）+ 相机距离平滑 LOD。⑤ 地表 `createTerrainMaterial` 增加大尺度草场色差、枯草斑块、两层高频噪声 + 256px 细节贴图（150 次重复），消除大色块塑料感。⑥ 树木/灌木按道具序号获得不同朝向/倾斜/尺寸/叶冠色相，叶冠材质注入世界坐标风摆且禁止 StaticBatcher 合并。浏览器实测 52～61fps / calls 415 / tris 412k / errors 0；`guard-cartoon.glb` 卡通守卫已截图确认，Boss 因对局中始终在视野外未取得截图。

- **W12-06 专业级视觉与射击一致性（2026-12-02）**：① 移除相机后坐弹簧，后坐只作用于视图模型——准心=相机前向=服务端弹道方向严格同源；本地曳光/弹孔/命中火花按「服务端弹道方向 × 命中距离」从相机重投影，贴墙/墙角不再出现视差。② 阴影相机跟随镜头（2m 对齐）并收紧到 ±40m，中画质有效精度提升约 2.25 倍；新增反向暖色补光、normalBias，暗部不再死黑。③ 草花重做：2200 簇三叶草（顶点色根深尖浅）+ 420 朵五瓣花，共用 1 个 `onBeforeCompile` 风场材质，单 draw call 摆动；实例色做色相变化。④ 云层改为天空 shader 内的 FBM 域扭曲 + 太阳银边（单 pass、无贴图），画质档位控制倍频。浏览器实测 60fps、243k tris、0 console error。

- **W12-05 Boss 操作体验（2026-12-02）**：本地 Boss 改第三人称（后拉 12.5m/高 6.2m，相机遮挡自动拉近）；移动碰撞半径 1.8→1.15m，Boss 忽略 1.5m 以下道具与细杆；Boss 命中改为 12 球体体积命中 + 弱点优先；本地弹道统一从服务端权威起点出发，修复贴墙/墙角「枪口视差」；新增践踏红圈、喷射走廊/光束预警与 Boss 施法震屏；Boss 独立「巨兽作战面板」（Q/F/R、范围、冷却、硬直）；修复 Boss 按 R 误触发换弹；触屏控件挂载后再渲染，消除 SSR 水合差异。浏览器实测：第三人称巨兽可见、Q 红圈出现、60FPS。

- **W12-04 守卫手感与碰撞（2026-12-02）**：基础移速 6→5.0 m/s、冲刺倍率 1.4→1.25（≈6.25）、地面加速 50 / 摩擦 7；walk bob 与冲刺 FOV 同步收敛。碰撞由「AABB 外扩方盒」改为圆 vs AABB，新增异常重叠推出 `depenetrateCircle` 与双轴受阻时的绕角辅助 `resolvePlanarMove`（服务端/客户端共用，纯正向顶墙仍会停住）。测试走位改用冲刺以对齐旧的帧数假设；`pnpm --filter @boomtown/game-server balance` 机械上界 144.2s。

- **W12-03 专业级 Boss（2026-12-02）**：① 新增追踪导弹（4 枚、弧线追踪、可被任意子弹拦截、撞墙/落地/超时溅射，快照 `missiles` + `missile_detonated`）；② 弱点与硬直（头 2.2×、背部核心 3.0×，核心累计 1200 硬直值 → 6s 硬直 + 12s 免疫，硬直期间禁移动/施法且受伤 ×1.35，`boss_stunned` + `stunnedUntilMs`）；③ P2/P3 各召唤 2 只小怪，总数上限 14；④ Boss 出生面朝广场，核心背向守卫；⑤ 客户端巨型 Boss 模型（背鳍阶段色、核心发光、硬直闪烁）、导弹弹体/冲击波、R 键导弹与 HUD、弱点命中反馈；⑥ 拆分 `game-scene.tsx` → `scene/characters.tsx` + `scene/effects.tsx`（主文件 4648 → 3262 行）。设计文档：[`docs/boss-design.md`](./boss-design.md)、[`docs/gameplay-design.md`](./gameplay-design.md)。协议升级 v5。`pnpm verify` 65/65。

## 正在做

`W12-10`：用测试模式（`?test=1`）复验切换角色后的技能命中、硬直与射击一致性；随后按 [`docs/boss-design.md`](./boss-design.md) §9 接 P1（护盾/回血、地形破坏）与真人 3～4 人试玩调参。

## 下一步

1. `W12-10` 用 `?test=1` 在 Boss/守卫间切换，复验践踏/喷射/导弹命中与背部弱点硬直。
2. 真人 3～4 人试玩，按 [`docs/gameplay-design.md`](./gameplay-design.md) §10 验收并调硬直阈值/导弹冷却。
3. `W12-02` 守卫手持武器绑定 `MiddleHand.R`（可选，当前守卫为无枪状态）。
4. `W6-01` 可进入建筑与屋顶路线（当前屋顶 6.9m / ledge 2.8m，1m 跳跃不可达，需外挂梯与攀爬锚点）。
5. `W10-01` 补测：整机 CPU < 40% 时重跑 `node tools/acceptance/weak-network.mjs`，补 200ms 数据点与 15Hz 快照节奏。

第一条命令：

```bash
git pull --ff-only; pnpm install --frozen-lockfile; pnpm verify
```

弱网补测（先重启实时服务拿干净房间，再启动 Web 生产构建）：

```bash
node tools/acceptance/weak-network.mjs
$env:ACCEPTANCE_NET="200,5"; node tools/acceptance/weak-network.mjs
$env:ACCEPTANCE_NET="0"; node tools/acceptance/weak-network.mjs
```

平衡数值复核（改武器/技能后必跑）：

```bash
pnpm --filter @boomtown/game-server balance
```

试玩启动（三个窗口各开一个标签页，或用多台设备）：

```bash
pnpm dev:server
pnpm run --filter @boomtown/web build
$env:PORT=3001; pnpm --filter @boomtown/web start
```

## 明确不做 / 未验收

- 未验收：9 守卫**同时**开火（浏览器同一时刻只允许一个标签持有指针锁）、60FPS、服务端 15Hz 快照节奏与 200ms 延迟数据点（150ms/5% 已过；宿主 CPU 饱和导致 tick 降频，补测待空闲机器）、两台真实设备、真人 3～4 人试玩、**AI 小怪的视觉外观（本机无交互桌面会话，截图抓不到 WebGL 层）**。
- 未实现：Boss 护盾/回血、地形破坏、部位破坏动画、防拖沓、攀爬与室内、编辑器与场景热更新。
- 小怪限制：不阻挡玩家、不互相阻挡、无寻路（贴墙按 X/Z 分轴滑行）；Boss 技能不对小怪结算；小怪不攻击 Boss。
- 已知约束：客户端预测的碰撞判定 `isBlockedAt`（`game-scene.tsx`）必须与服务端 `actor-manager.isBlocked` 保持逐字一致；改动任一侧都要同步另一侧，否则会出现贴墙回弹。
- 明确不做（本阶段）：Socket.IO 替换、AI Boss、占位式编辑器面板；资产管线只覆盖场景道具，角色/建筑/武器接线与美术素材采购另立项，不做 Draco/meshopt 压缩解码。
- 验收环境限制：同一 Edge 进程多标签；headless + swiftshader 的 rAF 帧率（前台 6～7 FPS）不代表真实 GPU。
- 数值状态：`baseHp=225000`（每名守卫 25000），加入弱点/硬直与降速后 9 守卫机械上界 144.2s；真人局目标 3～6 分钟，需试玩复核。喷射/灼烧与阶段倍率仍为初版。
- 待确认：设计文档 §2.7 写的是 2 人 65% / 4 人 80% / 6 人 90% 的曲线，当前实现是 1/9 线性缩放（保证任意人数 TTK 一致）。两者不一致，需产品确认后再改。
