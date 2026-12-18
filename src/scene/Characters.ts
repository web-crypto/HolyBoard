import * as THREE from 'three';
import { clone as cloneSkinned } from 'three/examples/jsm/utils/SkeletonUtils.js';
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
import { upgradeEyeMaterial, upgradeSkinMaterial } from './SkinShading';

interface FaceMorphBinding {
  mesh: THREE.Mesh;
  blink?: number;
  cheerGrin?: number;
  focusSquint?: number;
  suspenseOh?: number;
}

export interface PlayerSlot {
  team: TeamId;
  side: BoardSide;
  variant: number;
  group: THREE.Group;
  bodyRoot: THREE.Object3D;
  pelvis: THREE.Object3D;
  pelvisRestY: number;
  leftLeg: THREE.Object3D;
  rightLeg: THREE.Object3D;
  leftKnee: THREE.Object3D;
  rightKnee: THREE.Object3D;
  leftAnkle: THREE.Object3D;
  rightAnkle: THREE.Object3D;
  leftArm: THREE.Object3D;
  rightArm: THREE.Object3D;
  leftElbow: THREE.Object3D;
  rightElbow: THREE.Object3D;
  leftHand: THREE.Object3D;
  rightHand: THREE.Object3D;
  torso: THREE.Object3D;
  head: THREE.Object3D;
  leftEye: THREE.Object3D | null;
  rightEye: THREE.Object3D | null;
  sunglasses: THREE.Object3D | null;
  faceMorphs: FaceMorphBinding[];
  blinkTimer: number;
  blinkElapsed: number;
  morphCheer: number;
  morphFocus: number;
  morphSuspense: number;
  eyeYaw: number;
  eyePitch: number;
  drinkCan: THREE.Object3D | null;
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
  headYaw: number;
  headPitch: number;
  headRoll: number;
  torsoYaw: number;
}

const SKIN_TONES = [0xdfb088, 0xc78b60, 0xa26843, 0xe8bc96];
const IRIS_TONES = [0x4c7c96, 0x6f5132, 0x3b2a1e, 0x5d7a4a];
const HAIR_TONES = [0x382417, 0x624228, 0x1d1816, 0x7a5c3c];
const SHORTS_TONES = [0x2a3544, 0x7a6b56, 0x354438, 0x3f3d3e];
const SHOE_ACCENTS = [0xb8b2a8, 0x8e8273, 0x6e7882, 0xa4998e];
const CAN_FLAVORS = [0x2492d8, 0xdca226, 0xc83438, 0x3ca856];
const PLAYER_SCALES: Array<[number, number]> = [
  [1.00, 1.00], // South Blue
  [1.02, 1.025], // South Red (slightly taller)
  [0.985, 0.985], // North Blue (lean)
  [1.01, 1.012], // North Red
];

/** Exact 2-link leg segment lengths matching scripts/blender_build_characters.py */
const THIGH_LEN = 0.405;
const SHIN_LEN = 0.397;
const LEG_MAX_LEN = THIGH_LEN + SHIN_LEN;

/**
 * Analytical 2-bone law-of-cosines Foot IK solver:
 * Computes exact hip pitch, knee flexion, and flat-sole ankle compensation so a foot
 * lands dead-flush at `targetSpan` below the hip pivot with zero hover or ground clip!
 */
function solveTwoBoneLegIK(targetSpan: number): {
  hipX: number;
  kneeX: number;
  ankleX: number;
} {
  const d = THREE.MathUtils.clamp(targetSpan, 0.32, LEG_MAX_LEN - 0.002);
  const cosKnee = THREE.MathUtils.clamp(
    (THIGH_LEN * THIGH_LEN + SHIN_LEN * SHIN_LEN - d * d) / (2 * THIGH_LEN * SHIN_LEN),
    -1,
    1,
  );
  const kneeX = Math.PI - Math.acos(cosKnee);
  const cosHip = THREE.MathUtils.clamp(
    (THIGH_LEN * THIGH_LEN + d * d - SHIN_LEN * SHIN_LEN) / (2 * THIGH_LEN * d),
    -1,
    1,
  );
  const hipX = -Math.acos(cosHip);
  // Keep sneaker sole strictly horizontal relative to the surface
  const ankleX = -(hipX + kneeX);
  return { hipX, kneeX, ankleX };
}

/** Shared celly meeting distance forward of active board front edge */
const CELLY_FRONT_OFFSET = 0.62;
const CELLY_HALF_SPACING = 0.485; // ~0.97 m apart -> synchronized knuckle contact at x = 0!
const CELLY_DURATION = 2.15;

interface CellyState {
  active: boolean;
  team: TeamId;
  side: BoardSide;
  elapsed: number;
  center: THREE.Vector3;
}

function normalizeAngle(rad: number): number {
  let a = rad;
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = THREE.MathUtils.clamp((x - edge0) / Math.max(1e-5, edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

function dampAngle(cur: number, target: number, lambda: number, dt: number): number {
  const a = 1 - Math.exp(-lambda * dt);
  return cur + (target - cur) * a;
}

function dampVec3Rot(
  obj: THREE.Object3D,
  tx: number,
  ty: number,
  tz: number,
  lambda: number,
  dt: number,
): void {
  const a = 1 - Math.exp(-lambda * dt);
  obj.rotation.x += (tx - obj.rotation.x) * a;
  obj.rotation.y += (ty - obj.rotation.y) * a;
  obj.rotation.z += (tz - obj.rotation.z) * a;
}

/**
 * Manages all 4 Blender-sculpted, Armature-skinned, grounded athletic 3D players with:
 * - Distinct relaxed backyard spectator stances (bent elbows, contrapposto knees, cold drink cans!)
 * - Athletic crouched throwing stance & fluid underhand toss follow-through
 * - Live head-tracking toward every flying steel washer
 * - Synchronized Do-Re-Mi Team Fist-Bump Celly (`startFistBumpCelly`) hitting knuckle-to-knuckle
 *   contact at t = 0.85 s!
 */
export class CharacterRoster {
  public slots: PlayerSlot[] = [];
  private elapsed = 0;
  private hasLookTarget = false;
  private lookTarget = new THREE.Vector3();
  private suspenseActive = false;
  private sunglassesVisible = false;
  private celly: CellyState = {
    active: false,
    team: 'blue',
    side: 'south',
    elapsed: 0,
    center: new THREE.Vector3(),
  };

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
        idleX: -0.84,
        idleZ: SOUTH_BOARD_Z + 0.14,
        idleRotY: Math.PI - 0.34,
      },
      {
        team: 'red',
        side: 'south',
        variant: 1,
        idleX: 0.84,
        idleZ: SOUTH_BOARD_Z + 0.14,
        idleRotY: Math.PI + 0.32,
      },
      // North board players (widened cleanly so the roaring bonfire & reflective lake shine between them in FPV!)
      {
        team: 'blue',
        side: 'north',
        variant: 2,
        idleX: 1.05,
        idleZ: NORTH_BOARD_Z - 0.06,
        idleRotY: -0.34,
      },
      {
        team: 'red',
        side: 'north',
        variant: 3,
        idleX: -1.16,
        idleZ: NORTH_BOARD_Z + 0.14,
        idleRotY: 0.36,
      },
    ];

    for (const cfg of configs) {
      const group = new THREE.Group();
      // SkeletonUtils.clone cleanly rebinds SkinnedMeshes to each player's own independent Bone rig!
      const charModel = cloneSkinned(assets.models.playerCharacter);

      // Subtle per-player physique & height variation while staying dead-flush at y = 0.000!
      const [scaleXZ, scaleY] = PLAYER_SCALES[cfg.variant % PLAYER_SCALES.length];
      charModel.scale.set(scaleXZ, scaleY, scaleXZ);
      charModel.position.y = 0;

      // Customize team colors, skin tone, iris color, hair, shorts, suede sneaker accents & cold drink can flavor!
      const skinColor = SKIN_TONES[cfg.variant % SKIN_TONES.length];
      const irisColor = IRIS_TONES[cfg.variant % IRIS_TONES.length];
      const hairColor = HAIR_TONES[cfg.variant % HAIR_TONES.length];
      const shortsColor = SHORTS_TONES[cfg.variant % SHORTS_TONES.length];
      const shoeAccentColor = SHOE_ACCENTS[cfg.variant % SHOE_ACCENTS.length];
      const canColor = CAN_FLAVORS[cfg.variant % CAN_FLAVORS.length];
      const shirtColor = TEAM_COLORS[cfg.team].shirt;
      const shirtAccent = cfg.team === 'blue' ? 0xf2f0ea : 0xf7f1e8;
      const capColor = TEAM_COLORS[cfg.team].cap;
      const soleColor = TEAM_COLORS[cfg.team].hex;

      const faceMorphs: FaceMorphBinding[] = [];

      const tintMat = (orig: THREE.Material): THREE.Material => {
        const m = orig.clone() as THREE.MeshStandardMaterial;
        if (!m.color) return m;
        if (m.name === 'TeamShirtMat') m.color.setHex(shirtColor);
        else if (m.name === 'ShirtAccentMat') m.color.setHex(shirtAccent);
        else if (m.name === 'TeamCapMat') m.color.setHex(capColor);
        else if (m.name === 'TeamSoleMat') m.color.setHex(soleColor);
        else if (m.name === 'SkinMat') {
          m.color.setHex(skinColor);
          upgradeSkinMaterial(m, { normalStrength: 0.2, sssStrength: 0.34 });
        } else if (
          m.name === 'EyeScleraMat' ||
          m.name === 'EyeIrisMat' ||
          m.name === 'EyePupilMat'
        ) {
          return upgradeEyeMaterial(m, irisColor);
        } else if (m.name === 'HairMat') m.color.setHex(hairColor);
        else if (m.name === 'ShortsMat') m.color.setHex(shortsColor);
        else if (m.name === 'ShoeAccentMat') m.color.setHex(shoeAccentColor);
        else if (m.name === 'CanLabelMat') m.color.setHex(canColor);
        return m;
      };

      charModel.traverse((obj) => {
        if ((obj as THREE.Mesh).isMesh) {
          const mesh = obj as THREE.Mesh;
          mesh.castShadow = true;
          mesh.receiveShadow = true;
          // Prevent SkinnedMesh bounding-sphere culling when close up during fist-bump celly!
          mesh.frustumCulled = false;
          if (Array.isArray(mesh.material)) {
            mesh.material = mesh.material.map(tintMat);
          } else if (mesh.material) {
            mesh.material = tintMat(mesh.material);
          }

          // Bind glTF facial expression shape keys (`Blink`, `CheerGrin`, `FocusSquint`, `SuspenseOh`)
          const dict = mesh.morphTargetDictionary;
          if (dict && mesh.morphTargetInfluences) {
            const binding: FaceMorphBinding = { mesh };
            if (typeof dict['Blink'] === 'number') binding.blink = dict['Blink'];
            if (typeof dict['CheerGrin'] === 'number') binding.cheerGrin = dict['CheerGrin'];
            if (typeof dict['FocusSquint'] === 'number') binding.focusSquint = dict['FocusSquint'];
            if (typeof dict['SuspenseOh'] === 'number') binding.suspenseOh = dict['SuspenseOh'];
            if (
              binding.blink !== undefined ||
              binding.cheerGrin !== undefined ||
              binding.focusSquint !== undefined ||
              binding.suspenseOh !== undefined
            ) {
              faceMorphs.push(binding);
            }
          }
        }
      });

      // Flip structured baseball cap visor + snapback strap 180 deg backwards on variants 1 & 3!
      const capBill = charModel.getObjectByName('CapBill');
      if (capBill && cfg.variant % 2 === 1) {
        capBill.rotation.y = Math.PI;
      }

      const bodyRoot = charModel.getObjectByName('CharacterRoot') ?? charModel;
      const pelvis = charModel.getObjectByName('PelvisPivot') ?? new THREE.Object3D();
      const leftLeg = charModel.getObjectByName('LeftLegPivot') ?? new THREE.Object3D();
      const rightLeg = charModel.getObjectByName('RightLegPivot') ?? new THREE.Object3D();
      const leftKnee = charModel.getObjectByName('LeftKneePivot') ?? new THREE.Object3D();
      const rightKnee = charModel.getObjectByName('RightKneePivot') ?? new THREE.Object3D();
      const leftAnkle = charModel.getObjectByName('LeftAnklePivot') ?? new THREE.Object3D();
      const rightAnkle = charModel.getObjectByName('RightAnklePivot') ?? new THREE.Object3D();
      const leftArm = charModel.getObjectByName('LeftArmPivot') ?? new THREE.Object3D();
      const rightArm = charModel.getObjectByName('RightArmPivot') ?? new THREE.Object3D();
      const leftElbow = charModel.getObjectByName('LeftElbowPivot') ?? new THREE.Object3D();
      const rightElbow = charModel.getObjectByName('RightElbowPivot') ?? new THREE.Object3D();
      const leftHand = charModel.getObjectByName('LeftHandPivot') ?? new THREE.Object3D();
      const rightHand = charModel.getObjectByName('RightHandPivot') ?? new THREE.Object3D();
      const torso = charModel.getObjectByName('TorsoPivot') ?? new THREE.Object3D();
      const head = charModel.getObjectByName('HeadPivot') ?? new THREE.Object3D();
      const leftEye = charModel.getObjectByName('LeftEyePivot') ?? null;
      const rightEye = charModel.getObjectByName('RightEyePivot') ?? null;
      const sunglasses = charModel.getObjectByName('Sunglasses') ?? null;
      if (sunglasses) {
        sunglasses.visible = this.sunglassesVisible;
      }
      const drinkCan = charModel.getObjectByName('DrinkCan') ?? null;

      group.add(charModel);

      // Soft dark ambient contact shadow oval directly under the sneakers (zero floating!)
      const contactShadow = new THREE.Mesh(
        new THREE.PlaneGeometry(0.72, 0.56),
        new THREE.MeshBasicMaterial({
          map: assets.sprites.contactShadow,
          transparent: true,
          opacity: 0.78,
          depthWrite: false,
          polygonOffset: true,
          polygonOffsetFactor: -2,
        }),
      );
      contactShadow.rotation.x = -Math.PI / 2;
      contactShadow.position.set(0, 0.005, 0.025);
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
        variant: cfg.variant,
        group,
        bodyRoot,
        pelvis,
        pelvisRestY: pelvis.position.y,
        leftLeg,
        rightLeg,
        leftKnee,
        rightKnee,
        leftAnkle,
        rightAnkle,
        leftArm,
        rightArm,
        leftElbow,
        rightElbow,
        leftHand,
        rightHand,
        torso,
        head,
        leftEye,
        rightEye,
        sunglasses,
        faceMorphs,
        blinkTimer: 1.4 + cfg.variant * 0.95,
        blinkElapsed: -1,
        morphCheer: 0,
        morphFocus: 0,
        morphSuspense: 0,
        eyeYaw: 0,
        eyePitch: 0,
        drinkCan,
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
        headYaw: 0,
        headPitch: 0,
        headRoll: 0,
        torsoYaw: 0,
      });
    }

    // Apply initial relaxed backyard poses immediately so frame 0 never shows T/A-pose!
    this.update(0.016);
    for (let k = 0; k < 25; k++) {
      this.update(0.04);
    }
  }

  public getSlot(team: TeamId, side: BoardSide): PlayerSlot {
    return this.slots.find((s) => s.team === team && s.side === side)!;
  }

  /** World-space midpoint right between the two teammates' knuckles during the Do-Re-Mi fist bump. */
  public getFistBumpContactPos(side: BoardSide): THREE.Vector3 {
    const cellyZ =
      side === 'south'
        ? SOUTH_FRONT_Z - CELLY_FRONT_OFFSET
        : NORTH_FRONT_Z + CELLY_FRONT_OFFSET;
    return new THREE.Vector3(0, 1.24, cellyZ);
  }

  /**
   * Directs players' heads (and subtle upper-torso follow-through) to smoothly track a world target
   * such as the flying steel washer, or pass `null` to return smoothly to natural idle glances.
   */
  public lookAtTarget(pos: THREE.Vector3 | null): void {
    if (pos) {
      this.lookTarget.copy(pos);
      this.hasLookTarget = true;
    } else {
      this.hasLookTarget = false;
    }
  }

  public resetAllToIdle(): void {
    this.hasLookTarget = false;
    this.celly.active = false;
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
    this.celly.active = false;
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

  /**
   * Launches the synchronized Do-Re-Mi Team Fist-Bump Celly!
   * Brings the celebrating team's thrower and their teammate together in front of the active board
   * facing each other (~0.97 m apart), hides drink cans, swings both right arms with bent elbows
   * into a crisp knuckle-to-knuckle FIST BUMP peaking at t = 0.85 s, followed by an excited nod
   * and arm-pump before returning smoothly toward their board spots!
   */
  public startFistBumpCelly(team: TeamId, side: BoardSide): void {
    const cellyZ =
      side === 'south'
        ? SOUTH_FRONT_Z - CELLY_FRONT_OFFSET
        : NORTH_FRONT_Z + CELLY_FRONT_OFFSET;

    this.celly.active = true;
    this.celly.team = team;
    this.celly.side = side;
    this.celly.elapsed = 0;
    this.celly.center.set(0, 0, cellyZ);
    this.hasLookTarget = false;

    const dirToMidCourt = side === 'south' ? -1 : 1;

    for (const s of this.slots) {
      s.group.visible = true;
      s.isOnBoard = false;
      s.throwAnimTime = -1;
      s.celebrateTime = 0;

      if (s.team === team) {
        // Active-side thrower takes the left (-X) spot facing +X; partner takes the right (+X) spot facing -X!
        // Slight ±0.055 m Z stagger brings both right shoulders onto the shared centerline (z = cellyZ)!
        const isThrower = s.side === side;
        const destX = isThrower ? -CELLY_HALF_SPACING : CELLY_HALF_SPACING;
        const destZ = isThrower ? cellyZ - 0.055 : cellyZ + 0.055;
        const faceRotY = isThrower ? Math.PI / 2 : -Math.PI / 2;

        s.targetPos.set(destX, 0, destZ);
        s.targetRotY = faceRotY;
        s.stepProgress = 0;

        // If the far-board teammate is > 2.0 m away across the court, stage them jogging in cleanly
        // from mid-court (~1.42 m out) so both teammates visibly run up and plant right on cue by t = 0.52 s!
        if (s.currentPos.distanceTo(s.targetPos) > 2.0) {
          s.currentPos.set(destX + 0.55, 0, destZ + dirToMidCourt * 1.25);
          s.currentRotY = Math.atan2(destX - s.currentPos.x, destZ - s.currentPos.z);
        }
      } else {
        // Opponents stay at their idle board spots and look over at the celebration
        s.targetPos.copy(s.idlePos);
        s.targetRotY = s.idleRotY;
      }
    }
  }

  /** Show Wayfarer sunglasses in sunny/outdoor daytime venues, take them OFF indoors & at night! */
  public setSunglassesVisible(visible: boolean): void {
    this.sunglassesVisible = visible;
    for (const s of this.slots) {
      if (s.sunglasses) {
        s.sunglasses.visible = visible;
      }
    }
  }

  /** Drives expressive wide-eyed suspense morph (`SuspenseOh`) during Do-Re-Mi slow-mo drama. */
  public setSuspenseActive(active: boolean): void {
    this.suspenseActive = active;
  }

  public update(dt: number, getGroundHeight?: (x: number, z: number) => number): void {
    const safeDt = Math.min(dt, 0.08);
    this.elapsed += safeDt;

    if (this.celly.active) {
      this.celly.elapsed += safeDt;
      // After the fist-bump & victory pump finish (~1.82s), teammates begin returning smoothly to board spots
      if (this.celly.elapsed >= 1.82) {
        for (const s of this.slots) {
          if (s.team === this.celly.team) {
            s.targetPos.copy(s.idlePos);
            s.targetRotY = s.idleRotY;
          }
        }
      }
      if (this.celly.elapsed >= CELLY_DURATION + 0.35) {
        this.celly.active = false;
      }
    }

    for (let i = 0; i < this.slots.length; i++) {
      const s = this.slots[i];
      const inCellyTeam = this.celly.active && s.team === this.celly.team;
      const cellyT = this.celly.elapsed;

      // --- 1. ROOT POSITION, TERRAIN FOOTING & AUTHENTIC STEP-UP ---
      const distXZ = Math.hypot(s.targetPos.x - s.currentPos.x, s.targetPos.z - s.currentPos.z);
      const dist = s.currentPos.distanceTo(s.targetPos);
      const moveSpeed = inCellyTeam && cellyT < 0.85 ? 8.8 : 5.4;
      if (dist > 0.004) {
        const lerpAlpha = 1 - Math.exp(-moveSpeed * safeDt);
        s.currentPos.x += (s.targetPos.x - s.currentPos.x) * lerpAlpha;
        s.currentPos.z += (s.targetPos.z - s.currentPos.z) * lerpAlpha;
        // Authentic step-up onto the HolyBoard: stay at ground height while approaching, then step UP smoothly!
        const targetGroundY =
          s.isOnBoard && distXZ < 0.34
            ? BOARD_HEIGHT
            : getGroundHeight
              ? getGroundHeight(s.currentPos.x, s.currentPos.z)
              : s.targetPos.y;
        const ySpeed = s.isOnBoard && distXZ < 0.34 ? 11.5 : 8.5;
        s.currentPos.y += (targetGroundY - s.currentPos.y) * (1 - Math.exp(-ySpeed * safeDt));
        s.stepProgress = Math.min(1, s.stepProgress + safeDt * 2.4);
      } else {
        s.currentPos.copy(s.targetPos);
        if (!s.isOnBoard && getGroundHeight) {
          s.currentPos.y = getGroundHeight(s.currentPos.x, s.currentPos.z);
        }
        s.stepProgress = 1;
      }

      // Per-foot terrain slope sampling for analytical 2-bone Foot IK (keeps both sneakers dead-flush!)
      let leftFootLift = 0;
      let rightFootLift = 0;
      if (!s.isOnBoard && getGroundHeight && dist <= 0.08) {
        const footHalfStance = 0.115;
        const cosR = Math.cos(s.currentRotY);
        const sinR = Math.sin(s.currentRotY);
        const lx = s.currentPos.x + cosR * footHalfStance;
        const lz = s.currentPos.z - sinR * footHalfStance;
        const rx = s.currentPos.x - cosR * footHalfStance;
        const rz = s.currentPos.z + sinR * footHalfStance;
        const gL = getGroundHeight(lx, lz);
        const gR = getGroundHeight(rx, rz);
        const minG = Math.min(gL, gR);
        s.currentPos.y = minG;
        leftFootLift = THREE.MathUtils.clamp(gL - minG, 0, 0.16);
        rightFootLift = THREE.MathUtils.clamp(gR - minG, 0, 0.16);
      }

      const rotSpeed = inCellyTeam ? 10.5 : 7.0;
      let dRot = normalizeAngle(s.targetRotY - s.currentRotY);
      s.currentRotY += dRot * (1 - Math.exp(-rotSpeed * safeDt));

      const stepArc = dist > 0.06 ? Math.abs(Math.sin(this.elapsed * 11.5 + i)) * 0.048 : 0;

      let celebHop = 0;
      if (s.celebrateTime > 0) {
        s.celebrateTime = Math.max(0, s.celebrateTime - safeDt);
        celebHop = Math.abs(Math.sin(this.elapsed * 9.5 + i)) * 0.14;
      } else if (inCellyTeam && cellyT >= 1.06 && cellyT <= 1.62) {
        // Excited celebratory mini-hop right after the fist-bump contact!
        const hopPhase = (cellyT - 1.06) / 0.56;
        celebHop = Math.sin(hopPhase * Math.PI) * 0.085;
      }

      const liftY = stepArc + celebHop;
      s.group.position.set(s.currentPos.x, s.currentPos.y + liftY, s.currentPos.z);
      s.group.rotation.y = s.currentRotY;

      // Pin contact shadow dead-flush to ground/board surface even when stepping or hopping!
      s.contactShadow.position.y = 0.005 - liftY;
      const shadowMat = s.contactShadow.material as THREE.MeshBasicMaterial;
      shadowMat.opacity = Math.max(0.24, 0.78 - liftY * 2.5);

      // Show cold beverage can strictly for relaxed off-board spectators (hidden when throwing or celebrating!)
      if (s.drinkCan) {
        const holdCan = !s.isOnBoard && !inCellyTeam && s.celebrateTime <= 0 && dist < 0.35;
        s.drinkCan.visible = holdCan;
      }

      const breath = Math.sin(this.elapsed * 2.0 + i * 1.45);
      const sway = Math.sin(this.elapsed * 0.72 + i * 2.35);

      // --- 2. ARTICULATED LEGS, KNEES, ANKLES & PELVIS HEIGHT COMPENSATION ---
      let pelvisDrop = 0;
      let pelvisShiftX = 0;
      let pelvisRollZ = 0;

      if (dist > 0.08) {
        // Crisp athletic jog / authentic lead-foot board step-up with real knee bend!
        const steppingUpOntoBoard = s.isOnBoard && distXZ < 0.55;
        const freq = inCellyTeam ? 14.5 : 11.5;
        const phase = this.elapsed * freq + i * 1.1;
        const swingL = steppingUpOntoBoard ? 0.55 : Math.sin(phase);
        const swingR = steppingUpOntoBoard ? -0.22 : -swingL;
        const amp = inCellyTeam ? 0.52 : steppingUpOntoBoard ? 0.48 : 0.38;

        dampVec3Rot(s.leftLeg, swingL * amp, 0.04, 0.02, 16, safeDt);
        dampVec3Rot(s.rightLeg, swingR * amp, -0.04, -0.02, 16, safeDt);
        dampVec3Rot(
          s.leftKnee,
          steppingUpOntoBoard ? 0.62 : Math.max(0.06, -swingL * amp * 1.35 + 0.14),
          0,
          0,
          16,
          safeDt,
        );
        dampVec3Rot(
          s.rightKnee,
          steppingUpOntoBoard ? 0.28 : Math.max(0.06, -swingR * amp * 1.35 + 0.14),
          0,
          0,
          16,
          safeDt,
        );
        dampVec3Rot(s.leftAnkle, steppingUpOntoBoard ? -0.18 : -swingL * amp * 0.28, 0, 0, 14, safeDt);
        dampVec3Rot(s.rightAnkle, -swingR * amp * 0.28, 0, 0, 14, safeDt);
        pelvisDrop = steppingUpOntoBoard ? 0.032 : 0.012;
      } else if (inCellyTeam) {
        // Planted wide athletic celebration stance solved via 2-bone Foot IK!
        const punchDip =
          cellyT > 0.55 && cellyT < 1.1
            ? Math.sin(smoothstep(0.55, 0.85, cellyT) * Math.PI) * 0.035
            : 0;
        const baseDrop = 0.018 + punchDip;
        const ikL = solveTwoBoneLegIK(LEG_MAX_LEN - baseDrop - leftFootLift);
        const ikR = solveTwoBoneLegIK(LEG_MAX_LEN - baseDrop - rightFootLift);
        dampVec3Rot(s.leftLeg, ikL.hipX - 0.04, 0.14, 0.06, 14, safeDt);
        dampVec3Rot(s.rightLeg, ikR.hipX + 0.04, -0.14, -0.06, 14, safeDt);
        dampVec3Rot(s.leftKnee, ikL.kneeX, 0, 0, 14, safeDt);
        dampVec3Rot(s.rightKnee, ikR.kneeX, 0, 0, 14, safeDt);
        dampVec3Rot(s.leftAnkle, ikL.ankleX + 0.04, 0, -0.06, 14, safeDt);
        dampVec3Rot(s.rightAnkle, ikR.ankleX - 0.04, 0, 0.06, 14, safeDt);
        pelvisDrop = baseDrop;
      } else if (s.isOnBoard) {
        // Athletic bent-knee throwing stance solved via exact 2-bone Foot IK (sneakers flush on board carpet!)
        const throwDip =
          s.throwAnimTime >= 0 && s.throwAnimTime < 0.55
            ? Math.sin((s.throwAnimTime / 0.55) * Math.PI) * 0.032
            : 0;
        const baseDrop = 0.028 + throwDip;
        const ikL = solveTwoBoneLegIK(LEG_MAX_LEN - baseDrop);
        const ikR = solveTwoBoneLegIK(LEG_MAX_LEN - baseDrop);
        dampVec3Rot(s.leftLeg, ikL.hipX - 0.06, 0.10, 0.04, 12, safeDt);
        dampVec3Rot(s.rightLeg, ikR.hipX + 0.05, -0.12, -0.04, 12, safeDt);
        dampVec3Rot(s.leftKnee, ikL.kneeX, 0, 0, 12, safeDt);
        dampVec3Rot(s.rightKnee, ikR.kneeX, 0, 0, 12, safeDt);
        dampVec3Rot(s.leftAnkle, ikL.ankleX + 0.06, 0, -0.04, 12, safeDt);
        dampVec3Rot(s.rightAnkle, ikR.ankleX - 0.05, 0, 0.04, 12, safeDt);
        pelvisDrop = baseDrop;
      } else {
        // Individualized relaxed contrapposto solved via exact 2-bone Foot IK (both soles dead-flush on flat OR sloped beach!)
        const weightSide = s.variant % 2 === 0 ? 1 : -1;
        const baseDrop = 0.011 + (s.variant % 3) * 0.003;
        const softLegExtra = 0.006; // subtle unlocked off-leg knee softness
        const spanL = LEG_MAX_LEN - baseDrop - leftFootLift - (weightSide > 0 ? 0 : softLegExtra);
        const spanR = LEG_MAX_LEN - baseDrop - rightFootLift - (weightSide > 0 ? softLegExtra : 0);
        const ikL = solveTwoBoneLegIK(spanL);
        const ikR = solveTwoBoneLegIK(spanR);

        dampVec3Rot(s.leftLeg, ikL.hipX, 0.13, 0.045, 9, safeDt);
        dampVec3Rot(s.rightLeg, ikR.hipX, -0.13, -0.045, 9, safeDt);
        dampVec3Rot(s.leftKnee, ikL.kneeX, 0, 0, 9, safeDt);
        dampVec3Rot(s.rightKnee, ikR.kneeX, 0, 0, 9, safeDt);
        dampVec3Rot(s.leftAnkle, ikL.ankleX, 0, -0.045, 9, safeDt);
        dampVec3Rot(s.rightAnkle, ikR.ankleX, 0, 0.045, 9, safeDt);

        pelvisDrop = baseDrop;
        pelvisShiftX = weightSide * 0.014 + sway * 0.005;
        pelvisRollZ = -weightSide * 0.022;
      }

      s.pelvis.position.y = dampAngle(s.pelvis.position.y, s.pelvisRestY - pelvisDrop, 12, safeDt);
      s.pelvis.position.x = dampAngle(s.pelvis.position.x, pelvisShiftX, 8, safeDt);
      s.pelvis.rotation.z = dampAngle(s.pelvis.rotation.z, pelvisRollZ, 8, safeDt);

      // --- 3. ARMS, ELBOWS, HANDS & TORSO POSTURE ---
      let targetTorsoX = 0.02 + breath * 0.012;
      let targetTorsoZ = s.isOnBoard ? 0 : -pelvisRollZ * 0.8 + sway * 0.014;
      let cellyTorsoYaw = 0;

      if (inCellyTeam) {
        // SYNCHRONIZED TEAM FIST-BUMP CELLY TIMELINE (peak knuckle contact at EXACT t = 0.85 s!)
        if (cellyT < 0.50) {
          // Energetic jog-in arm pump!
          const p = Math.sin(this.elapsed * 14.5 + i * 1.1);
          dampVec3Rot(s.rightArm, -0.20 + p * 0.48, 0, -0.08, 16, safeDt);
          dampVec3Rot(s.rightElbow, -1.15, 0, 0.08, 16, safeDt);
          dampVec3Rot(s.rightHand, 0, 0.2, 0, 14, safeDt);
          dampVec3Rot(s.leftArm, -0.20 - p * 0.48, 0, 0.08, 16, safeDt);
          dampVec3Rot(s.leftElbow, -1.15, 0, -0.08, 16, safeDt);
          dampVec3Rot(s.leftHand, 0, 0, 0, 14, safeDt);
          targetTorsoX = 0.10;
        } else if (cellyT < 0.72) {
          // Crisp anticipation wind-up right before punching forward!
          const k = smoothstep(0.50, 0.72, cellyT);
          dampVec3Rot(s.rightArm, -0.22 - 0.10 * k, -0.18 * k, -0.16 * k, 18, safeDt);
          dampVec3Rot(s.rightElbow, -1.32 - 0.16 * k, 0.15 * k, 0.10 * k, 18, safeDt);
          dampVec3Rot(s.rightHand, 0.06, 0.45 * k, 0, 18, safeDt);
          dampVec3Rot(s.leftArm, 0.14, 0, 0.14, 14, safeDt);
          dampVec3Rot(s.leftElbow, -0.82, 0, -0.14, 14, safeDt);
          dampVec3Rot(s.leftHand, 0, 0, 0, 14, safeDt);
          targetTorsoX = 0.05;
          cellyTorsoYaw = -0.16 * k; // slight coil right
        } else if (cellyT < 0.91) {
          // SNAP FORWARD INTO SYNCHRONIZED KNUCKLE-TO-KNUCKLE CONTACT AT t = 0.85 s!!
          const k = smoothstep(0.72, 0.85, cellyT);
          const snap = 1 - Math.pow(1 - k, 3);
          // Micro impact recoil tremor right at 0.85..0.91 s
          const impactJitter = cellyT > 0.85 ? Math.sin((cellyT - 0.85) * 95) * 0.025 : 0;

          dampVec3Rot(
            s.rightArm,
            -0.32 - 0.48 * snap + impactJitter,
            -0.18 + 0.24 * snap,
            -0.16 + 0.46 * snap,
            26,
            safeDt,
          );
          dampVec3Rot(
            s.rightElbow,
            -1.48 + 0.56 * snap - impactJitter,
            0.15 + 0.08 * snap,
            0.10 + 0.08 * snap,
            26,
            safeDt,
          );
          dampVec3Rot(s.rightHand, 0.08, 0.52, 0.05, 24, safeDt);
          // Off-hand balances back naturally
          dampVec3Rot(s.leftArm, 0.24, 0, 0.18, 16, safeDt);
          dampVec3Rot(s.leftElbow, -0.95, 0, -0.14, 16, safeDt);
          dampVec3Rot(s.leftHand, 0, 0, 0, 14, safeDt);
          targetTorsoX = 0.12 * snap;
          cellyTorsoYaw = -0.16 + 0.34 * snap; // twists right shoulder cleanly toward partner!
        } else if (cellyT < 1.12) {
          // Crisp "explosion" fist-bump recoil pull-back!
          const k = smoothstep(0.91, 1.10, cellyT);
          dampVec3Rot(s.rightArm, -0.80 + 0.34 * k, 0.06 - 0.20 * k, 0.30 - 0.48 * k, 18, safeDt);
          dampVec3Rot(s.rightElbow, -0.92 - 0.44 * k, 0.20 * (1 - k), 0.18 - 0.10 * k, 18, safeDt);
          dampVec3Rot(s.rightHand, 0.04, 0.35 * (1 - k), 0, 16, safeDt);
          dampVec3Rot(s.leftArm, 0.15 - 0.45 * k, 0, 0.18 + 0.10 * k, 16, safeDt);
          dampVec3Rot(s.leftElbow, -0.95 - 0.20 * k, 0, -0.12, 16, safeDt);
          targetTorsoX = 0.02;
          cellyTorsoYaw = 0.18 * (1 - k);
        } else if (cellyT < 1.80) {
          // Hyped triumphant arm-pump & grin!
          const pump = Math.sin((cellyT - 1.12) * 12.5);
          dampVec3Rot(s.rightArm, -1.62 + pump * 0.28, -0.08, -0.26, 14, safeDt);
          dampVec3Rot(s.rightElbow, -1.05 + pump * 0.22, 0.10, 0.16, 14, safeDt);
          dampVec3Rot(s.rightHand, 0, 0.25, 0, 12, safeDt);
          dampVec3Rot(s.leftArm, -0.75 - pump * 0.18, 0.08, 0.22, 12, safeDt);
          dampVec3Rot(s.leftElbow, -1.18, -0.10, -0.14, 12, safeDt);
          targetTorsoX = -0.04;
          cellyTorsoYaw = pump * 0.06;
        } else {
          // Relaxing back as teammates turn to head back to board spots
          dampVec3Rot(s.rightArm, -0.10, 0, -0.08, 10, safeDt);
          dampVec3Rot(s.rightElbow, -0.72, 0, 0.16, 10, safeDt);
          dampVec3Rot(s.rightHand, 0, 0, 0, 10, safeDt);
          dampVec3Rot(s.leftArm, -0.12, 0, 0.08, 10, safeDt);
          dampVec3Rot(s.leftElbow, -0.78, 0, -0.14, 10, safeDt);
        }
      } else if (s.celebrateTime > 0) {
        // Match-victory team celebration: raised cheering arms with bent elbows!
        const cheerWave = Math.sin(this.elapsed * 11.5 + i * 1.2);
        dampVec3Rot(s.leftArm, -2.28 + cheerWave * 0.24, 0, 0.34, 14, safeDt);
        dampVec3Rot(s.rightArm, -2.35 - cheerWave * 0.24, 0, -0.34, 14, safeDt);
        dampVec3Rot(s.leftElbow, -0.52 + cheerWave * 0.18, 0, -0.12, 14, safeDt);
        dampVec3Rot(s.rightElbow, -0.52 - cheerWave * 0.18, 0, 0.12, 14, safeDt);
        dampVec3Rot(s.leftHand, 0, 0, 0, 12, safeDt);
        dampVec3Rot(s.rightHand, 0, 0, 0, 12, safeDt);
        targetTorsoX = -0.05;
      } else if (s.throwAnimTime >= 0) {
        // Fluid athletic underhand steel-washer toss with real elbow follow-through!
        s.throwAnimTime += safeDt;
        const t = s.throwAnimTime;
        if (t < 0.26) {
          const k = smoothstep(0, 0.26, t);
          dampVec3Rot(s.rightArm, -0.34 + 0.88 * k, -0.14 * k, -0.14 * k, 22, safeDt);
          dampVec3Rot(s.rightElbow, -0.84 + 0.56 * k, 0, 0.08, 22, safeDt);
          dampVec3Rot(s.rightHand, 0.15 * k, 0, 0, 18, safeDt);
          targetTorsoX = 0.12 + 0.08 * k;
          cellyTorsoYaw = -0.22 * k;
        } else if (t < 0.52) {
          const k = smoothstep(0.26, 0.52, t);
          dampVec3Rot(s.rightArm, 0.54 - 1.72 * k, -0.14 + 0.28 * k, -0.14 + 0.30 * k, 26, safeDt);
          dampVec3Rot(s.rightElbow, -0.28 - 0.38 * k, 0, 0.14 * k, 24, safeDt);
          dampVec3Rot(s.rightHand, -0.20 * k, 0.18 * k, 0, 20, safeDt);
          targetTorsoX = 0.20 - 0.08 * k;
          cellyTorsoYaw = -0.22 + 0.38 * k;
        } else if (t < 1.08) {
          const k = smoothstep(0.52, 1.08, t);
          dampVec3Rot(s.rightArm, -1.18 + 0.84 * k, 0.14 * (1 - k), 0.16 - 0.24 * k, 14, safeDt);
          dampVec3Rot(s.rightElbow, -0.66 - 0.18 * k, 0, 0.14, 14, safeDt);
          dampVec3Rot(s.rightHand, 0, 0, 0, 12, safeDt);
          targetTorsoX = 0.12;
          cellyTorsoYaw = 0.16 * (1 - k);
        } else {
          s.throwAnimTime = -1;
        }
        // Left off-hand balances & holds spare washers cleanly at hip/chest
        dampVec3Rot(s.leftArm, -0.28, 0.06, 0.06, 12, safeDt);
        dampVec3Rot(s.leftElbow, -0.98, -0.14, -0.16, 12, safeDt);
        dampVec3Rot(s.leftHand, 0, 0, 0, 12, safeDt);
      } else if (s.isOnBoard) {
        // Focused athletic washer-hold stance on the board (bent elbows, ready to toss!)
        dampVec3Rot(s.rightArm, -0.34 + breath * 0.03, 0.06, -0.06, 10, safeDt);
        dampVec3Rot(s.rightElbow, -0.84 + breath * 0.025, 0.12, 0.14, 10, safeDt);
        dampVec3Rot(s.rightHand, 0.05, 0.12, 0, 10, safeDt);
        dampVec3Rot(s.leftArm, -0.28 - breath * 0.025, -0.04, 0.06, 10, safeDt);
        dampVec3Rot(s.leftElbow, -0.96 - breath * 0.02, -0.16, -0.18, 10, safeDt);
        dampVec3Rot(s.leftHand, 0, -0.12, 0, 10, safeDt);
        targetTorsoX = 0.11 + breath * 0.014;
      } else {
        // LIVING RELAXED BACKYARD SPECTATOR POSES (bent elbows ~42-78 deg, cold drink can in left hand,
        // right hand casually near hip/waist — ZERO stiff straight-down zombie arms!)
        const sipWave = Math.sin(this.elapsed * 0.85 + i * 2.1);
        const relaxShift = Math.sin(this.elapsed * 1.15 + i * 1.7) * 0.04;

        if (s.variant === 0) {
          // Chill Drinker + casual hand resting near hip
          dampVec3Rot(s.leftArm, -0.18 + sipWave * 0.04, 0.08, -0.06, 8, safeDt);
          dampVec3Rot(s.leftElbow, -1.24 - sipWave * 0.05, -0.18, -0.16, 8, safeDt);
          dampVec3Rot(s.leftHand, 0.04, 0.04, 0, 8, safeDt);
          dampVec3Rot(s.rightArm, 0.14 + relaxShift, -0.08, -0.15, 8, safeDt);
          dampVec3Rot(s.rightElbow, -0.82 - relaxShift, 0.16, 0.28, 8, safeDt);
          dampVec3Rot(s.rightHand, 0, 0.10, 0.08, 8, safeDt);
        } else if (s.variant === 1) {
          // Backwards Cap — relaxed low drink hold + loose athletic bent right arm
          dampVec3Rot(s.leftArm, -0.08 + sipWave * 0.035, 0.06, -0.04, 8, safeDt);
          dampVec3Rot(s.leftElbow, -1.10 - sipWave * 0.04, -0.14, -0.14, 8, safeDt);
          dampVec3Rot(s.leftHand, -0.04, 0.02, 0, 8, safeDt);
          dampVec3Rot(s.rightArm, -0.06 + relaxShift, -0.04, -0.06, 8, safeDt);
          dampVec3Rot(s.rightElbow, -0.74 + breath * 0.04, 0.14, 0.16, 8, safeDt);
          dampVec3Rot(s.rightHand, 0, 0.08, 0, 8, safeDt);
        } else if (s.variant === 2) {
          // Focused Watcher — drink held comfortably up near chest, right elbow relaxed forward
          dampVec3Rot(s.leftArm, -0.24 + sipWave * 0.05, 0.10, -0.08, 8, safeDt);
          dampVec3Rot(s.leftElbow, -1.32 - sipWave * 0.05, -0.20, -0.18, 8, safeDt);
          dampVec3Rot(s.leftHand, 0.06, 0.04, 0, 8, safeDt);
          dampVec3Rot(s.rightArm, 0.08 - relaxShift, -0.06, -0.10, 8, safeDt);
          dampVec3Rot(s.rightElbow, -0.88 + breath * 0.035, 0.16, 0.24, 8, safeDt);
          dampVec3Rot(s.rightHand, 0, 0.12, 0.06, 8, safeDt);
        } else {
          // Backwards Cap — easygoing hip-cocked stance holding lime fizz
          dampVec3Rot(s.leftArm, -0.14 + sipWave * 0.04, 0.08, -0.05, 8, safeDt);
          dampVec3Rot(s.leftElbow, -1.18 - sipWave * 0.045, -0.16, -0.16, 8, safeDt);
          dampVec3Rot(s.leftHand, 0.02, 0.04, 0, 8, safeDt);
          dampVec3Rot(s.rightArm, 0.18 + relaxShift, -0.10, -0.16, 8, safeDt);
          dampVec3Rot(s.rightElbow, -0.92 - relaxShift, 0.18, 0.30, 8, safeDt);
          dampVec3Rot(s.rightHand, 0, 0.14, 0.10, 8, safeDt);
        }
      }

      s.torso.rotation.x = dampAngle(s.torso.rotation.x, targetTorsoX, 11, safeDt);
      s.torso.rotation.z = dampAngle(s.torso.rotation.z, targetTorsoZ, 9, safeDt);

      // --- 4. EXPRESSIVE LIVE HEAD-TRACKING, CELLY NODS & NATURAL IDLE GLANCES ---
      let targetHeadYaw = 0;
      let targetHeadPitch = 0;
      let targetHeadRoll = 0;
      let targetTorsoYaw = cellyTorsoYaw;

      if (inCellyTeam) {
        if (cellyT < 0.85) {
          // Locked eye contact on teammate as they close in for the bump!
          targetHeadYaw = -cellyTorsoYaw * 0.65;
          targetHeadPitch = -0.02;
          targetHeadRoll = 0.03;
        } else if (cellyT < 1.72) {
          // Hyped double head-nod right after knuckle impact!
          const nod = Math.sin((cellyT - 0.85) * 14.5) * 0.17;
          targetHeadYaw = -cellyTorsoYaw * 0.55;
          targetHeadPitch = -0.04 + nod;
          targetHeadRoll = Math.cos((cellyT - 0.85) * 9.0) * 0.06;
        }
      } else if (this.celly.active) {
        // Opponents naturally turn their heads to watch the celebrating team!
        const dx = this.celly.center.x - s.currentPos.x;
        const dz = this.celly.center.z - s.currentPos.z;
        const worldYaw = Math.atan2(dx, dz);
        const relYaw = normalizeAngle(worldYaw - s.currentRotY);
        targetHeadYaw = THREE.MathUtils.clamp(relYaw, -0.78, 0.78) * 0.8;
        targetTorsoYaw = THREE.MathUtils.clamp(relYaw * 0.2, -0.18, 0.18);
        targetHeadPitch = 0.02;
      } else if (s.celebrateTime > 0) {
        targetHeadYaw = Math.sin(this.elapsed * 6.5 + i) * 0.16;
        targetHeadPitch = -0.14 + Math.sin(this.elapsed * 11.0 + i) * 0.08;
        targetHeadRoll = Math.cos(this.elapsed * 6.5 + i) * 0.08;
      } else if (this.hasLookTarget) {
        const dx = this.lookTarget.x - s.currentPos.x;
        const dy = this.lookTarget.y - (s.currentPos.y + 1.54);
        const dz = this.lookTarget.z - s.currentPos.z;
        const horizDist = Math.hypot(dx, dz);

        if (horizDist > 0.12) {
          const worldYaw = Math.atan2(dx, dz);
          const relYaw = normalizeAngle(worldYaw - s.currentRotY);
          // Fade out smoothly if target is far behind the player so necks never twist unnaturally
          const inFrontWeight =
            Math.abs(relYaw) < 1.35
              ? 1
              : Math.max(0, 1 - (Math.abs(relYaw) - 1.35) / 0.75);
          const clampedYaw = THREE.MathUtils.clamp(relYaw, -0.86, 0.86) * inFrontWeight;
          const rawPitch = -Math.atan2(dy, Math.max(0.3, horizDist));
          const clampedPitch = THREE.MathUtils.clamp(rawPitch, -0.46, 0.34) * inFrontWeight;

          targetHeadYaw = clampedYaw * 0.78;
          targetTorsoYaw = THREE.MathUtils.clamp(clampedYaw * 0.22, -0.18, 0.18);
          targetHeadPitch = clampedPitch;
          targetHeadRoll = -clampedYaw * 0.06;
        }
      } else if (s.isOnBoard) {
        targetHeadYaw = Math.sin(this.elapsed * 1.1 + i) * 0.04;
        targetHeadPitch = 0.04 + breath * 0.015;
      } else {
        // Layered dual-sine backyard spectatorship glances (each player feels alive & distinct!)
        targetHeadYaw =
          Math.sin(this.elapsed * 0.68 + i * 2.15) * 0.19 +
          Math.sin(this.elapsed * 1.43 + i * 0.9) * 0.07;
        targetHeadPitch =
          0.02 + Math.sin(this.elapsed * 0.52 + i * 1.7) * 0.045;
        targetHeadRoll = Math.sin(this.elapsed * 0.44 + i * 2.8) * 0.035;
        targetTorsoYaw = targetHeadYaw * 0.18;
      }

      const trackSpeed = this.hasLookTarget || inCellyTeam ? 10.5 : 4.5;
      const headAlpha = 1 - Math.exp(-trackSpeed * safeDt);
      s.headYaw += (targetHeadYaw - s.headYaw) * headAlpha;
      s.headPitch += (targetHeadPitch - s.headPitch) * headAlpha;
      s.headRoll += (targetHeadRoll - s.headRoll) * headAlpha;
      s.torsoYaw += (targetTorsoYaw - s.torsoYaw) * (1 - Math.exp(-6.5 * safeDt));

      s.torso.rotation.y = s.torsoYaw;
      s.head.rotation.set(s.headPitch, s.headYaw, s.headRoll);

      // --- 5. FACIAL EXPRESSIONS (MORPH TARGETS), NATURAL BLINKING & EYE DART ---
      // Eye dart leads HeadPivot slightly toward flying washers / teammate eye contact!
      const targetEyeYaw = THREE.MathUtils.clamp((targetHeadYaw - s.headYaw) * 0.65, -0.24, 0.24);
      const targetEyePitch = THREE.MathUtils.clamp((targetHeadPitch - s.headPitch) * 0.55, -0.18, 0.18);
      const eyeAlpha = 1 - Math.exp(-18 * safeDt);
      s.eyeYaw += (targetEyeYaw - s.eyeYaw) * eyeAlpha;
      s.eyePitch += (targetEyePitch - s.eyePitch) * eyeAlpha;
      if (s.leftEye) s.leftEye.rotation.set(s.eyePitch, s.eyeYaw, 0);
      if (s.rightEye) s.rightEye.rotation.set(s.eyePitch, s.eyeYaw, 0);

      // Natural staggered 145 ms blink cycle every 2.8 - 5.4 s
      let blinkWeight = 0;
      if (s.blinkElapsed >= 0) {
        s.blinkElapsed += safeDt;
        const dur = 0.145;
        if (s.blinkElapsed >= dur) {
          s.blinkElapsed = -1;
          s.blinkTimer = 2.8 + ((Math.sin(this.elapsed * 3.7 + i * 2.9) * 0.5 + 0.5) * 2.6);
        } else {
          blinkWeight = Math.sin((s.blinkElapsed / dur) * Math.PI);
        }
      } else {
        s.blinkTimer -= safeDt;
        if (s.blinkTimer <= 0) {
          s.blinkElapsed = 0;
        }
      }

      const wantCheer = inCellyTeam || s.celebrateTime > 0 ? 1.0 : 0.0;
      const wantFocus = !wantCheer && s.isOnBoard ? 0.85 : 0.0;
      const wantSuspense = !wantCheer && !s.isOnBoard && this.suspenseActive ? 0.92 : 0.0;

      const mAlpha = 1 - Math.exp(-10 * safeDt);
      s.morphCheer += (wantCheer - s.morphCheer) * mAlpha;
      s.morphFocus += (wantFocus - s.morphFocus) * mAlpha;
      s.morphSuspense += (wantSuspense - s.morphSuspense) * mAlpha;

      for (const fm of s.faceMorphs) {
        const inf = fm.mesh.morphTargetInfluences;
        if (!inf) continue;
        if (fm.blink !== undefined) inf[fm.blink] = blinkWeight;
        if (fm.cheerGrin !== undefined) inf[fm.cheerGrin] = s.morphCheer;
        if (fm.focusSquint !== undefined) inf[fm.focusSquint] = s.morphFocus;
        if (fm.suspenseOh !== undefined) inf[fm.suspenseOh] = s.morphSuspense;
      }
    }
  }
}
