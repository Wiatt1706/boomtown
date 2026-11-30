import { INPUT_BUTTON, PROTOCOL, ROLE } from "@boomtown/shared";
import type {
  ActorSnapshot,
  ClientEvent,
  RoomSnapshot,
  ServerEvent,
  Vec3,
} from "@boomtown/shared";
import { TOWN_SQUARE } from "@boomtown/world";

export const MOVEMENT = {
  GUARD_SPEED_MPS: 6,
  BOSS_SPEED_MPS: 4.2,
  SPRINT_MULTIPLIER: 1.4,
  GUARD_RADIUS_M: 0.55,
  BOSS_RADIUS_M: 1.8,
  INPUT_TIMEOUT_MS: 250,
} as const;

type InputEvent = Extract<ClientEvent, { type: "input" }>;
type ActorRole = RoomSnapshot["players"][number]["role"];

interface ActorState extends ActorSnapshot {
  role: ActorRole;
  input: InputEvent | null;
  lastInputAtMs: number;
}

interface SolidBox {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

const SOLID_BOXES: SolidBox[] = TOWN_SQUARE.world.buildings.map((building) => {
  const xs = building.footprint.points.map(([x]) => x);
  const zs = building.footprint.points.map(([, z]) => z);
  return {
    minX: Math.min(...xs),
    maxX: Math.max(...xs),
    minZ: Math.min(...zs),
    maxZ: Math.max(...zs),
  };
});

/** 服务端唯一的角色位置真源；客户端输入不会直接修改位置。 */
export class ActorManager {
  private readonly actors = new Map<string, ActorState>();

  applyInput(playerId: string, event: InputEvent, nowMs: number): boolean {
    const actor = this.actors.get(playerId);
    if (!actor || event.sequence <= actor.sequence) return false;

    const moveLength = Math.hypot(event.move.x, event.move.z);
    const moveScale = moveLength > 1 ? 1 / moveLength : 1;
    actor.sequence = event.sequence;
    actor.input = {
      ...event,
      move: {
        x: event.move.x * moveScale,
        z: event.move.z * moveScale,
      },
      yaw: Math.atan2(Math.sin(event.yaw), Math.cos(event.yaw)),
      pitch: Math.max(-1.4, Math.min(1.4, event.pitch)),
      buttons: event.buttons & INPUT_BUTTON.SPRINT,
    };
    actor.lastInputAtMs = nowMs;
    return true;
  }

  sync(room: RoomSnapshot, events: ServerEvent[] = []): void {
    for (const event of events) {
      if (event.type === "round_started") {
        for (const actor of this.actors.values()) this.resetActor(actor, room);
      } else if (event.type === "player_respawned") {
        const actor = this.actors.get(event.playerId);
        if (actor) this.resetActor(actor, room);
      } else if (
        event.type === "player_disconnected" ||
        event.type === "player_reconnected"
      ) {
        const actor = this.actors.get(event.playerId);
        if (actor) {
          this.stop(actor);
          if (event.type === "player_reconnected") actor.sequence = 0;
        }
      }
    }

    const playerIds = new Set(room.players.map((player) => player.id));
    for (const playerId of this.actors.keys()) {
      if (!playerIds.has(playerId)) this.actors.delete(playerId);
    }

    for (const player of room.players) {
      const existing = this.actors.get(player.id);
      if (existing) {
        existing.role = player.role;
        continue;
      }
      const actor: ActorState = {
        playerId: player.id,
        role: player.role,
        sequence: 0,
        position: { x: 0, y: 0, z: 0 },
        velocity: { x: 0, y: 0, z: 0 },
        yaw: 0,
        pitch: 0,
        hp: player.role === ROLE.BOSS ? 1_200_000 : 100,
        input: null,
        lastInputAtMs: 0,
      };
      this.resetActor(actor, room);
      this.actors.set(player.id, actor);
    }
  }

  tick(room: RoomSnapshot, nowMs: number): void {
    const dt = 1 / PROTOCOL.TICK_RATE;
    const players = new Map(room.players.map((player) => [player.id, player]));

    for (const actor of this.actors.values()) {
      const player = players.get(actor.playerId);
      if (!player || player.connection !== "connected" || !player.alive) {
        this.stop(actor);
        continue;
      }
      if (!actor.input || nowMs - actor.lastInputAtMs > MOVEMENT.INPUT_TIMEOUT_MS) {
        this.stop(actor);
        continue;
      }

      const isBoss = actor.role === ROLE.BOSS;
      const sprinting =
        !isBoss && (actor.input.buttons & INPUT_BUTTON.SPRINT) !== 0;
      const speed =
        (isBoss ? MOVEMENT.BOSS_SPEED_MPS : MOVEMENT.GUARD_SPEED_MPS) *
        (sprinting ? MOVEMENT.SPRINT_MULTIPLIER : 1);
      const radius = isBoss ? MOVEMENT.BOSS_RADIUS_M : MOVEMENT.GUARD_RADIUS_M;
      const nextX = this.clampToWorld(
        actor.position.x + actor.input.move.x * speed * dt,
        radius,
        TOWN_SQUARE.world.area.width / 2,
      );
      const nextZ = this.clampToWorld(
        actor.position.z + actor.input.move.z * speed * dt,
        radius,
        TOWN_SQUARE.world.area.depth / 2,
      );
      const resolvedX = this.isBlocked(nextX, actor.position.z, radius)
        ? actor.position.x
        : nextX;
      const resolvedZ = this.isBlocked(resolvedX, nextZ, radius)
        ? actor.position.z
        : nextZ;

      actor.velocity = {
        x: (resolvedX - actor.position.x) / dt,
        y: 0,
        z: (resolvedZ - actor.position.z) / dt,
      };
      actor.position.x = resolvedX;
      actor.position.z = resolvedZ;
      actor.yaw = actor.input.yaw;
      actor.pitch = actor.input.pitch;
    }
  }

  getSnapshot(): ActorSnapshot[] {
    return [...this.actors.values()]
      .sort((a, b) => a.playerId.localeCompare(b.playerId))
      .map((actor) => ({
        playerId: actor.playerId,
        sequence: actor.sequence,
        position: { ...actor.position },
        velocity: { ...actor.velocity },
        yaw: actor.yaw,
        pitch: actor.pitch,
        hp: actor.hp,
      }));
  }

  private resetActor(actor: ActorState, room: RoomSnapshot): void {
    const player = room.players.find((candidate) => candidate.id === actor.playerId);
    if (!player) return;
    actor.role = player.role;
    actor.position = this.spawnPosition(actor.playerId, player.role, room);
    actor.hp = player.role === ROLE.BOSS ? 1_200_000 : 100;
    this.stop(actor);
  }

  private spawnPosition(playerId: string, role: ActorRole, room: RoomSnapshot): Vec3 {
    const spawnRole = role === ROLE.BOSS ? ROLE.BOSS : ROLE.GUARD;
    const points = TOWN_SQUARE.gameLayer.spawnpoints.filter(
      (point) => point.role === spawnRole,
    );
    const peers = room.players
      .filter((player) => (player.role === ROLE.BOSS ? ROLE.BOSS : ROLE.GUARD) === spawnRole)
      .map((player) => player.id);
    const index = Math.max(0, peers.indexOf(playerId));
    const point = points[index % points.length] ?? TOWN_SQUARE.gameLayer.spawnpoints[0];
    if (!point) return { x: 0, y: 0, z: 0 };
    const lap = Math.floor(index / points.length);
    return {
      x: point.position.x + lap * 1.5,
      y: point.position.y,
      z: point.position.z + lap * 1.5,
    };
  }

  private clampToWorld(value: number, radius: number, halfSize: number): number {
    return Math.max(-halfSize + radius, Math.min(halfSize - radius, value));
  }

  private isBlocked(x: number, z: number, radius: number): boolean {
    const halfWidth = TOWN_SQUARE.world.area.width / 2;
    const halfDepth = TOWN_SQUARE.world.area.depth / 2;
    if (
      x - radius < -halfWidth ||
      x + radius > halfWidth ||
      z - radius < -halfDepth ||
      z + radius > halfDepth
    ) {
      return true;
    }
    return SOLID_BOXES.some(
      (box) =>
        x + radius > box.minX &&
        x - radius < box.maxX &&
        z + radius > box.minZ &&
        z - radius < box.maxZ,
    );
  }

  private stop(actor: ActorState): void {
    actor.input = null;
    actor.velocity = { x: 0, y: 0, z: 0 };
  }
}
