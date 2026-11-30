"use client";

import { Canvas, useFrame } from "@react-three/fiber";
import { useEffect, useRef } from "react";
import * as THREE from "three";
import type { ActorSnapshot, RoomSnapshot } from "@boomtown/shared";
import { TOWN_SQUARE } from "@boomtown/world";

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

interface GameSceneProps {
  actors: ActorSnapshot[];
  room: RoomSnapshot | null;
  localPlayerId: string;
}

export function GameScene({ actors, room, localPlayerId }: GameSceneProps) {
  return (
    <div className="game-scene" aria-label="小镇三维游戏场景">
      <Canvas
        dpr={[1, 1.5]}
        camera={{ position: [0, 72, 58], fov: 45, near: 0.1, far: 250 }}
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
        {actors.map((actor) => {
          const player = room?.players.find((candidate) => candidate.id === actor.playerId);
          return (
            <ActorMesh
              key={actor.playerId}
              actor={actor}
              role={player?.role ?? "guard"}
              isLocal={actor.playerId === localPlayerId}
              connected={player?.connection === "connected"}
            />
          );
        })}
      </Canvas>
    </div>
  );
}

function ActorMesh({
  actor,
  role,
  isLocal,
  connected,
}: {
  actor: ActorSnapshot;
  role: "boss" | "guard" | "spectator";
  isLocal: boolean;
  connected: boolean;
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
    group.current.rotation.y = actor.yaw;
  });

  const isBoss = role === "boss";
  const color = isBoss ? "#cf6357" : isLocal ? "#f5bf4f" : "#4f82c3";
  return (
    <group
      ref={group}
      position={[actor.position.x, actor.position.y, actor.position.z]}
      visible={connected}
    >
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
