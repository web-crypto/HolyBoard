import * as THREE from 'three';
import { MAX_FLATNESS_TILT_DEG, TEAM_COLORS, WASHER_HEIGHT } from '../game/constants';
import type { TeamId, ThrowArc } from '../game/types';
import type { HolyBoardAssets } from './AssetLoader';
import { upgradeSkinMaterial } from './SkinShading';
import { createWasherMesh } from './WasherMesh';

/**
 * First-Person Sculpted 3D Hands & Flat Steel Washers Rig (loaded from Blender fpv_hands.glb):
 * - Right hand: sculpted palm, curved thumb & 4 articulated fingers pinching the flat 5.6 mm steel washer
 *   in a natural frisbee toss grip, with forearm & rolled sleeve extending cleanly below frame!
 * - Left hand: cupped sculpted palm cradling the remaining 1–2 flat stacked washers.
 */
export class FirstPersonHands {
  public root = new THREE.Group();

  private rightHandGroup = new THREE.Group();
  private leftHandGroup = new THREE.Group();
  private rightWasherPivot = new THREE.Group();
  private leftStackPivot = new THREE.Group();

  private sleeveMaterials: THREE.MeshStandardMaterial[] = [];
  private releaseMorphBindings: Array<{ mesh: THREE.Mesh; idx: number }> = [];
  private flexMorphBindings: Array<{ mesh: THREE.Mesh; idx: number }> = [];
  private releaseMorphWeight = 0;
  private flexMorphWeight = 0;
  private leftReloadDip = 0;

  private activeWasherMesh: THREE.Group | null = null;
  private reserveWashers: THREE.Group[] = [];

  private elapsed = 0;
  private targetVisible = false;
  private visibilityBlend = 0;

  // Throw animation state (~420ms total: wind-up -> release at k=0.48 -> ~220ms visible follow-through!)
  private throwing = false;
  private throwTime = 0;
  private throwReleased = false;
  private onReleaseCallback: (() => void) | null = null;
  private onFollowThroughDoneCallback: (() => void) | null = null;

  // Live meter & shot-arc coupling
  private wobbleTiltNormalized = 0;
  private aimOffsetNormalized = 0;
  private powerPullNormalized = 0;
  private targetArcPitch = 0;
  private currentArcPitch = 0;
  private targetArcDropY = 0;
  private currentArcDropY = 0;

  // Responsive camera-space anchors updated from FOV & aspect
  private rightBaseX = 0.14;
  private rightBaseY = -0.14;
  private leftBaseX = -0.16;
  private leftBaseY = -0.18;

  constructor(camera: THREE.Camera, assets: HolyBoardAssets) {
    camera.add(this.root);

    const handsScene = assets.models.fpvHands.clone(true);
    const rightRig = handsScene.getObjectByName('RightHandRig');
    const leftRig = handsScene.getObjectByName('LeftHandRig');

    // Collect sleeve materials (team tint), upgrade HandSkin with micro-pore SSS, and bind finger-release morph targets!
    handsScene.traverse((obj) => {
      if ((obj as THREE.Mesh).isMesh) {
        const mesh = obj as THREE.Mesh;
        mesh.castShadow = false;
        mesh.receiveShadow = true;
        const mat = mesh.material as THREE.MeshStandardMaterial;
        if (mat?.name === 'SleeveMat') {
          const cloned = mat.clone();
          mesh.material = cloned;
          this.sleeveMaterials.push(cloned);
        } else if (mat?.name === 'HandSkin') {
          const cloned = mat.clone();
          upgradeSkinMaterial(cloned, { normalStrength: 0.24, sssStrength: 0.36 });
          mesh.material = cloned;
        }

        // Bind articulated glTF morph targets ("ReleaseOpen" & "WristFlatnessFlex") if present
        const dict = mesh.morphTargetDictionary;
        if (dict && mesh.morphTargetInfluences) {
          if (typeof dict['ReleaseOpen'] === 'number') {
            this.releaseMorphBindings.push({ mesh, idx: dict['ReleaseOpen'] });
          }
          if (typeof dict['WristFlatnessFlex'] === 'number') {
            this.flexMorphBindings.push({ mesh, idx: dict['WristFlatnessFlex'] });
          }
        }
      }
    });

    if (rightRig) {
      rightRig.position.set(0, 0, 0);
      this.rightHandGroup.add(rightRig);
    }
    if (leftRig) {
      leftRig.position.set(0, 0, 0);
      this.leftHandGroup.add(leftRig);
    }

    // Active flat steel washer sits right inside the sculpted thumb-and-index pinch at origin!
    this.rightWasherPivot.position.set(-0.008, 0.003, 0.005);
    this.rightHandGroup.add(this.rightWasherPivot);

    // Remaining stacked flat steel washers rest dead-flush inside the sculpted cupped left palm!
    this.leftStackPivot.position.set(-0.004, -0.005, -0.008);
    this.leftHandGroup.add(this.leftStackPivot);

    this.root.add(this.rightHandGroup);
    this.root.add(this.leftHandGroup);

    this.root.visible = false;
    this.setTeamAndRemaining('blue', 3);
  }

  public updateViewport(camera: THREE.PerspectiveCamera): void {
    const depth = 0.5;
    const halfH = depth * Math.tan(THREE.MathUtils.degToRad(camera.fov * 0.5));
    const halfW = halfH * camera.aspect;

    this.rightBaseX = Math.min(halfW * 0.48, 0.18);
    this.rightBaseY = -halfH * 0.34;
    this.leftBaseX = -Math.min(halfW * 0.56, 0.21);
    this.leftBaseY = -halfH * 0.41;
  }

  public setTeamAndRemaining(team: TeamId, remainingTotal: number): void {
    this.throwing = false;
    this.throwTime = 0;
    this.throwReleased = false;
    this.onReleaseCallback = null;
    this.onFollowThroughDoneCallback = null;
    this.releaseMorphWeight = 0;
    this.leftReloadDip = remainingTotal < 3 ? 1.0 : 0.0;

    const shirtHex = TEAM_COLORS[team].shirt;
    for (const m of this.sleeveMaterials) {
      m.color.setHex(shirtHex);
    }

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
      this.activeWasherMesh.scale.setScalar(1.06);
      this.rightWasherPivot.add(this.activeWasherMesh);
    }

    const inOffHand = Math.max(0, remainingTotal - 1);
    for (let i = 0; i < inOffHand; i++) {
      const rw = createWasherMesh(team);
      rw.scale.setScalar(1.04);
      // Thin realistic 5.6mm stacked flat steel washers resting flush in the cupped left palm!
      rw.position.set(i * 0.004, i * (WASHER_HEIGHT * 1.12), -i * 0.003);
      rw.rotation.set(0.10, i * 0.9, -0.10);
      this.leftStackPivot.add(rw);
      this.reserveWashers.push(rw);
    }
  }

  public setVisible(visible: boolean): void {
    this.targetVisible = visible;
    if (visible) {
      this.root.visible = true;
    } else {
      this.throwing = false;
      this.throwReleased = false;
      this.onReleaseCallback = null;
      this.onFollowThroughDoneCallback = null;
    }
  }

  public isThrowing(): boolean {
    return this.throwing;
  }

  /** Subtly pitches the throwing wrist & held steel washer to preview Low Skid / Classic / High Lob! */
  public setSelectedArc(arc: ThrowArc): void {
    if (arc === 'low') {
      this.targetArcPitch = -0.15;
      this.targetArcDropY = -0.015;
    } else if (arc === 'high') {
      this.targetArcPitch = 0.23;
      this.targetArcDropY = 0.016;
    } else {
      this.targetArcPitch = 0;
      this.targetArcDropY = 0;
    }
  }

  public setLiveInputs(aimNorm: number, powerNorm: number, flatnessNorm: number): void {
    this.aimOffsetNormalized = aimNorm;
    this.powerPullNormalized = powerNorm;
    this.wobbleTiltNormalized = flatnessNorm;
  }

  public playThrowAnimation(onRelease: () => void, onFollowThroughDone?: () => void): void {
    this.throwing = true;
    this.throwTime = 0;
    this.throwReleased = false;
    this.onReleaseCallback = onRelease;
    this.onFollowThroughDoneCallback = onFollowThroughDone ?? null;
  }

  public update(dt: number): void {
    this.elapsed += dt;

    const target = this.targetVisible ? 1 : 0;
    this.visibilityBlend += (target - this.visibilityBlend) * (1 - Math.exp(-10 * dt));
    if (!this.targetVisible && this.visibilityBlend < 0.02) {
      this.root.visible = false;
      return;
    }

    const arcLerp = 1 - Math.exp(-12 * dt);
    this.currentArcPitch += (this.targetArcPitch - this.currentArcPitch) * arcLerp;
    this.currentArcDropY += (this.targetArcDropY - this.currentArcDropY) * arcLerp;

    const slideDown = (1 - this.visibilityBlend) * 0.35;
    const breathY = Math.sin(this.elapsed * 2.2) * 0.0042;
    const breathX = Math.cos(this.elapsed * 1.35) * 0.0022;

    let rx = this.rightBaseX + this.aimOffsetNormalized * 0.024 + breathX;
    let ry =
      this.rightBaseY - slideDown + breathY - this.powerPullNormalized * 0.022 + this.currentArcDropY;
    let rz = -0.49 + this.powerPullNormalized * 0.052;
    let rRotX = 0.06 - this.powerPullNormalized * 0.14 + this.currentArcPitch * 0.55;
    let rRotY = -this.aimOffsetNormalized * 0.15;
    let rRotZ = 0;

    if (this.throwing) {
      const totalDur = 0.42; // Release at k = 0.48 (~202ms), leaving ~218ms (~220ms) visible follow-through!
      this.throwTime += dt;
      const k = Math.min(1, this.throwTime / totalDur);

      if (k < 0.26) {
        // Phase 1: Crisp ease-in-back anticipation wind-up
        const t = k / 0.26;
        const c1 = 1.45;
        const c3 = c1 + 1;
        const easeBack = Math.max(-0.12, c3 * t * t * t - c1 * t * t);
        rz += easeBack * 0.092;
        ry -= easeBack * 0.036;
        rx += easeBack * 0.012;
        rRotX -= easeBack * 0.2;
        rRotZ += easeBack * 0.09;
      } else if (k < 0.48) {
        // Phase 2: Whip-forward acceleration straight into release at k = 0.48
        const t = (k - 0.26) / 0.22;
        const whip = t * t * (2.2 - 1.2 * t);
        rz += 0.092 - whip * 0.205;
        ry += -0.036 + whip * 0.095;
        rx += 0.012 - whip * 0.026;
        rRotX += -0.2 + whip * 0.36;
        rRotY += whip * 0.15;
        rRotZ += 0.09 - whip * 0.16;
      } else {
        // Release washer cleanly at k >= 0.48 while keeping throwing hand visible!
        if (!this.throwReleased) {
          this.throwReleased = true;
          if (this.activeWasherMesh) {
            this.activeWasherMesh.visible = false;
          }
          const cb = this.onReleaseCallback;
          this.onReleaseCallback = null;
          cb?.();
        }

        // Phase 3: Ease-out-cubic wrist-snap follow-through (k = 0.48..1.0, ~220ms visible post-release!)
        const ft = Math.min(1, (k - 0.48) / 0.52);
        const easeOut = 1 - Math.pow(1 - ft, 3);
        const relax = ft > 0.72 ? (ft - 0.72) / 0.28 : 0;
        const relaxEase = relax * relax;

        const peakZ = -0.113 - easeOut * 0.068;
        const peakY = 0.059 + easeOut * (0.044 + this.currentArcPitch * 0.09);
        const peakX = -0.014 - easeOut * 0.028;
        const peakRotX = 0.16 + easeOut * (0.24 + this.currentArcPitch * 0.35);
        const peakRotY = 0.15 + easeOut * 0.14;
        const peakRotZ = -0.07 - easeOut * 0.16;

        rz += peakZ * (1 - relaxEase * 0.22);
        ry += peakY * (1 - relaxEase * 0.32);
        rx += peakX * (1 - relaxEase * 0.2);
        rRotX += peakRotX * (1 - relaxEase * 0.25);
        rRotY += peakRotY * (1 - relaxEase * 0.2);
        rRotZ += peakRotZ * (1 - relaxEase * 0.2);

        if (k >= 1) {
          this.throwing = false;
          const doneCb = this.onFollowThroughDoneCallback;
          this.onFollowThroughDoneCallback = null;
          doneCb?.();
        }
      }
    }

    this.rightHandGroup.position.set(rx, ry, rz);
    this.rightHandGroup.rotation.set(rRotX, rRotY, rRotZ);

    // Drive articulated finger-release morph targets (`ReleaseOpen` & `WristFlatnessFlex`)!
    let targetReleaseMorph = 0;
    if (this.throwing) {
      const k = Math.min(1, this.throwTime / 0.42);
      if (k >= 0.42) {
        const openT = Math.min(1, (k - 0.42) / 0.22);
        const relaxT = k > 0.8 ? (k - 0.8) / 0.2 : 0;
        targetReleaseMorph = (1 - Math.pow(1 - openT, 3)) * (1 - relaxT * 0.25);
      }
    }
    const targetFlexMorph = this.throwing
      ? 0
      : Math.min(1, Math.abs(this.wobbleTiltNormalized) * 0.85);
    this.releaseMorphWeight += (targetReleaseMorph - this.releaseMorphWeight) * (1 - Math.exp(-26 * dt));
    this.flexMorphWeight += (targetFlexMorph - this.flexMorphWeight) * (1 - Math.exp(-16 * dt));

    for (const b of this.releaseMorphBindings) {
      if (b.mesh.morphTargetInfluences) {
        b.mesh.morphTargetInfluences[b.idx] = this.releaseMorphWeight;
      }
    }
    for (const b of this.flexMorphBindings) {
      if (b.mesh.morphTargetInfluences) {
        b.mesh.morphTargetInfluences[b.idx] = this.flexMorphWeight;
      }
    }

    // Live 3D flatness wobble + subtle arc preview pitch synced 1:1 with the HUD meters!
    const tiltRad = (this.wobbleTiltNormalized * MAX_FLATNESS_TILT_DEG * Math.PI) / 180;
    this.rightWasherPivot.rotation.set(
      tiltRad * 0.3 + this.currentArcPitch * 0.65,
      Math.sin(this.elapsed * 2.8) * 0.04,
      -tiltRad,
    );

    // Subtle secondary off-hand dip as the next washer is pulled from the reserve stack
    this.leftReloadDip = Math.max(0, this.leftReloadDip - dt * 2.8);
    const reloadCurve = Math.sin(this.leftReloadDip * Math.PI);

    this.leftHandGroup.position.set(
      this.leftBaseX - breathX + reloadCurve * 0.024,
      this.leftBaseY - slideDown - breathY * 0.8 - reloadCurve * 0.028,
      -0.52 + reloadCurve * 0.025,
    );
    this.leftHandGroup.rotation.set(0.1 + reloadCurve * 0.14, 0.18 - reloadCurve * 0.12, -0.05);
  }
}
