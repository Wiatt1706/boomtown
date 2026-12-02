import assert from "node:assert/strict";
import test from "node:test";
import { simulate } from "./balance-sim.js";

/**
 * W5-02 平衡回归：用服务端真实 tick 跑 9 / 3 守卫回合。
 * 断言区间刻意放宽，只守住「回合落在 3～6 分钟目标附近」这个产品约束，
 * 不锁死具体秒数，避免微调武器数值就被迫改测试。
 */
test("9 守卫机械上界回合落在 3～6 分钟目标附近", () => {
  const result = simulate({ guardCount: 9, assault: true, bossAi: true });
  assert.ok(result.durationMs !== null, `Boss 未被击破：${JSON.stringify(result)}`);
  const seconds = result.durationMs / 1000;
  assert.ok(
    seconds >= 120 && seconds <= 300,
    `9 守卫 TTK ${seconds.toFixed(1)}s 超出 120～300s 区间`,
  );
  assert.ok(result.p2AtMs !== null && result.p3AtMs !== null, "两个阶段阈值都应到达");
  assert.ok(
    (result.p3AtMs as number) < result.durationMs,
    "30% 阶段必须在击破前到达",
  );
  assert.equal(result.bossMaxHp, 360_000, "9 人基准血量应为 360000");
});

test("人数线性缩放：3 守卫与 9 守卫的 TTK 偏差在 35% 以内", () => {
  const nine = simulate({ guardCount: 9, assault: true, bossAi: true });
  const three = simulate({ guardCount: 3, assault: true, bossAi: true });
  assert.ok(nine.durationMs && three.durationMs, "两个人数都应击破 Boss");
  const ratio = (three.durationMs as number) / (nine.durationMs as number);
  assert.ok(
    ratio > 0.65 && ratio < 1.35,
    `3 守卫/9 守卫 TTK 比 ${ratio.toFixed(2)} 超出 0.65～1.35`,
  );
  assert.equal(three.bossMaxHp, 120_000, "3 守卫血量应为 9 人基准的 1/3");
});
