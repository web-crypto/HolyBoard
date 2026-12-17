import * as THREE from 'three';
import {
  TEAM_COLORS,
  WASHER_HEIGHT,
  WASHER_INNER_RADIUS,
  WASHER_OUTER_RADIUS,
} from '../game/constants';
import type { TeamId } from '../game/types';

let sharedWasherGeo: THREE.LatheGeometry | null = null;
const washerMaterials: Partial<Record<TeamId, THREE.MeshPhysicalMaterial>> = {};

/**
 * Generates an authentic flat stamped/machined steel washer profile (~5.6 mm thick, 12.8:1 aspect ratio)
 * with crisp 0.7 mm machined chamfers on outer & inner edges — NOT a thick rounded donut!
 */
function getWasherGeometry(): THREE.LatheGeometry {
  if (sharedWasherGeo) return sharedWasherGeo;

  const rIn = WASHER_INNER_RADIUS;
  const rOut = WASHER_OUTER_RADIUS;
  const h = WASHER_HEIGHT / 2;
  const bev = 0.00075; // crisp 0.75 mm machined edge bevel

  const pts = [
    new THREE.Vector2(rIn + bev, -h),
    new THREE.Vector2(rOut - bev, -h),
    new THREE.Vector2(rOut, -h + bev),
    new THREE.Vector2(rOut, h - bev),
    new THREE.Vector2(rOut - bev, h),
    new THREE.Vector2(rIn + bev, h),
    new THREE.Vector2(rIn, h - bev),
    new THREE.Vector2(rIn, -h + bev),
    new THREE.Vector2(rIn + bev, -h),
  ];

  sharedWasherGeo = new THREE.LatheGeometry(pts, 44);
  sharedWasherGeo.computeVertexNormals();
  return sharedWasherGeo;
}

/**
 * Procedural fine brushed-steel + satin powder-coat roughness/bump texture so washers look like real heavy metal.
 */
let sharedMetalRoughness: THREE.CanvasTexture | null = null;
function getMetalMicroTexture(): THREE.CanvasTexture {
  if (sharedMetalRoughness) return sharedMetalRoughness;
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#5a5a5a';
  ctx.fillRect(0, 0, size, size);

  // Subtle concentric lathe-turned metallic grain & micro scuffs
  for (let i = 0; i < 400; i++) {
    const y = Math.random() * size;
    const v = Math.floor(65 + Math.random() * 65);
    ctx.fillStyle = `rgba(${v},${v},${v},0.35)`;
    ctx.fillRect(0, y, size, 1);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  sharedMetalRoughness = tex;
  return tex;
}

function createWasherMaterial(team: TeamId): THREE.MeshPhysicalMaterial {
  if (washerMaterials[team]) return washerMaterials[team]!;

  const colorHex = team === 'blue' ? 0x4dbef5 : 0xe84d3a;
  const emissiveHex = team === 'blue' ? 0x0d3d63 : 0x5c140b;

  const mat = new THREE.MeshPhysicalMaterial({
    color: colorHex,
    emissive: emissiveHex,
    emissiveIntensity: 0.05,
    metalness: 0.58,
    roughness: 0.34,
    roughnessMap: getMetalMicroTexture(),
    clearcoat: 0.38,
    clearcoatRoughness: 0.28,
  });

  washerMaterials[team] = mat;
  return mat;
}

export function setWashersNightGlow(enabled: boolean): void {
  (['blue', 'red'] as const).forEach((team) => {
    const mat = createWasherMaterial(team);
    mat.emissiveIntensity = enabled ? 0.45 : 0.05;
  });
}

export function createWasherMesh(team: TeamId): THREE.Group {
  const holder = new THREE.Group();
  const body = new THREE.Mesh(getWasherGeometry(), createWasherMaterial(team));
  body.castShadow = true;
  body.receiveShadow = true;
  holder.add(body);

  // Subtle bare-steel outer chamfer glint so the flat metallic disc silhouette pops in sunlight & firelight!
  const steelMat = new THREE.MeshStandardMaterial({
    color: 0xd8dfe8,
    metalness: 0.88,
    roughness: 0.24,
  });
  const outerBevelRing = new THREE.Mesh(
    new THREE.TorusGeometry(WASHER_OUTER_RADIUS - 0.0005, 0.00045, 6, 36),
    steelMat,
  );
  outerBevelRing.rotation.x = Math.PI / 2;
  outerBevelRing.position.y = WASHER_HEIGHT / 2 - 0.0003;
  holder.add(outerBevelRing);

  const innerBevelRing = new THREE.Mesh(
    new THREE.TorusGeometry(WASHER_INNER_RADIUS + 0.0005, 0.00045, 6, 28),
    steelMat,
  );
  innerBevelRing.rotation.x = Math.PI / 2;
  innerBevelRing.position.y = WASHER_HEIGHT / 2 - 0.0003;
  holder.add(innerBevelRing);

  holder.userData.team = team;
  holder.userData.teamColor = TEAM_COLORS[team].hex;
  return holder;
}
