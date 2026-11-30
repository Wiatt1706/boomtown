"use client";

import { useEffect, useRef, useState } from "react";
import type { ActorSnapshot, RoomSnapshot } from "@boomtown/shared";
import { GameNetwork } from "./game-network";
import type { ConnectionStatus } from "./game-network";
import { GameScene } from "./game-scene";

const STATUS_TEXT: Record<ConnectionStatus, string> = {
  connecting: "连接中",
  connected: "已连接",
  reconnecting: "重连中",
  error: "连接错误",
};

const PHASE_TEXT: Record<RoomSnapshot["phase"], string> = {
  PREPARING: "准备中",
  FIGHTING: "战斗中",
  BOSS_DEFEATED: "Boss 已击败",
  INTERMISSION: "回合间隙",
  APPLYING_SCENE: "应用场景",
  NEXT_ROUND: "分配回合",
};

export default function Home() {
  const network = useRef<GameNetwork | null>(null);
  const [playerId, setPlayerId] = useState("");
  const [room, setRoom] = useState<RoomSnapshot | null>(null);
  const [actors, setActors] = useState<ActorSnapshot[]>([]);
  const [status, setStatus] = useState<ConnectionStatus>("connecting");
  const [statusMessage, setStatusMessage] = useState("正在启动游戏客户端");

  useEffect(() => {
    const client = new GameNetwork({
      onIdentity: setPlayerId,
      onWelcome: (event) => {
        setPlayerId(event.playerId);
        setRoom(event.room);
      },
      onSnapshot: (event) => {
        setRoom(event.room);
        setActors(event.actors);
      },
      onStatus: (nextStatus, message) => {
        setStatus(nextStatus);
        setStatusMessage(message);
      },
    });
    network.current = client;
    client.start();
    return () => {
      client.destroy();
      network.current = null;
    };
  }, []);

  const localActor = actors.find((actor) => actor.playerId === playerId);
  const connectedCount = room?.players.filter((player) => player.connection === "connected").length ?? 0;

  return (
    <main className="game-shell">
      <GameScene actors={actors} room={room} localPlayerId={playerId} />

      <header className="top-hud">
        <div>
          <p className="eyebrow">BOOMTOWN · 移动同步切片</p>
          <h1>怪兽小镇大作战</h1>
        </div>
        <div className={`status-pill ${status}`} data-testid="connection-status">
          <span className="status-dot" />
          {STATUS_TEXT[status]}
        </div>
      </header>

      <section className="round-hud" aria-label="房间状态">
        <div>
          <span>回合</span>
          <strong data-testid="round-number">{room?.round ?? 0}</strong>
        </div>
        <div>
          <span>阶段</span>
          <strong>{room ? PHASE_TEXT[room.phase] : "同步中"}</strong>
        </div>
        <div>
          <span>在线 / 容量</span>
          <strong>{connectedCount} / 10</strong>
        </div>
      </section>

      <aside className="players-hud" aria-label="玩家列表">
        <div className="panel-heading">
          <span>房间玩家</span>
          <span data-testid="actor-count">{actors.length} Actor</span>
        </div>
        <div className="player-rows">
          {room?.players.map((player) => {
            const actor = actors.find((candidate) => candidate.playerId === player.id);
            return (
              <div
                className={`player-row ${player.id === playerId ? "local" : ""}`}
                key={player.id}
                data-player-id={player.id}
              >
                <span className="player-name">
                  {player.id === playerId ? "你" : player.id.slice(0, 8)}
                  <small>{player.role === "boss" ? "BOSS" : "守卫"}</small>
                </span>
                <span className="player-position">
                  {actor ? `${actor.position.x.toFixed(1)}, ${actor.position.z.toFixed(1)}` : "等待快照"}
                </span>
                <span className={`connection-mark ${player.connection}`} />
              </div>
            );
          })}
        </div>
      </aside>

      <section className="local-hud">
        <span className="local-label">本地玩家</span>
        <strong data-testid="player-id">{playerId || "正在分配"}</strong>
        <span>
          坐标 XZ：
          <output
            data-testid="local-position"
            data-x={localActor?.position.x ?? ""}
            data-z={localActor?.position.z ?? ""}
          >
            {localActor
              ? `${localActor.position.x.toFixed(2)}, ${localActor.position.z.toFixed(2)}`
              : "等待快照"}
          </output>
        </span>
        <span className="status-message">{statusMessage}</span>
      </section>

      <footer className="controls-hud">
        <span><kbd>W</kbd><kbd>A</kbd><kbd>S</kbd><kbd>D</kbd> 移动</span>
        <span><kbd>Shift</kbd> 加速</span>
        <span>新标签页自动创建第二名玩家</span>
        <span>刷新当前标签页可恢复席位</span>
      </footer>

      {(status === "connecting" || status === "reconnecting" || status === "error") && (
        <div className="connection-overlay">
          <div className="connection-card">
            <span className={`status-pill ${status}`}>{STATUS_TEXT[status]}</span>
            <h2>{status === "error" ? "暂时无法进入小镇" : "正在进入小镇"}</h2>
            <p>{statusMessage}</p>
            {status === "error" && (
              <button type="button" onClick={() => network.current?.retry()}>
                重新连接
              </button>
            )}
          </div>
        </div>
      )}
    </main>
  );
}
