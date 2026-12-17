export const BOARD_WIDTH = 0.44;
export const BOARD_LENGTH = 1.24;
export const BOARD_HEIGHT = 0.115;
export const DECK_THICKNESS = 0.022;
export const WALL_THICKNESS = 0.022;

/** Front-edge to front-edge gap between the two boards (meters). */
export const THROW_GAP = 3.8;

/** Z coordinate of the front edge of each board (facing the middle of the court). */
export const SOUTH_FRONT_Z = THROW_GAP / 2; // +1.90
export const NORTH_FRONT_Z = -THROW_GAP / 2; // -1.90

/** Center Z of each board. */
export const SOUTH_BOARD_Z = SOUTH_FRONT_Z + BOARD_LENGTH / 2; // +2.52
export const NORTH_BOARD_Z = NORTH_FRONT_Z - BOARD_LENGTH / 2; // -2.52

/** Distance between adjacent hole centers along board length. */
export const HOLE_SPACING = 0.35;

/** Circular hole cutout radius (meters). */
export const HOLE_RADIUS = 0.058;

/**
 * Authentic flat machined/powder-coated steel washer dimensions (12.8:1 aspect ratio, ~0.22" thick):
 * Matches ASME 1" USS flat washer proportions scaled harmoniously with the 4.5" board holes.
 */
export const WASHER_OUTER_RADIUS = 0.036; // 72 mm OD
export const WASHER_INNER_RADIUS = 0.0145; // 29 mm ID (real 2.5 : 1.0 bore ratio)
export const WASHER_HEIGHT = 0.0056; // 5.6 mm (~0.22", realistic flat steel washer — NOT a fat donut!)
export const WASHER_MASS = 0.078; // 78 g (~2.75 oz heavy steel)

/** Local Z offsets of the 3 holes relative to a board's center, ordered [1pt, 3pt, 5pt] for a throw arriving from the front edge. */
export function getBoardHoleWorldPositions(boardSide: 'south' | 'north'): Array<{ value: 1 | 3 | 5; x: number; z: number }> {
  if (boardSide === 'north') {
    // Throw arrives heading in -Z direction: nearest hole is closest to z = -1.90
    return [
      { value: 1, x: 0, z: NORTH_BOARD_Z + HOLE_SPACING }, // -2.17
      { value: 3, x: 0, z: NORTH_BOARD_Z },                // -2.52
      { value: 5, x: 0, z: NORTH_BOARD_Z - HOLE_SPACING }, // -2.87
    ];
  }
  // South board: throw arrives heading in +Z direction: nearest hole is closest to z = +1.90
  return [
    { value: 1, x: 0, z: SOUTH_BOARD_Z - HOLE_SPACING }, // +2.17
    { value: 3, x: 0, z: SOUTH_BOARD_Z },                // +2.52
    { value: 5, x: 0, z: SOUTH_BOARD_Z + HOLE_SPACING }, // +2.87
  ];
}

/** Thrower release geometry relative to the throwing side's front board edge. */
export const RELEASE_HEIGHT = 1.24;
export const RELEASE_SIDE_OFFSET = 0.14; // right-handed slight offset
export const RELEASE_FORWARD_INSET = 0.08; // behind front edge so toes stay behind board line
export const THROW_GRAVITY = 9.81;

/** Max horizontal aim sweep angle (radians) from dead-center. */
export const MAX_AIM_ANGLE_RAD = (13.5 * Math.PI) / 180;

/** Max flatness wobble tilt (degrees). */
export const MAX_FLATNESS_TILT_DEG = 32;

/** Launch elevation angles (degrees) for Low Skid, Classic, and High Lob shot arcs. */
export const ARC_ELEVATION_DEG = {
  low: 15,
  mid: 24,
  high: 38,
} as const;

export const TEAM_COLORS = {
  blue: {
    name: 'Blue Crew',
    primary: '#3ec6ff',
    hex: 0x3ec6ff,
    accent: '#0e74bc',
    shirt: 0x1e64b4,
    cap: 0x3ec6ff,
  },
  red: {
    name: 'Red Squad',
    primary: '#ff5d47',
    hex: 0xff5d47,
    accent: '#b82c1d',
    shirt: 0xc93a2b,
    cap: 0xff6b52,
  },
} as const;
