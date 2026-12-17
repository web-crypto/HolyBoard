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

function getSharedBoardTextures() {
  if (!sharedCarpet) sharedCarpet = createBlueCarpetTextures();
  if (!sharedPlywood) sharedPlywood = createPlywoodTextures(1.2, 2.5);
  if (!sharedRope) sharedRope = createRopeTextures();
  return { carpet: sharedCarpet, plywood: sharedPlywood, rope: sharedRope };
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

  // Normalize UVs on ExtrudeGeometry so carpet texture scales naturally
  const uvAttr = deckVisualGeo.getAttribute('uv');
  const vPosAttr = deckVisualGeo.getAttribute('position');
  for (let i = 0; i < uvAttr.count; i++) {
    const vx = vPosAttr.getX(i);
    const vz = vPosAttr.getZ(i);
    uvAttr.setXY(i, (vx + halfW) / BOARD_WIDTH, (vz + halfL) / BOARD_LENGTH);
  }
  uvAttr.needsUpdate = true;

  const carpetMat = new THREE.MeshStandardMaterial({
    map: carpet.map,
    normalMap: assets?.textures.carpet.normalMap ?? carpet.normalMap,
    normalScale: new THREE.Vector2(1.25, 1.25),
    roughnessMap: assets?.textures.carpet.roughnessMap ?? carpet.roughnessMap,
    roughness: 0.94,
    metalness: 0.02,
  });

  const woodMat = new THREE.MeshStandardMaterial({
    map: assets?.textures.plywood.map ?? plywood.map,
    normalMap: assets?.textures.plywood.normalMap ?? plywood.normalMap,
    normalScale: new THREE.Vector2(0.85, 0.85),
    roughnessMap: assets?.textures.plywood.roughnessMap ?? plywood.roughnessMap,
    roughness: 0.78,
    metalness: 0.02,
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

  // --- 2. Exposed raw plywood inner rims + subtle recessed LED rings inside each hole ---
  const rawPlyRimMat = new THREE.MeshStandardMaterial({
    color: 0xe6c89a,
    map: assets?.textures.plywood.map ?? plywood.map,
    normalMap: assets?.textures.plywood.normalMap ?? plywood.normalMap,
    roughness: 0.78,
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
    const ledMat = new THREE.MeshStandardMaterial({
      color: HOLE_COLORS[idx],
      emissive: new THREE.Color(HOLE_COLORS[idx]),
      emissiveIntensity: 0.14,
      roughness: 0.2,
      metalness: 0.08,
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

  // --- 3. Hollow Pine/Plywood Box Side Walls (4 separate rails around perimeter) ---
  const wallH = BOARD_HEIGHT - DECK_THICKNESS;
  const sideWallGeo = new THREE.BoxGeometry(WALL_THICKNESS, wallH, BOARD_LENGTH);
  const endWallGeo = new THREE.BoxGeometry(
    BOARD_WIDTH - WALL_THICKNESS * 2,
    wallH,
    WALL_THICKNESS,
  );

  const leftWall = new THREE.Mesh(sideWallGeo, woodMat);
  leftWall.position.set(-halfW + WALL_THICKNESS / 2, wallH / 2, 0);
  leftWall.castShadow = true;
  leftWall.receiveShadow = true;
  group.add(leftWall);

  const rightWall = new THREE.Mesh(sideWallGeo, woodMat);
  rightWall.position.set(halfW - WALL_THICKNESS / 2, wallH / 2, 0);
  rightWall.castShadow = true;
  rightWall.receiveShadow = true;
  group.add(rightWall);

  const frontWall = new THREE.Mesh(endWallGeo, woodMat);
  frontWall.position.set(0, wallH / 2, halfL - WALL_THICKNESS / 2);
  frontWall.castShadow = true;
  frontWall.receiveShadow = true;
  group.add(frontWall);

  const backWall = new THREE.Mesh(endWallGeo, woodMat);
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

  const setNightGlow = (enabled: boolean) => {
    nightMode = enabled;
    ledMaterials.forEach((m) => {
      m.toneMapped = !enabled;
      m.emissiveIntensity = enabled ? 4.9 : 0.14;
      m.needsUpdate = true;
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
    if (colorHex !== undefined) {
      mat.emissive.setHex(colorHex);
      liner?.color.setHex(colorHex);
      spill?.mat.color.setHex(colorHex);
    }
    mat.toneMapped = false;
    mat.emissiveIntensity = 6.5;
    mat.needsUpdate = true;
    if (liner) liner.opacity = 0.95;
    if (spill) {
      spill.mesh.visible = true;
      spill.mat.opacity = 0.95;
    }
    window.setTimeout(() => {
      mat.emissive.setHex(origColor);
      mat.toneMapped = !nightMode;
      mat.emissiveIntensity = nightMode ? 4.9 : 0.14;
      mat.needsUpdate = true;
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
