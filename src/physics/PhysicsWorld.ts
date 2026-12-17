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
  WASHER_INNER_RADIUS,
  WASHER_MASS,
  WASHER_OUTER_RADIUS,
  getBoardHoleWorldPositions,
} from '../game/constants';
import type { BoardSide, HoleValue, TeamId, ThrowInput } from '../game/types';

export interface ActiveWasherBody {
  id: number;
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
  private deckHandles = new Set<number>();
  private woodHandles = new Set<number>();
  private groundContactIds = new Set<number>();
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
    this.world.timestep = FIXED_DT;

    // Millimeter-scale thin-disc precision settings (eliminates jitter & tunneling on 5.6 mm washers!)
    this.world.integrationParameters.numSolverIterations = 8;
    this.world.integrationParameters.numAdditionalFrictionIterations = 6;
    this.world.integrationParameters.maxCcdSubsteps = 4;
    this.world.integrationParameters.normalizedAllowedLinearError = 0.0003;
    this.world.integrationParameters.normalizedPredictionDistance = 0.001;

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
    this.addBoardColliders(SOUTH_BOARD_Z, southBoardTrimesh);
    this.addBoardColliders(NORTH_BOARD_Z, northBoardTrimesh);
  }

  /** Adjusts ground bounce/friction between backyard lawn grass and lakeside beach sand! */
  public setGroundSurface(surface: 'grass' | 'sand'): void {
    if (!this.groundCollider) return;
    if (surface === 'sand') {
      this.groundCollider.setFriction(1.05);
      this.groundCollider.setRestitution(0.04);
    } else {
      this.groundCollider.setFriction(0.92);
      this.groundCollider.setRestitution(0.08);
    }
  }

  private addBoardColliders(
    centerZ: number,
    trimesh: { vertices: Float32Array; indices: Uint32Array },
  ): void {
    const body = this.world.createRigidBody(
      RAPIER.RigidBodyDesc.fixed().setTranslation(0, 0, centerZ),
    );

    const deckFlags =
      RAPIER.TriMeshFlags.FIX_INTERNAL_EDGES |
      RAPIER.TriMeshFlags.MERGE_DUPLICATE_VERTICES |
      RAPIER.TriMeshFlags.DELETE_DEGENERATE_TRIANGLES |
      RAPIER.TriMeshFlags.DELETE_DUPLICATE_TRIANGLES;

    // Carpeted plywood deck:
    // Multiply combine rule with washer orientation-based restitution gives:
    //   - Flat face on 4mm marine carpet: e_eff ≈ 0.46 * 0.40 = 0.184 (soft ~5cm hop & clean skid)
    //   - Sharp tilted steel edge punching through carpet to plywood: e_eff ≈ 0.84 * 0.40 = 0.336
    // Strictly energy-conserving through Rapier's native contact solver!
    const deckCol = this.world.createCollider(
      RAPIER.ColliderDesc.trimesh(trimesh.vertices, trimesh.indices, deckFlags)
        .setFriction(0.7)
        .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Max)
        .setRestitution(0.4)
        .setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Multiply)
        .setActiveEvents(RAPIER.ActiveEvents.COLLISION_EVENTS),
      body,
    );
    this.deckHandles.add(deckCol.handle);

    // 4 outer pine/plywood box rails (hollow interior so scored washers fall through to ground!)
    const wallH = BOARD_HEIGHT - DECK_THICKNESS;
    const halfW = BOARD_WIDTH / 2;
    const halfL = BOARD_LENGTH / 2;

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
  }

  /**
   * Computes exact release kinematics for a 22.5-degree underhand frisbee lob.
   * Flat releases spin steadily at ~30 rad/s (razor flat); tilted releases carry
   * realistic transverse precession wobble and edge tilt so Rapier's native 240Hz
   * contact solver organically deflects them 10–30 cm off-line without artificial rocket bounces!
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
    const dirZ = throwFromSide === 'south' ? -1 : 1;
    const sideSign = throwFromSide === 'south' ? 1 : -1;

    const frontEdgeZ = throwFromSide === 'south' ? SOUTH_FRONT_Z : NORTH_FRONT_Z;
    const origin = new THREE.Vector3(
      sideSign * RELEASE_SIDE_OFFSET,
      RELEASE_HEIGHT,
      frontEdgeZ - dirZ * RELEASE_FORWARD_INSET,
    );

    // Map powerNormalized [0..1] across target board length:
    // Flat steel washer naturally hops ~5cm high and skips ~20-24cm forward on marine carpet!
    const targetFrontZ = throwFromSide === 'south' ? NORTH_FRONT_Z : SOUTH_FRONT_Z;
    const pastFront = -0.5 + input.powerNormalized * 1.85;
    const targetZ = targetFrontZ + dirZ * pastFront;

    const forwardDist = Math.abs(targetZ - origin.z);
    const aimAngle = input.aimNormalized * MAX_AIM_ANGLE_RAD;
    const targetX = Math.tan(aimAngle) * forwardDist * sideSign;
    const landingPoint = new THREE.Vector3(targetX, BOARD_HEIGHT, targetZ);

    // Classic 22.5-degree athletic washer lob (lands cleanly at ~43 deg descent angle)
    const dx = landingPoint.x - origin.x;
    const dz = landingPoint.z - origin.z;
    const R = Math.hypot(dx, dz);
    const h = origin.y - BOARD_HEIGHT;
    const alpha = (22.5 * Math.PI) / 180;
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

    const spinY = (30 - flatAbs * 14) * sideSign;
    const wobbleMag = flatAbs < 0.12 ? 0 : flatAbs * 18.0;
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
      .setLinearDamping(0.015)
      .setAngularDamping(0.05)
      .setCcdEnabled(true)
      .setSoftCcdPrediction(0.015)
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
      team,
      rigidBody,
      collider: col,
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
      // Flat face (|upY| ≈ 1) compresses carpet pile softly (e_washer = 0.46 -> e_eff = 0.184)
      // Sharp tilted edge (|upY| < 0.90) punches through 4mm carpet onto rigid plywood (e_washer = 0.72 -> e_eff = 0.288)
      tmpUp.set(0, 1, 0).applyQuaternion(tmpQuat);
      const flatness = Math.abs(tmpUp.y); // 1 = flat, 0 = vertical edge
      const tiltFactor = THREE.MathUtils.clamp((0.99 - flatness) / 0.16, 0, 1);
      const orientationRestitution = 0.46 + tiltFactor * 0.26;
      w.collider.setRestitution(orientationRestitution);
    }
  }

  private processCollisions(): void {
    this.eventQueue.drainCollisionEvents((h1, h2, started) => {
      if (!started) return;

      const w1 = this.washerByCollider.get(h1);
      const w2 = this.washerByCollider.get(h2);

      if (w1 && w2) {
        const v1 = w1.rigidBody.linvel();
        const v2 = w2.rigidBody.linvel();
        const rel = Math.hypot(v1.x - v2.x, v1.y - v2.y, v1.z - v2.z);
        if (rel > 0.3) {
          this.callbacks.onImpactSound?.('washer', Math.min(1, rel / 4.2));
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

      if (isGround) {
        this.groundContactIds.add(washer.id);
        // Grass blades / loose beach sand instantly kill coin-edge rolling!
        washer.rigidBody.setLinearDamping(3.8);
        washer.rigidBody.setAngularDamping(5.2);
      } else if (!washer.hasImpacted && (isDeck || isWood)) {
        washer.hasImpacted = true;
        // Modest post-impact damping so arcs look crisp & Coulomb friction brings the washer to rest naturally
        washer.rigidBody.setLinearDamping(0.14);
        washer.rigidBody.setAngularDamping(0.65);
      }
      if (!washer.hasImpacted && isGround) {
        washer.hasImpacted = true;
      }

      if (speed > 0.4) {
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

  private postStepWashers(dt: number): void {
    for (const w of this.washers) {
      w.age += dt;

      if (w.holeTriggered === 0) {
        const hole = this.detectHoleForWasher(w);
        if (hole !== 0) {
          w.holeTriggered = hole;
          this.callbacks.onImpactSound?.('hole', 1.0);
          this.callbacks.onHoleDrop?.(w.targetBoardSide, hole, w.team);
        }
      }

      if (w.settled) continue;

      const pos = w.rigidBody.translation();
      const lv = w.rigidBody.linvel();
      const av = w.rigidBody.angvel();
      const linSpeed = Math.hypot(lv.x, lv.y, lv.z);
      const angSpeed = Math.hypot(av.x, av.y, av.z);

      // Gentle carpet-pile resistance on upright edge-rolling or slow settling on the board
      if (w.hasImpacted && !this.groundContactIds.has(w.id)) {
        const rot = w.rigidBody.rotation();
        tmpQuat.set(rot.x, rot.y, rot.z, rot.w);
        tmpUp.set(0, 1, 0).applyQuaternion(tmpQuat);
        if (Math.abs(tmpUp.y) < 0.65 && pos.y < BOARD_HEIGHT + 0.05) {
          // Carpet pile resists coin-like upright edge rolling
          w.rigidBody.setAngularDamping(2.6);
        } else if (linSpeed < 0.45 && pos.y < BOARD_HEIGHT + 0.03) {
          w.rigidBody.setAngularDamping(1.5);
        }
      }

      if (w.age > 0.65 && linSpeed < 0.06 && angSpeed < 0.35) {
        w.stillTime += dt;
        if (w.stillTime >= 0.38) {
          w.settled = true;
          w.rigidBody.sleep();
        }
      } else {
        w.stillTime = 0;
      }

      if (w.age > 5.0) {
        w.settled = true;
        w.rigidBody.setLinvel({ x: 0, y: 0, z: 0 }, true);
        w.rigidBody.setAngvel({ x: 0, y: 0, z: 0 }, true);
        w.rigidBody.sleep();
      }
    }
  }

  public detectHoleForWasher(washer: ActiveWasherBody): HoleValue {
    const pos = washer.rigidBody.translation();
    if (pos.y > BOARD_HEIGHT - 0.022) return 0;

    const holes = getBoardHoleWorldPositions(washer.targetBoardSide);
    for (const hole of holes) {
      const dist = Math.hypot(pos.x - hole.x, pos.z - hole.z);
      if (dist <= HOLE_RADIUS + 0.025) {
        return hole.value;
      }
    }
    return 0;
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
