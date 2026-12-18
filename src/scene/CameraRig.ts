import * as THREE from 'three';
import {
  BOARD_HEIGHT,
  NORTH_BOARD_Z,
  NORTH_FRONT_Z,
  SOUTH_BOARD_Z,
  SOUTH_FRONT_Z,
} from '../game/constants';
import type { BoardSide, TeamId } from '../game/types';
import type { CameraBounds } from './environments/types';

export type CameraMode =
  | 'title_orbit'
  | 'step_on_board'
  | 'zoom_to_fpv'
  | 'fpv_aim'
  | 'flight_follow'
  | 'doremi_closeup'
  | 'fist_bump_celly'
  | 'ai_spectate'
  | 'side_swap'
  | 'victory';

/**
 * Spring-damped cinematic Camera Director handling:
 * - Wide opening title orbit showing both boards & all 4 players (plus bonfire/lake!)
 * - Low 3rd-person shot watching the thrower step UP onto the board (toes behind edge)
 * - Smooth zoom directly into First-Person View (FPV) standing on the board
 * - Dynamic tracking flight camera gliding down to watch landing, skip & hole drop!
 * - Sweeping 180-degree side-swap pan & celebratory victory orbit
 */
export class CameraRig {
  public camera: THREE.PerspectiveCamera;
  public mode: CameraMode = 'title_orbit';

  private currentPos = new THREE.Vector3(5.2, 2.8, 4.4);
  private currentLook = new THREE.Vector3(0, 0.55, 0);
  private desiredPos = new THREE.Vector3();
  private desiredLook = new THREE.Vector3();

  private activeSide: BoardSide = 'south';
  private activeTeam: TeamId = 'blue';
  private elapsed = 0;
  private modeTime = 0;

  // Transition start snapshots for crisp eased zooms
  private zoomStartPos = new THREE.Vector3();
  private zoomStartLook = new THREE.Vector3();
  private zoomDuration = 0.85;
  private onZoomComplete: (() => void) | null = null;

  // Flight follow target, velocity look-ahead & dramatic Do-Re-Mi close-up hole target
  private trackedWasherPos = new THREE.Vector3();
  private trackedWasherVel = new THREE.Vector3();
  private smoothedLeadOffset = new THREE.Vector3();
  private hasTrackedWasher = false;
  private doReMiHolePos = new THREE.Vector3();
  private isPortrait = false;
  private baseFov = 46;
  private indoorBounds: CameraBounds | null = null;

  // Subtle ±1.8° FPV aim yaw follow tied to currentAim
  private fpvAimLookNorm = 0;
  private smoothedFpvAimNorm = 0;

  // Tactile landing micro-pulse & transient camera roll micro-kick state
  private pulseStrength = 0;
  private pulseElapsed = 0;
  private pulseSign = 1;
  private rollKickStrength = 0;
  private rollKickElapsed = 0;
  private rollKickSign = 1;

  // Reusable scratch vectors (zero per-frame GC during flight)
  private tmpClosePos = new THREE.Vector3();
  private tmpBoardFocus = new THREE.Vector3();
  private tmpClampedWasher = new THREE.Vector3();
  private tmpFinalPos = new THREE.Vector3();
  private tmpFinalLook = new THREE.Vector3();
  private tmpLookDir = new THREE.Vector3();

  constructor(camera: THREE.PerspectiveCamera) {
    this.camera = camera;
    this.camera.position.copy(this.currentPos);
    this.camera.lookAt(this.currentLook);
  }

  public updateAspect(width: number, height: number): void {
    const aspect = width / Math.max(1, height);
    this.isPortrait = aspect < 0.78;
    this.camera.aspect = aspect;
    // Slightly wider vertical FOV on narrow portrait phones so hands + full opposite board frame cleanly!
    this.baseFov = this.isPortrait ? 58 : aspect < 1.1 ? 52 : 46;
    this.camera.fov = this.getTargetFov();
    this.camera.updateProjectionMatrix();
  }

  /**
   * Configures enclosed-room safety bounds and indoor camera paths (null = open outdoor world).
   * Immediately snaps/clamps currentPos inside bounds when entering an indoor room so the camera
   * never clips or flies through drywall!
   */
  public setIndoorBounds(bounds: CameraBounds | null): void {
    const enteringIndoor = bounds !== null && this.indoorBounds === null;
    this.indoorBounds = bounds;

    if (bounds) {
      if (this.mode === 'title_orbit' && bounds.titleOrbit && (enteringIndoor || this.elapsed < 0.05)) {
        const to = bounds.titleOrbit;
        const ang = this.elapsed * 0.17 + to.startAngle;
        const camY = this.isPortrait ? to.camYPortrait : to.camYDesktop;
        const lookY = this.isPortrait ? to.lookYPortrait : to.lookYDesktop;
        this.currentPos.set(
          to.centerX + Math.sin(ang) * to.radX,
          camY,
          to.centerZ + Math.cos(ang) * to.radZ,
        );
        this.currentLook.set(to.lookX, lookY, to.lookZ);
      } else if (this.mode === 'victory' && bounds.victoryOrbit && enteringIndoor) {
        const vo = bounds.victoryOrbit;
        const ang = this.elapsed * 0.42;
        this.currentPos.set(
          vo.centerX + Math.sin(ang) * vo.radX,
          vo.camY,
          vo.centerZ + Math.cos(ang) * vo.radZ,
        );
        this.currentLook.set(vo.lookX, vo.lookY, vo.lookZ);
      }
      this.clampToIndoorBounds(this.currentPos);
      this.clampToIndoorBounds(this.zoomStartPos);
      this.camera.position.copy(this.currentPos);
      this.camera.lookAt(this.currentLook);
    }

    const nextFov = this.getTargetFov();
    if (Math.abs(this.camera.fov - nextFov) > 0.01) {
      this.camera.fov = nextFov;
      this.camera.updateProjectionMatrix();
    }
  }

  private getTargetFov(): number {
    // Cine telephoto lens compression on dramatic Do-Re-Mi slow-mo & fist-bump celebration!
    if (this.mode === 'doremi_closeup') {
      return Math.max(35, this.baseFov - 10);
    }
    if (this.mode === 'fist_bump_celly') {
      return Math.max(38, this.baseFov - 7);
    }
    if (this.mode === 'step_on_board') {
      return this.baseFov + 2;
    }
    if (!this.indoorBounds) return this.baseFov;
    if (this.mode === 'title_orbit' && this.indoorBounds.titleOrbit?.fovBoost) {
      return this.baseFov + this.indoorBounds.titleOrbit.fovBoost;
    }
    if (this.mode === 'victory' && this.indoorBounds.victoryOrbit?.fovBoost) {
      return this.baseFov + this.indoorBounds.victoryOrbit.fovBoost;
    }
    return this.baseFov;
  }

  /** Returns the current 3D focal point so contextual Bokeh Depth of Field locks razor-sharp focus! */
  public getFocusTarget(out: THREE.Vector3): THREE.Vector3 {
    if (this.mode === 'doremi_closeup') {
      return out.copy(this.doReMiHolePos);
    }
    return out.copy(this.currentLook);
  }

  private clampToIndoorBounds(v: THREE.Vector3): void {
    const b = this.indoorBounds;
    if (!b) return;
    v.x = THREE.MathUtils.clamp(v.x, b.minX, b.maxX);
    v.y = THREE.MathUtils.clamp(v.y, b.minY, b.maxY);
    v.z = THREE.MathUtils.clamp(v.z, b.minZ, b.maxZ);
  }

  public getFpvPose(side: BoardSide): { pos: THREE.Vector3; look: THREE.Vector3 } {
    if (side === 'south') {
      return {
        pos: new THREE.Vector3(0, BOARD_HEIGHT + 1.5, SOUTH_FRONT_Z + 0.16),
        look: new THREE.Vector3(0, BOARD_HEIGHT + 0.14, NORTH_BOARD_Z - 0.12),
      };
    }
    return {
      pos: new THREE.Vector3(0, BOARD_HEIGHT + 1.5, NORTH_FRONT_Z - 0.16),
      look: new THREE.Vector3(0, BOARD_HEIGHT + 0.14, SOUTH_BOARD_Z + 0.12),
    };
  }

  public setTitleOrbit(): void {
    this.mode = 'title_orbit';
    this.modeTime = 0;
    this.hasTrackedWasher = false;
    this.onZoomComplete = null;
    this.pulseStrength = 0;
    this.rollKickStrength = 0;
    this.fpvAimLookNorm = 0;
    this.smoothedFpvAimNorm = 0;
  }

  /** Subtle tactile camera micro-pulse + transient roll kick on impacts, scores & fist-bump contact. */
  public triggerImpactPulse(
    intensity: number,
    kind: 'carpet' | 'wood' | 'ground' | 'hole' | 'washer' = 'carpet',
  ): void {
    if (
      this.mode !== 'flight_follow' &&
      this.mode !== 'doremi_closeup' &&
      this.mode !== 'fist_bump_celly'
    ) {
      return;
    }
    const clamped = Math.min(1, Math.max(0.2, intensity));
    const base =
      kind === 'hole'
        ? 0.017
        : kind === 'washer'
          ? 0.014
          : kind === 'wood'
            ? 0.014
            : kind === 'carpet'
              ? 0.012
              : 0.01;
    const next = base * clamped;
    if (next >= this.pulseStrength * 0.55) {
      this.pulseStrength = Math.min(0.022, next);
      this.pulseElapsed = 0;
      this.pulseSign = -this.pulseSign;
    }

    // Transient camera roll micro-kick on hard washer clacks, hole dunks, fist-bumps & hard wood hits
    let rollBase = 0;
    if (kind === 'hole') {
      rollBase = 0.016 * clamped;
    } else if (kind === 'washer' && intensity >= 0.3) {
      rollBase = 0.015 * clamped;
    } else if (kind === 'wood' && intensity >= 0.62) {
      rollBase = 0.008 * clamped;
    }
    if (rollBase > 0 && rollBase >= this.rollKickStrength * 0.5) {
      this.rollKickStrength = Math.min(0.022, rollBase);
      this.rollKickElapsed = 0;
      this.rollKickSign = -this.rollKickSign;
    }
  }

  /** Tiny tactile punch + micro-roll on FPV washer release so the wrist flick feels weighty. */
  public triggerReleasePunch(powerNormalized = 0.5): void {
    const p = THREE.MathUtils.clamp(powerNormalized, 0.15, 1.0);
    this.pulseStrength = Math.max(this.pulseStrength, 0.006 + p * 0.0045);
    this.pulseElapsed = 0;
    this.pulseSign = this.activeSide === 'south' ? 1 : -1;

    this.rollKickStrength = Math.max(this.rollKickStrength, 0.0045 + p * 0.003);
    this.rollKickElapsed = 0;
    this.rollKickSign = -1;
  }

  /** Drives subtle ±1.8° horizontal gaze follow in FPV aiming tied to the aim meter. */
  public setFpvAimLookOffset(aimNormalized: number): void {
    this.fpvAimLookNorm = THREE.MathUtils.clamp(aimNormalized, -1, 1);
  }

  public startStepOnBoard(side: BoardSide, team: TeamId = 'blue'): void {
    this.activeSide = side;
    this.activeTeam = team;
    this.mode = 'step_on_board';
    this.modeTime = 0;
    this.hasTrackedWasher = false;
  }

  public startZoomToFPV(side: BoardSide, duration = 0.82, onDone?: () => void): void {
    this.activeSide = side;
    this.mode = 'zoom_to_fpv';
    this.modeTime = 0;
    this.zoomDuration = duration;
    this.zoomStartPos.copy(this.currentPos);
    this.zoomStartLook.copy(this.currentLook);
    this.onZoomComplete = onDone ?? null;
  }

  public setFpvAim(side: BoardSide): void {
    this.activeSide = side;
    this.mode = 'fpv_aim';
    this.modeTime = 0;
    this.hasTrackedWasher = false;
    this.onZoomComplete = null;
    this.fpvAimLookNorm = 0;
    this.smoothedFpvAimNorm = 0;
  }

  /** Instantly snaps camera straight into FPV aiming (used for offline animation-cancel fast-forward). */
  public snapToFpvAim(side: BoardSide): void {
    this.setFpvAim(side);
    const fpv = this.getFpvPose(side);
    this.currentPos.copy(fpv.pos);
    this.clampToIndoorBounds(this.currentPos);
    this.currentLook.copy(fpv.look);
    this.desiredPos.copy(this.currentPos);
    this.desiredLook.copy(this.currentLook);
    this.camera.position.copy(this.currentPos);
    this.camera.lookAt(this.currentLook);
  }

  public setFlightFollow(throwFromSide: BoardSide, initialPos: THREE.Vector3): void {
    this.activeSide = throwFromSide;
    this.mode = 'flight_follow';
    this.modeTime = 0;
    this.trackedWasherPos.copy(initialPos);
    this.trackedWasherVel.set(0, 0, 0);
    this.smoothedLeadOffset.set(0, 0, 0);
    this.hasTrackedWasher = true;
  }

  public updateTrackedWasher(
    pos: THREE.Vector3,
    vel?: { x: number; y: number; z: number } | null,
  ): void {
    this.trackedWasherPos.copy(pos);
    if (vel) {
      this.trackedWasherVel.set(vel.x, vel.y, vel.z);
    } else {
      this.trackedWasherVel.set(0, 0, 0);
    }
    this.hasTrackedWasher = true;
  }

  /**
   * Dramatic tight close-up framing the exact Do-Re-Mi Watch target hole and the descending
   * spinning washer during slow-mo approach, bounce & rim rattle!
   */
  public setDoReMiCloseup(targetHoleWorldPos: THREE.Vector3, washerPos: THREE.Vector3): void {
    this.doReMiHolePos.copy(targetHoleWorldPos);
    this.trackedWasherPos.copy(washerPos);
    this.trackedWasherVel.set(0, 0, 0);
    this.smoothedLeadOffset.set(0, 0, 0);
    this.hasTrackedWasher = true;
    this.mode = 'doremi_closeup';
    this.modeTime = 0;
  }

  /**
   * Celebratory hero two-shot framing BOTH teammates in front of the active board as they jog in
   * for a synchronized knuckle-to-knuckle Do-Re-Mi fist bump!
   */
  public setFistBumpCelly(side: BoardSide): void {
    this.activeSide = side;
    this.mode = 'fist_bump_celly';
    this.modeTime = 0;
    this.hasTrackedWasher = false;
  }

  public setAiSpectate(side: BoardSide, team: TeamId = 'red'): void {
    this.activeSide = side;
    this.activeTeam = team;
    this.mode = 'ai_spectate';
    this.modeTime = 0;
    this.hasTrackedWasher = false;
  }

  public setSideSwap(nextSide: BoardSide): void {
    this.activeSide = nextSide;
    this.mode = 'side_swap';
    this.modeTime = 0;
    this.hasTrackedWasher = false;
  }

  public setVictoryOrbit(): void {
    this.mode = 'victory';
    this.modeTime = 0;
    this.hasTrackedWasher = false;
  }

  public update(dt: number): void {
    this.elapsed += dt;
    this.modeTime += dt;

    // Smooth FOV transition between indoor showcase modes (title/victory) and exact baseFov in gameplay/FPV
    const targetFov = this.getTargetFov();
    if (Math.abs(this.camera.fov - targetFov) > 0.02) {
      const fovLerp = 1 - Math.exp(-5.0 * dt);
      this.camera.fov = THREE.MathUtils.lerp(this.camera.fov, targetFov, fovLerp);
      this.camera.updateProjectionMatrix();
    }

    const dirZ = this.activeSide === 'south' ? -1 : 1; // direction toward target board
    const targetBoardZ = this.activeSide === 'south' ? NORTH_BOARD_Z : SOUTH_BOARD_Z;
    const activeBoardZ = this.activeSide === 'south' ? SOUTH_BOARD_Z : NORTH_BOARD_Z;

    if (this.mode === 'title_orbit') {
      const indoorOrbit = this.indoorBounds?.titleOrbit;
      if (indoorOrbit) {
        const ang = this.elapsed * 0.17 + indoorOrbit.startAngle;
        const camY = this.isPortrait ? indoorOrbit.camYPortrait : indoorOrbit.camYDesktop;
        const lookY = this.isPortrait ? indoorOrbit.lookYPortrait : indoorOrbit.lookYDesktop;
        this.desiredPos.set(
          indoorOrbit.centerX + Math.sin(ang) * indoorOrbit.radX,
          camY + Math.sin(this.elapsed * 0.4) * 0.1,
          indoorOrbit.centerZ + Math.cos(ang) * indoorOrbit.radZ,
        );
        this.desiredLook.set(indoorOrbit.lookX, lookY, indoorOrbit.lookZ);
      } else {
        // Sweeping wide outdoor showcase showing both boards, all 4 players, and cottage bonfire/lake!
        const ang = this.elapsed * 0.19 + 0.65;
        const radX = this.isPortrait ? 6.15 : 5.8;
        const radZ = this.isPortrait ? 5.95 : 5.6;
        const camY = this.isPortrait ? 2.45 : 2.55;
        const lookY = this.isPortrait ? 0.36 : 0.72;
        this.desiredPos.set(
          Math.sin(ang) * radX,
          camY + Math.sin(this.elapsed * 0.4) * 0.22,
          Math.cos(ang) * radZ,
        );
        this.desiredLook.set(-0.22, lookY, 0);
      }
      this.lerpCamera(dt, 2.8);
    } else if (this.mode === 'step_on_board') {
      // Cool 3rd-person low-mid angle behind & slightly beside the thrower stepping onto the board!
      // Indoors, shoot from the thrower's vacated open side so the idle opponent's back NEVER blocks the frame!
      const indoorStep = this.indoorBounds?.stepOnBoard;
      const sideMag = indoorStep ? indoorStep.sideX : 1.55;
      const backOff = indoorStep ? indoorStep.backOffset : 1.45;
      const camY = indoorStep?.camY ?? 1.55;
      const openSign = indoorStep
        ? (this.activeSide === 'south' ? -1 : 1) * (this.activeTeam === 'blue' ? 1 : -1)
        : this.activeSide === 'south'
          ? 1
          : -1;
      const sideX = openSign * sideMag;
      this.desiredPos.set(sideX, camY, activeBoardZ - dirZ * backOff);
      this.desiredLook.set(0, 0.78, activeBoardZ + dirZ * 0.45);
      this.lerpCamera(dt, 4.2);
    } else if (this.mode === 'zoom_to_fpv') {
      const t = Math.min(1, this.modeTime / Math.max(0.01, this.zoomDuration));
      // Smooth easeInOutCubic
      const ease = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
      const fpv = this.getFpvPose(this.activeSide);
      this.currentPos.lerpVectors(this.zoomStartPos, fpv.pos, ease);
      this.clampToIndoorBounds(this.currentPos);
      this.currentLook.lerpVectors(this.zoomStartLook, fpv.look, ease);
      this.camera.position.copy(this.currentPos);
      this.camera.lookAt(this.currentLook);

      if (t >= 1) {
        this.mode = 'fpv_aim';
        const cb = this.onZoomComplete;
        this.onZoomComplete = null;
        cb?.();
      }
      return;
    } else if (this.mode === 'fpv_aim') {
      const fpv = this.getFpvPose(this.activeSide);
      // Subtle human breathing micro-motion + ±1.8° yaw gaze follow tied to currentAim
      const swayX = Math.sin(this.elapsed * 1.3) * 0.008;
      const swayY = Math.cos(this.elapsed * 2.1) * 0.007;
      this.desiredPos.set(fpv.pos.x + swayX, fpv.pos.y + swayY, fpv.pos.z);

      this.smoothedFpvAimNorm +=
        (this.fpvAimLookNorm - this.smoothedFpvAimNorm) * (1 - Math.exp(-11.0 * dt));
      const yawRad = -this.smoothedFpvAimNorm * THREE.MathUtils.degToRad(1.8);
      this.tmpLookDir.subVectors(fpv.look, fpv.pos);
      const cosY = Math.cos(yawRad);
      const sinY = Math.sin(yawRad);
      const rotX = this.tmpLookDir.x * cosY + this.tmpLookDir.z * sinY;
      const rotZ = -this.tmpLookDir.x * sinY + this.tmpLookDir.z * cosY;
      this.desiredLook.set(fpv.pos.x + rotX, fpv.pos.y + this.tmpLookDir.y, fpv.pos.z + rotZ);
      this.lerpCamera(dt, 8.5);
    } else if (this.mode === 'flight_follow') {
      // Glide smoothly downrange behind the washer and settle into a crisp landing showcase view of the target board!
      const progress = Math.min(1, this.modeTime / 0.95);
      const ease = 1 - Math.pow(1 - progress, 3);

      const fpv = this.getFpvPose(this.activeSide);
      // Close-up landing vantage right in front of & above the target board so you see every rim rattle!
      const closeSideX = this.activeSide === 'south' ? 0.52 : -0.52;
      this.tmpClosePos.set(closeSideX, 1.22, targetBoardZ - dirZ * 1.65);

      this.desiredPos.lerpVectors(fpv.pos, this.tmpClosePos, ease);

      if (this.hasTrackedWasher) {
        // Smooth velocity look-ahead (pos + vel * 0.14, clamped inside board corridor) so fast low-skid throws stay framed!
        const leadAlpha = 1 - Math.exp(-10.0 * dt);
        this.smoothedLeadOffset.x +=
          (this.trackedWasherVel.x * 0.14 - this.smoothedLeadOffset.x) * leadAlpha;
        this.smoothedLeadOffset.y +=
          (this.trackedWasherVel.y * 0.1 - this.smoothedLeadOffset.y) * leadAlpha;
        this.smoothedLeadOffset.z +=
          (this.trackedWasherVel.z * 0.14 - this.smoothedLeadOffset.z) * leadAlpha;

        this.tmpBoardFocus.set(0, BOARD_HEIGHT + 0.05, targetBoardZ);
        this.tmpClampedWasher.set(
          THREE.MathUtils.clamp(this.trackedWasherPos.x + this.smoothedLeadOffset.x, -1.45, 1.45),
          THREE.MathUtils.clamp(this.trackedWasherPos.y + this.smoothedLeadOffset.y, 0.06, 1.85),
          THREE.MathUtils.clamp(this.trackedWasherPos.z + this.smoothedLeadOffset.z, -3.4, 3.4),
        );
        this.desiredLook.lerpVectors(this.tmpClampedWasher, this.tmpBoardFocus, 0.4 + ease * 0.35);
      } else {
        this.desiredLook.set(0, BOARD_HEIGHT + 0.05, targetBoardZ);
      }

      this.lerpCamera(dt, 5.2);
    } else if (this.mode === 'doremi_closeup') {
      // Tight, low sports-broadcast close-up right over the target hole & descending spinning washer!
      const sideSign = this.activeSide === 'south' ? 1 : -1;
      const push = Math.min(1, this.modeTime / 1.45) * 0.09;
      const distBack = (this.isPortrait ? 0.78 : 0.66) - push;
      const distSide = (this.isPortrait ? 0.56 : 0.46) - push * 0.35;
      const camY = BOARD_HEIGHT + (this.isPortrait ? 0.44 : 0.36);

      this.desiredPos.set(
        this.doReMiHolePos.x + sideSign * distSide,
        camY,
        this.doReMiHolePos.z - dirZ * distBack,
      );

      this.tmpBoardFocus.set(
        this.doReMiHolePos.x,
        BOARD_HEIGHT + 0.03,
        this.doReMiHolePos.z,
      );
      if (this.hasTrackedWasher) {
        this.tmpClampedWasher.set(
          THREE.MathUtils.clamp(
            this.trackedWasherPos.x,
            this.doReMiHolePos.x - 0.55,
            this.doReMiHolePos.x + 0.55,
          ),
          THREE.MathUtils.clamp(this.trackedWasherPos.y, BOARD_HEIGHT - 0.04, BOARD_HEIGHT + 1.05),
          THREE.MathUtils.clamp(
            this.trackedWasherPos.z,
            this.doReMiHolePos.z - 0.65,
            this.doReMiHolePos.z + 0.65,
          ),
        );
        this.desiredLook.lerpVectors(this.tmpBoardFocus, this.tmpClampedWasher, 0.36);
      } else {
        this.desiredLook.copy(this.tmpBoardFocus);
      }

      this.lerpCamera(dt, 7.4);
    } else if (this.mode === 'fist_bump_celly') {
      // Hero two-shot facing BOTH celebrating teammates planted ±0.47m around (0, 0, cellyZ),
      // fists connecting right at (0, 1.24, cellyZ) at t = 0.85s!
      const cellyZ =
        this.activeSide === 'south' ? SOUTH_FRONT_Z - 0.62 : NORTH_FRONT_Z + 0.62;
      const baseDist = this.isPortrait ? 3.12 : 2.15;
      const beatPush = Math.min(1, this.modeTime / 0.9) * 0.2;
      const driftX =
        (this.activeSide === 'south' ? 0.18 : -0.18) +
        Math.sin(this.modeTime * 0.85) * 0.14;

      this.desiredPos.set(driftX, 1.32, cellyZ + dirZ * (baseDist - beatPush));
      this.desiredLook.set(0, 1.18, cellyZ);
      this.lerpCamera(dt, 5.8);
    } else if (this.mode === 'ai_spectate') {
      // Broadcast shoulder angle watching the AI opponent throw from the same side!
      // Indoors, frame from the thrower's vacated open side so the idle opponent doesn't block the thrower.
      const indoorAi = this.indoorBounds?.aiSpectate;
      const sideMag = indoorAi ? indoorAi.sideX : 1.45;
      const backOff = indoorAi ? indoorAi.backOffset : 1.15;
      const camY = indoorAi?.camY ?? 1.65;
      const openSign = indoorAi
        ? (this.activeSide === 'south' ? -1 : 1) * (this.activeTeam === 'blue' ? 1 : -1)
        : this.activeSide === 'south'
          ? -1
          : 1;
      const sideX = openSign * sideMag;
      this.desiredPos.set(sideX, camY, activeBoardZ - dirZ * backOff);
      this.desiredLook.set(0, 0.72, targetBoardZ * 0.45);
      this.lerpCamera(dt, 4.0);
    } else if (this.mode === 'side_swap') {
      // Smooth wide arc gliding to the opposite side (tightened cleanly inside walls indoors!)
      const fpv = this.getFpvPose(this.activeSide);
      const indoorSwap = this.indoorBounds?.sideSwap;
      if (indoorSwap) {
        this.desiredPos.set(
          this.activeSide === 'south' ? indoorSwap.southX : indoorSwap.northX,
          indoorSwap.camY,
          fpv.pos.z * indoorSwap.zScale,
        );
      } else {
        this.desiredPos.set(
          this.activeSide === 'south' ? 2.6 : -2.6,
          2.15,
          fpv.pos.z * 0.85,
        );
      }
      this.desiredLook.set(0, 0.65, 0);
      this.lerpCamera(dt, 3.2);
    } else if (this.mode === 'victory') {
      const indoorVic = this.indoorBounds?.victoryOrbit;
      const ang = this.elapsed * 0.42;
      if (indoorVic) {
        this.desiredPos.set(
          indoorVic.centerX + Math.sin(ang) * indoorVic.radX,
          indoorVic.camY,
          indoorVic.centerZ + Math.cos(ang) * indoorVic.radZ,
        );
        this.desiredLook.set(indoorVic.lookX, indoorVic.lookY, indoorVic.lookZ);
      } else {
        this.desiredPos.set(Math.sin(ang) * 4.5, 2.05, Math.cos(ang) * 4.8);
        this.desiredLook.set(0, 0.9, 0);
      }
      this.lerpCamera(dt, 3.0);
    }
  }

  private lerpCamera(dt: number, speed: number): void {
    this.clampToIndoorBounds(this.desiredPos);
    const a = 1 - Math.exp(-speed * dt);
    this.currentPos.lerp(this.desiredPos, a);
    this.clampToIndoorBounds(this.currentPos);
    this.currentLook.lerp(this.desiredLook, a);

    this.tmpFinalPos.copy(this.currentPos);
    this.tmpFinalLook.copy(this.currentLook);

    if (this.pulseStrength > 0.0002) {
      this.pulseElapsed += dt;
      const decay = Math.exp(-this.pulseElapsed * 19.0);
      const amp = this.pulseStrength * decay;
      if (amp < 0.0002) {
        this.pulseStrength = 0;
      } else {
        // Crisp downward tactile landing dip + tiny micro-settle ripple
        const dipY = -amp * Math.sin(this.pulseElapsed * 44.0 + 0.4);
        const sideX = amp * 0.35 * this.pulseSign * Math.cos(this.pulseElapsed * 56.0);
        this.tmpFinalPos.y += dipY;
        this.tmpFinalPos.x += sideX;
        this.tmpFinalLook.y += dipY * 0.65;
      }
    }

    this.clampToIndoorBounds(this.tmpFinalPos);
    this.camera.position.copy(this.tmpFinalPos);
    this.camera.lookAt(this.tmpFinalLook);

    if (this.rollKickStrength > 0.00015) {
      this.rollKickElapsed += dt;
      const rollDecay = Math.exp(-this.rollKickElapsed * 15.5);
      const rollAmp = this.rollKickStrength * rollDecay;
      if (rollAmp < 0.00015) {
        this.rollKickStrength = 0;
      } else {
        const rollRad = rollAmp * this.rollKickSign * Math.sin(this.rollKickElapsed * 36.0 + 0.25);
        this.camera.rotateZ(rollRad);
      }
    }
  }
}
