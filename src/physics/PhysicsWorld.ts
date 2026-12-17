import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import {
  BOARD_HEIGHT,
  BOARD_LENGTH,
  BOARD_WIDTH,
  DECK_THICKNESS,
  HOLE_RADIUS,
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
  WASHER_OUTER_RADIUS,
  getBoardHoleWorldPositions,
} from '../game/constants';
import type { BoardSide, HoleValue, TeamId, ThrowInput } from '../game/types';

export interface ActiveWasherBody {
  id: number;
  team: TeamId;
  rigidBody: RAPIER.RigidBody;
  colliderHandle: number;
  mesh: THREE.Group;
  targetBoardSide: BoardSide;
  /** Initial flatness quality [0 = dead flat, 1 = max wobble]. */
  flatnessError: number;
  /** Signed flatness [-1..1] for wobble kick direction. */
  flatnessSigned: number;
  /** Has made first contact with board or ground. */
  hasImpacted: boolean;
  /** Time since spawned. */
  age: number;
  /** Accumulated calm time below speed threshold. */
  stillTime: number;
  settled: boolean;
  /** Whether a hole-drop sound/flash was already fired while falling in. */
  holeTriggered: HoleValue;
}

export type CollisionSoundKind = 'carpet' | 'wood' | 'washer' | 'ground' | 'hole';

export interface PhysicsCallbacks {
  onImpactSound?: (kind: CollisionSoundKind, intensity: number) => void;
  onHoleDrop?: (boardSide: BoardSide, holeValue: 1 | 3 | 5, team: TeamId) => void;
}

const FIXED_DT = 1 / 120;

export class PhysicsWorld {
  private world!: RAPIER.World;
  private eventQueue!: RAPIER.EventQueue;
  private accumulator = 0;
  private nextWasherId = 1;

  private groundHandle = -1;
  private deckHandles = new Set<number>();
  private woodHandles = new Set<number>();
  private washerByCollider = new Map<number, ActiveWasherBody>();
  public washers: ActiveWasherBody[] = [];

  private callbacks: PhysicsCallbacks;

  constructor(callbacks: PhysicsCallbacks = {}) {
    this.callbacks = callbacks;
  }

  async init(
    southBoardTrimesh: { vertices: Float32Array; indices: Uint32Array },
    northBoardTrimesh: { vertices: Float32Array; indices: Uint32Array },
  ): Promise<void> {
    await RAPIER.init();
    this.world = new RAPIER.World({ x: 0, y: -THROW_GRAVITY, z: 0 });
    this.eventQueue = new RAPIER.EventQueue(true);

    // 1. Ground plane (y = 0)
    const groundBody = this.world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
    const groundCol = this.world.createCollider(
      RAPIER.ColliderDesc.cuboid(30, 0.25, 30)
        .setTranslation(0, -0.25, 0)
        .setFriction(0.92)
        .setRestitution(0.12)
        .setActiveEvents(RAPIER.ActiveEvents.COLLISION_EVENTS),
      groundBody,
    );
    this.groundHandle = groundCol.handle;

    // 2. Both HolyBoards (exact Trimesh top decks with real 3 circular holes + 4 wood frame walls)
    this.addBoardColliders(SOUTH_BOARD_Z, southBoardTrimesh);
    this.addBoardColliders(NORTH_BOARD_Z, northBoardTrimesh);
  }

  private addBoardColliders(
    centerZ: number,
    trimesh: { vertices: Float32Array; indices: Uint32Array },
  ): void {
    const body = this.world.createRigidBody(
      RAPIER.RigidBodyDesc.fixed().setTranslation(0, 0, centerZ),
    );

    // Exact 3-hole top deck Trimesh
    const deckCol = this.world.createCollider(
      RAPIER.ColliderDesc.trimesh(trimesh.vertices, trimesh.indices)
        .setFriction(0.76)
        .setRestitution(0.22)
        .setActiveEvents(RAPIER.ActiveEvents.COLLISION_EVENTS),
      body,
    );
    this.deckHandles.add(deckCol.handle);

    // 4 outer wooden box rails (hollow interior so washers fall into holes onto the ground!)
    const wallH = BOARD_HEIGHT - DECK_THICKNESS;
    const halfW = BOARD_WIDTH / 2;
    const halfL = BOARD_LENGTH / 2;

    const wallSpecs: Array<[number, number, number, number, number, number]> = [
      // [hx, hy, hz, tx, ty, tz]
      [WALL_THICKNESS / 2, wallH / 2, halfL, -halfW + WALL_THICKNESS / 2, wallH / 2, 0],
      [WALL_THICKNESS / 2, wallH / 2, halfL, halfW - WALL_THICKNESS / 2, wallH / 2, 0],
      [halfW - WALL_THICKNESS, wallH / 2, WALL_THICKNESS / 2, 0, wallH / 2, halfL - WALL_THICKNESS / 2],
      [halfW - WALL_THICKNESS, wallH / 2, WALL_THICKNESS / 2, 0, wallH / 2, -halfL + WALL_THICKNESS / 2],
    ];

    for (const [hx, hy, hz, tx, ty, tz] of wallSpecs) {
      const col = this.world.createCollider(
        RAPIER.ColliderDesc.cuboid(hx, hy, hz)
          .setTranslation(tx, ty, tz)
          .setFriction(0.48)
          .setRestitution(0.38)
          .setActiveEvents(RAPIER.ActiveEvents.COLLISION_EVENTS),
        body,
      );
      this.woodHandles.add(col.handle);
    }
  }

  /**
   * Computes exact release origin and initial 3D launch velocity for a given throwing side & 3-touch input.
   * Calibrated so:
   * - aimNormalized = 0 aims straight down the center line of the opposite board's 3 holes
   * - powerNormalized ~0.34 targets Hole 1 (1pt), ~0.55 targets Hole 2 (3pt), ~0.77 targets Hole 3 (5pt)
   * - flatnessNormalized = 0 gives a silky gyroscopic flat frisbee toss with predictable straight hop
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
    const dirZ = throwFromSide === 'south' ? -1 : 1; // South throws toward -Z (North board)
    const sideSign = throwFromSide === 'south' ? 1 : -1; // Right hand is +X when facing -Z

    const frontEdgeZ = throwFromSide === 'south' ? SOUTH_FRONT_Z : NORTH_FRONT_Z;
    const origin = new THREE.Vector3(
      sideSign * RELEASE_SIDE_OFFSET,
      RELEASE_HEIGHT,
      frontEdgeZ - dirZ * RELEASE_FORWARD_INSET,
    );

    // Map powerNormalized [0..1] to target landing Z along target board
    // Flat throw hops/skids forward ~0.22m on blue carpet, so:
    //   power ~0.34 -> Hole 1 (1pt)
    //   power ~0.55 -> Hole 2 (3pt)
    //   power ~0.77 -> Hole 3 (5pt)
    const targetFrontZ = throwFromSide === 'south' ? NORTH_FRONT_Z : SOUTH_FRONT_Z;
    const pastFront = -0.55 + input.powerNormalized * 1.9;
    const targetZ = targetFrontZ + dirZ * pastFront;

    // Horizontal aim angle around the forward axis
    const forwardDist = Math.abs(targetZ - origin.z);
    // Note: aimNormalized +1 = right from thrower's perspective (+sideSign in world X)
    const aimAngle = input.aimNormalized * MAX_AIM_ANGLE_RAD;
    const targetX = Math.tan(aimAngle) * forwardDist * sideSign;

    const landingPoint = new THREE.Vector3(targetX, BOARD_HEIGHT, targetZ);

    // Exact projectile equation for elevation angle alpha = 18.5 degrees (athletic frisbee lob)
    const dx = landingPoint.x - origin.x;
    const dz = landingPoint.z - origin.z;
    const R = Math.hypot(dx, dz);
    const h = origin.y - BOARD_HEIGHT;
    const alpha = (18.5 * Math.PI) / 180;
    const tanA = Math.tan(alpha);

    const denom = Math.max(0.25, 2 * (h + R * tanA));
    const vh = R * Math.sqrt(THROW_GRAVITY / denom);
    const vy = vh * tanA;

    const invR = R > 0.0001 ? 1 / R : 1;
    const vx = (dx * invR) * vh;
    const vz = (dz * invR) * vh;

    // Flatness tilt & spin!
    const flatAbs = Math.min(1, Math.abs(input.flatnessNormalized));
    const tiltRad = (input.flatnessNormalized * MAX_FLATNESS_TILT_DEG * Math.PI) / 180;

    // Pitch slightly nose-up on clean flat frisbee toss, or erratic pitch+roll when wobbly
    const pitchRad = flatAbs < 0.14 ? 0.04 * dirZ : tiltRad * 0.48 * dirZ;
    const rollRad = tiltRad * sideSign;

    const euler = new THREE.Euler(pitchRad, 0, rollRad, 'YXZ');
    const initialQuat = new THREE.Quaternion().setFromEuler(euler);

    // High gyroscopic spin on Y when flat; tumbling wobble when off-level!
    const spinY = (26 - flatAbs * 14) * sideSign;
    const wobbleSpeed = flatAbs > 0.12 ? flatAbs * 11.5 : 0;
    const angularVelocity = new THREE.Vector3(
      wobbleSpeed * 0.72 * Math.sign(input.flatnessNormalized || 1),
      spinY,
      wobbleSpeed * 0.95 * (input.flatnessNormalized >= 0 ? 1 : -1),
    );

    return {
      origin,
      velocity: new THREE.Vector3(vx, vy, vz),
      initialQuat,
      angularVelocity,
      landingPoint,
    };
  }

  /**
   * Spawns a live physics washer in the world and returns its tracked handle.
   */
  public spawnThrowWasher(
    team: TeamId,
    throwFromSide: BoardSide,
    input: ThrowInput,
    mesh: THREE.Group,
  ): ActiveWasherBody {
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
      .setLinearDamping(0.02)
      .setAngularDamping(0.18)
      .setCcdEnabled(true);

    const rigidBody = this.world.createRigidBody(bodyDesc);
    const col = this.world.createCollider(
      RAPIER.ColliderDesc.cylinder(WASHER_HEIGHT / 2, WASHER_OUTER_RADIUS)
        .setDensity(3.8)
        .setFriction(0.56)
        .setRestitution(0.24)
        .setActiveEvents(RAPIER.ActiveEvents.COLLISION_EVENTS),
      rigidBody,
    );

    mesh.position.copy(kin.origin);
    mesh.quaternion.copy(kin.initialQuat);

    const entry: ActiveWasherBody = {
      id: this.nextWasherId++,
      team,
      rigidBody,
      colliderHandle: col.handle,
      mesh,
      targetBoardSide,
      flatnessError: Math.min(1, Math.abs(input.flatnessNormalized)),
      flatnessSigned: input.flatnessNormalized,
      hasImpacted: false,
      age: 0,
      stillTime: 0,
      settled: false,
      holeTriggered: 0,
    };

    this.washerByCollider.set(col.handle, entry);
    this.washers.push(entry);
    return entry;
  }

  /**
   * Advances physics with fixed 120Hz substeps and syncs all Three.js washer meshes.
   */
  public step(deltaSeconds: number): void {
    const clamped = Math.min(deltaSeconds, 0.05);
    this.accumulator += clamped;

    while (this.accumulator >= FIXED_DT) {
      this.preStepWashers();
      this.world.timestep = FIXED_DT;
      this.world.step(this.eventQueue);
      this.processCollisions();
      this.postStepWashers(FIXED_DT);
      this.accumulator -= FIXED_DT;
    }

    // Sync meshes
    for (const w of this.washers) {
      const t = w.rigidBody.translation();
      const r = w.rigidBody.rotation();
      w.mesh.position.set(t.x, t.y, t.z);
      w.mesh.quaternion.set(r.x, r.y, r.z, r.w);
    }
  }

  private preStepWashers(): void {
    for (const w of this.washers) {
      if (w.settled) continue;

      // In-flight gyroscopic stabilization when thrown flat!
      if (!w.hasImpacted && w.flatnessError < 0.16) {
        const av = w.rigidBody.angvel();
        w.rigidBody.setAngvel({ x: av.x * 0.92, y: av.y, z: av.z * 0.92 }, true);
      }
    }
  }

  private processCollisions(): void {
    this.eventQueue.drainCollisionEvents((h1, h2, started) => {
      if (!started) return;

      const w1 = this.washerByCollider.get(h1);
      const w2 = this.washerByCollider.get(h2);

      if (w1 && w2) {
        // Washer-on-washer steel clink!
        const v1 = w1.rigidBody.linvel();
        const v2 = w2.rigidBody.linvel();
        const rel = Math.hypot(v1.x - v2.x, v1.y - v2.y, v1.z - v2.z);
        if (rel > 0.35) {
          this.callbacks.onImpactSound?.('washer', Math.min(1, rel / 4.5));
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
      const isGround = otherHandle === this.groundHandle;

      if (!washer.hasImpacted && (isDeck || isWood || isGround)) {
        washer.hasImpacted = true;
        // Ramp damping slightly once on surfaces so washers settle naturally instead of sliding forever
        washer.rigidBody.setLinearDamping(0.45);
        washer.rigidBody.setAngularDamping(1.1);

        if (isDeck) {
          this.applyFlatnessBounceModifier(washer);
        }
      }

      if (speed > 0.45) {
        if (isDeck) {
          this.callbacks.onImpactSound?.('carpet', Math.min(1, speed / 5.5));
        } else if (isWood) {
          this.callbacks.onImpactSound?.('wood', Math.min(1, speed / 5.0));
        } else if (isGround) {
          this.callbacks.onImpactSound?.('ground', Math.min(1, speed / 5.5));
        }
      }
    });
  }

  /**
   * Authentic washer-toss physics secret:
   * - Dead-flat frisbee release: soft predictable straight-line hop across the blue carpet.
   * - Tilted/wobbly release: angled edge digs into carpet and kicks sideways unpredictably!
   */
  private applyFlatnessBounceModifier(washer: ActiveWasherBody): void {
    const lv = washer.rigidBody.linvel();
    const av = washer.rigidBody.angvel();

    if (washer.flatnessError < 0.15) {
      // Silky flat frisbee landing: preserve forward trajectory, soft predictable ~0.22m hop & skid!
      washer.rigidBody.setLinvel(
        {
          x: lv.x * 0.34,
          y: Math.min(Math.abs(lv.y) * 0.38, 0.56),
          z: lv.z * 0.35,
        },
        true,
      );
      washer.rigidBody.setAngvel({ x: av.x * 0.2, y: av.y * 0.45, z: av.z * 0.2 }, true);
    } else if (washer.flatnessError > 0.26) {
      // Wobbly/tilted landing: edge kick throws the washer off-line and makes it tumble!
      const severity = (washer.flatnessError - 0.26) / 0.74; // 0..1
      const deterministicJitter = Math.sin(washer.id * 17.3 + washer.flatnessSigned * 9.1);
      const sideKick =
        (washer.flatnessSigned * 1.55 + deterministicJitter * 0.55) * severity;
      const popUp = (0.45 + severity * 0.95) * (0.7 + Math.abs(deterministicJitter) * 0.3);

      washer.rigidBody.setLinvel(
        {
          x: lv.x + sideKick,
          y: Math.max(Math.abs(lv.y) * 0.5, 0.52) + popUp,
          z: lv.z * (0.55 + severity * 0.25),
        },
        true,
      );
      washer.rigidBody.setAngvel(
        {
          x: av.x + sideKick * 7.5,
          y: av.y * 0.4,
          z: av.z - washer.flatnessSigned * 14 * severity,
        },
        true,
      );
    } else {
      // Mid-quality ("Clean") landing: slight natural hop with minor drift
      washer.rigidBody.setLinvel(
        {
          x: lv.x * 0.45 + washer.flatnessSigned * 0.24,
          y: Math.min(Math.abs(lv.y) * 0.48, 0.82),
          z: lv.z * 0.42,
        },
        true,
      );
    }
  }

  private postStepWashers(dt: number): void {
    for (const w of this.washers) {
      w.age += dt;

      // Instant hole-drop celebration trigger as soon as a washer drops below deck inside a hole!
      if (w.holeTriggered === 0) {
        const hole = this.detectHoleForWasher(w);
        if (hole !== 0) {
          w.holeTriggered = hole;
          this.callbacks.onImpactSound?.('hole', 1.0);
          this.callbacks.onHoleDrop?.(w.targetBoardSide, hole, w.team);
        }
      }

      if (w.settled) continue;

      const lv = w.rigidBody.linvel();
      const av = w.rigidBody.angvel();
      const linSpeed = Math.hypot(lv.x, lv.y, lv.z);
      const angSpeed = Math.hypot(av.x, av.y, av.z);

      if (w.age > 0.65 && linSpeed < 0.08 && angSpeed < 0.35) {
        w.stillTime += dt;
        if (w.stillTime >= 0.42) {
          w.settled = true;
          w.rigidBody.sleep();
        }
      } else {
        w.stillTime = 0;
      }

      // Hard safety timeout so a washer stuck rolling in grass can never hang a turn
      if (w.age > 5.2) {
        w.settled = true;
        w.rigidBody.setLinvel({ x: 0, y: 0, z: 0 }, true);
        w.rigidBody.setAngvel({ x: 0, y: 0, z: 0 }, true);
        w.rigidBody.sleep();
      }
    }
  }

  /**
   * Evaluates whether a washer has genuinely dropped into one of the 3 holes of its target board.
   */
  public detectHoleForWasher(washer: ActiveWasherBody): HoleValue {
    const pos = washer.rigidBody.translation();
    // Must have dropped below the carpet deck surface into the hollow interior
    if (pos.y > BOARD_HEIGHT - 0.022) return 0;

    const holes = getBoardHoleWorldPositions(washer.targetBoardSide);
    for (const hole of holes) {
      const dist = Math.hypot(pos.x - hole.x, pos.z - hole.z);
      if (dist <= HOLE_RADIUS + 0.028) {
        return hole.value;
      }
    }
    return 0;
  }

  /**
   * Checks whether a washer is currently teetering right on a hole rim (used for subtle dramatic slow-mo!).
   */
  public isWasherNearHoleRim(washer: ActiveWasherBody): boolean {
    if (washer.settled || !washer.hasImpacted || washer.holeTriggered !== 0) return false;
    const pos = washer.rigidBody.translation();
    if (pos.y < BOARD_HEIGHT - 0.02 || pos.y > BOARD_HEIGHT + 0.09) return false;
    const holes = getBoardHoleWorldPositions(washer.targetBoardSide);
    for (const hole of holes) {
      const dist = Math.hypot(pos.x - hole.x, pos.z - hole.z);
      if (dist <= HOLE_RADIUS + 0.065) {
        return true;
      }
    }
    return false;
  }

  /**
   * Clears all washers from the physics world (called between half-rounds when switching sides).
   */
  public clearAllWashers(scene: THREE.Scene): void {
    for (const w of this.washers) {
      scene.remove(w.mesh);
      this.washerByCollider.delete(w.colliderHandle);
      this.world.removeRigidBody(w.rigidBody);
    }
    this.washers = [];
  }
}
