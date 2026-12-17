import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import {
  BOARD_HEIGHT,
  BOARD_LENGTH,
  BOARD_WIDTH,
  DECK_THICKNESS,
  HOLE_RADIUS,
  HOLE_SPACING,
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
    curveSegments: 36,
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

describe('Rapier3D 240Hz Realistic Steel Washer Physics', () => {
  it('calibrates flat dead-center throws and verifies energy-conserving tilted bounce bounds', async () => {
    const southMesh = buildBoardDeckTrimesh('south');
    const northMesh = buildBoardDeckTrimesh('north');

    const flatResults: Array<{
      power: number;
      hole: number;
      maxHopCm: number;
      finalX: number;
      finalY: number;
      finalZ: number;
    }> = [];

    for (let p = 0.24; p <= 0.88; p += 0.02) {
      const pw = new PhysicsWorld();
      await pw.init(southMesh, northMesh);
      const b = pw.spawnThrowWasher(
        'blue',
        'south',
        { aimNormalized: 0, powerNormalized: p, flatnessNormalized: 0 },
        new THREE.Group(),
      );

      let maxPostImpactY = 0;
      for (let s = 0; s < 400 && !b.settled; s++) {
        pw.step(1 / 60);
        if (b.hasImpacted) {
          maxPostImpactY = Math.max(maxPostImpactY, b.rigidBody.translation().y);
        }
      }
      const t = b.rigidBody.translation();
      flatResults.push({
        power: Number(p.toFixed(2)),
        hole: pw.detectHoleForWasher(b),
        maxHopCm: Number(((maxPostImpactY - BOARD_HEIGHT) * 100).toFixed(1)),
        finalX: Number(t.x.toFixed(3)),
        finalY: Number(t.y.toFixed(3)),
        finalZ: Number(t.z.toFixed(3)),
      });
    }

    console.table(flatResults.filter((r) => r.hole > 0 || r.power % 0.06 < 0.01));

    const sunkHoles = new Set(flatResults.map((r) => r.hole));
    expect(sunkHoles.has(1)).toBe(true);
    expect(sunkHoles.has(3)).toBe(true);
    expect(sunkHoles.has(5)).toBe(true);

    // Verify tilted/wobbly throws bounce realistically (no out-of-control rocket bounce!)
    const wobbleSummary: Array<{
      flat: number;
      maxHopCm: number;
      finalX: number;
      finalZ: number;
      hole: number;
    }> = [];
    for (const flat of [0.3, 0.55, 0.85, -0.85]) {
      const pw = new PhysicsWorld();
      await pw.init(southMesh, northMesh);
      const b = pw.spawnThrowWasher(
        'blue',
        'south',
        { aimNormalized: 0, powerNormalized: 0.52, flatnessNormalized: flat },
        new THREE.Group(),
      );
      let maxPostImpactY = BOARD_HEIGHT;
      for (let s = 0; s < 400 && !b.settled; s++) {
        pw.step(1 / 60);
        if (b.hasImpacted) {
          maxPostImpactY = Math.max(maxPostImpactY, b.rigidBody.translation().y);
        }
      }
      const t = b.rigidBody.translation();
      const maxHopCm = Number(((maxPostImpactY - BOARD_HEIGHT) * 100).toFixed(1));
      wobbleSummary.push({
        flat,
        maxHopCm,
        finalX: Number(t.x.toFixed(3)),
        finalZ: Number(t.z.toFixed(3)),
        hole: pw.detectHoleForWasher(b),
      });
    }
    console.table(wobbleSummary);
    for (const w of wobbleSummary) {
      // Energy-conserving check: realistic bounce height stays well below 35 cm (never rockets!)
      expect(w.maxHopCm).toBeLessThan(35);
      // Realistic lateral scatter stays controlled (< 1.1m even on worst 28-deg clunker!)
      expect(Math.abs(w.finalX)).toBeLessThan(1.1);
    }
  });
});
