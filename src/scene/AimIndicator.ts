import * as THREE from 'three';
import {
  BOARD_HEIGHT,
  MAX_AIM_ANGLE_RAD,
  NORTH_FRONT_Z,
  SOUTH_FRONT_Z,
  TEAM_COLORS,
  THROW_GAP,
} from '../game/constants';
import type { BoardSide, TeamId } from '../game/types';

/**
 * Subtle, refined 3D Aiming Pointer:
 * - Compact, semi-transparent directional dashes starting cleanly ahead of the thrower's hands & HUD
 * - Crisp small arrowhead resting softly just in front of the target board
 * - Never blocks the board, hands, or bottom HUD!
 */
export class AimIndicator {
  public group = new THREE.Group();
  private pivot = new THREE.Group();
  private dashes: THREE.Mesh[] = [];
  private arrowTip: THREE.Mesh;
  private mat: THREE.MeshBasicMaterial;
  private tipMat: THREE.MeshBasicMaterial;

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
    if (!this.group.visible) return;
    this.elapsed += dt;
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
