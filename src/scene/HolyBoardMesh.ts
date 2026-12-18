import * as THREE from 'three';
import {
  BOARD_HEIGHT,
  BOARD_LENGTH,
  BOARD_WIDTH,
  DECK_THICKNESS,
  HOLE_RADIUS,
  HOLE_SPACING,
  WALL_THICKNESS,
} from '../game/constants';
import {
  createBlueCarpetTextures,
  createPlywoodTextures,
  createRopeTextures,
} from './textures';
import type { HolyBoardAssets } from './AssetLoader';

export interface HolyBoardBuild {
  group: THREE.Group;
  /** Exact top-deck triangle data in board-local space for Rapier Trimesh collider. */
  deckColliderVertices: Float32Array;
  deckColliderIndices: Uint32Array;
  /** LED ring materials per hole [1pt, 3pt, 5pt] for night glow & scoring flash. */
  ledMaterials: THREE.MeshStandardMaterial[];
  /** Flash a hole ring when a washer drops in! */
  flashHole: (holeIndex: 0 | 1 | 2, colorHex?: number) => void;
  /** Toggle night LED glow intensity. */
  setNightGlow: (enabled: boolean) => void;
}

const HOLE_COLORS = [0x2eeeff, 0xffcc2e, 0xff45dc] as const;

let sharedCarpet: ReturnType<typeof createBlueCarpetTextures> | null = null;
let sharedPlywood: ReturnType<typeof createPlywoodTextures> | null = null;
let sharedRope: ReturnType<typeof createRopeTextures> | null = null;
let sharedHoleGlowSpillTex: THREE.CanvasTexture | null = null;
let sharedBindingTex: { map: THREE.CanvasTexture; bumpMap: THREE.CanvasTexture } | null = null;
let sharedScrewHeadTex: THREE.CanvasTexture | null = null;
let sharedWornBirchRimTex: THREE.CanvasTexture | null = null;
const sharedBoardCarpetWearMaps: Partial<Record<'south' | 'north', THREE.CanvasTexture>> = {};

function getSharedBoardTextures() {
  if (!sharedCarpet) sharedCarpet = createBlueCarpetTextures();
  if (!sharedPlywood) sharedPlywood = createPlywoodTextures(1.2, 2.5);
  if (!sharedRope) sharedRope = createRopeTextures();
  return { carpet: sharedCarpet, plywood: sharedPlywood, rope: sharedRope };
}

/**
 * Board-space royal-blue marine carpet albedo texture with authentic hero play wear:
 * - Subtle darkened/compressed carpet wear halos around Holes 1, 3, and 5
 * - Faint brushed polypropylene washer-skid scuff trails along the landing corridor
 * - Soft perimeter pile compression beside the stitched carpet binding
 */
function getBoardCarpetWearMap(side: 'south' | 'north'): THREE.CanvasTexture {
  const existing = sharedBoardCarpetWearMaps[side];
  if (existing) return existing;

  const { carpet } = getSharedBoardTextures();
  const w = 512;
  const h = 1024;
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d')!;

  // 1. Tile the procedural royal-blue marine carpet at its exact 1.8 x 4.6 fiber scale
  const srcImg = carpet.map.image as HTMLCanvasElement;
  const tileW = w / 1.8;
  const tileH = h / 4.6;
  for (let ty = 0; ty < h + tileH; ty += tileH) {
    for (let tx = 0; tx < w + tileW; tx += tileW) {
      ctx.drawImage(srcImg, tx, ty, tileW, tileH);
    }
  }

  // Deterministic PRNG for authentic asymmetric wear flecks & skid trails
  let seed = side === 'north' ? 314159 : 271828;
  const rand = () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };

  const halfL = BOARD_LENGTH / 2;
  const holeLocalZs =
    side === 'north'
      ? [HOLE_SPACING, 0, -HOLE_SPACING] // [1pt (nearest front), 3pt, 5pt]
      : [-HOLE_SPACING, 0, HOLE_SPACING];
  const rx = (HOLE_RADIUS / BOARD_WIDTH) * w;
  const ry = (HOLE_RADIUS / BOARD_LENGTH) * h;

  // 2. Subtle compressed landing corridor wear along front -> Hole 1 -> Hole 3
  const frontZ = side === 'north' ? halfL * 0.62 : -halfL * 0.62;
  const midWearZ = side === 'north' ? HOLE_SPACING * 0.45 : -HOLE_SPACING * 0.45;
  for (const [wz, strength, radScale] of [
    [frontZ, 0.14, 1.85],
    [midWearZ, 0.12, 2.05],
  ] as const) {
    const v = (wz + halfL) / BOARD_LENGTH;
    const cy = (1 - v) * h;
    ctx.save();
    ctx.translate(w * 0.5, cy);
    ctx.scale(rx * radScale, ry * radScale * 1.35);
    const g = ctx.createRadialGradient(0, 0, 0.1, 0, 0, 1.0);
    g.addColorStop(0, `rgba(9, 18, 42, ${strength})`);
    g.addColorStop(0.6, `rgba(12, 24, 52, ${strength * 0.45})`);
    g.addColorStop(1, 'rgba(12, 24, 52, 0)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(0, 0, 1.0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  // 3. Darkened/compressed carpet wear halos around Holes 1 / 3 / 5
  const haloStrengths = [0.34, 0.30, 0.25];
  holeLocalZs.forEach((hz, idx) => {
    const v = (hz + halfL) / BOARD_LENGTH;
    const cy = (1 - v) * h;
    const strength = haloStrengths[idx];

    ctx.save();
    ctx.translate(w * 0.5, cy);
    ctx.scale(rx, ry);

    // Compressed dark indigo ring hugging the hole rim and fading smoothly across 1.0x..2.05x radius
    const halo = ctx.createRadialGradient(0, 0, 0.92, 0, 0, 2.08);
    halo.addColorStop(0.0, `rgba(6, 13, 30, ${strength * 1.15})`);
    halo.addColorStop(0.26, `rgba(9, 19, 44, ${strength * 0.82})`);
    halo.addColorStop(0.58, `rgba(14, 29, 62, ${strength * 0.34})`);
    halo.addColorStop(1.0, 'rgba(14, 29, 62, 0)');
    ctx.fillStyle = halo;
    ctx.beginPath();
    ctx.arc(0, 0, 2.08, 0, Math.PI * 2);
    ctx.fill();

    // Faint pale brushed-nap washer rim-out scuff arcs around the lip
    for (let s = 0; s < 14; s++) {
      const a0 = rand() * Math.PI * 2;
      const aSpan = 0.28 + rand() * 0.58;
      const rr = 1.08 + rand() * 0.52;
      ctx.strokeStyle =
        rand() > 0.42
          ? `rgba(140, 172, 218, ${0.065 + rand() * 0.055})`
          : `rgba(7, 15, 34, ${0.12 + rand() * 0.09})`;
      ctx.lineWidth = 0.035 + rand() * 0.045;
      ctx.beginPath();
      ctx.arc(0, 0, rr, a0, a0 + aSpan);
      ctx.stroke();
    }
    ctx.restore();
  });

  // 4. Subtle straight washer-skid streaks along the deck lane
  ctx.save();
  for (let i = 0; i < 26; i++) {
    const sx = w * (0.24 + rand() * 0.52);
    const sy = h * (0.12 + rand() * 0.76);
    const len = 18 + rand() * 44;
    const dx = (rand() - 0.5) * 14;
    ctx.strokeStyle =
      rand() > 0.5
        ? `rgba(150, 182, 226, ${0.045 + rand() * 0.045})`
        : `rgba(8, 17, 38, ${0.08 + rand() * 0.06})`;
    ctx.lineWidth = 1.5 + rand() * 2.2;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(sx, sy);
    ctx.lineTo(sx + dx, sy + len);
    ctx.stroke();
  }
  ctx.restore();

  // 5. Soft perimeter darkening where the stitched carpet edge binding presses down the fibers
  const edgeW = 26;
  const leftGrad = ctx.createLinearGradient(0, 0, edgeW, 0);
  leftGrad.addColorStop(0, 'rgba(6, 13, 30, 0.34)');
  leftGrad.addColorStop(1, 'rgba(6, 13, 30, 0)');
  ctx.fillStyle = leftGrad;
  ctx.fillRect(0, 0, edgeW, h);

  const rightGrad = ctx.createLinearGradient(w, 0, w - edgeW, 0);
  rightGrad.addColorStop(0, 'rgba(6, 13, 30, 0.34)');
  rightGrad.addColorStop(1, 'rgba(6, 13, 30, 0)');
  ctx.fillStyle = rightGrad;
  ctx.fillRect(w - edgeW, 0, edgeW, h);

  const topGrad = ctx.createLinearGradient(0, 0, 0, edgeW);
  topGrad.addColorStop(0, 'rgba(6, 13, 30, 0.32)');
  topGrad.addColorStop(1, 'rgba(6, 13, 30, 0)');
  ctx.fillStyle = topGrad;
  ctx.fillRect(0, 0, w, edgeW);

  const botGrad = ctx.createLinearGradient(0, h, 0, h - edgeW);
  botGrad.addColorStop(0, 'rgba(6, 13, 30, 0.32)');
  botGrad.addColorStop(1, 'rgba(6, 13, 30, 0)');
  ctx.fillStyle = botGrad;
  ctx.fillRect(0, h - edgeW, w, edgeW);

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.MirroredRepeatWrapping;
  tex.wrapT = THREE.MirroredRepeatWrapping;
  tex.anisotropy = 8;
  sharedBoardCarpetWearMaps[side] = tex;
  return tex;
}

/**
 * Exposed birch plywood cut-rim texture with authentic multi-ply veneer layers
 * and subtle steel-washer impact scuffs & burnished play wear near the upper lip!
 */
function getWornBirchRimTexture(): THREE.CanvasTexture {
  if (sharedWornBirchRimTex) return sharedWornBirchRimTex;

  const w = 512;
  const h = 128;
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d')!;

  let seed = 77319;
  const rand = () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };

  // Multi-ply birch veneer laminations running circumferentially around the hole wall
  const plyColors = ['#e9cda1', '#d6b27f', '#ebd2a8', '#caa26d', '#e5c596', '#cfa773', '#e2c291'];
  const plyH = h / plyColors.length;
  plyColors.forEach((col, i) => {
    ctx.fillStyle = col;
    ctx.fillRect(0, i * plyH, w, plyH + 1);
    // Fine glue line between plies
    ctx.fillStyle = 'rgba(92, 62, 34, 0.32)';
    ctx.fillRect(0, i * plyH, w, 1.5);
  });

  // Fine wood fiber grain variation along each veneer ply
  for (let i = 0; i < 420; i++) {
    const x = rand() * w;
    const y = rand() * h;
    const len = 14 + rand() * 52;
    ctx.fillStyle =
      rand() > 0.45
        ? `rgba(110, 74, 38, ${0.06 + rand() * 0.08})`
        : `rgba(255, 242, 214, ${0.06 + rand() * 0.08})`;
    ctx.fillRect(x, y, len, 1 + rand() * 1.5);
  }

  // Subtle burnished steel-washer rim impact scuffs & micro-dings near the upper cut edge
  for (let i = 0; i < 58; i++) {
    const sx = rand() * w;
    const sy = 4 + rand() * (h * 0.42);
    const rw = 5 + rand() * 16;
    const rh = 2.5 + rand() * 7;
    const g = ctx.createRadialGradient(sx, sy, 0.5, sx, sy, Math.max(rw, rh));
    const dark = rand() > 0.3;
    g.addColorStop(
      0,
      dark ? `rgba(74, 52, 30, ${0.22 + rand() * 0.22})` : `rgba(148, 138, 128, ${0.14 + rand() * 0.14})`,
    );
    g.addColorStop(1, 'rgba(74, 52, 30, 0)');
    ctx.fillStyle = g;
    ctx.fillRect(sx - rw, sy - rh, rw * 2, rh * 2);
  }

  // Gentle depth darkening toward bottom of hole wall
  const botGrad = ctx.createLinearGradient(0, h * 0.55, 0, h);
  botGrad.addColorStop(0, 'rgba(42, 28, 16, 0)');
  botGrad.addColorStop(1, 'rgba(42, 28, 16, 0.28)');
  ctx.fillStyle = botGrad;
  ctx.fillRect(0, h * 0.55, w, h * 0.45);

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.anisotropy = 8;
  sharedWornBirchRimTex = tex;
  return tex;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/**
 * Builds a softly chamfered/beveled plywood box rail geometry with exact outer dimensions (w x h x d),
 * seamless world-scale box-projected UVs, and vertex-colored lower-edge ground grime + top seam shading.
 */
function createBeveledRailGeometry(
  w: number,
  h: number,
  d: number,
  bevel = 0.0026,
): THREE.BufferGeometry {
  const b = Math.min(bevel, w * 0.22, h * 0.22, d * 0.22);
  const hw = w / 2 - b;
  const hh = h / 2 - b;

  // Include vertical intermediate stops at lower grime band (~2.6 cm) & top binding shadow (~1.2 cm)
  // so vertex colors transition cleanly with zero coarse-triangle banding!
  const yLow = Math.min(hh - 0.002, -h / 2 + 0.026);
  const yHigh = Math.max(yLow + 0.002, h / 2 - 0.012);

  const shape = new THREE.Shape();
  shape.moveTo(-hw, -hh);
  shape.lineTo(hw, -hh);
  shape.lineTo(hw, yLow);
  shape.lineTo(hw, yHigh);
  shape.lineTo(hw, hh);
  shape.lineTo(-hw, hh);
  shape.lineTo(-hw, yHigh);
  shape.lineTo(-hw, yLow);
  shape.closePath();

  const innerDepth = Math.max(0.002, d - b * 2);
  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: innerDepth,
    bevelEnabled: true,
    bevelThickness: b,
    bevelSize: b,
    bevelSegments: 2,
    curveSegments: 4,
  });
  geo.translate(0, 0, -innerDepth / 2);
  geo.computeVertexNormals();

  // Compute crisp world-meter box-projected UVs & subtle ground-contact grime / patina vertex colors
  const pos = geo.getAttribute('position');
  const norm = geo.getAttribute('normal');
  const uv = geo.getAttribute('uv');
  const colors = new Float32Array(pos.count * 3);
  const uvScale = 0.45;

  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    const z = pos.getZ(i);
    const nx = Math.abs(norm.getX(i));
    const ny = Math.abs(norm.getY(i));
    const nz = Math.abs(norm.getZ(i));

    if (nx >= ny && nx >= nz) {
      uv.setXY(i, (z + d / 2) / uvScale, (y + h / 2) / uvScale);
    } else if (nz >= ny) {
      uv.setXY(i, (x + w / 2) / uvScale, (y + h / 2) / uvScale);
    } else {
      uv.setXY(i, (x + w / 2) / uvScale, (z + d / 2) / uvScale);
    }

    const localY = y + h / 2; // 0 at ground contact .. h at top under deck
    const grimeT = smoothstep(0.0, 0.028, localY);
    const topLip = 1.0 - 0.10 * smoothstep(h - 0.013, h, localY);

    // Slight warm corner wear near outer ends
    const edgeDistX = Math.max(0, w / 2 - Math.abs(x));
    const edgeDistZ = Math.max(0, d / 2 - Math.abs(z));
    const cornerWear = 1.0 - 0.06 * (1.0 - smoothstep(0.0, 0.014, edgeDistX + edgeDistZ));

    // Earthy lower-edge grime darkening near ground contact (grass/sand/carpet dust!)
    const r = (0.66 + 0.34 * grimeT) * topLip * cornerWear;
    const g = (0.61 + 0.39 * grimeT) * topLip * cornerWear;
    const bl = (0.54 + 0.46 * grimeT) * topLip * cornerWear;

    colors[i * 3] = r;
    colors[i * 3 + 1] = g;
    colors[i * 3 + 2] = bl;
  }

  uv.needsUpdate = true;
  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  return geo;
}

/** Soft ring-peaked radial glow spill decal texture for electric Night Glow holes! */
function getHoleGlowSpillTexture(): THREE.CanvasTexture {
  if (sharedHoleGlowSpillTex) return sharedHoleGlowSpillTex;
  const size = 256;
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d')!;
  const half = size / 2;
  const g = ctx.createRadialGradient(half, half, 4, half, half, half);
  // Peaks crisply around the hole rim (~0.24..0.38 radius) and spills softly across the marine carpet!
  g.addColorStop(0.0, 'rgba(255, 255, 255, 0.34)');
  g.addColorStop(0.24, 'rgba(255, 255, 255, 0.62)');
  g.addColorStop(0.36, 'rgba(255, 255, 255, 0.85)');
  g.addColorStop(0.52, 'rgba(255, 255, 255, 0.30)');
  g.addColorStop(0.76, 'rgba(255, 255, 255, 0.08)');
  g.addColorStop(1.0, 'rgba(255, 255, 255, 0.0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, size, size);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  sharedHoleGlowSpillTex = tex;
  return tex;
}

/** Stitched marine carpet edge binding trim texture (woven navy-charcoal tape + subtle lockstitch)! */
function getCarpetBindingTextures(): { map: THREE.CanvasTexture; bumpMap: THREE.CanvasTexture } {
  if (sharedBindingTex) return sharedBindingTex;
  const size = 128;
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d')!;

  const b = document.createElement('canvas');
  b.width = size;
  b.height = size;
  const bCtx = b.getContext('2d')!;

  ctx.fillStyle = '#142342';
  ctx.fillRect(0, 0, size, size);
  bCtx.fillStyle = '#707070';
  bCtx.fillRect(0, 0, size, size);

  // Diagonal woven canvas binding ribs
  for (let i = -size; i < size * 2; i += 4) {
    ctx.strokeStyle = i % 8 === 0 ? 'rgba(34, 58, 102, 0.55)' : 'rgba(9, 17, 34, 0.55)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(i, 0);
    ctx.lineTo(i + size * 0.45, size);
    ctx.stroke();

    bCtx.strokeStyle = i % 8 === 0 ? '#a8a8a8' : '#4a4a4a';
    bCtx.lineWidth = 2;
    bCtx.beginPath();
    bCtx.moveTo(i, 0);
    bCtx.lineTo(i + size * 0.45, size);
    bCtx.stroke();
  }

  // Crisp stitched lock-seam dashes running along the binding welt
  ctx.strokeStyle = 'rgba(130, 165, 218, 0.45)';
  ctx.lineWidth = 2;
  ctx.setLineDash([7, 5]);
  for (const row of [28, 96]) {
    ctx.beginPath();
    ctx.moveTo(0, row);
    ctx.lineTo(size, row);
    ctx.stroke();
  }

  const map = new THREE.CanvasTexture(c);
  map.wrapS = THREE.RepeatWrapping;
  map.wrapT = THREE.RepeatWrapping;
  map.repeat.set(14, 14);
  map.colorSpace = THREE.SRGBColorSpace;
  map.anisotropy = 8;

  const bumpMap = new THREE.CanvasTexture(b);
  bumpMap.wrapS = THREE.RepeatWrapping;
  bumpMap.wrapT = THREE.RepeatWrapping;
  bumpMap.repeat.set(14, 14);
  bumpMap.anisotropy = 8;

  sharedBindingTex = { map, bumpMap };
  return sharedBindingTex;
}

/** Crisp countersunk zinc-steel Phillips wood-screw head texture! */
function getScrewHeadTexture(): THREE.CanvasTexture {
  if (sharedScrewHeadTex) return sharedScrewHeadTex;
  const size = 64;
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d')!;

  // Dark countersunk timber rim shadow
  ctx.fillStyle = '#3c2b1c';
  ctx.fillRect(0, 0, size, size);

  // Metallic countersunk screw head disc
  const g = ctx.createRadialGradient(26, 24, 2, 32, 32, 27);
  g.addColorStop(0.0, '#eef2f7');
  g.addColorStop(0.62, '#aeb8c4');
  g.addColorStop(0.88, '#6f7985');
  g.addColorStop(1.0, '#36271a');
  ctx.fillStyle = g;
  ctx.beginPath();
  ctx.arc(32, 32, 27, 0, Math.PI * 2);
  ctx.fill();

  // Sharp Phillips (+) drive slot
  ctx.strokeStyle = '#252930';
  ctx.lineWidth = 5;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(19, 32);
  ctx.lineTo(45, 32);
  ctx.moveTo(32, 19);
  ctx.lineTo(32, 45);
  ctx.stroke();

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  sharedScrewHeadTex = tex;
  return tex;
}

/**
 * Builds an authentic 3-hole HolyBoard matching the user's photo:
 * - Extruded top deck with 3 real circular holes punched cleanly through
 * - Royal blue textured marine carpet top surface
 * - Exposed light birch plywood cut rims inside each hole
 * - Hollow pine/plywood open box frame underneath
 * - White braided nylon rope carry handle + steel transport latches
 * - Subtle recessed LED rings & clean side point badges (1 / 3 / 5)
 */
export function createHolyBoardMesh(
  side: 'south' | 'north',
  assets?: HolyBoardAssets,
): HolyBoardBuild {
  const group = new THREE.Group();
  const { carpet, plywood, rope } = getSharedBoardTextures();

  const halfW = BOARD_WIDTH / 2;
  const halfL = BOARD_LENGTH / 2;
  const holeLocalZs =
    side === 'north'
      ? [HOLE_SPACING, 0, -HOLE_SPACING] // [1pt (nearest front), 3pt, 5pt]
      : [-HOLE_SPACING, 0, HOLE_SPACING];

  // --- 1. Extruded 3-hole top deck shape (in XY, then rotated -PI/2 around X to lie in XZ) ---
  // Note: when rotating -PI/2 around X: shape (x, y) -> world (x, 0, -y), extruded +z -> world +y!
  const deckShape = new THREE.Shape();
  const rCorner = 0.012;
  deckShape.moveTo(-halfW + rCorner, -halfL);
  deckShape.lineTo(halfW - rCorner, -halfL);
  deckShape.quadraticCurveTo(halfW, -halfL, halfW, -halfL + rCorner);
  deckShape.lineTo(halfW, halfL - rCorner);
  deckShape.quadraticCurveTo(halfW, halfL, halfW - rCorner, halfL);
  deckShape.lineTo(-halfW + rCorner, halfL);
  deckShape.quadraticCurveTo(-halfW, halfL, -halfW, halfL - rCorner);
  deckShape.lineTo(-halfW, -halfL + rCorner);
  deckShape.quadraticCurveTo(-halfW, -halfL, -halfW + rCorner, -halfL);

  // Punch 3 circular holes (note shape Y = -worldZ)
  for (const hz of holeLocalZs) {
    const hole = new THREE.Path();
    hole.absarc(0, -hz, HOLE_RADIUS, 0, Math.PI * 2, true);
    deckShape.holes.push(hole);
  }

  // Exact physics-safe un-beveled extrusion for Rapier Trimesh (clean vertical hole walls!)
  const colliderGeo = new THREE.ExtrudeGeometry(deckShape, {
    depth: DECK_THICKNESS,
    bevelEnabled: false,
    curveSegments: 32,
  });
  colliderGeo.rotateX(-Math.PI / 2);
  colliderGeo.translate(0, BOARD_HEIGHT - DECK_THICKNESS, 0);

  // Extract indexed or non-indexed triangles for Rapier Trimesh
  const posAttr = colliderGeo.getAttribute('position');
  const deckColliderVertices = new Float32Array(posAttr.array.length);
  deckColliderVertices.set(posAttr.array as Float32Array);
  let deckColliderIndices: Uint32Array;
  if (colliderGeo.index) {
    deckColliderIndices = new Uint32Array(colliderGeo.index.array);
  } else {
    const triCount = posAttr.count;
    deckColliderIndices = new Uint32Array(triCount);
    for (let i = 0; i < triCount; i++) deckColliderIndices[i] = i;
  }
  colliderGeo.dispose();

  // Visual top deck (slightly beveled carpet edge!)
  const deckVisualGeo = new THREE.ExtrudeGeometry(deckShape, {
    depth: DECK_THICKNESS,
    bevelEnabled: true,
    bevelThickness: 0.0035,
    bevelSize: 0.003,
    bevelSegments: 2,
    curveSegments: 36,
  });
  deckVisualGeo.rotateX(-Math.PI / 2);
  deckVisualGeo.translate(0, BOARD_HEIGHT - DECK_THICKNESS, 0);

  // Normalize planar XZ UVs on ExtrudeGeometry (wrapping arc-length smoothly across the 3mm bevel lip!)
  deckVisualGeo.computeVertexNormals();
  const uvAttr = deckVisualGeo.getAttribute('uv');
  const vPosAttr = deckVisualGeo.getAttribute('position');
  const vNormAttr = deckVisualGeo.getAttribute('normal');
  const deckTopY = BOARD_HEIGHT + 0.0035;
  for (let i = 0; i < uvAttr.count; i++) {
    const vx = vPosAttr.getX(i);
    const vy = vPosAttr.getY(i);
    const vz = vPosAttr.getZ(i);
    const nx = vNormAttr.getX(i);
    const nz = vNormAttr.getZ(i);
    const drop = Math.max(0, deckTopY - vy);
    uvAttr.setXY(
      i,
      (vx + nx * drop + halfW) / BOARD_WIDTH,
      (vz + nz * drop + halfL) / BOARD_LENGTH,
    );
  }
  uvAttr.needsUpdate = true;

  const carpetMat = new THREE.MeshStandardMaterial({
    map: getBoardCarpetWearMap(side),
    normalMap: assets?.textures.carpet.normalMap ?? carpet.normalMap,
    normalScale: new THREE.Vector2(1.25, 1.25),
    roughnessMap: assets?.textures.carpet.roughnessMap ?? carpet.roughnessMap,
    aoMap: assets?.textures.carpet.aoMap,
    aoMapIntensity: 0.75,
    roughness: 0.94,
    metalness: 0.02,
  });

  const woodMat = new THREE.MeshStandardMaterial({
    map: assets?.textures.plywood.map ?? plywood.map,
    normalMap: assets?.textures.plywood.normalMap ?? plywood.normalMap,
    normalScale: new THREE.Vector2(0.85, 0.85),
    roughnessMap: assets?.textures.plywood.roughnessMap ?? plywood.roughnessMap,
    aoMap: assets?.textures.plywood.aoMap,
    aoMapIntensity: 0.72,
    roughness: 0.78,
    metalness: 0.02,
  });

  const railWoodMat = new THREE.MeshStandardMaterial({
    map: assets?.textures.plywood.map ?? plywood.map,
    normalMap: assets?.textures.plywood.normalMap ?? plywood.normalMap,
    normalScale: new THREE.Vector2(0.85, 0.85),
    roughnessMap: assets?.textures.plywood.roughnessMap ?? plywood.roughnessMap,
    aoMap: assets?.textures.plywood.aoMap,
    aoMapIntensity: 0.72,
    roughness: 0.78,
    metalness: 0.02,
    vertexColors: true,
  });

  // Ground contact shadow decal right under the wooden box perimeter so board sits heavy on grass/sand!
  if (assets) {
    const boardShadow = new THREE.Mesh(
      new THREE.PlaneGeometry(BOARD_WIDTH + 0.28, BOARD_LENGTH + 0.28),
      new THREE.MeshBasicMaterial({
        map: assets.sprites.contactShadow,
        transparent: true,
        opacity: 0.65,
        depthWrite: false,
        polygonOffset: true,
        polygonOffsetFactor: -2,
      }),
    );
    boardShadow.rotation.x = -Math.PI / 2;
    boardShadow.position.y = 0.004;
    group.add(boardShadow);
  }

  const deckMesh = new THREE.Mesh(deckVisualGeo, [carpetMat, woodMat]);
  deckMesh.castShadow = true;
  deckMesh.receiveShadow = true;
  group.add(deckMesh);

  // --- 2. Exposed worn birch plywood inner rims + subtle recessed LED rings inside each hole ---
  const rawPlyRimMat = new THREE.MeshStandardMaterial({
    color: 0xf4e6ce,
    map: getWornBirchRimTexture(),
    normalMap: assets?.textures.plywood.normalMap ?? plywood.normalMap,
    normalScale: new THREE.Vector2(0.7, 0.7),
    roughnessMap: assets?.textures.plywood.roughnessMap ?? plywood.roughnessMap,
    aoMap: assets?.textures.plywood.aoMap,
    aoMapIntensity: 0.72,
    roughness: 0.76,
    metalness: 0.02,
    side: THREE.DoubleSide,
  });

  const ledMaterials: THREE.MeshStandardMaterial[] = [];
  const innerGlowLiners: THREE.MeshBasicMaterial[] = [];
  const glowSpillPlanes: Array<{ mesh: THREE.Mesh; mat: THREE.MeshBasicMaterial }> = [];
  const holeGlowTex = getHoleGlowSpillTexture();

  holeLocalZs.forEach((hz, idx) => {
    // Exposed birch plywood inner hole cylinder wall (prominent signature detail from user's photo!)
    const rimCylinder = new THREE.Mesh(
      new THREE.CylinderGeometry(
        HOLE_RADIUS + 0.001,
        HOLE_RADIUS + 0.001,
        DECK_THICKNESS + 0.006,
        36,
        1,
        true,
      ),
      rawPlyRimMat,
    );
    rimCylinder.position.set(0, BOARD_HEIGHT - DECK_THICKNESS / 2, hz);
    rimCylinder.receiveShadow = true;
    group.add(rimCylinder);

    // Subtle crisp wooden bevel lip ring right at the carpet edge
    const woodLip = new THREE.Mesh(
      new THREE.TorusGeometry(HOLE_RADIUS + 0.0015, 0.0032, 10, 40),
      rawPlyRimMat,
    );
    woodLip.rotation.x = Math.PI / 2;
    woodLip.position.set(0, BOARD_HEIGHT + 0.0015, hz);
    woodLip.receiveShadow = true;
    group.add(woodLip);

    // Recessed electric neon LED ring just beneath the birch hole lip (glows richly in Night Glow + flashes on score!)
    // Kept permanently toneMapped: false so flashHole/setNightGlow animate ONLY emissiveIntensity with ZERO shader recompiles!
    const ledMat = new THREE.MeshStandardMaterial({
      color: HOLE_COLORS[idx],
      emissive: new THREE.Color(HOLE_COLORS[idx]),
      emissiveIntensity: 0.14,
      roughness: 0.2,
      metalness: 0.08,
      toneMapped: false,
    });
    ledMaterials.push(ledMat);

    const ledRing = new THREE.Mesh(
      new THREE.TorusGeometry(HOLE_RADIUS - 0.0014, 0.0044, 10, 40),
      ledMat,
    );
    ledRing.rotation.x = Math.PI / 2;
    ledRing.position.set(0, BOARD_HEIGHT - 0.0072, hz);
    group.add(ledRing);

    // Inner recessed neon collar bounce inside the birch hole wall (electric night glow depth!)
    const innerLinerMat = new THREE.MeshBasicMaterial({
      color: HOLE_COLORS[idx],
      transparent: true,
      opacity: 0,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
      toneMapped: false,
    });
    innerGlowLiners.push(innerLinerMat);
    const innerLiner = new THREE.Mesh(
      new THREE.CylinderGeometry(HOLE_RADIUS - 0.0004, HOLE_RADIUS - 0.0004, 0.011, 36, 1, true),
      innerLinerMat,
    );
    innerLiner.position.set(0, BOARD_HEIGHT - 0.015, hz);
    group.add(innerLiner);

    // Subtle colored neon glow spill radiating onto the surrounding royal-blue marine carpet in Night Glow!
    const spillMat = new THREE.MeshBasicMaterial({
      map: holeGlowTex,
      color: HOLE_COLORS[idx],
      transparent: true,
      opacity: 0,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      toneMapped: false,
    });
    const spillMesh = new THREE.Mesh(
      new THREE.PlaneGeometry(HOLE_RADIUS * 4.5, HOLE_RADIUS * 4.5),
      spillMat,
    );
    spillMesh.rotation.x = -Math.PI / 2;
    spillMesh.position.set(0, BOARD_HEIGHT + 0.0042, hz);
    spillMesh.visible = false;
    group.add(spillMesh);
    glowSpillPlanes.push({ mesh: spillMesh, mat: spillMat });

    // Subtle dark shadow cup liner below deck for rich depth contrast
    const shadowCup = new THREE.Mesh(
      new THREE.CylinderGeometry(HOLE_RADIUS + 0.002, HOLE_RADIUS + 0.002, BOARD_HEIGHT - DECK_THICKNESS - 0.01, 24, 1, true),
      new THREE.MeshStandardMaterial({
        color: 0x16120c,
        roughness: 1.0,
        transparent: true,
        opacity: 0.35,
        side: THREE.BackSide,
      }),
    );
    shadowCup.position.set(0, (BOARD_HEIGHT - DECK_THICKNESS) / 2, hz);
    group.add(shadowCup);
  });

  // Subtle board-level neon deck light spill for Night Glow (illuminates resting washers & deck rim!)
  const boardNeonLight = new THREE.PointLight(0x88d4ff, 0, 1.9, 2.0);
  boardNeonLight.position.set(0, BOARD_HEIGHT + 0.22, 0);
  group.add(boardNeonLight);

  // --- 3. Hollow Pine/Plywood Box Side Walls (4 softly beveled rails keeping exact outer BOARD_WIDTH x BOARD_LENGTH!) ---
  const wallH = BOARD_HEIGHT - DECK_THICKNESS;
  const sideWallGeo = createBeveledRailGeometry(WALL_THICKNESS, wallH, BOARD_LENGTH, 0.0026);
  const endWallGeo = createBeveledRailGeometry(
    BOARD_WIDTH - WALL_THICKNESS * 2 + 0.0016,
    wallH,
    WALL_THICKNESS,
    0.0026,
  );

  const leftWall = new THREE.Mesh(sideWallGeo, railWoodMat);
  leftWall.position.set(-halfW + WALL_THICKNESS / 2, wallH / 2, 0);
  leftWall.castShadow = true;
  leftWall.receiveShadow = true;
  group.add(leftWall);

  const rightWall = new THREE.Mesh(sideWallGeo, railWoodMat);
  rightWall.position.set(halfW - WALL_THICKNESS / 2, wallH / 2, 0);
  rightWall.castShadow = true;
  rightWall.receiveShadow = true;
  group.add(rightWall);

  const frontWall = new THREE.Mesh(endWallGeo, railWoodMat);
  frontWall.position.set(0, wallH / 2, halfL - WALL_THICKNESS / 2);
  frontWall.castShadow = true;
  frontWall.receiveShadow = true;
  group.add(frontWall);

  const backWall = new THREE.Mesh(endWallGeo, railWoodMat);
  backWall.position.set(0, wallH / 2, -halfL + WALL_THICKNESS / 2);
  backWall.castShadow = true;
  backWall.receiveShadow = true;
  group.add(backWall);

  // --- 3b. Realistic Stitched Carpet Edge Binding Trim around the Full Deck Perimeter! ---
  const bindingTex = getCarpetBindingTextures();
  const buildRoundedRectPath = (wHalf: number, lHalf: number, cr: number, isHole: boolean) => {
    const p = isHole ? new THREE.Path() : new THREE.Shape();
    p.moveTo(-wHalf + cr, -lHalf);
    p.lineTo(wHalf - cr, -lHalf);
    p.quadraticCurveTo(wHalf, -lHalf, wHalf, -lHalf + cr);
    p.lineTo(wHalf, lHalf - cr);
    p.quadraticCurveTo(wHalf, lHalf, wHalf - cr, lHalf);
    p.lineTo(-wHalf + cr, lHalf);
    p.quadraticCurveTo(-wHalf, lHalf, -wHalf, lHalf - cr);
    p.lineTo(-wHalf, -lHalf + cr);
    p.quadraticCurveTo(-wHalf, -lHalf, -wHalf + cr, -lHalf);
    return p;
  };
  const bindingShape = buildRoundedRectPath(halfW + 0.0022, halfL + 0.0022, 0.014, false) as THREE.Shape;
  const bindingCutout = buildRoundedRectPath(halfW - 0.0085, halfL - 0.0085, 0.006, true) as THREE.Path;
  bindingShape.holes.push(bindingCutout);

  const bindingGeo = new THREE.ExtrudeGeometry(bindingShape, {
    depth: 0.0062,
    bevelEnabled: true,
    bevelThickness: 0.0014,
    bevelSize: 0.0012,
    bevelSegments: 2,
    curveSegments: 16,
  });
  bindingGeo.rotateX(-Math.PI / 2);
  bindingGeo.translate(0, BOARD_HEIGHT - 0.0025, 0);

  const bindingMat = new THREE.MeshStandardMaterial({
    map: bindingTex.map,
    bumpMap: bindingTex.bumpMap,
    bumpScale: 0.0022,
    roughness: 0.88,
    metalness: 0.04,
  });
  const bindingMesh = new THREE.Mesh(bindingGeo, bindingMat);
  bindingMesh.castShadow = true;
  bindingMesh.receiveShadow = true;
  group.add(bindingMesh);

  // --- 3c. Crisp Subtle Countersunk Wood-Screw & Pocket-Hole Carpentry Accents! ---
  const screwTex = getScrewHeadTexture();
  const screwMat = new THREE.MeshStandardMaterial({
    map: screwTex,
    metalness: 0.78,
    roughness: 0.32,
  });
  const screwGeo = new THREE.CylinderGeometry(0.0046, 0.0046, 0.0018, 12);
  const screwPlacements: Array<{ pos: [number, number, number]; rot: [number, number, number] }> = [];
  const deckSeamY = BOARD_HEIGHT - DECK_THICKNESS * 0.52;

  // Left & right plywood side-rail screws (deck anchor row + corner end-wall butt joints)
  for (const sx of [-1, 1]) {
    const px = sx * (halfW + 0.0005);
    const rz = sx > 0 ? -Math.PI / 2 : Math.PI / 2;
    for (const sz of [-0.52, -0.18, 0.18, 0.52]) {
      screwPlacements.push({ pos: [px, deckSeamY, sz], rot: [0, 0, rz] });
    }
    for (const endSign of [-1, 1]) {
      const ez = endSign * (halfL - WALL_THICKNESS * 0.5);
      screwPlacements.push({ pos: [px, 0.025, ez], rot: [0, 0, rz] });
      screwPlacements.push({ pos: [px, 0.068, ez], rot: [0, 0, rz] });
    }
  }
  // Front & back end-wall deck anchor screws
  for (const ezSign of [-1, 1]) {
    const pz = ezSign * (halfL + 0.0005);
    const rx = ezSign > 0 ? Math.PI / 2 : -Math.PI / 2;
    for (const sx of [-0.15, 0, 0.15]) {
      screwPlacements.push({ pos: [sx, deckSeamY, pz], rot: [rx, 0, 0] });
    }
  }

  const screwInst = new THREE.InstancedMesh(screwGeo, screwMat, screwPlacements.length);
  const screwDummy = new THREE.Object3D();
  screwPlacements.forEach((sp, i) => {
    screwDummy.position.set(sp.pos[0], sp.pos[1], sp.pos[2]);
    screwDummy.rotation.set(sp.rot[0], sp.rot[1], sp.rot[2]);
    screwDummy.updateMatrix();
    screwInst.setMatrixAt(i, screwDummy.matrix);
  });
  screwInst.instanceMatrix.needsUpdate = true;
  group.add(screwInst);

  // Subtle routed pocket-hole joinery recesses along lower interior/apron corner joints
  const pocketRecessMat = new THREE.MeshStandardMaterial({
    color: 0x3b2919,
    roughness: 0.94,
    metalness: 0.02,
  });
  const pocketGeo = new THREE.CapsuleGeometry(0.0042, 0.011, 4, 8);
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      const pocket = new THREE.Mesh(pocketGeo, pocketRecessMat);
      pocket.scale.set(0.55, 1.0, 0.85);
      pocket.position.set(
        sx * (halfW - 0.0003),
        0.032,
        sz * (halfL - 0.068),
      );
      pocket.rotation.x = sz * 0.32;
      group.add(pocket);
    }
  }

  // --- 4. White Braided Nylon Rope Carry Handle (straight from user's photo!) ---
  const handleSide = side === 'north' ? -1 : 1;
  const handleX = handleSide * halfW;
  const ropeCurve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(handleX, wallH * 0.56, -0.09),
    new THREE.Vector3(handleX + handleSide * 0.055, wallH * 0.42, -0.055),
    new THREE.Vector3(handleX + handleSide * 0.072, wallH * 0.34, 0),
    new THREE.Vector3(handleX + handleSide * 0.055, wallH * 0.42, 0.055),
    new THREE.Vector3(handleX, wallH * 0.56, 0.09),
  ]);
  const ropeMat = new THREE.MeshStandardMaterial({
    map: rope.map,
    normalMap: rope.normalMap,
    roughness: 0.88,
    metalness: 0.02,
  });
  const ropeMesh = new THREE.Mesh(new THREE.TubeGeometry(ropeCurve, 24, 0.0085, 10, false), ropeMat);
  ropeMesh.castShadow = true;
  group.add(ropeMesh);

  // Rope mounting grommets + backing washers + metal transport latch clips with tiny mounting rivets
  const metalMat = new THREE.MeshStandardMaterial({
    color: 0xd0d8e2,
    metalness: 0.86,
    roughness: 0.24,
  });
  for (const gz of [-0.09, 0.09]) {
    const grommet = new THREE.Mesh(new THREE.CylinderGeometry(0.012, 0.012, 0.01, 14), metalMat);
    grommet.rotation.z = Math.PI / 2;
    grommet.position.set(handleX + handleSide * 0.003, wallH * 0.56, gz);
    group.add(grommet);

    const backingPlate = new THREE.Mesh(new THREE.CylinderGeometry(0.016, 0.016, 0.0025, 16), metalMat);
    backingPlate.rotation.z = Math.PI / 2;
    backingPlate.position.set(handleX + handleSide * 0.001, wallH * 0.56, gz);
    group.add(backingPlate);
  }
  for (const lz of [-0.42, 0.42]) {
    const latch = new THREE.Mesh(new THREE.BoxGeometry(0.01, 0.024, 0.036), metalMat);
    latch.position.set(-handleX - handleSide * 0.004, wallH * 0.62, lz);
    group.add(latch);

    for (const rOff of [-0.011, 0.011]) {
      const rivet = new THREE.Mesh(new THREE.CylinderGeometry(0.0024, 0.0024, 0.003, 8), screwMat);
      rivet.rotation.z = Math.PI / 2;
      rivet.position.set(-handleX - handleSide * 0.0095, wallH * 0.62, lz + rOff);
      group.add(rivet);
    }
  }

  // --- 5. Subtle Crisp Score Markers ("1", "3", "5") painted cleanly on the carpet border ---
  const holeLabels: Array<'1' | '3' | '5'> = ['1', '3', '5'];
  holeLocalZs.forEach((hz, idx) => {
    const badgeCanvas = document.createElement('canvas');
    badgeCanvas.width = 128;
    badgeCanvas.height = 128;
    const ctx = badgeCanvas.getContext('2d')!;
    ctx.clearRect(0, 0, 128, 128);
    ctx.beginPath();
    ctx.arc(64, 64, 46, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(10, 22, 48, 0.68)';
    ctx.fill();
    ctx.lineWidth = 5;
    ctx.strokeStyle =
      idx === 0 ? '#5ce1ff' : idx === 1 ? '#ffd447' : '#ff6ee0';
    ctx.stroke();

    ctx.fillStyle = '#ffffff';
    ctx.font = '800 62px system-ui, -apple-system, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(holeLabels[idx], 64, 68);

    const tex = new THREE.CanvasTexture(badgeCanvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    const badgeMat = new THREE.MeshBasicMaterial({
      map: tex,
      transparent: true,
      opacity: 0.9,
      depthWrite: false,
    });
    const badge = new THREE.Mesh(new THREE.PlaneGeometry(0.064, 0.064), badgeMat);
    badge.rotation.x = -Math.PI / 2;
    // Rotate so numbers face the thrower looking at this board!
    badge.rotation.z = side === 'north' ? 0 : Math.PI;
    badge.position.set(halfW - 0.056, BOARD_HEIGHT + 0.0045, hz);
    group.add(badge);
  });

  // --- 6. Foul-line front edge subtle trim stripe (neatly inset inside the carpet perimeter binding!) ---
  const frontEdgeZ = side === 'north' ? halfL - 0.016 : -halfL + 0.016;
  const frontTrim = new THREE.Mesh(
    new THREE.BoxGeometry(BOARD_WIDTH - 0.024, 0.003, 0.011),
    new THREE.MeshStandardMaterial({
      color: 0xf4f7ff,
      roughness: 0.58,
      metalness: 0.05,
    }),
  );
  frontTrim.position.set(0, BOARD_HEIGHT + 0.0036, frontEdgeZ);
  group.add(frontTrim);

  let nightMode = false;
  const flashTimers: Array<number | null> = [null, null, null];

  const setNightGlow = (enabled: boolean) => {
    nightMode = enabled;
    ledMaterials.forEach((m) => {
      m.emissiveIntensity = enabled ? 4.9 : 0.14;
    });
    innerGlowLiners.forEach((m) => {
      m.opacity = enabled ? 0.72 : 0;
    });
    glowSpillPlanes.forEach(({ mesh, mat }) => {
      mesh.visible = enabled;
      mat.opacity = enabled ? 0.62 : 0;
    });
    boardNeonLight.intensity = enabled ? 1.15 : 0;
  };

  const flashHole = (holeIndex: 0 | 1 | 2, colorHex?: number) => {
    const mat = ledMaterials[holeIndex];
    const liner = innerGlowLiners[holeIndex];
    const spill = glowSpillPlanes[holeIndex];
    if (!mat) return;
    const origColor = HOLE_COLORS[holeIndex];
    if (flashTimers[holeIndex] !== null) {
      window.clearTimeout(flashTimers[holeIndex]!);
      flashTimers[holeIndex] = null;
    }
    if (colorHex !== undefined) {
      mat.emissive.setHex(colorHex);
      liner?.color.setHex(colorHex);
      spill?.mat.color.setHex(colorHex);
    }
    // Animate ONLY emissiveIntensity (toneMapped stays permanently false -> zero WebGL2 shader recompile stutter!)
    mat.emissiveIntensity = 6.5;
    if (liner) liner.opacity = 0.95;
    if (spill) {
      spill.mesh.visible = true;
      spill.mat.opacity = 0.95;
    }
    flashTimers[holeIndex] = window.setTimeout(() => {
      flashTimers[holeIndex] = null;
      mat.emissive.setHex(origColor);
      mat.emissiveIntensity = nightMode ? 4.9 : 0.14;
      if (liner) {
        liner.color.setHex(origColor);
        liner.opacity = nightMode ? 0.72 : 0;
      }
      if (spill) {
        spill.mat.color.setHex(origColor);
        spill.mesh.visible = nightMode;
        spill.mat.opacity = nightMode ? 0.62 : 0;
      }
    }, 650);
  };

  return {
    group,
    deckColliderVertices,
    deckColliderIndices,
    ledMaterials,
    flashHole,
    setNightGlow,
  };
}
