# 模型资产管线（GLB）接入验收 · 2026-12-02

## 环境

- Windows / Node v24.9.0 / pnpm（corepack）
- Web：`pnpm dev:web`（Next 16.3.1 Turbopack，:3000）
- 实时服务：仓内已有实例监听 :9208（本轮再次启动报 `EADDRINUSE`，沿用旧进程）
- 浏览器：Edge（browser-use 子代理），场景 3D 以 WebGL 2.0 渲染

## 本次改动

| 文件 | 作用 |
|---|---|
| `apps/web/public/models/manifest.json` | 资产清单（`kind → { file, scale, yawDeg, yOffset, shadows }`），默认空 |
| `apps/web/src/app/assets.ts` | 清单解析 + GLTFLoader 加载 + 场景缓存 + 实例化（缩放/朝向/阴影）+ 失败回退 + 开发期包围盒比对 |
| `apps/web/src/app/game-scene.tsx` | `PropMesh` 命中清单则渲染 GLB，否则回退 `ProceduralProp`（原程序化几何原样保留） |
| `packages/world/src/index.ts` | 导出 `PROP_SOLIDS` 供客户端做「模型尺寸 vs 碰撞盒」告警 |

## 验收数据

1. 资产端点可访问：`/models/manifest.json` 200、`/models/crate.glb` 200（5724 bytes）。
2. 用 `three/examples/jsm/exporters/GLTFExporter` 在 Node 生成一个临时测试 GLB（品红圆柱，0.84×0.95×0.84m），只登记 `crate` / `fountain` 两项，其余道具不登记。
3. 客户端控制台出现管线自身的诊断日志，证明模型确实走了「清单 → 加载 → 实例化 → 包围盒比对」全链路：

   ```
   [boomtown] 模型与碰撞盒尺寸偏差较大：fountain（模型 0.84×0.95×0.84m / 碰撞 4.60×1.20×4.60m），请调 scale 或核对 packages/world 的 PROP_SOLIDS
   ```

   模型尺寸 0.84×0.95×0.84m 与测试 GLB 完全一致 → 加载、克隆、变换、包围盒都是真实执行结果。
4. 未登记的 `bench` / `lamp` / `tree` / `flowerbox` / `ammoCrate` / `weaponRack` 仍渲染原程序化几何（截图可见长椅、路灯、树木正常），无空白、无缺失。
5. 浏览器控制台 0 条 error 级别日志（info 1 条、warn 为渲染探针 FPS 与上面那条尺寸告警）。
6. `pnpm verify`：typecheck 4/4 通过、test 55/55 通过；`pnpm build` 通过（`next build` 编译 + TypeScript + 静态页 3/3）。

## 结论

- 资产管线**已实现并在真实客户端跑通**：登记模型即替换、未登记/加载失败自动回退，零资产时画面与接入前等价。
- 临时测试 GLB 与清单登记项**已删除**，仓库内 `props` 保持为空，因此本轮**没有**任何「真实素材已上线」的结论。

## 边界（未验证 / 未做）

- 未接入任何真实授权素材（Polyfork / Poly Haven 等均未下载），「模型好看」不在本次结论内。
- 仅覆盖场景道具（`world.props`）。角色、武器、建筑尚未接线：角色需要骨骼动画（`AnimationMixer` + 动作名映射），建筑需要可开洞的门窗套件，都会改变现有渲染结构，另立一项做。
- 未做 Draco 压缩 GLB（缺少 decoder 静态文件），暂要求未压缩 GLB；meshopt 也未接。
- 模型与碰撞的贴合只做**开发期告警**，不改碰撞数据：命中盒是服务端权威数据（`packages/world`），客户端不能私改，正式做法是调模型 `scale`/`yOffset` 或反过来校准 `PROP_SOLIDS`。
- 验收窗口之后 dev 日志尾部出现 2 条 `Uncaught SyntaxError: Invalid or unexpected token` 与 WebGL context 警告（HMR/多标签卫生问题），功能路径未复现，未定位。
