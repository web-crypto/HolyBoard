import * as THREE from 'three';
import {
  BOARD_HEIGHT,
  NORTH_BOARD_Z,
  NORTH_FRONT_Z,
  SOUTH_BOARD_Z,
  SOUTH_FRONT_Z,
} from '../game/constants';
import type { BoardSide } from '../game/types';

export type CameraMode =
  | 'title_orbit'
  | 'step_on_board'
  | 'zoom_to_fpv'
  | 'fpv_aim'
  | 'flight_follow'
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
  private elapsed = 0;
  private modeTime = 0;

  // Transition start snapshots for crisp eased zooms
  private zoomStartPos = new THREE.Vector3();
  private zoomStartLook = new THREE.Vector3();
  private zoomDuration = 0.85;
  private onZoomComplete: (() => void) | null = null;

  // Flight follow target
  private trackedWasherPos = new THREE.Vector3();
  private hasTrackedWasher = false;

  constructor(camera: THREE.PerspectiveCamera) {
    this.camera = camera;
    this.camera.position.copy(this.currentPos);
    this.camera.lookAt(this.currentLook);
  }

  public updateAspect(width: number, height: number): void {
    const aspect = width / Math.max(1, height);
    this.camera.aspect = aspect;
    // Slightly wider vertical FOV on narrow portrait phones so hands + full opposite board frame cleanly!
    this.camera.fov = aspect < 0.78 ? 58 : aspect < 1.1 ? 52 : 46;
    this.camera.updateProjectionMatrix();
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
  }

  public startStepOnBoard(side: BoardSide): void {
    this.activeSide = side;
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
  }

  public setFlightFollow(throwFromSide: BoardSide, initialPos: THREE.Vector3): void {
    this.activeSide = throwFromSide;
    this.mode = 'flight_follow';
    this.modeTime = 0;
    this.trackedWasherPos.copy(initialPos);
    this.hasTrackedWasher = true;
  }

  public updateTrackedWasher(pos: THREE.Vector3): void {
    this.trackedWasherPos.copy(pos);
    this.hasTrackedWasher = true;
  }

  public setAiSpectate(side: BoardSide): void {
    this.activeSide = side;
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

    const dirZ = this.activeSide === 'south' ? -1 : 1; // direction toward target board
    const targetBoardZ = this.activeSide === 'south' ? NORTH_BOARD_Z : SOUTH_BOARD_Z;
    const activeBoardZ = this.activeSide === 'south' ? SOUTH_BOARD_Z : NORTH_BOARD_Z;

    if (this.mode === 'title_orbit') {
      // Sweeping wide showcase showing both boards, all 4 players, and cottage bonfire/lake!
      const ang = this.elapsed * 0.19 + 0.65;
      this.desiredPos.set(Math.sin(ang) * 5.8, 2.55 + Math.sin(this.elapsed * 0.4) * 0.25, Math.cos(ang) * 5.6);
      this.desiredLook.set(-0.25, 0.72, 0);
      this.lerpCamera(dt, 2.8);
    } else if (this.mode === 'step_on_board') {
      // Cool 3rd-person low-mid angle behind & slightly beside the thrower stepping onto the board!
      const sideX = this.activeSide === 'south' ? 1.55 : -1.55;
      this.desiredPos.set(sideX, 1.55, activeBoardZ - dirZ * 1.45);
      this.desiredLook.set(0, 0.78, activeBoardZ + dirZ * 0.45);
      this.lerpCamera(dt, 4.2);
    } else if (this.mode === 'zoom_to_fpv') {
      const t = Math.min(1, this.modeTime / Math.max(0.01, this.zoomDuration));
      // Smooth easeInOutCubic
      const ease = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
      const fpv = this.getFpvPose(this.activeSide);
      this.currentPos.lerpVectors(this.zoomStartPos, fpv.pos, ease);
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
      // Subtle human breathing micro-motion
      const swayX = Math.sin(this.elapsed * 1.3) * 0.008;
      const swayY = Math.cos(this.elapsed * 2.1) * 0.007;
      this.desiredPos.set(fpv.pos.x + swayX, fpv.pos.y + swayY, fpv.pos.z);
      this.desiredLook.copy(fpv.look);
      this.lerpCamera(dt, 8.5);
    } else if (this.mode === 'flight_follow') {
      // Glide smoothly downrange behind the washer and settle into a crisp landing showcase view of the target board!
      const progress = Math.min(1, this.modeTime / 0.95);
      const ease = 1 - Math.pow(1 - progress, 3);

      const fpv = this.getFpvPose(this.activeSide);
      // Close-up landing vantage right in front of & above the target board so you see every rim rattle!
      const closeSideX = this.activeSide === 'south' ? 0.52 : -0.52;
      const closePos = new THREE.Vector3(
        closeSideX,
        1.22,
        targetBoardZ - dirZ * 1.65,
      );

      this.desiredPos.lerpVectors(fpv.pos, closePos, ease);

      if (this.hasTrackedWasher) {
        // Blend look target smoothly between the flying washer and the target board center
        const boardFocus = new THREE.Vector3(0, BOARD_HEIGHT + 0.05, targetBoardZ);
        const clampedWasher = new THREE.Vector3(
          THREE.MathUtils.clamp(this.trackedWasherPos.x, -1.6, 1.6),
          THREE.MathUtils.clamp(this.trackedWasherPos.y, 0.05, 1.8),
          THREE.MathUtils.clamp(this.trackedWasherPos.z, -3.6, 3.6),
        );
        this.desiredLook.lerpVectors(clampedWasher, boardFocus, 0.42 + ease * 0.35);
      } else {
        this.desiredLook.set(0, BOARD_HEIGHT + 0.05, targetBoardZ);
      }

      this.lerpCamera(dt, 5.2);
    } else if (this.mode === 'ai_spectate') {
      // Broadcast shoulder angle watching the AI opponent throw from the same side!
      const sideX = this.activeSide === 'south' ? -1.45 : 1.45;
      this.desiredPos.set(sideX, 1.65, activeBoardZ - dirZ * 1.15);
      this.desiredLook.set(0, 0.72, targetBoardZ * 0.45);
      this.lerpCamera(dt, 4.0);
    } else if (this.mode === 'side_swap') {
      // Smooth wide arc gliding to the opposite side!
      const fpv = this.getFpvPose(this.activeSide);
      this.desiredPos.set(
        this.activeSide === 'south' ? 2.6 : -2.6,
        2.15,
        fpv.pos.z * 0.85,
      );
      this.desiredLook.set(0, 0.65, 0);
      this.lerpCamera(dt, 3.2);
    } else if (this.mode === 'victory') {
      const ang = this.elapsed * 0.42;
      this.desiredPos.set(Math.sin(ang) * 4.5, 2.05, Math.cos(ang) * 4.8);
      this.desiredLook.set(0, 0.9, 0);
      this.lerpCamera(dt, 3.0);
    }
  }

  private lerpCamera(dt: number, speed: number): void {
    const a = 1 - Math.exp(-speed * dt);
    this.currentPos.lerp(this.desiredPos, a);
    this.currentLook.lerp(this.desiredLook, a);
    this.camera.position.copy(this.currentPos);
    this.camera.lookAt(this.currentLook);
  }
}
