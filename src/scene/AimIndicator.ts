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
 * 3D Diegetic Glowing Aim Arrow & Ground Trajectory Ribbon!
 * Projects cleanly from the throwing board's front edge toward the opposite board,
 * rotating left <-> right during Phase 1 (Aim) and locking in during Phases 2 & 3.
 */
export class AimIndicator {
  public group = new THREE.Group();
  private pivot = new THREE.Group();
  private chevrons: THREE.Mesh[] = [];
  private arrowTip: THREE.Mesh;
  private guideLine: THREE.Mesh;
  private mat: THREE.MeshBasicMaterial;
  private tipMat: THREE.MeshBasicMaterial;

  private elapsed = 0;

  constructor(scene: THREE.Scene) {
    this.group.add(this.pivot);

    this.mat = new THREE.MeshBasicMaterial({
      color: TEAM_COLORS.blue.hex,
      transparent: true,
      opacity: 0.78,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });

    this.tipMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.92,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });

    // Sleek glowing center guide beam stretching toward the target board
    const beamLen = THROW_GAP + 0.9;
    this.guideLine = new THREE.Mesh(new THREE.PlaneGeometry(0.042, beamLen), this.mat);
    this.guideLine.rotation.x = -Math.PI / 2;
    this.guideLine.position.set(0, BOARD_HEIGHT + 0.035, -beamLen / 2 - 0.15);
    this.pivot.add(this.guideLine);

    // Animated forward-flowing chevrons along the aim line!
    const chevShape = new THREE.Shape();
    chevShape.moveTo(0, 0.1);
    chevShape.lineTo(0.11, -0.04);
    chevShape.lineTo(0.065, -0.04);
    chevShape.lineTo(0, 0.04);
    chevShape.lineTo(-0.065, -0.04);
    chevShape.lineTo(-0.11, -0.04);
    chevShape.closePath();

    const chevGeo = new THREE.ShapeGeometry(chevShape);
    chevGeo.rotateX(-Math.PI / 2);

    for (let i = 0; i < 6; i++) {
      const m = new THREE.Mesh(chevGeo, this.mat);
      m.position.set(0, BOARD_HEIGHT + 0.045, -(0.65 + i * 0.65));
      this.pivot.add(m);
      this.chevrons.push(m);
    }

    // Crisp floating arrowhead right in front of the target board
    const tipShape = new THREE.Shape();
    tipShape.moveTo(0, 0.16);
    tipShape.lineTo(0.13, -0.08);
    tipShape.lineTo(0, -0.02);
    tipShape.lineTo(-0.13, -0.08);
    tipShape.closePath();
    const tipGeo = new THREE.ShapeGeometry(tipShape);
    tipGeo.rotateX(-Math.PI / 2);
    this.arrowTip = new THREE.Mesh(tipGeo, this.tipMat);
    this.arrowTip.position.set(0, BOARD_HEIGHT + 0.055, -(THROW_GAP + 0.3));
    this.pivot.add(this.arrowTip);

    this.group.visible = false;
    scene.add(this.group);
  }

  public configure(side: BoardSide, team: TeamId, visible: boolean): void {
    this.group.visible = visible;
    const frontZ = side === 'south' ? SOUTH_FRONT_Z : NORTH_FRONT_Z;
    this.group.position.set(0, 0, frontZ);
    // South throws toward -Z (rotY = 0); North throws toward +Z (rotY = PI)
    this.group.rotation.y = side === 'south' ? 0 : Math.PI;
    this.mat.color.setHex(TEAM_COLORS[team].hex);
  }

  public setAim(aimNormalized: number, locked: boolean): void {
    // aimNormalized +1 = right from thrower's perspective -> negative rotation around Y when facing -Z!
    this.pivot.rotation.y = -aimNormalized * MAX_AIM_ANGLE_RAD;
    this.mat.opacity = locked ? 0.38 : 0.82;
    this.tipMat.opacity = locked ? 0.42 : 0.94;
  }

  public update(dt: number): void {
    if (!this.group.visible) return;
    this.elapsed += dt;
    const totalLen = 3.9;
    this.chevrons.forEach((ch, idx) => {
      const offset = ((idx / this.chevrons.length) + this.elapsed * 0.42) % 1;
      ch.position.z = -(0.45 + offset * totalLen);
      const scale = 0.75 + Math.sin(offset * Math.PI) * 0.45;
      ch.scale.setScalar(scale);
    });
  }
}
