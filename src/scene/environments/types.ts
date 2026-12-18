import type * as THREE from 'three';
import type { GroundSurface, ThemeId } from '../../game/types';
import type { HolyBoardAssets } from '../AssetLoader';

export type { GroundSurface };

export type ImpactDustStyle = 'grass' | 'grass_night' | 'sand' | 'carpet_beige';

export interface IndoorOrbitConfig {
  centerX: number;
  centerZ: number;
  radX: number;
  radZ: number;
  camYDesktop: number;
  camYPortrait: number;
  lookX: number;
  lookYDesktop: number;
  lookYPortrait: number;
  lookZ: number;
  startAngle: number;
  fovBoost?: number;
}

export interface IndoorVictoryOrbitConfig {
  centerX: number;
  centerZ: number;
  radX: number;
  radZ: number;
  camY: number;
  lookX: number;
  lookY: number;
  lookZ: number;
  fovBoost?: number;
}

/**
 * Enclosed-room safety box and indoor camera path framing overrides.
 * When non-null, CameraRig enforces hard bounds clamping across all 10 modes
 * and uses indoor-safe orbit & transition paths so the camera never clips walls or ceilings.
 */
export interface CameraBounds {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  minZ: number;
  maxZ: number;
  titleOrbit?: IndoorOrbitConfig;
  victoryOrbit?: IndoorVictoryOrbitConfig;
  stepOnBoard?: { sideX: number; backOffset: number; camY?: number };
  aiSpectate?: { sideX: number; backOffset: number; camY?: number };
  sideSwap?: { southX: number; northX: number; camY: number; zScale: number };
}

/** Interior physical wall box for enclosed-setting Rapier3D rebound colliders. */
export interface RoomWallBounds {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  ceilingY: number;
}

/** Per-setting AgX exposure, selective Bloom, Vignette, and color-grading tuning preset. */
export interface PostProcessingPreset {
  toneMappingExposure: number;
  bloomThreshold: number;
  bloomSmoothing: number;
  bloomIntensity: number;
  vignetteOffset: number;
  vignetteDarkness: number;
  colorTemp?: number;
  colorTint?: number;
  contrast?: number;
  saturation?: number;
  filmGrain?: number;
  sharpen?: number;
}

/**
 * Declarative metadata for any playable HolyBoard setting (indoor hangout or outdoor venue).
 * Future real-world settings drop in by implementing EnvironmentSettingModule + SettingMetadata.
 */
export interface SettingMetadata {
  id: ThemeId;
  label: string;
  icon: string;
  isEnclosed: boolean;
  isNightGlow: boolean;
  groundSurface: GroundSurface;
  ambientAudio: ThemeId;
  cameraBounds: CameraBounds | null;
  roomWalls: RoomWallBounds | null;
  impactDustStyle: ImpactDustStyle;
  postProcessing: PostProcessingPreset;
}

export interface EnvironmentActivationContext {
  scene: THREE.Scene;
  assets: HolyBoardAssets;
  sunLight: THREE.DirectionalLight;
  hemiLight: THREE.HemisphereLight;
  fillLight: THREE.DirectionalLight;
  bonfireLight: THREE.PointLight;
  porchLight: THREE.PointLight;
}

/**
 * Self-contained setting module contract so additional real-world venues
 * (Garage Man Cave, Basement Bar, Pub, Backyard Deck, etc.) plug cleanly into EnvironmentManager.
 */
export interface EnvironmentSettingModule {
  readonly id: string;
  readonly root: THREE.Group;
  readonly supportedThemes: readonly ThemeId[];
  getMetadata(theme: ThemeId): SettingMetadata;
  getGroundHeight(x: number, z: number): number;
  activate(theme: ThemeId, ctx: EnvironmentActivationContext): void;
  deactivate(): void;
  update(dt: number, elapsed: number, theme: ThemeId): void;
  updateDynamicProbe?(focusPos: THREE.Vector3): void;
}
