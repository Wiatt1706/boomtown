"use client";

import { Canvas, useFrame } from "@react-three/fiber";
import { useEffect, useMemo, useRef } from "react";
import * as THREE from "three";
import type { ActorSnapshot, RoomSnapshot, Vec3 } from "@boomtown/shared";
import { TOWN_SQUARE } from "@boomtown/world";
import type { LookState } from "./game-network";

const BUILDINGS = TOWN_SQUARE.world.buildings.map((building) => {
  const xs = building.footprint.points.map(([x]) => x);
  const zs = building.footprint.points.map(([, z]) => z);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minZ = Math.min(...zs);
  const maxZ = Math.max(...zs);
  return {
    id: building.id,
    x: (minX + maxX) / 2,
    z: (minZ + maxZ) / 2,
    width: maxX - minX,
    depth: maxZ - minZ,
    height: building.levels * building.floorHeight,
    style: building.style,
  };
});

const CAMERA_DISTANCE = 8.5;
const CAMERA_HEIGHT = 2.6;

interface LookRef {
  current: LookState;
}

export interface ShotTracerState {
  id: number;
  from: Vec3;
  to: Vec3;
  /** 客户端接收时间（performance.now），仅用于过期清理 */
  receivedAt: number;
}

export interface StompWarningState {
  id: number;
  startedAt: number;
  durationMs: number;
}

export interface BreathWarningState {
  id: number;
  origin: Vec3;
  direction: Vec3;
  /** 客户端收到事件的 performance.now */
  startedAt: number;
  windupMs: number;
  effectMs: number;
  range: number;
}

interface GameSceneProps {
  actors: ActorSnapshot[];
  room: RoomSnapshot | null;
  localPlayerId: string;
  look: LookRef;
  shots: ShotTracerState[];
  stomp: StompWarningState | null;
  breath: BreathWarningState | null;
}

export function GameScene({
  actors,
  room,
  localPlayerId,
  look,
  shots,
  stomp,
  breath,
}: GameSceneProps) {
  const localActor = actors.find((actor) => actor.playerId === localPlayerId);
  const bossActor = room?.bossId
    ? actors.find((actor) => actor.playerId === room.bossId)
    : undefined;

  return (
    <div className="game-scene" aria-label="小镇三维游戏场景">
      <Canvas
        dpr={[1, 1.5]}
        camera={{ position: [0, 72, 58], fov: 55, near: 0.1, far: 250 }}
        onCreated={({ camera }) => camera.lookAt(0, 0, 0)}
        shadows
      >
        <color attach="background" args={["#a9d4df"]} />
        <fog attach="fog" args={["#a9d4df", 95, 180]} />
        <ambientLight intensity={1.5} />
        <directionalLight
          castShadow
          position={[-24, 42, 18]}
          intensity={2.4}
          color="#fff0cf"
          shadow-mapSize={[1024, 1024]}
        />
        <CameraRig actor={localActor} look={look} />
        <mesh receiveShadow rotation={[-Math.PI / 2, 0, 0]} position={[0, -0.03, 0]}>
          <planeGeometry args={[TOWN_SQUARE.world.area.width, TOWN_SQUARE.world.area.depth]} />
          <meshStandardMaterial color={TOWN_SQUARE.world.terrain.baseColor} roughness={0.9} />
        </mesh>
        <gridHelper
          args={[TOWN_SQUARE.world.area.width, 40, "#b8a875", "#d3c491"]}
          position={[0, 0.015, 0]}
        />
        <mesh rotation={[-Math.PI / 2, 0, 0]} position={[0, 0.025, 0]}>
          <circleGeometry args={[12, 48]} />
          <meshStandardMaterial color="#dbc991" roughness={1} />
        </mesh>
        {BUILDINGS.map((building) => (
          <group key={building.id} position={[building.x, 0, building.z]}>
            <mesh castShadow receiveShadow position={[0, building.height / 2, 0]}>
              <boxGeometry args={[building.width, building.height, building.depth]} />
              <meshStandardMaterial
                color={building.style === "shop" ? "#e8a17d" : "#8fb6b1"}
                roughness={0.82}
              />
            </mesh>
            <mesh castShadow position={[0, building.height + 0.25, 0]}>
              <boxGeometry args={[building.width + 0.5, 0.5, building.depth + 0.5]} />
              <meshStandardMaterial color="#f4e1bd" />
            </mesh>
          </group>
        ))}
        {TOWN_SQUARE.world.props.map((prop, index) => (
          <PropMesh key={`${prop.kind}-${index}`} kind={prop.kind} position={prop.position} />
        ))}
        {actors.map((actor) => {
          const player = room?.players.find((candidate) => candidate.id === actor.playerId);
          return (
            <ActorMesh
              key={actor.playerId}
              actor={actor}
              role={player?.role ?? "guard"}
              isLocal={actor.playerId === localPlayerId}
              connected={player?.connection === "connected"}
              look={look}
            />
          );
        })}
        {shots.map((shot) => (
          <ShotTracer key={shot.id} from={shot.from} to={shot.to} />
        ))}
        {stomp && bossActor && (
          <StompWarning
            key={stomp.id}
            position={bossActor.position}
            startedAt={stomp.startedAt}
            durationMs={stomp.durationMs}
          />
        )}
        {breath && <BreathEffect key={breath.id} state={breath} />}
      </Canvas>
    </div>
  );
}

function CameraRig({
  actor,
  look,
}: {
  actor: ActorSnapshot | undefined;
  look: LookRef;
}) {
  const focus = useMemo(() => new THREE.Vector3(), []);
  const forward = useMemo(() => new THREE.Vector3(), []);
  const desired = useMemo(() => new THREE.Vector3(), []);
  const initialized = useRef(false);

  useFrame(({ camera }, delta) => {
    if (!actor) return;
    const { yaw, pitch } = look.current;
    forward.set(
      -Math.sin(yaw) * Math.cos(pitch),
      Math.sin(pitch),
      -Math.cos(yaw) * Math.cos(pitch),
    );
    focus.set(actor.position.x, actor.position.y + 1.9, actor.position.z);
    desired.set(
      focus.x + Math.sin(yaw) * CAMERA_DISTANCE,
      focus.y + CAMERA_HEIGHT,
      focus.z + Math.cos(yaw) * CAMERA_DISTANCE,
    );
    if (initialized.current) {
      camera.position.lerp(desired, 1 - Math.exp(-12 * delta));
    } else {
      camera.position.copy(desired);
      initialized.current = true;
    }
    focus.addScaledVector(forward, 10);
    camera.lookAt(focus);
  });

  return null;
}

function ShotTracer({ from, to }: { from: Vec3; to: Vec3 }) {
  const object = useMemo(() => {
    const geometry = new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(from.x, from.y, from.z),
      new THREE.Vector3(to.x, to.y, to.z),
    ]);
    const material = new THREE.LineBasicMaterial({
      color: "#ffe28a",
      transparent: true,
      opacity: 0.9,
    });
    return new THREE.Line(geometry, material);
  }, [from, to]);

  useEffect(
    () => () => {
      object.geometry.dispose();
      (object.material as THREE.Material).dispose();
    },
    [object],
  );

  return <primitive object={object} />;
}

function StompWarning({
  position,
  startedAt,
  durationMs,
}: {
  position: Vec3;
  startedAt: number;
  durationMs: number;
}) {
  const mesh = useRef<THREE.Mesh>(null);

  useFrame(() => {
    if (!mesh.current) return;
    const progress = durationMs <= 0 ? 1 : (performance.now() - startedAt) / durationMs;
    const scale = 1.2 + Math.min(1, Math.max(0, progress)) * 6.8;
    mesh.current.scale.setScalar(scale);
  });

  return (
    <mesh ref={mesh} position={[position.x, 0.08, position.z]} rotation={[-Math.PI / 2, 0, 0]}>
      <ringGeometry args={[0.92, 1, 64]} />
      <meshBasicMaterial color="#ff7b5f" transparent opacity={0.8} side={THREE.DoubleSide} />
    </mesh>
  );
}

function PropMesh({
  kind,
  position,
}: {
  kind: string;
  position: Vec3;
}) {
  return (
    <group position={[position.x, position.y, position.z]}>
      {kind === "fountain" && (
        <>
          <mesh castShadow receiveShadow position={[0, 0.35, 0]}>
            <cylinderGeometry args={[2.1, 2.4, 0.7, 24]} />
            <meshStandardMaterial color="#c9c1ae" roughness={0.9} />
          </mesh>
          <mesh position={[0, 0.62, 0]}>
            <cylinderGeometry args={[1.8, 1.8, 0.24, 24]} />
            <meshStandardMaterial color="#7fc3d6" roughness={0.25} metalness={0.1} />
          </mesh>
          <mesh castShadow position={[0, 1.25, 0]}>
            <cylinderGeometry args={[0.28, 0.4, 1.2, 12]} />
            <meshStandardMaterial color="#d8d1bf" roughness={0.8} />
          </mesh>
        </>
      )}
      {kind === "bench" && (
        <>
          <mesh castShadow receiveShadow position={[0, 0.45, 0]}>
            <boxGeometry args={[2.4, 0.16, 0.72]} />
            <meshStandardMaterial color="#b8835a" roughness={0.85} />
          </mesh>
          <mesh castShadow position={[0, 0.82, -0.3]}>
            <boxGeometry args={[2.4, 0.5, 0.12]} />
            <meshStandardMaterial color="#a5744d" roughness={0.85} />
          </mesh>
          <mesh position={[-1, 0.22, 0]}>
            <boxGeometry args={[0.16, 0.45, 0.6]} />
            <meshStandardMaterial color="#77604a" />
          </mesh>
          <mesh position={[1, 0.22, 0]}>
            <boxGeometry args={[0.16, 0.45, 0.6]} />
            <meshStandardMaterial color="#77604a" />
          </mesh>
        </>
      )}
      {kind === "crate" && (
        <mesh castShadow receiveShadow position={[0, 0.45, 0]}>
          <boxGeometry args={[0.9, 0.9, 0.9]} />
          <meshStandardMaterial color="#c99a63" roughness={0.9} />
        </mesh>
      )}
      {kind === "lamp" && (
        <>
          <mesh castShadow position={[0, 1.8, 0]}>
            <cylinderGeometry args={[0.09, 0.13, 3.6, 10]} />
            <meshStandardMaterial color="#4d5a5e" />
          </mesh>
          <mesh position={[0, 3.72, 0]}>
            <sphereGeometry args={[0.32, 12, 10]} />
            <meshStandardMaterial color="#ffe9a8" emissive="#ffcf6a" emissiveIntensity={0.7} />
          </mesh>
        </>
      )}
      {kind === "tree" && (
        <>
          <mesh castShadow position={[0, 1.1, 0]}>
            <cylinderGeometry args={[0.22, 0.32, 2.2, 10]} />
            <meshStandardMaterial color="#8a6544" roughness={0.95} />
          </mesh>
          <mesh castShadow position={[0, 2.9, 0]}>
            <sphereGeometry args={[1.35, 14, 12]} />
            <meshStandardMaterial color="#6faa63" roughness={0.9} />
          </mesh>
        </>
      )}
      {kind === "flowerbox" && (
        <>
          <mesh castShadow receiveShadow position={[0, 0.3, 0]}>
            <boxGeometry args={[1.6, 0.6, 0.6]} />
            <meshStandardMaterial color="#b98a62" roughness={0.9} />
          </mesh>
          <mesh position={[0, 0.68, 0]}>
            <sphereGeometry args={[0.42, 10, 8]} />
            <meshStandardMaterial color="#e7779b" roughness={0.8} />
          </mesh>
        </>
      )}
      {!["fountain", "bench", "crate", "lamp", "tree", "flowerbox"].includes(kind) && (
        <mesh castShadow receiveShadow position={[0, 0.4, 0]}>
          <boxGeometry args={[1, 0.8, 1]} />
          <meshStandardMaterial color="#c2b79b" roughness={0.9} />
        </mesh>
      )}
    </group>
  );
}

function BreathEffect({ state }: { state: BreathWarningState }) {
  const ground = useRef<THREE.Mesh>(null);
  const beam = useRef<THREE.Mesh>(null);
  const yaw = Math.atan2(state.direction.x, state.direction.z);
  const width = 3.2;

  useFrame(() => {
    const elapsed = performance.now() - state.startedAt;
    const windup = Math.max(1, state.windupMs);
    const progress = Math.min(1, Math.max(0, elapsed / windup));
    if (ground.current) {
      const material = ground.current.material as THREE.MeshBasicMaterial;
      material.opacity = 0.16 + progress * 0.42 + Math.sin(elapsed / 70) * 0.04;
    }
    if (beam.current) {
      const firing = elapsed >= state.windupMs && elapsed <= state.windupMs + state.effectMs;
      beam.current.visible = firing;
      if (firing) {
        const t = (elapsed - state.windupMs) / Math.max(1, state.effectMs);
        const material = beam.current.material as THREE.MeshBasicMaterial;
        material.opacity = 0.85 * (1 - t * 0.6);
        beam.current.scale.set(1 + t * 0.4, 1 + t * 0.4, 1);
      }
    }
  });

  return (
    <group position={[state.origin.x, 0, state.origin.z]} rotation={[0, yaw, 0]}>
      <mesh
        ref={ground}
        position={[0, 0.07, state.range / 2]}
        rotation={[-Math.PI / 2, 0, 0]}
      >
        <planeGeometry args={[width, state.range]} />
        <meshBasicMaterial
          color="#ff5a3c"
          transparent
          opacity={0.28}
          depthWrite={false}
          side={THREE.DoubleSide}
        />
      </mesh>
      <mesh ref={beam} position={[0, 2.4, state.range / 2]} visible={false}>
        <boxGeometry args={[1.4, 1.4, state.range]} />
        <meshBasicMaterial color="#ffd36b" transparent opacity={0.85} depthWrite={false} />
      </mesh>
    </group>
  );
}

function ActorMesh({
  actor,
  role,
  isLocal,
  connected,
  look,
}: {
  actor: ActorSnapshot;
  role: "boss" | "guard" | "spectator";
  isLocal: boolean;
  connected: boolean;
  look: LookRef;
}) {
  const group = useRef<THREE.Group>(null);
  const target = useRef(new THREE.Vector3(actor.position.x, actor.position.y, actor.position.z));

  useEffect(() => {
    target.current.set(actor.position.x, actor.position.y, actor.position.z);
  }, [actor.position.x, actor.position.y, actor.position.z]);

  useFrame((_, delta) => {
    if (!group.current) return;
    const distanceSquared = group.current.position.distanceToSquared(target.current);
    if (distanceSquared > 100) {
      group.current.position.copy(target.current);
    } else {
      group.current.position.lerp(target.current, 1 - Math.exp(-14 * delta));
    }
    group.current.rotation.y = isLocal ? look.current.yaw : actor.yaw;
  });

  const isBoss = role === "boss";
  const bossPhaseColor = ["#cf6357", "#e08a3f", "#f2c14e"][
    Math.min(2, Math.max(0, actor.bossPhase - 1))
  ];
  const color = isBoss ? bossPhaseColor : isLocal ? "#f5bf4f" : "#4f82c3";
  return (
    <group
      ref={group}
      position={[actor.position.x, actor.position.y, actor.position.z]}
      visible={connected}
    >
      {actor.burnUntilMs > 0 && (
        <mesh rotation={[-Math.PI / 2, 0, 0]} position={[0, 0.045, 0]}>
          <ringGeometry args={[isBoss ? 2.3 : 0.8, isBoss ? 2.7 : 1.05, 32]} />
          <meshBasicMaterial color="#ff8a3d" transparent opacity={0.85} />
        </mesh>
      )}
      {isLocal && (
        <mesh rotation={[-Math.PI / 2, 0, 0]} position={[0, 0.04, 0]}>
          <ringGeometry args={[isBoss ? 2.2 : 0.75, isBoss ? 2.5 : 0.95, 32]} />
          <meshBasicMaterial color="#fff4a8" transparent opacity={0.9} />
        </mesh>
      )}
      {isBoss ? (
        <>
          <mesh castShadow position={[0, 2.1, 0]}>
            <sphereGeometry args={[1.9, 16, 12]} />
            <meshStandardMaterial color={color} roughness={0.72} />
          </mesh>
          <mesh castShadow position={[0, 3.8, -0.2]}>
            <sphereGeometry args={[1.1, 16, 12]} />
            <meshStandardMaterial color="#e78569" />
          </mesh>
        </>
      ) : (
        <>
          <mesh castShadow position={[0, 1.05, 0]}>
            <capsuleGeometry args={[0.46, 1.05, 4, 10]} />
            <meshStandardMaterial color={color} roughness={0.68} />
          </mesh>
          <mesh castShadow position={[0, 2.02, 0]}>
            <sphereGeometry args={[0.4, 12, 10]} />
            <meshStandardMaterial color="#f4d2ae" />
          </mesh>
        </>
      )}
    </group>
  );
}
