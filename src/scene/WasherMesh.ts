import * as THREE from 'three';
import {
  TEAM_COLORS,
  WASHER_HEIGHT,
  WASHER_INNER_RADIUS,
  WASHER_OUTER_RADIUS,
} from '../game/constants';
import type { TeamId } from '../game/types';

let sharedWasherGeo: THREE.LatheGeometry | null = null;
let sharedOuterBevelGeo: THREE.TorusGeometry | null = null;
let sharedInnerBevelGeo: THREE.TorusGeometry | null = null;
let sharedOuterRimGeo: THREE.CylinderGeometry | null = null;
let sharedSteelEdgeMat: THREE.MeshPhysicalMaterial | null = null;
const washerMaterials: Partial<Record<TeamId, THREE.MeshPhysicalMaterial>> = {};

/**
 * Generates an authentic flat stamped/machined steel washer profile (~5.6 mm thick, 12.8:1 aspect ratio)
 * with crisp 0.75 mm machined chamfers on outer & inner edges — NOT a thick rounded donut!
 * Collider dimensions (WASHER_OUTER_RADIUS, WASHER_INNER_RADIUS, WASHER_HEIGHT) are strictly preserved.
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

  sharedWasherGeo = new THREE.LatheGeometry(pts, 48);
  sharedWasherGeo.computeVertexNormals();
  return sharedWasherGeo;
}

/**
 * Procedural concentric lathe-turned brushed-steel roughness & tangent-space normal maps.
 * On LatheGeometry, U runs circumferentially around the washer and V runs radially across the profile,
 * so horizontal micro-grooves produce genuine concentric spun-steel machining rings!
 */
let sharedMetalMaps: { roughnessMap: THREE.CanvasTexture; normalMap: THREE.CanvasTexture } | null = null;
function getMetalMicroMaps(): { roughnessMap: THREE.CanvasTexture; normalMap: THREE.CanvasTexture } {
  if (sharedMetalMaps) return sharedMetalMaps;

  const size = 512;
  const rCanvas = document.createElement('canvas');
  rCanvas.width = size;
  rCanvas.height = size;
  const rCtx = rCanvas.getContext('2d')!;

  const nCanvas = document.createElement('canvas');
  nCanvas.width = size;
  nCanvas.height = size;
  const nCtx = nCanvas.getContext('2d')!;
  const nImg = nCtx.createImageData(size, size);
  const nDst = nImg.data;

  // Deterministic PRNG for consistent crisp brushed steel bands
  let seed = 48271;
  const rand = () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };

  // Precompute concentric lathe-groove height & roughness profile per radial row (y)
  const rowHeight = new Float32Array(size);
  const rowRough = new Float32Array(size);
  for (let y = 0; y < size; y++) {
    const fineTurn =
      Math.sin(y * 1.45) * 0.35 +
      Math.sin(y * 3.9 + 0.7) * 0.25 +
      Math.cos(y * 0.42) * 0.2 +
      (rand() - 0.5) * 0.55;
    rowHeight[y] = fineTurn;
    rowRough[y] = 0.24 + (fineTurn * 0.5 + 0.5) * 0.34;
  }

  // Paint concentric brushed roughness bands + faint circumferential satin polish streaks
  rCtx.fillStyle = '#606060';
  rCtx.fillRect(0, 0, size, size);
  for (let y = 0; y < size; y++) {
    const rv = Math.max(28, Math.min(185, Math.round(rowRough[y] * 255)));
    rCtx.fillStyle = `rgb(${rv},${rv},${rv})`;
    rCtx.fillRect(0, y, size, 1);
  }
  for (let i = 0; i < 320; i++) {
    const x = rand() * size;
    const y = Math.floor(rand() * size);
    const w = 24 + rand() * 140;
    const v = Math.floor(42 + rand() * 92);
    rCtx.fillStyle = `rgba(${v},${v},${v},0.32)`;
    rCtx.fillRect(x, y, w, 1);
  }

  // Build crisp tangent-space normal map from radial groove slope (dy) + faint circumferential micro-grain
  const grooveStrength = 0.65;
  for (let y = 0; y < size; y++) {
    const ym = (y - 1 + size) % size;
    const yp = (y + 1) % size;
    const dy = (rowHeight[yp] - rowHeight[ym]) * grooveStrength;
    for (let x = 0; x < size; x++) {
      const dx = Math.sin(x * 0.25 + y * 1.9) * 0.045;
      const invLen = 1 / Math.hypot(dx, dy, 1.0);
      const idx = (y * size + x) * 4;
      nDst[idx] = Math.round((-dx * invLen * 0.5 + 0.5) * 255);
      nDst[idx + 1] = Math.round((-dy * invLen * 0.5 + 0.5) * 255);
      nDst[idx + 2] = Math.round((invLen * 0.5 + 0.5) * 255);
      nDst[idx + 3] = 255;
    }
  }
  nCtx.putImageData(nImg, 0, 0);

  const roughnessMap = new THREE.CanvasTexture(rCanvas);
  roughnessMap.wrapS = THREE.RepeatWrapping;
  roughnessMap.wrapT = THREE.RepeatWrapping;
  roughnessMap.repeat.set(1, 3);
  roughnessMap.anisotropy = 8;

  const normalMap = new THREE.CanvasTexture(nCanvas);
  normalMap.wrapS = THREE.RepeatWrapping;
  normalMap.wrapT = THREE.RepeatWrapping;
  normalMap.repeat.set(1, 3);
  normalMap.anisotropy = 8;

  sharedMetalMaps = { roughnessMap, normalMap };
  return sharedMetalMaps;
}

function getSteelEdgeMaterial(): THREE.MeshPhysicalMaterial {
  if (sharedSteelEdgeMat) return sharedSteelEdgeMat;
  const { roughnessMap, normalMap } = getMetalMicroMaps();
  sharedSteelEdgeMat = new THREE.MeshPhysicalMaterial({
    color: 0xe6edf6,
    metalness: 0.94,
    roughness: 0.18,
    roughnessMap,
    normalMap,
    normalScale: new THREE.Vector2(0.18, 0.18),
    clearcoat: 0.42,
    clearcoatRoughness: 0.14,
  });
  return sharedSteelEdgeMat;
}

function createWasherMaterial(team: TeamId): THREE.MeshPhysicalMaterial {
  if (washerMaterials[team]) return washerMaterials[team]!;

  const colorHex = team === 'blue' ? 0x45baf4 : 0xe84a36;
  const emissiveHex = team === 'blue' ? 0x0d3d63 : 0x5c140b;
  const { roughnessMap, normalMap } = getMetalMicroMaps();

  const mat = new THREE.MeshPhysicalMaterial({
    color: colorHex,
    emissive: emissiveHex,
    emissiveIntensity: 0.05,
    metalness: 0.68,
    roughness: 0.27,
    roughnessMap,
    normalMap,
    normalScale: new THREE.Vector2(0.28, 0.28),
    anisotropy: 0.72,
    anisotropyRotation: 0,
    clearcoat: 0.54,
    clearcoatRoughness: 0.18,
  });

  washerMaterials[team] = mat;
  return mat;
}

export function setWashersNightGlow(enabled: boolean): void {
  (['blue', 'red'] as const).forEach((team) => {
    const mat = createWasherMaterial(team);
    mat.emissiveIntensity = enabled ? 0.55 : 0.05;
  });
}

export function createWasherMesh(team: TeamId): THREE.Group {
  const holder = new THREE.Group();
  const body = new THREE.Mesh(getWasherGeometry(), createWasherMaterial(team));
  body.castShadow = true;
  body.receiveShadow = true;
  holder.add(body);

  // Shared crisp machined bare-steel chamfer & rim highlights (both top & bottom faces + thin outer edge!)
  if (!sharedOuterBevelGeo) {
    sharedOuterBevelGeo = new THREE.TorusGeometry(WASHER_OUTER_RADIUS - 0.0005, 0.00046, 8, 44);
  }
  if (!sharedInnerBevelGeo) {
    sharedInnerBevelGeo = new THREE.TorusGeometry(WASHER_INNER_RADIUS + 0.0005, 0.00044, 8, 32);
  }
  if (!sharedOuterRimGeo) {
    sharedOuterRimGeo = new THREE.CylinderGeometry(
      WASHER_OUTER_RADIUS + 0.00005,
      WASHER_OUTER_RADIUS + 0.00005,
      WASHER_HEIGHT - 0.0015,
      48,
      1,
      true,
    );
  }

  const steelMat = getSteelEdgeMaterial();
  const bevelY = WASHER_HEIGHT / 2 - 0.00032;

  for (const sign of [1, -1]) {
    const outerBevelRing = new THREE.Mesh(sharedOuterBevelGeo, steelMat);
    outerBevelRing.rotation.x = Math.PI / 2;
    outerBevelRing.position.y = sign * bevelY;
    holder.add(outerBevelRing);

    const innerBevelRing = new THREE.Mesh(sharedInnerBevelGeo, steelMat);
    innerBevelRing.rotation.x = Math.PI / 2;
    innerBevelRing.position.y = sign * bevelY;
    holder.add(innerBevelRing);
  }

  // Subtle bare-steel stamped outer rim glint so the thin 5.6 mm edge pops cleanly from every camera angle!
  const outerRim = new THREE.Mesh(sharedOuterRimGeo, steelMat);
  holder.add(outerRim);

  holder.userData.team = team;
  holder.userData.teamColor = TEAM_COLORS[team].hex;
  return holder;
}
