import * as THREE from 'three';
import {
  BloomEffect,
  DepthOfFieldEffect,
  EffectComposer,
  EffectPass,
  RenderPass,
  SMAAEffect,
  SMAAPreset,
  ToneMappingEffect,
  ToneMappingMode,
  VignetteEffect,
} from 'postprocessing';
import { SoundEngine, type FootstepSurface, type TensionLevel } from '../audio/SoundEngine';
import { computeAiThrow } from './AiPlayer';
import {
  BOARD_HEIGHT,
  BOARD_LENGTH,
  BOARD_WIDTH,
  NORTH_BOARD_Z,
  SOUTH_BOARD_Z,
  TEAM_COLORS,
  getBoardHoleWorldPositions,
} from './constants';
import { detectDoReMi, doesThrowCancelOpponent, otherTeam, resolveHalfRound } from './rules';
import {
  ALL_SEATS,
  getActiveSeatOwner,
  getSeatDisplayName,
  getSeatId,
  sanitizeRoomCode,
  type CellyBroadcast,
  type RoomState,
  type ServerMessage,
  type SettledWasherSnapshot,
  type ThrowFxEvent,
  type WasherPoseFrame,
} from '../net/protocol';
import { RoomClient, loadSavedOnlineName } from '../net/RoomClient';
import type {
  AiDifficulty,
  BoardSide,
  GameMode,
  HoleValue,
  PlayerNames,
  TeamId,
  ThrowArc,
  ThrowInput,
} from './types';
import { PhysicsWorld, type ActiveWasherBody } from '../physics/PhysicsWorld';
import { AimIndicator } from '../scene/AimIndicator';
import { loadAllHolyBoardAssets } from '../scene/AssetLoader';
import { CameraRig } from '../scene/CameraRig';
import { CharacterRoster } from '../scene/Characters';
import { CinematicGradeEffect } from '../scene/CinematicGradeEffect';
import { EnvironmentManager } from '../scene/EnvironmentManager';
import type { SettingMetadata } from '../scene/environments/types';
import { createHolyBoardMesh, type HolyBoardBuild } from '../scene/HolyBoardMesh';
import { FirstPersonHands } from '../scene/FirstPersonHands';
import {
  createWasherContactShadow,
  createWasherMesh,
  setWashersNightGlow,
  updateWasherContactShadow,
} from '../scene/WasherMesh';
import { HudController, computeDoReMiWatch, type DoReMiWatchState } from '../ui/HudController';

type GamePhase =
  | 'title'
  | 'pass_handoff'
  | 'step_onto_board'
  | 'zoom_fpv'
  | 'aim'
  | 'power'
  | 'flatness'
  | 'throwing'
  | 'flight'
  | 'online_wait_resolve'
  | 'online_spectate'
  | 'doremi_celly'
  | 'ai_thinking'
  | 'round_tally'
  | 'side_swap'
  | 'victory';

interface RemoteWasherVisual {
  id: string;
  team: TeamId;
  mesh: THREE.Group;
  targetPos: THREE.Vector3;
  targetQuat: THREE.Quaternion;
  lastPos: THREE.Vector3;
  vel: THREE.Vector3;
  speed: number;
}

interface ConfettiPiece {
  mesh: THREE.Mesh;
  vel: THREE.Vector3;
  rotVel: THREE.Vector3;
  life: number;
}

interface TrailSample {
  pos: THREE.Vector3;
  age: number;
  widthScale: number;
}

interface ImpactGrain {
  mesh: THREE.Mesh;
  vel: THREE.Vector3;
  rotVel: THREE.Vector3;
  baseScale: number;
  age: number;
  maxLife: number;
  floorY: number;
}

interface DustPuff {
  sprite: THREE.Sprite;
  vel: THREE.Vector3;
  startScale: number;
  endScale: number;
  baseOpacity: number;
  age: number;
  maxLife: number;
}

interface ImpactSpark {
  mesh: THREE.Mesh;
  vel: THREE.Vector3;
  age: number;
  maxLife: number;
  baseLength: number;
}

interface ShockRing {
  mesh: THREE.Mesh;
  startScale: number;
  endScale: number;
  baseOpacity: number;
  billboard: boolean;
  age: number;
  maxLife: number;
}

const MAX_TRAIL_POINTS = 36;
const TAP_LOCK_DEBOUNCE_MS = 110;

export class HolyBoardGame {
  private container: HTMLElement;
  private renderer!: THREE.WebGLRenderer;
  private composer!: EffectComposer;
  private bloomEffect!: BloomEffect;
  private dofEffect!: DepthOfFieldEffect;
  private dofPass!: EffectPass;
  private currentBokehScale = 0;
  private dofFocusTarget = new THREE.Vector3();
  private baseVignetteDarkness = 0.34;
  private chromaPulseTimer = 0;
  private cinematicGradeEffect!: CinematicGradeEffect;
  private vignetteEffect!: VignetteEffect;
  private scene!: THREE.Scene;
  private camera!: THREE.PerspectiveCamera;
  private contactShadowTex!: THREE.Texture;
  private washerShadowPool: THREE.Mesh[] = [];

  private env!: EnvironmentManager;
  private southBoard!: HolyBoardBuild;
  private northBoard!: HolyBoardBuild;
  private physics!: PhysicsWorld;
  private characters!: CharacterRoster;
  private fpvHands!: FirstPersonHands;
  private aimIndicator!: AimIndicator;
  private cameraRig!: CameraRig;
  private sound = new SoundEngine();
  private hud!: HudController;

  // Game settings & match state
  private mode: GameMode = 'ai';
  private difficulty: AiDifficulty = 'pro';
  private names: PlayerNames = {
    blueP1: 'You',
    blueP2: 'Teammate',
    redP1: 'Rival 1',
    redP2: 'Rival 2',
  };

  private phase: GamePhase = 'title';
  private scores: Record<TeamId, number> = { blue: 0, red: 0 };
  private activeSide: BoardSide = 'south';
  private firstTeamThisHalf: TeamId = 'blue';
  private activeTeam: TeamId = 'blue';
  private turnInHalf: 1 | 2 = 1; // 1 = first thrower on this side, 2 = second thrower

  private firstThrows: HoleValue[] = [];
  private secondThrows: HoleValue[] = [];
  private pendingDoReMiTeam: TeamId | null = null;
  private nextFirstTeamAfterTally: TeamId = 'blue';

  // Active 3-touch oscillation values & shot arc
  private selectedArc: ThrowArc = 'mid';
  private meterClock = 0;
  private currentAim = 0;
  private currentPower = 0.5;
  private currentFlatness = 0;
  private lockedAim = 0;
  private lockedPower = 0.5;

  // Flight tracking, knock-ins & dramatic Do-Re-Mi slow-mo zoom
  private activeWasher: ActiveWasherBody | null = null;
  private settlePostTimer = 0;
  private waitingForSecondaryWashers = 0;
  private knockInOccurredThisThrow = false;
  private holeDropCancelFiredThisThrow = false;
  private slowMoActive = false;
  private currentTimeScale = 1.0;
  private doReMiWatch: DoReMiWatchState | null = null;
  private doReMiTargetHolePos: THREE.Vector3 | null = null;
  private doReMiCloseupTriggered = false;
  private doReMiCloseupReleased = false;
  private doReMiSlowMoElapsed = 0;

  // Team Fist-Bump Celly orchestration state
  private cellyElapsed = 0;
  private cellyDuration = 2.1;
  private cellyContactFired = false;
  private cellyTeam: TeamId = 'blue';
  private cellyNextAction: 'opponent_turn' | 'resolve_half_round' | 'online_room' = 'opponent_turn';
  private cellyIsCancel = false;
  private cellyOnlineNextRoom: RoomState | null = null;

  // Online multiplayer WebSocket client & remote spectator sync state
  private roomClient!: RoomClient;
  private onlineTurnSeq = -1;
  private onlineMatchId = -1;
  private onlineLastSide: BoardSide = 'south';
  private onlineLastControlledByMe = false;
  private onlineLastPhase: RoomState['phase'] | null = null;
  private onlineNetFrameAccum = 0;
  private onlineTallySoundSeq = -1;
  private onlineVictorySoundSeq = -1;
  private remoteWashers = new Map<string, RemoteWasherVisual>();
  private remoteActiveWasherId: string | null = null;

  // Timers / helpers
  private phaseTimer = 0;
  private hitStopTimer = 0;
  private lastTapLockMs = 0;
  private aiThrowTimeout: number | null = null;
  private skipAiRequested = false;
  private stats = { fivesSunk: 0, perfectFlats: 0, totalThrows: 0 };
  private tmpProbeFocus = new THREE.Vector3();
  private tmpCamForward = new THREE.Vector3();
  private tmpCamUp = new THREE.Vector3();
  private pendingFootsteps: Array<{
    delay: number;
    surface: FootstepSurface;
    pos: [number, number, number];
  }> = [];

  // Flight ribbon trail (high-visibility luminous arc behind thin 5.6mm spinning washer)
  private trailMesh!: THREE.Mesh;
  private trailGeo!: THREE.BufferGeometry;
  private trailMat!: THREE.ShaderMaterial;
  private trailPosAttr!: THREE.BufferAttribute;
  private trailUvAttr!: THREE.BufferAttribute;
  private trailSamples: TrailSample[] = [];
  private trailHalfWidth = 0.032;
  private trailMaxAge = 0.36;
  private trailTime = 0;
  private tmpTan = new THREE.Vector3();
  private tmpView = new THREE.Vector3();
  private tmpSide = new THREE.Vector3();

  // Impact sand/turf/carpet dust burst FX + HDR metallic sparks & expanding score/celly rings
  private grainGeo = new THREE.DodecahedronGeometry(1, 0);
  private grainMaterials = new Map<number, THREE.MeshLambertMaterial>();
  private dustTexture!: THREE.CanvasTexture;
  private impactGrains: ImpactGrain[] = [];
  private dustPuffs: DustPuff[] = [];
  private lastDustSpawnMs = 0;
  private sparkGeo = new THREE.BoxGeometry(0.0032, 0.0032, 0.048);
  private impactSparks: ImpactSpark[] = [];
  private lastSparkSpawnMs = 0;
  private shockRingGeo = new THREE.RingGeometry(0.024, 0.048, 32);
  private shockRings: ShockRing[] = [];
  private tmpSparkLook = new THREE.Vector3();

  // 3D Celebration Confetti bursts
  private confetti: ConfettiPiece[] = [];
  private confettiGeo = new THREE.PlaneGeometry(0.055, 0.032);

  private lastFrameMs = 0;

  constructor(container: HTMLElement) {
    this.container = container;
  }

  public async init(): Promise<void> {
    // 1. Renderer configured for pmndrs/postprocessing AgX + Selective Mipmap Bloom pipeline!
    this.renderer = new THREE.WebGLRenderer({
      antialias: false, // SMAA in postprocessing handles crisp AA with HalfFloat HDR!
      powerPreference: 'high-performance',
    });
    const isMobile = window.innerWidth < 768;
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, isMobile ? 1.6 : 2));
    this.renderer.setSize(window.innerWidth, window.innerHeight);
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.NoToneMapping; // Handled once in EffectPass via AgX!
    this.container.appendChild(this.renderer.domElement);

    // 2. Scene & Camera
    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(
      54,
      window.innerWidth / window.innerHeight,
      0.06,
      180,
    );
    this.scene.add(this.camera);

    this.cameraRig = new CameraRig(this.camera);
    this.cameraRig.updateAspect(window.innerWidth, window.innerHeight);

    // 3. Load Real Poly Haven HDRIs, Photoscanned PBR Textures & 9 Sculpted Blender GLBs!
    const assets = await loadAllHolyBoardAssets(this.renderer);
    this.contactShadowTex = assets.sprites.contactShadow;

    // 4. Post-Processing Pipeline:
    // WebGL2 MSAA (4x desktop / 2x mobile) + HalfFloat HDR -> Bloom + AgX + Merged Grading/Grain/CAS + Vignette
    // -> Separate post-AgX SMAA EffectPass (when multisampling < 4) with output dithering so AA NEVER overwrites AgX/Bloom!
    const msaaSamples = isMobile ? 2 : 4;
    this.composer = new EffectComposer(this.renderer, {
      frameBufferType: THREE.HalfFloatType,
      multisampling: msaaSamples,
    });
    this.composer.addPass(new RenderPass(this.scene, this.camera));

    // Contextual HDR Bokeh Depth of Field (ONLY enabled on Title, Do-Re-Mi slow-mo, Fist-Bump Celly & Victory;
    // 100% bypassed with 0 GPU cost during FPV aim & washer flight!)
    this.dofEffect = new DepthOfFieldEffect(this.camera, {
      focusDistance: 3.5,
      focusRange: 2.8,
      bokehScale: 0,
      resolutionScale: 0.5,
    });
    this.dofPass = new EffectPass(this.camera, this.dofEffect);
    this.dofPass.enabled = false;
    this.composer.addPass(this.dofPass);

    this.bloomEffect = new BloomEffect({
      mipmapBlur: true,
      luminanceThreshold: 0.96,
      luminanceSmoothing: 0.3,
      intensity: 0.54,
    });
    this.cinematicGradeEffect = new CinematicGradeEffect();
    this.vignetteEffect = new VignetteEffect({ offset: 0.34, darkness: 0.34 });

    const mainPostPass = new EffectPass(
      this.camera,
      this.bloomEffect,
      new ToneMappingEffect({ mode: ToneMappingMode.AGX }),
      this.cinematicGradeEffect,
      this.vignetteEffect,
    );

    if (this.composer.multisampling < 4) {
      this.composer.addPass(mainPostPass);
      const smaaPass = new EffectPass(
        this.camera,
        new SMAAEffect({ preset: SMAAPreset.MEDIUM }),
      );
      smaaPass.dithering = true;
      this.composer.addPass(smaaPass);
    } else {
      mainPostPass.dithering = true;
      this.composer.addPass(mainPostPass);
    }

    // 5. Boards (Real photoscanned plywood + woven royal-blue marine carpet + ground contact shadows!)
    this.southBoard = createHolyBoardMesh('south', assets);
    this.southBoard.group.position.set(0, 0, SOUTH_BOARD_Z);
    this.scene.add(this.southBoard.group);

    this.northBoard = createHolyBoardMesh('north', assets);
    this.northBoard.group.position.set(0, 0, NORTH_BOARD_Z);
    this.scene.add(this.northBoard.group);

    // 6. Four Photorealistic 3D Environments (Real HDRIs, Water.js, ez-tree, Blender Hero Props & Bonfire!)
    this.env = new EnvironmentManager(this.scene, assets, {
      onNightModeChanged: (isNight) => {
        this.southBoard.setNightGlow(isNight);
        this.northBoard.setNightGlow(isNight);
        setWashersNightGlow(isNight);
      },
    });

    // 7. Real 240Hz Rapier3D Physics World using exact welded 3-hole Trimesh board geometry
    this.physics = new PhysicsWorld({
      onImpactSound: (kind, intensity, worldPos, inCup) => {
        this.sound.playImpact(kind, intensity, worldPos, inCup);
        this.cameraRig.triggerImpactPulse(intensity, kind);

        if (kind === 'washer' && intensity >= 0.25) {
          const nowMs = performance.now();
          if (nowMs - this.lastSparkSpawnMs > 45) {
            this.lastSparkSpawnMs = nowMs;
            const hitPos = worldPos
              ? new THREE.Vector3(worldPos[0], worldPos[1], worldPos[2])
              : this.estimateWasherCollisionPos();
            if (hitPos) {
              this.spawnWasherSparks(hitPos.x, hitPos.y, hitPos.z, intensity);
              if (this.phase === 'flight' && this.activeWasher) {
                this.broadcastOnlineThrowFx({
                  fx: 'impact',
                  kind: 'washer',
                  intensity,
                  pos: [hitPos.x, hitPos.y, hitPos.z],
                  inCup,
                });
              }
            }
          }
          if (intensity >= 0.52) {
            this.triggerHitStop(0.045);
          }
        } else if (
          this.phase === 'flight' &&
          this.activeWasher &&
          (kind === 'ground' || kind === 'carpet' || kind === 'wood')
        ) {
          const nowMs = performance.now();
          if (nowMs - this.lastDustSpawnMs > 55) {
            this.lastDustSpawnMs = nowMs;
            const t = this.activeWasher.rigidBody.translation();
            const px = worldPos ? worldPos[0] : t.x;
            const pz = worldPos ? worldPos[2] : t.z;
            const surfY =
              kind === 'ground'
                ? 0.012
                : kind === 'carpet'
                  ? BOARD_HEIGHT + 0.008
                  : Math.max(0.025, worldPos ? worldPos[1] : t.y);
            this.spawnImpactDust(px, surfY, pz, kind, intensity);
            this.broadcastOnlineThrowFx({
              fx: 'impact',
              kind,
              intensity,
              pos: [px, surfY, pz],
              inCup,
            });
          }
        } else if (this.phase === 'flight' && this.activeWasher) {
          this.broadcastOnlineThrowFx({ fx: 'impact', kind, intensity, pos: worldPos, inCup });
        }
      },
      onHoleDrop: (boardSide, holeVal, team, washer) => {
        const board = boardSide === 'south' ? this.southBoard : this.northBoard;
        const idx: 0 | 1 | 2 = holeVal === 1 ? 0 : holeVal === 3 ? 1 : 2;

        const holeSpec = getBoardHoleWorldPositions(boardSide).find((h) => h.value === holeVal);
        const holeX = holeSpec?.x ?? 0;
        const holeZ = holeSpec?.z ?? (boardSide === 'south' ? SOUTH_BOARD_Z : NORTH_BOARD_Z);
        const holeWorldPos: [number, number, number] = [holeX, BOARD_HEIGHT + 0.04, holeZ];

        const isKnockIn = Boolean(washer && washer !== this.activeWasher);
        if (isKnockIn) {
          const prevCancelledPairs = Math.min(
            this.firstThrows.filter((v) => v === holeVal).length,
            this.secondThrows.filter((v) => v === holeVal).length,
          );
          this.knockInOccurredThisThrow = true;
          // Immediately re-sync live board scores so scoreboard dots update & knock-in cancels/Do-Re-Mi count!
          this.syncLiveThrowsFromPhysics();
          this.checkKnockInCompletedFirstDoReMi();

          const nextCancelledPairs = Math.min(
            this.firstThrows.filter((v) => v === holeVal).length,
            this.secondThrows.filter((v) => v === holeVal).length,
          );
          const knockInCancelled = !this.pendingDoReMiTeam && nextCancelledPairs > prevCancelledPairs;

          this.triggerHitStop(knockInCancelled ? 0.05 : 0.045);
          board.flashHole(idx, knockInCancelled ? 0xff6a3d : TEAM_COLORS[team].hex);
          this.spawnScorePopRing(
            holeX,
            BOARD_HEIGHT + 0.015,
            holeZ,
            knockInCancelled ? 0xff6a3d : holeVal === 5 ? 0xffd447 : TEAM_COLORS[team].hex,
            true,
          );
          if (knockInCancelled) {
            this.sound.playCancelSound(holeVal, holeWorldPos);
            this.hud.showCallout(`🚫 KNOCK-IN · CANCELLED ${holeVal}!`, 'cancel', 1950);
          } else {
            this.sound.playKnockInChime(holeVal, holeWorldPos);
            this.hud.showCallout(
              `💥 KNOCK-IN! +${holeVal} FOR ${team.toUpperCase()}!`,
              'knockin',
              1950,
            );
          }
          this.broadcastOnlineThrowFx({
            fx: 'hole_drop',
            boardSide,
            holeVal,
            team,
            isKnockIn: true,
            isCancel: knockInCancelled,
            pos: [holeX, BOARD_HEIGHT + 0.32, holeZ],
          });
          this.characters.triggerTeamCelebrate(team, 1.55);
          this.spawnConfetti(holeX, BOARD_HEIGHT + 0.32, holeZ, holeVal === 5 ? 44 : 28, team);
          if (holeVal === 5) {
            this.stats.fivesSunk++;
          }
          this.syncScoreboard();
        } else {
          const isCancel =
            this.turnInHalf === 2 &&
            !this.pendingDoReMiTeam &&
            doesThrowCancelOpponent(this.firstThrows, this.secondThrows, holeVal);
          if (isCancel) {
            this.triggerHitStop(0.05);
          }
          board.flashHole(idx, isCancel ? 0xff6a3d : TEAM_COLORS[team].hex);
          this.spawnScorePopRing(
            holeX,
            BOARD_HEIGHT + 0.015,
            holeZ,
            isCancel ? 0xff6a3d : holeVal === 5 ? 0xffd447 : TEAM_COLORS[team].hex,
            holeVal === 5 || isCancel,
          );
          if (isCancel) {
            this.holeDropCancelFiredThisThrow = true;
            this.sound.playCancelSound(holeVal, holeWorldPos);
          } else {
            this.sound.playScoreChime(holeVal, holeWorldPos);
          }
          this.broadcastOnlineThrowFx({
            fx: 'hole_drop',
            boardSide,
            holeVal,
            team,
            isKnockIn: false,
            isCancel,
            pos: [holeX, BOARD_HEIGHT + 0.35, holeZ],
          });
          this.characters.triggerTeamCelebrate(team, 1.35);
          if (holeVal === 5) {
            this.stats.fivesSunk++;
            this.spawnConfetti(holeX, BOARD_HEIGHT + 0.35, holeZ, 38, team);
          }
        }
      },
    });

    this.initFlightTrail();
    this.dustTexture = this.createSoftDustTexture();
    this.initWasherShadowPool(8);

    await this.physics.init(
      {
        vertices: this.southBoard.deckColliderVertices,
        indices: this.southBoard.deckColliderIndices,
      },
      {
        vertices: this.northBoard.deckColliderVertices,
        indices: this.northBoard.deckColliderIndices,
      },
    );

    // 8. Grounded Blender Characters, Sculpted Anatomical First-Person Hands & Subtle Aim Indicator
    this.characters = new CharacterRoster(this.scene, assets);
    this.fpvHands = new FirstPersonHands(this.camera, assets);
    this.fpvHands.updateViewport(this.camera);
    this.aimIndicator = new AimIndicator(this.scene);

    // 7. Online Multiplayer WebSocket Client (Cloudflare Durable Objects)
    this.roomClient = new RoomClient({
      onStatusChange: (status, detail) => {
        this.hud.setOnlineConnectionStatus(status, detail);
      },
      onRoomState: (room) => {
        this.applyOnlineRoomState(room);
      },
      onServerMessage: (msg) => {
        this.handleOnlineServerMessage(msg);
      },
      onError: (message) => {
        this.hud.showOnlineError(message);
        if (this.phase !== 'title') {
          this.hud.showCallout(message, 'warn', 2400);
        }
      },
    });

    // 8. Mobile HUD
    this.hud = new HudController({
      onStartGame: () => this.startNewMatch(),
      onSelectTheme: (theme) => {
        this.sound.unlock();
        if (this.isOnlineActive() && this.roomClient.room?.hostId === this.roomClient.clientId) {
          this.roomClient.setTheme(theme);
        }
        this.env.applyTheme(theme);
        this.applySettingState(this.env.getSettingMetadata(theme));
      },
      onSelectMode: (mode) => {
        this.mode = mode;
      },
      onSelectDifficulty: (diff) => {
        this.difficulty = diff;
      },
      onSelectArc: (arc) => {
        if (this.phase !== 'aim' && this.phase !== 'power') return;
        this.sound.unlock();
        this.setSelectedArc(arc, true);
      },
      onToggleMute: () => {
        this.sound.unlock();
        this.sound.setMuted(!this.sound.muted);
        return this.sound.muted;
      },
      onReturnHome: () => this.returnToTitle(),
      onNextRoundContinue: () => this.continueAfterRoundTally(),
      onPassReady: () => this.beginStepOntoBoard(),
      onSkipAiTurn: () => {
        this.skipAiRequested = true;
      },
      onUpdateNames: (names) => {
        this.names = names;
      },
      onRematch: () => {
        if (this.isOnlineActive()) {
          this.roomClient.sendRematch();
        } else {
          this.startNewMatch();
        }
      },
      onCreateOnlineRoom: ({ name, format }) => {
        this.sound.unlock();
        this.mode = 'online';
        void this.roomClient.createRoom({
          name,
          format,
          theme: this.env.currentTheme,
          aiDifficulty: this.difficulty,
        });
      },
      onJoinOnlineRoom: ({ code, name }) => {
        this.sound.unlock();
        this.mode = 'online';
        this.roomClient.joinRoom(code, name);
      },
      onLobbySetFormat: (format) => this.roomClient.setFormat(format),
      onLobbySetTheme: (theme) => {
        this.sound.unlock();
        this.roomClient.setTheme(theme);
      },
      onLobbyClaimSeat: (seat) => this.roomClient.claimSeat(seat),
      onLobbyStartMatch: () => {
        this.sound.unlock();
        this.roomClient.startMatch();
      },
      onLobbyLeave: () => this.returnToTitle(),
      onVictoryReturnLobby: () => this.roomClient.sendReturnLobby(),
      onSendEmote: (emoji) => {
        this.sound.unlock();
        this.roomClient.sendEmote(emoji);
      },
    });

    this.hud.hydrateCustomInputs(this.names);
    const inviteCode = sanitizeRoomCode(
      new URLSearchParams(window.location.search).get('room') || '',
    );
    this.hud.hydrateOnlineInputs(loadSavedOnlineName(), inviteCode);
    if (inviteCode) {
      this.mode = 'online';
    }
    const initialMeta = this.env.getSettingMetadata();
    this.applySettingState(initialMeta);
    this.hud.highlightThemeButtons(initialMeta.id);
    this.setSelectedArc('mid', false);
    this.hud.showTitle();

    // 8. Input bindings (tap anywhere on canvas for 3-touch throws + Space/Enter on desktop!)
    window.addEventListener('resize', () => this.onResize());
    this.renderer.domElement.addEventListener('pointerdown', (e) => {
      if (e.target !== this.renderer.domElement) return;
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      if (this.phase === 'title') return;
      this.sound.unlock();
      this.handleActionTap();
    });
    window.addEventListener('keydown', (e) => {
      if (e.code === 'Space' || e.code === 'Enter') {
        const canTap =
          this.phase === 'aim' ||
          this.phase === 'power' ||
          this.phase === 'flatness' ||
          (!this.isOnlineActive() &&
            (this.phase === 'step_onto_board' ||
              this.phase === 'zoom_fpv' ||
              this.phase === 'side_swap'));
        if (canTap) {
          e.preventDefault();
          this.sound.unlock();
          this.handleActionTap();
        }
      }
    });

    // Pre-compile WebGL2 shader pipelines before revealing canvas to eliminate first-frame jank!
    try {
      await this.renderer.compileAsync(this.scene, this.camera);
    } catch {
      // Graceful fallback on environments where parallel shader compile is unavailable
    }

    // Hide loading curtain
    document.getElementById('loading-overlay')?.classList.add('hidden');

    // Start render loop
    this.lastFrameMs = performance.now();
    requestAnimationFrame((t) => this.loop(t));
  }

  private applySettingState(meta: SettingMetadata): void {
    this.cameraRig.setIndoorBounds(meta.cameraBounds);
    this.physics.setGroundSurface(meta.groundSurface);
    this.physics.setRoomWalls(meta.roomWalls);
    this.sound.setAmbientTheme(meta.ambientAudio);

    // Per-setting AgX exposure, selective Bloom, Vignette & Cinematic Grading/Grain/CAS tuning
    const pp = meta.postProcessing;
    const isGarage = meta.id === 'garage';
    this.renderer.toneMappingExposure = pp.toneMappingExposure;
    this.bloomEffect.luminanceMaterial.threshold = pp.bloomThreshold;
    this.bloomEffect.luminanceMaterial.smoothing = pp.bloomSmoothing;
    this.bloomEffect.intensity = pp.bloomIntensity;
    this.vignetteEffect.offset = pp.vignetteOffset;
    this.baseVignetteDarkness = pp.vignetteDarkness;
    this.vignetteEffect.darkness = pp.vignetteDarkness;
    this.cinematicGradeEffect.setGrading({
      colorTemp: pp.colorTemp ?? (isGarage ? 0.06 : 0.0),
      colorTint: pp.colorTint ?? (isGarage ? 0.01 : 0.0),
      contrast: pp.contrast ?? (isGarage ? 1.08 : 1.05),
      saturation: pp.saturation ?? (isGarage ? 1.04 : 1.05),
      filmGrain: pp.filmGrain ?? (isGarage ? 0.018 : 0.014),
      sharpen: pp.sharpen ?? (isGarage ? 0.34 : 0.3),
    });

    // Take dark Wayfarer sunglasses OFF indoors (The Man Cave) & at night (Night Glow) to showcase expressive eyes!
    this.characters?.setSunglassesVisible(!meta.isEnclosed && !meta.isNightGlow);

    // Enhance painted steel washer reflections inside The Man Cave so warm amber & cyan fridge glint crisply!
    const washerEnvIntensity = meta.id === 'garage' ? 1.25 : 1.0;
    for (const w of this.physics.washers) {
      this.applyWasherEnvIntensity(w.mesh, washerEnvIntensity);
    }
    for (const rw of this.remoteWashers.values()) {
      this.applyWasherEnvIntensity(rw.mesh, washerEnvIntensity);
    }
  }

  private applyWasherEnvIntensity(washerMesh: THREE.Group, intensity: number): void {
    washerMesh.traverse((obj) => {
      if ((obj as THREE.Mesh).isMesh) {
        const mat = (obj as THREE.Mesh).material as THREE.MeshStandardMaterial;
        if (mat && 'envMapIntensity' in mat) {
          mat.envMapIntensity = intensity;
        }
      }
    });
  }

  private onResize(): void {
    const w = window.innerWidth;
    const h = window.innerHeight;
    this.renderer.setSize(w, h);
    this.composer.setSize(w, h);
    this.cameraRig.updateAspect(w, h);
    this.fpvHands.updateViewport(this.camera);
  }

  private isOnlineActive(): boolean {
    return this.mode === 'online' && this.roomClient.room !== null;
  }

  private isHumanTurn(team: TeamId): boolean {
    if (this.isOnlineActive()) {
      const room = this.roomClient.room!;
      return getActiveSeatOwner(room) === this.roomClient.clientId;
    }
    return this.mode === 'pvp' || team === 'blue';
  }

  private getActivePlayerName(): string {
    if (this.isOnlineActive()) {
      const room = this.roomClient.room!;
      const seat = getSeatId(this.activeTeam, this.activeSide);
      return getSeatDisplayName(room, seat);
    }
    if (this.activeTeam === 'blue') {
      return this.activeSide === 'south' ? this.names.blueP1 : this.names.blueP2;
    }
    return this.activeSide === 'south' ? this.names.redP1 : this.names.redP2;
  }

  private getBlueTeamLabel(): string {
    if (this.isOnlineActive()) {
      const room = this.roomClient.room!;
      if (room.format === '1v1') {
        return getSeatDisplayName(room, 'blue_south');
      }
    }
    return 'Blue Crew';
  }

  private getRedTeamLabel(): string {
    if (this.isOnlineActive()) {
      const room = this.roomClient.room!;
      if (room.format === '1v1') {
        return getSeatDisplayName(room, 'red_south');
      }
    }
    return 'Red Squad';
  }

  private startNewMatch(): void {
    this.sound.unlock();
    this.sound.setAmbientTheme(this.env.currentTheme);
    this.clearPendingAiTimeout();
    this.clearFlightTrail();
    this.clearImpactFx();
    this.clearRemoteWashers();
    this.setCharactersLookAt(null);
    this.hud.setOnlineInGameChrome(false);
    this.hud.setTeamHeaderLabels('Blue Crew', 'Red Squad');

    this.physics.clearAllWashers(this.scene);
    this.activeWasher = null;
    this.resetDramaticFlightState();
    this.scores = { blue: 0, red: 0 };
    this.activeSide = 'south';
    this.firstTeamThisHalf = 'blue';
    this.activeTeam = 'blue';
    this.turnInHalf = 1;
    this.firstThrows = [];
    this.secondThrows = [];
    this.pendingDoReMiTeam = null;
    this.setSelectedArc('mid', false);
    this.stats = { fivesSunk: 0, perfectFlats: 0, totalThrows: 0 };

    this.hud.showInGame();
    this.syncScoreboard();
    this.beginPlayerTurn();
  }

  private returnToTitle(): void {
    this.clearPendingAiTimeout();
    this.clearFlightTrail();
    this.clearImpactFx();
    this.clearRemoteWashers();
    this.setCharactersLookAt(null);

    if (this.roomClient.room || this.roomClient.status !== 'disconnected') {
      this.roomClient.disconnect();
      this.resetOnlineSessionState();
      if (window.location.search.includes('room=')) {
        window.history.replaceState({}, '', window.location.pathname);
      }
    }

    this.physics.clearAllWashers(this.scene);
    this.activeWasher = null;
    this.pendingDoReMiTeam = null;
    this.resetDramaticFlightState();
    this.setSelectedArc('mid', false);
    this.characters.resetAllToIdle();
    this.fpvHands.setVisible(false);
    this.aimIndicator.configure('south', 'blue', false);
    this.aimIndicator.setTargetHoleHint('south', null);
    this.cameraRig.setTitleOrbit();
    this.phase = 'title';
    this.pendingFootsteps.length = 0;
    this.syncAudioTension();
    this.hud.setTeamHeaderLabels('Blue Crew', 'Red Squad');
    this.hud.setOnlineInGameChrome(false);
    this.hud.showTitle();
  }

  private resetOnlineSessionState(): void {
    this.onlineTurnSeq = -1;
    this.onlineMatchId = -1;
    this.onlineLastSide = 'south';
    this.onlineLastControlledByMe = false;
    this.onlineLastPhase = null;
    this.onlineNetFrameAccum = 0;
    this.onlineTallySoundSeq = -1;
    this.onlineVictorySoundSeq = -1;
    this.cellyOnlineNextRoom = null;
  }

  private resetDramaticFlightState(): void {
    this.slowMoActive = false;
    this.currentTimeScale = 1.0;
    this.doReMiWatch = null;
    this.doReMiTargetHolePos = null;
    this.doReMiCloseupTriggered = false;
    this.doReMiCloseupReleased = false;
    this.doReMiSlowMoElapsed = 0;
    this.knockInOccurredThisThrow = false;
    this.holeDropCancelFiredThisThrow = false;
    this.waitingForSecondaryWashers = 0;
    this.cellyElapsed = 0;
    this.cellyContactFired = false;
    this.hitStopTimer = 0;
    this.chromaPulseTimer = 0;
  }

  private triggerHitStop(durationSec: number): void {
    this.hitStopTimer = Math.max(this.hitStopTimer, durationSec);
    // Pair every tactile micro hit-stop (knock-in, cancel, fist-bump) with a subtle 180ms radial chroma pulse!
    this.chromaPulseTimer = Math.max(this.chromaPulseTimer, 0.18);
  }

  private initWasherShadowPool(count: number): void {
    for (let i = 0; i < count; i++) {
      const shadow = createWasherContactShadow(this.contactShadowTex);
      this.scene.add(shadow);
      this.washerShadowPool.push(shadow);
    }
  }

  private getWasherSurfaceY(x: number, z: number): number {
    const halfW = BOARD_WIDTH * 0.5 + 0.015;
    const halfL = BOARD_LENGTH * 0.5 + 0.015;
    const onSouth = Math.abs(x) <= halfW && Math.abs(z - SOUTH_BOARD_Z) <= halfL;
    const onNorth = Math.abs(x) <= halfW && Math.abs(z - NORTH_BOARD_Z) <= halfL;
    if (onSouth || onNorth) {
      return BOARD_HEIGHT;
    }
    return this.env.getGroundHeight(x, z);
  }

  private updateWasherContactShadows(): void {
    let idx = 0;
    const ensureShadow = (): THREE.Mesh => {
      if (idx >= this.washerShadowPool.length) {
        const extra = createWasherContactShadow(this.contactShadowTex);
        this.scene.add(extra);
        this.washerShadowPool.push(extra);
      }
      return this.washerShadowPool[idx++];
    };

    for (const w of this.physics.washers) {
      const p = w.mesh.position;
      const surfaceY = this.getWasherSurfaceY(p.x, p.z);
      updateWasherContactShadow(ensureShadow(), p.x, p.y, p.z, surfaceY);
    }
    for (const rw of this.remoteWashers.values()) {
      const p = rw.mesh.position;
      const surfaceY = this.getWasherSurfaceY(p.x, p.z);
      updateWasherContactShadow(ensureShadow(), p.x, p.y, p.z, surfaceY);
    }
    for (let i = idx; i < this.washerShadowPool.length; i++) {
      this.washerShadowPool[i].visible = false;
    }
  }

  /** Finds the closest washer-to-washer contact midpoint for metallic spark spawns. */
  private estimateWasherCollisionPos(): THREE.Vector3 | null {
    const list = this.physics.washers;
    if (list.length === 0) return null;
    if (list.length === 1) return list[0].mesh.position.clone();

    let bestA = this.activeWasher ?? list[0];
    let bestB = list[0] === bestA ? list[1] : list[0];
    let bestDistSq = Number.POSITIVE_INFINITY;

    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const dSq = list[i].mesh.position.distanceToSquared(list[j].mesh.position);
        if (dSq < bestDistSq) {
          bestDistSq = dSq;
          bestA = list[i];
          bestB = list[j];
        }
      }
    }

    return new THREE.Vector3()
      .addVectors(bestA.mesh.position, bestB.mesh.position)
      .multiplyScalar(0.5);
  }

  private setSelectedArc(arc: ThrowArc, playFeedback = false): void {
    this.selectedArc = arc;
    this.hud.setSelectedArc(arc);
    this.hud.setPowerTargets(PhysicsWorld.getHolePowerTargets(arc));
    this.aimIndicator.setArc(arc, !playFeedback);
    this.fpvHands.setSelectedArc(arc);
    if (playFeedback) {
      this.sound.playArcSelect(arc);
    }
  }

  /** Re-syncs every completed throw slot in BOTH firstThrows & secondThrows from live physics washers. */
  private syncLiveThrowsFromPhysics(): void {
    for (const w of this.physics.washers) {
      if (w === this.activeWasher) continue;
      const val = this.physics.detectHoleForWasher(w);
      if (w.turnHalf === 1 && w.throwSlot !== undefined && w.throwSlot < this.firstThrows.length) {
        this.firstThrows[w.throwSlot] = val;
      } else if (
        w.turnHalf === 2 &&
        w.throwSlot !== undefined &&
        w.throwSlot < this.secondThrows.length
      ) {
        this.secondThrows[w.throwSlot] = val;
      }
    }
  }

  /** If Turn 2 accidentally knocks in Thrower 1's sitting washer to complete a Do-Re-Mi, alert immediately! */
  private checkKnockInCompletedFirstDoReMi(): void {
    if (
      this.turnInHalf === 2 &&
      !this.pendingDoReMiTeam &&
      this.firstThrows.length === 3 &&
      detectDoReMi(this.firstThrows).achieved
    ) {
      this.pendingDoReMiTeam = this.firstTeamThisHalf;
      this.sound.playDoReMiWatchCue();
    }
  }

  private clearPendingAiTimeout(): void {
    if (this.aiThrowTimeout !== null) {
      window.clearTimeout(this.aiThrowTimeout);
      this.aiThrowTimeout = null;
    }
  }

  private setCharactersLookAt(pos: THREE.Vector3 | null): void {
    this.characters.lookAtTarget(pos);
  }

  private syncScoreboard(): void {
    const blueThrows =
      this.firstTeamThisHalf === 'blue' ? this.firstThrows : this.secondThrows;
    const redThrows =
      this.firstTeamThisHalf === 'red' ? this.firstThrows : this.secondThrows;
    const activeTurnThrows = this.getCurrentTurnThrows();

    this.hud.updateScoreboard({
      blueScore: this.scores.blue,
      redScore: this.scores.red,
      blueThrows,
      redThrows,
      activeTeam: this.activeTeam,
      activePlayerLabel: this.getActivePlayerName(),
      activeSide: this.activeSide,
      pendingDoReMiTeam: this.pendingDoReMiTeam,
      activeTurnThrows,
      isActiveHuman: this.isHumanTurn(this.activeTeam),
    });

    const watch = computeDoReMiWatch(activeTurnThrows);
    this.doReMiWatch = watch;
    this.aimIndicator.setTargetHoleHint(this.activeSide, watch ? watch.neededHole : null);
    this.syncAudioTension();
  }

  private getActiveGroundSurface(): FootstepSurface {
    const s = this.env.getSettingMetadata().groundSurface;
    if (s === 'sand') return 'sand';
    if (s === 'carpet') return 'carpet';
    return 'grass';
  }

  private queueStepOntoBoardFootsteps(side: BoardSide, team: TeamId): void {
    const boardZ = side === 'south' ? SOUTH_BOARD_Z : NORTH_BOARD_Z;
    const approachDir = side === 'south' ? 1 : -1;
    const sideSign = team === 'blue' ? -1 : 1;
    const surf = this.getActiveGroundSurface();
    this.pendingFootsteps.push(
      { delay: 0.02, surface: surf, pos: [sideSign * 0.65, 0.02, boardZ + approachDir * 0.45] },
      { delay: 0.23, surface: surf, pos: [sideSign * 0.28, 0.02, boardZ + approachDir * 0.2] },
      { delay: 0.44, surface: 'board', pos: [0, BOARD_HEIGHT, boardZ - approachDir * 0.25] },
    );
  }

  private syncAudioTension(): void {
    let level: TensionLevel = 'none';
    if (
      this.phase !== 'title' &&
      this.phase !== 'round_tally' &&
      this.phase !== 'victory'
    ) {
      if (this.doReMiWatch !== null || this.pendingDoReMiTeam !== null) {
        level = 'doremi_watch';
      } else if (Math.max(this.scores.blue, this.scores.red) >= 16) {
        level = 'match_point';
      }
    }
    this.sound.setTensionState(level);
  }

  private beginPlayerTurn(): void {
    this.setSelectedArc('mid', false);
    this.syncScoreboard();
    this.skipAiRequested = false;

    if (this.mode === 'pvp') {
      this.phase = 'pass_handoff';
      this.fpvHands.setVisible(false);
      this.aimIndicator.configure(this.activeSide, this.activeTeam, false);
      this.hud.setThrowStep('hidden');
      this.hud.setAiTurnBanner(false);
      this.hud.showPassPrompt(this.getActivePlayerName(), this.activeTeam, this.activeSide);
      this.cameraRig.startStepOnBoard(this.activeSide, this.activeTeam);
      return;
    }

    this.beginStepOntoBoard();
  }

  /**
   * Iconic opening beat: Active thrower steps UP onto the HolyBoard with toes behind front edge!
   * Human -> smooth zoom into First-Person View holding the washer!
   * AI -> broadcast spectator cam watching the opponent throw!
   */
  private beginStepOntoBoard(): void {
    this.hud.hidePassPrompt();
    this.hud.setThrowStep('hidden');
    this.aimIndicator.configure(this.activeSide, this.activeTeam, false);
    this.fpvHands.setVisible(false);

    this.characters.stepThrowerOntoBoard(this.activeTeam, this.activeSide);
    const boardZ = this.activeSide === 'south' ? SOUTH_BOARD_Z : NORTH_BOARD_Z;
    this.sound.playWasherClink([0, 1.0, boardZ]);
    this.queueStepOntoBoardFootsteps(this.activeSide, this.activeTeam);

    if (this.isHumanTurn(this.activeTeam)) {
      this.hud.setAiTurnBanner(false);
      this.phase = 'step_onto_board';
      this.phaseTimer = 0.88; // Watch them step up onto the board, toes behind edge!
      this.cameraRig.startStepOnBoard(this.activeSide, this.activeTeam);
    } else {
      this.hud.setAiTurnBanner(true, `${this.getActivePlayerName()} stepping up...`);
      this.phase = 'ai_thinking';
      this.phaseTimer = 1.05;
      this.cameraRig.setAiSpectate(this.activeSide, this.activeTeam);
    }
  }

  private startZoomIntoFpv(): void {
    this.phase = 'zoom_fpv';
    const remaining = 3 - this.getCurrentTurnThrows().length;
    this.fpvHands.setTeamAndRemaining(this.activeTeam, remaining);

    this.cameraRig.startZoomToFPV(this.activeSide, 0.72, () => {
      // Hide local 3rd-person body once inside their eyes, slide in FPV hands!
      this.characters.setThrowerHiddenForFPV(this.activeTeam, this.activeSide, true);
      this.fpvHands.setVisible(true);
      this.beginAimStep();
    });
  }

  private getCurrentTurnThrows(): HoleValue[] {
    return this.turnInHalf === 1 ? this.firstThrows : this.secondThrows;
  }

  private beginAimStep(): void {
    const remaining = 3 - this.getCurrentTurnThrows().length;
    this.fpvHands.setTeamAndRemaining(this.activeTeam, remaining);
    this.fpvHands.setVisible(true);
    this.fpvHands.setLiveInputs(0, 0, 0);

    this.characters.setThrowerHiddenForFPV(this.activeTeam, this.activeSide, true);
    this.cameraRig.setFpvAim(this.activeSide);

    this.phase = 'aim';
    this.meterClock = Math.random() * Math.PI * 2;
    this.aimIndicator.configure(this.activeSide, this.activeTeam, true);
    this.aimIndicator.setArc(this.selectedArc, false);
    this.hud.setSelectedArc(this.selectedArc);
    this.hud.setPowerTargets(PhysicsWorld.getHolePowerTargets(this.selectedArc));
    this.hud.setThrowStep('aim');
    this.sound.playWasherClink();
  }

  private handleActionTap(): void {
    const nowMs = performance.now();

    // Offline animation-cancel fast-forward: tapping canvas during intro transitions skips straight to aiming!
    if (!this.isOnlineActive() && (this.mode === 'ai' || this.mode === 'pvp')) {
      if (this.phase === 'step_onto_board' || this.phase === 'zoom_fpv') {
        if (this.isHumanTurn(this.activeTeam)) {
          this.lastTapLockMs = nowMs;
          this.characters.setThrowerHiddenForFPV(this.activeTeam, this.activeSide, true);
          this.cameraRig.snapToFpvAim(this.activeSide);
          this.beginAimStep();
          return;
        }
      } else if (this.phase === 'side_swap') {
        this.lastTapLockMs = nowMs;
        if (this.mode === 'ai' && this.isHumanTurn(this.activeTeam)) {
          this.characters.stepThrowerOntoBoard(this.activeTeam, this.activeSide);
          this.characters.setThrowerHiddenForFPV(this.activeTeam, this.activeSide, true);
          this.cameraRig.snapToFpvAim(this.activeSide);
          this.beginAimStep();
        } else {
          this.beginPlayerTurn();
        }
        return;
      }
    }

    if (this.phase === 'aim') {
      if (nowMs - this.lastTapLockMs < TAP_LOCK_DEBOUNCE_MS) return;
      this.lastTapLockMs = nowMs;
      this.lockedAim = this.currentAim;
      this.aimIndicator.setAim(this.lockedAim, true);
      this.cameraRig.setFpvAimLookOffset(this.lockedAim);
      this.sound.playTapLock(1);
      this.phase = 'power';
      this.meterClock = 0; // Start power smoothly from bottom so timing is fair & rhythmic!
      this.hud.setThrowStep('power');
      return;
    }

    if (this.phase === 'power') {
      if (nowMs - this.lastTapLockMs < TAP_LOCK_DEBOUNCE_MS) return;
      this.lastTapLockMs = nowMs;
      this.lockedPower = this.currentPower;
      this.sound.playTapLock(2);
      this.phase = 'flatness';
      this.meterClock = Math.PI * 0.35; // Start tilted off-center so you must time the level tap!
      this.hud.setThrowStep('flatness');
      return;
    }

    if (this.phase === 'flatness') {
      if (nowMs - this.lastTapLockMs < TAP_LOCK_DEBOUNCE_MS) return;
      this.lastTapLockMs = nowMs;
      const flatness = this.currentFlatness;
      const absFlat = Math.abs(flatness);
      const quality: 'perfect' | 'clean' | 'wobble' =
        absFlat < 0.14 ? 'perfect' : absFlat < 0.28 ? 'clean' : 'wobble';

      this.sound.playTapLock(3, quality);
      if (quality === 'perfect') {
        this.stats.perfectFlats++;
        this.hud.showCallout('★ PERFECT FLAT SPIN!', 'green');
      } else if (quality === 'clean') {
        this.hud.showCallout('CLEAN TOSS', 'info');
      } else {
        this.hud.showCallout('WOBBLY RELEASE!', 'warn');
      }
      this.broadcastOnlineThrowFx({ fx: 'flatness_callout', quality });

      this.phase = 'throwing';
      this.hud.setThrowStep('locked');
      this.aimIndicator.configure(this.activeSide, this.activeTeam, false);

      this.fpvHands.playThrowAnimation(
        () => {
          if (this.phase !== 'throwing') return;
          this.launchPhysicsWasher(this.activeTeam, {
            aimNormalized: this.lockedAim,
            powerNormalized: this.lockedPower,
            flatnessNormalized: flatness,
            arc: this.selectedArc,
          });
        },
        () => {
          // Keep hands visible for the ~220ms wrist-snap follow-through, then smoothly lower out of frame!
          if (this.phase === 'flight') {
            this.fpvHands.setVisible(false);
          }
        },
      );
      return;
    }

    // Allow tapping during flight settle to keep pacing snappy once ALL washers have settled
    if (
      this.phase === 'flight' &&
      this.activeWasher?.settled &&
      this.physics.areAllWashersSettled() &&
      this.settlePostTimer > 0.25
    ) {
      this.settlePostTimer = 99;
    }
  }

  private launchPhysicsWasher(team: TeamId, input: ThrowInput): void {
    if (this.phase !== 'throwing') return;
    this.stats.totalThrows++;
    const washerMesh = createWasherMesh(team);
    this.applyWasherEnvIntensity(washerMesh, this.env.currentTheme === 'garage' ? 1.25 : 1.0);
    this.scene.add(washerMesh);

    const turnArr = this.getCurrentTurnThrows();
    const throwSlot = Math.min(2, turnArr.length) as 0 | 1 | 2;
    const netId = `${this.turnInHalf}-${throwSlot}`;
    const body = this.physics.spawnThrowWasher(team, this.activeSide, input, washerMesh, {
      turnHalf: this.turnInHalf,
      throwSlot,
      netId,
    });
    this.activeWasher = body;
    this.settlePostTimer = 0;
    this.waitingForSecondaryWashers = 0;
    this.knockInOccurredThisThrow = false;
    this.holeDropCancelFiredThisThrow = false;
    this.slowMoActive = false;
    this.currentTimeScale = 1.0;
    this.onlineNetFrameAccum = 0;

    if (this.isOnlineActive()) {
      const p = washerMesh.position;
      const q = washerMesh.quaternion;
      this.roomClient.send({
        type: 'throw_launch',
        turnSeq: this.onlineTurnSeq,
        washerId: netId,
        team,
        side: this.activeSide,
        turnHalf: this.turnInHalf,
        throwSlot,
        input,
        startPos: [p.x, p.y, p.z],
        startQuat: [q.x, q.y, q.z, q.w],
      });
    }

    // Arm Dramatic Do-Re-Mi Watch slow-mo close-up whenever Throw #3 can clinch or cancel a Do-Re-Mi!
    this.doReMiWatch = computeDoReMiWatch(turnArr);
    this.doReMiCloseupTriggered = false;
    this.doReMiCloseupReleased = false;
    this.doReMiSlowMoElapsed = 0;
    if (this.doReMiWatch) {
      const targetSide: BoardSide = this.activeSide === 'south' ? 'north' : 'south';
      const holeSpec = getBoardHoleWorldPositions(targetSide).find(
        (h) => h.value === this.doReMiWatch!.neededHole,
      );
      this.doReMiTargetHolePos = holeSpec
        ? new THREE.Vector3(holeSpec.x, BOARD_HEIGHT, holeSpec.z)
        : null;
    } else {
      this.doReMiTargetHolePos = null;
    }

    this.startFlightTrail(team, body.flatnessError, washerMesh.position);
    this.setCharactersLookAt(washerMesh.position);
    this.sound.playThrowWhoosh(body.flatnessError, input.arc ?? this.selectedArc);
    if (this.fpvHands.isThrowing()) {
      // Keep FPV hands visible through their ~220ms wrist-snap follow-through & add a subtle release punch!
      this.cameraRig.triggerReleasePunch(input.powerNormalized);
    } else {
      this.fpvHands.setVisible(false);
    }
    this.cameraRig.setFlightFollow(this.activeSide, washerMesh.position);
    this.phase = 'flight';
  }

  private handleWasherSettled(): void {
    const washer = this.activeWasher;
    if (!washer) return;

    // Re-sync earlier live washers FIRST (while activeWasher is still set so it is skipped),
    // so cancel detection reflects any earlier knock-ins accurately before recording this throw!
    this.syncLiveThrowsFromPhysics();

    const scoredHole = this.physics.detectHoleForWasher(washer);
    const turnArr = this.getCurrentTurnThrows();
    const isCancel =
      this.turnInHalf === 2 &&
      !this.pendingDoReMiTeam &&
      scoredHole > 0 &&
      doesThrowCancelOpponent(this.firstThrows, turnArr, scoredHole);

    const p = washer.rigidBody.translation();
    const onDeck = p.y >= BOARD_HEIGHT - 0.015 && Math.abs(p.x) <= 0.25;

    turnArr.push(scoredHole);
    this.activeWasher = null;
    this.doReMiTargetHolePos = null;
    this.doReMiCloseupTriggered = false;
    this.doReMiCloseupReleased = false;
    this.slowMoActive = false;
    this.currentTimeScale = 1.0;
    this.setCharactersLookAt(null);

    this.checkKnockInCompletedFirstDoReMi();

    // Online multiplayer: push authoritative settled result & resting washer poses to Durable Object!
    if (this.isOnlineActive()) {
      const settledWashers = this.physics.getWasherSnapshots();
      this.phase = 'online_wait_resolve';
      this.hud.setThrowStep('hidden');
      this.roomClient.send({
        type: 'throw_complete',
        turnSeq: this.onlineTurnSeq,
        scoredHole,
        firstThrows: [...this.firstThrows],
        secondThrows: [...this.secondThrows],
        settledWashers,
        wasCancel: isCancel,
        onDeck,
      });
      return;
    }

    // Crisp result callout — call out cancellations immediately instead of "+1/+3/+5"!
    if (isCancel && scoredHole > 0) {
      if (!this.holeDropCancelFiredThisThrow) {
        this.sound.playCancelSound(scoredHole as 1 | 3 | 5, [p.x, p.y, p.z]);
      }
      this.hud.showCallout(`🚫 CANCELLED ${scoredHole}!`, 'cancel', 1750);
    } else if (scoredHole === 5) {
      this.hud.showCallout('🔥 +5 POINTER!!', 'gold');
    } else if (scoredHole === 3) {
      this.hud.showCallout('+3 MIDDLE HOLE!', 'green');
    } else if (scoredHole === 1) {
      this.hud.showCallout('+1 FRONT HOLE!', 'info');
    } else if (!this.knockInOccurredThisThrow) {
      this.hud.showCallout(onDeck ? 'ON BOARD (0)' : 'MISS', 'warn');
    }

    this.syncScoreboard();

    // High-stakes tension chime when Throw #2 puts the active player on DO-RE-MI WATCH!
    if (turnArr.length === 2 && computeDoReMiWatch(turnArr)) {
      this.sound.playDoReMiWatchCue();
    }

    // Still have more washers to throw in this player's 3-washer turn?
    if (turnArr.length < 3) {
      if (this.isHumanTurn(this.activeTeam)) {
        this.beginAimStep();
      } else {
        this.phase = 'ai_thinking';
        this.phaseTimer = this.skipAiRequested ? 0.2 : 0.72;
        this.cameraRig.setAiSpectate(this.activeSide, this.activeTeam);
      }
      return;
    }

    // Player finished all 3 throws!
    this.characters.setThrowerHiddenForFPV(this.activeTeam, this.activeSide, false);
    this.hud.setThrowStep('hidden');
    this.hud.setAiTurnBanner(false);

    if (this.turnInHalf === 1) {
      // Check if Thrower 1 just nailed a DO-RE-MI (including via knock-in!)
      const drm = detectDoReMi(this.firstThrows);
      if (drm.achieved) {
        this.pendingDoReMiTeam = this.activeTeam;
        this.startDoReMiCelly(this.activeTeam, 'opponent_turn', false);
        return;
      }

      // Now Opponent on the SAME side throws their 3 washers!
      this.turnInHalf = 2;
      this.activeTeam = otherTeam(this.firstTeamThisHalf);
      this.beginPlayerTurn();
      return;
    }

    // Check if Thrower 2 just completed a Walk-Off (or Clutch Cancel!) Do-Re-Mi!
    const drm2 = detectDoReMi(this.secondThrows);
    if (drm2.achieved) {
      const isCancel = detectDoReMi(this.firstThrows).achieved;
      this.startDoReMiCelly(this.activeTeam, 'resolve_half_round', isCancel);
      return;
    }

    this.finishHalfRound();
  }

  private startDoReMiCelly(
    team: TeamId,
    nextAction: 'opponent_turn' | 'resolve_half_round' | 'online_room',
    isCancel: boolean,
    onlineNextRoom: RoomState | null = null,
  ): void {
    this.phase = 'doremi_celly';
    this.cellyElapsed = 0;
    this.cellyDuration = 2.1;
    this.cellyContactFired = false;
    this.cellyTeam = team;
    this.cellyNextAction = nextAction;
    this.cellyIsCancel = isCancel;
    this.cellyOnlineNextRoom = onlineNextRoom;

    this.fpvHands.setVisible(false);
    this.aimIndicator.configure(this.activeSide, this.activeTeam, false);
    this.hud.setThrowStep('hidden');
    this.hud.setAiTurnBanner(false);
    this.setCharactersLookAt(null);

    // Unhide local thrower & bring BOTH teammates together for a crisp knuckle-to-knuckle fist bump!
    this.characters.setThrowerHiddenForFPV(team, this.activeSide, false);
    this.characters.startFistBumpCelly(team, this.activeSide);
    this.cameraRig.setFistBumpCelly(this.activeSide);
    const cellyPos = this.characters.getFistBumpContactPos(this.activeSide);
    const surf = this.getActiveGroundSurface();
    this.pendingFootsteps.push(
      { delay: 0.12, surface: surf, pos: [cellyPos.x - 0.5, 0.02, cellyPos.z] },
      { delay: 0.30, surface: surf, pos: [cellyPos.x + 0.35, 0.02, cellyPos.z] },
      { delay: 0.48, surface: surf, pos: [cellyPos.x, 0.02, cellyPos.z] },
    );
    this.syncScoreboard();
  }

  private finishHalfRound(): void {
    // Final live re-sync right before resolution
    this.syncLiveThrowsFromPhysics();

    // Both players on this side have finished all 3 throws -> Resolve the half-round!
    const res = resolveHalfRound({
      firstTeam: this.firstTeamThisHalf,
      firstThrows: this.firstThrows,
      secondThrows: this.secondThrows,
      scores: this.scores,
    });

    this.scores.blue = res.blueScore.after;
    this.scores.red = res.redScore.after;
    this.nextFirstTeamAfterTally = res.nextFirstTeam;
    this.pendingDoReMiTeam = null;
    this.syncScoreboard();

    if (res.winner) {
      this.phase = 'victory';
      this.pendingFootsteps.length = 0;
      this.syncAudioTension();
      this.cameraRig.setVictoryOrbit();
      this.characters.resetAllToIdle();
      this.characters.triggerTeamCelebrate(res.winner, 12);
      this.sound.playWinFanfare();
      this.spawnConfetti(0, 1.6, 0, 95, res.winner);
      this.hud.showVictory({
        winner: res.winner,
        winReason: res.winReason,
        winnerLabel: res.winner === 'blue' ? this.getBlueTeamLabel() : 'Red Squad',
        blueScore: this.scores.blue,
        redScore: this.scores.red,
        stats: this.stats,
      });
      return;
    }

    if (res.doReMiCancelled) {
      this.sound.playDoReMiFanfare();
    } else if (res.blueScore.busted || res.redScore.busted) {
      this.sound.playBustSound();
    }

    this.phase = 'round_tally';
    this.syncAudioTension();
    this.hud.showRoundTally(res, this.getBlueTeamLabel());
  }

  private continueAfterRoundTally(): void {
    if (this.isOnlineActive()) {
      this.roomClient.sendTallyReady();
      return;
    }

    this.hud.hideRoundTally();
    this.clearFlightTrail();
    this.setCharactersLookAt(null);
    this.physics.clearAllWashers(this.scene);

    // Flip sides! Teammates on the opposite board throw back the other way!
    this.activeSide = this.activeSide === 'south' ? 'north' : 'south';
    this.firstTeamThisHalf = this.nextFirstTeamAfterTally;
    this.activeTeam = this.firstTeamThisHalf;
    this.turnInHalf = 1;
    this.firstThrows = [];
    this.secondThrows = [];
    this.pendingDoReMiTeam = null;

    this.characters.resetAllToIdle();
    this.cameraRig.setSideSwap(this.activeSide);
    this.phase = 'side_swap';
    this.phaseTimer = 1.05;
    this.syncScoreboard();
  }

  private initFlightTrail(): void {
    const vertCount = MAX_TRAIL_POINTS * 2;
    const positions = new Float32Array(vertCount * 3);
    const uvs = new Float32Array(vertCount * 2);
    const indices = new Uint16Array((MAX_TRAIL_POINTS - 1) * 6);

    for (let i = 0; i < MAX_TRAIL_POINTS - 1; i++) {
      const v0 = i * 2;
      const v1 = v0 + 1;
      const v2 = v0 + 2;
      const v3 = v0 + 3;
      const idx = i * 6;
      indices[idx] = v0;
      indices[idx + 1] = v1;
      indices[idx + 2] = v2;
      indices[idx + 3] = v1;
      indices[idx + 4] = v3;
      indices[idx + 5] = v2;
    }

    this.trailGeo = new THREE.BufferGeometry();
    this.trailPosAttr = new THREE.BufferAttribute(positions, 3);
    this.trailPosAttr.setUsage(THREE.DynamicDrawUsage);
    this.trailUvAttr = new THREE.BufferAttribute(uvs, 2);
    this.trailUvAttr.setUsage(THREE.DynamicDrawUsage);
    this.trailGeo.setAttribute('position', this.trailPosAttr);
    this.trailGeo.setAttribute('uv', this.trailUvAttr);
    this.trailGeo.setIndex(new THREE.BufferAttribute(indices, 1));
    this.trailGeo.setDrawRange(0, 0);

    this.trailMat = new THREE.ShaderMaterial({
      uniforms: {
        uColor: { value: new THREE.Color(0.3, 0.95, 1.35) },
        uOpacity: { value: 0.78 },
        uCoreBoost: { value: 0.7 },
        uWobble: { value: 0.0 },
        uTime: { value: 0.0 },
      },
      vertexShader: /* glsl */ `
        varying vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform vec3 uColor;
        uniform float uOpacity;
        uniform float uCoreBoost;
        uniform float uWobble;
        uniform float uTime;
        varying vec2 vUv;
        void main() {
          float across = clamp(1.0 - abs(vUv.y * 2.0 - 1.0), 0.0, 1.0);
          float core = pow(across, 1.45);
          float headBlend = smoothstep(0.0, 0.055, vUv.x);
          float tailFade = pow(clamp(1.0 - vUv.x, 0.0, 1.0), 1.75);
          float flutter = 1.0 - uWobble * 0.36 * (0.5 + 0.5 * sin(vUv.x * 28.0 - uTime * 22.0));
          float hotCore = pow(across, 3.0) * (1.0 - vUv.x) * uCoreBoost;
          vec3 col = mix(uColor, vec3(1.42, 1.45, 1.5), clamp(hotCore, 0.0, 1.0));
          float alpha = core * headBlend * tailFade * uOpacity * flutter;
          if (alpha < 0.004) discard;
          gl_FragColor = vec4(col, alpha);
        }
      `,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.NormalBlending,
      toneMapped: false,
    });

    this.trailMesh = new THREE.Mesh(this.trailGeo, this.trailMat);
    this.trailMesh.visible = false;
    this.trailMesh.frustumCulled = false;
    this.trailMesh.renderOrder = 4;
    this.scene.add(this.trailMesh);
  }

  private startFlightTrail(team: TeamId, flatnessError: number, startPos: THREE.Vector3): void {
    this.trailSamples = [{ pos: startPos.clone(), age: 0, widthScale: 1.0 }];
    this.trailTime = 0;

    const isBlue = team === 'blue';
    const isPerfect = flatnessError < 0.14;
    const isClean = flatnessError < 0.28;

    const uColor = this.trailMat.uniforms.uColor.value as THREE.Color;
    if (isPerfect) {
      // Crisp luminous cyan / coral ribbon (subtle selective bloom on Perfect Flat spin!)
      if (isBlue) {
        uColor.setRGB(0.28, 0.98, 1.38);
      } else {
        uColor.setRGB(1.42, 0.45, 0.32);
      }
      this.trailMat.uniforms.uOpacity.value = 0.8;
      this.trailMat.uniforms.uCoreBoost.value = 0.72;
      this.trailMat.uniforms.uWobble.value = 0.0;
      this.trailHalfWidth = 0.036;
      this.trailMaxAge = 0.4;
    } else if (isClean) {
      if (isBlue) {
        uColor.setRGB(0.26, 0.78, 1.04);
      } else {
        uColor.setRGB(1.04, 0.41, 0.3);
      }
      this.trailMat.uniforms.uOpacity.value = 0.52;
      this.trailMat.uniforms.uCoreBoost.value = 0.3;
      this.trailMat.uniforms.uWobble.value = 0.14;
      this.trailHalfWidth = 0.028;
      this.trailMaxAge = 0.3;
    } else {
      // Subtle translucent flutter trail on wobbly release
      if (isBlue) {
        uColor.setRGB(0.55, 0.74, 0.88);
      } else {
        uColor.setRGB(0.9, 0.6, 0.54);
      }
      this.trailMat.uniforms.uOpacity.value = 0.28;
      this.trailMat.uniforms.uCoreBoost.value = 0.08;
      this.trailMat.uniforms.uWobble.value = 0.68;
      this.trailHalfWidth = 0.02;
      this.trailMaxAge = 0.22;
    }
  }

  private clearFlightTrail(): void {
    this.trailSamples.length = 0;
    if (this.trailMesh) {
      this.trailMesh.visible = false;
      this.trailGeo.setDrawRange(0, 0);
    }
  }

  private updateFlightTrail(rawDt: number, simDt: number): void {
    this.trailTime += rawDt;
    this.trailMat.uniforms.uTime.value = this.trailTime;

    const w = this.phase === 'flight' ? this.activeWasher : null;
    const remoteActive =
      this.phase === 'online_spectate' && this.remoteActiveWasherId
        ? this.remoteWashers.get(this.remoteActiveWasherId) ?? null
        : null;
    const ageStep = w ? simDt : rawDt;

    for (let i = 0; i < this.trailSamples.length; i++) {
      this.trailSamples[i].age += ageStep;
    }

    if (w && !w.settled && w.holeTriggered === 0) {
      const lv = w.rigidBody.linvel();
      const speed = Math.hypot(lv.x, lv.y, lv.z);
      const minSpeed = w.hasImpacted ? 0.8 : 0.45;
      if (speed > minSpeed) {
        const curPos = w.mesh.position;
        const wScale = w.hasImpacted ? 0.55 : 1.0;
        if (this.trailSamples.length === 0) {
          this.trailSamples.push({ pos: curPos.clone(), age: 0, widthScale: wScale });
        } else {
          const head = this.trailSamples[0];
          const prev = this.trailSamples[1];
          const distSq = prev
            ? prev.pos.distanceToSquared(curPos)
            : head.pos.distanceToSquared(curPos);
          if (distSq >= 0.026 * 0.026) {
            this.trailSamples.unshift({ pos: curPos.clone(), age: 0, widthScale: wScale });
            if (this.trailSamples.length > MAX_TRAIL_POINTS) {
              this.trailSamples.pop();
            }
          } else {
            head.pos.copy(curPos);
            head.age = 0;
            head.widthScale = wScale;
          }
        }
      }
    } else if (remoteActive && remoteActive.speed > 0.55) {
      const curPos = remoteActive.mesh.position;
      if (this.trailSamples.length === 0) {
        this.trailSamples.push({ pos: curPos.clone(), age: 0, widthScale: 0.9 });
      } else {
        const head = this.trailSamples[0];
        const prev = this.trailSamples[1];
        const distSq = prev
          ? prev.pos.distanceToSquared(curPos)
          : head.pos.distanceToSquared(curPos);
        if (distSq >= 0.026 * 0.026) {
          this.trailSamples.unshift({ pos: curPos.clone(), age: 0, widthScale: 0.9 });
          if (this.trailSamples.length > MAX_TRAIL_POINTS) {
            this.trailSamples.pop();
          }
        } else {
          head.pos.copy(curPos);
          head.age = 0;
        }
      }
    }

    while (
      this.trailSamples.length > 0 &&
      this.trailSamples[this.trailSamples.length - 1].age >= this.trailMaxAge
    ) {
      this.trailSamples.pop();
    }

    const n = this.trailSamples.length;
    if (n < 2) {
      this.trailMesh.visible = false;
      this.trailGeo.setDrawRange(0, 0);
      return;
    }

    const posArr = this.trailPosAttr.array as Float32Array;
    const uvArr = this.trailUvAttr.array as Float32Array;
    const camPos = this.camera.position;

    for (let i = 0; i < n; i++) {
      const sample = this.trailSamples[i];
      const u = THREE.MathUtils.clamp(
        Math.max(sample.age / this.trailMaxAge, i * 0.012),
        0,
        1,
      );
      const halfW = this.trailHalfWidth * sample.widthScale * (1.0 - 0.78 * u);

      if (i === 0) {
        this.tmpTan.subVectors(this.trailSamples[0].pos, this.trailSamples[1].pos);
      } else if (i === n - 1) {
        this.tmpTan.subVectors(this.trailSamples[n - 2].pos, this.trailSamples[n - 1].pos);
      } else {
        this.tmpTan.subVectors(this.trailSamples[i - 1].pos, this.trailSamples[i + 1].pos);
      }

      if (this.tmpTan.lengthSq() < 1e-8) {
        this.tmpTan.set(0, 0, -1);
      } else {
        this.tmpTan.normalize();
      }

      this.tmpView.subVectors(camPos, sample.pos).normalize();
      this.tmpSide.crossVectors(this.tmpTan, this.tmpView);
      if (this.tmpSide.lengthSq() < 1e-6) {
        this.tmpSide.set(1, 0, 0);
      } else {
        this.tmpSide.normalize();
      }

      const vOff = i * 6;
      const sx = this.tmpSide.x * halfW;
      const sy = this.tmpSide.y * halfW;
      const sz = this.tmpSide.z * halfW;

      posArr[vOff] = sample.pos.x + sx;
      posArr[vOff + 1] = sample.pos.y + sy;
      posArr[vOff + 2] = sample.pos.z + sz;
      posArr[vOff + 3] = sample.pos.x - sx;
      posArr[vOff + 4] = sample.pos.y - sy;
      posArr[vOff + 5] = sample.pos.z - sz;

      const uOff = i * 4;
      uvArr[uOff] = u;
      uvArr[uOff + 1] = 0;
      uvArr[uOff + 2] = u;
      uvArr[uOff + 3] = 1;
    }

    this.trailPosAttr.needsUpdate = true;
    this.trailUvAttr.needsUpdate = true;
    this.trailGeo.setDrawRange(0, (n - 1) * 6);
    this.trailMesh.visible = true;
  }

  private createSoftDustTexture(): THREE.CanvasTexture {
    const size = 64;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d')!;
    const grad = ctx.createRadialGradient(size / 2, size / 2, 2, size / 2, size / 2, size / 2);
    grad.addColorStop(0.0, 'rgba(255, 255, 255, 0.92)');
    grad.addColorStop(0.45, 'rgba(255, 255, 255, 0.42)');
    grad.addColorStop(1.0, 'rgba(255, 255, 255, 0.0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, size, size);

    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.needsUpdate = true;
    return tex;
  }

  private getGrainMaterial(hex: number): THREE.MeshLambertMaterial {
    let mat = this.grainMaterials.get(hex);
    if (!mat) {
      mat = new THREE.MeshLambertMaterial({ color: hex });
      this.grainMaterials.set(hex, mat);
    }
    return mat;
  }

  private spawnImpactDust(
    cx: number,
    cy: number,
    cz: number,
    kind: 'ground' | 'carpet' | 'wood',
    intensity: number,
  ): void {
    const power = THREE.MathUtils.clamp(intensity, 0.25, 1.0);
    const meta = this.env.getSettingMetadata();
    const dustStyle = meta.impactDustStyle;
    const isSand = kind === 'ground' && dustStyle === 'sand';
    const isIndoorCarpet = kind === 'ground' && dustStyle === 'carpet_beige';
    const isNight = meta.isNightGlow;

    let grainPalette: number[];
    let grainCount: number;
    let puffColor: number;
    let puffCount: number;
    let puffOpacity: number;
    let puffEndScale: number;
    let grainSpeed: number;
    let grainSize: number;

    if (isSand) {
      // Fine golden lakeside beach sand burst
      grainPalette = [0xe8cc98, 0xd4b078, 0xb88f58, 0xf2dcb3];
      grainCount = Math.round(11 + power * 10);
      puffColor = 0xe0c18e;
      puffCount = 5;
      puffOpacity = 0.34 * power;
      puffEndScale = 0.19;
      grainSpeed = 1.25 * power;
      grainSize = 0.0055;
    } else if (isIndoorCarpet) {
      // Subtle muted warm-beige indoor garage carpet lint & dust burst
      grainPalette = [0xc9b8a0, 0xb29e86, 0x9b8972, 0xd8c8b2];
      grainCount = Math.round(5 + power * 4);
      puffColor = 0xcabaa4;
      puffCount = 3;
      puffOpacity = 0.2 * power;
      puffEndScale = 0.115;
      grainSpeed = 0.72 * power;
      grainSize = 0.0034;
    } else if (kind === 'ground') {
      // Backyard grass turf & dry soil specks
      grainPalette = isNight ? [0x3d552c, 0x4e4435, 0x2f4323] : [0x6b913f, 0x4e702d, 0x786248];
      grainCount = Math.round(8 + power * 7);
      puffColor = isNight ? 0x5c6658 : 0xa69c7c;
      puffCount = 4;
      puffOpacity = (isNight ? 0.2 : 0.26) * power;
      puffEndScale = 0.15;
      grainSpeed = 1.05 * power;
      grainSize = 0.0052;
    } else if (kind === 'carpet') {
      // Subtle marine-blue carpet dust/lint pop
      grainPalette = [0x95c2f2, 0xcce2ff, 0x6c9bd2];
      grainCount = Math.round(5 + power * 5);
      puffColor = isNight ? 0x739fd4 : 0x9fc4ee;
      puffCount = 4;
      puffOpacity = 0.24 * power;
      puffEndScale = 0.125;
      grainSpeed = 0.82 * power;
      grainSize = 0.0038;
    } else {
      // Subtle pine rail wood dust speck
      grainPalette = [0xdab888, 0xbfa070];
      grainCount = Math.round(4 + power * 3);
      puffColor = 0xd8bc94;
      puffCount = 2;
      puffOpacity = 0.18 * power;
      puffEndScale = 0.1;
      grainSpeed = 0.78 * power;
      grainSize = 0.0038;
    }

    // Cap active particle counts to stay silky on mobile GPUs
    const grainBudget = Math.max(0, 48 - this.impactGrains.length);
    const spawnGrains = Math.min(grainCount, grainBudget);
    for (let i = 0; i < spawnGrains; i++) {
      const ang = (i / Math.max(1, spawnGrains)) * Math.PI * 2 + (Math.random() - 0.5) * 0.65;
      const radial = (0.35 + Math.random() * 0.85) * grainSpeed;
      const mesh = new THREE.Mesh(
        this.grainGeo,
        this.getGrainMaterial(grainPalette[i % grainPalette.length]),
      );
      const scale = grainSize * (0.65 + Math.random() * 0.85);
      mesh.scale.setScalar(scale);
      mesh.position.set(
        cx + Math.cos(ang) * 0.025,
        cy + 0.004 + Math.random() * 0.01,
        cz + Math.sin(ang) * 0.025,
      );
      mesh.rotation.set(Math.random() * 6, Math.random() * 6, Math.random() * 6);
      this.scene.add(mesh);

      this.impactGrains.push({
        mesh,
        vel: new THREE.Vector3(
          Math.cos(ang) * radial,
          (0.55 + Math.random() * 0.95) * (0.65 + power * 0.45),
          Math.sin(ang) * radial,
        ),
        rotVel: new THREE.Vector3(
          (Math.random() - 0.5) * 16,
          (Math.random() - 0.5) * 16,
          (Math.random() - 0.5) * 16,
        ),
        baseScale: scale,
        age: 0,
        maxLife: 0.32 + Math.random() * 0.24,
        floorY: kind === 'carpet' ? BOARD_HEIGHT + 0.003 : 0.004,
      });
    }

    const puffBudget = Math.max(0, 24 - this.dustPuffs.length);
    const spawnPuffs = Math.min(puffCount, puffBudget);
    for (let i = 0; i < spawnPuffs; i++) {
      const ang = Math.random() * Math.PI * 2;
      const mat = new THREE.SpriteMaterial({
        map: this.dustTexture,
        color: puffColor,
        transparent: true,
        opacity: puffOpacity,
        depthWrite: false,
      });
      const sprite = new THREE.Sprite(mat);
      const startScale = 0.032 + Math.random() * 0.018;
      sprite.scale.set(startScale, startScale, 1);
      sprite.position.set(
        cx + Math.cos(ang) * 0.022,
        cy + 0.014,
        cz + Math.sin(ang) * 0.022,
      );
      this.scene.add(sprite);

      this.dustPuffs.push({
        sprite,
        vel: new THREE.Vector3(
          Math.cos(ang) * (0.16 + Math.random() * 0.22) * power,
          0.16 + Math.random() * 0.16,
          Math.sin(ang) * (0.16 + Math.random() * 0.22) * power,
        ),
        startScale,
        endScale: puffEndScale * (0.8 + Math.random() * 0.4),
        baseOpacity: puffOpacity,
        age: 0,
        maxLife: 0.34 + Math.random() * 0.16,
      });
    }
  }

  /** Spawns 6–10 bright HDR additive metallic orange-gold-white micro-sparks on steel washer clacks! */
  private spawnWasherSparks(cx: number, cy: number, cz: number, intensity: number): void {
    const power = THREE.MathUtils.clamp(intensity, 0.25, 1.0);
    const desired = Math.round(6 + power * 4); // 6–10 crisp HDR sparks!
    const budget = Math.max(0, 36 - this.impactSparks.length);
    const count = Math.min(desired, budget);

    const hdrPalette: Array<[number, number, number]> = [
      [3.1, 2.55, 1.65], // white-hot core
      [2.9, 1.85, 0.55], // bright gold
      [2.8, 1.12, 0.26], // hot orange
    ];

    for (let i = 0; i < count; i++) {
      const [r, g, b] = hdrPalette[i % hdrPalette.length];
      const mat = new THREE.MeshBasicMaterial({
        color: new THREE.Color(r, g, b),
        transparent: true,
        opacity: 1.0,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        toneMapped: false,
      });
      const mesh = new THREE.Mesh(this.sparkGeo, mat);
      const ang = (i / Math.max(1, count)) * Math.PI * 2 + (Math.random() - 0.5) * 0.55;
      const radialSpeed = (1.35 + Math.random() * 1.65) * (0.65 + power * 0.55);
      const upSpeed = (0.95 + Math.random() * 1.45) * (0.65 + power * 0.5);
      const baseLength = 0.72 + Math.random() * 0.75;

      mesh.position.set(
        cx + Math.cos(ang) * 0.014,
        cy + 0.008 + Math.random() * 0.008,
        cz + Math.sin(ang) * 0.014,
      );
      mesh.scale.set(1, 1, baseLength);
      mesh.renderOrder = 6;
      this.scene.add(mesh);

      this.impactSparks.push({
        mesh,
        vel: new THREE.Vector3(
          Math.cos(ang) * radialSpeed,
          upSpeed,
          Math.sin(ang) * radialSpeed,
        ),
        age: 0,
        maxLife: 0.19 + Math.random() * 0.14,
        baseLength,
      });
    }
  }

  /** Expanding HDR additive ring + crisp upward spark pop on hole scores, knock-ins & cancellations! */
  private spawnScorePopRing(
    cx: number,
    cy: number,
    cz: number,
    colorHex: number,
    highEnergy = false,
  ): void {
    const col = new THREE.Color(colorHex).multiplyScalar(highEnergy ? 1.85 : 1.45);
    const mat = new THREE.MeshBasicMaterial({
      color: col,
      transparent: true,
      opacity: highEnergy ? 0.96 : 0.82,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      depthWrite: false,
      toneMapped: false,
    });
    const mesh = new THREE.Mesh(this.shockRingGeo, mat);
    mesh.rotation.x = -Math.PI / 2;
    mesh.position.set(cx, cy, cz);
    mesh.scale.setScalar(1.0);
    mesh.renderOrder = 5;
    this.scene.add(mesh);

    this.shockRings.push({
      mesh,
      startScale: 1.05,
      endScale: highEnergy ? 4.4 : 3.2,
      baseOpacity: highEnergy ? 0.96 : 0.82,
      billboard: false,
      age: 0,
      maxLife: highEnergy ? 0.42 : 0.34,
    });

    // Crisp upward spark pop out of the cup
    this.spawnWasherSparks(cx, cy + 0.01, cz, highEnergy ? 0.85 : 0.4);
  }

  /** Bright billboarded shockwave ring + golden HDR spark burst on fist-bump knuckle contact! */
  private spawnFistBumpPop(contactPos: THREE.Vector3, team: TeamId): void {
    const baseHex = team === 'blue' ? 0x7be6ff : 0xffaa44;
    const mat = new THREE.MeshBasicMaterial({
      color: new THREE.Color(baseHex).lerp(new THREE.Color(0xfff0a8), 0.55).multiplyScalar(2.0),
      transparent: true,
      opacity: 0.98,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      depthWrite: false,
      toneMapped: false,
    });
    const mesh = new THREE.Mesh(this.shockRingGeo, mat);
    mesh.position.copy(contactPos);
    mesh.quaternion.copy(this.camera.quaternion);
    mesh.scale.setScalar(1.2);
    mesh.renderOrder = 6;
    this.scene.add(mesh);

    this.shockRings.push({
      mesh,
      startScale: 1.2,
      endScale: 8.2,
      baseOpacity: 0.98,
      billboard: true,
      age: 0,
      maxLife: 0.46,
    });

    this.spawnWasherSparks(contactPos.x, contactPos.y, contactPos.z, 1.0);
  }

  private updateImpactFx(dt: number): void {
    for (let i = this.impactGrains.length - 1; i >= 0; i--) {
      const g = this.impactGrains[i];
      g.age += dt;
      if (g.age >= g.maxLife) {
        this.scene.remove(g.mesh);
        this.impactGrains.splice(i, 1);
        continue;
      }
      g.vel.y -= 9.6 * dt;
      g.vel.x *= 0.96;
      g.vel.z *= 0.96;
      g.mesh.position.addScaledVector(g.vel, dt);
      if (g.mesh.position.y < g.floorY) {
        g.mesh.position.y = g.floorY;
        g.vel.y *= -0.18;
        g.vel.x *= 0.55;
        g.vel.z *= 0.55;
      }
      g.mesh.rotation.x += g.rotVel.x * dt;
      g.mesh.rotation.y += g.rotVel.y * dt;
      g.mesh.rotation.z += g.rotVel.z * dt;

      const t = g.age / g.maxLife;
      const shrink = t > 0.65 ? Math.max(0.01, (1 - t) / 0.35) : 1;
      g.mesh.scale.setScalar(g.baseScale * shrink);
    }

    for (let i = this.dustPuffs.length - 1; i >= 0; i--) {
      const p = this.dustPuffs[i];
      p.age += dt;
      if (p.age >= p.maxLife) {
        this.scene.remove(p.sprite);
        p.sprite.material.dispose();
        this.dustPuffs.splice(i, 1);
        continue;
      }
      const t = p.age / p.maxLife;
      p.vel.multiplyScalar(Math.max(0, 1 - 4.2 * dt));
      p.sprite.position.addScaledVector(p.vel, dt);
      const curScale = THREE.MathUtils.lerp(p.startScale, p.endScale, 1 - Math.pow(1 - t, 2));
      p.sprite.scale.set(curScale, curScale, 1);
      p.sprite.material.opacity = p.baseOpacity * Math.pow(1 - t, 1.5);
    }

    for (let i = this.impactSparks.length - 1; i >= 0; i--) {
      const sp = this.impactSparks[i];
      sp.age += dt;
      if (sp.age >= sp.maxLife) {
        this.scene.remove(sp.mesh);
        (sp.mesh.material as THREE.Material).dispose();
        this.impactSparks.splice(i, 1);
        continue;
      }
      sp.vel.y -= 9.8 * dt;
      sp.vel.multiplyScalar(Math.max(0, 1 - 2.6 * dt));
      sp.mesh.position.addScaledVector(sp.vel, dt);
      const speed = sp.vel.length();
      if (speed > 0.05) {
        this.tmpSparkLook.copy(sp.mesh.position).add(sp.vel);
        sp.mesh.lookAt(this.tmpSparkLook);
      }
      const t = sp.age / sp.maxLife;
      const fade = Math.pow(1 - t, 1.7);
      const mat = sp.mesh.material as THREE.MeshBasicMaterial;
      mat.opacity = fade;
      const stretch = sp.baseLength * Math.max(0.25, Math.min(1.6, speed * 0.55)) * (1 - t * 0.45);
      sp.mesh.scale.set(1 - t * 0.35, 1 - t * 0.35, stretch);
    }

    for (let i = this.shockRings.length - 1; i >= 0; i--) {
      const ring = this.shockRings[i];
      ring.age += dt;
      if (ring.age >= ring.maxLife) {
        this.scene.remove(ring.mesh);
        (ring.mesh.material as THREE.Material).dispose();
        this.shockRings.splice(i, 1);
        continue;
      }
      const t = ring.age / ring.maxLife;
      const easeOut = 1 - Math.pow(1 - t, 3);
      const sc = THREE.MathUtils.lerp(ring.startScale, ring.endScale, easeOut);
      ring.mesh.scale.setScalar(sc);
      if (ring.billboard) {
        ring.mesh.quaternion.copy(this.camera.quaternion);
      }
      (ring.mesh.material as THREE.MeshBasicMaterial).opacity =
        ring.baseOpacity * Math.pow(1 - t, 1.65);
    }
  }

  private clearImpactFx(): void {
    for (const g of this.impactGrains) {
      this.scene.remove(g.mesh);
    }
    this.impactGrains.length = 0;

    for (const p of this.dustPuffs) {
      this.scene.remove(p.sprite);
      p.sprite.material.dispose();
    }
    this.dustPuffs.length = 0;

    for (const sp of this.impactSparks) {
      this.scene.remove(sp.mesh);
      (sp.mesh.material as THREE.Material).dispose();
    }
    this.impactSparks.length = 0;

    for (const ring of this.shockRings) {
      this.scene.remove(ring.mesh);
      (ring.mesh.material as THREE.Material).dispose();
    }
    this.shockRings.length = 0;
  }

  private spawnConfetti(
    cx: number,
    cy: number,
    cz: number,
    count: number,
    highlightTeam?: TeamId,
    spread = 0.4,
  ): void {
    const palette =
      highlightTeam === 'blue'
        ? [0xffd447, 0xffe880, 0x3ec6ff, 0x76e5ff, 0xffffff, 0xffaa2b]
        : highlightTeam === 'red'
          ? [0xffd447, 0xffe880, 0xff5d47, 0xff8d6e, 0xffffff, 0xffaa2b]
          : [0x3ec6ff, 0xff5d47, 0xffd447, 0x52ffa8, 0xff6ee0, 0xffffff];
    for (let i = 0; i < count; i++) {
      const mat = new THREE.MeshBasicMaterial({
        color: palette[i % palette.length],
        side: THREE.DoubleSide,
      });
      const mesh = new THREE.Mesh(this.confettiGeo, mat);
      mesh.position.set(
        cx + (Math.random() - 0.5) * spread,
        cy + (Math.random() - 0.5) * Math.min(0.25, spread),
        cz + (Math.random() - 0.5) * spread,
      );
      this.scene.add(mesh);
      this.confetti.push({
        mesh,
        vel: new THREE.Vector3(
          (Math.random() - 0.5) * 3.8,
          2.2 + Math.random() * 3.4,
          (Math.random() - 0.5) * 3.8,
        ),
        rotVel: new THREE.Vector3(
          (Math.random() - 0.5) * 14,
          (Math.random() - 0.5) * 14,
          (Math.random() - 0.5) * 14,
        ),
        life: 2.2 + Math.random() * 1.1,
      });
    }
  }

  private updateConfetti(dt: number): void {
    for (let i = this.confetti.length - 1; i >= 0; i--) {
      const c = this.confetti[i];
      c.life -= dt;
      if (c.life <= 0) {
        this.scene.remove(c.mesh);
        (c.mesh.material as THREE.Material).dispose();
        this.confetti.splice(i, 1);
        continue;
      }
      c.vel.y -= 5.8 * dt;
      c.vel.multiplyScalar(0.99);
      c.mesh.position.addScaledVector(c.vel, dt);
      c.mesh.rotation.x += c.rotVel.x * dt;
      c.mesh.rotation.y += c.rotVel.y * dt;
      c.mesh.rotation.z += c.rotVel.z * dt;
    }
  }

  private loop(nowMs: number): void {
    requestAnimationFrame((t) => this.loop(t));

    const rawDt = Math.min((nowMs - this.lastFrameMs) / 1000, 0.05);
    this.lastFrameMs = nowMs;

    // Dramatic slow-motion:
    // 1) Throw #3 Do-Re-Mi Watch: tight close-up zoom + smooth 0.28x slow-mo on approach/rim-rattle
    // 2) Standard throws: subtle 0.42x slow-mo when teetering right on a hole rim
    let targetTimeScale = 1.0;
    if (this.phase === 'flight' && this.activeWasher) {
      const w = this.activeWasher;
      const wPos = w.mesh.position;

      if (this.doReMiWatch && this.doReMiTargetHolePos && !this.skipAiRequested) {
        const targetBoardZ = this.activeSide === 'south' ? NORTH_BOARD_Z : SOUTH_BOARD_Z;
        const dirZ = this.activeSide === 'south' ? -1 : 1;

        if (!this.doReMiCloseupTriggered && !w.settled) {
          const distToBoard = Math.hypot(wPos.x, wPos.z - targetBoardZ);
          if (distToBoard <= 1.5 && Math.abs(wPos.x) <= 0.9) {
            this.doReMiCloseupTriggered = true;
            this.doReMiSlowMoElapsed = 0;
            this.cameraRig.setDoReMiCloseup(this.doReMiTargetHolePos, wPos);
            this.sound.playDoReMiSuspense();
            this.broadcastOnlineThrowFx({
              fx: 'doremi_closeup',
              holePos: [
                this.doReMiTargetHolePos.x,
                this.doReMiTargetHolePos.y,
                this.doReMiTargetHolePos.z,
              ],
              washerPos: [wPos.x, wPos.y, wPos.z],
            });
          }
        }

        if (this.doReMiCloseupTriggered && !this.doReMiCloseupReleased) {
          this.doReMiSlowMoElapsed += rawDt;
          const lv = w.rigidBody.linvel();
          const holePos = this.doReMiTargetHolePos;
          const dxH = wPos.x - holePos.x;
          const dzH = wPos.z - holePos.z;
          const dHole = Math.hypot(dxH, dzH);
          const radialAway = dHole > 0.01 ? (dxH * lv.x + dzH * lv.z) / dHole : 0;

          const droppedIn = w.holeTriggered !== 0;
          const pastBack =
            (dirZ < 0 && wPos.z < targetBoardZ - 0.72) ||
            (dirZ > 0 && wPos.z > targetBoardZ + 0.72);
          const farSide = Math.abs(wPos.x) > 0.56;
          const offBoardGround =
            wPos.y < BOARD_HEIGHT - 0.03 &&
            w.holeTriggered === 0 &&
            (Math.abs(wPos.x) > 0.28 || Math.abs(wPos.z - targetBoardZ) > 0.68);
          const bouncedAway = w.hasImpacted && dHole > 0.44 && radialAway > 0.42;

          if (
            droppedIn ||
            w.settled ||
            pastBack ||
            farSide ||
            offBoardGround ||
            bouncedAway ||
            this.doReMiSlowMoElapsed >= 2.75
          ) {
            this.doReMiCloseupReleased = true;
          } else {
            targetTimeScale = 0.28;
          }
        }
      }

      if (targetTimeScale >= 0.99) {
        const nearRim = this.physics.isWasherNearHoleRim(w);
        this.slowMoActive = nearRim && !this.skipAiRequested;
        if (this.slowMoActive) {
          targetTimeScale = 0.42;
        } else if (this.skipAiRequested && !this.isHumanTurn(this.activeTeam)) {
          targetTimeScale = 2.1;
        }
      } else {
        this.slowMoActive = true;
      }
    } else {
      this.slowMoActive = false;
    }

    const rampSpeed = targetTimeScale < this.currentTimeScale ? 8.0 : 6.5;
    this.currentTimeScale +=
      (targetTimeScale - this.currentTimeScale) * (1 - Math.exp(-rampSpeed * rawDt));
    let simDt = rawDt * this.currentTimeScale;

    // Tactile micro hit-stop (45ms knock-ins, 50ms cancellations, 55ms fist-bump contact)
    // freezes physics/celly contact frame cleanly while keeping camera, FX & UI silky smooth!
    const inHitStop = this.hitStopTimer > 0;
    if (inHitStop) {
      this.hitStopTimer = Math.max(0, this.hitStopTimer - rawDt);
      simDt = 0;
    }

    // 1. Update Phase State Machine
    this.updatePhase(rawDt);

    // 2. Step Physics & World Systems
    this.physics.step(simDt);
    this.updateRemoteWashers(rawDt);
    this.updateWasherContactShadows();
    this.env.update(rawDt);
    const charDt = inHitStop && this.phase === 'doremi_celly' ? 0 : rawDt;
    this.characters.setSuspenseActive(
      this.slowMoActive || (this.phase === 'flight' && this.doReMiWatch !== null),
    );
    this.characters.update(charDt, (x, z) => this.env.getGroundHeight(x, z));
    this.fpvHands.update(rawDt);
    this.aimIndicator.update(rawDt);
    this.updateFlightTrail(rawDt, simDt);
    this.updateImpactFx(rawDt);
    this.updateConfetti(rawDt);

    // Stream live ~22Hz washer poses during online local throw flight
    if (this.isOnlineActive() && this.phase === 'flight' && this.activeWasher) {
      this.onlineNetFrameAccum += rawDt;
      if (this.onlineNetFrameAccum >= 0.045) {
        this.onlineNetFrameAccum = 0;
        this.sendOnlineWasherFrames();
      }
    }

    // Sync flight camera (with velocity look-ahead) & opponent head-tracking to live flying washer!
    if (this.phase === 'flight' && this.activeWasher) {
      const lv = this.activeWasher.rigidBody.linvel();
      this.cameraRig.updateTrackedWasher(this.activeWasher.mesh.position, lv);
      this.setCharactersLookAt(this.activeWasher.mesh.position);
      this.tmpProbeFocus.copy(this.activeWasher.mesh.position);
    } else if (this.phase === 'online_spectate' && this.remoteActiveWasherId) {
      const rw = this.remoteWashers.get(this.remoteActiveWasherId);
      if (rw) {
        this.cameraRig.updateTrackedWasher(rw.mesh.position, rw.vel);
        this.setCharactersLookAt(rw.mesh.position);
        this.tmpProbeFocus.copy(rw.mesh.position);
      } else {
        this.tmpProbeFocus.copy(this.camera.position);
      }
    } else if (this.phase === 'doremi_celly') {
      this.tmpProbeFocus.copy(this.characters.getFistBumpContactPos(this.activeSide));
    } else if (
      this.phase === 'aim' ||
      this.phase === 'power' ||
      this.phase === 'flatness' ||
      this.phase === 'throwing'
    ) {
      this.tmpProbeFocus.copy(this.camera.position);
    } else {
      const focusZ =
        this.phase === 'title' || this.phase === 'victory'
          ? 0
          : this.activeSide === 'south'
            ? SOUTH_BOARD_Z
            : NORTH_BOARD_Z;
      this.tmpProbeFocus.set(0, 1.0, focusZ);
    }
    this.cameraRig.update(rawDt);
    this.env.updateDynamicProbe(this.tmpProbeFocus);

    // Sync Web Audio 3D HRTF AudioListener to live camera position, forward & up!
    this.camera.getWorldDirection(this.tmpCamForward);
    this.tmpCamUp.set(0, 1, 0).applyQuaternion(this.camera.quaternion);
    this.sound.updateListener(this.camera.position, this.tmpCamForward, this.tmpCamUp);

    // Tick surface-aware scheduled footsteps (stepping onto board & celly jog-in!)
    if (this.pendingFootsteps.length > 0) {
      for (let i = this.pendingFootsteps.length - 1; i >= 0; i--) {
        const step = this.pendingFootsteps[i];
        step.delay -= rawDt;
        if (step.delay <= 0) {
          this.sound.playFootstep(step.surface, step.pos);
          this.pendingFootsteps.splice(i, 1);
        }
      }
    }

    // Contextual Bokeh Depth of Field:
    // Keep Title Screen, FPV aim & flight 100% razor-sharp so the Man Cave walls & Cottage shine;
    // activate creamy HDR bokeh strictly on dramatic close-up beats (Do-Re-Mi slow-mo, Fist-Bump Celly & subtle Victory)!
    let targetBokeh = 0;
    let targetFocusRange = 3.0;
    if (this.cameraRig.mode === 'doremi_closeup') {
      targetBokeh = 2.6;
      targetFocusRange = 1.65;
    } else if (this.cameraRig.mode === 'fist_bump_celly') {
      targetBokeh = 2.2;
      targetFocusRange = 2.05;
    } else if (this.cameraRig.mode === 'victory') {
      targetBokeh = 0.85;
      targetFocusRange = 6.5;
    }
    this.currentBokehScale +=
      (targetBokeh - this.currentBokehScale) * (1 - Math.exp(-7.5 * rawDt));
    if (this.currentBokehScale >= 0.04) {
      this.dofPass.enabled = true;
      this.dofEffect.bokehScale = this.currentBokehScale;
      this.dofEffect.circleOfConfusionMaterial.focusRange = targetFocusRange;
      this.dofEffect.target = this.cameraRig.getFocusTarget(this.dofFocusTarget);
    } else {
      this.dofPass.enabled = false;
      this.dofEffect.bokehScale = 0;
    }

    // Contextual vignette drama on Do-Re-Mi / rim slow-mo + decaying radial chromatic micro-pulse!
    const targetVignette = this.baseVignetteDarkness + (this.slowMoActive ? 0.11 : 0);
    this.vignetteEffect.darkness +=
      (targetVignette - this.vignetteEffect.darkness) * (1 - Math.exp(-8 * rawDt));
    if (this.chromaPulseTimer > 0) {
      this.chromaPulseTimer = Math.max(0, this.chromaPulseTimer - rawDt);
      const frac = this.chromaPulseTimer / 0.18;
      this.cinematicGradeEffect.setChromaticPulse(0.0026 * frac * frac);
    } else {
      this.cinematicGradeEffect.setChromaticPulse(0);
    }

    // 3. Render through MSAA + (contextual HDR DoF) + Bloom + AgX + CinematicGrade + Vignette (+ post-AgX SMAA)
    this.composer.render(rawDt);
  }

  private updatePhase(dt: number): void {
    if (this.phase === 'step_onto_board') {
      this.phaseTimer -= dt;
      if (this.phaseTimer <= 0) {
        this.startZoomIntoFpv();
      }
      return;
    }

    if (this.phase === 'side_swap') {
      this.phaseTimer -= dt;
      if (this.phaseTimer <= 0) {
        if (this.isOnlineActive() && this.roomClient.room) {
          this.beginOnlineTurnFromRoom(this.roomClient.room, true);
        } else {
          this.beginPlayerTurn();
        }
      }
      return;
    }

    if (this.phase === 'aim') {
      this.meterClock += dt * 2.15;
      this.currentAim = Math.sin(this.meterClock);
      this.aimIndicator.setAim(this.currentAim, false);
      this.cameraRig.setFpvAimLookOffset(this.currentAim);
      this.hud.updateAimMeter(this.currentAim);
      this.fpvHands.setLiveInputs(this.currentAim, 0, 0);
      return;
    }

    if (this.phase === 'power') {
      // Smooth rhythmic triangle-ish sinusoidal power oscillation
      this.meterClock += dt * 2.35;
      this.currentPower = 0.5 - 0.5 * Math.cos(this.meterClock);
      this.cameraRig.setFpvAimLookOffset(this.lockedAim);
      this.hud.updatePowerMeter(this.currentPower);
      this.fpvHands.setLiveInputs(this.lockedAim, this.currentPower, 0);
      return;
    }

    if (this.phase === 'flatness') {
      // Crisp lively wobble so hitting dead-flat feels genuinely skill-based & thrilling!
      this.meterClock += dt * 3.15;
      this.currentFlatness = Math.sin(this.meterClock);
      this.cameraRig.setFpvAimLookOffset(this.lockedAim);
      this.hud.updateFlatnessMeter(this.currentFlatness);
      this.fpvHands.setLiveInputs(this.lockedAim, this.lockedPower, this.currentFlatness);
      return;
    }

    if (this.phase === 'ai_thinking') {
      this.phaseTimer -= dt;
      if (this.phaseTimer <= 0) {
        this.characters.triggerThrowAnim(this.activeTeam, this.activeSide);
        const aiThrow = computeAiThrow({
          difficulty: this.difficulty,
          myScore: this.scores[this.activeTeam],
          myThrowsSoFar: this.getCurrentTurnThrows(),
          opponentThrowsThisHalf: this.turnInHalf === 2 ? this.firstThrows : [],
          opponentPendingDoReMi:
            this.pendingDoReMiTeam !== null && this.pendingDoReMiTeam !== this.activeTeam,
        });

        this.phase = 'throwing';
        this.clearPendingAiTimeout();
        this.aiThrowTimeout = window.setTimeout(() => {
          this.aiThrowTimeout = null;
          if (this.phase === 'throwing') {
            this.launchPhysicsWasher(this.activeTeam, aiThrow);
          }
        }, 280);
      }
      return;
    }

    if (this.phase === 'doremi_celly') {
      this.cellyElapsed += dt;

      if (!this.cellyContactFired && this.cellyElapsed >= 0.85) {
        this.cellyContactFired = true;
        this.triggerHitStop(0.055);
        this.sound.playFistBumpCelly();
        this.cameraRig.triggerImpactPulse(0.95, 'hole');

        const contactPos = this.characters.getFistBumpContactPos(this.activeSide);
        this.spawnFistBumpPop(contactPos, this.cellyTeam);
        this.spawnConfetti(contactPos.x, contactPos.y, contactPos.z, 68, this.cellyTeam, 0.16);
        this.hud.showCallout(
          this.cellyIsCancel ? '🤜🤛 DO-RE-MI CANCEL!!' : '🤜🤛 DO-RE-MI!!',
          'doremi',
          1950,
        );
      }

      if (this.cellyElapsed >= this.cellyDuration) {
        if (this.cellyNextAction === 'online_room') {
          const nextRoom = this.cellyOnlineNextRoom ?? this.roomClient.room;
          this.cellyOnlineNextRoom = null;
          this.characters.resetAllToIdle();
          if (nextRoom) {
            this.applyOnlineRoomState(nextRoom, true);
          }
        } else if (this.cellyNextAction === 'opponent_turn') {
          // Teammates return cleanly to their board spots & opponent steps up to attempt cancel!
          this.characters.resetAllToIdle();
          this.turnInHalf = 2;
          this.activeTeam = otherTeam(this.firstTeamThisHalf);
          this.beginPlayerTurn();
        } else {
          this.finishHalfRound();
        }
      }
      return;
    }

    if (this.phase === 'flight' && this.activeWasher) {
      if (this.activeWasher.settled) {
        if (this.physics.areAllWashersSettled() || this.waitingForSecondaryWashers >= 2.2) {
          this.settlePostTimer += dt;
          const pauseNeeded = this.skipAiRequested ? 0.25 : 0.88;
          if (this.settlePostTimer >= pauseNeeded) {
            this.handleWasherSettled();
          }
        } else {
          this.waitingForSecondaryWashers += dt;
        }
      }
    }
  }

  // ============================================================================
  // ONLINE MULTIPLAYER ROOM SYNC & SPECTATOR INTERPOLATION
  // ============================================================================

  private broadcastOnlineThrowFx(event: ThrowFxEvent): void {
    if (!this.isOnlineActive()) return;
    this.roomClient.send({
      type: 'throw_fx',
      turnSeq: this.onlineTurnSeq,
      event,
    });
  }

  private sendOnlineWasherFrames(): void {
    if (!this.activeWasher) return;
    const frames: WasherPoseFrame[] = [];
    const round3 = (n: number) => Math.round(n * 1000) / 1000;
    const round4 = (n: number) => Math.round(n * 10000) / 10000;
    for (const w of this.physics.washers) {
      if (w !== this.activeWasher && w.settled) continue;
      const t = w.rigidBody.translation();
      const r = w.rigidBody.rotation();
      frames.push({
        id: w.netId ?? `${w.turnHalf ?? 1}-${w.throwSlot ?? 0}`,
        p: [round3(t.x), round3(t.y), round3(t.z)],
        q: [round4(r.x), round4(r.y), round4(r.z), round4(r.w)],
      });
    }
    if (frames.length === 0) return;
    this.roomClient.send({
      type: 'washer_frames',
      turnSeq: this.onlineTurnSeq,
      activeId: this.activeWasher.netId ?? `${this.turnInHalf}-0`,
      washers: frames,
    });
  }

  private clearRemoteWashers(): void {
    for (const rw of this.remoteWashers.values()) {
      this.scene.remove(rw.mesh);
    }
    this.remoteWashers.clear();
    this.remoteActiveWasherId = null;
  }

  private getOrCreateRemoteWasher(
    id: string,
    team: TeamId,
    pos: [number, number, number],
    quat: [number, number, number, number],
  ): RemoteWasherVisual {
    const existing = this.remoteWashers.get(id);
    if (existing) {
      existing.targetPos.set(pos[0], pos[1], pos[2]);
      existing.targetQuat.set(quat[0], quat[1], quat[2], quat[3]);
      return existing;
    }
    const mesh = createWasherMesh(team);
    this.applyWasherEnvIntensity(mesh, this.env.currentTheme === 'garage' ? 1.25 : 1.0);
    mesh.position.set(pos[0], pos[1], pos[2]);
    mesh.quaternion.set(quat[0], quat[1], quat[2], quat[3]);
    this.scene.add(mesh);

    const entry: RemoteWasherVisual = {
      id,
      team,
      mesh,
      targetPos: new THREE.Vector3(pos[0], pos[1], pos[2]),
      targetQuat: new THREE.Quaternion(quat[0], quat[1], quat[2], quat[3]),
      lastPos: new THREE.Vector3(pos[0], pos[1], pos[2]),
      vel: new THREE.Vector3(),
      speed: 0,
    };
    this.remoteWashers.set(id, entry);
    return entry;
  }

  private syncRemoteWashersFromSnapshots(snaps: SettledWasherSnapshot[]): void {
    const keepIds = new Set(snaps.map((s) => s.id));
    for (const [id, rw] of this.remoteWashers.entries()) {
      if (!keepIds.has(id)) {
        this.scene.remove(rw.mesh);
        this.remoteWashers.delete(id);
      }
    }
    for (const snap of snaps) {
      const rw = this.getOrCreateRemoteWasher(snap.id, snap.team, snap.pos, snap.quat);
      rw.mesh.position.set(snap.pos[0], snap.pos[1], snap.pos[2]);
      rw.mesh.quaternion.set(snap.quat[0], snap.quat[1], snap.quat[2], snap.quat[3]);
      rw.targetPos.copy(rw.mesh.position);
      rw.targetQuat.copy(rw.mesh.quaternion);
      rw.lastPos.copy(rw.mesh.position);
      rw.vel.set(0, 0, 0);
      rw.speed = 0;
    }
    this.remoteActiveWasherId = null;
  }

  private syncLocalPhysicsWashersFromSnapshots(
    snaps: SettledWasherSnapshot[],
    activeSide: BoardSide,
  ): void {
    this.clearRemoteWashers();
    this.physics.clearAllWashers(this.scene);
    this.activeWasher = null;

    const targetSide: BoardSide = activeSide === 'south' ? 'north' : 'south';
    const envIntensity = this.env.currentTheme === 'garage' ? 1.25 : 1.0;
    for (const snap of snaps) {
      const mesh = createWasherMesh(snap.team);
      this.applyWasherEnvIntensity(mesh, envIntensity);
      this.scene.add(mesh);
      this.physics.spawnSettledWasher(snap, targetSide, mesh);
    }
  }

  private updateRemoteWashers(dt: number): void {
    if (this.remoteWashers.size === 0) return;
    const alpha = 1 - Math.exp(-26 * dt);
    const invDt = dt > 1e-4 ? 1 / dt : 60;
    for (const rw of this.remoteWashers.values()) {
      rw.lastPos.copy(rw.mesh.position);
      rw.mesh.position.lerp(rw.targetPos, alpha);
      rw.mesh.quaternion.slerp(rw.targetQuat, alpha);
      rw.vel.subVectors(rw.mesh.position, rw.lastPos).multiplyScalar(invDt);
      rw.speed = rw.vel.length();
    }
  }

  private isLocalOnlineController(room: RoomState): {
    isMyHumanTurn: boolean;
    isHostAiTurn: boolean;
    isLocal: boolean;
  } {
    const owner = getActiveSeatOwner(room);
    const isMyHumanTurn = owner === this.roomClient.clientId;
    const ownerOffline = Boolean(owner && !room.players[owner]?.connected);
    const isHostAiTurn =
      (!owner || ownerOffline) && room.hostId === this.roomClient.clientId;
    return {
      isMyHumanTurn,
      isHostAiTurn,
      isLocal: isMyHumanTurn || isHostAiTurn,
    };
  }

  private applyOnlineRoomState(room: RoomState, forceTurnRefresh = false): void {
    // If a Do-Re-Mi celly animation is actively playing, defer applying next room state until celly ends!
    if (this.phase === 'doremi_celly' && this.cellyNextAction === 'online_room' && !forceTurnRefresh) {
      this.cellyOnlineNextRoom = room;
      return;
    }

    this.mode = 'online';
    this.difficulty = room.aiDifficulty;

    // Sync environment setting across every phone in the room
    if (room.theme !== this.env.currentTheme) {
      this.env.applyTheme(room.theme);
      this.applySettingState(this.env.getSettingMetadata(room.theme));
      this.hud.highlightThemeButtons(room.theme);
    }

    // Sync team header labels & scores
    this.hud.setTeamHeaderLabels(this.getBlueTeamLabel(), this.getRedTeamLabel());
    this.scores = { blue: room.scores.blue, red: room.scores.red };
    this.activeSide = room.activeSide;
    this.firstTeamThisHalf = room.firstTeamThisHalf;
    this.activeTeam = room.activeTeam;
    this.turnInHalf = room.turnInHalf;
    this.firstThrows = [...room.firstThrows];
    this.secondThrows = [...room.secondThrows];
    this.pendingDoReMiTeam = room.pendingDoReMiTeam;
    this.nextFirstTeamAfterTally = room.nextFirstTeamAfterTally;

    // 1. LOBBY PHASE
    if (room.phase === 'lobby') {
      this.clearPendingAiTimeout();
      this.clearFlightTrail();
      this.clearRemoteWashers();
      this.physics.clearAllWashers(this.scene);
      this.activeWasher = null;
      this.characters.resetAllToIdle();
      this.fpvHands.setVisible(false);
      this.aimIndicator.configure('south', 'blue', false);
      this.aimIndicator.setTargetHoleHint('south', null);
      this.cameraRig.setTitleOrbit();
      this.phase = 'title';
      this.pendingFootsteps.length = 0;
      this.syncAudioTension();
      this.onlineLastPhase = 'lobby';
      this.onlineTurnSeq = room.turnSeq;
      this.onlineMatchId = room.matchId;
      this.hud.setOnlineInGameChrome(false);
      this.hud.showOnlineLobby(room, this.roomClient.clientId);
      return;
    }

    // Ensure in-game HUD chrome is visible for playing / tally / victory
    this.hud.showInGame();
    this.hud.setOnlineInGameChrome(true);
    this.syncScoreboard();

    // 2. TALLY PHASE
    if (room.phase === 'tally' && room.lastResolution) {
      this.clearPendingAiTimeout();
      this.clearFlightTrail();
      this.fpvHands.setVisible(false);
      this.aimIndicator.configure(this.activeSide, this.activeTeam, false);
      this.hud.setThrowStep('hidden');
      this.hud.setAiTurnBanner(false);
      this.characters.setThrowerHiddenForFPV(this.activeTeam, this.activeSide, false);

      if (this.onlineTallySoundSeq !== room.turnSeq) {
        this.onlineTallySoundSeq = room.turnSeq;
        if (room.lastResolution.doReMiCancelled) {
          this.sound.playDoReMiFanfare();
        } else if (room.lastResolution.blueScore.busted || room.lastResolution.redScore.busted) {
          this.sound.playBustSound();
        }
      }

      const seatedConnected = new Set<string>();
      for (const s of ALL_SEATS) {
        const pid = room.seats[s];
        if (pid && room.players[pid]?.connected) seatedConnected.add(pid);
      }
      const totalCount = Math.max(1, seatedConnected.size);
      const readyCount = room.tallyReadyIds.filter((id) => seatedConnected.has(id)).length;
      const iAmReady = room.tallyReadyIds.includes(this.roomClient.clientId);

      this.phase = 'round_tally';
      this.syncAudioTension();
      this.onlineLastPhase = 'tally';
      this.onlineTurnSeq = room.turnSeq;
      this.hud.showRoundTally(
        room.lastResolution,
        this.getBlueTeamLabel(),
        this.getRedTeamLabel(),
        { readyCount, totalCount, iAmReady },
      );
      return;
    }

    // 3. VICTORY PHASE
    if (room.phase === 'victory' && room.lastResolution?.winner) {
      this.clearPendingAiTimeout();
      this.clearFlightTrail();
      this.fpvHands.setVisible(false);
      this.aimIndicator.configure(this.activeSide, this.activeTeam, false);
      this.hud.setThrowStep('hidden');
      this.hud.setAiTurnBanner(false);
      this.hud.hideRoundTally();
      this.characters.setThrowerHiddenForFPV(this.activeTeam, this.activeSide, false);

      const winner = room.lastResolution.winner;
      if (this.onlineVictorySoundSeq !== room.turnSeq) {
        this.onlineVictorySoundSeq = room.turnSeq;
        this.cameraRig.setVictoryOrbit();
        this.characters.resetAllToIdle();
        this.characters.triggerTeamCelebrate(winner, 12);
        this.sound.playWinFanfare();
        this.spawnConfetti(0, 1.6, 0, 95, winner);
      }

      this.phase = 'victory';
      this.pendingFootsteps.length = 0;
      this.syncAudioTension();
      this.onlineLastPhase = 'victory';
      this.onlineTurnSeq = room.turnSeq;
      this.hud.showVictory({
        winner,
        winReason: room.lastResolution.winReason,
        winnerLabel: winner === 'blue' ? this.getBlueTeamLabel() : this.getRedTeamLabel(),
        blueScore: this.scores.blue,
        redScore: this.scores.red,
        stats: this.stats,
        online: { isHost: room.hostId === this.roomClient.clientId },
      });
      return;
    }

    // 4. PLAYING PHASE
    const isNewMatch = room.matchId !== this.onlineMatchId;
    const isSideSwap = !isNewMatch && this.onlineLastPhase === 'tally' && room.activeSide !== this.onlineLastSide;
    const turnChanged = forceTurnRefresh || isNewMatch || room.turnSeq !== this.onlineTurnSeq;

    if (isNewMatch) {
      this.stats = { fivesSunk: 0, perfectFlats: 0, totalThrows: 0 };
      this.sound.setAmbientTheme(this.env.currentTheme);
      this.clearPendingAiTimeout();
      this.clearFlightTrail();
      this.clearRemoteWashers();
      this.physics.clearAllWashers(this.scene);
      this.activeWasher = null;
      this.characters.resetAllToIdle();
    }

    this.onlineMatchId = room.matchId;
    this.onlineLastPhase = 'playing';

    if (isSideSwap) {
      this.onlineTurnSeq = room.turnSeq;
      this.onlineLastSide = room.activeSide;
      this.onlineLastControlledByMe = false;
      this.clearPendingAiTimeout();
      this.clearFlightTrail();
      this.clearRemoteWashers();
      this.physics.clearAllWashers(this.scene);
      this.activeWasher = null;
      this.characters.resetAllToIdle();
      this.hud.hideRoundTally();
      this.cameraRig.setSideSwap(room.activeSide);
      this.phase = 'side_swap';
      this.phaseTimer = 1.05;
      return;
    }

    if (turnChanged) {
      this.onlineTurnSeq = room.turnSeq;
      this.onlineLastSide = room.activeSide;
      this.beginOnlineTurnFromRoom(room, isNewMatch || forceTurnRefresh);
    }
  }

  private beginOnlineTurnFromRoom(room: RoomState, forceFreshStepUp: boolean): void {
    this.clearPendingAiTimeout();
    this.clearFlightTrail();
    this.setCharactersLookAt(null);
    this.skipAiRequested = false;

    const { isMyHumanTurn, isHostAiTurn, isLocal } = this.isLocalOnlineController(room);
    const activeTurnThrows = room.turnInHalf === 1 ? room.firstThrows : room.secondThrows;
    const continuingOwnTurn =
      !forceFreshStepUp &&
      isLocal &&
      this.onlineLastControlledByMe &&
      activeTurnThrows.length > 0;

    // Materialize sitting washers cleanly so local throwers have real Rapier3D bodies & spectators see exact meshes
    if (isLocal) {
      if (!continuingOwnTurn) {
        this.syncLocalPhysicsWashersFromSnapshots(room.settledWashers, room.activeSide);
      }
    } else {
      this.physics.clearAllWashers(this.scene);
      this.activeWasher = null;
      this.syncRemoteWashersFromSnapshots(room.settledWashers);
    }

    this.onlineLastControlledByMe = isLocal;
    this.syncScoreboard();

    if (isMyHumanTurn) {
      this.hud.setAiTurnBanner(false);
      if (continuingOwnTurn) {
        this.beginAimStep();
      } else {
        this.setSelectedArc('mid', false);
        this.beginStepOntoBoard();
      }
      return;
    }

    if (isHostAiTurn) {
      const who = this.getActivePlayerName();
      this.fpvHands.setVisible(false);
      this.aimIndicator.configure(room.activeSide, room.activeTeam, false);
      this.hud.setThrowStep('hidden');
      this.characters.setThrowerHiddenForFPV(room.activeTeam, room.activeSide, false);
      this.characters.stepThrowerOntoBoard(room.activeTeam, room.activeSide);
      if (!continuingOwnTurn) {
        this.queueStepOntoBoardFootsteps(room.activeSide, room.activeTeam);
      }
      this.hud.setAiTurnBanner(true, `${who} throwing...`);
      this.phase = 'ai_thinking';
      this.phaseTimer = continuingOwnTurn ? 0.7 : 0.95;
      this.cameraRig.setAiSpectate(room.activeSide, room.activeTeam);
      return;
    }

    // Remote human or remote host AI is throwing -> live spectator broadcast cam!
    const who = this.getActivePlayerName();
    this.fpvHands.setVisible(false);
    this.aimIndicator.configure(room.activeSide, room.activeTeam, false);
    this.hud.setThrowStep('hidden');
    this.characters.setThrowerHiddenForFPV(room.activeTeam, room.activeSide, false);
    this.characters.stepThrowerOntoBoard(room.activeTeam, room.activeSide);
    if (!continuingOwnTurn) {
      this.queueStepOntoBoardFootsteps(room.activeSide, room.activeTeam);
    }
    this.hud.setAiTurnBanner(true, `${who}'s throw...`);
    this.phase = 'online_spectate';
    this.cameraRig.setAiSpectate(room.activeSide, room.activeTeam);
  }

  private handleOnlineServerMessage(msg: ServerMessage): void {
    if (msg.type === 'emote') {
      this.sound.playWasherClink();
      this.hud.showEmoteToast(msg.fromName, msg.emoji, msg.team);
      return;
    }

    if (msg.type === 'throw_launch') {
      if (msg.turnSeq !== this.onlineTurnSeq) return;
      this.handleRemoteThrowLaunch(msg);
      return;
    }

    if (msg.type === 'washer_frames') {
      if (msg.turnSeq !== this.onlineTurnSeq) return;
      this.handleRemoteWasherFrames(msg);
      return;
    }

    if (msg.type === 'throw_fx') {
      if (msg.turnSeq !== this.onlineTurnSeq) return;
      this.handleRemoteThrowFx(msg.event);
      return;
    }

    if (msg.type === 'throw_resolved') {
      this.handleOnlineThrowResolved(msg);
    }
  }

  private handleRemoteThrowLaunch(
    msg: Extract<ServerMessage, { type: 'throw_launch' }>,
  ): void {
    this.characters.triggerThrowAnim(msg.team, msg.side);
    const flatnessErr = Math.min(1, Math.abs(msg.input.flatnessNormalized));
    this.sound.playThrowWhoosh(flatnessErr, msg.input.arc ?? 'mid');

    const rw = this.getOrCreateRemoteWasher(msg.washerId, msg.team, msg.startPos, msg.startQuat);
    rw.mesh.position.set(msg.startPos[0], msg.startPos[1], msg.startPos[2]);
    rw.mesh.quaternion.set(msg.startQuat[0], msg.startQuat[1], msg.startQuat[2], msg.startQuat[3]);
    rw.targetPos.copy(rw.mesh.position);
    rw.targetQuat.copy(rw.mesh.quaternion);
    rw.lastPos.copy(rw.mesh.position);
    rw.speed = 6;
    this.remoteActiveWasherId = msg.washerId;

    this.startFlightTrail(msg.team, flatnessErr, rw.mesh.position);
    this.setCharactersLookAt(rw.mesh.position);
    this.cameraRig.setFlightFollow(msg.side, rw.mesh.position);
    this.hud.setAiTurnBanner(true, `${this.getActivePlayerName()} tossed!`);
  }

  private handleRemoteWasherFrames(
    msg: Extract<ServerMessage, { type: 'washer_frames' }>,
  ): void {
    this.remoteActiveWasherId = msg.activeId;
    for (const frame of msg.washers) {
      const rw = this.remoteWashers.get(frame.id);
      if (rw) {
        rw.targetPos.set(frame.p[0], frame.p[1], frame.p[2]);
        rw.targetQuat.set(frame.q[0], frame.q[1], frame.q[2], frame.q[3]);
      }
    }
  }

  private handleRemoteThrowFx(event: ThrowFxEvent): void {
    if (event.fx === 'impact') {
      this.sound.playImpact(event.kind, event.intensity, event.pos, event.inCup);
      this.cameraRig.triggerImpactPulse(event.intensity, event.kind);
      if (event.pos && event.kind === 'washer') {
        this.spawnWasherSparks(event.pos[0], event.pos[1], event.pos[2], event.intensity);
      } else if (
        event.pos &&
        (event.kind === 'ground' || event.kind === 'carpet' || event.kind === 'wood')
      ) {
        this.spawnImpactDust(
          event.pos[0],
          event.pos[1],
          event.pos[2],
          event.kind,
          event.intensity,
        );
      }
      return;
    }

    if (event.fx === 'hole_drop') {
      const board = event.boardSide === 'south' ? this.southBoard : this.northBoard;
      const idx: 0 | 1 | 2 = event.holeVal === 1 ? 0 : event.holeVal === 3 ? 1 : 2;
      const ringColor = event.isCancel
        ? 0xff6a3d
        : event.holeVal === 5
          ? 0xffd447
          : TEAM_COLORS[event.team].hex;
      board.flashHole(idx, event.isCancel ? 0xff6a3d : TEAM_COLORS[event.team].hex);
      this.spawnScorePopRing(
        event.pos[0],
        BOARD_HEIGHT + 0.015,
        event.pos[2],
        ringColor,
        event.isKnockIn || event.holeVal === 5 || event.isCancel,
      );
      if (event.isKnockIn) {
        if (event.isCancel) {
          this.sound.playCancelSound(event.holeVal, event.pos);
          this.hud.showCallout(`🚫 KNOCK-IN · CANCELLED ${event.holeVal}!`, 'cancel', 1950);
        } else {
          this.sound.playKnockInChime(event.holeVal, event.pos);
          this.hud.showCallout(
            `💥 KNOCK-IN! +${event.holeVal} FOR ${event.team.toUpperCase()}!`,
            'knockin',
            1950,
          );
        }
        this.spawnConfetti(
          event.pos[0],
          event.pos[1],
          event.pos[2],
          event.holeVal === 5 ? 44 : 28,
          event.team,
        );
      } else {
        if (event.isCancel) {
          this.sound.playCancelSound(event.holeVal, event.pos);
        } else {
          this.sound.playScoreChime(event.holeVal, event.pos);
        }
        if (event.holeVal === 5) {
          this.spawnConfetti(event.pos[0], event.pos[1], event.pos[2], 38, event.team);
        }
      }
      this.characters.triggerTeamCelebrate(event.team, 1.35);
      return;
    }

    if (event.fx === 'flatness_callout') {
      if (event.quality === 'perfect') {
        this.hud.showCallout('★ PERFECT FLAT SPIN!', 'green', 1100);
      } else if (event.quality === 'wobble') {
        this.hud.showCallout('WOBBLY RELEASE!', 'warn', 1100);
      }
      return;
    }

    if (event.fx === 'doremi_closeup') {
      this.cameraRig.setDoReMiCloseup(
        new THREE.Vector3(event.holePos[0], event.holePos[1], event.holePos[2]),
        new THREE.Vector3(event.washerPos[0], event.washerPos[1], event.washerPos[2]),
      );
      this.sound.playDoReMiSuspense();
    }
  }

  private handleOnlineThrowResolved(
    msg: Extract<ServerMessage, { type: 'throw_resolved' }>,
  ): void {
    this.remoteActiveWasherId = null;
    this.setCharactersLookAt(null);

    // Show unified shot result callout to every player in the room
    if (msg.wasCancel && msg.scoredHole > 0) {
      if (!this.holeDropCancelFiredThisThrow && this.phase === 'online_wait_resolve') {
        this.sound.playCancelSound(msg.scoredHole as 1 | 3 | 5);
      }
      this.hud.showCallout(`🚫 CANCELLED ${msg.scoredHole}!`, 'cancel', 1750);
    } else if (msg.scoredHole === 5) {
      this.hud.showCallout('🔥 +5 POINTER!!', 'gold');
    } else if (msg.scoredHole === 3) {
      this.hud.showCallout('+3 MIDDLE HOLE!', 'green');
    } else if (msg.scoredHole === 1) {
      this.hud.showCallout('+1 FRONT HOLE!', 'info');
    } else if (!this.knockInOccurredThisThrow) {
      this.hud.showCallout(msg.onDeck ? 'ON BOARD (0)' : 'MISS', 'warn');
    }

    // Play Do-Re-Mi watch chime when Throw #2 puts the active player on watch
    const activeAfter =
      msg.room.turnInHalf === 1 ? msg.room.firstThrows : msg.room.secondThrows;
    if (msg.room.phase === 'playing' && activeAfter.length === 2 && computeDoReMiWatch(activeAfter)) {
      this.sound.playDoReMiWatchCue();
    }

    // If Do-Re-Mi was completed on Throw #3, play the synchronized fist-bump celly first!
    if (msg.celly) {
      const celly: CellyBroadcast = msg.celly;
      this.activeSide = celly.side;
      this.activeTeam = celly.team;
      this.firstThrows = [...msg.room.firstThrows];
      this.secondThrows = [...msg.room.secondThrows];
      this.pendingDoReMiTeam = msg.room.pendingDoReMiTeam;
      this.startDoReMiCelly(celly.team, 'online_room', celly.isCancel, msg.room);
      return;
    }

    this.applyOnlineRoomState(msg.room, true);
  }
}
