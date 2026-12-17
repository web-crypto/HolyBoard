export type TeamId = 'blue' | 'red';
export type BoardSide = 'south' | 'north';
export type HoleValue = 0 | 1 | 3 | 5;
export type GameMode = 'ai' | 'pvp' | 'online';
export type AiDifficulty = 'chill' | 'pro' | 'legend';
export type ThemeId = 'garage' | 'golden' | 'sunny' | 'night' | 'cottage';
export type GroundSurface = 'grass' | 'sand' | 'carpet';
export type ThrowArc = 'low' | 'mid' | 'high';

export interface DoReMiResult {
  achieved: boolean;
  kind: 'none' | 'straight' | 'triple';
  label: string;
}

export interface HoleBreakdown {
  hole: 1 | 3 | 5;
  blueCount: number;
  redCount: number;
  cancelled: number;
  blueNetPoints: number;
  redNetPoints: number;
}

export interface ScoreUpdate {
  before: number;
  earned: number;
  after: number;
  busted: boolean;
  bustOver: number;
  hit21: boolean;
}

export interface HalfRoundResolution {
  firstTeam: TeamId;
  secondTeam: TeamId;
  blueThrows: HoleValue[];
  redThrows: HoleValue[];
  firstDoReMi: DoReMiResult;
  secondDoReMi: DoReMiResult;
  doReMiCancelled: boolean;
  holes: HoleBreakdown[];
  blueRoundPoints: number;
  redRoundPoints: number;
  blueScore: ScoreUpdate;
  redScore: ScoreUpdate;
  winner: TeamId | null;
  winReason: 'none' | 'do-re-mi' | '21-exact';
  overtimeTie: boolean;
  nextFirstTeam: TeamId;
}

export interface PlayerNames {
  blueP1: string;
  blueP2: string;
  redP1: string;
  redP2: string;
}

export interface ThrowInput {
  /** -1 (full left) to +1 (full right) */
  aimNormalized: number;
  /** 0 (min power) to 1 (max power) */
  powerNormalized: number;
  /** -1 (tilted left) to +1 (tilted right), 0 = dead flat */
  flatnessNormalized: number;
  /** Optional shot arc ('low' = 15° skid, 'mid' = 24° classic, 'high' = 38° lob). Defaults to 'mid'. */
  arc?: ThrowArc;
}
