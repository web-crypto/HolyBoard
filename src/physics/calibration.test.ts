import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import {
  BOARD_HEIGHT,
  BOARD_LENGTH,
  BOARD_WIDTH,
  DECK_THICKNESS,
  HOLE_RADIUS,
  HOLE_SPACING,
  NORTH_BOARD_Z,
} from '../game/constants';
import { PhysicsWorld } from './PhysicsWorld';

function buildBoardDeckTrimesh(side: 'south' | 'north') {
  const halfW = BOARD_WIDTH / 2;
  const halfL = BOARD_LENGTH / 2;
  const holeLocalZs =
    side === 'north'
      ? [HOLE_SPACING, 0, -HOLE_SPACING]
      : [-HOLE_SPACING, 0, HOLE_SPACING];

  const deckShape = new THREE.Shape();
  deckShape.moveTo(-halfW, -halfL);
  deckShape.lineTo(halfW, -halfL);
  deckShape.lineTo(halfW, halfL);
  deckShape.lineTo(-halfW, halfL);
  deckShape.closePath();

  for (const hz of holeLocalZs) {
    const hole = new THREE.Path();
    hole.absarc(0, -hz, HOLE_RADIUS, 0, Math.PI * 2, true);
    deckShape.holes.push(hole);
  }

  const geo = new THREE.ExtrudeGeometry(deckShape, {
    depth: DECK_THICKNESS,
    bevelEnabled: false,
    curveSegments: 32,
  });
  geo.rotateX(-Math.PI / 2);
  geo.translate(0, BOARD_HEIGHT - DECK_THICKNESS, 0);

  const pos = geo.getAttribute('position');
  const vertices = new Float32Array(pos.array.length);
  vertices.set(pos.array as Float32Array);
  const indices = new Uint32Array(pos.count);
  for (let i = 0; i < pos.count; i++) indices[i] = i;
  geo.dispose();
  return { vertices, indices };
}

describe('Rapier3D HolyBoard Physics Calibration', () => {
  it('simulates flat dead-center throws across power sweep and reports hole landings', async () => {
    const southMesh = buildBoardDeckTrimesh('south');
    const northMesh = buildBoardDeckTrimesh('north');

    const results: Array<{ power: number; hole: number; finalX: number; finalY: number; finalZ: number }> = [];

    for (let p = 0.25; p <= 0.88; p += 0.03) {
      const pw = new PhysicsWorld();
      await pw.init(southMesh, northMesh);
      const dummyGroup = new THREE.Group();
      const body = pw.spawnThrowWasher(
        'blue',
        'south',
        { aimNormalized: 0, powerNormalized: p, flatnessNormalized: 0 },
        dummyGroup,
      );

      for (let step = 0; step < 360 && !body.settled; step++) {
        pw.step(1 / 60);
      }
      const t = body.rigidBody.translation();
      const hole = pw.detectHoleForWasher(body);
      results.push({
        power: Number(p.toFixed(2)),
        hole,
        finalX: Number(t.x.toFixed(3)),
        finalY: Number(t.y.toFixed(3)),
        finalZ: Number(t.z.toFixed(3)),
      });
    }

    // Verify all 3 holes (1, 3, and 5) are cleanly sinkable with flat dead-center throws!
    const sunkHoles = new Set(results.map((r) => r.hole));
    expect(sunkHoles.has(1)).toBe(true);
    expect(sunkHoles.has(3)).toBe(true);
    expect(sunkHoles.has(5)).toBe(true);
    expect(NORTH_BOARD_Z).toBeLessThan(0);

    // Verify exact sweet-spot ticks (0.31 -> 1pt, 0.51 -> 3pt, 0.69 -> 5pt) sink cleanly!
    for (const [power, expectedHole] of [
      [0.31, 1],
      [0.51, 3],
      [0.69, 5],
    ] as const) {
      const pw = new PhysicsWorld();
      await pw.init(southMesh, northMesh);
      const b = pw.spawnThrowWasher(
        'blue',
        'south',
        { aimNormalized: 0, powerNormalized: power, flatnessNormalized: 0 },
        new THREE.Group(),
      );
      for (let s = 0; s < 360 && !b.settled; s++) pw.step(1 / 60);
      expect(pw.detectHoleForWasher(b)).toBe(expectedHole);
    }

    // Verify a badly wobbly throw (flatness = 0.85) kicks sideways off-line vs dead flat!
    const pwWobble = new PhysicsWorld();
    await pwWobble.init(southMesh, northMesh);
    const bWobble = pwWobble.spawnThrowWasher(
      'blue',
      'south',
      { aimNormalized: 0, powerNormalized: 0.51, flatnessNormalized: 0.85 },
      new THREE.Group(),
    );
    for (let s = 0; s < 360 && !bWobble.settled; s++) pwWobble.step(1 / 60);
    expect(Math.abs(bWobble.rigidBody.translation().x)).toBeGreaterThan(0.12);
  });
});
