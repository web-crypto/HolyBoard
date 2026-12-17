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
 * Generates a chunky, beveled, dipped/powder-coated steel washer profile matching the user's photo.
 */
function getWasherGeometry(): THREE.LatheGeometry {
  if (sharedWasherGeo) return sharedWasherGeo;

  const rIn = WASHER_INNER_RADIUS;
  const rOut = WASHER_OUTER_RADIUS;
  const h = WASHER_HEIGHT / 2;
  const bev = 0.0024;

  // Closed lathe profile around Y axis with smooth beveled outer & inner rims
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

  sharedWasherGeo = new THREE.LatheGeometry(pts, 36);
  sharedWasherGeo.computeVertexNormals();
  return sharedWasherGeo;
}

/**
 * Subtle powder-coat metallic texture for tactile painted steel washers.
 */
function createWasherMaterial(team: TeamId): THREE.MeshPhysicalMaterial {
  if (washerMaterials[team]) return washerMaterials[team]!;

  const colorHex = team === 'blue' ? 0x5cc8ff : 0xff5a45;
  const emissiveHex = team === 'blue' ? 0x165a8a : 0x7c1d12;

  const mat = new THREE.MeshPhysicalMaterial({
    color: colorHex,
    emissive: emissiveHex,
    emissiveIntensity: 0.08,
    metalness: 0.34,
    roughness: 0.28,
    clearcoat: 0.55,
    clearcoatRoughness: 0.22,
  });

  washerMaterials[team] = mat;
  return mat;
}

export function setWashersNightGlow(enabled: boolean): void {
  (['blue', 'red'] as const).forEach((team) => {
    const mat = createWasherMaterial(team);
    mat.emissiveIntensity = enabled ? 0.52 : 0.08;
  });
}

export function createWasherMesh(team: TeamId): THREE.Group {
  const holder = new THREE.Group();
  const body = new THREE.Mesh(getWasherGeometry(), createWasherMaterial(team));
  body.castShadow = true;
  body.receiveShadow = true;
  holder.add(body);

  // Subtle brushed steel inner ring glint + painted stripe dot so you can SEE the frisbee spin!
  const accentRing = new THREE.Mesh(
    new THREE.TorusGeometry(
      (WASHER_OUTER_RADIUS + WASHER_INNER_RADIUS) * 0.5,
      0.0011,
      6,
      28,
    ),
    new THREE.MeshStandardMaterial({
      color: team === 'blue' ? 0xd9f4ff : 0xffe0d6,
      roughness: 0.22,
      metalness: 0.55,
    }),
  );
  accentRing.rotation.x = Math.PI / 2;
  accentRing.position.y = WASHER_HEIGHT / 2 + 0.0004;
  holder.add(accentRing);

  // Spin indicator tick on top so players visually see gyroscopic frisbee spin!
  const spinTick = new THREE.Mesh(
    new THREE.BoxGeometry(0.011, 0.0014, 0.004),
    new THREE.MeshBasicMaterial({
      color: team === 'blue' ? 0xffffff : 0xfff0d4,
    }),
  );
  spinTick.position.set(
    (WASHER_OUTER_RADIUS + WASHER_INNER_RADIUS) * 0.5,
    WASHER_HEIGHT / 2 + 0.0007,
    0,
  );
  holder.add(spinTick);

  holder.userData.team = team;
  holder.userData.teamColor = TEAM_COLORS[team].hex;
  return holder;
}
