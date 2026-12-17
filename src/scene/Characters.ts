import * as THREE from 'three';
import {
  BOARD_HEIGHT,
  NORTH_BOARD_Z,
  NORTH_FRONT_Z,
  SOUTH_BOARD_Z,
  SOUTH_FRONT_Z,
  TEAM_COLORS,
} from '../game/constants';
import type { BoardSide, TeamId } from '../game/types';

export interface PlayerSlot {
  team: TeamId;
  side: BoardSide;
  group: THREE.Group;
  bodyRoot: THREE.Group;
  leftLeg: THREE.Group;
  rightLeg: THREE.Group;
  leftArm: THREE.Group;
  rightArm: THREE.Group;
  head: THREE.Group;
  idlePos: THREE.Vector3;
  idleRotY: number;
  boardStandPos: THREE.Vector3;
  boardStandRotY: number;
  currentPos: THREE.Vector3;
  targetPos: THREE.Vector3;
  currentRotY: number;
  targetRotY: number;
  stepProgress: number;
  isOnBoard: boolean;
  throwAnimTime: number; // -1 = idle, >=0 = animating throw
  celebrateTime: number;
}

const SKIN_TONES = [0xf2c29b, 0xdba178, 0xc4865c, 0xf5cfb0];

function buildStylizedCharacter(
  team: TeamId,
  variantIndex: number,
): Omit<
  PlayerSlot,
  | 'team'
  | 'side'
  | 'idlePos'
  | 'idleRotY'
  | 'boardStandPos'
  | 'boardStandRotY'
  | 'currentPos'
  | 'targetPos'
  | 'currentRotY'
  | 'targetRotY'
  | 'stepProgress'
  | 'isOnBoard'
  | 'throwAnimTime'
  | 'celebrateTime'
> {
  const group = new THREE.Group();
  const bodyRoot = new THREE.Group();
  group.add(bodyRoot);

  const skinMat = new THREE.MeshStandardMaterial({
    color: SKIN_TONES[variantIndex % SKIN_TONES.length],
    roughness: 0.72,
  });
  const shirtMat = new THREE.MeshStandardMaterial({
    color: TEAM_COLORS[team].shirt,
    roughness: 0.8,
  });
  const capMat = new THREE.MeshStandardMaterial({
    color: TEAM_COLORS[team].cap,
    roughness: 0.65,
  });
  const shortsMat = new THREE.MeshStandardMaterial({
    color: variantIndex % 2 === 0 ? 0x2a3342 : 0x5c5346,
    roughness: 0.85,
  });
  const shoeMat = new THREE.MeshStandardMaterial({
    color: 0xf4f6fa,
    roughness: 0.55,
  });
  const shoeSoleMat = new THREE.MeshStandardMaterial({
    color: TEAM_COLORS[team].hex,
    roughness: 0.65,
  });

  // Legs (pivoted at hip height y = 0.82)
  const makeLeg = (xOffset: number): THREE.Group => {
    const leg = new THREE.Group();
    leg.position.set(xOffset, 0.82, 0);

    const upper = new THREE.Mesh(new THREE.CapsuleGeometry(0.088, 0.28, 6, 10), shortsMat);
    upper.position.y = -0.18;
    upper.castShadow = true;
    leg.add(upper);

    const lower = new THREE.Mesh(new THREE.CapsuleGeometry(0.068, 0.34, 6, 10), skinMat);
    lower.position.y = -0.52;
    lower.castShadow = true;
    leg.add(lower);

    const shoe = new THREE.Mesh(new THREE.BoxGeometry(0.13, 0.095, 0.25), shoeMat);
    shoe.position.set(0, -0.76, 0.055);
    shoe.castShadow = true;
    leg.add(shoe);

    const sole = new THREE.Mesh(new THREE.BoxGeometry(0.135, 0.028, 0.26), shoeSoleMat);
    sole.position.set(0, -0.806, 0.055);
    leg.add(sole);

    return leg;
  };

  const leftLeg = makeLeg(-0.115);
  const rightLeg = makeLeg(0.115);
  bodyRoot.add(leftLeg, rightLeg);

  // Torso (athletic t-shirt)
  const torso = new THREE.Mesh(new THREE.CapsuleGeometry(0.195, 0.36, 8, 14), shirtMat);
  torso.position.y = 1.12;
  torso.scale.set(1.12, 1.0, 0.78);
  torso.castShadow = true;
  bodyRoot.add(torso);

  // Waistband
  const waist = new THREE.Mesh(new THREE.CylinderGeometry(0.19, 0.2, 0.12, 14), shortsMat);
  waist.position.y = 0.86;
  waist.scale.set(1.08, 1.0, 0.78);
  bodyRoot.add(waist);

  // Arms (pivoted at shoulder height y = 1.32)
  const makeArm = (xOffset: number): THREE.Group => {
    const arm = new THREE.Group();
    arm.position.set(xOffset, 1.32, 0);

    const sleeve = new THREE.Mesh(new THREE.CapsuleGeometry(0.072, 0.14, 6, 10), shirtMat);
    sleeve.position.y = -0.1;
    sleeve.castShadow = true;
    arm.add(sleeve);

    const forearm = new THREE.Mesh(new THREE.CapsuleGeometry(0.055, 0.32, 6, 10), skinMat);
    forearm.position.y = -0.34;
    forearm.castShadow = true;
    arm.add(forearm);

    const hand = new THREE.Mesh(new THREE.SphereGeometry(0.06, 10, 10), skinMat);
    hand.position.y = -0.54;
    arm.add(hand);

    return arm;
  };

  const leftArm = makeArm(-0.27);
  const rightArm = makeArm(0.27);
  bodyRoot.add(leftArm, rightArm);

  // Head + Baseball Cap + Sunglasses!
  const head = new THREE.Group();
  head.position.set(0, 1.54, 0);

  const neck = new THREE.Mesh(new THREE.CylinderGeometry(0.058, 0.068, 0.1, 10), skinMat);
  neck.position.y = -0.07;
  head.add(neck);

  const cranium = new THREE.Mesh(new THREE.SphereGeometry(0.145, 16, 14), skinMat);
  cranium.position.y = 0.06;
  cranium.scale.set(0.95, 1.05, 0.98);
  cranium.castShadow = true;
  head.add(cranium);

  // Cap dome
  const capDome = new THREE.Mesh(
    new THREE.SphereGeometry(0.152, 16, 10, 0, Math.PI * 2, 0, Math.PI * 0.56),
    capMat,
  );
  capDome.position.y = 0.075;
  capDome.castShadow = true;
  head.add(capDome);

  // Cap brim (forward for players 0 & 2, backwards for buddy swagger on players 1 & 3!)
  const backwards = variantIndex % 2 === 1;
  const brim = new THREE.Mesh(new THREE.BoxGeometry(0.19, 0.022, 0.15), capMat);
  brim.position.set(0, 0.095, backwards ? -0.14 : 0.14);
  brim.rotation.x = backwards ? -0.14 : 0.12;
  head.add(brim);

  // Cool dark backyard sunglasses!
  const shadesMat = new THREE.MeshStandardMaterial({
    color: 0x111622,
    metalness: 0.75,
    roughness: 0.18,
  });
  const lensL = new THREE.Mesh(new THREE.BoxGeometry(0.065, 0.036, 0.02), shadesMat);
  lensL.position.set(-0.045, 0.062, 0.138);
  const lensR = new THREE.Mesh(new THREE.BoxGeometry(0.065, 0.036, 0.02), shadesMat);
  lensR.position.set(0.045, 0.062, 0.138);
  const bridge = new THREE.Mesh(new THREE.BoxGeometry(0.04, 0.014, 0.018), shadesMat);
  bridge.position.set(0, 0.068, 0.14);
  head.add(lensL, lensR, bridge);

  bodyRoot.add(head);

  return { group, bodyRoot, leftLeg, rightLeg, leftArm, rightArm, head };
}

/**
 * Manages all 4 players in the 2v2 HolyBoard match:
 * - South Side: Blue P1 & Red P1 standing beside the South board
 * - North Side: Blue P2 & Red P2 standing beside the North board
 * Handles stepping UP onto the board (toes right behind front edge!), idle swaying,
 * AI throwing animations, and celebrations!
 */
export class CharacterRoster {
  public slots: PlayerSlot[] = [];
  private elapsed = 0;

  constructor(scene: THREE.Scene) {
    const configs: Array<{
      team: TeamId;
      side: BoardSide;
      variant: number;
      idleX: number;
      idleZ: number;
      idleRotY: number;
    }> = [
      // South board teammates/opponents (face North -> rotY = PI)
      {
        team: 'blue',
        side: 'south',
        variant: 0,
        idleX: -0.78,
        idleZ: SOUTH_BOARD_Z + 0.12,
        idleRotY: Math.PI - 0.32,
      },
      {
        team: 'red',
        side: 'south',
        variant: 1,
        idleX: 0.78,
        idleZ: SOUTH_BOARD_Z + 0.12,
        idleRotY: Math.PI + 0.32,
      },
      // North board teammates/opponents (face South -> rotY = 0)
      {
        team: 'blue',
        side: 'north',
        variant: 2,
        idleX: 0.78,
        idleZ: NORTH_BOARD_Z - 0.12,
        idleRotY: -0.32,
      },
      {
        team: 'red',
        side: 'north',
        variant: 3,
        idleX: -0.78,
        idleZ: NORTH_BOARD_Z - 0.12,
        idleRotY: 0.32,
      },
    ];

    for (const cfg of configs) {
      const built = buildStylizedCharacter(cfg.team, cfg.variant);
      const idlePos = new THREE.Vector3(cfg.idleX, 0, cfg.idleZ);

      // Exact board-standing position: standing ON the board deck (y = BOARD_HEIGHT)
      // with toes planted right behind the front edge!
      const standZ =
        cfg.side === 'south'
          ? SOUTH_FRONT_Z + 0.24 // feet behind +1.90 edge
          : NORTH_FRONT_Z - 0.24; // feet behind -1.90 edge
      const standRotY = cfg.side === 'south' ? Math.PI : 0;
      const boardStandPos = new THREE.Vector3(0, BOARD_HEIGHT, standZ);

      built.group.position.copy(idlePos);
      built.group.rotation.y = cfg.idleRotY;
      scene.add(built.group);

      this.slots.push({
        team: cfg.team,
        side: cfg.side,
        ...built,
        idlePos,
        idleRotY: cfg.idleRotY,
        boardStandPos,
        boardStandRotY: standRotY,
        currentPos: idlePos.clone(),
        targetPos: idlePos.clone(),
        currentRotY: cfg.idleRotY,
        targetRotY: cfg.idleRotY,
        stepProgress: 1,
        isOnBoard: false,
        throwAnimTime: -1,
        celebrateTime: 0,
      });
    }
  }

  public getSlot(team: TeamId, side: BoardSide): PlayerSlot {
    return this.slots.find((s) => s.team === team && s.side === side)!;
  }

  /** Resets all 4 players to stand casually beside the boards (title / idle shot). */
  public resetAllToIdle(): void {
    for (const s of this.slots) {
      s.isOnBoard = false;
      s.targetPos.copy(s.idlePos);
      s.targetRotY = s.idleRotY;
      s.group.visible = true;
      s.throwAnimTime = -1;
      s.celebrateTime = 0;
    }
  }

  /** Commands the active thrower to step UP onto the HolyBoard right behind the front edge! */
  public stepThrowerOntoBoard(team: TeamId, side: BoardSide): void {
    for (const s of this.slots) {
      s.group.visible = true;
      if (s.team === team && s.side === side) {
        s.isOnBoard = true;
        s.targetPos.copy(s.boardStandPos);
        s.targetRotY = s.boardStandRotY;
        s.stepProgress = 0;
      } else {
        s.isOnBoard = false;
        s.targetPos.copy(s.idlePos);
        s.targetRotY = s.idleRotY;
      }
    }
  }

  /** Hides/shows the active thrower's 3rd-person body when entering/leaving First-Person View. */
  public setThrowerHiddenForFPV(team: TeamId, side: BoardSide, hidden: boolean): void {
    const slot = this.getSlot(team, side);
    slot.group.visible = !hidden;
  }

  /** Triggers a 3rd-person throwing arm animation (for AI turns). */
  public triggerThrowAnim(team: TeamId, side: BoardSide): void {
    const slot = this.getSlot(team, side);
    slot.throwAnimTime = 0;
  }

  /** Triggers fist-pump celebration for both teammates on the scoring/winning team! */
  public triggerTeamCelebrate(team: TeamId, duration = 2.0): void {
    for (const s of this.slots) {
      if (s.team === team) {
        s.celebrateTime = duration;
      }
    }
  }

  public update(dt: number): void {
    this.elapsed += dt;

    for (let i = 0; i < this.slots.length; i++) {
      const s = this.slots[i];

      // Smoothly move toward targetPos (with an authentic step-up hop arc onto the board!)
      const dist = s.currentPos.distanceTo(s.targetPos);
      if (dist > 0.004) {
        const lerpAlpha = 1 - Math.exp(-5.4 * dt);
        s.currentPos.lerp(s.targetPos, lerpAlpha);
        s.stepProgress = Math.min(1, s.stepProgress + dt * 2.2);
      } else {
        s.currentPos.copy(s.targetPos);
        s.stepProgress = 1;
      }

      // Shortest-angle Y rotation lerp
      let dRot = s.targetRotY - s.currentRotY;
      while (dRot > Math.PI) dRot -= Math.PI * 2;
      while (dRot < -Math.PI) dRot += Math.PI * 2;
      s.currentRotY += dRot * (1 - Math.exp(-7 * dt));

      // Subtle step-up lift while walking onto the board
      const stepArc = dist > 0.05 ? Math.sin(s.stepProgress * Math.PI) * 0.09 : 0;

      // Celebration hop!
      let celebHop = 0;
      if (s.celebrateTime > 0) {
        s.celebrateTime = Math.max(0, s.celebrateTime - dt);
        celebHop = Math.abs(Math.sin(this.elapsed * 9.5 + i)) * 0.18;
      }

      s.group.position.set(s.currentPos.x, s.currentPos.y + stepArc + celebHop, s.currentPos.z);
      s.group.rotation.y = s.currentRotY;

      // Breathing + limb animations
      const breath = Math.sin(this.elapsed * 2.1 + i * 1.4);
      s.bodyRoot.position.y = breath * 0.012;

      // Walking leg stride while stepping onto/off board
      if (dist > 0.06) {
        const stride = Math.sin(this.elapsed * 12) * 0.42;
        s.leftLeg.rotation.x = stride;
        s.rightLeg.rotation.x = -stride;
      } else if (s.isOnBoard) {
        // Athletic ready stance right behind front edge of board
        s.leftLeg.rotation.x = 0.08;
        s.rightLeg.rotation.x = -0.06;
      } else {
        s.leftLeg.rotation.x *= 0.85;
        s.rightLeg.rotation.x *= 0.85;
      }

      // Arms: celebration > throw animation > ready stance > casual idle
      if (s.celebrateTime > 0) {
        s.leftArm.rotation.x = -2.45 + Math.sin(this.elapsed * 12) * 0.25;
        s.rightArm.rotation.x = -2.55 - Math.sin(this.elapsed * 12) * 0.25;
        s.leftArm.rotation.z = -0.35;
        s.rightArm.rotation.z = 0.35;
      } else if (s.throwAnimTime >= 0) {
        s.throwAnimTime += dt;
        const t = s.throwAnimTime;
        if (t < 0.28) {
          // Backswing windup
          const k = t / 0.28;
          s.rightArm.rotation.x = 0.65 * k;
          s.rightArm.rotation.z = 0.22 * k;
        } else if (t < 0.56) {
          // Crisp forward frisbee flick follow-through!
          const k = (t - 0.28) / 0.28;
          s.rightArm.rotation.x = 0.65 - 2.05 * k;
          s.rightArm.rotation.z = 0.22 - 0.35 * k;
        } else if (t < 1.1) {
          // Relax back to ready
          const k = (t - 0.56) / 0.54;
          s.rightArm.rotation.x = -1.4 * (1 - k) - 0.3 * k;
          s.rightArm.rotation.z = -0.13 * (1 - k);
        } else {
          s.throwAnimTime = -1;
        }
        s.leftArm.rotation.x = -0.35;
        s.leftArm.rotation.z = -0.08;
      } else if (s.isOnBoard) {
        // Holding washer in right hand, extra washers in left!
        s.rightArm.rotation.x = -0.52 + breath * 0.04;
        s.rightArm.rotation.z = 0.14;
        s.leftArm.rotation.x = -0.45 - breath * 0.03;
        s.leftArm.rotation.z = -0.12;
      } else {
        s.leftArm.rotation.x = breath * 0.05;
        s.rightArm.rotation.x = -breath * 0.05;
        s.leftArm.rotation.z = -0.08;
        s.rightArm.rotation.z = 0.08;
      }

      // Subtle head idle look
      s.head.rotation.y = s.isOnBoard ? 0 : Math.sin(this.elapsed * 0.9 + i * 2.1) * 0.18;
    }
  }
}
