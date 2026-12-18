import type {
  AiDifficulty,
  BoardSide,
  HalfRoundResolution,
  HoleValue,
  TeamId,
  ThemeId,
  ThrowInput,
} from '../game/types';

export type OnlineFormat = '1v1' | '2v2';

export type SeatId = 'blue_south' | 'blue_north' | 'red_south' | 'red_north';

export const ALL_SEATS: readonly SeatId[] = [
  'blue_south',
  'blue_north',
  'red_south',
  'red_north',
] as const;

export const ALLOWED_EMOTES = ['🍺', '🔥', '🚫', '💀', '👏'] as const;
export type OnlineEmote = (typeof ALLOWED_EMOTES)[number];

export interface RoomPlayer {
  id: string;
  name: string;
  connected: boolean;
}

export interface SettledWasherSnapshot {
  id: string;
  team: TeamId;
  turnHalf: 1 | 2;
  throwSlot: 0 | 1 | 2;
  pos: [number, number, number];
  quat: [number, number, number, number];
  hole: HoleValue;
}

export interface RoomState {
  code: string;
  format: OnlineFormat;
  theme: ThemeId;
  aiDifficulty: AiDifficulty;
  hostId: string;
  phase: 'lobby' | 'playing' | 'tally' | 'victory';
  players: Record<string, RoomPlayer>;
  seats: Record<SeatId, string | null>;
  scores: Record<TeamId, number>;
  activeSide: BoardSide;
  firstTeamThisHalf: TeamId;
  activeTeam: TeamId;
  turnInHalf: 1 | 2;
  firstThrows: HoleValue[];
  secondThrows: HoleValue[];
  pendingDoReMiTeam: TeamId | null;
  nextFirstTeamAfterTally: TeamId;
  settledWashers: SettledWasherSnapshot[];
  lastResolution: HalfRoundResolution | null;
  tallyReadyIds: string[];
  matchId: number;
  turnSeq: number;
}

export interface WasherPoseFrame {
  id: string;
  p: [number, number, number];
  q: [number, number, number, number];
}

export type ThrowFxEvent =
  | {
      fx: 'impact';
      kind: 'wood' | 'carpet' | 'ground' | 'washer' | 'hole';
      intensity: number;
      pos?: [number, number, number];
      inCup?: boolean;
    }
  | {
      fx: 'hole_drop';
      boardSide: BoardSide;
      holeVal: 1 | 3 | 5;
      team: TeamId;
      isKnockIn: boolean;
      isCancel: boolean;
      pos: [number, number, number];
    }
  | {
      fx: 'flatness_callout';
      quality: 'perfect' | 'clean' | 'wobble';
    }
  | {
      fx: 'doremi_closeup';
      holePos: [number, number, number];
      washerPos: [number, number, number];
    };

export type ClientMessage =
  | {
      type: 'hello';
      clientId: string;
      name: string;
      create?: boolean;
      format?: OnlineFormat;
      theme?: ThemeId;
      aiDifficulty?: AiDifficulty;
    }
  | { type: 'set_name'; name: string }
  | { type: 'set_format'; format: OnlineFormat }
  | { type: 'set_theme'; theme: ThemeId }
  | { type: 'set_difficulty'; difficulty: AiDifficulty }
  | { type: 'claim_seat'; seat: SeatId | TeamId }
  | { type: 'start_match' }
  | {
      type: 'throw_launch';
      turnSeq: number;
      washerId: string;
      team: TeamId;
      side: BoardSide;
      turnHalf: 1 | 2;
      throwSlot: 0 | 1 | 2;
      input: ThrowInput;
      startPos: [number, number, number];
      startQuat: [number, number, number, number];
    }
  | {
      type: 'washer_frames';
      turnSeq: number;
      activeId: string;
      washers: WasherPoseFrame[];
    }
  | {
      type: 'throw_fx';
      turnSeq: number;
      event: ThrowFxEvent;
    }
  | {
      type: 'throw_complete';
      turnSeq: number;
      scoredHole: HoleValue;
      firstThrows: HoleValue[];
      secondThrows: HoleValue[];
      settledWashers: SettledWasherSnapshot[];
      wasCancel: boolean;
      onDeck: boolean;
    }
  | { type: 'tally_ready' }
  | { type: 'rematch' }
  | { type: 'return_lobby' }
  | { type: 'emote'; emoji: OnlineEmote }
  | { type: 'ping'; t: number };

export interface CellyBroadcast {
  team: TeamId;
  side: BoardSide;
  isCancel: boolean;
}

export type ServerMessage =
  | { type: 'state'; room: RoomState }
  | { type: 'error'; message: string }
  | {
      type: 'throw_launch';
      turnSeq: number;
      washerId: string;
      team: TeamId;
      side: BoardSide;
      turnHalf: 1 | 2;
      throwSlot: 0 | 1 | 2;
      input: ThrowInput;
      startPos: [number, number, number];
      startQuat: [number, number, number, number];
    }
  | {
      type: 'washer_frames';
      turnSeq: number;
      activeId: string;
      washers: WasherPoseFrame[];
    }
  | {
      type: 'throw_fx';
      turnSeq: number;
      event: ThrowFxEvent;
    }
  | {
      type: 'throw_resolved';
      turnSeq: number;
      throwerTeam: TeamId;
      throwerSide: BoardSide;
      scoredHole: HoleValue;
      wasCancel: boolean;
      onDeck: boolean;
      celly?: CellyBroadcast;
      room: RoomState;
    }
  | {
      type: 'emote';
      fromId: string;
      fromName: string;
      team: TeamId | null;
      emoji: OnlineEmote;
    }
  | { type: 'pong'; t: number };

export function getSeatId(team: TeamId, side: BoardSide): SeatId {
  return `${team}_${side}` as SeatId;
}

export function seatToTeam(seat: SeatId): TeamId {
  return seat.startsWith('blue') ? 'blue' : 'red';
}

export function seatToSide(seat: SeatId): BoardSide {
  return seat.endsWith('south') ? 'south' : 'north';
}

export function getPlayerTeam(room: RoomState, playerId: string): TeamId | null {
  for (const seat of ALL_SEATS) {
    if (room.seats[seat] === playerId) return seatToTeam(seat);
  }
  return null;
}

export function getActiveSeatOwner(room: RoomState): string | null {
  const seat = getSeatId(room.activeTeam, room.activeSide);
  return room.seats[seat];
}

export function getSeatDisplayName(room: RoomState, seat: SeatId): string {
  const pid = room.seats[seat];
  if (pid && room.players[pid]) {
    return room.players[pid].name;
  }
  const teamLabel = seatToTeam(seat) === 'blue' ? 'Blue' : 'Red';
  return `${teamLabel} AI`;
}

export function sanitizeRoomCode(raw: string): string {
  return raw
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 6);
}

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function generateRoomCode(): string {
  let out = '';
  const bytes = new Uint8Array(4);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
    for (let i = 0; i < 4; i++) {
      out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
    }
  } else {
    for (let i = 0; i < 4; i++) {
      out += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
    }
  }
  return out;
}

export function sanitizePlayerName(raw: string, fallback = 'Player'): string {
  const cleaned = raw.replace(/\s+/g, ' ').trim().slice(0, 16);
  return cleaned || fallback;
}
