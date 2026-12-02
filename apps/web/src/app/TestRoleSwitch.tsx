"use client";

import { useEffect, useState, type CSSProperties, type RefObject } from "react";
import type { GameNetwork } from "./game-network";

/**
 * 测试模式角色切换面板：仅 ?test=1 时显示。
 * 服务端只在非生产环境接受 debug_set_role，正式对局不会出现。
 */
export function TestRoleSwitch({
  network,
  isBoss,
  canSwitch,
}: {
  network: RefObject<GameNetwork | null>;
  isBoss: boolean;
  /** 只有 FIGHTING 阶段服务端才接受角色切换 */
  canSwitch: boolean;
}) {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    setVisible(new URLSearchParams(window.location.search).get("test") === "1");
  }, []);

  if (!visible) return null;

  const buttonStyle = (active: boolean): CSSProperties => ({
    padding: "6px 12px",
    borderRadius: 8,
    border: active ? "1px solid #ffb570" : "1px solid rgba(255,255,255,0.22)",
    background: active ? "rgba(255,138,61,0.28)" : "rgba(18,22,26,0.72)",
    color: active ? "#ffd7b0" : "#e7ecef",
    fontSize: 12,
    fontWeight: 600,
    cursor: active ? "default" : "pointer",
    opacity: active ? 0.75 : 1,
  });

  return (
    <div
      style={{
        position: "fixed",
        left: "50%",
        bottom: 112,
        transform: "translateX(-50%)",
        display: "flex",
        alignItems: "center",
        gap: 8,
        padding: "8px 12px",
        borderRadius: 12,
        background: "rgba(12,16,20,0.66)",
        border: "1px solid rgba(255,255,255,0.14)",
        backdropFilter: "blur(10px)",
        zIndex: 40,
        pointerEvents: "auto",
      }}
      aria-label="测试模式角色切换"
    >
      <span style={{ fontSize: 11, letterSpacing: 1, color: "#ffb570" }}>测试模式</span>
      <button
        type="button"
        style={buttonStyle(isBoss)}
        disabled={!canSwitch || isBoss}
        onClick={() => network.current?.requestDebugRole("boss")}
      >
        成为 Boss
      </button>
      <button
        type="button"
        style={buttonStyle(!isBoss)}
        disabled={!canSwitch || !isBoss}
        onClick={() => network.current?.requestDebugRole("guard")}
      >
        成为守卫
      </button>
      <span style={{ fontSize: 11, color: "rgba(231,236,239,0.55)" }}>
        {canSwitch ? "T 切换" : "需 2 人开局"}
      </span>
    </div>
  );
}
