import * as THREE from 'three';
import { MAX_FLATNESS_TILT_DEG, TEAM_COLORS, WASHER_HEIGHT } from '../game/constants';
import type { TeamId } from '../game/types';
import type { HolyBoardAssets } from './AssetLoader';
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

  private activeWasherMesh: THREE.Group | null = null;
  private reserveWashers: THREE.Group[] = [];

  private elapsed = 0;
  private targetVisible = false;
  private visibilityBlend = 0;

  // Throw animation state
  private throwing = false;
  private throwTime = 0;
  private throwReleased = false;
  private onReleaseCallback: (() => void) | null = null;

  // Live meter coupling
  private wobbleTiltNormalized = 0;
  private aimOffsetNormalized = 0;
  private powerPullNormalized = 0;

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

    // Collect sleeve materials so we can tint sleeves to match active team Blue/Red!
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
    }
  }

  public setLiveInputs(aimNorm: number, powerNorm: number, flatnessNorm: number): void {
    this.aimOffsetNormalized = aimNorm;
    this.powerPullNormalized = powerNorm;
    this.wobbleTiltNormalized = flatnessNorm;
  }

  public playThrowAnimation(onRelease: () => void): void {
    this.throwing = true;
    this.throwTime = 0;
    this.throwReleased = false;
    this.onReleaseCallback = onRelease;
  }

  public update(dt: number): void {
    this.elapsed += dt;

    const target = this.targetVisible ? 1 : 0;
    this.visibilityBlend += (target - this.visibilityBlend) * (1 - Math.exp(-10 * dt));
    if (!this.targetVisible && this.visibilityBlend < 0.02) {
      this.root.visible = false;
      return;
    }

    const slideDown = (1 - this.visibilityBlend) * 0.35;
    const breathY = Math.sin(this.elapsed * 2.2) * 0.0042;
    const breathX = Math.cos(this.elapsed * 1.35) * 0.0022;

    let rx = this.rightBaseX + this.aimOffsetNormalized * 0.024 + breathX;
    let ry = this.rightBaseY - slideDown + breathY - this.powerPullNormalized * 0.022;
    let rz = -0.49 + this.powerPullNormalized * 0.052;
    let rRotX = 0.06 - this.powerPullNormalized * 0.14;
    let rRotY = -this.aimOffsetNormalized * 0.15;
    let rRotZ = 0;

    if (this.throwing) {
      this.throwTime += dt;
      if (this.throwTime < 0.09) {
        const k = this.throwTime / 0.09;
        rz += k * 0.085;
        ry -= k * 0.032;
        rRotX -= k * 0.16;
      } else if (this.throwTime < 0.24) {
        const k = (this.throwTime - 0.09) / 0.15;
        const ease = 1 - (1 - k) * (1 - k);
        rz += 0.085 - ease * 0.23;
        ry += -0.032 + ease * 0.105;
        rRotX += -0.16 + ease * 0.42;
        rRotY += ease * 0.2;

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
        const k = (this.throwTime - 0.24) / 0.24;
        rz += -0.145 * (1 - k);
        ry += 0.073 * (1 - k);
        rRotX += 0.26 * (1 - k);
      } else {
        this.throwing = false;
      }
    }

    this.rightHandGroup.position.set(rx, ry, rz);
    this.rightHandGroup.rotation.set(rRotX, rRotY, rRotZ);

    // Live 3D flatness wobble synced 1:1 with the HUD level meter!
    const tiltRad = (this.wobbleTiltNormalized * MAX_FLATNESS_TILT_DEG * Math.PI) / 180;
    this.rightWasherPivot.rotation.set(
      tiltRad * 0.3,
      Math.sin(this.elapsed * 2.8) * 0.04,
      -tiltRad,
    );

    this.leftHandGroup.position.set(
      this.leftBaseX - breathX,
      this.leftBaseY - slideDown - breathY * 0.8,
      -0.52,
    );
    this.leftHandGroup.rotation.set(0.1, 0.18, -0.05);
  }
}
