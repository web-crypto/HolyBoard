import * as THREE from 'three';
import type { ThemeId } from '../game/types';
import type { HolyBoardAssets } from './AssetLoader';
import { GarageEnvironment } from './environments/GarageEnvironment';
import type {
  CameraBounds,
  EnvironmentSettingModule,
  PostProcessingPreset,
  RoomWallBounds,
  SettingMetadata,
} from './environments/types';
import type { OutdoorThemeId, OutdoorWorldsController } from './OutdoorWorlds';

export interface EnvironmentUpdateCallbacks {
  onNightModeChanged?: (isNight: boolean) => void;
  onSettingChanged?: (meta: SettingMetadata) => void;
  onThemeLoadingChanged?: (loading: boolean, label?: string) => void;
}

const GOLDEN_POST_PRESET: PostProcessingPreset = {
  toneMappingExposure: 1.02,
  bloomThreshold: 1.02,
  bloomSmoothing: 0.28,
  bloomIntensity: 0.48,
  vignetteOffset: 0.36,
  vignetteDarkness: 0.28,
  colorTemp: 0.14,
  colorTint: 0.02,
  contrast: 1.08,
  saturation: 1.09,
  filmGrain: 0.016,
  sharpen: 0.3,
};

const SUNNY_POST_PRESET: PostProcessingPreset = {
  toneMappingExposure: 1.0,
  bloomThreshold: 1.18,
  bloomSmoothing: 0.24,
  bloomIntensity: 0.34,
  vignetteOffset: 0.4,
  vignetteDarkness: 0.2,
  colorTemp: -0.05,
  colorTint: -0.01,
  contrast: 1.06,
  saturation: 1.07,
  filmGrain: 0.008,
  sharpen: 0.36,
};

const NIGHT_POST_PRESET: PostProcessingPreset = {
  toneMappingExposure: 1.04,
  bloomThreshold: 0.88,
  bloomSmoothing: 0.3,
  bloomIntensity: 0.64,
  vignetteOffset: 0.32,
  vignetteDarkness: 0.36,
  colorTemp: -0.11,
  colorTint: 0.03,
  contrast: 1.12,
  saturation: 1.1,
  filmGrain: 0.024,
  sharpen: 0.28,
};

const COTTAGE_POST_PRESET: PostProcessingPreset = {
  toneMappingExposure: 1.02,
  bloomThreshold: 0.96,
  bloomSmoothing: 0.28,
  bloomIntensity: 0.56,
  vignetteOffset: 0.34,
  vignetteDarkness: 0.32,
  colorTemp: 0.09,
  colorTint: 0.04,
  contrast: 1.1,
  saturation: 1.08,
  filmGrain: 0.02,
  sharpen: 0.3,
};

const OUTDOOR_SETTING_METADATA: Record<OutdoorThemeId, SettingMetadata> = {
  golden: {
    id: 'golden',
    label: 'Golden Hour',
    icon: '🌅',
    isEnclosed: false,
    isNightGlow: false,
    groundSurface: 'grass',
    ambientAudio: 'golden',
    cameraBounds: null,
    roomWalls: null,
    impactDustStyle: 'grass',
    postProcessing: GOLDEN_POST_PRESET,
  },
  sunny: {
    id: 'sunny',
    label: 'Sunny BBQ',
    icon: '☀️',
    isEnclosed: false,
    isNightGlow: false,
    groundSurface: 'grass',
    ambientAudio: 'sunny',
    cameraBounds: null,
    roomWalls: null,
    impactDustStyle: 'grass',
    postProcessing: SUNNY_POST_PRESET,
  },
  night: {
    id: 'night',
    label: 'Night Glow',
    icon: '🌙',
    isEnclosed: false,
    isNightGlow: true,
    groundSurface: 'grass',
    ambientAudio: 'night',
    cameraBounds: null,
    roomWalls: null,
    impactDustStyle: 'grass_night',
    postProcessing: NIGHT_POST_PRESET,
  },
  cottage: {
    id: 'cottage',
    label: 'Cottage Beach',
    icon: '🔥',
    isEnclosed: false,
    isNightGlow: false,
    groundSurface: 'sand',
    ambientAudio: 'cottage',
    cameraBounds: null,
    roomWalls: null,
    impactDustStyle: 'sand',
    postProcessing: COTTAGE_POST_PRESET,
  },
};

export const WATER_LEVEL = -0.14;
export const BONFIRE_POS = new THREE.Vector3(-0.92, 0, -4.65);

/**
 * Deterministic terrain elevation query for the Cottage Lakeside beach & across-the-lake pine ridge.
 * Guaranteed completely flat (y = 0) across the playable HolyBoard court so physics & boards sit flush.
 */
export function getCottageTerrainHeight(x: number, z: number): number {
  const northIsland = z < -13.6 ? Math.min(1, (-13.6 - z) / 8.2) : 0;
  const eastIsland = x > 13.6 ? Math.min(1, (x - 13.6) / 8.2) : 0;
  const farShore = Math.max(northIsland, eastIsland);
  if (farShore > 0) {
    const smoothRise = farShore * farShore * (3.0 - 2.0 * farShore);
    const hill =
      Math.sin(x * 0.16 + 0.5) * 0.65 +
      Math.cos(z * 0.14 - 0.8) * 0.55 +
      Math.sin((x + z) * 0.09) * 0.45;
    return -0.42 + smoothRise * (2.65 + Math.max(0, hill));
  }

  const northBayFade = z < -7.8 ? 1.0 - Math.min(1, (-7.8 - z) / 4.4) : 1.0;

  let bluffH = 0;
  if (x < -4.2) {
    const t = Math.min(1, (-4.2 - x) / 7.5);
    const smoothT = t * t * (3.0 - 2.0 * t);
    bluffH = (smoothT * 0.96 + Math.sin(z * 0.35) * 0.14 * smoothT) * northBayFade;
  }

  let southBermH = 0;
  if (z > 6.8 && x < 2.15) {
    const tz = Math.min(1, (z - 6.8) / 7.4);
    const smoothTz = tz * tz * (3.0 - 2.0 * tz);
    const lakeTaper = Math.min(1, Math.max(0, (2.15 - x) / 2.2));
    southBermH = smoothTz * lakeTaper * (0.58 + Math.sin(x * 0.42) * 0.08);
  }

  const rightDrop = x > 2.05 ? Math.min(1, (x - 2.05) / 4.8) : 0;
  const northDrop = z < -5.35 ? Math.min(1, (-5.35 - z) / 4.8) : 0;
  const bluffShield = (x < -4.2 ? Math.min(1, (-4.2 - x) / 3.0) : 0) * northBayFade;
  const shieldedNorthDrop = northDrop * (1.0 - bluffShield * 0.88);
  const waterDip = Math.max(rightDrop, shieldedNorthDrop);
  const dipH = waterDip > 0 ? -waterDip * waterDip * 1.35 : 0;

  const baseHeight = Math.max(bluffH, southBermH) + dipH;

  const padDx = x < -13.5 ? -13.5 - x : x > -5.6 ? x - -5.6 : 0;
  const padDz = z < -5.2 ? -5.2 - z : z > 2.0 ? z - 2.0 : 0;
  const padDist = Math.hypot(padDx, padDz);
  if (padDist < 2.0) {
    const t = padDist / 2.0;
    const smooth = t * t * (3.0 - 2.0 * t);
    return 0.22 * (1.0 - smooth) + baseHeight * smooth;
  }

  return baseHeight;
}

export class EnvironmentManager {
  private scene: THREE.Scene;
  private assets: HolyBoardAssets;
  private callbacks: EnvironmentUpdateCallbacks;

  public currentTheme: ThemeId = 'garage';

  // Extensible setting registry (Garage Man Cave + future real-world hangout spots)
  private registeredModules = new Map<ThemeId, EnvironmentSettingModule>();
  private activeModule: EnvironmentSettingModule | null = null;

  // Lazy-loaded outdoor controller (Backyard + Cottage Beach) — ZERO boot weight for Man Cave!
  private outdoorWorlds: OutdoorWorldsController | null = null;
  private outdoorLoadPromise: Promise<OutdoorWorldsController> | null = null;

  // Core lighting
  private sunLight: THREE.DirectionalLight;
  private hemiLight: THREE.HemisphereLight;
  private fillLight: THREE.DirectionalLight;
  private bonfireLight: THREE.PointLight;
  private porchLight: THREE.PointLight;

  private elapsed = 0;

  constructor(
    scene: THREE.Scene,
    assets: HolyBoardAssets,
    callbacks: EnvironmentUpdateCallbacks = {},
  ) {
    this.scene = scene;
    this.assets = assets;
    this.callbacks = callbacks;

    const isMobile =
      typeof navigator !== 'undefined' && /Mobi|Android|iPhone|iPad/i.test(navigator.userAgent);
    const shadowSize = isMobile ? 1024 : 2048;

    // --- Core Physically Tuned Lights ---
    this.hemiLight = new THREE.HemisphereLight(0xffdfb0, 0x354d2b, 0.72);
    this.scene.add(this.hemiLight);

    this.sunLight = new THREE.DirectionalLight(0xffbe76, 3.0);
    this.sunLight.position.set(8, 8, -7);
    this.sunLight.castShadow = true;
    this.sunLight.shadow.mapSize.set(shadowSize, shadowSize);
    this.sunLight.shadow.camera.near = 1;
    this.sunLight.shadow.camera.far = 34;
    const d = 7.4;
    this.sunLight.shadow.camera.left = -d;
    this.sunLight.shadow.camera.right = d;
    this.sunLight.shadow.camera.top = d;
    this.sunLight.shadow.camera.bottom = -d;
    this.sunLight.shadow.bias = -0.00025;
    this.sunLight.shadow.normalBias = 0.016;
    this.scene.add(this.sunLight);

    this.fillLight = new THREE.DirectionalLight(0x88b4ff, 0.45);
    this.fillLight.position.set(-7, 6, 7);
    this.scene.add(this.fillLight);

    this.bonfireLight = new THREE.PointLight(0xff721c, 0, 22, 1.3);
    this.bonfireLight.position.set(BONFIRE_POS.x, 1.05, BONFIRE_POS.z);
    this.scene.add(this.bonfireLight);

    this.porchLight = new THREE.PointLight(0xffaa44, 0, 14, 1.45);
    this.porchLight.position.set(-5.6, 2.2, -1.6);
    this.scene.add(this.porchLight);

    // Register default primary setting: The Man Cave (instant boot, zero outdoor downloads!)
    this.registerSetting(new GarageEnvironment(assets));

    this.applyTheme('garage');
  }

  /** Registers an extensible EnvironmentSettingModule (e.g., Garage Man Cave, Basement Bar, Pub). */
  public registerSetting(module: EnvironmentSettingModule): void {
    if (!module.root.parent) {
      this.scene.add(module.root);
    }
    for (const theme of module.supportedThemes) {
      this.registeredModules.set(theme, module);
    }
  }

  public getSettingMetadata(theme: ThemeId = this.currentTheme): SettingMetadata {
    const mod = this.registeredModules.get(theme);
    if (mod) return mod.getMetadata(theme);
    return OUTDOOR_SETTING_METADATA[theme as OutdoorThemeId] ?? OUTDOOR_SETTING_METADATA.golden;
  }

  public getCameraBounds(theme: ThemeId = this.currentTheme): CameraBounds | null {
    return this.getSettingMetadata(theme).cameraBounds;
  }

  public getRoomWalls(theme: ThemeId = this.currentTheme): RoomWallBounds | null {
    return this.getSettingMetadata(theme).roomWalls;
  }

  /** Returns exact ground Y at (x, z) for active theme (0 in garage/backyard, real beach height on cottage). */
  public getGroundHeight(x: number, z: number): number {
    const mod = this.registeredModules.get(this.currentTheme);
    if (mod) return mod.getGroundHeight(x, z);
    return this.currentTheme === 'cottage' ? getCottageTerrainHeight(x, z) : 0;
  }

  /** Forwards dynamic actor focus position to the active venue's SH irradiance probe grid. */
  public updateDynamicProbe(pos: THREE.Vector3): void {
    this.activeModule?.updateDynamicProbe?.(pos);
  }

  private ensureOutdoorWorlds(): Promise<OutdoorWorldsController> {
    if (this.outdoorWorlds) return Promise.resolve(this.outdoorWorlds);
    if (!this.outdoorLoadPromise) {
      this.outdoorLoadPromise = Promise.all([
        import('./OutdoorWorlds'),
        this.assets.loadOutdoorAssets(),
      ]).then(([{ OutdoorWorldsController }, outdoorAssets]) => {
        const ctrl = new OutdoorWorldsController({
          scene: this.scene,
          coreAssets: this.assets,
          outdoorAssets,
          sunLight: this.sunLight,
          hemiLight: this.hemiLight,
          fillLight: this.fillLight,
          bonfireLight: this.bonfireLight,
          porchLight: this.porchLight,
        });
        this.outdoorWorlds = ctrl;
        return ctrl;
      });
    }
    return this.outdoorLoadPromise;
  }

  /**
   * Switches seamlessly between The Man Cave garage & all 4 lazy-loaded outdoor themes!
   */
  public applyTheme(theme: ThemeId): void {
    this.currentTheme = theme;

    // Deactivate previously active extensible setting module if changing away
    const nextModule = this.registeredModules.get(theme) ?? null;
    if (this.activeModule && this.activeModule !== nextModule) {
      this.activeModule.deactivate();
    }
    this.activeModule = nextModule;

    const meta = this.getSettingMetadata(theme);

    if (nextModule) {
      this.outdoorWorlds?.setHidden();
      this.callbacks.onThemeLoadingChanged?.(false);

      nextModule.activate(theme, {
        scene: this.scene,
        assets: this.assets,
        sunLight: this.sunLight,
        hemiLight: this.hemiLight,
        fillLight: this.fillLight,
        bonfireLight: this.bonfireLight,
        porchLight: this.porchLight,
      });

      this.callbacks.onNightModeChanged?.(meta.isNightGlow);
      this.callbacks.onSettingChanged?.(meta);
      return;
    }

    const outdoorTheme = theme as OutdoorThemeId;

    // Restore outdoor shadow frustum & fill light position immediately
    const outdoorShadowExtent = 7.4;
    this.sunLight.shadow.camera.near = 1;
    this.sunLight.shadow.camera.far = 34;
    this.sunLight.shadow.camera.left = -outdoorShadowExtent;
    this.sunLight.shadow.camera.right = outdoorShadowExtent;
    this.sunLight.shadow.camera.top = outdoorShadowExtent;
    this.sunLight.shadow.camera.bottom = -outdoorShadowExtent;
    this.sunLight.shadow.bias = -0.00025;
    this.sunLight.shadow.normalBias = 0.016;
    this.sunLight.shadow.camera.updateProjectionMatrix();
    this.fillLight.position.set(-7, 6, 7);

    // Apply outdoor scene lighting & fog synchronously so there is zero dark flash while assets stream in!
    if (outdoorTheme === 'golden') {
      this.scene.backgroundIntensity = 0.95;
      this.scene.environmentIntensity = 0.82;
      this.sunLight.color.setHex(0xffb56b);
      this.sunLight.intensity = 2.85;
      this.sunLight.position.set(8.5, 6.2, -9.5);
      this.hemiLight.color.setHex(0xffd6a6);
      this.hemiLight.groundColor.setHex(0x283b1e);
      this.hemiLight.intensity = 0.58;
      this.fillLight.color.setHex(0x7aa4e8);
      this.fillLight.intensity = 0.36;
      this.bonfireLight.intensity = 0;
      this.porchLight.intensity = 0;
      this.scene.fog = new THREE.FogExp2(0xc88e6b, 0.0085);
    } else if (outdoorTheme === 'sunny') {
      this.scene.backgroundIntensity = 1.62;
      this.scene.environmentIntensity = 1.08;
      this.sunLight.color.setHex(0xfffaf0);
      this.sunLight.intensity = 3.55;
      this.sunLight.position.set(6.5, 14.5, -5.8);
      this.hemiLight.color.setHex(0x7cc8ff);
      this.hemiLight.groundColor.setHex(0x3a6a24);
      this.hemiLight.intensity = 0.88;
      this.fillLight.color.setHex(0xc8e8ff);
      this.fillLight.intensity = 0.42;
      this.bonfireLight.intensity = 0;
      this.porchLight.intensity = 0;
      this.scene.fog = new THREE.FogExp2(0x7ec2ff, 0.0036);
    } else if (outdoorTheme === 'night') {
      this.scene.backgroundIntensity = 0.24;
      this.scene.environmentIntensity = 0.22;
      this.sunLight.color.setHex(0x7aaeff);
      this.sunLight.intensity = 0.62;
      this.sunLight.position.set(4, 12, -10);
      this.hemiLight.color.setHex(0x1e3466);
      this.hemiLight.groundColor.setHex(0x090f1a);
      this.hemiLight.intensity = 0.34;
      this.fillLight.color.setHex(0xffb45c);
      this.fillLight.intensity = 0.26;
      this.bonfireLight.intensity = 0;
      this.porchLight.intensity = 0;
      this.scene.fog = new THREE.FogExp2(0x060c1c, 0.013);
    } else if (outdoorTheme === 'cottage') {
      this.scene.backgroundIntensity = 0.9;
      this.scene.environmentIntensity = 0.74;
      this.sunLight.color.setHex(0xff8e53);
      this.sunLight.intensity = 1.75;
      this.sunLight.position.set(9.5, 4.6, -8.5);
      this.hemiLight.color.setHex(0x7d6ca4);
      this.hemiLight.groundColor.setHex(0x34241a);
      this.hemiLight.intensity = 0.56;
      this.fillLight.color.setHex(0x6388c7);
      this.fillLight.intensity = 0.34;
      this.bonfireLight.intensity = 20.0;
      this.porchLight.intensity = 5.5;
      this.scene.fog = new THREE.FogExp2(0x322a48, 0.0064);
    }

    // Stream requested outdoor HDRI
    this.assets
      .getHdri(outdoorTheme)
      .then((hdri) => {
        if (this.currentTheme !== outdoorTheme) return;
        this.scene.background = hdri.background;
        this.scene.environment = hdri.envMap;
      })
      .catch(() => {});

    // Activate outdoor geometry immediately if cached, or lazy-load OutdoorWorlds + assets on first outdoor switch!
    if (this.outdoorWorlds) {
      this.outdoorWorlds.applyOutdoorTheme(outdoorTheme);
      this.callbacks.onThemeLoadingChanged?.(false);
    } else {
      this.callbacks.onThemeLoadingChanged?.(true, `${meta.icon} Loading ${meta.label}...`);
      void this.ensureOutdoorWorlds()
        .then((ctrl) => {
          if (this.currentTheme === outdoorTheme) {
            ctrl.applyOutdoorTheme(outdoorTheme);
          } else if (this.registeredModules.has(this.currentTheme)) {
            ctrl.setHidden();
          } else {
            ctrl.applyOutdoorTheme(this.currentTheme as OutdoorThemeId);
          }
          this.callbacks.onThemeLoadingChanged?.(false);
        })
        .catch(() => {
          this.callbacks.onThemeLoadingChanged?.(false);
        });
    }

    this.callbacks.onNightModeChanged?.(meta.isNightGlow);
    this.callbacks.onSettingChanged?.(meta);
  }

  public update(dt: number): void {
    this.elapsed += dt;

    if (this.activeModule) {
      this.activeModule.update(dt, this.elapsed, this.currentTheme);
      return;
    }

    if (this.outdoorWorlds) {
      this.outdoorWorlds.update(dt, this.elapsed, this.currentTheme as OutdoorThemeId);
    }
  }
}
