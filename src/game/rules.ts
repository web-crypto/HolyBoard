import type {
  DoReMiResult,
  HalfRoundResolution,
  HoleBreakdown,
  HoleValue,
  ScoreUpdate,
  TeamId,
} from './types';

export const TARGET_SCORE = 21;
export const HOLE_VALUES: ReadonlyArray<1 | 3 | 5> = [1, 3, 5];

export function otherTeam(team: TeamId): TeamId {
  return team === 'blue' ? 'red' : 'blue';
}

/**
 * Returns true if the second thrower landing in `hole` cancels an uncancelled
 * washer that the first thrower already placed in that exact same hole.
 */
export function doesThrowCancelOpponent(
  firstThrows: ReadonlyArray<HoleValue>,
  secondThrowsBefore: ReadonlyArray<HoleValue>,
  hole: HoleValue,
): boolean {
  if (hole === 0) return false;
  const oppCount = firstThrows.filter((v) => v === hole).length;
  if (oppCount === 0) return false;
  const myPriorCount = secondThrowsBefore.filter((v) => v === hole).length;
  return myPriorCount < oppCount;
}

/**
 * Computes per-throw cancellation flags (1-for-1 in matching holes only) so the live
 * scoreboard dots can cross out cancelled washers immediately as Turn 2 unfolds.
 */
export function computeCancelledThrowIndices(
  blueThrows: ReadonlyArray<HoleValue>,
  redThrows: ReadonlyArray<HoleValue>,
): { blueCancelled: boolean[]; redCancelled: boolean[] } {
  const blueCancelled = blueThrows.map(() => false);
  const redCancelled = redThrows.map(() => false);

  for (const hole of HOLE_VALUES) {
    const blueIdxs: number[] = [];
    const redIdxs: number[] = [];
    blueThrows.forEach((v, i) => {
      if (v === hole) blueIdxs.push(i);
    });
    redThrows.forEach((v, i) => {
      if (v === hole) redIdxs.push(i);
    });
    const pairs = Math.min(blueIdxs.length, redIdxs.length);
    for (let k = 0; k < pairs; k++) {
      blueCancelled[blueIdxs[k]] = true;
      redCancelled[redIdxs[k]] = true;
    }
  }

  return { blueCancelled, redCancelled };
}

/**
 * Checks whether 3 throws in a single turn constitute a "Do-Re-Mi":
 * - Straight: one washer in each hole (1, 3, 5) in any order
 * - Triple: all three washers in the exact same hole (1-1-1, 3-3-3, or 5-5-5)
 */
export function detectDoReMi(throws: ReadonlyArray<HoleValue>): DoReMiResult {
  if (throws.length !== 3) {
    return { achieved: false, kind: 'none', label: '' };
  }
  const [a, b, c] = throws;
  if (a === 0 || b === 0 || c === 0) {
    return { achieved: false, kind: 'none', label: '' };
  }

  if (a === b && b === c) {
    return {
      achieved: true,
      kind: 'triple',
      label: `DO-RE-MI! TRIPLE ${a}s!`,
    };
  }

  const unique = new Set([a, b, c]);
  if (unique.has(1) && unique.has(3) && unique.has(5)) {
    return {
      achieved: true,
      kind: 'straight',
      label: 'DO-RE-MI! 1-3-5 SWEEP!',
    };
  }

  return { achieved: false, kind: 'none', label: '' };
}

/**
 * Applies HolyBoard's 21-on-the-dot bounce-back rule:
 * Going over 21 deducts the exact overflow from 21.
 * Example: 19 + 5 = 24 -> 3 over -> 21 - 3 = 18.
 */
export function applyScoreDelta(before: number, earned: number): ScoreUpdate {
  const raw = before + earned;
  if (raw === TARGET_SCORE) {
    return {
      before,
      earned,
      after: TARGET_SCORE,
      busted: false,
      bustOver: 0,
      hit21: true,
    };
  }
  if (raw > TARGET_SCORE) {
    const bustOver = raw - TARGET_SCORE;
    const after = Math.max(0, TARGET_SCORE - bustOver);
    return {
      before,
      earned,
      after,
      busted: true,
      bustOver,
      hit21: false,
    };
  }
  return {
    before,
    earned,
    after: raw,
    busted: false,
    bustOver: 0,
    hit21: false,
  };
}

/**
 * Resolves a full half-round (both opponents throwing from the same side):
 * 1. Do-Re-Mi can ONLY be cancelled by another Do-Re-Mi from the opponent.
 *    - If only one team hits Do-Re-Mi -> that team wins immediately.
 *    - If BOTH teams hit Do-Re-Mi -> Do-Re-Mi walk-off is cancelled and standard
 *      same-hole cancellation applies to the points.
 * 2. Same-hole cancellation only:
 *    - Hole 1 only cancels Hole 1, Hole 3 only cancels Hole 3, Hole 5 only cancels Hole 5.
 *    - Example: Blue (1 + 5 = 6) vs Red (3 + 3 = 6) -> no cancellation, BOTH score +6.
 * 3. Scores apply with exact-21 bounce-back bust.
 * 4. If both teams reach exactly 21 on the same half-round -> Sudden Death tie-break
 *    (both drop back to 18 and play on!).
 */
export function resolveHalfRound(params: {
  firstTeam: TeamId;
  firstThrows: ReadonlyArray<HoleValue>;
  secondThrows: ReadonlyArray<HoleValue>;
  scores: Record<TeamId, number>;
}): HalfRoundResolution {
  const { firstTeam, firstThrows, secondThrows, scores } = params;
  const secondTeam = otherTeam(firstTeam);

  const blueThrows: HoleValue[] =
    firstTeam === 'blue' ? [...firstThrows] : [...secondThrows];
  const redThrows: HoleValue[] =
    firstTeam === 'red' ? [...firstThrows] : [...secondThrows];

  const firstDoReMi = detectDoReMi(firstThrows);
  const secondDoReMi = detectDoReMi(secondThrows);

  // Per-hole cancellation (computed always so UI can show breakdown cleanly)
  const holes: HoleBreakdown[] = HOLE_VALUES.map((hole) => {
    const blueCount = blueThrows.filter((v) => v === hole).length;
    const redCount = redThrows.filter((v) => v === hole).length;
    const cancelled = Math.min(blueCount, redCount);
    return {
      hole,
      blueCount,
      redCount,
      cancelled,
      blueNetPoints: (blueCount - cancelled) * hole,
      redNetPoints: (redCount - cancelled) * hole,
    };
  });

  const blueRoundPoints = holes.reduce((acc, h) => acc + h.blueNetPoints, 0);
  const redRoundPoints = holes.reduce((acc, h) => acc + h.redNetPoints, 0);

  // Uncancelled Do-Re-Mi check
  if (firstDoReMi.achieved && !secondDoReMi.achieved) {
    return {
      firstTeam,
      secondTeam,
      blueThrows,
      redThrows,
      firstDoReMi,
      secondDoReMi,
      doReMiCancelled: false,
      holes,
      blueRoundPoints,
      redRoundPoints,
      blueScore: {
        before: scores.blue,
        earned: 0,
        after: firstTeam === 'blue' ? TARGET_SCORE : scores.blue,
        busted: false,
        bustOver: 0,
        hit21: firstTeam === 'blue',
      },
      redScore: {
        before: scores.red,
        earned: 0,
        after: firstTeam === 'red' ? TARGET_SCORE : scores.red,
        busted: false,
        bustOver: 0,
        hit21: firstTeam === 'red',
      },
      winner: firstTeam,
      winReason: 'do-re-mi',
      overtimeTie: false,
      nextFirstTeam: firstTeam,
    };
  }

  if (!firstDoReMi.achieved && secondDoReMi.achieved) {
    return {
      firstTeam,
      secondTeam,
      blueThrows,
      redThrows,
      firstDoReMi,
      secondDoReMi,
      doReMiCancelled: false,
      holes,
      blueRoundPoints,
      redRoundPoints,
      blueScore: {
        before: scores.blue,
        earned: 0,
        after: secondTeam === 'blue' ? TARGET_SCORE : scores.blue,
        busted: false,
        bustOver: 0,
        hit21: secondTeam === 'blue',
      },
      redScore: {
        before: scores.red,
        earned: 0,
        after: secondTeam === 'red' ? TARGET_SCORE : scores.red,
        busted: false,
        bustOver: 0,
        hit21: secondTeam === 'red',
      },
      winner: secondTeam,
      winReason: 'do-re-mi',
      overtimeTie: false,
      nextFirstTeam: secondTeam,
    };
  }

  const doReMiCancelled = firstDoReMi.achieved && secondDoReMi.achieved;

  let blueScore = applyScoreDelta(scores.blue, blueRoundPoints);
  let redScore = applyScoreDelta(scores.red, redRoundPoints);

  let winner: TeamId | null = null;
  let winReason: 'none' | 'do-re-mi' | '21-exact' = 'none';
  let overtimeTie = false;

  if (blueScore.hit21 && redScore.hit21) {
    // Rare simultaneous 21-21 -> Sudden Death back at 18!
    overtimeTie = true;
    blueScore = { ...blueScore, after: 18, hit21: false };
    redScore = { ...redScore, after: 18, hit21: false };
  } else if (blueScore.hit21) {
    winner = 'blue';
    winReason = '21-exact';
  } else if (redScore.hit21) {
    winner = 'red';
    winReason = '21-exact';
  }

  // Honors: whoever netted more points throws first on the next side
  let nextFirstTeam: TeamId = firstTeam;
  if (blueRoundPoints > redRoundPoints) {
    nextFirstTeam = 'blue';
  } else if (redRoundPoints > blueRoundPoints) {
    nextFirstTeam = 'red';
  }

  return {
    firstTeam,
    secondTeam,
    blueThrows,
    redThrows,
    firstDoReMi,
    secondDoReMi,
    doReMiCancelled,
    holes,
    blueRoundPoints,
    redRoundPoints,
    blueScore,
    redScore,
    winner,
    winReason,
    overtimeTie,
    nextFirstTeam,
  };
}
