import { describe, expect, it } from 'vitest';
import {
  applyScoreDelta,
  computeCancelledThrowIndices,
  detectDoReMi,
  doesThrowCancelOpponent,
  resolveHalfRound,
} from './rules';

describe('HolyBoard Rules Engine', () => {
  it('detects straight 1-3-5 Do-Re-Mi in any order', () => {
    expect(detectDoReMi([1, 3, 5]).achieved).toBe(true);
    expect(detectDoReMi([5, 1, 3]).kind).toBe('straight');
    expect(detectDoReMi([3, 5, 0]).achieved).toBe(false);
  });

  it('detects triple same-hole Do-Re-Mi', () => {
    expect(detectDoReMi([1, 1, 1])).toMatchObject({ achieved: true, kind: 'triple' });
    expect(detectDoReMi([3, 3, 3])).toMatchObject({ achieved: true, kind: 'triple' });
    expect(detectDoReMi([5, 5, 5])).toMatchObject({ achieved: true, kind: 'triple' });
    expect(detectDoReMi([0, 0, 0]).achieved).toBe(false);
    expect(detectDoReMi([3, 3, 5]).achieved).toBe(false);
  });

  it('applies same-hole cancellation only (user example: 1+5=6 vs 3+3=6 both score 6)', () => {
    const res = resolveHalfRound({
      firstTeam: 'blue',
      firstThrows: [1, 5, 0],
      secondThrows: [3, 3, 0],
      scores: { blue: 4, red: 7 },
    });

    expect(res.blueRoundPoints).toBe(6);
    expect(res.redRoundPoints).toBe(6);
    expect(res.blueScore.after).toBe(10);
    expect(res.redScore.after).toBe(13);
    expect(res.winner).toBeNull();
  });

  it('cancels washers 1-for-1 in matching holes only', () => {
    const res = resolveHalfRound({
      firstTeam: 'blue',
      firstThrows: [3, 5, 5],
      secondThrows: [3, 3, 5],
      scores: { blue: 0, red: 0 },
    });

    // Hole 3: Blue 1 vs Red 2 -> Red +3
    // Hole 5: Blue 2 vs Red 1 -> Blue +5
    expect(res.blueRoundPoints).toBe(5);
    expect(res.redRoundPoints).toBe(3);
    expect(res.blueScore.after).toBe(5);
    expect(res.redScore.after).toBe(3);
    expect(res.nextFirstTeam).toBe('blue');
  });

  it('bounces back by exact overflow when going over 21', () => {
    // 19 + 5 = 24 -> 3 over -> 21 - 3 = 18
    expect(applyScoreDelta(19, 5)).toEqual({
      before: 19,
      earned: 5,
      after: 18,
      busted: true,
      bustOver: 3,
      hit21: false,
    });

    // 20 + 6 = 26 -> 5 over -> 21 - 5 = 16
    expect(applyScoreDelta(20, 6)).toMatchObject({
      after: 16,
      busted: true,
      bustOver: 5,
      hit21: false,
    });

    // 16 + 5 = 21 exact!
    expect(applyScoreDelta(16, 5)).toMatchObject({
      after: 21,
      busted: false,
      hit21: true,
    });
  });

  it('wins via Do-Re-Mi when opponent does NOT hit Do-Re-Mi (even if opponent matches a hole)', () => {
    // Blue gets 1-3-5 Do-Re-Mi; Red gets 1, 3, 0 (matches two holes, NOT a Do-Re-Mi)
    // Rule: You can ONLY cancel a Do-Re-Mi with another Do-Re-Mi!
    const res = resolveHalfRound({
      firstTeam: 'blue',
      firstThrows: [1, 3, 5],
      secondThrows: [1, 3, 0],
      scores: { blue: 0, red: 20 },
    });

    expect(res.winner).toBe('blue');
    expect(res.winReason).toBe('do-re-mi');
    expect(res.doReMiCancelled).toBe(false);
  });

  it('cancels Do-Re-Mi ONLY when opponent ALSO hits a Do-Re-Mi', () => {
    // Blue hits 1-3-5, Red answers with 5-5-5!
    const res = resolveHalfRound({
      firstTeam: 'blue',
      firstThrows: [1, 3, 5],
      secondThrows: [5, 5, 5],
      scores: { blue: 2, red: 2 },
    });

    expect(res.doReMiCancelled).toBe(true);
    expect(res.winner).toBeNull();
    // Normal same-hole cancellation applies after Do-Re-Mi cancels:
    // Hole 1: Blue +1, Hole 3: Blue +3, Hole 5: Blue 1 vs Red 3 -> Red +10
    expect(res.blueRoundPoints).toBe(4);
    expect(res.redRoundPoints).toBe(10);
    expect(res.blueScore.after).toBe(6);
    expect(res.redScore.after).toBe(12);
  });

  it('handles simultaneous exact 21 with overtime sudden death back at 18', () => {
    const res = resolveHalfRound({
      firstTeam: 'blue',
      firstThrows: [1, 5, 0], // +6 -> 21
      secondThrows: [3, 3, 0], // +6 -> 21
      scores: { blue: 15, red: 15 },
    });

    expect(res.overtimeTie).toBe(true);
    expect(res.winner).toBeNull();
    expect(res.blueScore.after).toBe(18);
    expect(res.redScore.after).toBe(18);
  });

  it('identifies live same-hole cancellations during Turn 2 accurately', () => {
    // Thrower 1 sank [3, 3, 1]
    expect(doesThrowCancelOpponent([3, 3, 1], [], 3)).toBe(true); // 1st 3 cancels
    expect(doesThrowCancelOpponent([3, 3, 1], [3], 3)).toBe(true); // 2nd 3 cancels
    expect(doesThrowCancelOpponent([3, 3, 1], [3, 3], 3)).toBe(false); // 3rd 3 scores +3!
    expect(doesThrowCancelOpponent([3, 3, 1], [], 5)).toBe(false); // Hole 5 didn't match
    expect(doesThrowCancelOpponent([3, 3, 1], [], 1)).toBe(true); // Hole 1 cancels
    expect(doesThrowCancelOpponent([3, 3, 1], [], 0)).toBe(false); // Miss never cancels
  });

  it('marks exact 1-for-1 cancelled throw dot indices across both teams', () => {
    const { blueCancelled, redCancelled } = computeCancelledThrowIndices([3, 5, 3], [3, 1, 5]);
    // Blue has two 3s & one 5; Red has one 3, one 1, one 5 -> first 3 and the 5 cancel!
    expect(blueCancelled).toEqual([true, true, false]);
    expect(redCancelled).toEqual([true, false, true]);
  });
});
