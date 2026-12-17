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
import type { BoardSide, TeamId, ThrowArc } from '../game/types';

interface ArcVisualProfile {
  startY: number;
  endY: number;
  arcLift: number;
  tipPitch: number;
}

const ARC_PROFILES: Record<ThrowArc, ArcVisualProfile> = {
  low: {
    startY: 0.14,
    endY: BOARD_HEIGHT + 0.025,
    arcLift: 0.06,
    tipPitch: -0.08,
  },
  mid: {
    startY: 0.25,
    endY: BOARD_HEIGHT + 0.032,
    arcLift: 0.36,
    tipPitch: -0.26,
  },
  high: {
    startY: 0.38,
    endY: BOARD_HEIGHT + 0.04,
    arcLift: 0.88,
    tipPitch: -0.56,
  },
};

/**
 * Subtle, refined 3D Curved Shot-Arc Aiming Pointer + Do-Re-Mi Watch Target Hole Halo:
 * - Sleek semi-transparent 3D dashes that gently arch upward to match Low Skid / Classic / High Lob
 * - Crisp small arrowhead resting softly just in front of the target board, pitched to the descent angle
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
  private arcSwitchPulse = 0;
  private isLocked = false;
  private targetProfile: ArcVisualProfile = ARC_PROFILES.mid;
  private currentStartY = ARC_PROFILES.mid.startY;
  private currentEndY = ARC_PROFILES.mid.endY;
  private currentArcLift = ARC_PROFILES.mid.arcLift;
  private currentTipPitch = ARC_PROFILES.mid.tipPitch;

  constructor(scene: THREE.Scene) {
    this.group.add(this.pivot);

    this.mat = new THREE.MeshBasicMaterial({
      color: TEAM_COLORS.blue.hex,
      transparent: true,
      opacity: 0.44,
      depthWrite: false,
    });

    this.tipMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.68,
      side: THREE.DoubleSide,
      depthWrite: false,
    });

    // Slim 3D bar dashes stay clearly legible from FPV across flat low-skid AND steep high-lob tangents!
    const dashGeo = new THREE.BoxGeometry(0.017, 0.007, 0.13);
    const dashCount = 9;

    for (let i = 0; i < dashCount; i++) {
      const m = new THREE.Mesh(dashGeo, this.mat);
      m.position.set(0, 0.16, -(1.38 + i * 0.25));
      m.renderOrder = 2;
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
    this.arrowTip.position.set(0, BOARD_HEIGHT + 0.03, -(THROW_GAP - 0.08));
    this.arrowTip.renderOrder = 2;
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

  public setArc(arc: ThrowArc, instant = false): void {
    this.targetProfile = ARC_PROFILES[arc];
    if (instant) {
      this.currentStartY = this.targetProfile.startY;
      this.currentEndY = this.targetProfile.endY;
      this.currentArcLift = this.targetProfile.arcLift;
      this.currentTipPitch = this.targetProfile.tipPitch;
      this.arcSwitchPulse = 0;
    } else {
      this.arcSwitchPulse = 1.0;
    }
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
    this.isLocked = locked;
    this.pivot.rotation.y = -aimNormalized * MAX_AIM_ANGLE_RAD;
    this.updateOpacity();
  }

  private updateOpacity(): void {
    const boost = this.arcSwitchPulse * 0.24;
    this.mat.opacity = Math.min(0.85, (this.isLocked ? 0.28 : 0.48) + boost);
    this.tipMat.opacity = Math.min(0.95, (this.isLocked ? 0.38 : 0.72) + boost);
  }

  public update(dt: number): void {
    this.elapsed += dt;

    if (this.targetHoleHalo.visible) {
      const pulse = 0.5 + 0.5 * Math.sin(this.elapsed * 5.2);
      const scale = 0.96 + pulse * 0.14;
      this.targetHoleHalo.scale.set(scale, 1, scale);
      this.targetHoleMat.opacity = 0.45 + pulse * 0.42;
    }

    // Smoothly morph the 3D arc height & tangent whenever the player toggles LOW / CLASSIC / HIGH
    const morph = 1 - Math.exp(-12.0 * dt);
    this.currentStartY += (this.targetProfile.startY - this.currentStartY) * morph;
    this.currentEndY += (this.targetProfile.endY - this.currentEndY) * morph;
    this.currentArcLift += (this.targetProfile.arcLift - this.currentArcLift) * morph;
    this.currentTipPitch += (this.targetProfile.tipPitch - this.currentTipPitch) * morph;

    if (this.arcSwitchPulse > 0.001) {
      this.arcSwitchPulse = Math.max(0, this.arcSwitchPulse - dt * 2.1);
      this.updateOpacity();
    }

    if (!this.group.visible) return;

    // Span cleanly past bottom HUD & FPV hands up to just before the target board front edge
    const startZ = 1.38;
    const endZ = THROW_GAP - 0.18;
    const span = endZ - startZ;

    this.dashes.forEach((d, idx) => {
      const u = ((idx / this.dashes.length) + this.elapsed * 0.25) % 1;
      const forward = startZ + u * span;
      const y =
        THREE.MathUtils.lerp(this.currentStartY, this.currentEndY, u) +
        this.currentArcLift * 4 * u * (1 - u);

      // Analytical slope dy / d(forward) so each dash aligns tangentially along the 3D parabola
      const dyDu =
        this.currentEndY - this.currentStartY + this.currentArcLift * 4 * (1 - 2 * u);
      const slope = dyDu / span;

      d.position.set(0, y, -forward);
      d.rotation.x = Math.atan(slope);

      const fade = Math.sin(u * Math.PI);
      d.scale.set(1, 1, 0.55 + fade * 0.55);
    });

    this.arrowTip.position.set(0, this.currentEndY, -(THROW_GAP - 0.08));
    this.arrowTip.rotation.x = this.currentTipPitch;
  }
}
