import type { AiDifficulty, HoleValue, ThrowInput } from './types';

/**
 * Calibrated ideal power values for each hole with a dead-flat throw.
 * Matches PhysicsWorld.computeThrowKinematics calibration!
 */
export const HOLE_TARGET_POWER: Record<1 | 3 | 5, number> = {
  1: 0.31,
  3: 0.51,
  5: 0.69,
};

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

  // Noise sigma by difficulty
  const spread =
    difficulty === 'chill'
      ? { aim: 0.24, power: 0.095, flat: 0.34 }
      : difficulty === 'pro'
        ? { aim: 0.115, power: 0.052, flat: 0.16 }
        : { aim: 0.055, power: 0.026, flat: 0.08 };

  const aimNormalized = clamp(gaussianRandom() * spread.aim, -0.95, 0.95);
  const powerNormalized = clamp(
    HOLE_TARGET_POWER[targetHole] + gaussianRandom() * spread.power,
    0.08,
    0.96,
  );
  const flatnessNormalized = clamp(gaussianRandom() * spread.flat, -0.95, 0.95);

  return { aimNormalized, powerNormalized, flatnessNormalized };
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
