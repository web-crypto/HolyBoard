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

const HOLE_COLORS = [0x38e8ff, 0xffcc33, 0xff4fd8] as const;

let sharedCarpet: ReturnType<typeof createBlueCarpetTextures> | null = null;
let sharedPlywood: ReturnType<typeof createPlywoodTextures> | null = null;
let sharedRope: ReturnType<typeof createRopeTextures> | null = null;

function getSharedBoardTextures() {
  if (!sharedCarpet) sharedCarpet = createBlueCarpetTextures();
  if (!sharedPlywood) sharedPlywood = createPlywoodTextures(1.2, 2.5);
  if (!sharedRope) sharedRope = createRopeTextures();
  return { carpet: sharedCarpet, plywood: sharedPlywood, rope: sharedRope };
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

    // Recessed LED glow ring just under the hole lip (shines in Night Glow + flashes on score!)
    const ledMat = new THREE.MeshStandardMaterial({
      color: HOLE_COLORS[idx],
      emissive: new THREE.Color(HOLE_COLORS[idx]),
      emissiveIntensity: 0.12,
      roughness: 0.25,
      metalness: 0.1,
    });
    ledMaterials.push(ledMat);

    const ledRing = new THREE.Mesh(
      new THREE.TorusGeometry(HOLE_RADIUS - 0.002, 0.0028, 8, 36),
      ledMat,
    );
    ledRing.rotation.x = Math.PI / 2;
    ledRing.position.set(0, BOARD_HEIGHT - 0.011, hz);
    group.add(ledRing);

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

  // Rope mounting grommets + metal transport latch clips
  const metalMat = new THREE.MeshStandardMaterial({
    color: 0xcbd3dc,
    metalness: 0.82,
    roughness: 0.28,
  });
  for (const gz of [-0.09, 0.09]) {
    const grommet = new THREE.Mesh(new THREE.CylinderGeometry(0.012, 0.012, 0.01, 14), metalMat);
    grommet.rotation.z = Math.PI / 2;
    grommet.position.set(handleX + handleSide * 0.003, wallH * 0.56, gz);
    group.add(grommet);
  }
  for (const lz of [-0.42, 0.42]) {
    const latch = new THREE.Mesh(new THREE.BoxGeometry(0.01, 0.024, 0.036), metalMat);
    latch.position.set(-handleX - handleSide * 0.004, wallH * 0.62, lz);
    group.add(latch);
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

  // --- 6. Foul-line front edge subtle trim stripe (reminds players to keep toes behind edge!) ---
  const frontEdgeZ = side === 'north' ? halfL - 0.008 : -halfL + 0.008;
  const frontTrim = new THREE.Mesh(
    new THREE.BoxGeometry(BOARD_WIDTH - 0.01, 0.004, 0.012),
    new THREE.MeshStandardMaterial({
      color: 0xf4f7ff,
      roughness: 0.6,
      metalness: 0.05,
    }),
  );
  frontTrim.position.set(0, BOARD_HEIGHT + 0.0025, frontEdgeZ);
  group.add(frontTrim);

  let nightMode = false;

  const setNightGlow = (enabled: boolean) => {
    nightMode = enabled;
    ledMaterials.forEach((m) => {
      m.emissiveIntensity = enabled ? 3.2 : 0.14;
    });
  };

  const flashHole = (holeIndex: 0 | 1 | 2, colorHex?: number) => {
    const mat = ledMaterials[holeIndex];
    if (!mat) return;
    const origColor = HOLE_COLORS[holeIndex];
    if (colorHex !== undefined) {
      mat.emissive.setHex(colorHex);
    }
    mat.emissiveIntensity = 5.2;
    window.setTimeout(() => {
      mat.emissive.setHex(origColor);
      mat.emissiveIntensity = nightMode ? 2.4 : 0.14;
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
