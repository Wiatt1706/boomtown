import { useFrame } from "@react-three/fiber";
import * as React from "react";
import { useEffect, useRef } from "react";
import * as THREE from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import type { GLTF } from "three/examples/jsm/loaders/GLTFLoader.js";
import { clone as cloneSkeleton } from "three/examples/jsm/utils/SkeletonUtils.js";
import type { ActorSnapshot, RoomSnapshot } from "@boomtown/shared";
import { PROTOCOL } from "@boomtown/shared";

/** 快照历史：存两帧远端快照做线性插值 */
export interface SnapshotFrame {
  actors: Map<string, ActorSnapshot>;
  receivedAt: number;
  serverTimeMs: number;
}

/**
 * 角色渲染需要的场景状态（结构类型，与 game-scene 的 sceneStateRef 兼容）。
 * 只声明用到的字段，避免与主模块产生运行时依赖。
 */
interface CharacterSceneState {
  actors: ActorSnapshot[];
  room: RoomSnapshot | null;
  localPlayerId: string;
  serverNow: number;
  /** Boss 技能状态：用于驱动 Attack 动画 */
  stomp?: { id: number } | null;
  breath?: { id: number } | null;
}

const MAX_ACTOR_SLOTS = 10;
/** 小怪渲染槽位数量：地图初始 10 只 + Boss 两阶段各召唤 2 只，与服务器上限一致。 */
const MAX_MONSTER_SLOTS = 14;
/**
 * 模型建模时正面朝 +Z，而玩法约定的前向是 -Z，
 * 因此在 yaw 基础上补半圈，否则角色会「倒着跑」、枪口对着镜头。
 */
const MODEL_YAW_OFFSET = Math.PI;

/* ========================================================================= */
/* GLB 骨骼角色：守卫 = 卡通小镇居民，Boss = 卡通机械领主                       */
/* 资源来自 Quaternius（CC0），见 public/models/CREDITS.md                    */
/* ========================================================================= */

const characterLoader = new GLTFLoader();

function loadCharacterGLB(file: string): Promise<GLTF | null> {
  return new Promise((resolve) => {
    characterLoader.load(
      file,
      (gltf) => resolve(gltf),
      undefined,
      (error) => {
        console.warn(`[boomtown] 角色模型加载失败，将使用程序化后备：${file}`, error);
        resolve(null);
      },
    );
  });
}

const guardModelPromise = loadCharacterGLB("/models/guard-cartoon.glb");
const bossModelPromise = loadCharacterGLB("/models/boss-robot.glb");
/** 守卫最多 9 人（10 席扣除 Boss） */
const GUARD_AVATAR_SLOTS = 9;

/** 卡通小镇居民配色：不同 slot 给不同衬衫/头发，避免一排克隆人。 */
const GUARD_PALETTES = [
  { shirt: "#d9785f", pants: "#33415c", skin: "#e8b98f", hair: "#4a3226" },
  { shirt: "#3f8f83", pants: "#2f3e46", skin: "#d9a074", hair: "#2b2119" },
  { shirt: "#e9c46a", pants: "#5c4a3d", skin: "#f0c49a", hair: "#6b4a2f" },
  { shirt: "#7d6a9e", pants: "#3b3550", skin: "#c98e66", hair: "#201a17" },
  { shirt: "#457b9d", pants: "#2a3d4f", skin: "#eac3a1", hair: "#5a3c28" },
  { shirt: "#c06c84", pants: "#4a3048", skin: "#e2ae86", hair: "#33241c" },
  { shirt: "#81b29a", pants: "#3d5a52", skin: "#f2cba6", hair: "#7a5638" },
  { shirt: "#e29578", pants: "#4e3b34", skin: "#d49b70", hair: "#241a14" },
  { shirt: "#5e60ce", pants: "#34366b", skin: "#e6b58c", hair: "#3c2a1e" },
] as const;

interface RuntimeActionSet {
  idle?: THREE.AnimationAction;
  walk?: THREE.AnimationAction;
  run?: THREE.AnimationAction;
  jump?: THREE.AnimationAction;
  attack?: THREE.AnimationAction;
  death?: THREE.AnimationAction;
}

interface AvatarRuntime {
  root: THREE.Group;
  mixer: THREE.AnimationMixer;
  actions: RuntimeActionSet;
  current: THREE.AnimationAction | null;
  currentKey: keyof RuntimeActionSet | "";
  materials: THREE.Material[];
  geometries: THREE.BufferGeometry[];
  /** 归一化尺寸后脚底与根节点的偏移，放置时叠加到地面高度 */
  footOffset: number;
  lastHp: number;
  attackUntil: number;
  lastSkillId: number;
}

/** 角色模型接管渲染的状态：CharacterInstancer 据此隐藏程序化身体，避免叠模。 */
export const avatarRenderState = { guardsReady: false };

function getMeshMaterials(mesh: THREE.Mesh): THREE.Material[] {
  return Array.isArray(mesh.material) ? mesh.material : [mesh.material];
}

/** 复制材质并改色，保证每个角色可以有自己的衬衫/头发颜色。 */
function cloneAndTintMaterial(
  source: THREE.Material,
  tint: (name: string, material: THREE.MeshStandardMaterial) => void,
): THREE.Material {
  const material = source.clone() as THREE.MeshStandardMaterial;
  if ((material as THREE.MeshStandardMaterial).isMeshStandardMaterial) {
    material.roughness = 0.82;
    material.metalness = 0.05;
    tint(source.name, material);
  }
  return material;
}

/** 统一模型尺寸/脚底高度；SkinnedMesh 需要先算蒙皮后的包围盒。 */
function fitCharacterModel(root: THREE.Object3D, targetHeight: number): void {
  root.updateMatrixWorld(true);
  root.traverse((object) => {
    const mesh = object as THREE.SkinnedMesh;
    if (mesh.isSkinnedMesh) mesh.computeBoundingBox();
  });
  const box = new THREE.Box3();
  root.traverse((object) => {
    const mesh = object as THREE.Mesh;
    if (!mesh.isMesh) return;
    if ((mesh as THREE.SkinnedMesh).isSkinnedMesh && (mesh as THREE.SkinnedMesh).boundingBox) {
      box.union(
        (mesh as THREE.SkinnedMesh).boundingBox!.clone().applyMatrix4(mesh.matrixWorld),
      );
    } else {
      mesh.geometry.computeBoundingBox();
      if (mesh.geometry.boundingBox) {
        box.union(mesh.geometry.boundingBox.clone().applyMatrix4(mesh.matrixWorld));
      }
    }
  });
  if (box.isEmpty()) return;
  const size = box.getSize(new THREE.Vector3());
  if (size.y <= 0.0001) return;
  const scale = targetHeight / size.y;
  root.scale.multiplyScalar(scale);
  root.updateMatrixWorld(true);
  root.traverse((object) => {
    const mesh = object as THREE.SkinnedMesh;
    if (mesh.isSkinnedMesh) mesh.computeBoundingBox();
  });
  box.setFromObject(root);
  root.position.y -= box.min.y;
}

function createGuardAvatar(model: GLTF, slot: number): AvatarRuntime {
  const root = cloneSkeleton(model.scene) as THREE.Group;
  const palette = GUARD_PALETTES[slot % GUARD_PALETTES.length]!;
  const materials: THREE.Material[] = [];
  const geometries: THREE.BufferGeometry[] = [];

  // 把 5 个材质分组烘焙进顶点色，9 个守卫从 45 次 draw call 降到 9 次。
  // 每个守卫仍可拥有自己的衬衫/裤子/发色，几何按实例克隆（约 4.5k tris）。
  const paletteMap: Record<string, string> = {
    Shirt: palette.shirt,
    Pants: palette.pants,
    Skin: palette.skin,
    Hair: palette.hair,
    Eyes: "#1a1a1a",
  };

  root.traverse((object) => {
    const mesh = object as THREE.SkinnedMesh;
    if (!mesh.isMesh) return;
    mesh.castShadow = true; // 单材质后只有 9 次阴影 draw call，保留角色落地阴影
    mesh.receiveShadow = true;
    mesh.frustumCulled = false;

    const sourceMaterials = getMeshMaterials(mesh);
    const geometry = mesh.geometry.clone();
    const vertexCount = geometry.getAttribute("position").count;
    const colors = new Float32Array(vertexCount * 3);
    const color = new THREE.Color();
    const index = geometry.getIndex();
    const groups = geometry.groups.length > 0
      ? geometry.groups
      : [{ start: 0, count: index ? index.count : vertexCount, materialIndex: 0 }];

    for (const group of groups) {
      const material = sourceMaterials[group.materialIndex ?? 0];
      color.set(paletteMap[material?.name ?? ""] ?? palette.shirt);
      const end = group.start + group.count;
      if (index) {
        for (let cursor = group.start; cursor < end; cursor += 1) {
          const vertex = index.getX(cursor);
          colors[vertex * 3] = color.r;
          colors[vertex * 3 + 1] = color.g;
          colors[vertex * 3 + 2] = color.b;
        }
      } else {
        for (let cursor = group.start; cursor < end; cursor += 1) {
          colors[cursor * 3] = color.r;
          colors[cursor * 3 + 1] = color.g;
          colors[cursor * 3 + 2] = color.b;
        }
      }
    }

    geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
    geometry.clearGroups();
    mesh.geometry = geometry;
    const material = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.84,
      metalness: 0.03,
    });
    mesh.material = material;
    materials.push(material);
    geometries.push(geometry);
  });

  fitCharacterModel(root, 1.8);
  const footOffset = root.position.y;
  const mixer = new THREE.AnimationMixer(root);
  const actions: RuntimeActionSet = {};
  const bind = (key: keyof RuntimeActionSet, suffix: string) => {
    const clip = model.animations.find((candidate) => candidate.name.includes(suffix));
    if (!clip) return;
    const action = mixer.clipAction(clip);
    if (key === "jump" || key === "attack" || key === "death") {
      action.setLoop(THREE.LoopOnce, 1);
      action.clampWhenFinished = true;
    }
    actions[key] = action;
  };
  bind("idle", "Man_Idle");
  bind("walk", "Man_Walk");
  bind("run", "Man_Run");
  bind("jump", "Man_Jump");
  bind("death", "Man_Death");

  return {
    root,
    mixer,
    actions,
    current: null,
    currentKey: "",
    materials,
    geometries,
    footOffset,
    lastHp: -1,
    attackUntil: 0,
    lastSkillId: 0,
  };
}

function playAvatarAction(
  runtime: AvatarRuntime,
  key: keyof RuntimeActionSet,
  fadeSeconds = 0.2,
): void {
  const next = runtime.actions[key];
  if (!next || runtime.current === next) return;
  next.reset().fadeIn(fadeSeconds).play();
  runtime.current?.fadeOut(fadeSeconds);
  runtime.current = next;
  runtime.currentKey = key;
}

/** 守卫骨骼角色：只渲染远端玩家（本地第一人称 / Boss 由专属视图处理）。 */
export function GuardAvatars({
  sceneStateRef,
  snapHistory,
}: {
  sceneStateRef: React.MutableRefObject<CharacterSceneState>;
  snapHistory: React.MutableRefObject<SnapshotFrame[]>;
}) {
  const groupRef = useRef<THREE.Group>(null);
  const runtimes = useRef<AvatarRuntime[]>([]);
  const [model, setModel] = React.useState<GLTF | null>(null);
  const visual = React.useMemo<ActorVisual>(
    () => ({ x: 0, y: 0, z: 0, yaw: 0, speed: 0 }),
    [],
  );

  useEffect(() => {
    let alive = true;
    guardModelPromise.then((gltf) => {
      if (alive && gltf) setModel(gltf);
    });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    const group = groupRef.current;
    if (!group || !model) return;
    const created: AvatarRuntime[] = [];
    for (let slot = 0; slot < GUARD_AVATAR_SLOTS; slot += 1) {
      const runtime = createGuardAvatar(model, slot);
      group.add(runtime.root);
      created.push(runtime);
    }
    runtimes.current = created;
    avatarRenderState.guardsReady = true;
    return () => {
      avatarRenderState.guardsReady = false;
      for (const runtime of created) {
        group.remove(runtime.root);
        runtime.mixer.stopAllAction();
        for (const material of runtime.materials) material.dispose();
        for (const geometry of runtime.geometries) geometry.dispose();
      }
      runtimes.current = [];
    };
  }, [model]);

  useFrame((_, delta) => {
    const sid = sceneStateRef.current;
    const bossId = sid.room?.bossId;
    const guards = sid.actors.filter(
      (actor) =>
        (actor.kind ?? "player") === "player" &&
        actor.playerId !== sid.localPlayerId &&
        actor.playerId !== bossId,
    );
    const now = performance.now();

    for (let slot = 0; slot < runtimes.current.length; slot += 1) {
      const runtime = runtimes.current[slot]!;
      const actor = guards[slot];
      runtime.root.visible = Boolean(actor);
      if (!actor) {
        runtime.lastHp = -1;
        continue;
      }
      sampleActorVisual(actor, snapHistory.current, visual, now);
      runtime.root.position.set(visual.x, visual.y + runtime.footOffset, visual.z);
      runtime.root.rotation.y = visual.yaw;

      const airborne = Math.abs(actor.velocity.y) > 1.6;
      if (actor.hp <= 0) {
        playAvatarAction(runtime, "death", 0.12);
      } else if (runtime.lastHp <= 0 && runtime.currentKey === "death") {
        // 复活：从死亡姿势回到待机
        runtime.current?.stop();
        runtime.current = null;
        runtime.currentKey = "";
        playAvatarAction(runtime, "idle", 0.15);
      } else if (airborne) {
        playAvatarAction(runtime, "jump", 0.1);
      } else if (visual.speed > 3.4) {
        playAvatarAction(runtime, "run", 0.18);
        runtime.current?.setEffectiveTimeScale(
          THREE.MathUtils.clamp(visual.speed / 5.2, 0.85, 1.4),
        );
      } else if (visual.speed > 0.3) {
        playAvatarAction(runtime, "walk", 0.18);
        runtime.current?.setEffectiveTimeScale(
          THREE.MathUtils.clamp(visual.speed / 2.2, 0.8, 1.6),
        );
      } else {
        playAvatarAction(runtime, "idle", 0.25);
        runtime.current?.setEffectiveTimeScale(1);
      }
      runtime.lastHp = actor.hp;
      runtime.mixer.update(delta);
    }
  });

  return <group ref={groupRef} />;
}

/** 按 kind 取第 index 个 Actor，避免玩家与小怪互相挤占槽位。 */
export function pickActor(
  actors: ActorSnapshot[],
  kind: "player" | "monster",
  index: number,
): ActorSnapshot | undefined {
  let seen = 0;
  for (const actor of actors) {
    if ((actor.kind ?? "player") !== kind) continue;
    if (seen === index) return actor;
    seen += 1;
  }
  return undefined;
}

/* ========================================================================= */
/* 共享角色资产                                                              */
/* 士兵/小怪/武器原本是每槽位各建几十个 Mesh（10 玩家 + 6 小怪时 draw call    */
/* 会成倍膨胀）。这里把「不会单独动画」的部件按顶点色烘焙成单个几何，         */
/* 再用 InstancedMesh 跨槽位实例化；只保留武器/眼睛/光环这些需要独立动画的部件。*/
/* ========================================================================= */

interface CharacterAssets {
  bodyMaterial: THREE.MeshStandardMaterial;
  weaponMaterial: THREE.MeshStandardMaterial;
  playerBody: THREE.BufferGeometry;
  playerGoggles: THREE.BufferGeometry;
  gogglesMaterial: THREE.MeshStandardMaterial;
  burnRing: THREE.BufferGeometry;
  burnRingMaterial: THREE.MeshBasicMaterial;
  monsterBody: THREE.BufferGeometry;
  monsterEyes: THREE.BufferGeometry;
  eyesMaterial: THREE.MeshStandardMaterial;
  monsterRing: THREE.BufferGeometry;
  monsterRingMaterial: THREE.MeshBasicMaterial;
  weaponBody: THREE.BufferGeometry;
  lens: THREE.BufferGeometry;
  lensMaterial: THREE.MeshBasicMaterial;
  dot: THREE.BufferGeometry;
  dotMaterial: THREE.MeshBasicMaterial;
  muzzle: THREE.BufferGeometry;
  muzzleMaterial: THREE.MeshBasicMaterial;
}

interface ColoredPart {
  geometry: THREE.BufferGeometry;
  color: string;
  position?: [number, number, number];
  rotation?: [number, number, number];
}

/** 把若干基础几何按位置/旋转烘焙成一个带顶点色的合并几何（材质统一）。 */
function mergeColoredParts(parts: ColoredPart[]): THREE.BufferGeometry {
  const list: THREE.BufferGeometry[] = [];
  const matrix = new THREE.Matrix4();
  const position = new THREE.Vector3();
  const scale = new THREE.Vector3(1, 1, 1);
  const quaternion = new THREE.Quaternion();
  const euler = new THREE.Euler();
  const color = new THREE.Color();
  for (const part of parts) {
    const source = part.geometry;
    const geometry = source.index ? source.toNonIndexed() : source.clone();
    source.dispose();
    euler.set(
      part.rotation?.[0] ?? 0,
      part.rotation?.[1] ?? 0,
      part.rotation?.[2] ?? 0,
    );
    quaternion.setFromEuler(euler);
    position.set(
      part.position?.[0] ?? 0,
      part.position?.[1] ?? 0,
      part.position?.[2] ?? 0,
    );
    matrix.compose(position, quaternion, scale);
    geometry.applyMatrix4(matrix);
    color.set(part.color);
    const count = geometry.attributes.position!.count;
    const colors = new Float32Array(count * 3);
    for (let index = 0; index < count; index += 1) {
      colors[index * 3] = color.r;
      colors[index * 3 + 1] = color.g;
      colors[index * 3 + 2] = color.b;
    }
    geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
    list.push(geometry);
  }
  const merged = mergeGeometries(list, false);
  for (const geometry of list) geometry.dispose();
  return merged!;
}

let characterAssetsCache: CharacterAssets | null = null;

export function getCharacterAssets(): CharacterAssets {
  if (characterAssetsCache) return characterAssetsCache;

  const playerBody = mergeColoredParts([
    { geometry: new THREE.CapsuleGeometry(0.16, 0.5, 3, 8), color: "#2c3a35", position: [-0.19, 0.42, 0] },
    { geometry: new THREE.CapsuleGeometry(0.16, 0.5, 3, 8), color: "#2c3a35", position: [0.19, 0.42, 0] },
    { geometry: new THREE.BoxGeometry(0.24, 0.16, 0.36), color: "#1d2622", position: [-0.19, 0.1, 0.06] },
    { geometry: new THREE.BoxGeometry(0.24, 0.16, 0.36), color: "#1d2622", position: [0.19, 0.1, 0.06] },
    { geometry: new THREE.CapsuleGeometry(0.46, 1.05, 4, 10), color: "#4f82c3", position: [0, 1.05, 0] },
    { geometry: new THREE.BoxGeometry(0.66, 0.62, 0.44), color: "#37474a", position: [0, 1.3, 0.1] },
    { geometry: new THREE.CylinderGeometry(0.47, 0.47, 0.13, 10), color: "#22292b", position: [0, 0.86, 0] },
    { geometry: new THREE.BoxGeometry(0.16, 0.18, 0.12), color: "#4a3a28", position: [-0.3, 0.84, 0.36] },
    { geometry: new THREE.SphereGeometry(0.2, 8, 6), color: "#37474a", position: [-0.52, 1.55, 0] },
    { geometry: new THREE.SphereGeometry(0.2, 8, 6), color: "#37474a", position: [0.52, 1.55, 0] },
    { geometry: new THREE.SphereGeometry(0.4, 12, 10), color: "#f4d2ae", position: [0, 2.02, 0] },
    {
      geometry: new THREE.SphereGeometry(0.43, 12, 8, 0, Math.PI * 2, 0, Math.PI * 0.62),
      color: "#2f3d34",
      position: [0, 2.12, -0.02],
    },
  ]);

  const monsterBody = mergeColoredParts([
    { geometry: new THREE.CapsuleGeometry(0.12, 0.3, 2, 6), color: "#1b2023", position: [-0.18, 0.26, 0] },
    { geometry: new THREE.CapsuleGeometry(0.12, 0.3, 2, 6), color: "#1b2023", position: [0.18, 0.26, 0] },
    { geometry: new THREE.CapsuleGeometry(0.33, 0.62, 3, 8), color: "#2c3236", position: [0, 0.82, 0] },
    { geometry: new THREE.BoxGeometry(0.56, 0.34, 0.3), color: "#1d2225", position: [0, 1.02, -0.14], rotation: [0.25, 0, 0] },
    { geometry: new THREE.SphereGeometry(0.26, 10, 8), color: "#363d42", position: [0, 1.32, 0.1] },
    { geometry: new THREE.BoxGeometry(0.24, 0.12, 0.16), color: "#d8cfbd", position: [0, 1.2, 0.26] },
    { geometry: new THREE.BoxGeometry(0.12, 0.5, 0.12), color: "#262c30", position: [-0.38, 0.92, 0.22], rotation: [1.05, 0, 0.2] },
    { geometry: new THREE.BoxGeometry(0.12, 0.5, 0.12), color: "#262c30", position: [0.38, 0.92, 0.22], rotation: [1.05, 0, -0.2] },
    { geometry: new THREE.ConeGeometry(0.07, 0.18, 6), color: "#c9c2b2", position: [-0.4, 0.78, 0.5] },
    { geometry: new THREE.ConeGeometry(0.07, 0.18, 6), color: "#c9c2b2", position: [0.4, 0.78, 0.5] },
  ]);

  const weaponBody = mergeColoredParts([
    { geometry: new THREE.BoxGeometry(0.1, 0.13, 0.52), color: "#3a3f47" },
    { geometry: new THREE.BoxGeometry(0.055, 0.055, 0.34), color: "#22262b", position: [0, 0.015, 0.42] },
    { geometry: new THREE.BoxGeometry(0.075, 0.2, 0.13), color: "#4a3a28", position: [0, -0.14, 0.02] },
    { geometry: new THREE.BoxGeometry(0.07, 0.18, 0.1), color: "#2e3238", position: [0, -0.13, -0.14], rotation: [0.28, 0, 0] },
    { geometry: new THREE.SphereGeometry(0.085, 8, 6), color: "#f4d2ae", position: [0.045, -0.1, -0.12] },
    { geometry: new THREE.SphereGeometry(0.08, 8, 6), color: "#f4d2ae", position: [-0.02, -0.02, 0.3] },
    { geometry: new THREE.BoxGeometry(0.062, 0.04, 0.42), color: "#1a1d21", position: [0, 0.088, 0.02] },
    { geometry: new THREE.BoxGeometry(0.07, 0.1, 0.11), color: "#24282d", position: [0, 0.15, 0.02] },
    { geometry: new THREE.CylinderGeometry(0.042, 0.046, 0.09, 16), color: "#1b1f24", position: [0, 0.17, 0.055], rotation: [Math.PI / 2, 0, 0] },
    { geometry: new THREE.BoxGeometry(0.014, 0.085, 0.075), color: "#24282d", position: [-0.053, 0.17, 0.06] },
    { geometry: new THREE.BoxGeometry(0.014, 0.085, 0.075), color: "#24282d", position: [0.053, 0.17, 0.06] },
    { geometry: new THREE.BoxGeometry(0.085, 0.08, 0.3), color: "#2b3036", position: [0, 0, 0.28] },
    { geometry: new THREE.BoxGeometry(0.08, 0.13, 0.26), color: "#2b3036", position: [0, -0.01, -0.36] },
  ]);

  // 眼睛、镜片、红点、枪口闪光需要自发光/透明/单独显隐，保持独立小几何
  const eyeL = new THREE.SphereGeometry(0.055, 8, 6);
  eyeL.translate(-0.1, 0, 0);
  const eyeR = new THREE.SphereGeometry(0.055, 8, 6);
  eyeR.translate(0.1, 0, 0);
  const monsterEyes = mergeGeometries([eyeL, eyeR], false)!;
  eyeL.dispose();
  eyeR.dispose();

  characterAssetsCache = {
    bodyMaterial: new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.78, metalness: 0.12 }),
    weaponMaterial: new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.55, metalness: 0.32 }),
    playerBody,
    playerGoggles: new THREE.BoxGeometry(0.5, 0.12, 0.1),
    gogglesMaterial: new THREE.MeshStandardMaterial({
      color: "#7fe0c0",
      emissive: "#7fe0c0",
      emissiveIntensity: 1.4,
      roughness: 0.25,
      metalness: 0.4,
    }),
    burnRing: new THREE.RingGeometry(0.8, 1.05, 32),
    burnRingMaterial: new THREE.MeshBasicMaterial({ color: "#ff8a3d", transparent: true, opacity: 0.85 }),
    monsterBody,
    monsterEyes,
    eyesMaterial: new THREE.MeshStandardMaterial({
      color: "#ff3b30",
      emissive: "#ff3b30",
      emissiveIntensity: 2.6,
      roughness: 0.2,
    }),
    monsterRing: new THREE.RingGeometry(0.5, 0.72, 20),
    monsterRingMaterial: new THREE.MeshBasicMaterial({
      color: "#ff3b30",
      transparent: true,
      opacity: 0.22,
      depthWrite: false,
    }),
    weaponBody,
    lens: new THREE.CircleGeometry(0.036, 18),
    lensMaterial: new THREE.MeshBasicMaterial({
      color: "#9fe6ff",
      transparent: true,
      opacity: 0.18,
      depthWrite: false,
    }),
    dot: new THREE.CircleGeometry(0.0065, 8),
    dotMaterial: new THREE.MeshBasicMaterial({
      color: "#ff4a3d",
      transparent: true,
      opacity: 0.95,
      depthWrite: false,
    }),
    muzzle: new THREE.SphereGeometry(0.16, 8, 6),
    muzzleMaterial: new THREE.MeshBasicMaterial({
      color: "#ffe9a8",
      transparent: true,
      opacity: 0.9,
      depthWrite: false,
    }),
  };
  return characterAssetsCache;
}

interface ActorVisual {
  x: number;
  y: number;
  z: number;
  yaw: number;
  speed: number;
}

/** 从快照历史采样某个 Actor 的插值位姿（玩家与小怪实例化共用）。 */
export function sampleActorVisual(
  actor: ActorSnapshot,
  history: SnapshotFrame[],
  out: ActorVisual,
  now: number,
): void {
  out.x = actor.position.x;
  out.y = actor.position.y;
  out.z = actor.position.z;
  out.yaw = actor.yaw + MODEL_YAW_OFFSET;
  out.speed = Math.hypot(actor.velocity.x, actor.velocity.z);
  if (history.length < 2) return;
  const a = history[history.length - 2]!;
  const b = history[history.length - 1]!;
  const actorA = a.actors.get(actor.playerId);
  const actorB = b.actors.get(actor.playerId);
  if (!actorA || !actorB) return;
  const elapsed = now - a.receivedAt;
  const interval = Math.max(1, b.receivedAt - a.receivedAt);
  let t = (elapsed - PROTOCOL.INTERP_DELAY_MS) / interval;
  t = Math.max(0, Math.min(1, t));
  out.x = actorA.position.x + (actorB.position.x - actorA.position.x) * t;
  out.y = actorA.position.y + (actorB.position.y - actorA.position.y) * t;
  out.z = actorA.position.z + (actorB.position.z - actorA.position.z) * t;
  let yawDiff = actorB.yaw - actorA.yaw;
  while (yawDiff > Math.PI) yawDiff -= Math.PI * 2;
  while (yawDiff < -Math.PI) yawDiff += Math.PI * 2;
  out.yaw = actorA.yaw + yawDiff * t + MODEL_YAW_OFFSET;
  out.speed = Math.hypot(actorB.velocity.x, actorB.velocity.z);
}

/* ========================================================================= */
/* WeaponModel — 步枪 + 双手 + 枪口闪光，第一人称视图模型                       */
/* ========================================================================= */

export function WeaponModel({
  muzzleRef,
  muzzleLightRef,
}: {
  muzzleRef: React.RefObject<THREE.Mesh | null>;
  muzzleLightRef: React.RefObject<THREE.PointLight | null>;
}) {
  const assets = getCharacterAssets();
  return (
    <group>
      {/* 枪身/枪管/双手等静态部件已按顶点色合并为单个网格（1 次 draw call） */}
      <mesh castShadow geometry={assets.weaponBody} material={assets.weaponMaterial} />
      <mesh geometry={assets.lens} material={assets.lensMaterial} position={[0, 0.17, 0.102]} />
      <mesh geometry={assets.dot} material={assets.dotMaterial} position={[0, 0.17, 0.108]} />
      {/* 枪口闪光 */}
      <mesh
        ref={muzzleRef}
        geometry={assets.muzzle}
        material={assets.muzzleMaterial}
        position={[0, 0.015, 0.62]}
        visible={false}
      />
      {/* 枪口点光源：开火瞬间照亮周围墙面，落地后指数衰减 */}
      <pointLight
        ref={muzzleLightRef}
        position={[0, 0.015, 0.66]}
        color="#ffd9a0"
        intensity={0}
        distance={7}
        decay={2}
      />
    </group>
  );
}

/* ========================================================================= */
/* CharacterInstancer — 玩家身体/武器、小怪、光环的跨槽位实例化                */
/* 每类部件合并成 1 个几何后，用 InstancedMesh 一次画完全部槽位；              */
/* 每帧只改实例矩阵，draw call 与在线人数无关。                                */
/* ========================================================================= */

const WORLD_UP_AXIS = new THREE.Vector3(0, 1, 0);

export function CharacterInstancer({
  sceneStateRef,
  snapHistory,
}: {
  sceneStateRef: React.MutableRefObject<CharacterSceneState>;
  snapHistory: React.MutableRefObject<SnapshotFrame[]>;
}) {
  const assets = React.useMemo(() => getCharacterAssets(), []);
  const playerBodyRef = useRef<THREE.InstancedMesh>(null);
  const playerGogglesRef = useRef<THREE.InstancedMesh>(null);
  const playerWeaponRef = useRef<THREE.InstancedMesh>(null);
  const playerBurnRef = useRef<THREE.InstancedMesh>(null);
  const monsterBodyRef = useRef<THREE.InstancedMesh>(null);
  const monsterEyesRef = useRef<THREE.InstancedMesh>(null);
  const monsterRingRef = useRef<THREE.InstancedMesh>(null);
  /** 上一帧血量，用于识别「刚被打中」；按小怪槽位记录 */
  const lastHpRef = useRef<number[]>(Array.from({ length: MAX_MONSTER_SLOTS }, () => -1));
  const flashUntilRef = useRef<number[]>(Array.from({ length: MAX_MONSTER_SLOTS }, () => 0));

  const temp = React.useMemo(
    () => ({
      visual: { x: 0, y: 0, z: 0, yaw: 0, speed: 0 } as ActorVisual,
      matrix: new THREE.Matrix4(),
      pos: new THREE.Vector3(),
      offset: new THREE.Vector3(),
      scale: new THREE.Vector3(),
      quat: new THREE.Quaternion(),
      yawQuat: new THREE.Quaternion(),
      euler: new THREE.Euler(),
    }),
    [],
  );

  // 初始所有实例缩到 0（避免第一帧全部叠在原点），并启用动态矩阵更新
  useEffect(() => {
    const zero = new THREE.Matrix4().makeScale(0, 0, 0);
    const meshes = [
      playerBodyRef.current,
      playerGogglesRef.current,
      playerWeaponRef.current,
      playerBurnRef.current,
      monsterBodyRef.current,
      monsterEyesRef.current,
      monsterRingRef.current,
    ];
    for (const mesh of meshes) {
      if (!mesh) continue;
      for (let index = 0; index < mesh.count; index += 1) mesh.setMatrixAt(index, zero);
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.instanceMatrix.needsUpdate = true;
    }
  }, []);

  useFrame(() => {
    const sid = sceneStateRef.current;
    const history = snapHistory.current;
    const now = performance.now();
    const { visual, matrix, pos, offset, scale, quat, yawQuat, euler } = temp;

    // ---------- 玩家身体 / 护目镜 / 灼烧光环 ----------
    // GLB 骨骼守卫就绪后，程序化身体让位；灼烧光环仍然绘制。
    const hideProceduralBody = avatarRenderState.guardsReady;
    for (let slot = 0; slot < MAX_ACTOR_SLOTS; slot += 1) {
      const body = playerBodyRef.current;
      if (!body) break;
      const actor = pickActor(sid.actors, "player", slot);
      const isLocal = actor?.playerId === sid.localPlayerId;
      const isBossActor = actor?.playerId === sid.room?.bossId;
      if (!actor || isLocal || isBossActor) {
        // 本地第一人称/Boss 由专属模型渲染；空槽位同样缩到 0
        matrix.makeScale(0, 0, 0);
        body.setMatrixAt(slot, matrix);
        playerGogglesRef.current?.setMatrixAt(slot, matrix);
        playerWeaponRef.current?.setMatrixAt(slot, matrix);
        playerBurnRef.current?.setMatrixAt(slot, matrix);
        continue;
      }
      sampleActorVisual(actor, history, visual, now);
      yawQuat.setFromAxisAngle(WORLD_UP_AXIS, visual.yaw);
      scale.setScalar(1);
      pos.set(visual.x, visual.y, visual.z);

      if (hideProceduralBody) {
        matrix.makeScale(0, 0, 0);
        body.setMatrixAt(slot, matrix);
        playerGogglesRef.current?.setMatrixAt(slot, matrix);
        playerWeaponRef.current?.setMatrixAt(slot, matrix);
      } else {
        matrix.compose(pos, yawQuat, scale);
        body.setMatrixAt(slot, matrix);

        // 护目镜：身体本地坐标 (0, 2.04, 0.33)
        offset.set(0, 2.04, 0.33).applyQuaternion(yawQuat);
        pos.set(visual.x + offset.x, visual.y + offset.y, visual.z + offset.z);
        matrix.compose(pos, yawQuat, scale);
        playerGogglesRef.current?.setMatrixAt(slot, matrix);

        // 武器（含双手）：角色右手侧，跟随身体朝向，实例化后不再逐把武器动画
        offset.set(-0.38, 1.02, 0.42).applyQuaternion(yawQuat);
        pos.set(visual.x + offset.x, visual.y + offset.y, visual.z + offset.z);
        matrix.compose(pos, yawQuat, scale);
        playerWeaponRef.current?.setMatrixAt(slot, matrix);
      }

      // 灼烧光环：平铺在脚下
      if (actor.burnUntilMs > 0) {
        euler.set(-Math.PI / 2, 0, 0);
        quat.setFromEuler(euler);
        pos.set(visual.x, visual.y + 0.045, visual.z);
        matrix.compose(pos, quat, scale);
      } else {
        matrix.makeScale(0, 0, 0);
      }
      playerBurnRef.current?.setMatrixAt(slot, matrix);
    }

    // ---------- 小怪身体 / 红眼 / 红环 ----------
    const time = now / 1000;
    for (let slot = 0; slot < MAX_MONSTER_SLOTS; slot += 1) {
      const body = monsterBodyRef.current;
      if (!body) break;
      const monster = pickActor(sid.actors, "monster", slot);
      if (!monster || monster.hp <= 0) {
        matrix.makeScale(0, 0, 0);
        body.setMatrixAt(slot, matrix);
        monsterEyesRef.current?.setMatrixAt(slot, matrix);
        monsterRingRef.current?.setMatrixAt(slot, matrix);
        lastHpRef.current[slot] = -1;
        continue;
      }
      sampleActorVisual(monster, history, visual, now);

      // 受击瞬间让红眼熄灭一下，配合命中火星形成「打中了」的读数
      const lastHp = lastHpRef.current[slot] ?? -1;
      if (lastHp >= 0 && monster.hp < lastHp) {
        flashUntilRef.current[slot] = now + 90;
      }
      lastHpRef.current[slot] = monster.hp;

      // 移动时躯体起伏 + 前倾；静止时缓慢呼吸
      const speed = visual.speed;
      const moving = speed > 0.4;
      const bobY = moving
        ? Math.abs(Math.sin(time * 9)) * Math.min(0.09, speed * 0.028)
        : Math.sin(time * 2.2) * 0.02;
      const lean = -Math.min(0.22, speed * 0.05);
      euler.set(lean, visual.yaw, 0, "YXZ");
      quat.setFromEuler(euler);
      scale.setScalar(1);
      pos.set(visual.x, visual.y + bobY, visual.z);
      matrix.compose(pos, quat, scale);
      body.setMatrixAt(slot, matrix);

      // 红眼：受击熄灭 = 缩到 0
      if (now < (flashUntilRef.current[slot] ?? 0)) {
        matrix.makeScale(0, 0, 0);
      } else {
        offset.set(0, 1.36, 0.28).applyQuaternion(quat);
        pos.set(visual.x + offset.x, visual.y + bobY + offset.y, visual.z + offset.z);
        matrix.compose(pos, quat, scale);
      }
      monsterEyesRef.current?.setMatrixAt(slot, matrix);

      // 地面红环
      euler.set(-Math.PI / 2, 0, 0);
      quat.setFromEuler(euler);
      pos.set(visual.x, visual.y + 0.03, visual.z);
      matrix.compose(pos, quat, scale);
      monsterRingRef.current?.setMatrixAt(slot, matrix);
    }

    for (const mesh of [
      playerBodyRef.current,
      playerGogglesRef.current,
      playerWeaponRef.current,
      playerBurnRef.current,
      monsterBodyRef.current,
      monsterEyesRef.current,
      monsterRingRef.current,
    ]) {
      if (mesh) mesh.instanceMatrix.needsUpdate = true;
    }
  });

  return (
    <group>
      <instancedMesh
        ref={playerBodyRef}
        args={[assets.playerBody, assets.bodyMaterial, MAX_ACTOR_SLOTS]}
        castShadow
        receiveShadow
        frustumCulled={false}
      />
      <instancedMesh
        ref={playerGogglesRef}
        args={[assets.playerGoggles, assets.gogglesMaterial, MAX_ACTOR_SLOTS]}
        frustumCulled={false}
      />
      <instancedMesh
        ref={playerWeaponRef}
        args={[assets.weaponBody, assets.weaponMaterial, MAX_ACTOR_SLOTS]}
        castShadow
        frustumCulled={false}
      />
      <instancedMesh
        ref={playerBurnRef}
        args={[assets.burnRing, assets.burnRingMaterial, MAX_ACTOR_SLOTS]}
        frustumCulled={false}
      />
      <instancedMesh
        ref={monsterBodyRef}
        args={[assets.monsterBody, assets.bodyMaterial, MAX_MONSTER_SLOTS]}
        castShadow
        receiveShadow
        frustumCulled={false}
      />
      <instancedMesh
        ref={monsterEyesRef}
        args={[assets.monsterEyes, assets.eyesMaterial, MAX_MONSTER_SLOTS]}
        frustumCulled={false}
      />
      <instancedMesh
        ref={monsterRingRef}
        args={[assets.monsterRing, assets.monsterRingMaterial, MAX_MONSTER_SLOTS]}
        frustumCulled={false}
      />
    </group>
  );
}

/* ========================================================================= */
/* BossVisual — 巨型 Boss 专属模型：阶段色背鳍、背部核心弱点、硬直闪烁          */
/* ========================================================================= */

interface BossAssets {
  body: THREE.BufferGeometry;
  fins: THREE.BufferGeometry;
  eyes: THREE.BufferGeometry;
  core: THREE.BufferGeometry;
  bodyMaterial: THREE.MeshStandardMaterial;
  finMaterial: THREE.MeshStandardMaterial;
  eyeMaterial: THREE.MeshBasicMaterial;
  coreMaterial: THREE.MeshStandardMaterial;
}

const BOSS_FIN_COLORS = ["#ff7a3c", "#ffb02e", "#ff3b30"] as const;
let bossAssetsCache: BossAssets | null = null;

function getBossAssets(): BossAssets {
  if (bossAssetsCache) return bossAssetsCache;

  // 建模朝 +Z（与其他角色一致），由 MODEL_YAW_OFFSET 转成玩法前向。
  const body = mergeColoredParts([
    { geometry: new THREE.BoxGeometry(1.0, 0.36, 1.5), color: "#3a3f3a", position: [-0.9, 0.18, 0.25] },
    { geometry: new THREE.BoxGeometry(1.0, 0.36, 1.5), color: "#3a3f3a", position: [0.9, 0.18, 0.25] },
    { geometry: new THREE.CapsuleGeometry(0.5, 1.1, 3, 8), color: "#4a5147", position: [-0.9, 1.0, 0] },
    { geometry: new THREE.CapsuleGeometry(0.5, 1.1, 3, 8), color: "#4a5147", position: [0.9, 1.0, 0] },
    { geometry: new THREE.CapsuleGeometry(1.15, 2.0, 4, 12), color: "#55604f", position: [0, 2.7, 0] },
    { geometry: new THREE.SphereGeometry(1.0, 12, 10), color: "#7d8a6a", position: [0, 2.5, 0.62] },
    { geometry: new THREE.SphereGeometry(0.72, 10, 8), color: "#4a5147", position: [-1.15, 3.6, 0] },
    { geometry: new THREE.SphereGeometry(0.72, 10, 8), color: "#4a5147", position: [1.15, 3.6, 0] },
    { geometry: new THREE.CapsuleGeometry(0.34, 1.0, 3, 8), color: "#4a5147", position: [-1.55, 2.95, 0.25], rotation: [0, 0, 0.35] },
    { geometry: new THREE.CapsuleGeometry(0.34, 1.0, 3, 8), color: "#4a5147", position: [1.55, 2.95, 0.25], rotation: [0, 0, -0.35] },
    { geometry: new THREE.SphereGeometry(1.0, 14, 12), color: "#55604f", position: [0, 4.5, 0.7] },
    { geometry: new THREE.BoxGeometry(1.4, 0.3, 0.55), color: "#3d453c", position: [0, 4.92, 1.32] },
    { geometry: new THREE.BoxGeometry(1.2, 0.62, 1.3), color: "#5f6b58", position: [0, 4.25, 1.5] },
    { geometry: new THREE.BoxGeometry(1.1, 0.32, 1.15), color: "#7d8a6a", position: [0, 3.92, 1.55] },
    { geometry: new THREE.ConeGeometry(0.08, 0.24, 6), color: "#e8e2cf", position: [-0.34, 3.98, 1.98], rotation: [Math.PI, 0, 0] },
    { geometry: new THREE.ConeGeometry(0.08, 0.24, 6), color: "#e8e2cf", position: [0.34, 3.98, 1.98], rotation: [Math.PI, 0, 0] },
    { geometry: new THREE.CapsuleGeometry(0.75, 1.4, 3, 8), color: "#4a5147", position: [0, 1.45, -1.9], rotation: [Math.PI / 2, 0, 0] },
    { geometry: new THREE.CapsuleGeometry(0.5, 1.5, 3, 8), color: "#465046", position: [0, 1.0, -3.3], rotation: [Math.PI / 2, 0, 0] },
    { geometry: new THREE.ConeGeometry(0.36, 1.5, 7), color: "#3d453c", position: [0, 0.7, -4.45], rotation: [-Math.PI / 2, 0, 0] },
  ]);

  // 背鳍独立材质：阶段色 + 蓄力/硬直时呼吸发光。
  const finParts: THREE.BufferGeometry[] = [];
  const finSpecs: Array<[number, number, number, number, number]> = [
    [0.3, 0.85, 0, 4.12, -0.15],
    [0.44, 1.15, 0, 3.45, -0.85],
    [0.5, 1.25, 0, 2.65, -1.6],
    [0.42, 1.0, 0, 1.85, -2.35],
  ];
  for (const [radius, height, x, y, z] of finSpecs) {
    const cone = new THREE.ConeGeometry(radius, height, 4);
    cone.rotateX(-0.32);
    cone.translate(x, y, z);
    finParts.push(cone);
  }
  const fins = mergeGeometries(finParts, false)!;
  for (const part of finParts) part.dispose();

  const eyeL = new THREE.SphereGeometry(0.13, 8, 6);
  eyeL.translate(-0.34, 4.62, 1.6);
  const eyeR = new THREE.SphereGeometry(0.13, 8, 6);
  eyeR.translate(0.34, 4.62, 1.6);
  const eyes = mergeGeometries([eyeL, eyeR], false)!;
  eyeL.dispose();
  eyeR.dispose();

  const core = new THREE.SphereGeometry(0.58, 12, 10);
  core.translate(0, 2.2, -2.5);

  bossAssetsCache = {
    body,
    fins,
    eyes,
    core,
    bodyMaterial: new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.72,
      metalness: 0.12,
    }),
    finMaterial: new THREE.MeshStandardMaterial({
      color: BOSS_FIN_COLORS[0],
      emissive: BOSS_FIN_COLORS[0],
      emissiveIntensity: 1.2,
      roughness: 0.45,
      metalness: 0.2,
    }),
    eyeMaterial: new THREE.MeshBasicMaterial({ color: "#ffd166" }),
    coreMaterial: new THREE.MeshStandardMaterial({
      color: "#ff9d3c",
      emissive: "#ff5a2c",
      emissiveIntensity: 2.2,
      roughness: 0.3,
    }),
  };
  return bossAssetsCache;
}

function ProceduralBossVisual({
  sceneStateRef,
  snapHistory,
  look,
  localState,
}: {
  sceneStateRef: React.MutableRefObject<CharacterSceneState>;
  snapHistory: React.MutableRefObject<SnapshotFrame[]>;
  /** 本地 Boss 的即时朝向（快照 15Hz 会有 66ms 延迟，转向看起来会拖） */
  look?: { current: { yaw: number } };
  /** 本地 Boss 的预测位置（与服务端快照对齐前先按预测渲染） */
  localState?: { current: { pos: { x: number; y: number; z: number } } };
}) {
  const assets = React.useMemo(() => getBossAssets(), []);
  const group = useRef<THREE.Group>(null);
  const visual = React.useMemo<ActorVisual>(
    () => ({ x: 0, y: 0, z: 0, yaw: 0, speed: 0 }),
    [],
  );

  useFrame(() => {
    const groupRef = group.current;
    if (!groupRef) return;
    const sid = sceneStateRef.current;
    const bossId = sid.room?.bossId;
    const actor = bossId
      ? sid.actors.find((candidate) => candidate.playerId === bossId)
      : undefined;
    if (!actor || actor.hp <= 0) {
      groupRef.visible = false;
      return;
    }

    groupRef.visible = true;
    const now = performance.now();
    const isLocalBoss = bossId === sid.localPlayerId;
    if (isLocalBoss && look && localState) {
      // 本地 Boss：第三人称下按预测位置即时转向，避免快照延迟造成“转身拖影”
      visual.x = localState.current.pos.x;
      visual.y = localState.current.pos.y;
      visual.z = localState.current.pos.z;
      visual.yaw = look.current.yaw + MODEL_YAW_OFFSET;
      visual.speed = 0;
    } else {
      sampleActorVisual(actor, snapHistory.current, visual, now);
    }
    const stunned = actor.stunnedUntilMs > sid.serverNow;
    groupRef.position.set(
      visual.x,
      visual.y + Math.sin(now / 620) * 0.05,
      visual.z,
    );
    groupRef.rotation.set(0, visual.yaw, stunned ? Math.sin(now / 45) * 0.025 : 0);

    const phase = Math.min(3, Math.max(1, actor.bossPhase));
    const finColor = BOSS_FIN_COLORS[phase - 1]!;
    assets.finMaterial.color.set(finColor);
    assets.finMaterial.emissive.set(finColor);
    assets.finMaterial.emissiveIntensity = stunned
      ? 0.5 + Math.abs(Math.sin(now / 55)) * 2.6
      : 1.1 + Math.sin(now / 380 + phase) * 0.35;
    assets.coreMaterial.emissiveIntensity = stunned
      ? 0.6 + Math.abs(Math.sin(now / 60)) * 1.8
      : 1.9 + Math.sin(now / 300) * 0.5;
  });

  return (
    <group ref={group} visible={false}>
      <mesh castShadow receiveShadow geometry={assets.body} material={assets.bodyMaterial} />
      <mesh geometry={assets.fins} material={assets.finMaterial} />
      <mesh geometry={assets.eyes} material={assets.eyeMaterial} />
      <mesh geometry={assets.core} material={assets.coreMaterial} />
    </group>
  );
}

/* ========================================================================= */
/* Boss GLB：Quaternius 卡通机械领主（黄铜/钢件 + 骨骼动画）                   */
/* 旧程序化模型只作为加载前/加载失败的后备，保证零资产时也能玩。               */
/* ========================================================================= */

const BOSS_TARGET_HEIGHT = 5.2;
/** 卡通小镇机械领主配色：暖铜主装甲 + 钢灰关节 + 深色内衬。 */
const BOSS_TINT: Record<string, string> = {
  Main: "#c87a45",
  Grey: "#8e99a2",
  Black: "#262c33",
};

/**
 * 装甲分块：用绑定空间 position 生成约 0.5m 的方格，
 * 让机械表面出现「一块块装甲板拼接」的暗缝与轻微色差。
 * varying 取自蒙皮前的顶点坐标，所以动画时纹理牢牢贴在网格上。
 */
function applyBrickPattern(material: THREE.Material, brickSize: number): void {
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uBrickSize = { value: brickSize };
    shader.vertexShader = `varying vec3 vBrickPos;\n${shader.vertexShader}`.replace(
      "#include <begin_vertex>",
      "#include <begin_vertex>\n  vBrickPos = position;",
    );
    shader.fragmentShader = `varying vec3 vBrickPos;\nuniform float uBrickSize;\n${shader.fragmentShader}`.replace(
      "#include <color_fragment>",
      `#include <color_fragment>
       vec3 brickPos = vBrickPos / uBrickSize;
       vec3 brickCell = floor(brickPos);
       vec3 brickFrac = abs(fract(brickPos) - 0.5);
       float brickSeam = smoothstep(0.42, 0.5, max(brickFrac.x, max(brickFrac.y, brickFrac.z)));
       float brickHash = fract(sin(dot(brickCell, vec3(12.9898, 78.233, 37.719))) * 43758.5453);
       float brickShade = 1.0 + (brickHash - 0.5) * 0.09 - brickSeam * 0.12;
       diffuseColor.rgb *= brickShade;`,
    );
  };
  material.customProgramCacheKey = () => "boss-brick-v1";
  material.needsUpdate = true;
}

function createBossAvatar(model: GLTF): AvatarRuntime {
  const root = cloneSkeleton(model.scene) as THREE.Group;
  const materials: THREE.Material[] = [];

  root.traverse((object) => {
    const mesh = object as THREE.Mesh;
    if (!mesh.isMesh) return;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.frustumCulled = false;
    const tinted = getMeshMaterials(mesh).map((material) => {
      const next = cloneAndTintMaterial(material, (name, target) => {
        const color = BOSS_TINT[name];
        if (color) target.color.set(color);
      }) as THREE.MeshStandardMaterial;
      // 机械材质：块面着色 + 适度金属感，保持卡通玩具的厚重感
      next.flatShading = true;
      next.roughness = 0.48;
      next.metalness = 0.16;
      next.needsUpdate = true;
      materials.push(next);
      return next;
    });
    mesh.material = Array.isArray(mesh.material) ? tinted : tinted[0]!;
  });

  fitCharacterModel(root, BOSS_TARGET_HEIGHT);
  const footOffset = root.position.y;
  // 装甲格按世界尺度约 0.5m 换算到模型绑定空间；蒙皮动画时随表面一起变形
  const brickSize = 0.5 / Math.max(0.0001, root.scale.y);
  for (const material of materials) applyBrickPattern(material, brickSize);

  const mixer = new THREE.AnimationMixer(root);
  const actions: RuntimeActionSet = {};
  const bind = (key: keyof RuntimeActionSet, suffix: string) => {
    const clip = model.animations.find((candidate) => candidate.name.includes(suffix));
    if (!clip) return;
    const action = mixer.clipAction(clip);
    if (key === "jump" || key === "attack" || key === "death") {
      action.setLoop(THREE.LoopOnce, 1);
      action.clampWhenFinished = true;
    }
    actions[key] = action;
  };
  bind("idle", "Robot_Idle");
  bind("walk", "Robot_Walking");
  bind("run", "Robot_Running");
  bind("jump", "Robot_Jump");
  bind("attack", "Robot_Punch");
  bind("death", "Robot_Death");

  return {
    root,
    mixer,
    actions,
    current: null,
    currentKey: "",
    materials,
    geometries: [],
    footOffset,
    lastHp: -1,
    attackUntil: 0,
    lastSkillId: 0,
  };
}

interface BossVisualProps {
  sceneStateRef: React.MutableRefObject<CharacterSceneState>;
  snapHistory: React.MutableRefObject<SnapshotFrame[]>;
  /** 本地 Boss 的即时朝向（快照 15Hz 会有 66ms 延迟，转向看起来会拖） */
  look?: { current: { yaw: number } };
  /** 本地 Boss 的预测位置（与服务端快照对齐前先按预测渲染） */
  localState?: { current: { pos: { x: number; y: number; z: number } } };
}

function BossAvatar({ model, sceneStateRef, snapHistory, look, localState }: BossVisualProps & { model: GLTF }) {
  const groupRef = useRef<THREE.Group>(null);
  const coreGroupRef = useRef<THREE.Group>(null);
  const runtimeRef = useRef<AvatarRuntime | null>(null);
  const coreRef = useRef<THREE.MeshStandardMaterial>(null);
  /** 本地 Boss 的视觉朝向：比服务端朝向稍慢，巨兽转身才有重量感 */
  const visualYawRef = useRef<number | null>(null);
  /** 上一帧本地 Boss 位置：用来从位移推算移动速度，驱动走/跑动画 */
  const lastPosRef = useRef<{ x: number; z: number } | null>(null);
  const visual = React.useMemo<ActorVisual>(
    () => ({ x: 0, y: 0, z: 0, yaw: 0, speed: 0 }),
    [],
  );

  useEffect(() => {
    const group = groupRef.current;
    if (!group) return;
    const runtime = createBossAvatar(model);
    group.add(runtime.root);
    runtimeRef.current = runtime;
    return () => {
      group.remove(runtime.root);
      runtime.mixer.stopAllAction();
      for (const material of runtime.materials) material.dispose();
      for (const geometry of runtime.geometries) geometry.dispose();
      runtimeRef.current = null;
    };
  }, [model]);

  useFrame((_, delta) => {
    const runtime = runtimeRef.current;
    if (!runtime) return;
    const sid = sceneStateRef.current;
    const bossId = sid.room?.bossId;
    const actor = bossId
      ? sid.actors.find((candidate) => candidate.playerId === bossId)
      : undefined;
    if (!actor || actor.hp <= 0) {
      runtime.root.visible = false;
      if (coreGroupRef.current) coreGroupRef.current.visible = false;
      runtime.lastHp = -1;
      return;
    }
    runtime.root.visible = true;

    const now = performance.now();
    const isLocalBoss = bossId === sid.localPlayerId;
    if (isLocalBoss && look && localState) {
      // 本地 Boss：第三人称下按预测位置即时转向，避免快照延迟造成「转身拖影」
      visual.x = localState.current.pos.x;
      visual.y = localState.current.pos.y;
      visual.z = localState.current.pos.z;
      const targetYaw = look.current.yaw + MODEL_YAW_OFFSET;
      if (visualYawRef.current === null) {
        visualYawRef.current = targetYaw;
      } else {
        let diff = targetYaw - visualYawRef.current;
        while (diff > Math.PI) diff -= Math.PI * 2;
        while (diff < -Math.PI) diff += Math.PI * 2;
        visualYawRef.current += diff * (1 - Math.exp(-18 * Math.min(delta, 0.05)));
      }
      visual.yaw = visualYawRef.current;
      // 本地 Boss 没有快照速度：用预测位移反推，否则会一直播 Idle
      const last = lastPosRef.current;
      const step = Math.max(delta, 1 / 240);
      visual.speed = last
        ? Math.min(12, Math.hypot(visual.x - last.x, visual.z - last.z) / step)
        : 0;
      lastPosRef.current = { x: visual.x, z: visual.z };
    } else {
      sampleActorVisual(actor, snapHistory.current, visual, now);
      visualYawRef.current = visual.yaw;
      lastPosRef.current = { x: visual.x, z: visual.z };
    }

    // 技能事件（践踏蓄力 / 吐息蓄力）触发一次攻击动画，结束后回到移动状态
    const skillId = Math.max(sid.stomp?.id ?? 0, sid.breath?.id ?? 0);
    if (skillId > runtime.lastSkillId) {
      runtime.lastSkillId = skillId;
      runtime.attackUntil = now + 1050;
    }

    const stunned = actor.stunnedUntilMs > sid.serverNow;
    runtime.root.position.set(visual.x, visual.y + runtime.footOffset, visual.z);
    runtime.root.rotation.set(
      0,
      visual.yaw,
      stunned ? Math.sin(now / 45) * 0.02 : 0,
    );

    // 弱点跟随 Boss 位姿（独立于骨骼，避免蒙皮缩放带来的坐标换算）
    const coreGroup = coreGroupRef.current;
    if (coreGroup) {
      coreGroup.visible = true;
      coreGroup.position.copy(runtime.root.position);
      coreGroup.rotation.copy(runtime.root.rotation);
    }

    const airborne = Math.abs(actor.velocity.y) > 1.6;
    if (now < runtime.attackUntil) {
      playAvatarAction(runtime, "attack", 0.08);
    } else if (airborne) {
      playAvatarAction(runtime, "jump", 0.12);
    } else if (visual.speed > 3.2) {
      playAvatarAction(runtime, "run", 0.2);
      runtime.current?.setEffectiveTimeScale(
        THREE.MathUtils.clamp(visual.speed / 4.6, 0.9, 1.4),
      );
    } else if (visual.speed > 0.3) {
      playAvatarAction(runtime, "walk", 0.2);
      runtime.current?.setEffectiveTimeScale(
        THREE.MathUtils.clamp(visual.speed / 2.4, 0.8, 1.4),
      );
    } else {
      playAvatarAction(runtime, "idle", 0.25);
    }
    runtime.mixer.update(delta);

    if (coreRef.current) {
      coreRef.current.emissiveIntensity = stunned
        ? 0.8 + Math.abs(Math.sin(now / 60)) * 2.4
        : 1.6 + Math.sin(now / 320) * 0.45;
    }
  });

  return (
    <group ref={groupRef}>
      <group ref={coreGroupRef} visible={false}>
        {/* 背部弱点：与 content/boss.json 的 back_core 局部偏移对应（模型朝 +Z，背面在 -Z） */}
        <mesh position={[0, 2.7, -0.9]}>
          <sphereGeometry args={[0.6, 16, 12]} />
          <meshStandardMaterial
            ref={coreRef}
            color="#ff9d3c"
            emissive="#ff5a2c"
            emissiveIntensity={1.8}
            roughness={0.3}
            metalness={0.1}
          />
        </mesh>
      </group>
    </group>
  );
}

/** Boss 外部入口：GLB 就绪前用程序化积木后备，避免首帧空模型。 */
export function BossVisual(props: BossVisualProps) {
  const [model, setModel] = React.useState<GLTF | null>(null);

  useEffect(() => {
    let alive = true;
    bossModelPromise.then((gltf) => {
      if (alive && gltf) setModel(gltf);
    });
    return () => {
      alive = false;
    };
  }, []);

  return model ? <BossAvatar model={model} {...props} /> : <ProceduralBossVisual {...props} />;
}
