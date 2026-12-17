import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { computeAiThrow } from '../game/AiPlayer';
import {
  BOARD_HEIGHT,
  BOARD_LENGTH,
  BOARD_WIDTH,
  DECK_THICKNESS,
  HOLE_RADIUS,
  HOLE_SPACING,
  getBoardHoleWorldPositions,
} from '../game/constants';
import type { BoardSide, HoleValue, TeamId, ThrowArc } from '../game/types';
import {
  PhysicsWorld,
  getHolePowerTargets,
  type ActiveWasherBody,
} from './PhysicsWorld';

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

function stepUntilSettled(
  pw: PhysicsWorld,
  washer: ActiveWasherBody,
  maxFrames = 420,
): { maxPostImpactY: number; firstImpactPos: THREE.Vector3 | null } {
  let maxPostImpactY = -Infinity;
  let firstImpactPos: THREE.Vector3 | null = null;
  for (let s = 0; s < maxFrames && !washer.settled; s++) {
    pw.step(1 / 60);
    if (washer.hasImpacted) {
      const t = washer.rigidBody.translation();
      if (!firstImpactPos) firstImpactPos = new THREE.Vector3(t.x, t.y, t.z);
      maxPostImpactY = Math.max(maxPostImpactY, t.y);
    }
  }
  return { maxPostImpactY, firstImpactPos };
}

describe('Rapier3D 240Hz Realistic Steel Washer Physics', () => {
  const southMesh = buildBoardDeckTrimesh('south');
  const northMesh = buildBoardDeckTrimesh('north');

  it('registers direct dunk shots (including stacked dunks) into Holes 1, 3, and 5 across all 3 arcs', async () => {
    const pw = new PhysicsWorld();
    await pw.init(southMesh, northMesh);
    const dummyScene = new THREE.Scene();

    // Direct dunk landing powers right into Hole 1 (0.42), Hole 3 (0.62), and Hole 5 (0.81)
    const dunkCases: Array<{ hole: 1 | 3 | 5; power: number }> = [
      { hole: 1, power: 0.42 },
      { hole: 3, power: 0.62 },
      { hole: 5, power: 0.81 },
    ];

    for (const arc of ['low', 'mid', 'high'] as ThrowArc[]) {
      for (const { hole, power } of dunkCases) {
        pw.clearAllWashers(dummyScene);
        const w = pw.spawnThrowWasher(
          'blue',
          'south',
          { aimNormalized: 0, powerNormalized: power, flatnessNormalized: 0, arc },
          new THREE.Group(),
        );
        stepUntilSettled(pw, w);

        const pos = w.rigidBody.translation();
        const targetHolePos = getBoardHoleWorldPositions('north').find((h) => h.value === hole)!;
        const radialDist = Math.hypot(pos.x - targetHolePos.x, pos.z - targetHolePos.z);

        expect(w.latchedHole, `${arc} dunk into hole ${hole}`).toBe(hole);
        expect(pw.detectHoleForWasher(w), `${arc} dunk detect hole ${hole}`).toBe(hole);
        expect(pos.y, `${arc} dunk settled inside cup`).toBeLessThan(
          BOARD_HEIGHT - DECK_THICKNESS,
        );
        // Catch cup must physically contain the dunked washer right inside the hole!
        expect(radialDist, `${arc} dunk contained in cup`).toBeLessThanOrEqual(
          HOLE_RADIUS + 0.015,
        );
      }
    }

    // Stacked double-dunk into the SAME hole (Hole 3): second washer must clank onto first & stay in cup!
    pw.clearAllWashers(dummyScene);
    const first = pw.spawnThrowWasher(
      'blue',
      'south',
      { aimNormalized: 0, powerNormalized: 0.62, flatnessNormalized: 0, arc: 'high' },
      new THREE.Group(),
      { turnHalf: 1, throwSlot: 0 },
    );
    stepUntilSettled(pw, first);
    expect(pw.detectHoleForWasher(first)).toBe(3);

    const second = pw.spawnThrowWasher(
      'red',
      'south',
      { aimNormalized: 0, powerNormalized: 0.62, flatnessNormalized: 0, arc: 'high' },
      new THREE.Group(),
      { turnHalf: 2, throwSlot: 0 },
    );
    stepUntilSettled(pw, second);
    expect(pw.detectHoleForWasher(first)).toBe(3);
    expect(pw.detectHoleForWasher(second)).toBe(3);
    expect(second.rigidBody.translation().y).toBeLessThan(BOARD_HEIGHT - DECK_THICKNESS);
    expect(pw.getLiveBoardScores()).toEqual({ half1: [3], half2: [3] });
  }, 15000);

  it('wakes a settled sitting washer on collision and scores a real knock-in for the owner team', async () => {
    const holeEvents: Array<{
      side: BoardSide;
      hole: 1 | 3 | 5;
      team: TeamId;
      washerId: number;
    }> = [];

    const pw = new PhysicsWorld({
      onHoleDrop: (side, hole, team, washer) => {
        holeEvents.push({ side, hole, team, washerId: washer.id });
      },
    });
    await pw.init(southMesh, northMesh);

    // 1. Blue's washer lands & settles on top of the royal-blue carpet just in front of Hole 3!
    const sittingBlue = pw.spawnThrowWasher(
      'blue',
      'south',
      { aimNormalized: 0, powerNormalized: 0.52, flatnessNormalized: 0, arc: 'high' },
      new THREE.Group(),
      { turnHalf: 1, throwSlot: 0 },
    );
    stepUntilSettled(pw, sittingBlue);

    // Move sitting Blue washer gently onto the front rim apron of Hole 3 (still on deck, 0 pts) and sleep it,
    // mimicking a washer that settled 6.8 cm short of Hole 3 center (1 cm from the lip) earlier in the half-round!
    const hole3Pos = getBoardHoleWorldPositions('north').find((h) => h.value === 3)!;
    sittingBlue.rigidBody.setTranslation(
      { x: 0, y: BOARD_HEIGHT + 0.003, z: hole3Pos.z + 0.068 },
      true,
    );
    sittingBlue.rigidBody.setRotation({ x: 0, y: 0, z: 0, w: 1 }, true);
    sittingBlue.rigidBody.setLinvel({ x: 0, y: 0, z: 0 }, true);
    sittingBlue.rigidBody.setAngvel({ x: 0, y: 0, z: 0 }, true);
    sittingBlue.settled = true;
    sittingBlue.age = 8.5; // Verify old age (> 5s) does NOT cause instant re-sleep on knock-in!
    sittingBlue.rigidBody.sleep();

    expect(sittingBlue.rigidBody.isSleeping()).toBe(true);
    expect(pw.detectHoleForWasher(sittingBlue)).toBe(0);
    expect(pw.getLiveBoardScores()).toEqual({ half1: [0], half2: [] });

    // 2. Red throws a Low Skid slider straight across the carpet into sitting Blue washer!
    const redStriker = pw.spawnThrowWasher(
      'red',
      'south',
      { aimNormalized: 0, powerNormalized: 0.38, flatnessNormalized: 0, arc: 'low' },
      new THREE.Group(),
      { turnHalf: 2, throwSlot: 0 },
    );

    let blueWokeUp = false;
    for (let s = 0; s < 480 && !pw.areAllWashersSettled(); s++) {
      pw.step(1 / 60);
      if (!sittingBlue.settled || !sittingBlue.rigidBody.isSleeping()) {
        blueWokeUp = true;
      }
    }

    expect(blueWokeUp).toBe(true);
    expect(pw.detectHoleForWasher(sittingBlue)).toBe(3);
    expect(sittingBlue.latchedHole).toBe(3);

    // Verify onHoleDrop fired specifically for Blue's knocked-in washer with washer as 4th arg!
    const blueKnockInEvent = holeEvents.find((e) => e.washerId === sittingBlue.id);
    expect(blueKnockInEvent).toBeDefined();
    expect(blueKnockInEvent).toMatchObject({
      side: 'north',
      hole: 3,
      team: 'blue',
      washerId: sittingBlue.id,
    });

    // Live board scores reflect Blue's knock-in +3 immediately!
    const liveScores = pw.getLiveBoardScores();
    expect(liveScores.half1[0]).toBe(3);
    expect(liveScores.half2.length).toBe(1);
    expect(redStriker.settled).toBe(true);
  }, 15000);

  it('proves Low Arc skids further horizontally while High Arc bounces higher on open carpet', async () => {
    const pw = new PhysicsWorld();
    await pw.init(southMesh, northMesh);
    const dummyScene = new THREE.Scene();

    // Slight aim offset (0.045) keeps both throws on solid open carpet between the center holes and side edge
    const runOpenCarpet = (arc: ThrowArc) => {
      pw.clearAllWashers(dummyScene);
      const w = pw.spawnThrowWasher(
        'blue',
        'south',
        { aimNormalized: 0.045, powerNormalized: 0.48, flatnessNormalized: 0, arc },
        new THREE.Group(),
      );
      const { maxPostImpactY, firstImpactPos } = stepUntilSettled(pw, w);
      const finalPos = w.rigidBody.translation();
      expect(firstImpactPos).not.toBeNull();
      const hopCm = (maxPostImpactY - BOARD_HEIGHT) * 100;
      const skidCm = (firstImpactPos!.z - finalPos.z) * 100;
      return { hopCm, skidCm, finalY: finalPos.y };
    };

    const lowMetrics = runOpenCarpet('low');
    const midMetrics = runOpenCarpet('mid');
    const highMetrics = runOpenCarpet('high');

    // Low Skid slides dramatically further horizontally across the blue carpet than High Lob!
    expect(lowMetrics.skidCm).toBeGreaterThan(highMetrics.skidCm + 20);
    expect(lowMetrics.skidCm).toBeGreaterThan(midMetrics.skidCm);

    // High Lob bounces noticeably higher vertically than Low Skid (and Classic Mid)!
    expect(highMetrics.hopCm).toBeGreaterThan(lowMetrics.hopCm + 6);
    expect(highMetrics.hopCm).toBeGreaterThan(midMetrics.hopCm + 3);
  }, 15000);

  it('sinks Holes 1, 3, and 5 cleanly with calibrated getHolePowerTargets for low, mid, and high arcs on both boards', async () => {
    const pw = new PhysicsWorld();
    await pw.init(southMesh, northMesh);
    const dummyScene = new THREE.Scene();

    const summary: Array<{
      side: BoardSide;
      arc: ThrowArc;
      targetHole: 1 | 3 | 5;
      power: number;
      scored: HoleValue;
    }> = [];

    for (const arc of ['low', 'mid', 'high'] as ThrowArc[]) {
      const targets = PhysicsWorld.getHolePowerTargets(arc);
      expect(targets).toEqual(getHolePowerTargets(arc));
      expect(targets[1]).toBeLessThan(targets[3]);
      expect(targets[3]).toBeLessThan(targets[5]);

      for (const side of ['south', 'north'] as BoardSide[]) {
        for (const hole of [1, 3, 5] as const) {
          pw.clearAllWashers(dummyScene);
          const w = pw.spawnThrowWasher(
            'blue',
            side,
            {
              aimNormalized: 0,
              powerNormalized: targets[hole],
              flatnessNormalized: 0,
              arc,
            },
            new THREE.Group(),
          );
          stepUntilSettled(pw, w);
          const scored = pw.detectHoleForWasher(w);
          summary.push({ side, arc, targetHole: hole, power: targets[hole], scored });

          expect(scored, `${side} ${arc} hole ${hole} @ p=${targets[hole]}`).toBe(hole);
          expect(w.rigidBody.translation().y).toBeLessThan(BOARD_HEIGHT - DECK_THICKNESS);
        }
      }
    }

    expect(summary.length).toBe(18);
  }, 15000);

  it('produces lively edge bounces & realistic edge-curl rolls without rocket launches', async () => {
    const pw = new PhysicsWorld();
    await pw.init(southMesh, northMesh);
    const dummyScene = new THREE.Scene();

    const q = new THREE.Quaternion();
    const up = new THREE.Vector3();
    let sawEdgeCurlRoll = false;

    for (const arc of ['low', 'mid', 'high'] as ThrowArc[]) {
      for (const flat of [0.25, 0.55, 0.7, -0.85]) {
        pw.clearAllWashers(dummyScene);
        const w = pw.spawnThrowWasher(
          'blue',
          'south',
          { aimNormalized: 0, powerNormalized: 0.5, flatnessNormalized: flat, arc },
          new THREE.Group(),
        );
        let maxPostImpactY = BOARD_HEIGHT;
        let edgeRollMeters = 0;
        let prevX = 0;
        let prevZ = 0;
        let hasPrev = false;

        for (let s = 0; s < 420 && !w.settled; s++) {
          pw.step(1 / 60);
          if (w.hasImpacted) {
            const tr = w.rigidBody.translation();
            const rr = w.rigidBody.rotation();
            maxPostImpactY = Math.max(maxPostImpactY, tr.y);
            q.set(rr.x, rr.y, rr.z, rr.w);
            up.set(0, 1, 0).applyQuaternion(q);
            if (Math.abs(up.y) < 0.65 && tr.y >= BOARD_HEIGHT - 0.01 && hasPrev) {
              edgeRollMeters += Math.hypot(tr.x - prevX, tr.z - prevZ);
            }
            prevX = tr.x;
            prevZ = tr.z;
            hasPrev = true;
          }
        }

        if (edgeRollMeters >= 0.14) {
          sawEdgeCurlRoll = true;
        }

        const t = w.rigidBody.translation();
        const maxHopCm = (maxPostImpactY - BOARD_HEIGHT) * 100;
        // Energy-conserving check: lively bounce stays strictly below 35 cm (no rocket bounces!)
        expect(maxHopCm, `${arc} flat=${flat} hop`).toBeLessThan(35);
        // Realistic lateral scatter stays controlled (< 1.1 m even on worst 28-deg clunker!)
        expect(Math.abs(t.x), `${arc} flat=${flat} scatter`).toBeLessThan(1.1);
      }
    }

    // Confirm lively carpet physics genuinely allows tilted washers to carve curving edge-rolls!
    expect(sawEdgeCurlRoll).toBe(true);
  }, 15000);

  it('AI player selects valid arcs and calibrated bounded inputs across difficulties', () => {
    const seenArcs = new Set<ThrowArc>();
    for (let i = 0; i < 60; i++) {
      const t = computeAiThrow({
        difficulty: i % 3 === 0 ? 'chill' : i % 3 === 1 ? 'pro' : 'legend',
        myScore: (i * 3) % 20,
        myThrowsSoFar: i % 4 === 0 ? [3, 3] : [0],
        opponentThrowsThisHalf: [5, 0, 0],
        opponentPendingDoReMi: i % 7 === 0,
      });
      expect(t.arc).toBeDefined();
      seenArcs.add(t.arc!);
      expect(t.aimNormalized).toBeGreaterThanOrEqual(-0.95);
      expect(t.aimNormalized).toBeLessThanOrEqual(0.95);
      expect(t.powerNormalized).toBeGreaterThanOrEqual(0.08);
      expect(t.powerNormalized).toBeLessThanOrEqual(0.96);
      expect(t.flatnessNormalized).toBeGreaterThanOrEqual(-0.95);
      expect(t.flatnessNormalized).toBeLessThanOrEqual(0.95);
    }
    expect(seenArcs.has('low')).toBe(true);
    expect(seenArcs.has('mid')).toBe(true);
    expect(seenArcs.has('high')).toBe(true);
  });
});
