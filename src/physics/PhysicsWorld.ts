import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import {
  ARC_ELEVATION_DEG,
  BOARD_HEIGHT,
  BOARD_LENGTH,
  BOARD_WIDTH,
  DECK_THICKNESS,
  HOLE_RADIUS,
  HOLE_SPACING,
  MAX_AIM_ANGLE_RAD,
  MAX_FLATNESS_TILT_DEG,
  NORTH_BOARD_Z,
  NORTH_FRONT_Z,
  RELEASE_FORWARD_INSET,
  RELEASE_HEIGHT,
  RELEASE_SIDE_OFFSET,
  SOUTH_BOARD_Z,
  SOUTH_FRONT_Z,
  THROW_GRAVITY,
  WALL_THICKNESS,
  WASHER_HEIGHT,
  WASHER_INNER_RADIUS,
  WASHER_MASS,
  WASHER_OUTER_RADIUS,
  getBoardHoleWorldPositions,
} from '../game/constants';
import type {
  BoardSide,
  GroundSurface,
  HoleValue,
  TeamId,
  ThrowArc,
  ThrowInput,
} from '../game/types';
import type { RoomWallBounds } from '../scene/environments/types';
import type { SettledWasherSnapshot } from '../net/protocol';

export interface ActiveWasherBody {
  id: number;
  /** Optional stable network ID (e.g. "1-0", "2-1") for online multiplayer sync & knock-ins. */
  netId?: string;
  team: TeamId;
  rigidBody: RAPIER.RigidBody;
  collider: RAPIER.Collider;
  colliderHandle: number;
  mesh: THREE.Group;
  targetBoardSide: BoardSide;
  /** Initial flatness quality [0 = dead flat, 1 = max tilt]. */
  flatnessError: number;
  /** Signed flatness [-1..1]. */
  flatnessSigned: number;
  /** Shot trajectory arc used for this throw. */
  arc: ThrowArc;
  /** Optional half-round metadata for live knock-in score tracking. */
  turnHalf?: 1 | 2;
  throwSlot?: 0 | 1 | 2;
  /** Has made first contact with board or ground. */
  hasImpacted: boolean;
  /** Has applied subtle carpet-weave micro-variation on first deck hit. */
  hasDeckMicroPerturbed: boolean;
  /** Total time since spawned. */
  age: number;
  /** Time since spawned or last woken by a knock-in collision. */
  activeMotionAge: number;
  /** Accumulated calm time below speed threshold. */
  stillTime: number;
  settled: boolean;
  /** Permanently latched hole credit the instant center drops inside a hole opening. */
  latchedHole: HoleValue;
  /** Whether a hole-drop sound/flash/callback was already fired while falling in. */
  holeTriggered: HoleValue;
}

export type CollisionSoundKind = 'carpet' | 'wood' | 'washer' | 'ground' | 'hole';

export interface PhysicsCallbacks {
  onImpactSound?: (
    kind: CollisionSoundKind,
    intensity: number,
    worldPos?: [number, number, number],
    inCup?: boolean,
  ) => void;
  onHoleDrop?: (
    boardSide: BoardSide,
    holeValue: 1 | 3 | 5,
    team: TeamId,
    washer: ActiveWasherBody,
  ) => void;
}

/**
 * Empirically calibrated 240Hz Rapier3D power targets [0..1] for dead-flat throws
 * into Holes 1, 3, and 5 across all three shot arcs.
 */
const HOLE_POWER_TARGETS: Record<ThrowArc, Record<1 | 3 | 5, number>> = {
  low: { 1: 0.29, 3: 0.37, 5: 0.51 },
  mid: { 1: 0.32, 3: 0.49, 5: 0.81 },
  high: { 1: 0.43, 3: 0.63, 5: 0.8 },
};

/** Returns calibrated powerNormalized targets [0..1] for Holes 1, 3, and 5 for the given ThrowArc. */
export function getHolePowerTargets(arc: ThrowArc = 'mid'): Record<1 | 3 | 5, number> {
  const t = HOLE_POWER_TARGETS[arc] ?? HOLE_POWER_TARGETS.mid;
  return { 1: t[1], 3: t[3], 5: t[5] };
}

/**
 * Deterministic spatial carpet-weave micro-noise in [-1, 1] seeded from landing coordinates & throw id.
 * Gives off-flat bounces organic woven-carpet character without non-deterministic test flakiness.
 */
function carpetWeaveNoise(x: number, z: number, seed: number): [number, number, number, number] {
  const hash = (a: number, b: number, c: number): number => {
    const v = Math.sin(a * 127.1 + b * 311.7 + c * 74.7) * 43758.5453123;
    return (v - Math.floor(v)) * 2 - 1;
  };
  return [
    hash(x * 19.3, z * 23.7, seed * 1.13),
    hash(x * 31.1, z * 17.9, seed * 2.71 + 11.3),
    hash(x * 13.7, z * 29.3, seed * 3.89 + 23.7),
    hash(x * 27.9, z * 11.3, seed * 5.23 + 37.1),
  ];
}

/**
 * 240 Hz fixed physics timestep: accurately resolves the 3–5 ms double-impact
 * (leading rim strike -> opposite rim slap) of a 5.6 mm flat steel washer without tunneling.
 */
const FIXED_DT = 1 / 240;

/**
 * Exact hollow-annulus principal moments of inertia for a coated flat steel washer:
 *   Iy (spin axis)  = 0.5 * m * (Ro^2 + Ri^2)
 *   Ix = Iz (tilt)  = 0.25 * m * (Ro^2 + Ri^2) + m * h^2 / 12
 * Ratio (Iy - Ix) / Ix ≈ 0.985 drives authentic torque-free gyroscopic precession (~2 * omega_spin).
 */
const R2_SUM = WASHER_OUTER_RADIUS ** 2 + WASHER_INNER_RADIUS ** 2;
const WASHER_IY = 0.5 * WASHER_MASS * R2_SUM;
const WASHER_IX = 0.25 * WASHER_MASS * R2_SUM + (WASHER_MASS * WASHER_HEIGHT ** 2) / 12;
const GYRO_PRECESSION_RATIO = (WASHER_IY - WASHER_IX) / WASHER_IX;
const WASHER_BEVEL_RADIUS = 0.0008;

// Reusable scratch objects for zero-GC 240 Hz gyroscopic precession loop
const tmpQuat = new THREE.Quaternion();
const tmpInvQuat = new THREE.Quaternion();
const tmpOmega = new THREE.Vector3();
const tmpUp = new THREE.Vector3();

export class PhysicsWorld {
  private world!: RAPIER.World;
  private eventQueue!: RAPIER.EventQueue;
  private accumulator = 0;
  private nextWasherId = 1;

  private groundCollider!: RAPIER.Collider;
  private groundHandle = -1;
  private groundSurface: GroundSurface = 'grass';
  private roomWallBody: RAPIER.RigidBody | null = null;
  private roomWallHandles = new Set<number>();
  private deckHandles = new Set<number>();
  private woodHandles = new Set<number>();
  private cupHandles = new Set<number>();
  private groundContactIds = new Set<number>();
  private washerByCollider = new Map<number, ActiveWasherBody>();
  public washers: ActiveWasherBody[] = [];

  private callbacks: PhysicsCallbacks;

  public static getHolePowerTargets(arc: ThrowArc = 'mid'): Record<1 | 3 | 5, number> {
    return getHolePowerTargets(arc);
  }

  constructor(callbacks: PhysicsCallbacks = {}) {
    this.callbacks = callbacks;
  }

  async init(
    southBoardTrimesh: { vertices: Float32Array; indices: Uint32Array },
    northBoardTrimesh: { vertices: Float32Array; indices: Uint32Array },
  ): Promise<void> {
    await RAPIER.init();
    this.world = new RAPIER.World({ x: 0, y: -THROW_GRAVITY, z: 0 });
    this.world.timestep = FIXED_DT;

    // Millimeter-scale thin-disc precision settings (eliminates jitter & tunneling on 5.6 mm washers!)
    this.world.integrationParameters.numSolverIterations = 8;
    this.world.integrationParameters.numAdditionalFrictionIterations = 6;
    this.world.integrationParameters.maxCcdSubsteps = 6;
    this.world.integrationParameters.normalizedAllowedLinearError = 0.0003;
    this.world.integrationParameters.normalizedPredictionDistance = 0.002;

    this.eventQueue = new RAPIER.EventQueue(true);

    // 1. Ground plane (grass default; sand surface tunable via setGroundSurface)
    const groundBody = this.world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
    this.groundCollider = this.world.createCollider(
      RAPIER.ColliderDesc.cuboid(30, 0.25, 30)
        .setTranslation(0, -0.25, 0)
        .setFriction(0.92)
        .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Max)
        .setRestitution(0.08)
        .setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Min)
        .setActiveEvents(RAPIER.ActiveEvents.COLLISION_EVENTS),
      groundBody,
    );
    this.groundHandle = this.groundCollider.handle;

    // 2. Both HolyBoards with exact welded TriMesh decks (FIX_INTERNAL_EDGES prevents triangle seam snags!)
    // Mirror the south board 180° around Y using the canonical deck triangulation so south->north and north->south
    // throws experience 100% identical, fair contact geometry with zero side-swap bias!
    const canonicalDeck = northBoardTrimesh.vertices.length > 0 ? northBoardTrimesh : southBoardTrimesh;
    this.addBoardColliders(SOUTH_BOARD_Z, canonicalDeck, true);
    this.addBoardColliders(NORTH_BOARD_Z, canonicalDeck, false);
  }

  /** Adjusts ground bounce/friction across backyard lawn grass, lakeside beach sand, and indoor garage carpet! */
  public setGroundSurface(surface: GroundSurface): void {
    this.groundSurface = surface;
    if (!this.groundCollider) return;
    if (surface === 'sand') {
      this.groundCollider.setFriction(1.05);
      this.groundCollider.setRestitution(0.04);
    } else if (surface === 'carpet') {
      // Low-pile residential garage carpet over concrete slab: crisp short skid + concrete-under-rug bounce!
      this.groundCollider.setFriction(0.86);
      this.groundCollider.setRestitution(0.14);
    } else {
      this.groundCollider.setFriction(0.92);
      this.groundCollider.setRestitution(0.08);
    }
  }

  /**
   * Toggles 4 fixed interior room-wall colliders for enclosed indoor venues (e.g., The Man Cave garage)
   * so wild misses rebound off the drywall realistically instead of flying out of the room!
   * Pass null for open outdoor settings.
   */
  public setRoomWalls(bounds: RoomWallBounds | null): void {
    if (!this.world) return;
    if (this.roomWallBody) {
      this.world.removeRigidBody(this.roomWallBody);
      this.roomWallBody = null;
      this.roomWallHandles.clear();
    }
    if (!bounds) return;

    const wallThick = 0.2;
    const halfThick = wallThick / 2;
    const wallH = Math.max(2.6, bounds.ceilingY + 0.4);
    const halfH = wallH / 2;
    const centerX = (bounds.minX + bounds.maxX) / 2;
    const centerZ = (bounds.minZ + bounds.maxZ) / 2;
    const halfW = (bounds.maxX - bounds.minX) / 2 + wallThick;
    const halfD = (bounds.maxZ - bounds.minZ) / 2 + wallThick;

    const body = this.world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
    const specs: Array<[number, number, number, number, number, number]> = [
      // West wall (interior face at bounds.minX)
      [halfThick, halfH, halfD, bounds.minX - halfThick, halfH, centerZ],
      // East wall (interior face at bounds.maxX)
      [halfThick, halfH, halfD, bounds.maxX + halfThick, halfH, centerZ],
      // North wall (interior face at bounds.minZ)
      [halfW, halfH, halfThick, centerX, halfH, bounds.minZ - halfThick],
      // South wall (interior face at bounds.maxZ)
      [halfW, halfH, halfThick, centerX, halfH, bounds.maxZ + halfThick],
    ];

    for (const [hx, hy, hz, tx, ty, tz] of specs) {
      const col = this.world.createCollider(
        RAPIER.ColliderDesc.cuboid(hx, hy, hz)
          .setTranslation(tx, ty, tz)
          .setFriction(0.45)
          .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Average)
          .setRestitution(0.25)
          .setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Min)
          .setActiveEvents(RAPIER.ActiveEvents.COLLISION_EVENTS),
        body,
      );
      this.roomWallHandles.add(col.handle);
    }

    this.roomWallBody = body;
  }

  private addBoardColliders(
    centerZ: number,
    trimesh: { vertices: Float32Array; indices: Uint32Array },
    rotate180Y = false,
  ): void {
    const bodyDesc = RAPIER.RigidBodyDesc.fixed().setTranslation(0, 0, centerZ);
    if (rotate180Y) {
      bodyDesc.setRotation({ x: 0, y: 1, z: 0, w: 0 });
    }
    const body = this.world.createRigidBody(bodyDesc);

    const deckFlags =
      RAPIER.TriMeshFlags.FIX_INTERNAL_EDGES |
      RAPIER.TriMeshFlags.MERGE_DUPLICATE_VERTICES |
      RAPIER.TriMeshFlags.DELETE_DEGENERATE_TRIANGLES |
      RAPIER.TriMeshFlags.DELETE_DUPLICATE_TRIANGLES;

    // Carpeted plywood deck:
    // Multiply combine rule with washer orientation-based restitution gives:
    //   - Flat face on 4mm marine carpet: e_eff ≈ 0.48 * 0.46 = 0.221 (crisp low skid & natural hop)
    //   - Sharp tilted steel edge punching through carpet to plywood: e_eff ≈ 0.82 * 0.46 = 0.377
    // Strictly energy-conserving through Rapier's native contact solver!
    const deckCol = this.world.createCollider(
      RAPIER.ColliderDesc.trimesh(trimesh.vertices, trimesh.indices, deckFlags)
        .setFriction(0.66)
        .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Max)
        .setRestitution(0.46)
        .setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Multiply)
        .setActiveEvents(RAPIER.ActiveEvents.COLLISION_EVENTS),
      body,
    );
    this.deckHandles.add(deckCol.handle);

    // Solid anti-tunneling backing slabs 2.5 mm beneath the welded TriMesh deck (strictly outside all 3 hole cups):
    // Sliding washers glide seamlessly on the welded TriMesh at y = BOARD_HEIGHT with zero internal cuboid seams,
    // while fast high-lob impacts can NEVER tunnel through the thin extruded TriMesh sheet!
    const backingTop = BOARD_HEIGHT - 0.0025;
    const backingBottom = 0.03;
    const backingHalfH = (backingTop - backingBottom) / 2;
    const backingCenterY = (backingTop + backingBottom) / 2;
    const holeClearR = HOLE_RADIUS + 0.018; // 0.076 m — cleanly outside hole & catch-cup inner radius!
    const wallH = BOARD_HEIGHT - DECK_THICKNESS;
    const halfW = BOARD_WIDTH / 2;
    const halfL = BOARD_LENGTH / 2;
    const innerHalfW = halfW - WALL_THICKNESS;
    const innerHalfL = halfL - WALL_THICKNESS;

    const sideBackingW = innerHalfW - holeClearR;
    const sideBackingCenterX = holeClearR + sideBackingW / 2;
    const backingSpecs: Array<[number, number, number, number, number, number]> = [
      // Left & right full-length solid backing slabs
      [sideBackingW / 2, backingHalfH, innerHalfL, -sideBackingCenterX, backingCenterY, 0],
      [sideBackingW / 2, backingHalfH, innerHalfL, sideBackingCenterX, backingCenterY, 0],
    ];
    // 4 center bridges between the 3 holes and board ends
    const zSpans: Array<[number, number]> = [
      [-innerHalfL, -HOLE_SPACING - holeClearR],
      [-HOLE_SPACING + holeClearR, -holeClearR],
      [holeClearR, HOLE_SPACING - holeClearR],
      [HOLE_SPACING + holeClearR, innerHalfL],
    ];
    for (const [z0, z1] of zSpans) {
      if (z1 > z0 + 0.004) {
        backingSpecs.push([holeClearR, backingHalfH, (z1 - z0) / 2, 0, backingCenterY, (z0 + z1) / 2]);
      }
    }
    for (const [hx, hy, hz, tx, ty, tz] of backingSpecs) {
      const col = this.world.createCollider(
        RAPIER.ColliderDesc.cuboid(hx, hy, hz)
          .setTranslation(tx, ty, tz)
          .setFriction(0.66)
          .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Max)
          .setRestitution(0.46)
          .setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Multiply)
          .setActiveEvents(RAPIER.ActiveEvents.COLLISION_EVENTS),
        body,
      );
      this.deckHandles.add(col.handle);
    }

    // 4 outer pine/plywood box rails (hollow interior with 3 dedicated cylindrical catch cups under the holes)

    const wallSpecs: Array<[number, number, number, number, number, number]> = [
      [WALL_THICKNESS / 2, wallH / 2, halfL, -halfW + WALL_THICKNESS / 2, wallH / 2, 0],
      [WALL_THICKNESS / 2, wallH / 2, halfL, halfW - WALL_THICKNESS / 2, wallH / 2, 0],
      [halfW - WALL_THICKNESS, wallH / 2, WALL_THICKNESS / 2, 0, wallH / 2, halfL - WALL_THICKNESS / 2],
      [halfW - WALL_THICKNESS, wallH / 2, WALL_THICKNESS / 2, 0, wallH / 2, -halfL + WALL_THICKNESS / 2],
    ];

    for (const [hx, hy, hz, tx, ty, tz] of wallSpecs) {
      const col = this.world.createCollider(
        RAPIER.ColliderDesc.cuboid(hx, hy, hz)
          .setTranslation(tx, ty, tz)
          .setFriction(0.38)
          .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Average)
          .setRestitution(0.42)
          .setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Min)
          .setActiveEvents(RAPIER.ActiveEvents.COLLISION_EVENTS),
        body,
      );
      this.woodHandles.add(col.handle);
    }

    // 3 real cylindrical catch cups underneath the 3 circular holes (12-sided thick solid cuboid rings):
    // Dunked washers drop straight down into their hole's cup and stay visibly piled inside instead of skidding across the hollow box!
    const cupSegments = 12;
    const cupInnerRadius = HOLE_RADIUS + 0.008;
    const cupWallThickness = 0.01;
    const cupMidRadius = cupInnerRadius + cupWallThickness / 2;
    const cupOuterRadius = cupInnerRadius + cupWallThickness;
    const cupHalfSegWidth = cupOuterRadius * Math.tan(Math.PI / cupSegments) + 0.002;
    const cupH = wallH;

    for (const holeLocalZ of [-HOLE_SPACING, 0, HOLE_SPACING]) {
      for (let i = 0; i < cupSegments; i++) {
        const theta = (i / cupSegments) * Math.PI * 2;
        const phi = -theta; // Maps local +X to radial (+cos(theta), 0, +sin(theta))
        const col = this.world.createCollider(
          RAPIER.ColliderDesc.cuboid(cupWallThickness / 2, cupH / 2, cupHalfSegWidth)
            .setTranslation(
              Math.cos(theta) * cupMidRadius,
              cupH / 2,
              holeLocalZ + Math.sin(theta) * cupMidRadius,
            )
            .setRotation({ x: 0, y: Math.sin(phi / 2), z: 0, w: Math.cos(phi / 2) })
            .setFriction(0.55)
            .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Average)
            .setRestitution(0.12)
            .setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Min)
            .setActiveEvents(RAPIER.ActiveEvents.COLLISION_EVENTS),
          body,
        );
        this.cupHandles.add(col.handle);
      }
    }
  }

  /**
   * Computes exact release kinematics for Low Skid (15°), Classic (24°), or High Lob (38°) underhand throws.
   * Flat releases spin steadily (razor flat); tilted releases carry realistic transverse precession
   * wobble and edge tilt so Rapier's native 240Hz contact solver organically carves bounces & rim curls!
   */
  public computeThrowKinematics(
    throwFromSide: BoardSide,
    input: ThrowInput,
  ): {
    origin: THREE.Vector3;
    velocity: THREE.Vector3;
    initialQuat: THREE.Quaternion;
    angularVelocity: THREE.Vector3;
    landingPoint: THREE.Vector3;
  } {
    const arc: ThrowArc = input.arc ?? 'mid';
    const dirZ = throwFromSide === 'south' ? -1 : 1;
    const sideSign = throwFromSide === 'south' ? 1 : -1;

    const frontEdgeZ = throwFromSide === 'south' ? SOUTH_FRONT_Z : NORTH_FRONT_Z;
    const origin = new THREE.Vector3(
      sideSign * RELEASE_SIDE_OFFSET,
      RELEASE_HEIGHT,
      frontEdgeZ - dirZ * RELEASE_FORWARD_INSET,
    );

    // Map powerNormalized [0..1] across target board length:
    // Low Skid (15°) enters shallow & fast to skid far across carpet;
    // Classic (24°) gives a balanced natural hop & roll;
    // High Lob (38°) drops steeply with livelier vertical hop & softer forward runout!
    const targetFrontZ = throwFromSide === 'south' ? NORTH_FRONT_Z : SOUTH_FRONT_Z;
    const pastFront = -0.5 + input.powerNormalized * 1.85;
    const targetZ = targetFrontZ + dirZ * pastFront;

    const forwardDist = Math.abs(targetZ - origin.z);
    const aimAngle = input.aimNormalized * MAX_AIM_ANGLE_RAD;
    const targetX = Math.tan(aimAngle) * forwardDist * sideSign;
    const landingPoint = new THREE.Vector3(targetX, BOARD_HEIGHT, targetZ);

    const dx = landingPoint.x - origin.x;
    const dz = landingPoint.z - origin.z;
    const R = Math.hypot(dx, dz);
    const h = origin.y - BOARD_HEIGHT;
    const launchDeg = ARC_ELEVATION_DEG[arc] ?? ARC_ELEVATION_DEG.mid;
    const alpha = (launchDeg * Math.PI) / 180;
    const tanA = Math.tan(alpha);

    const denom = Math.max(0.25, 2 * (h + R * tanA));
    const vh = R * Math.sqrt(THROW_GRAVITY / denom);
    const vy = vh * tanA;

    const invR = R > 0.0001 ? 1 / R : 1;
    const vx = dx * invR * vh;
    const vz = dz * invR * vh;

    // Flatness release tilt & authentic spin-to-wobble ratio!
    const flatAbs = Math.min(1, Math.abs(input.flatnessNormalized));
    const tiltRad = (input.flatnessNormalized * MAX_FLATNESS_TILT_DEG * Math.PI) / 180;

    // Dead-flat (< 0.12): razor-horizontal frisbee spin!
    // Tilted: realistic initial roll + slight nose pitch + transverse wobble angular velocity!
    const pitchRad = flatAbs < 0.12 ? 0 : tiltRad * 0.35 * dirZ;
    const rollRad = flatAbs < 0.12 ? 0 : tiltRad * sideSign;
    const initialQuat = new THREE.Quaternion().setFromEuler(
      new THREE.Euler(pitchRad, 0, rollRad, 'YXZ'),
    );

    const baseSpin = arc === 'low' ? 34 : arc === 'high' ? 24 : 30;
    const spinDrop = arc === 'high' ? 12 : 14;
    // Right-handed spin around +Y preserves sign under 180° yaw rotation between south and north throwers!
    const spinY = baseSpin - flatAbs * spinDrop;
    const wobbleMag = flatAbs < 0.12 ? 0 : flatAbs * (arc === 'high' ? 19.5 : 18.0);
    const angularVelocity = new THREE.Vector3(
      wobbleMag * 0.55 * dirZ,
      spinY,
      wobbleMag * 0.82 * (input.flatnessNormalized >= 0 ? sideSign : -sideSign),
    );

    return {
      origin,
      velocity: new THREE.Vector3(vx, vy, vz),
      initialQuat,
      angularVelocity,
      landingPoint,
    };
  }

  public spawnThrowWasher(
    team: TeamId,
    throwFromSide: BoardSide,
    input: ThrowInput,
    mesh: THREE.Group,
    meta?: { turnHalf?: 1 | 2; throwSlot?: 0 | 1 | 2; netId?: string },
  ): ActiveWasherBody {
    const arc: ThrowArc = input.arc ?? 'mid';
    const targetBoardSide: BoardSide = throwFromSide === 'south' ? 'north' : 'south';
    const kin = this.computeThrowKinematics(throwFromSide, input);

    const bodyDesc = RAPIER.RigidBodyDesc.dynamic()
      .setTranslation(kin.origin.x, kin.origin.y, kin.origin.z)
      .setRotation({
        x: kin.initialQuat.x,
        y: kin.initialQuat.y,
        z: kin.initialQuat.z,
        w: kin.initialQuat.w,
      })
      .setLinvel(kin.velocity.x, kin.velocity.y, kin.velocity.z)
      .setAngvel({
        x: kin.angularVelocity.x,
        y: kin.angularVelocity.y,
        z: kin.angularVelocity.z,
      })
      .setLinearDamping(0.015)
      .setAngularDamping(0.05)
      .setCcdEnabled(true)
      .setAdditionalSolverIterations(4);

    const rigidBody = this.world.createRigidBody(bodyDesc);

    // RoundCylinder matching exact 5.6 mm thick beveled steel washer + exact hollow-annulus mass & inertia!
    const col = this.world.createCollider(
      RAPIER.ColliderDesc.roundCylinder(
        WASHER_HEIGHT / 2 - WASHER_BEVEL_RADIUS,
        WASHER_OUTER_RADIUS - WASHER_BEVEL_RADIUS,
        WASHER_BEVEL_RADIUS,
      )
        .setMassProperties(
          WASHER_MASS,
          { x: 0, y: 0, z: 0 },
          { x: WASHER_IX, y: WASHER_IY, z: WASHER_IX },
          { x: 0, y: 0, z: 0, w: 1 },
        )
        .setFriction(0.36)
        .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Average)
        .setRestitution(0.55)
        .setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Average)
        .setActiveEvents(RAPIER.ActiveEvents.COLLISION_EVENTS),
      rigidBody,
    );

    mesh.position.copy(kin.origin);
    mesh.quaternion.copy(kin.initialQuat);

    const entry: ActiveWasherBody = {
      id: this.nextWasherId++,
      netId: meta?.netId,
      team,
      rigidBody,
      collider: col,
      colliderHandle: col.handle,
      mesh,
      targetBoardSide,
      flatnessError: Math.min(1, Math.abs(input.flatnessNormalized)),
      flatnessSigned: input.flatnessNormalized,
      arc,
      turnHalf: meta?.turnHalf,
      throwSlot: meta?.throwSlot,
      hasImpacted: false,
      hasDeckMicroPerturbed: false,
      age: 0,
      activeMotionAge: 0,
      stillTime: 0,
      settled: false,
      latchedHole: 0,
      holeTriggered: 0,
    };

    this.washerByCollider.set(col.handle, entry);
    this.washers.push(entry);
    return entry;
  }

  /**
   * Restores a previously thrown resting washer into Rapier3D physics at its exact synced
   * pose so remote online turns can physically collide with & knock in sitting washers!
   */
  public spawnSettledWasher(
    snap: SettledWasherSnapshot,
    targetBoardSide: BoardSide,
    mesh: THREE.Group,
  ): ActiveWasherBody {
    const [px, py, pz] = snap.pos;
    const [qx, qy, qz, qw] = snap.quat;

    const bodyDesc = RAPIER.RigidBodyDesc.dynamic()
      .setTranslation(px, py, pz)
      .setRotation({ x: qx, y: qy, z: qz, w: qw })
      .setLinvel(0, 0, 0)
      .setAngvel({ x: 0, y: 0, z: 0 })
      .setLinearDamping(0.015)
      .setAngularDamping(0.05)
      .setCcdEnabled(true)
      .setAdditionalSolverIterations(4);

    const rigidBody = this.world.createRigidBody(bodyDesc);
    const col = this.world.createCollider(
      RAPIER.ColliderDesc.roundCylinder(
        WASHER_HEIGHT / 2 - WASHER_BEVEL_RADIUS,
        WASHER_OUTER_RADIUS - WASHER_BEVEL_RADIUS,
        WASHER_BEVEL_RADIUS,
      )
        .setMassProperties(
          WASHER_MASS,
          { x: 0, y: 0, z: 0 },
          { x: WASHER_IX, y: WASHER_IY, z: WASHER_IX },
          { x: 0, y: 0, z: 0, w: 1 },
        )
        .setFriction(0.36)
        .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Average)
        .setRestitution(0.55)
        .setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Average)
        .setActiveEvents(RAPIER.ActiveEvents.COLLISION_EVENTS),
      rigidBody,
    );

    mesh.position.set(px, py, pz);
    mesh.quaternion.set(qx, qy, qz, qw);

    const entry: ActiveWasherBody = {
      id: this.nextWasherId++,
      netId: snap.id,
      team: snap.team,
      rigidBody,
      collider: col,
      colliderHandle: col.handle,
      mesh,
      targetBoardSide,
      flatnessError: 0,
      flatnessSigned: 0,
      arc: 'mid',
      turnHalf: snap.turnHalf,
      throwSlot: snap.throwSlot,
      hasImpacted: true,
      hasDeckMicroPerturbed: true,
      age: 4,
      activeMotionAge: 4,
      stillTime: 1,
      settled: true,
      latchedHole: snap.hole,
      holeTriggered: snap.hole,
    };

    this.washerByCollider.set(col.handle, entry);
    this.washers.push(entry);
    return entry;
  }

  /** Exports all live physics washers as compact network snapshots for authoritative turn handoff. */
  public getWasherSnapshots(): SettledWasherSnapshot[] {
    const out: SettledWasherSnapshot[] = [];
    for (const w of this.washers) {
      if (w.turnHalf === undefined || w.throwSlot === undefined) continue;
      const t = w.rigidBody.translation();
      const r = w.rigidBody.rotation();
      const round3 = (n: number) => Math.round(n * 1000) / 1000;
      const round4 = (n: number) => Math.round(n * 10000) / 10000;
      out.push({
        id: w.netId ?? `${w.turnHalf}-${w.throwSlot}`,
        team: w.team,
        turnHalf: w.turnHalf,
        throwSlot: w.throwSlot,
        pos: [round3(t.x), round3(t.y), round3(t.z)],
        quat: [round4(r.x), round4(r.y), round4(r.z), round4(r.w)],
        hole: this.detectHoleForWasher(w),
      });
    }
    return out;
  }

  public step(deltaSeconds: number): void {
    const clamped = Math.min(deltaSeconds, 0.05);
    this.accumulator += clamped;

    while (this.accumulator >= FIXED_DT) {
      this.preStepWashers(FIXED_DT);
      this.world.timestep = FIXED_DT;
      this.world.step(this.eventQueue);
      this.processCollisions();
      this.postStepWashers(FIXED_DT);
      this.accumulator -= FIXED_DT;
    }

    for (const w of this.washers) {
      const t = w.rigidBody.translation();
      const r = w.rigidBody.rotation();
      w.mesh.position.set(t.x, t.y, t.z);
      w.mesh.quaternion.set(r.x, r.y, r.z, r.w);
    }
  }

  /**
   * 1. Exact analytical torque-free Euler gyroscopic precession (body-frame rotation preserving |L| and KE).
   * 2. Physically-grounded carpet cushion vs sharp steel edge punch-through restitution via orientation |upY|.
   *    (Zero artificial velocity hacks — 100% energy-conserving native Rapier3D contact response!)
   */
  private preStepWashers(dt: number): void {
    for (const w of this.washers) {
      if (w.settled) continue;

      const rot = w.rigidBody.rotation();
      const av = w.rigidBody.angvel();
      tmpQuat.set(rot.x, rot.y, rot.z, rot.w);

      // Exact analytical body-frame precession: w_dot = -I^-1 (w x I w)
      // For axisymmetric steel washer (Ix = Iz, Iy ≈ 1.985*Ix), body-frame XZ rotates at angle GYRO_RATIO * wy * dt
      tmpInvQuat.copy(tmpQuat).invert();
      tmpOmega.set(av.x, av.y, av.z).applyQuaternion(tmpInvQuat);

      const theta = GYRO_PRECESSION_RATIO * tmpOmega.y * dt;
      const c = Math.cos(theta);
      const s = Math.sin(theta);
      const nx = tmpOmega.x * c + tmpOmega.z * s;
      const nz = -tmpOmega.x * s + tmpOmega.z * c;
      tmpOmega.set(nx, tmpOmega.y, nz).applyQuaternion(tmpQuat);
      w.rigidBody.setAngvel({ x: tmpOmega.x, y: tmpOmega.y, z: tmpOmega.z }, false);

      // Physical orientation-dependent restitution on marine carpet over 3/4" plywood:
      // Once inside a hole catch cup, clamp restitution low so stacked dunks stay neatly piled in-cup!
      if (w.latchedHole !== 0) {
        w.collider.setRestitution(0.14);
      } else {
        // Physically-grounded marine-carpet vs birch-plywood punch-through restitution:
        // - Low Skid (15°): grazing flat entry skims over 4mm carpet pile (e_washer = 0.22 -> e_eff ≈ 0.10, crisp low skip + long skid)
        // - Classic (24°): balanced compression into carpet (e_washer = 0.46 -> e_eff ≈ 0.21, lively ~6-7cm hop + roll)
        // - High Lob (38°): steep drop punches through carpet into plywood (e_washer = 0.56 -> e_eff ≈ 0.26, lively ~11-13cm bounce)
        // - Sharp tilted steel edge on ANY arc punches straight to rigid plywood (e_washer = 0.84 -> e_eff ≈ 0.386, rim rattles & curls!)
        tmpUp.set(0, 1, 0).applyQuaternion(tmpQuat);
        const flatness = Math.abs(tmpUp.y); // 1 = flat, 0 = vertical edge
        const tiltFactor = THREE.MathUtils.clamp((0.965 - flatness) / 0.185, 0, 1);

        const flatRestitution =
          w.arc === 'low' ? 0.22 : w.arc === 'high' ? 0.56 : 0.38;
        const orientationRestitution = THREE.MathUtils.lerp(flatRestitution, 0.84, tiltFactor);
        w.collider.setRestitution(orientationRestitution);
      }
    }
  }

  private processCollisions(): void {
    this.eventQueue.drainCollisionEvents((h1, h2, started) => {
      if (!started) return;

      const w1 = this.washerByCollider.get(h1);
      const w2 = this.washerByCollider.get(h2);

      if (w1 && w2) {
        // Wake any previously settled washer struck by another washer so real knock-ins run full physics!
        for (const w of [w1, w2]) {
          if (w.settled) {
            w.settled = false;
            w.stillTime = 0;
            w.activeMotionAge = 0;
            w.rigidBody.wakeUp();
            if (!this.groundContactIds.has(w.id) && w.latchedHole === 0) {
              w.rigidBody.setLinearDamping(0.46);
              w.rigidBody.setAngularDamping(0.26);
            }
          }
        }

        const v1 = w1.rigidBody.linvel();
        const v2 = w2.rigidBody.linvel();
        const rel = Math.hypot(v1.x - v2.x, v1.y - v2.y, v1.z - v2.z);
        if (rel > 0.3) {
          const t1 = w1.rigidBody.translation();
          const t2 = w2.rigidBody.translation();
          const worldPos: [number, number, number] = [
            (t1.x + t2.x) * 0.5,
            (t1.y + t2.y) * 0.5,
            (t1.z + t2.z) * 0.5,
          ];
          const inCup = w1.latchedHole !== 0 || w2.latchedHole !== 0;
          this.callbacks.onImpactSound?.('washer', Math.min(1, rel / 4.2), worldPos, inCup);
        }
        return;
      }

      const washer = w1 || w2;
      const otherHandle = w1 ? h2 : h1;
      if (!washer) return;

      const lv = washer.rigidBody.linvel();
      const speed = Math.hypot(lv.x, lv.y, lv.z);
      const isDeck = this.deckHandles.has(otherHandle);
      const isWood = this.woodHandles.has(otherHandle);
      const isCup = this.cupHandles.has(otherHandle);
      const isRoomWall = this.roomWallHandles.has(otherHandle);
      const isGround = otherHandle === this.groundHandle;

      if (isGround) {
        this.groundContactIds.add(washer.id);
        // Low-pile indoor garage carpet gives wild misses a crisp short skid; grass/sand/in-cup stop fast!
        if (this.groundSurface === 'carpet' && washer.latchedHole === 0) {
          washer.rigidBody.setLinearDamping(2.4);
          washer.rigidBody.setAngularDamping(3.6);
        } else {
          washer.rigidBody.setLinearDamping(3.8);
          washer.rigidBody.setAngularDamping(5.2);
        }
      } else if (!washer.hasImpacted && (isDeck || isWood || isCup || isRoomWall)) {
        washer.hasImpacted = true;
        // Lively post-impact board damping: crisp carpet-nap linear drag + lively rim spin & curving edge-rolls!
        washer.rigidBody.setLinearDamping(isRoomWall ? 0.65 : 0.46);
        washer.rigidBody.setAngularDamping(isRoomWall ? 0.45 : 0.26);
      }
      if (!washer.hasImpacted && isGround) {
        washer.hasImpacted = true;
      }

      // Subtle authentic woven-carpet micro-variation on first board-deck impact when not dead-center-flat:
      // Gives organic carpet-tuft bounce & edge-curl variety without breaking dead-flat precision or test determinism!
      if (isDeck && !washer.hasDeckMicroPerturbed && washer.latchedHole === 0) {
        washer.hasDeckMicroPerturbed = true;
        const pos = washer.rigidBody.translation();
        if (pos.y >= BOARD_HEIGHT - 0.008) {
          const rot = washer.rigidBody.rotation();
          tmpQuat.set(rot.x, rot.y, rot.z, rot.w);
          tmpUp.set(0, 1, 0).applyQuaternion(tmpQuat);
          const impactFlatness = Math.abs(tmpUp.y);

          if (washer.flatnessError >= 0.06 || impactFlatness < 0.985) {
            const scale = THREE.MathUtils.clamp(
              Math.max(0, washer.flatnessError - 0.04) * 0.85 +
                Math.max(0, 0.988 - impactFlatness) * 2.4,
              0.12,
              1.0,
            );
            const [nx, ny, nz, nAng] = carpetWeaveNoise(
              pos.x,
              pos.z,
              washer.id * 1.37 + washer.flatnessSigned * 7.1,
            );
            const dvx = nx * 0.15 * scale;
            const dvz = nz * 0.11 * scale;
            const nextVy =
              lv.y > 0.08
                ? THREE.MathUtils.clamp(lv.y + ny * 0.12 * scale, 0.06, 2.35)
                : lv.y;

            washer.rigidBody.setLinvel(
              { x: lv.x + dvx, y: nextVy, z: lv.z + dvz },
              true,
            );

            const av = washer.rigidBody.angvel();
            const angKick = 2.2 * scale;
            washer.rigidBody.setAngvel(
              {
                x: av.x + nAng * angKick,
                y: av.y,
                z: av.z + nx * angKick,
              },
              true,
            );
          }
        }
      }

      if (speed > 0.4) {
        const t = washer.rigidBody.translation();
        const worldPos: [number, number, number] = [t.x, t.y, t.z];
        const inCup = washer.latchedHole !== 0;
        if (isDeck) {
          this.callbacks.onImpactSound?.('carpet', Math.min(1, speed / 5.5), worldPos, inCup);
        } else if (isWood) {
          this.callbacks.onImpactSound?.('wood', Math.min(1, speed / 5.0), worldPos, inCup);
        } else if (isRoomWall) {
          this.callbacks.onImpactSound?.('wood', Math.min(0.85, speed / 5.2), worldPos, inCup);
        } else if (isCup) {
          this.callbacks.onImpactSound?.('wood', Math.min(0.65, speed / 6.0), worldPos, true);
        } else if (isGround) {
          this.callbacks.onImpactSound?.('ground', Math.min(1, speed / 5.5), worldPos, inCup);
        }
      }
    });
  }

  private postStepWashers(dt: number): void {
    for (const w of this.washers) {
      w.age += dt;
      const pos = w.rigidBody.translation();
      const lv = w.rigidBody.linvel();

      // 1. Permanently latch hole credit once washer center drops genuinely below the plywood deck opening into the catch cup!
      // Ensures 100% of fast dunks latch immediately while rim lip-outs that pop back onto the blue carpet NEVER falsely score!
      if (w.latchedHole === 0 && pos.y < BOARD_HEIGHT - DECK_THICKNESS + 0.002) {
        const holes = getBoardHoleWorldPositions(w.targetBoardSide);
        for (const hole of holes) {
          const dist = Math.hypot(pos.x - hole.x, pos.z - hole.z);
          if (dist <= HOLE_RADIUS + 0.012) {
            w.latchedHole = hole.value;
            // Dampen cup restitution so fast/stacked dunks stay visibly piled inside the catch cup!
            w.collider.setRestitution(0.14);
            w.collider.setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Min);
            break;
          }
        }
      }

      // 2. Check hole drop trigger for ALL washers on EVERY step (including woken/knocked-in washers!)
      if (w.holeTriggered === 0) {
        const hole = this.detectHoleForWasher(w);
        if (hole !== 0) {
          w.holeTriggered = hole;
          this.callbacks.onImpactSound?.('hole', 1.0, [pos.x, pos.y, pos.z], w.latchedHole !== 0);
          this.callbacks.onHoleDrop?.(w.targetBoardSide, hole, w.team, w);
        }
      }

      const av = w.rigidBody.angvel();
      const linSpeed = Math.hypot(lv.x, lv.y, lv.z);
      const angSpeed = Math.hypot(av.x, av.y, av.z);

      // If a previously settled washer was woken by an impact or chain collision, re-activate full motion!
      if (w.settled) {
        if (!w.rigidBody.isSleeping() && (linSpeed > 0.045 || angSpeed > 0.3)) {
          w.settled = false;
          w.stillTime = 0;
          w.activeMotionAge = 0;
        } else {
          continue;
        }
      }

      w.activeMotionAge += dt;

      // Damping profile:
      // - Inside a hole catch cup -> crisp settle so dunks pile cleanly inside the hole
      // - On carpeted deck -> lively hop & curving 15–35 cm upright edge-rolls (angularDamping ~0.88)
      // - On grass/sand off board -> strong drag set in processCollisions (3.8 / 5.2)
      if (w.latchedHole !== 0 && pos.y < BOARD_HEIGHT - DECK_THICKNESS) {
        if (!this.groundContactIds.has(w.id)) {
          w.rigidBody.setLinearDamping(2.2);
          w.rigidBody.setAngularDamping(3.4);
        }
      } else if (w.hasImpacted && !this.groundContactIds.has(w.id)) {
        const rot = w.rigidBody.rotation();
        tmpQuat.set(rot.x, rot.y, rot.z, rot.w);
        tmpUp.set(0, 1, 0).applyQuaternion(tmpQuat);
        if (Math.abs(tmpUp.y) < 0.65 && pos.y < BOARD_HEIGHT + 0.055) {
          // Lively curving edge-roll on marine carpet (low enough to carve 15-35 cm arcs, damped enough to lay down!)
          w.rigidBody.setAngularDamping(0.9);
        } else if (linSpeed < 0.32 && pos.y < BOARD_HEIGHT + 0.03) {
          w.rigidBody.setAngularDamping(1.45);
        } else {
          w.rigidBody.setAngularDamping(0.26);
        }
      }

      if (w.age > 0.65 && w.activeMotionAge > 0.45 && linSpeed < 0.06 && angSpeed < 0.35) {
        w.stillTime += dt;
        if (w.stillTime >= 0.38) {
          w.settled = true;
          w.rigidBody.sleep();
        }
      } else {
        w.stillTime = 0;
      }

      if (w.activeMotionAge > 5.0) {
        w.settled = true;
        w.rigidBody.setLinvel({ x: 0, y: 0, z: 0 }, true);
        w.rigidBody.setAngvel({ x: 0, y: 0, z: 0 }, true);
        w.rigidBody.sleep();
      }
    }
  }

  public detectHoleForWasher(washer: ActiveWasherBody): HoleValue {
    if (washer.latchedHole !== 0) return washer.latchedHole;

    const pos = washer.rigidBody.translation();
    if (pos.y > BOARD_HEIGHT - DECK_THICKNESS + 0.002) return 0;

    const holes = getBoardHoleWorldPositions(washer.targetBoardSide);
    for (const hole of holes) {
      const dist = Math.hypot(pos.x - hole.x, pos.z - hole.z);
      if (dist <= HOLE_RADIUS + 0.025) {
        return hole.value;
      }
    }
    return 0;
  }

  /** Live per-half-turn scores synced from every active washer on the board (captures dunks & knock-ins!). */
  public getLiveBoardScores(): { half1: HoleValue[]; half2: HoleValue[] } {
    const half1: HoleValue[] = [];
    const half2: HoleValue[] = [];
    for (const w of this.washers) {
      const val = this.detectHoleForWasher(w);
      if (w.turnHalf === 1) {
        if (w.throwSlot !== undefined) {
          half1[w.throwSlot] = val;
        } else {
          half1.push(val);
        }
      } else if (w.turnHalf === 2) {
        if (w.throwSlot !== undefined) {
          half2[w.throwSlot] = val;
        } else {
          half2.push(val);
        }
      }
    }
    for (let i = 0; i < half1.length; i++) {
      if (half1[i] === undefined) half1[i] = 0;
    }
    for (let i = 0; i < half2.length; i++) {
      if (half2[i] === undefined) half2[i] = 0;
    }
    return { half1, half2 };
  }

  /** True when every washer in the world (including any woken knock-in washers) has settled. */
  public areAllWashersSettled(): boolean {
    return this.washers.every((w) => w.settled);
  }

  public isWasherNearHoleRim(washer: ActiveWasherBody): boolean {
    if (washer.settled || !washer.hasImpacted || washer.holeTriggered !== 0) return false;
    const pos = washer.rigidBody.translation();
    if (pos.y < BOARD_HEIGHT - 0.02 || pos.y > BOARD_HEIGHT + 0.07) return false;
    const holes = getBoardHoleWorldPositions(washer.targetBoardSide);
    for (const hole of holes) {
      const dist = Math.hypot(pos.x - hole.x, pos.z - hole.z);
      if (dist <= HOLE_RADIUS + 0.06) {
        return true;
      }
    }
    return false;
  }

  public clearAllWashers(scene: THREE.Scene): void {
    for (const w of this.washers) {
      scene.remove(w.mesh);
      this.washerByCollider.delete(w.colliderHandle);
      this.world.removeRigidBody(w.rigidBody);
    }
    this.washers = [];
    this.groundContactIds.clear();
  }
}
