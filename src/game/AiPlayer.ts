import { getHolePowerTargets } from '../physics/PhysicsWorld';
import type { AiDifficulty, HoleValue, ThrowArc, ThrowInput } from './types';

/**
 * Calibrated ideal power values for each hole with a dead-flat Classic ('mid') throw.
 * Matches PhysicsWorld.getHolePowerTargets('mid') calibration!
 */
export const HOLE_TARGET_POWER: Record<1 | 3 | 5, number> = getHolePowerTargets('mid');

function gaussianRandom(): number {
  let u = 0;
  let v = 0;
  while (u === 0) u = Math.random();
  while (v === 0) v = Math.random();
  return Math.sqrt(-2.0 * Math.log(u)) * Math.cos(2.0 * Math.PI * v);
}

/**
 * Strategic HolyBoard AI:
 * - Understands exact-21 without busting
 * - Tries to match a Do-Re-Mi when facing an opponent's pending Do-Re-Mi!
 * - Attempts to cancel big opponent holes when throwing second
 * - Selects tactical shot arcs ('low' skid, 'mid' classic, 'high' lob) matched to hole & board state!
 */
export function computeAiThrow(params: {
  difficulty: AiDifficulty;
  myScore: number;
  myThrowsSoFar: HoleValue[];
  opponentThrowsThisHalf: HoleValue[];
  opponentPendingDoReMi: boolean;
}): ThrowInput {
  const {
    difficulty,
    myScore,
    myThrowsSoFar,
    opponentThrowsThisHalf,
    opponentPendingDoReMi,
  } = params;

  const targetHole = chooseTargetHole({
    myScore,
    myThrowsSoFar,
    opponentThrowsThisHalf,
    opponentPendingDoReMi,
  });

  const arc = chooseThrowArc({
    difficulty,
    targetHole,
    myThrowsSoFar,
    opponentThrowsThisHalf,
    opponentPendingDoReMi,
  });

  const powerTargets = getHolePowerTargets(arc);

  // Noise sigma by difficulty
  const spread =
    difficulty === 'chill'
      ? { aim: 0.24, power: 0.088, flat: 0.34 }
      : difficulty === 'pro'
        ? { aim: 0.115, power: 0.048, flat: 0.16 }
        : { aim: 0.055, power: 0.024, flat: 0.08 };

  const aimNormalized = clamp(gaussianRandom() * spread.aim, -0.95, 0.95);
  const powerNormalized = clamp(
    powerTargets[targetHole] + gaussianRandom() * spread.power,
    0.08,
    0.96,
  );
  const flatnessNormalized = clamp(gaussianRandom() * spread.flat, -0.95, 0.95);

  return { aimNormalized, powerNormalized, flatnessNormalized, arc };
}

function chooseThrowArc(params: {
  difficulty: AiDifficulty;
  targetHole: 1 | 3 | 5;
  myThrowsSoFar: HoleValue[];
  opponentThrowsThisHalf: HoleValue[];
  opponentPendingDoReMi: boolean;
}): ThrowArc {
  const { difficulty, targetHole, myThrowsSoFar, opponentThrowsThisHalf, opponentPendingDoReMi } =
    params;

  // Board traffic: sitting missed washers from earlier throws make High Lob great for clearing blockers,
  // or Low Skid great for trying a sneaky knock-in on Holes 1/3!
  const sittingWashers =
    myThrowsSoFar.filter((v) => v === 0).length +
    opponentThrowsThisHalf.filter((v) => v === 0).length;

  const r = Math.random();

  // High-stakes Do-Re-Mi clutch shot for Pro/Legend: pick the cleanest, highest-percentage arc!
  const isDoReMiClutch =
    opponentPendingDoReMi ||
    (myThrowsSoFar.length === 2 && myThrowsSoFar[0] > 0 && myThrowsSoFar[1] > 0);
  if (isDoReMiClutch && difficulty !== 'chill') {
    if (targetHole === 5) return r < 0.72 ? 'high' : 'mid';
    if (targetHole === 1) return r < 0.55 ? 'high' : 'mid';
    return r < 0.5 ? 'low' : 'mid';
  }

  if (targetHole === 5) {
    // High Lob rainbow drops cleanly over blockers right into the back 5-pt hole!
    if (sittingWashers > 0) return r < 0.68 ? 'high' : r < 0.9 ? 'mid' : 'low';
    return r < 0.52 ? 'high' : r < 0.82 ? 'mid' : 'low';
  }

  if (targetHole === 3) {
    // Low Skid thrives on Hole 3 (wide carpet-slide sweet spot + knock-in threat!) alongside Classic!
    if (sittingWashers > 0 && r < 0.42) return 'low';
    return r < 0.46 ? 'mid' : r < 0.8 ? 'low' : 'high';
  }

  // Hole 1: Classic balanced toss, Low Skid slider, or soft High drop
  return r < 0.45 ? 'mid' : r < 0.78 ? 'low' : 'high';
}

function chooseTargetHole(params: {
  myScore: number;
  myThrowsSoFar: HoleValue[];
  opponentThrowsThisHalf: HoleValue[];
  opponentPendingDoReMi: boolean;
}): 1 | 3 | 5 {
  const { myScore, myThrowsSoFar, opponentThrowsThisHalf, opponentPendingDoReMi } = params;

  // 1. Emergency Do-Re-Mi survival! Try to complete 1-3-5 or triple!
  if (opponentPendingDoReMi) {
    const made = myThrowsSoFar.filter((v): v is 1 | 3 | 5 => v > 0);
    if (made.length === 0) return 3;
    if (made.length === 1) return made[0]; // go for triple or straight
    if (made.length === 2) {
      if (made[0] === made[1]) return made[0]; // complete triple!
      const missing = ([1, 3, 5] as const).find((h) => !made.includes(h));
      if (missing) return missing; // complete 1-3-5 straight!
    }
  }

  // 2. Check if already on track for our OWN Do-Re-Mi on throw #3!
  if (myThrowsSoFar.length === 2 && myThrowsSoFar[0] > 0 && myThrowsSoFar[1] > 0) {
    if (myThrowsSoFar[0] === myThrowsSoFar[1]) {
      return myThrowsSoFar[0] as 1 | 3 | 5;
    }
    const missing = ([1, 3, 5] as const).find(
      (h) => h !== myThrowsSoFar[0] && h !== myThrowsSoFar[1],
    );
    if (missing) return missing;
  }

  // 3. Calculate points currently netted this turn so we don't accidentally bust over 21!
  const currentEarned = myThrowsSoFar.reduce<number>((sum, h) => sum + h, 0);
  const needed = 21 - (myScore + currentEarned);

  if (needed === 1 || needed === 2) return 1;
  if (needed === 3 || needed === 4) return 3;
  if (needed === 5) return 5;

  // 4. Throwing second & opponent sank a 5 -> try to cancel their 5!
  if (opponentThrowsThisHalf.includes(5) && !myThrowsSoFar.includes(5) && needed >= 5) {
    return 5;
  }

  // 5. General aggressive strategy: Hole 2 (3pt) is reliable bread-and-butter, Hole 3 (5pt) for big gains
  if (needed >= 8) {
    return Math.random() < 0.52 ? 5 : 3;
  }
  return Math.random() < 0.65 ? 3 : 1;
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}
