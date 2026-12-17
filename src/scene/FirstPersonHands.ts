import * as THREE from 'three';
import { MAX_FLATNESS_TILT_DEG, TEAM_COLORS, WASHER_HEIGHT } from '../game/constants';
import type { TeamId } from '../game/types';
import { createWasherMesh } from './WasherMesh';

/**
 * First-Person 3D Hands & Washers rig attached directly to the camera:
 * - Right hand grips the active washer flat (pinched frisbee-style) and VISIBLY wobbles
 *   during Phase 3 (Flatness) in sync with the level meter!
 * - Left hand holds the remaining 1 or 2 stacked washers softly at bottom-left of view!
 */
export class FirstPersonHands {
  public root = new THREE.Group();

  private rightHandGroup = new THREE.Group();
  private leftHandGroup = new THREE.Group();
  private rightWasherPivot = new THREE.Group();
  private leftStackPivot = new THREE.Group();

  private rightSleeveMat: THREE.MeshStandardMaterial;
  private leftSleeveMat: THREE.MeshStandardMaterial;

  private activeWasherMesh: THREE.Group | null = null;
  private reserveWashers: THREE.Group[] = [];
  private currentTeam: TeamId = 'blue';

  private elapsed = 0;
  private targetVisible = false;
  private visibilityBlend = 0;

  // Throw animation state
  private throwing = false;
  private throwTime = 0;
  private throwReleased = false;
  private onReleaseCallback: (() => void) | null = null;

  // Live wobble tilt [-1..1] driven during Flatness step
  private wobbleTiltNormalized = 0;
  private aimOffsetNormalized = 0;
  private powerPullNormalized = 0;

  // Responsive camera-space anchors updated from camera FOV & aspect
  private rightBaseX = 0.14;
  private rightBaseY = -0.14;
  private leftBaseX = -0.16;
  private leftBaseY = -0.18;

  constructor(camera: THREE.Camera) {
    camera.add(this.root);

    const skinMat = new THREE.MeshStandardMaterial({
      color: 0xeeb992,
      roughness: 0.68,
    });

    this.rightSleeveMat = new THREE.MeshStandardMaterial({
      color: TEAM_COLORS.blue.shirt,
      roughness: 0.8,
    });
    this.leftSleeveMat = new THREE.MeshStandardMaterial({
      color: TEAM_COLORS.blue.shirt,
      roughness: 0.8,
    });

    // --- RIGHT HAND (Throwing hand holding active washer flat in pinch grip) ---
    const rForearm = new THREE.Mesh(new THREE.CapsuleGeometry(0.044, 0.26, 6, 12), skinMat);
    rForearm.position.set(0.09, -0.11, 0.22);
    rForearm.rotation.set(1.22, -0.18, 0.35);
    this.rightHandGroup.add(rForearm);

    const rSleeve = new THREE.Mesh(new THREE.CapsuleGeometry(0.056, 0.14, 6, 12), this.rightSleeveMat);
    rSleeve.position.set(0.14, -0.18, 0.36);
    rSleeve.rotation.set(1.22, -0.18, 0.35);
    this.rightHandGroup.add(rSleeve);

    // Sculpted palm + curled fingers + thumb pinching washer edge!
    const rPalm = new THREE.Mesh(new THREE.BoxGeometry(0.088, 0.036, 0.095), skinMat);
    rPalm.position.set(0.032, -0.015, 0.068);
    rPalm.rotation.y = -0.25;
    this.rightHandGroup.add(rPalm);

    const rThumb = new THREE.Mesh(new THREE.CapsuleGeometry(0.013, 0.048, 5, 8), skinMat);
    rThumb.position.set(0.008, 0.014, 0.025);
    rThumb.rotation.set(1.3, 0, 0.45);
    this.rightHandGroup.add(rThumb);

    const rIndex = new THREE.Mesh(new THREE.CapsuleGeometry(0.011, 0.055, 5, 8), skinMat);
    rIndex.position.set(0.042, -0.012, 0.005);
    rIndex.rotation.set(1.42, -0.35, 0.15);
    this.rightHandGroup.add(rIndex);

    const rMid = new THREE.Mesh(new THREE.CapsuleGeometry(0.011, 0.052, 5, 8), skinMat);
    rMid.position.set(0.058, -0.024, 0.025);
    rMid.rotation.set(1.45, -0.25, 0.2);
    this.rightHandGroup.add(rMid);

    // Pivot right at the held washer center
    this.rightWasherPivot.position.set(-0.01, 0.004, -0.012);
    this.rightHandGroup.add(this.rightWasherPivot);

    this.rightHandGroup.position.set(0.2, -0.24, -0.48);
    this.root.add(this.rightHandGroup);

    // --- LEFT HAND (Off-hand cradling remaining 1–2 washers softly at bottom-left!) ---
    const lForearm = new THREE.Mesh(new THREE.CapsuleGeometry(0.043, 0.25, 6, 12), skinMat);
    lForearm.position.set(-0.09, -0.12, 0.22);
    lForearm.rotation.set(1.24, 0.24, -0.32);
    this.leftHandGroup.add(lForearm);

    const lSleeve = new THREE.Mesh(new THREE.CapsuleGeometry(0.055, 0.14, 6, 12), this.leftSleeveMat);
    lSleeve.position.set(-0.14, -0.19, 0.36);
    lSleeve.rotation.set(1.24, 0.24, -0.32);
    this.leftHandGroup.add(lSleeve);

    const lPalm = new THREE.Mesh(new THREE.BoxGeometry(0.088, 0.032, 0.092), skinMat);
    lPalm.position.set(-0.012, -0.02, 0.04);
    lPalm.rotation.set(0.15, 0.25, -0.18);
    this.leftHandGroup.add(lPalm);

    const lThumb = new THREE.Mesh(new THREE.CapsuleGeometry(0.013, 0.045, 5, 8), skinMat);
    lThumb.position.set(0.032, 0.008, 0.03);
    lThumb.rotation.set(1.2, 0, -0.5);
    this.leftHandGroup.add(lThumb);

    this.leftStackPivot.position.set(-0.005, 0.01, 0.015);
    this.leftHandGroup.add(this.leftStackPivot);

    this.leftHandGroup.position.set(-0.24, -0.3, -0.52);
    this.root.add(this.leftHandGroup);

    this.root.visible = false;
    this.setTeamAndRemaining('blue', 3);
  }

  /**
   * Configures sleeve color, active washer in throwing hand, and remaining stacked washers in off-hand.
   * @param remainingTotal Total washers left for this turn including the one in hand (3, 2, 1, or 0).
   */
  public setTeamAndRemaining(team: TeamId, remainingTotal: number): void {
    this.currentTeam = team;
    this.rightSleeveMat.color.setHex(TEAM_COLORS[team].shirt);
    this.leftSleeveMat.color.setHex(TEAM_COLORS[team].shirt);

    // Clear old meshes
    if (this.activeWasherMesh) {
      this.rightWasherPivot.remove(this.activeWasherMesh);
      this.activeWasherMesh = null;
    }
    for (const rw of this.reserveWashers) {
      this.leftStackPivot.remove(rw);
    }
    this.reserveWashers = [];

    if (remainingTotal >= 1) {
      this.activeWasherMesh = createWasherMesh(team);
      this.activeWasherMesh.scale.setScalar(1.08);
      this.rightWasherPivot.add(this.activeWasherMesh);
    }

    const inOffHand = Math.max(0, remainingTotal - 1);
    for (let i = 0; i < inOffHand; i++) {
      const rw = createWasherMesh(team);
      rw.scale.setScalar(1.04);
      rw.position.set(i * 0.005, i * (WASHER_HEIGHT * 1.12), -i * 0.004);
      rw.rotation.set(0.14, i * 0.8, -0.15);
      this.leftStackPivot.add(rw);
      this.reserveWashers.push(rw);
    }
  }

  public setVisible(visible: boolean): void {
    this.targetVisible = visible;
    if (visible) {
      this.root.visible = true;
    }
  }

  public setLiveInputs(aimNorm: number, powerNorm: number, flatnessNorm: number): void {
    this.aimOffsetNormalized = aimNorm;
    this.powerPullNormalized = powerNorm;
    this.wobbleTiltNormalized = flatnessNorm;
  }

  /**
   * Plays a snappy frisbee wrist-flick throw animation and invokes `onRelease` at peak release!
   */
  public playThrowAnimation(onRelease: () => void): void {
    this.throwing = true;
    this.throwTime = 0;
    this.throwReleased = false;
    this.onReleaseCallback = onRelease;
  }

  /**
   * Adapts hand positions to the active camera's vertical FOV and aspect ratio
   * so both hands + washers frame cleanly above the bottom 3-touch HUD on narrow
   * mobile portrait screens AND wide desktop monitors!
   */
  public updateViewport(camera: THREE.PerspectiveCamera): void {
    const depth = 0.5;
    const halfH = depth * Math.tan(THREE.MathUtils.degToRad(camera.fov * 0.5));
    const halfW = halfH * camera.aspect;

    this.rightBaseX = Math.min(halfW * 0.52, 0.19);
    this.rightBaseY = -halfH * 0.34;
    this.leftBaseX = -Math.min(halfW * 0.62, 0.23);
    this.leftBaseY = -halfH * 0.42;
  }

  public update(dt: number): void {
    this.elapsed += dt;

    // Smooth slide-in / slide-out visibility transition
    const target = this.targetVisible ? 1 : 0;
    this.visibilityBlend += (target - this.visibilityBlend) * (1 - Math.exp(-10 * dt));
    if (!this.targetVisible && this.visibilityBlend < 0.02) {
      this.root.visible = false;
      return;
    }

    const slideDown = (1 - this.visibilityBlend) * 0.35;
    const breathY = Math.sin(this.elapsed * 2.3) * 0.0045;
    const breathX = Math.cos(this.elapsed * 1.4) * 0.0025;

    // Right throwing hand base pose + subtle aim / power pullback!
    let rx = this.rightBaseX + this.aimOffsetNormalized * 0.026 + breathX;
    let ry = this.rightBaseY - slideDown + breathY - this.powerPullNormalized * 0.024;
    let rz = -0.49 + this.powerPullNormalized * 0.055;
    let rRotX = 0.08 - this.powerPullNormalized * 0.14;
    let rRotY = -this.aimOffsetNormalized * 0.16;
    let rRotZ = 0;

    if (this.throwing) {
      this.throwTime += dt;
      if (this.throwTime < 0.09) {
        // Quick anticipation pullback
        const k = this.throwTime / 0.09;
        rz += k * 0.09;
        ry -= k * 0.035;
        rRotX -= k * 0.18;
      } else if (this.throwTime < 0.24) {
        // Crisp forward frisbee snap!
        const k = (this.throwTime - 0.09) / 0.15;
        const ease = 1 - (1 - k) * (1 - k);
        rz += 0.09 - ease * 0.24;
        ry += -0.035 + ease * 0.11;
        rRotX += -0.18 + ease * 0.45;
        rRotY += ease * 0.22;

        if (!this.throwReleased && k >= 0.48) {
          this.throwReleased = true;
          if (this.activeWasherMesh) {
            this.activeWasherMesh.visible = false;
          }
          const cb = this.onReleaseCallback;
          this.onReleaseCallback = null;
          cb?.();
        }
      } else if (this.throwTime < 0.48) {
        // Smooth follow-through settle
        const k = (this.throwTime - 0.24) / 0.24;
        rz += -0.15 * (1 - k);
        ry += 0.075 * (1 - k);
        rRotX += 0.27 * (1 - k);
      } else {
        this.throwing = false;
      }
    }

    this.rightHandGroup.position.set(rx, ry, rz);
    this.rightHandGroup.rotation.set(rRotX, rRotY, rRotZ);

    // Live 3D flatness wobble on the held washer!
    const tiltRad = (this.wobbleTiltNormalized * MAX_FLATNESS_TILT_DEG * Math.PI) / 180;
    this.rightWasherPivot.rotation.set(
      tiltRad * 0.32,
      Math.sin(this.elapsed * 3.0) * 0.05,
      -tiltRad,
    );

    // Left off-hand gentle resting pose at lower-left cradling remaining stacked washers!
    this.leftHandGroup.position.set(
      this.leftBaseX - breathX,
      this.leftBaseY - slideDown - breathY * 0.8,
      -0.52,
    );
    this.leftHandGroup.rotation.set(0.12, 0.22, -0.06);
  }
}
