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
import type { HolyBoardAssets } from './AssetLoader';

export interface PlayerSlot {
  team: TeamId;
  side: BoardSide;
  group: THREE.Group;
  bodyRoot: THREE.Object3D;
  leftLeg: THREE.Object3D;
  rightLeg: THREE.Object3D;
  leftArm: THREE.Object3D;
  rightArm: THREE.Object3D;
  torso: THREE.Object3D;
  head: THREE.Object3D;
  contactShadow: THREE.Mesh;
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
  throwAnimTime: number;
  celebrateTime: number;
}

const SKIN_TONES = [0xe8b792, 0xd49b72, 0xbc7e56, 0xf0c7a5];
const SHORTS_TONES = [0x242c38, 0x4f463a, 0x2f3b32, 0x3b3634];

/**
 * Manages all 4 Blender-sculpted, grounded athletic 3D players with per-player ground contact shadows!
 * Shoe soles sit precisely at y = 0.000 (on lawn/sand) or y = BOARD_HEIGHT (standing behind edge of board)
 * with soft ambient contact shadow decals beneath them so they NEVER look floating!
 */
export class CharacterRoster {
  public slots: PlayerSlot[] = [];
  private elapsed = 0;

  constructor(scene: THREE.Scene, assets: HolyBoardAssets) {
    const configs: Array<{
      team: TeamId;
      side: BoardSide;
      variant: number;
      idleX: number;
      idleZ: number;
      idleRotY: number;
    }> = [
      // South board players (face North -> rotY = PI)
      {
        team: 'blue',
        side: 'south',
        variant: 0,
        idleX: -0.82,
        idleZ: SOUTH_BOARD_Z + 0.15,
        idleRotY: Math.PI - 0.3,
      },
      {
        team: 'red',
        side: 'south',
        variant: 1,
        idleX: 0.82,
        idleZ: SOUTH_BOARD_Z + 0.15,
        idleRotY: Math.PI + 0.3,
      },
      // North board players (widened cleanly so the roaring bonfire & reflective lake shine between them in FPV!)
      {
        team: 'blue',
        side: 'north',
        variant: 2,
        idleX: 1.04,
        idleZ: NORTH_BOARD_Z - 0.06,
        idleRotY: -0.34,
      },
      {
        team: 'red',
        side: 'north',
        variant: 3,
        idleX: -1.16,
        idleZ: NORTH_BOARD_Z + 0.14,
        idleRotY: 0.34,
      },
    ];

    for (const cfg of configs) {
      const group = new THREE.Group();
      const charModel = assets.models.playerCharacter.clone(true);

      // Compute exact mesh min.y so shoe soles plant dead-flush at y = 0.000 (zero floating!)
      const box = new THREE.Box3().setFromObject(charModel);
      charModel.position.y = -box.min.y;

      // Customize team colors, skin tone, shorts & backwards cap on teammates!
      const skinColor = SKIN_TONES[cfg.variant % SKIN_TONES.length];
      const shortsColor = SHORTS_TONES[cfg.variant % SHORTS_TONES.length];
      const shirtColor = TEAM_COLORS[cfg.team].shirt;
      const capColor = TEAM_COLORS[cfg.team].cap;
      const soleColor = TEAM_COLORS[cfg.team].hex;

      charModel.traverse((obj) => {
        if ((obj as THREE.Mesh).isMesh) {
          const mesh = obj as THREE.Mesh;
          mesh.castShadow = true;
          mesh.receiveShadow = true;
          const orig = mesh.material as THREE.MeshStandardMaterial;
          if (!orig) return;
          const m = orig.clone();
          if (m.name === 'TeamShirtMat') m.color.setHex(shirtColor);
          else if (m.name === 'TeamCapMat') m.color.setHex(capColor);
          else if (m.name === 'TeamSoleMat') m.color.setHex(soleColor);
          else if (m.name === 'SkinMat') m.color.setHex(skinColor);
          else if (m.name === 'ShortsMat') m.color.setHex(shortsColor);
          mesh.material = m;
        }
      });

      // Flip baseball cap bill backwards on variants 1 & 3 for casual backyard swagger!
      const capBill = charModel.getObjectByName('CapBill');
      if (capBill && cfg.variant % 2 === 1) {
        capBill.position.z = -capBill.position.z;
        capBill.rotation.x = -capBill.rotation.x;
      }

      const bodyRoot = charModel.getObjectByName('CharacterRoot') ?? charModel;
      const leftLeg = charModel.getObjectByName('LeftLegPivot') ?? new THREE.Object3D();
      const rightLeg = charModel.getObjectByName('RightLegPivot') ?? new THREE.Object3D();
      const leftArm = charModel.getObjectByName('LeftArmPivot') ?? new THREE.Object3D();
      const rightArm = charModel.getObjectByName('RightArmPivot') ?? new THREE.Object3D();
      const torso = charModel.getObjectByName('TorsoPivot') ?? new THREE.Object3D();
      const head = charModel.getObjectByName('HeadPivot') ?? new THREE.Object3D();

      group.add(charModel);

      // Soft dark ambient contact shadow oval directly under the sneakers (eliminates floating look completely!)
      const contactShadow = new THREE.Mesh(
        new THREE.PlaneGeometry(0.72, 0.56),
        new THREE.MeshBasicMaterial({
          map: assets.sprites.contactShadow,
          transparent: true,
          opacity: 0.72,
          depthWrite: false,
          polygonOffset: true,
          polygonOffsetFactor: -2,
        }),
      );
      contactShadow.rotation.x = -Math.PI / 2;
      contactShadow.position.set(0, 0.006, 0.02);
      group.add(contactShadow);

      const idlePos = new THREE.Vector3(cfg.idleX, 0, cfg.idleZ);
      const standZ =
        cfg.side === 'south' ? SOUTH_FRONT_Z + 0.24 : NORTH_FRONT_Z - 0.24;
      const standRotY = cfg.side === 'south' ? Math.PI : 0;
      const boardStandPos = new THREE.Vector3(0, BOARD_HEIGHT, standZ);

      group.position.copy(idlePos);
      group.rotation.y = cfg.idleRotY;
      scene.add(group);

      this.slots.push({
        team: cfg.team,
        side: cfg.side,
        group,
        bodyRoot,
        leftLeg,
        rightLeg,
        leftArm,
        rightArm,
        torso,
        head,
        contactShadow,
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

  public setThrowerHiddenForFPV(team: TeamId, side: BoardSide, hidden: boolean): void {
    const slot = this.getSlot(team, side);
    slot.group.visible = !hidden;
  }

  public triggerThrowAnim(team: TeamId, side: BoardSide): void {
    const slot = this.getSlot(team, side);
    slot.throwAnimTime = 0;
  }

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

      const dist = s.currentPos.distanceTo(s.targetPos);
      if (dist > 0.004) {
        const lerpAlpha = 1 - Math.exp(-5.4 * dt);
        s.currentPos.lerp(s.targetPos, lerpAlpha);
        s.stepProgress = Math.min(1, s.stepProgress + dt * 2.2);
      } else {
        s.currentPos.copy(s.targetPos);
        s.stepProgress = 1;
      }

      let dRot = s.targetRotY - s.currentRotY;
      while (dRot > Math.PI) dRot -= Math.PI * 2;
      while (dRot < -Math.PI) dRot += Math.PI * 2;
      s.currentRotY += dRot * (1 - Math.exp(-7 * dt));

      const stepArc = dist > 0.05 ? Math.sin(s.stepProgress * Math.PI) * 0.08 : 0;

      let celebHop = 0;
      if (s.celebrateTime > 0) {
        s.celebrateTime = Math.max(0, s.celebrateTime - dt);
        celebHop = Math.abs(Math.sin(this.elapsed * 9.5 + i)) * 0.16;
      }

      const liftY = stepArc + celebHop;
      s.group.position.set(s.currentPos.x, s.currentPos.y + liftY, s.currentPos.z);
      s.group.rotation.y = s.currentRotY;

      // Keep contact shadow pinned to ground/board surface even when jumping or stepping!
      s.contactShadow.position.y = 0.006 - liftY;
      const shadowMat = s.contactShadow.material as THREE.MeshBasicMaterial;
      shadowMat.opacity = Math.max(0.22, 0.74 - liftY * 2.4);

      // Natural upper-body breathing ONLY on torso (keeps sneakers planted dead-solid on ground!)
      const breath = Math.sin(this.elapsed * 2.1 + i * 1.4);
      s.torso.rotation.x = 0.03 + breath * 0.015;

      if (dist > 0.06) {
        const stride = Math.sin(this.elapsed * 12) * 0.4;
        s.leftLeg.rotation.x = stride;
        s.rightLeg.rotation.x = -stride;
      } else if (s.isOnBoard) {
        s.leftLeg.rotation.x = 0.07;
        s.rightLeg.rotation.x = -0.05;
      } else {
        s.leftLeg.rotation.x *= 0.85;
        s.rightLeg.rotation.x *= 0.85;
      }

      if (s.celebrateTime > 0) {
        s.leftArm.rotation.x = -2.4 + Math.sin(this.elapsed * 12) * 0.25;
        s.rightArm.rotation.x = -2.5 - Math.sin(this.elapsed * 12) * 0.25;
        s.leftArm.rotation.z = -0.32;
        s.rightArm.rotation.z = 0.32;
      } else if (s.throwAnimTime >= 0) {
        s.throwAnimTime += dt;
        const t = s.throwAnimTime;
        if (t < 0.28) {
          const k = t / 0.28;
          s.rightArm.rotation.x = 0.62 * k;
          s.rightArm.rotation.z = 0.18 * k;
        } else if (t < 0.56) {
          const k = (t - 0.28) / 0.28;
          s.rightArm.rotation.x = 0.62 - 1.98 * k;
          s.rightArm.rotation.z = 0.18 - 0.3 * k;
        } else if (t < 1.1) {
          const k = (t - 0.56) / 0.54;
          s.rightArm.rotation.x = -1.36 * (1 - k) - 0.28 * k;
          s.rightArm.rotation.z = -0.12 * (1 - k);
        } else {
          s.throwAnimTime = -1;
        }
        s.leftArm.rotation.x = -0.32;
        s.leftArm.rotation.z = -0.06;
      } else if (s.isOnBoard) {
        s.rightArm.rotation.x = -0.48 + breath * 0.035;
        s.rightArm.rotation.z = 0.12;
        s.leftArm.rotation.x = -0.42 - breath * 0.03;
        s.leftArm.rotation.z = -0.1;
      } else {
        s.leftArm.rotation.x = breath * 0.04;
        s.rightArm.rotation.x = -breath * 0.04;
        s.leftArm.rotation.z = -0.06;
        s.rightArm.rotation.z = 0.06;
      }

      s.head.rotation.y = s.isOnBoard ? 0 : Math.sin(this.elapsed * 0.9 + i * 2.1) * 0.16;
    }
  }
}
