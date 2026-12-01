# 渲染基线、自动画质与像素预算（W11-01，2026-12-02）

## 结论

- `?stats=1` 指标覆盖层可用，能读 GPU、buffer、档位、dpr、avg/median/p99、draw calls、triangles、geometries、programs、errors。
- 画质新增「自动」档；Intel UHD 正确解析为「中」，显式低/中/高互切正常。
- `medium` 在改动前后保持 `dpr 1.40`，单客户端真实浏览器 60FPS，无回退。
- `auto` 在 SwiftShader 下正确落到「低」，并持续低帧时把 dpr 从 1.00 降到 0.80。
- 4K 模拟下 `medium` canvas 被压到 `2732×1537`（约 419.9 万像素），未超过 4.2M 预算。
- 高画质下 composer 的 `renderer.info` 已改为每帧累计，`calls/tris` 不再恒为 1。

## 环境

- 仓库：`d:\Projects\Wiatt\boomtown`，Node v22.19.0（仓库声明 Node 24，当前环境有 engine 警告），pnpm 11.9.0。
- 构建：`pnpm --filter @boomtown/web build`（Next.js 16.3.1 Turbopack）。
- Web：`PORT=3011 next start`。
- 实时服务：`:9208` 已有进程占用（非本次启动），浏览器显示「已连接」。
- 浏览器：真实 Chrome（Trae 浏览器代理），ANGLE D3D11，GPU 为 `Intel(R) UHD Graphics (0x00009BC4)`，视口约 738×426～1033×596（非 1080p/4K）。

## 改动摘要

- `apps/web/src/app/settings.ts`：新增 `QualityMode`、`pixelBudget/dprStep/autoDowngrade`、`getGpuInfo/detectGpuTier/resolveQuality`。
- `apps/web/src/app/game-scene.tsx`：`PerformanceGovernor` 换成 `RenderBudget`；新增 `StatsOverlay`；`ComposerDriver` 关闭 autoReset 并每帧手动 reset，保证后处理链路的统计完整。
- `apps/web/src/app/page.tsx`：设置面板新增「自动（按设备）」与当前档位/GPU 提示。
- `apps/web/src/app/globals.css`：新增 `.settings-hint`。

## 实测数据

### 默认 medium（基线）

```
buffer 1033x596  tier 中  dpr 1.40  fps 60
frame ms avg 16.8  median 16.6  p99 23.4
calls 303  tris 21202  geos 228  programs 15  errors 0
```

### 自动档（Intel UHD）

- 设置提示：`自动：当前 中 · GPU ANGLE (Intel, Intel(R) UHD Graphics ... D3D11)`。
- 统计：`tier 中·自动  dpr 1.40  fps 60  errors 0`。
- 首帧预热曾出现 41FPS / avg 24.2ms，稳定后回到 60FPS。

### 高（SSAO + Bloom）

```
buffer 1107x639  tier 高  dpr 1.50  fps 57
frame ms avg 17.6  median 17.6  p99 23.5
calls 691  tris 48547  geos 295  programs 33  errors 0
```

### 低

```
buffer 738x426  tier 低  dpr 1.00  fps 60
frame ms avg 16.7  median 16.6  p99 17.6
calls 153  tris 13578  errors 0
```

### SwiftShader 自动档（960×600，无真实 GPU）

```
GPU: ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)
buffer 768x480  tier 低·自动  dpr 0.80  fps 6
frame ms avg 270.9  median 199.4  p99 1460.5
calls 99  tris 10334  geos 143  programs 14  errors 0
```

- 说明：软件渲染下 6FPS 不代表真实性能；这里验证的是 `auto` 能正确落到「低」，并在持续低帧时将 dpr 从 1.00 降到 0.80。
- 此环境仍是「低」档，未触发 high→medium→low 的档位降级路径。

### 4K 像素预算（3840×2160 模拟，SwiftShader）

- 默认 `medium` 下 canvas 实际尺寸为 `2732×1537`，约 419.9 万像素，未超过 `medium` 的 4.2M 预算；说明 `budgetCap` 在 4K 下按预期把 dpr 压到约 0.71。
- 软件渲染在 25 秒时仍停在加载 32%，未进入稳定帧循环，stats 覆盖层还没有数值；因此**没有 4K 帧率结论**，只确认了 buffer 尺寸受预算约束。

## 自动化

- `pnpm verify`：typecheck 4 个 workspace 通过；game-server 测试 54/54 通过。
- `pnpm --filter @boomtown/web build`：通过。
- `movement-two-client.mjs`：**未能作为本次结论**。脚本前置要求房间只有两个 Actor，但 `:9208` 是上一会话遗留的长期房间，运行时已有 7～8 名玩家（`round 5`），等待「client B connected with two actors」超时；另有 1 条 404 资源与非阻断 THREE 弃用警告。该失败与本次渲染/画质改动无因果关系，也未用于声称移动验收通过。

## 未验证与边界

- **未验证 high→medium→low 的 auto 档位降级**：本机 Intel UHD 在 auto 下稳定 60FPS；SwiftShader auto 已直接落到 low，均未触发档位降级。该路径仅代码审查。
- **4K 只验证了预算截断，没有帧率**：software 环境在 4K 下未完成加载，不能给出 4K 性能结论。
- **不是联机负载验收**：单客户端、无 9 守卫同时开火、无弱网注入；60FPS 只代表该浏览器/视口/单客户端。
- 高画质下 `calls 691` 含 SSAO/Bloom 全屏 pass，不能与 medium 的 303 直接比较。
- 浏览器控制台有两条非阻断弃用警告：`THREE.Clock`、`PCFSoftShadowMap`（three r185 回退为 PCFShadowMap），非本次引入。
- SwiftShader 的 6FPS / p99 1460ms 仅证明降级逻辑生效，不代表真实设备性能。

## 复现命令

```powershell
pnpm verify
pnpm --filter @boomtown/web build
$env:PORT=3011; pnpm --filter @boomtown/web start
# 浏览器打开 http://127.0.0.1:3011/?stats=1
# 设置 → 画质：自动 / 低 / 中 / 高
```
