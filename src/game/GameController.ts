import * as THREE from 'three';
import {
  BloomEffect,
  EffectComposer,
  EffectPass,
  RenderPass,
  SMAAEffect,
  ToneMappingEffect,
  ToneMappingMode,
  VignetteEffect,
} from 'postprocessing';
import { SoundEngine } from '../audio/SoundEngine';
import { computeAiThrow } from './AiPlayer';
import {
  BOARD_HEIGHT,
  NORTH_BOARD_Z,
  SOUTH_BOARD_Z,
  TEAM_COLORS,
} from './constants';
import { detectDoReMi, otherTeam, resolveHalfRound } from './rules';
import type {
  AiDifficulty,
  BoardSide,
  GameMode,
  HoleValue,
  PlayerNames,
  TeamId,
} from './types';
import { PhysicsWorld, type ActiveWasherBody } from '../physics/PhysicsWorld';
import { AimIndicator } from '../scene/AimIndicator';
import { loadAllHolyBoardAssets } from '../scene/AssetLoader';
import { CameraRig } from '../scene/CameraRig';
import { CharacterRoster } from '../scene/Characters';
import { EnvironmentManager } from '../scene/EnvironmentManager';
import { createHolyBoardMesh, type HolyBoardBuild } from '../scene/HolyBoardMesh';
import { FirstPersonHands } from '../scene/FirstPersonHands';
import { createWasherMesh, setWashersNightGlow } from '../scene/WasherMesh';
import { HudController } from '../ui/HudController';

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
  | 'ai_thinking'
  | 'round_tally'
  | 'side_swap'
  | 'victory';

interface ConfettiPiece {
  mesh: THREE.Mesh;
  vel: THREE.Vector3;
  rotVel: THREE.Vector3;
  life: number;
}

export class HolyBoardGame {
  private container: HTMLElement;
  private renderer!: THREE.WebGLRenderer;
  private composer!: EffectComposer;
  private scene!: THREE.Scene;
  private camera!: THREE.PerspectiveCamera;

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

  // Active 3-touch oscillation values
  private meterClock = 0;
  private currentAim = 0;
  private currentPower = 0.5;
  private currentFlatness = 0;
  private lockedAim = 0;
  private lockedPower = 0.5;

  // Flight tracking
  private activeWasher: ActiveWasherBody | null = null;
  private settlePostTimer = 0;
  private slowMoActive = false;

  // Timers / helpers
  private phaseTimer = 0;
  private skipAiRequested = false;
  private stats = { fivesSunk: 0, perfectFlats: 0, totalThrows: 0 };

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

    // 4. Post-Processing Pipeline: Selective Mipmap Bloom + AgX Filmic Tone Mapping + Vignette + SMAA!
    this.composer = new EffectComposer(this.renderer, {
      frameBufferType: THREE.HalfFloatType,
    });
    this.composer.addPass(new RenderPass(this.scene, this.camera));
    this.composer.addPass(
      new EffectPass(
        this.camera,
        new BloomEffect({
          mipmapBlur: true,
          luminanceThreshold: 1.08,
          luminanceSmoothing: 0.25,
          intensity: 0.44,
        }),
        new ToneMappingEffect({ mode: ToneMappingMode.AGX }),
        new VignetteEffect({ offset: 0.38, darkness: 0.26 }),
        new SMAAEffect(),
      ),
    );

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
      onImpactSound: (kind, intensity) => this.sound.playImpact(kind, intensity),
      onHoleDrop: (boardSide, holeVal, team) => {
        const board = boardSide === 'south' ? this.southBoard : this.northBoard;
        const idx: 0 | 1 | 2 = holeVal === 1 ? 0 : holeVal === 3 ? 1 : 2;
        board.flashHole(idx, TEAM_COLORS[team].hex);
        this.sound.playScoreChime(holeVal);
        this.characters.triggerTeamCelebrate(team, 1.35);
        if (holeVal === 5) {
          this.stats.fivesSunk++;
          this.spawnConfetti(0, BOARD_HEIGHT + 0.35, boardSide === 'south' ? SOUTH_BOARD_Z : NORTH_BOARD_Z, 38);
        }
      },
    });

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

    // 7. Mobile HUD
    this.hud = new HudController({
      onStartGame: () => this.startNewMatch(),
      onSelectTheme: (theme) => {
        this.sound.unlock();
        this.env.applyTheme(theme);
        this.physics.setGroundSurface(theme === 'cottage' ? 'sand' : 'grass');
        this.sound.setAmbientTheme(theme);
      },
      onSelectMode: (mode) => {
        this.mode = mode;
      },
      onSelectDifficulty: (diff) => {
        this.difficulty = diff;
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
      onRematch: () => this.startNewMatch(),
    });

    this.hud.hydrateCustomInputs(this.names);
    this.hud.highlightThemeButtons('golden');
    this.hud.showTitle();

    // 8. Input bindings (tap anywhere on canvas for 3-touch throws + Space/Enter on desktop!)
    window.addEventListener('resize', () => this.onResize());
    this.renderer.domElement.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      this.sound.unlock();
      this.handleActionTap();
    });
    window.addEventListener('keydown', (e) => {
      if (e.code === 'Space' || e.code === 'Enter') {
        if (this.phase === 'aim' || this.phase === 'power' || this.phase === 'flatness') {
          e.preventDefault();
          this.sound.unlock();
          this.handleActionTap();
        }
      }
    });

    // Hide loading curtain
    document.getElementById('loading-overlay')?.classList.add('hidden');

    // Start render loop
    this.lastFrameMs = performance.now();
    requestAnimationFrame((t) => this.loop(t));
  }

  private onResize(): void {
    const w = window.innerWidth;
    const h = window.innerHeight;
    this.renderer.setSize(w, h);
    this.composer.setSize(w, h);
    this.cameraRig.updateAspect(w, h);
    this.fpvHands.updateViewport(this.camera);
  }

  private isHumanTurn(team: TeamId): boolean {
    return this.mode === 'pvp' || team === 'blue';
  }

  private getActivePlayerName(): string {
    if (this.activeTeam === 'blue') {
      return this.activeSide === 'south' ? this.names.blueP1 : this.names.blueP2;
    }
    return this.activeSide === 'south' ? this.names.redP1 : this.names.redP2;
  }

  private getBlueTeamLabel(): string {
    return 'Blue Crew';
  }

  private startNewMatch(): void {
    this.sound.unlock();
    this.sound.setAmbientTheme(this.env.currentTheme);

    this.physics.clearAllWashers(this.scene);
    this.scores = { blue: 0, red: 0 };
    this.activeSide = 'south';
    this.firstTeamThisHalf = 'blue';
    this.activeTeam = 'blue';
    this.turnInHalf = 1;
    this.firstThrows = [];
    this.secondThrows = [];
    this.pendingDoReMiTeam = null;
    this.stats = { fivesSunk: 0, perfectFlats: 0, totalThrows: 0 };

    this.hud.showInGame();
    this.syncScoreboard();
    this.beginPlayerTurn();
  }

  private returnToTitle(): void {
    this.physics.clearAllWashers(this.scene);
    this.characters.resetAllToIdle();
    this.fpvHands.setVisible(false);
    this.aimIndicator.configure('south', 'blue', false);
    this.cameraRig.setTitleOrbit();
    this.phase = 'title';
    this.hud.showTitle();
  }

  private syncScoreboard(): void {
    const blueThrows =
      this.firstTeamThisHalf === 'blue' ? this.firstThrows : this.secondThrows;
    const redThrows =
      this.firstTeamThisHalf === 'red' ? this.firstThrows : this.secondThrows;

    this.hud.updateScoreboard({
      blueScore: this.scores.blue,
      redScore: this.scores.red,
      blueThrows,
      redThrows,
      activeTeam: this.activeTeam,
      activePlayerLabel: this.getActivePlayerName(),
      activeSide: this.activeSide,
      pendingDoReMiTeam: this.pendingDoReMiTeam,
    });
  }

  private beginPlayerTurn(): void {
    this.syncScoreboard();
    this.skipAiRequested = false;

    if (this.mode === 'pvp') {
      this.phase = 'pass_handoff';
      this.fpvHands.setVisible(false);
      this.aimIndicator.configure(this.activeSide, this.activeTeam, false);
      this.hud.setThrowStep('hidden');
      this.hud.setAiTurnBanner(false);
      this.hud.showPassPrompt(this.getActivePlayerName(), this.activeTeam, this.activeSide);
      this.cameraRig.startStepOnBoard(this.activeSide);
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
    this.sound.playWasherClink();

    if (this.isHumanTurn(this.activeTeam)) {
      this.hud.setAiTurnBanner(false);
      this.phase = 'step_onto_board';
      this.phaseTimer = 0.88; // Watch them step up onto the board, toes behind edge!
      this.cameraRig.startStepOnBoard(this.activeSide);
    } else {
      this.hud.setAiTurnBanner(true, `${this.getActivePlayerName()} stepping up...`);
      this.phase = 'ai_thinking';
      this.phaseTimer = 1.05;
      this.cameraRig.setAiSpectate(this.activeSide);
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
    this.hud.setThrowStep('aim');
    this.sound.playWasherClink();
  }

  private handleActionTap(): void {
    if (this.phase === 'aim') {
      this.lockedAim = this.currentAim;
      this.aimIndicator.setAim(this.lockedAim, true);
      this.sound.playTapLock(1);
      this.phase = 'power';
      this.meterClock = 0; // Start power smoothly from bottom so timing is fair & rhythmic!
      this.hud.setThrowStep('power');
      return;
    }

    if (this.phase === 'power') {
      this.lockedPower = this.currentPower;
      this.sound.playTapLock(2);
      this.phase = 'flatness';
      this.meterClock = Math.PI * 0.35; // Start tilted off-center so you must time the level tap!
      this.hud.setThrowStep('flatness');
      return;
    }

    if (this.phase === 'flatness') {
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

      this.phase = 'throwing';
      this.hud.setThrowStep('locked');
      this.aimIndicator.configure(this.activeSide, this.activeTeam, false);

      this.fpvHands.playThrowAnimation(() => {
        this.launchPhysicsWasher(this.activeTeam, {
          aimNormalized: this.lockedAim,
          powerNormalized: this.lockedPower,
          flatnessNormalized: flatness,
        });
      });
      return;
    }

    // Allow tapping during flight settle to keep pacing snappy once washer has settled
    if (this.phase === 'flight' && this.activeWasher?.settled && this.settlePostTimer > 0.25) {
      this.settlePostTimer = 99;
    }
  }

  private launchPhysicsWasher(
    team: TeamId,
    input: { aimNormalized: number; powerNormalized: number; flatnessNormalized: number },
  ): void {
    this.stats.totalThrows++;
    const washerMesh = createWasherMesh(team);
    this.scene.add(washerMesh);

    const body = this.physics.spawnThrowWasher(team, this.activeSide, input, washerMesh);
    this.activeWasher = body;
    this.settlePostTimer = 0;
    this.slowMoActive = false;

    this.sound.playThrowWhoosh(body.flatnessError);
    this.fpvHands.setVisible(false);
    this.cameraRig.setFlightFollow(this.activeSide, washerMesh.position);
    this.phase = 'flight';
  }

  private handleWasherSettled(): void {
    const washer = this.activeWasher;
    if (!washer) return;

    const scoredHole = this.physics.detectHoleForWasher(washer);
    const turnArr = this.getCurrentTurnThrows();
    turnArr.push(scoredHole);
    this.activeWasher = null;

    // Crisp result callout!
    if (scoredHole === 5) {
      this.hud.showCallout('🔥 +5 POINTER!!', 'gold');
    } else if (scoredHole === 3) {
      this.hud.showCallout('+3 MIDDLE HOLE!', 'green');
    } else if (scoredHole === 1) {
      this.hud.showCallout('+1 FRONT HOLE!', 'info');
    } else {
      // Check if it's sitting on the board vs off
      const p = washer.rigidBody.translation();
      const onDeck = p.y >= BOARD_HEIGHT - 0.015 && Math.abs(p.x) <= 0.25;
      this.hud.showCallout(onDeck ? 'ON BOARD (0)' : 'MISS', 'warn');
    }

    this.syncScoreboard();

    // Still have more washers to throw in this player's 3-washer turn?
    if (turnArr.length < 3) {
      if (this.isHumanTurn(this.activeTeam)) {
        this.beginAimStep();
      } else {
        this.phase = 'ai_thinking';
        this.phaseTimer = this.skipAiRequested ? 0.2 : 0.72;
        this.cameraRig.setAiSpectate(this.activeSide);
      }
      return;
    }

    // Player finished all 3 throws!
    this.characters.setThrowerHiddenForFPV(this.activeTeam, this.activeSide, false);
    this.hud.setThrowStep('hidden');
    this.hud.setAiTurnBanner(false);

    if (this.turnInHalf === 1) {
      // Check if Thrower 1 just nailed a DO-RE-MI!
      const drm = detectDoReMi(this.firstThrows);
      if (drm.achieved) {
        this.pendingDoReMiTeam = this.activeTeam;
        this.sound.playDoReMiFanfare();
        this.hud.showCallout(`⚡ ${drm.label}`, 'doremi');
        this.spawnConfetti(0, 1.35, this.activeSide === 'south' ? NORTH_BOARD_Z : SOUTH_BOARD_Z, 55);
      }

      // Now Opponent on the SAME side throws their 3 washers!
      this.turnInHalf = 2;
      this.activeTeam = otherTeam(this.firstTeamThisHalf);
      this.beginPlayerTurn();
      return;
    }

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
      this.cameraRig.setVictoryOrbit();
      this.characters.resetAllToIdle();
      this.characters.triggerTeamCelebrate(res.winner, 12);
      this.sound.playWinFanfare();
      this.spawnConfetti(0, 1.6, 0, 95);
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
    this.hud.showRoundTally(res, this.getBlueTeamLabel());
  }

  private continueAfterRoundTally(): void {
    this.hud.hideRoundTally();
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

  private spawnConfetti(cx: number, cy: number, cz: number, count: number): void {
    const palette = [0x3ec6ff, 0xff5d47, 0xffd447, 0x52ffa8, 0xff6ee0, 0xffffff];
    for (let i = 0; i < count; i++) {
      const mat = new THREE.MeshBasicMaterial({
        color: palette[i % palette.length],
        side: THREE.DoubleSide,
      });
      const mesh = new THREE.Mesh(this.confettiGeo, mat);
      mesh.position.set(
        cx + (Math.random() - 0.5) * 0.4,
        cy + (Math.random() - 0.5) * 0.25,
        cz + (Math.random() - 0.5) * 0.4,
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

    // Dramatic subtle slow-motion when a washer teeters right on a hole rim!
    let simDt = rawDt;
    if (this.phase === 'flight' && this.activeWasher) {
      const nearRim = this.physics.isWasherNearHoleRim(this.activeWasher);
      this.slowMoActive = nearRim && !this.skipAiRequested;
      if (this.slowMoActive) {
        simDt = rawDt * 0.42;
      } else if (this.skipAiRequested && !this.isHumanTurn(this.activeTeam)) {
        simDt = rawDt * 2.1;
      }
    }

    // 1. Update Phase State Machine
    this.updatePhase(rawDt);

    // 2. Step Physics & World Systems
    this.physics.step(simDt);
    this.env.update(rawDt);
    this.characters.update(rawDt);
    this.fpvHands.update(rawDt);
    this.aimIndicator.update(rawDt);
    this.updateConfetti(rawDt);

    // Sync flight camera to live flying washer
    if (this.phase === 'flight' && this.activeWasher) {
      this.cameraRig.updateTrackedWasher(this.activeWasher.mesh.position);
    }
    this.cameraRig.update(rawDt);

    // 3. Render through AgX + Selective Mipmap Bloom + SMAA EffectComposer!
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
        this.beginPlayerTurn();
      }
      return;
    }

    if (this.phase === 'aim') {
      this.meterClock += dt * 2.15;
      this.currentAim = Math.sin(this.meterClock);
      this.aimIndicator.setAim(this.currentAim, false);
      this.hud.updateAimMeter(this.currentAim);
      this.fpvHands.setLiveInputs(this.currentAim, 0, 0);
      return;
    }

    if (this.phase === 'power') {
      // Smooth rhythmic triangle-ish sinusoidal power oscillation
      this.meterClock += dt * 2.35;
      this.currentPower = 0.5 - 0.5 * Math.cos(this.meterClock);
      this.hud.updatePowerMeter(this.currentPower);
      this.fpvHands.setLiveInputs(this.lockedAim, this.currentPower, 0);
      return;
    }

    if (this.phase === 'flatness') {
      // Crisp lively wobble so hitting dead-flat feels genuinely skill-based & thrilling!
      this.meterClock += dt * 3.15;
      this.currentFlatness = Math.sin(this.meterClock);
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
        window.setTimeout(() => {
          if (this.phase === 'throwing') {
            this.launchPhysicsWasher(this.activeTeam, aiThrow);
          }
        }, 280);
      }
      return;
    }

    if (this.phase === 'flight' && this.activeWasher) {
      if (this.activeWasher.settled) {
        this.settlePostTimer += dt;
        const pauseNeeded = this.skipAiRequested ? 0.25 : 0.92;
        if (this.settlePostTimer >= pauseNeeded) {
          this.handleWasherSettled();
        }
      }
    }
  }
}
