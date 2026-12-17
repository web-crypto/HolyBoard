import * as THREE from 'three';
import {
  BOARD_HEIGHT,
  HOLE_RADIUS,
  MAX_AIM_ANGLE_RAD,
  NORTH_FRONT_Z,
  SOUTH_FRONT_Z,
  TEAM_COLORS,
  THROW_GAP,
  getBoardHoleWorldPositions,
} from '../game/constants';
import type { BoardSide, TeamId } from '../game/types';

/**
 * Subtle, refined 3D Aiming Pointer + Do-Re-Mi Watch Target Hole Halo:
 * - Compact, semi-transparent directional dashes starting cleanly ahead of the thrower's hands & HUD
 * - Crisp small arrowhead resting softly just in front of the target board
 * - Optional pulsing golden ring around the exact target hole during Do-Re-Mi Watch!
 */
export class AimIndicator {
  public group = new THREE.Group();
  private pivot = new THREE.Group();
  private dashes: THREE.Mesh[] = [];
  private arrowTip: THREE.Mesh;
  private mat: THREE.MeshBasicMaterial;
  private tipMat: THREE.MeshBasicMaterial;

  // Pulsing golden target-hole halo (lives directly in scene so it stays visible through power/flatness/flight!)
  private targetHoleHalo: THREE.Mesh;
  private targetHoleMat: THREE.MeshBasicMaterial;

  private elapsed = 0;

  constructor(scene: THREE.Scene) {
    this.group.add(this.pivot);

    this.mat = new THREE.MeshBasicMaterial({
      color: TEAM_COLORS.blue.hex,
      transparent: true,
      opacity: 0.42,
      side: THREE.DoubleSide,
      depthWrite: false,
    });

    this.tipMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.65,
      side: THREE.DoubleSide,
      depthWrite: false,
    });

    // Subtle thin dashed markers starting 1.55m forward (well past the bottom HUD & hands!)
    const dashGeo = new THREE.PlaneGeometry(0.014, 0.14);
    dashGeo.rotateX(-Math.PI / 2);

    for (let i = 0; i < 6; i++) {
      const m = new THREE.Mesh(dashGeo, this.mat);
      m.position.set(0, 0.03, -(1.55 + i * 0.36));
      this.pivot.add(m);
      this.dashes.push(m);
    }

    // Small refined arrowhead just in front of the target board edge
    const tipShape = new THREE.Shape();
    tipShape.moveTo(0, 0.075);
    tipShape.lineTo(0.055, -0.035);
    tipShape.lineTo(0, -0.01);
    tipShape.lineTo(-0.055, -0.035);
    tipShape.closePath();
    const tipGeo = new THREE.ShapeGeometry(tipShape);
    tipGeo.rotateX(-Math.PI / 2);
    this.arrowTip = new THREE.Mesh(tipGeo, this.tipMat);
    this.arrowTip.position.set(0, BOARD_HEIGHT + 0.02, -(THROW_GAP - 0.08));
    this.pivot.add(this.arrowTip);

    this.group.visible = false;
    scene.add(this.group);

    // Subtle pulsing golden halo ring highlighting the exact hole needed on Do-Re-Mi Watch!
    const haloGeo = new THREE.RingGeometry(HOLE_RADIUS + 0.007, HOLE_RADIUS + 0.022, 36);
    haloGeo.rotateX(-Math.PI / 2);
    this.targetHoleMat = new THREE.MeshBasicMaterial({
      color: new THREE.Color(1.35, 1.02, 0.22), // Subtle selective-bloom gold!
      transparent: true,
      opacity: 0.72,
      side: THREE.DoubleSide,
      depthWrite: false,
      toneMapped: false,
    });
    this.targetHoleHalo = new THREE.Mesh(haloGeo, this.targetHoleMat);
    this.targetHoleHalo.visible = false;
    this.targetHoleHalo.renderOrder = 3;
    scene.add(this.targetHoleHalo);
  }

  public setTargetHoleHint(throwFromSide: BoardSide, hole: 1 | 3 | 5 | null): void {
    if (!hole) {
      this.targetHoleHalo.visible = false;
      return;
    }
    const targetSide: BoardSide = throwFromSide === 'south' ? 'north' : 'south';
    const holeSpec = getBoardHoleWorldPositions(targetSide).find((h) => h.value === hole);
    if (!holeSpec) {
      this.targetHoleHalo.visible = false;
      return;
    }
    this.targetHoleHalo.position.set(holeSpec.x, BOARD_HEIGHT + 0.004, holeSpec.z);
    this.targetHoleHalo.visible = true;
  }

  public configure(side: BoardSide, team: TeamId, visible: boolean): void {
    this.group.visible = visible;
    const frontZ = side === 'south' ? SOUTH_FRONT_Z : NORTH_FRONT_Z;
    this.group.position.set(0, 0, frontZ);
    this.group.rotation.y = side === 'south' ? 0 : Math.PI;
    this.mat.color.setHex(TEAM_COLORS[team].hex);
  }

  public setAim(aimNormalized: number, locked: boolean): void {
    this.pivot.rotation.y = -aimNormalized * MAX_AIM_ANGLE_RAD;
    this.mat.opacity = locked ? 0.18 : 0.44;
    this.tipMat.opacity = locked ? 0.25 : 0.68;
  }

  public update(dt: number): void {
    this.elapsed += dt;

    if (this.targetHoleHalo.visible) {
      const pulse = 0.5 + 0.5 * Math.sin(this.elapsed * 5.2);
      const scale = 0.96 + pulse * 0.14;
      this.targetHoleHalo.scale.set(scale, 1, scale);
      this.targetHoleMat.opacity = 0.45 + pulse * 0.42;
    }

    if (!this.group.visible) return;
    const startZ = 1.55;
    const span = THROW_GAP - 0.25 - startZ;
    this.dashes.forEach((d, idx) => {
      const offset = ((idx / this.dashes.length) + this.elapsed * 0.28) % 1;
      d.position.z = -(startZ + offset * span);
      const fade = Math.sin(offset * Math.PI);
      d.scale.set(1, 1, 0.6 + fade * 0.5);
    });
  }
}
