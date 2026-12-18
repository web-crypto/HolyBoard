import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import {
  TEAM_COLORS,
  WASHER_HEIGHT,
  WASHER_INNER_RADIUS,
  WASHER_OUTER_RADIUS,
} from '../game/constants';
import type { TeamId } from '../game/types';

let sharedWasherGeo: THREE.LatheGeometry | null = null;
let sharedSteelTrimGeo: THREE.BufferGeometry | null = null;
let sharedContactShadowGeo: THREE.PlaneGeometry | null = null;
let sharedSteelEdgeMat: THREE.MeshPhysicalMaterial | null = null;
const washerMaterials: Partial<Record<TeamId, THREE.MeshPhysicalMaterial>> = {};
const washerCoatMaps: Partial<Record<TeamId, { map: THREE.CanvasTexture; metalnessMap: THREE.CanvasTexture }>> = {};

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
 * Single merged bare-steel chamfer & stamped outer-rim geometry (top/bottom outer & inner bevel rings
 * + outer rim glint consolidated from 5 meshes into 1 draw call per washer!).
 */
function getMergedSteelTrimGeometry(): THREE.BufferGeometry {
  if (sharedSteelTrimGeo) return sharedSteelTrimGeo;

  const bevelY = WASHER_HEIGHT / 2 - 0.00032;
  const parts: THREE.BufferGeometry[] = [];

  for (const sign of [1, -1]) {
    const outerBevel = new THREE.TorusGeometry(WASHER_OUTER_RADIUS - 0.0005, 0.00046, 8, 44);
    outerBevel.rotateX(Math.PI / 2);
    outerBevel.translate(0, sign * bevelY, 0);
    parts.push(outerBevel);

    const innerBevel = new THREE.TorusGeometry(WASHER_INNER_RADIUS + 0.0005, 0.00044, 8, 32);
    innerBevel.rotateX(Math.PI / 2);
    innerBevel.translate(0, sign * bevelY, 0);
    parts.push(innerBevel);
  }

  const outerRim = new THREE.CylinderGeometry(
    WASHER_OUTER_RADIUS + 0.00005,
    WASHER_OUTER_RADIUS + 0.00005,
    WASHER_HEIGHT - 0.0015,
    48,
    1,
    true,
  );
  parts.push(outerRim);

  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  if (!merged) {
    throw new Error('Failed to merge washer bare-steel trim geometries');
  }
  sharedSteelTrimGeo = merged;
  return sharedSteelTrimGeo;
}

/**
 * Injects Kaplanyan-Hill screen-space Normal-Map Specular AA (`dFdx/dFdy(normal)` roughness variance clamp)
 * so brushed steel micro-grooves & chamfer highlights stay crisp with zero sub-pixel sparkle!
 */
function applyNormalMapSpecularAA(mat: THREE.MeshPhysicalMaterial, cacheKey: string): void {
  mat.customProgramCacheKey = () => cacheKey;
  mat.onBeforeCompile = (shader) => {
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <lights_physical_fragment>',
      /* glsl */ `
      #include <lights_physical_fragment>
      {
        vec3 aaDndu = dFdx( normal );
        vec3 aaDndv = dFdy( normal );
        float aaVariance = 0.25 * ( dot( aaDndu, aaDndu ) + dot( aaDndv, aaDndv ) );
        float aaKernelRoughness = min( 2.0 * aaVariance, 0.18 );
        material.roughness = sqrt( clamp( material.roughness * material.roughness + aaKernelRoughness, 0.0028, 1.0 ) );
        #ifdef USE_CLEARCOAT
          material.clearcoatRoughness = sqrt( clamp( material.clearcoatRoughness * material.clearcoatRoughness + aaKernelRoughness * 0.75, 0.0028, 1.0 ) );
        #endif
      }
      `,
    );
  };
  mat.needsUpdate = true;
}

/**
 * Procedural concentric lathe-turned brushed-steel roughness & tangent-space normal maps
 * enhanced with fine diagonal play-wear micro-scratches & tiny chamfer impact dings!
 * On LatheGeometry, U runs circumferentially around the washer and V runs radially across the profile,
 * so horizontal micro-grooves produce genuine concentric spun-steel machining rings.
 */
let sharedMetalMaps: { roughnessMap: THREE.CanvasTexture; normalMap: THREE.CanvasTexture } | null = null;
function getMetalMicroMaps(): { roughnessMap: THREE.CanvasTexture; normalMap: THREE.CanvasTexture } {
  if (sharedMetalMaps) return sharedMetalMaps;

  const size = 512;
  const rCanvas = document.createElement('canvas');
  rCanvas.width = size;
  rCanvas.height = size;
  const rCtx = rCanvas.getContext('2d')!;

  const hCanvas = document.createElement('canvas');
  hCanvas.width = size;
  hCanvas.height = size;
  const hCtx = hCanvas.getContext('2d')!;

  // Deterministic PRNG for consistent crisp brushed steel bands & micro-scratches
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
  hCtx.fillStyle = '#808080';
  hCtx.fillRect(0, 0, size, size);

  for (let y = 0; y < size; y++) {
    const rv = Math.max(28, Math.min(185, Math.round(rowRough[y] * 255)));
    rCtx.fillStyle = `rgb(${rv},${rv},${rv})`;
    rCtx.fillRect(0, y, size, 1);

    const hv = Math.max(20, Math.min(235, Math.round(128 + rowHeight[y] * 38)));
    hCtx.fillStyle = `rgb(${hv},${hv},${hv})`;
    hCtx.fillRect(0, y, size, 1);
  }
  for (let i = 0; i < 320; i++) {
    const x = rand() * size;
    const y = Math.floor(rand() * size);
    const w = 24 + rand() * 140;
    const v = Math.floor(42 + rand() * 92);
    rCtx.fillStyle = `rgba(${v},${v},${v},0.32)`;
    rCtx.fillRect(x, y, w, 1);
  }

  // Fine washer-on-washer metallic micro-scratches & tiny edge dings
  for (let i = 0; i < 140; i++) {
    const x0 = rand() * size;
    const y0 = rand() * size;
    const ang = (rand() - 0.5) * 1.25;
    const len = 10 + rand() * 44;
    const x1 = x0 + Math.cos(ang) * len;
    const y1 = y0 + Math.sin(ang) * len;
    const bright = rand() > 0.45;
    rCtx.strokeStyle = bright ? 'rgba(34,34,34,0.42)' : 'rgba(175,175,175,0.28)';
    rCtx.lineWidth = 0.8 + rand() * 0.9;
    rCtx.beginPath();
    rCtx.moveTo(x0, y0);
    rCtx.lineTo(x1, y1);
    rCtx.stroke();

    hCtx.strokeStyle = bright ? 'rgba(60,60,60,0.48)' : 'rgba(188,188,188,0.34)';
    hCtx.lineWidth = 0.9 + rand() * 0.8;
    hCtx.beginPath();
    hCtx.moveTo(x0, y0);
    hCtx.lineTo(x1, y1);
    hCtx.stroke();
  }

  // Build crisp tangent-space normal map from combined brushed grooves + micro-scratches
  const hSrc = hCtx.getImageData(0, 0, size, size).data;
  const nCanvas = document.createElement('canvas');
  nCanvas.width = size;
  nCanvas.height = size;
  const nCtx = nCanvas.getContext('2d')!;
  const nImg = nCtx.createImageData(size, size);
  const nDst = nImg.data;
  const grooveStrength = 1.95;

  for (let y = 0; y < size; y++) {
    const ym = (y - 1 + size) % size;
    const yp = (y + 1) % size;
    for (let x = 0; x < size; x++) {
      const xm = (x - 1 + size) % size;
      const xp = (x + 1) % size;
      const dx =
        ((hSrc[(y * size + xp) * 4] - hSrc[(y * size + xm) * 4]) / 255) * grooveStrength +
        Math.sin(x * 0.25 + y * 1.9) * 0.04;
      const dy =
        ((hSrc[(yp * size + x) * 4] - hSrc[(ym * size + x) * 4]) / 255) * grooveStrength;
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
  roughnessMap.colorSpace = THREE.NoColorSpace;

  const normalMap = new THREE.CanvasTexture(nCanvas);
  normalMap.wrapS = THREE.RepeatWrapping;
  normalMap.wrapT = THREE.RepeatWrapping;
  normalMap.repeat.set(1, 3);
  normalMap.anisotropy = 8;
  normalMap.colorSpace = THREE.NoColorSpace;

  sharedMetalMaps = { roughnessMap, normalMap };
  return sharedMetalMaps;
}

/**
 * Generates per-team powder-coat albedo & metalness maps aligned directly to LatheGeometry's
 * profile V coordinates (`0..1`) so outer & inner chamfer rims show authentic chipped steel
 * play wear and hairline washer-clink scratches exposing raw machined metal underneath!
 */
function getWasherCoatMaps(
  team: TeamId,
): { map: THREE.CanvasTexture; metalnessMap: THREE.CanvasTexture } {
  const existing = washerCoatMaps[team];
  if (existing) return existing;

  const size = 512;
  const cCanvas = document.createElement('canvas');
  cCanvas.width = size;
  cCanvas.height = size;
  const cCtx = cCanvas.getContext('2d')!;

  const mCanvas = document.createElement('canvas');
  mCanvas.width = size;
  mCanvas.height = size;
  const mCtx = mCanvas.getContext('2d')!;

  let seed = team === 'blue' ? 19451 : 84217;
  const rand = () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };

  // Base satin powder-coat enamel
  const baseHex = team === 'blue' ? '#45baf4' : '#e84a36';
  const darkHex = team === 'blue' ? '#257eb0' : '#a82a1b';
  cCtx.fillStyle = baseHex;
  cCtx.fillRect(0, 0, size, size);

  // Base painted enamel metalness (~0.68 -> 174), chipped exposed steel jumps to ~0.98 (250)
  mCtx.fillStyle = 'rgb(174,174,174)';
  mCtx.fillRect(0, 0, size, size);

  // Subtle concentric enamel satin sheen variation
  for (let y = 0; y < size; y += 2) {
    const shade = (Math.sin(y * 0.45) * 0.5 + 0.5) * 0.055;
    cCtx.fillStyle = y % 4 === 0 ? `rgba(255,255,255,${shade})` : `rgba(0,0,0,${shade * 0.8})`;
    cCtx.fillRect(0, y, size, 2);
  }

  // Helper to paint an edge chip band at a specific LatheGeometry UV `v` coordinate (flipY = true -> y = (1 - v) * size)
  const paintChamferEdgeChips = (vCenter: number, spreadV: number, count: number, bleedDir: number) => {
    const yBase = (1 - vCenter) * size;

    // Continuous subtle worn bare-steel lip glint right on the chamfer crease
    const stripH = Math.max(2, spreadV * size * 0.45);
    const steelGrad = cCtx.createLinearGradient(0, yBase - stripH, 0, yBase + stripH);
    steelGrad.addColorStop(0, 'rgba(218, 228, 240, 0)');
    steelGrad.addColorStop(0.5, 'rgba(218, 228, 240, 0.72)');
    steelGrad.addColorStop(1, 'rgba(218, 228, 240, 0)');
    cCtx.fillStyle = steelGrad;
    cCtx.fillRect(0, yBase - stripH, size, stripH * 2);

    mCtx.fillStyle = 'rgba(248, 248, 248, 0.75)';
    mCtx.fillRect(0, yBase - stripH * 0.5, size, stripH);

    // Individual organic irregular paint chips flaking back onto the painted face
    for (let i = 0; i < count; i++) {
      const cx = rand() * size;
      const cw = 3 + rand() * 14;
      const ch = (0.008 + rand() * spreadV) * size;
      const cy = yBase + bleedDir * ch * (0.25 + rand() * 0.55);

      // Subtle dark primer rim right behind the chip
      cCtx.fillStyle = darkHex;
      cCtx.globalAlpha = 0.45;
      cCtx.beginPath();
      cCtx.ellipse(cx, cy + bleedDir * 1.1, cw * 0.62, ch * 0.6, (rand() - 0.5) * 0.35, 0, Math.PI * 2);
      cCtx.fill();

      // Exposed bare brushed steel chip core
      const steelVal = 204 + Math.floor(rand() * 34);
      cCtx.fillStyle = `rgb(${steelVal},${steelVal + 4},${Math.min(255, steelVal + 10)})`;
      cCtx.globalAlpha = 0.85 + rand() * 0.15;
      cCtx.beginPath();
      cCtx.ellipse(cx, cy, cw * 0.52, ch * 0.48, (rand() - 0.5) * 0.35, 0, Math.PI * 2);
      cCtx.fill();
      cCtx.globalAlpha = 1.0;

      mCtx.fillStyle = 'rgb(250,250,250)';
      mCtx.beginPath();
      mCtx.ellipse(cx, cy, cw * 0.54, ch * 0.5, 0, 0, Math.PI * 2);
      mCtx.fill();
    }
  };

  // Outer vertical rim (v = 0.125..0.50) & inner bore wall (v = 0.625..1.0): expose raw machined steel
  const fillBareSteelBand = (vStart: number, vEnd: number) => {
    const yTop = (1 - vEnd) * size;
    const yBot = (1 - vStart) * size;
    cCtx.fillStyle = '#d4dde8';
    cCtx.fillRect(0, yTop, size, yBot - yTop);
    mCtx.fillStyle = 'rgb(246,246,246)';
    mCtx.fillRect(0, yTop, size, yBot - yTop);
  };
  fillBareSteelBand(0.145, 0.48);
  fillBareSteelBand(0.645, 0.98);

  // Chipped chamfer rims bleeding organically onto the painted top (v ∈ [0.50, 0.625]) & bottom (v ∈ [0.0, 0.125]) faces!
  paintChamferEdgeChips(0.50, 0.024, 54, -1);  // Top outer chamfer -> bleeds into top face (higher v = lower y)
  paintChamferEdgeChips(0.625, 0.018, 38, +1); // Top inner chamfer -> bleeds into top face (lower v = higher y)
  paintChamferEdgeChips(0.125, 0.022, 48, +1); // Bottom outer chamfer -> bleeds into bottom face (lower v = higher y)
  paintChamferEdgeChips(0.008, 0.016, 32, -1); // Bottom inner chamfer -> bleeds into bottom face (higher v = lower y)

  // Hairline metallic play scratches across the top & bottom painted faces from washer-on-washer clinks
  const faceBands: Array<[number, number]> = [
    [0.515, 0.61], // Top painted face
    [0.018, 0.11], // Bottom painted face
  ];
  for (const [vLo, vHi] of faceBands) {
    const yMin = (1 - vHi) * size;
    const yMax = (1 - vLo) * size;
    for (let i = 0; i < 24; i++) {
      const sx = rand() * size;
      const sy = yMin + rand() * (yMax - yMin);
      const len = 8 + rand() * 30;
      const ang = (rand() - 0.5) * 0.65;
      const ex = sx + Math.cos(ang) * len;
      const ey = Math.max(yMin, Math.min(yMax, sy + Math.sin(ang) * len));

      cCtx.strokeStyle = `rgba(218, 227, 238, ${0.42 + rand() * 0.36})`;
      cCtx.lineWidth = 0.8 + rand() * 0.9;
      cCtx.beginPath();
      cCtx.moveTo(sx, sy);
      cCtx.lineTo(ex, ey);
      cCtx.stroke();

      mCtx.strokeStyle = 'rgba(248, 248, 248, 0.85)';
      mCtx.lineWidth = 1.1;
      mCtx.beginPath();
      mCtx.moveTo(sx, sy);
      mCtx.lineTo(ex, ey);
      mCtx.stroke();
    }
  }

  const map = new THREE.CanvasTexture(cCanvas);
  map.wrapS = THREE.RepeatWrapping;
  map.wrapT = THREE.ClampToEdgeWrapping;
  map.colorSpace = THREE.SRGBColorSpace;
  map.anisotropy = 8;

  const metalnessMap = new THREE.CanvasTexture(mCanvas);
  metalnessMap.wrapS = THREE.RepeatWrapping;
  metalnessMap.wrapT = THREE.ClampToEdgeWrapping;
  metalnessMap.colorSpace = THREE.NoColorSpace;
  metalnessMap.anisotropy = 8;

  washerCoatMaps[team] = { map, metalnessMap };
  return washerCoatMaps[team]!;
}

function getSteelEdgeMaterial(): THREE.MeshPhysicalMaterial {
  if (sharedSteelEdgeMat) return sharedSteelEdgeMat;
  const { roughnessMap, normalMap } = getMetalMicroMaps();
  sharedSteelEdgeMat = new THREE.MeshPhysicalMaterial({
    color: 0xe6edf6,
    metalness: 0.94,
    roughness: 0.2,
    roughnessMap,
    normalMap,
    normalScale: new THREE.Vector2(0.18, 0.18),
    clearcoat: 0.42,
    clearcoatRoughness: 0.14,
  });
  applyNormalMapSpecularAA(sharedSteelEdgeMat, 'washer-steel-spec-aa-v1');
  return sharedSteelEdgeMat;
}

function createWasherMaterial(team: TeamId): THREE.MeshPhysicalMaterial {
  if (washerMaterials[team]) return washerMaterials[team]!;

  const emissiveHex = team === 'blue' ? 0x0d3d63 : 0x5c140b;
  const { roughnessMap, normalMap } = getMetalMicroMaps();
  const { map, metalnessMap } = getWasherCoatMaps(team);

  const mat = new THREE.MeshPhysicalMaterial({
    color: 0xffffff,
    map,
    emissive: emissiveHex,
    emissiveIntensity: 0.05,
    metalness: 1.0,
    metalnessMap,
    roughness: 0.27,
    roughnessMap,
    normalMap,
    normalScale: new THREE.Vector2(0.28, 0.28),
    anisotropy: 0.72,
    anisotropyRotation: 0,
    clearcoat: 0.54,
    clearcoatRoughness: 0.18,
  });
  applyNormalMapSpecularAA(mat, 'washer-coat-spec-aa-v1');

  washerMaterials[team] = mat;
  return mat;
}

export function setWashersNightGlow(enabled: boolean): void {
  (['blue', 'red'] as const).forEach((team) => {
    const mat = createWasherMaterial(team);
    mat.emissiveIntensity = enabled ? 0.55 : 0.05;
  });
}

/**
 * Creates a soft 0.115 m radial contact shadow quad meant to sit directly underneath a steel washer
 * on the board deck or floor/carpet/grass. Update each frame with `updateWasherContactShadow`.
 */
export function createWasherContactShadow(contactShadowTex: THREE.Texture): THREE.Mesh {
  if (!sharedContactShadowGeo) {
    sharedContactShadowGeo = new THREE.PlaneGeometry(0.115, 0.115);
    sharedContactShadowGeo.rotateX(-Math.PI / 2);
  }
  const mat = new THREE.MeshBasicMaterial({
    map: contactShadowTex,
    transparent: true,
    opacity: 0.58,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });
  const mesh = new THREE.Mesh(sharedContactShadowGeo, mat);
  mesh.visible = false;
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  return mesh;
}

/**
 * Pins a washer contact shadow at `surfaceY + 0.002`, smoothly shrinking opacity and widening radius
 * as `height = y - surfaceY` rises from `0` to `0.35 m`, and hiding cleanly if `height > 0.40 m`
 * or if the washer has dropped inside a hole (`y < surfaceY - 0.02`).
 */
export function updateWasherContactShadow(
  shadow: THREE.Mesh,
  x: number,
  y: number,
  z: number,
  surfaceY: number,
): void {
  const height = y - surfaceY;
  if (!Number.isFinite(height) || height > 0.4 || y < surfaceY - 0.02) {
    shadow.visible = false;
    return;
  }

  shadow.visible = true;
  shadow.position.set(x, surfaceY + 0.002, z);

  const clampedHeight = Math.max(0, height);
  const radiusT = Math.min(1, clampedHeight / 0.35);
  const fadeT = Math.min(1, clampedHeight / 0.4);

  const mat = shadow.material as THREE.MeshBasicMaterial;
  mat.opacity = 0.58 * Math.pow(1 - fadeT, 1.6);
  shadow.scale.setScalar(1.0 + radiusT * 0.85);
}

/**
 * Consolidated 2-mesh flat machined steel washer (1 painted Lathe body + 1 merged bare-steel chamfer/rim mesh),
 * cutting washer draw calls 3x while preserving identical outer/inner silhouette and spun-steel highlights!
 */
export function createWasherMesh(team: TeamId): THREE.Group {
  const holder = new THREE.Group();

  const body = new THREE.Mesh(getWasherGeometry(), createWasherMaterial(team));
  body.castShadow = true;
  body.receiveShadow = true;
  holder.add(body);

  const steelTrim = new THREE.Mesh(getMergedSteelTrimGeometry(), getSteelEdgeMaterial());
  holder.add(steelTrim);

  holder.userData.team = team;
  holder.userData.teamColor = TEAM_COLORS[team].hex;
  return holder;
}
