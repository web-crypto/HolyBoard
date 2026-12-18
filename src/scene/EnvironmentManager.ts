import * as THREE from 'three';
import { Tree } from '@dgreenheck/ez-tree';
import { Water } from 'three/examples/jsm/objects/Water.js';
import {
  BOARD_LENGTH,
  BOARD_WIDTH,
  NORTH_BOARD_Z,
  SOUTH_BOARD_Z,
} from '../game/constants';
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

interface SmokeParticle {
  mesh: THREE.Mesh;
  mat: THREE.ShaderMaterial;
  origin: THREE.Vector3;
  age: number;
  maxAge: number;
  driftX: number;
  driftZ: number;
  riseSpeed: number;
  baseScale: number;
  maxScale: number;
  maxOpacity: number;
  rot: number;
  rotSpeed: number;
  frameOffset: number;
  fireTint: number;
}

interface FlameBill {
  mesh: THREE.Mesh;
  mat: THREE.ShaderMaterial;
  offsetX: number;
  offsetZ: number;
  phase: number;
  speed: number;
  baseW: number;
  baseH: number;
  baseY: number;
}

interface PBRTreeArchetype {
  branchesGeo: THREE.BufferGeometry;
  branchesMat: THREE.MeshStandardMaterial;
  leavesGeo: THREE.BufferGeometry;
  leavesMat: THREE.MeshStandardMaterial;
  height: number;
}

interface TreePlacement {
  x: number;
  y: number;
  z: number;
  scale: number;
  rotY: number;
  colorJitter?: number;
}

interface EmberParticle {
  x: number;
  y: number;
  z: number;
  vy: number;
  phase: number;
  radius: number;
  life: number;
  maxLife: number;
}

export interface EnvironmentUpdateCallbacks {
  onNightModeChanged?: (isNight: boolean) => void;
  onSettingChanged?: (meta: SettingMetadata) => void;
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

const OUTDOOR_SETTING_METADATA: Record<Exclude<ThemeId, 'garage'>, SettingMetadata> = {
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

const WATER_LEVEL = -0.14;
const BONFIRE_POS = new THREE.Vector3(-0.92, 0, -4.65);

/**
 * Deterministic terrain elevation query for the Cottage Lakeside beach & across-the-lake pine ridge.
 * Guaranteed completely flat (y = 0) across the playable HolyBoard court so physics & boards sit flush.
 */
export function getCottageTerrainHeight(x: number, z: number): number {
  // Across-the-lake distant pine-covered rocky shoreline peninsula (ensures NO pines ever stand in water!)
  const northIsland = z < -13.6 ? Math.min(1, (-13.6 - z) / 8.2) : 0;
  const eastIsland = x > 13.6 ? Math.min(1, (x - 13.6) / 8.2) : 0;
  const farShore = Math.max(northIsland, eastIsland);
  if (farShore > 0) {
    // Smooth eased shoreline shelf rising organically into rocky wooded Canadian Shield hills
    const smoothRise = farShore * farShore * (3.0 - 2.0 * farShore);
    const hill =
      Math.sin(x * 0.16 + 0.5) * 0.65 +
      Math.cos(z * 0.14 - 0.8) * 0.55 +
      Math.sin((x + z) * 0.09) * 0.45;
    return -0.42 + smoothRise * (2.65 + Math.max(0, hill));
  }

  // Smooth fade so the NW cottage headland tapers organically into the north cove before z = -13.6
  const northBayFade = z < -7.8 ? 1.0 - Math.min(1, (-7.8 - z) / 4.4) : 1.0;

  // Gentle wooded pine bluff rising behind the cottage on the left (-X < -4.2)
  let bluffH = 0;
  if (x < -4.2) {
    const t = Math.min(1, (-4.2 - x) / 7.5);
    const smoothT = t * t * (3.0 - 2.0 * t);
    bluffH = (smoothT * 0.96 + Math.sin(z * 0.35) * 0.14 * smoothT) * northBayFade;
  }

  // Subtle wooded berm rising behind the south beach end (z > 6.8, tapering cleanly before east lake!)
  let southBermH = 0;
  if (z > 6.8 && x < 2.15) {
    const tz = Math.min(1, (z - 6.8) / 7.4);
    const smoothTz = tz * tz * (3.0 - 2.0 * tz);
    const lakeTaper = Math.min(1, Math.max(0, (2.15 - x) / 2.2));
    southBermH = smoothTz * lakeTaper * (0.58 + Math.sin(x * 0.42) * 0.08);
  }

  // Playable sandy beach peninsula sloping gently into the reflective lake on +X > 2.05 and -Z < -5.35
  const rightDrop = x > 2.05 ? Math.min(1, (x - 2.05) / 4.8) : 0;
  const northDrop = z < -5.35 ? Math.min(1, (-5.35 - z) / 4.8) : 0;
  // Shield the NW pine headland (-X < -4.2) so bluff trees stay solidly on dry wooded ground
  const bluffShield = (x < -4.2 ? Math.min(1, (-4.2 - x) / 3.0) : 0) * northBayFade;
  const shieldedNorthDrop = northDrop * (1.0 - bluffShield * 0.88);
  const waterDip = Math.max(rightDrop, shieldedNorthDrop);
  const dipH = waterDip > 0 ? -waterDip * waterDip * 1.35 : 0;

  const baseHeight = Math.max(bluffH, southBermH) + dipH;

  // Smooth level building pad around the timber cottage & front porch stairs (x ∈ [-13.5, -5.6], z ∈ [-5.2, +2.0])
  // at y = 0.22, blending smoothly outward over 2.0 m so foundation & bottom step sit 100% embedded flush!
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

  // Core lighting
  private sunLight: THREE.DirectionalLight;
  private hemiLight: THREE.HemisphereLight;
  private fillLight: THREE.DirectionalLight;
  private bonfireLight: THREE.PointLight;
  private porchLight: THREE.PointLight;
  private stringLights: THREE.PointLight[] = [];

  // World root groups
  private backyardGroup = new THREE.Group();
  private cottageGroup = new THREE.Group();
  private grassUniformTime = { value: 0 };

  // Shared outdoor atmosphere, sun backlighting & GPU wind uniforms
  private outdoorSunDir = { value: new THREE.Vector3(0.56, 0.28, -0.78).normalize() };
  private outdoorSunLightCol = { value: new THREE.Color(0xffb56b) };
  private outdoorHeightFogColor = { value: new THREE.Color(0xc88e6b) };
  private outdoorHeightFogDensity = { value: 0.012 };
  private outdoorHeightFogMaxY = { value: 2.4 };
  private outdoorMieStrength = { value: 0.22 };
  private flipbookQuadGeo = new THREE.PlaneGeometry(1, 1);

  // Dynamic visual actors
  private stringBulbMat!: THREE.MeshStandardMaterial;
  private stringBulbHaloMat!: THREE.SpriteMaterial;
  private stringBulbHaloGroup = new THREE.Group();
  private firefliesPoints!: THREE.Points;
  private fireflyBasePositions!: Float32Array;
  private goldenDustPoints!: THREE.Points;
  private nightSkyGroup = new THREE.Group();
  private heroStarsPoints!: THREE.Points;
  private heroStarBaseColors!: Float32Array;
  private sunnySkyDome!: THREE.Mesh;
  private sunnySkyTime = { value: 0 };

  // Smoke & volumetric fire systems (billboard sprites — zero cones/spheres!)
  private bbqSmokeParticles: SmokeParticle[] = [];
  private bonfireSmokeParticles: SmokeParticle[] = [];
  private flameBillboards: FlameBill[] = [];
  private emberPoints!: THREE.Points;
  private emberData: EmberParticle[] = [];
  private emberBedMesh: THREE.Mesh | null = null;

  // Cottage water & canoe
  private lakeWater!: Water;
  private lakeBonfireFlicker = { value: 1.0 };
  private canoeObj!: THREE.Object3D;

  private elapsed = 0;

  constructor(
    scene: THREE.Scene,
    assets: HolyBoardAssets,
    callbacks: EnvironmentUpdateCallbacks = {},
  ) {
    this.scene = scene;
    this.assets = assets;
    this.callbacks = callbacks;

    // --- Core Physically Tuned Lights ---
    this.hemiLight = new THREE.HemisphereLight(0xffdfb0, 0x354d2b, 0.72);
    this.scene.add(this.hemiLight);

    this.sunLight = new THREE.DirectionalLight(0xffbe76, 3.0);
    this.sunLight.position.set(8, 8, -7);
    this.sunLight.castShadow = true;
    this.sunLight.shadow.mapSize.set(2048, 2048);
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

    this.buildBackyardWorld();
    this.buildCottageWorld();

    this.scene.add(this.backyardGroup);
    this.scene.add(this.cottageGroup);

    // Register self-contained real-world hangout setting modules (default primary setting: The Man Cave!)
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
    return OUTDOOR_SETTING_METADATA[theme as Exclude<ThemeId, 'garage'>] ?? OUTDOOR_SETTING_METADATA.golden;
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

  private addContactShadow(
    parent: THREE.Object3D,
    x: number,
    y: number,
    z: number,
    w: number,
    d: number,
    opacity = 0.58,
  ): void {
    const m = new THREE.Mesh(
      new THREE.PlaneGeometry(w, d),
      new THREE.MeshBasicMaterial({
        map: this.assets.sprites.contactShadow,
        transparent: true,
        opacity,
        depthWrite: false,
        polygonOffset: true,
        polygonOffsetFactor: -2,
      }),
    );
    m.rotation.x = -Math.PI / 2;
    m.position.set(x, y + 0.005, z);
    parent.add(m);
  }

  /**
   * Injects subtle exponential height mist & warm Mie sun forward-scatter right after Three.js fog_fragment.
   * Requires the material shader to already declare `varying vec3 vWorldPos;`.
   */
  private injectOutdoorAtmosphereFog(shader: THREE.WebGLProgramParametersWithUniforms): void {
    shader.uniforms.uSunDir = this.outdoorSunDir;
    shader.uniforms.uSunLightCol = this.outdoorSunLightCol;
    shader.uniforms.uHeightFogColor = this.outdoorHeightFogColor;
    shader.uniforms.uHeightFogDensity = this.outdoorHeightFogDensity;
    shader.uniforms.uHeightFogMaxY = this.outdoorHeightFogMaxY;
    shader.uniforms.uMieStrength = this.outdoorMieStrength;

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <fog_pars_fragment>',
        /* glsl */ `
        #include <fog_pars_fragment>
        uniform vec3 uSunDir;
        uniform vec3 uSunLightCol;
        uniform vec3 uHeightFogColor;
        uniform float uHeightFogDensity;
        uniform float uHeightFogMaxY;
        uniform float uMieStrength;
        `,
      )
      .replace(
        '#include <fog_fragment>',
        /* glsl */ `
        #include <fog_fragment>
        #ifdef USE_FOG
          float hfDist = length(vWorldPos - cameraPosition);
          float hfHeight = exp(-max(0.0, vWorldPos.y + 0.16) * 1.12) * smoothstep(uHeightFogMaxY + 1.6, -0.20, vWorldPos.y);
          float hfFactor = clamp(1.0 - exp(-hfDist * uHeightFogDensity * hfHeight), 0.0, 0.36);
          vec3 hfRay = normalize(vWorldPos - cameraPosition);
          float miePhase = pow(max(0.0, dot(hfRay, uSunDir)), 6.0) * uMieStrength * smoothstep(5.0, 28.0, hfDist);
          vec3 mistCol = uHeightFogColor + uSunLightCol * miePhase;
          gl_FragColor.rgb = mix(gl_FragColor.rgb, mistCol, hfFactor);
          gl_FragColor.rgb += uSunLightCol * miePhase * 0.20 * (1.0 - hfFactor);
        #endif
        `,
      );
  }

  /** Rasterizes analytical getCottageTerrainHeight(x, z) into a 128x128 DataTexture for zero-pass water depth queries. */
  private createCottageHeightMapTexture(): THREE.DataTexture {
    const size = 128;
    const data = new Uint8Array(size * size * 4);
    const minH = -1.5;
    const rangeH = 2.1; // [-1.5m .. +0.6m] -> 8.2mm resolution with seamless linear filtering!
    for (let iz = 0; iz < size; iz++) {
      const z = -42 + (iz / (size - 1)) * 84;
      for (let ix = 0; ix < size; ix++) {
        const x = -42 + (ix / (size - 1)) * 84;
        const h = getCottageTerrainHeight(x, z);
        const norm = Math.max(0, Math.min(1, (h - minH) / rangeH));
        const byte = Math.round(norm * 255);
        const idx = (iz * size + ix) * 4;
        data[idx] = byte;
        data[idx + 1] = byte;
        data[idx + 2] = byte;
        data[idx + 3] = 255;
      }
    }
    const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat, THREE.UnsignedByteType);
    tex.minFilter = THREE.LinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.wrapS = THREE.ClampToEdgeWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.generateMipmaps = false;
    tex.needsUpdate = true;
    return tex;
  }

  /** Soft worn-earth/scuffed-turf footwork decal placed subtly behind outdoor throwing boards. */
  private createPlayLaneScuffTexture(): THREE.CanvasTexture {
    const size = 128;
    const c = document.createElement('canvas');
    c.width = size;
    c.height = size;
    const ctx = c.getContext('2d')!;
    let seed = 314159;
    const rand = () => {
      seed = (seed * 16807) % 2147483647;
      return (seed - 1) / 2147483646;
    };
    const base = ctx.createRadialGradient(64, 64, 8, 64, 64, 58);
    base.addColorStop(0, 'rgba(72, 54, 34, 0.36)');
    base.addColorStop(0.55, 'rgba(66, 52, 34, 0.16)');
    base.addColorStop(1, 'rgba(66, 52, 34, 0.0)');
    ctx.fillStyle = base;
    ctx.fillRect(0, 0, size, size);

    for (let i = 0; i < 24; i++) {
      const ang = rand() * Math.PI * 2;
      const dist = Math.pow(rand(), 0.7) * 34;
      const sx = 64 + Math.cos(ang) * dist;
      const sy = 64 + Math.sin(ang) * dist;
      const sr = 6 + rand() * 14;
      const g = ctx.createRadialGradient(sx, sy, 1, sx, sy, sr);
      g.addColorStop(0, `rgba(60, 44, 28, ${0.06 + rand() * 0.08})`);
      g.addColorStop(1, 'rgba(60, 44, 28, 0)');
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, size, size);
    }
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  /**
   * Builds a normalized, GPU-instanced PBR ez-tree archetype:
   * - Upgrades ez-tree MeshPhongMaterial -> PBR MeshStandardMaterial (unlocks real HDRI IBL + bark normal/rough/AO maps!)
   * - Applies outward spherical canopy normals on leaves + alphaToCoverage antialiasing
   * - Injects 2-tier world-space GPU wind (trunk lean + leaf flutter per instance) & two-sided backlit leaf translucency!
   */
  private createEzTreeArchetype(
    presetName: string,
    targetHeight: number,
    seed: number,
    customize?: (tree: Tree) => void,
  ): PBRTreeArchetype {
    const tree = new Tree();
    tree.loadPreset(presetName);
    tree.options.seed = seed;
    // Keep mobile geometry nimble while preserving lush realistic branching silhouettes
    if (tree.options.leaves.count > 12) {
      tree.options.leaves.count = Math.min(tree.options.leaves.count, 10);
    }
    customize?.(tree);
    tree.generate();

    // Measure & bake normalization (min.y = 0, height = targetHeight) directly into geometries for InstancedMesh batching!
    const box = new THREE.Box3().setFromObject(tree);
    const curH = Math.max(0.1, box.max.y - box.min.y);
    const scale = targetHeight / curH;
    const normMat = new THREE.Matrix4()
      .makeScale(scale, scale, scale)
      .multiply(new THREE.Matrix4().makeTranslation(0, -box.min.y, 0));

    const branchesGeo = tree.branchesMesh.geometry.clone();
    branchesGeo.applyMatrix4(normMat);
    branchesGeo.computeBoundingBox();
    branchesGeo.computeBoundingSphere();

    const leavesGeo = tree.leavesMesh.geometry.clone();
    leavesGeo.applyMatrix4(normMat);
    leavesGeo.computeBoundingBox();

    // Bend leaf vertex normals gently outward from the canopy center (spherical canopy normals!)
    // so foliage crowns shade softly and volumetrically under sunlight & sky IBL instead of looking like flat cards!
    const lBox = leavesGeo.boundingBox;
    const lPos = leavesGeo.getAttribute('position');
    const lNorm = leavesGeo.getAttribute('normal');
    if (lBox && lPos && lNorm) {
      const cCenter = new THREE.Vector3();
      lBox.getCenter(cCenter);
      cCenter.y -= (lBox.max.y - lBox.min.y) * 0.12;
      const vPos = new THREE.Vector3();
      const vOrig = new THREE.Vector3();
      const vSph = new THREE.Vector3();
      for (let i = 0; i < lPos.count; i++) {
        vPos.fromBufferAttribute(lPos, i);
        vOrig.fromBufferAttribute(lNorm, i);
        vSph.subVectors(vPos, cCenter);
        vSph.y += 0.22 * targetHeight * 0.12;
        if (vSph.lengthSq() > 1e-5) {
          vSph.normalize();
          vOrig.lerp(vSph, 0.68).normalize();
          lNorm.setXYZ(i, vOrig.x, vOrig.y, vOrig.z);
        }
      }
      lNorm.needsUpdate = true;
    }
    leavesGeo.computeBoundingSphere();

    // 1. PBR Bark Material (upgraded from MeshPhongMaterial -> MeshStandardMaterial!)
    const origBark = tree.branchesMesh.material as THREE.MeshPhongMaterial & {
      roughnessMap?: THREE.Texture | null;
    };
    if (origBark.aoMap) {
      origBark.aoMap.channel = 0;
    }
    const branchesMat = new THREE.MeshStandardMaterial({
      name: `PBR_${presetName}_Bark`,
      color: origBark.color ? origBark.color.clone() : new THREE.Color(0xffffff),
      map: origBark.map ?? null,
      normalMap: origBark.normalMap ?? null,
      normalScale: new THREE.Vector2(1.0, 1.0),
      roughnessMap: origBark.roughnessMap ?? null,
      aoMap: origBark.aoMap ?? null,
      aoMapIntensity: 0.68,
      roughness: 0.92,
      metalness: 0.0,
      flatShading: origBark.flatShading,
    });
    branchesMat.customProgramCacheKey = () => 'pbr_eztree_bark_v4';
    branchesMat.onBeforeCompile = (shader) => {
      shader.uniforms.uWindTime = this.grassUniformTime;
      shader.uniforms.uTreeHeight = { value: targetHeight };
      shader.vertexShader =
        `uniform float uWindTime;\nuniform float uTreeHeight;\nvarying vec3 vWorldPos;\n` +
        shader.vertexShader.replace(
          '#include <begin_vertex>',
          /* glsl */ `
          #include <begin_vertex>
          #ifdef USE_INSTANCING
            vec3 treeOrigin = (instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
          #else
            vec3 treeOrigin = (modelMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
          #endif
          float treePhase = treeOrigin.x * 0.41 + treeOrigin.z * 0.37;
          float hNorm = clamp(position.y / max(uTreeHeight, 0.5), 0.0, 1.0);
          float lean = (sin(uWindTime * 1.15 + treePhase) * 0.11 + sin(uWindTime * 2.05 + treePhase * 1.7) * 0.038) * pow(hNorm, 1.65);
          transformed.x += lean;
          transformed.z += lean * 0.58;
          vec4 barkWp = vec4(transformed, 1.0);
          #ifdef USE_INSTANCING
            barkWp = instanceMatrix * barkWp;
          #endif
          vWorldPos = (modelMatrix * barkWp).xyz;
          `,
        );
      shader.fragmentShader = `varying vec3 vWorldPos;\n` + shader.fragmentShader;
      this.injectOutdoorAtmosphereFog(shader);
    };

    // 2. PBR Leaf Material with alphaToCoverage, 2-Tier GPU World-Space Wind & Backlit Sun Translucency!
    const origLeaf = tree.leavesMesh.material as THREE.MeshPhongMaterial;
    const leavesMat = new THREE.MeshStandardMaterial({
      name: `PBR_${presetName}_Leaves`,
      color: origLeaf.color ? origLeaf.color.clone() : new THREE.Color(0xffffff),
      map: origLeaf.map ?? null,
      side: THREE.DoubleSide,
      alphaTest: Math.min(0.42, Math.max(0.28, origLeaf.alphaTest || 0.36)),
      alphaToCoverage: true,
      roughness: 0.74,
      metalness: 0.0,
    });
    leavesMat.customProgramCacheKey = () => 'pbr_eztree_leaves_v4';
    leavesMat.onBeforeCompile = (shader) => {
      shader.uniforms.uWindTime = this.grassUniformTime;
      shader.uniforms.uTreeHeight = { value: targetHeight };
      shader.vertexShader =
        `uniform float uWindTime;\nuniform float uTreeHeight;\nvarying vec3 vWorldPos;\nvarying float vLeafH;\n` +
        shader.vertexShader.replace(
          '#include <begin_vertex>',
          /* glsl */ `
          #include <begin_vertex>
          #ifdef USE_INSTANCING
            vec3 treeOrigin = (instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
          #else
            vec3 treeOrigin = (modelMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
          #endif
          float treePhase = treeOrigin.x * 0.41 + treeOrigin.z * 0.37;
          float hNorm = clamp(position.y / max(uTreeHeight, 0.5), 0.0, 1.0);
          vLeafH = hNorm;
          // Tier 1: matching slow trunk lean; Tier 2: brisk per-leaf flutter!
          float lean = (sin(uWindTime * 1.15 + treePhase) * 0.11 + sin(uWindTime * 2.05 + treePhase * 1.7) * 0.038) * pow(hNorm, 1.65);
          float flutter = (sin(uWindTime * 3.7 + treePhase * 2.1 + position.x * 2.4 + position.y * 1.8) * 0.030
                        + cos(uWindTime * 5.1 + position.z * 2.6 - treePhase) * 0.014) * uv.y;
          transformed.x += lean + flutter;
          transformed.z += lean * 0.58 + flutter * 0.72;
          vec4 leafWp = vec4(transformed, 1.0);
          #ifdef USE_INSTANCING
            leafWp = instanceMatrix * leafWp;
          #endif
          vWorldPos = (modelMatrix * leafWp).xyz;
          `,
        );
      shader.fragmentShader =
        `varying vec3 vWorldPos;\nvarying float vLeafH;\n` +
        shader.fragmentShader.replace(
          '#include <opaque_fragment>',
          /* glsl */ `
          // Two-sided backlit chlorophyll leaf translucency when looking toward sunlight through tree crowns!
          vec3 leafViewDir = normalize(cameraPosition - vWorldPos);
          float backScatter = pow(clamp(dot(leafViewDir, -uSunDir), 0.0, 1.0), 3.0);
          float crownSun = smoothstep(0.14, 0.85, vLeafH);
          outgoingLight += diffuseColor.rgb * uSunLightCol * vec3(1.12, 1.28, 0.62) * (backScatter * 0.58 + 0.045) * crownSun;
          #include <opaque_fragment>
          `,
        );
      this.injectOutdoorAtmosphereFog(shader);
    };

    // Dispose raw source geometries & Phong materials now that PBR geometries/materials are built
    tree.branchesMesh.geometry.dispose();
    tree.leavesMesh.geometry.dispose();
    (tree.branchesMesh.material as THREE.Material).dispose();
    (tree.leavesMesh.material as THREE.Material).dispose();

    return {
      branchesGeo,
      branchesMat,
      leavesGeo,
      leavesMat,
      height: targetHeight,
    };
  }

  /** Batches an arbitrary list of tree placements into 2 GPU InstancedMeshes (bark + leaves). */
  private addInstancedTrees(
    parent: THREE.Object3D,
    archetype: PBRTreeArchetype,
    placements: TreePlacement[],
    castShadow: boolean,
  ): void {
    if (placements.length === 0) return;

    const branchesInst = new THREE.InstancedMesh(
      archetype.branchesGeo,
      archetype.branchesMat,
      placements.length,
    );
    const leavesInst = new THREE.InstancedMesh(
      archetype.leavesGeo,
      archetype.leavesMat,
      placements.length,
    );
    branchesInst.castShadow = castShadow;
    branchesInst.receiveShadow = true;
    leavesInst.castShadow = castShadow;
    leavesInst.receiveShadow = true;

    const dummy = new THREE.Object3D();
    const tint = new THREE.Color();
    for (let i = 0; i < placements.length; i++) {
      const p = placements[i];
      dummy.position.set(p.x, p.y - 0.06, p.z);
      dummy.rotation.set(0, p.rotY, 0);
      dummy.scale.setScalar(p.scale);
      dummy.updateMatrix();
      branchesInst.setMatrixAt(i, dummy.matrix);
      leavesInst.setMatrixAt(i, dummy.matrix);

      // Subtle natural per-tree chlorophyll/lightness variation so instanced forests never look cloned
      const j = p.colorJitter ?? ((i * 0.6180339887) % 1);
      const l = 0.88 + j * 0.22;
      const gBoost = 0.96 + ((i * 0.381966) % 1) * 0.09;
      tint.setRGB(l * 0.98, l * gBoost, l * 0.94);
      leavesInst.setColorAt(i, tint);
    }

    branchesInst.instanceMatrix.needsUpdate = true;
    leavesInst.instanceMatrix.needsUpdate = true;
    if (leavesInst.instanceColor) leavesInst.instanceColor.needsUpdate = true;
    branchesInst.computeBoundingSphere();
    leavesInst.computeBoundingSphere();

    parent.add(branchesInst);
    parent.add(leavesInst);
  }

  /** Crisp pinpoint star sprite texture (pure razor-sharp star core, zero warm orange firefly halo). */
  private createStarPointTexture(): THREE.CanvasTexture {
    const size = 64;
    const c = document.createElement('canvas');
    c.width = size;
    c.height = size;
    const ctx = c.getContext('2d')!;
    const g = ctx.createRadialGradient(32, 32, 0.5, 32, 32, 30);
    g.addColorStop(0.0, 'rgba(255, 255, 255, 1.0)');
    g.addColorStop(0.16, 'rgba(245, 250, 255, 0.92)');
    g.addColorStop(0.36, 'rgba(185, 220, 255, 0.30)');
    g.addColorStop(0.68, 'rgba(120, 175, 255, 0.05)');
    g.addColorStop(1.0, 'rgba(80, 140, 255, 0.0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, size, size);
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  /** Photorealistic waxing crescent moon texture with delicate lunar maria & soft moonbeam aura. */
  private createCrescentMoonTexture(): THREE.CanvasTexture {
    const size = 256;
    const c = document.createElement('canvas');
    c.width = size;
    c.height = size;
    const ctx = c.getContext('2d')!;
    const cx = size / 2;
    const cy = size / 2;
    const r = 46;

    // Soft atmospheric night moonbeam halo behind the crescent
    const aura = ctx.createRadialGradient(cx, cy, r * 0.5, cx, cy, size * 0.48);
    aura.addColorStop(0.0, 'rgba(185, 218, 255, 0.28)');
    aura.addColorStop(0.35, 'rgba(140, 185, 245, 0.11)');
    aura.addColorStop(0.7, 'rgba(95, 145, 220, 0.03)');
    aura.addColorStop(1.0, 'rgba(60, 110, 190, 0.0)');
    ctx.fillStyle = aura;
    ctx.fillRect(0, 0, size, size);

    // Draw razor-sharp waxing crescent on an offscreen layer using destination-out shadow mask
    const moonLayer = document.createElement('canvas');
    moonLayer.width = size;
    moonLayer.height = size;
    const mCtx = moonLayer.getContext('2d')!;

    // Lit lunar disc with subtle warm-silver shading & faint maria patches
    const discGrad = mCtx.createRadialGradient(cx + 12, cy - 10, 4, cx, cy, r);
    discGrad.addColorStop(0.0, '#ffffff');
    discGrad.addColorStop(0.7, '#e8f1ff');
    discGrad.addColorStop(1.0, '#c8dcfa');
    mCtx.fillStyle = discGrad;
    mCtx.beginPath();
    mCtx.arc(cx, cy, r, 0, Math.PI * 2);
    mCtx.fill();

    // Subtle lunar mare texture variation on the lit limb
    mCtx.save();
    mCtx.globalCompositeOperation = 'source-atop';
    const maria: Array<[number, number, number, number]> = [
      [cx + 18, cy - 12, 16, 0.10],
      [cx + 26, cy + 8, 13, 0.09],
      [cx + 10, cy + 22, 12, 0.08],
      [cx + 22, cy - 26, 10, 0.07],
    ];
    for (const [mx, my, mr, ma] of maria) {
      const mg = mCtx.createRadialGradient(mx, my, 1, mx, my, mr);
      mg.addColorStop(0, `rgba(110, 130, 165, ${ma})`);
      mg.addColorStop(1, 'rgba(110, 130, 165, 0)');
      mCtx.fillStyle = mg;
      mCtx.beginPath();
      mCtx.arc(mx, my, mr, 0, Math.PI * 2);
      mCtx.fill();
    }
    mCtx.restore();

    // Carve the unlit shadow side cleanly to form an elegant tilted crescent sliver
    mCtx.globalCompositeOperation = 'destination-out';
    mCtx.beginPath();
    mCtx.arc(cx - 17, cy - 6, r * 0.96, 0, Math.PI * 2);
    mCtx.fill();

    // Subtle earthshine glow on the dark side of the lunar sphere (authentic telescope detail!)
    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, r * 0.98, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(110, 145, 200, 0.065)';
    ctx.fill();
    ctx.restore();

    ctx.drawImage(moonLayer, 0, 0);

    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  // ============================================================================
  // BACKYARD WORLD (Golden Hour / Sunny BBQ / Night Glow)
  // ============================================================================
  private buildBackyardWorld(): void {
    const grassTex = this.assets.textures.grass;
    const plankTex = this.assets.textures.woodPlanks;
    const rockTex = this.assets.textures.rock;

    // 1. Real Photoscanned Poly Haven Lush Summer Lawn with 2-Tap Stochastic Anti-Tiling + ARM Micro-AO + Height Mist!
    const groundMat = new THREE.MeshStandardMaterial({
      color: 0x72ad58,
      map: grassTex.map,
      normalMap: grassTex.normalMap,
      normalScale: new THREE.Vector2(1.1, 1.1),
      roughnessMap: grassTex.roughnessMap,
      aoMap: grassTex.aoMap,
      aoMapIntensity: 0.45,
      roughness: 0.94,
      metalness: 0.0,
    });
    groundMat.onBeforeCompile = (shader) => {
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vWorldPos;')
        .replace('#include <worldpos_vertex>', '#include <worldpos_vertex>\nvWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;');
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vWorldPos;')
        .replace(
          '#include <map_fragment>',
          /* glsl */ `
          #ifdef USE_MAP
            mat2 lawnRot = mat2(0.7986, -0.6018, 0.6018, 0.7986);
            vec2 lawnUvB = lawnRot * (vMapUv * 0.73) + vec2(0.37, 0.61);
            float lawnTileMix = smoothstep(0.24, 0.76, sin(vWorldPos.x * 0.42 + cos(vWorldPos.z * 0.37)) * 0.5 + 0.5);
            vec4 sampledDiffuseColor = mix(texture2D(map, vMapUv), texture2D(map, lawnUvB), lawnTileMix * 0.48);
            diffuseColor *= sampledDiffuseColor;
          #endif
          `,
        )
        .replace(
          '#include <color_fragment>',
          /* glsl */ `
          #include <color_fragment>
          float patch1 = sin(vWorldPos.x * 0.27) * cos(vWorldPos.z * 0.31) * 0.5 + 0.5;
          float patch2 = sin(vWorldPos.x * 0.63 + vWorldPos.z * 0.49) * 0.5 + 0.5;
          float lawnVar = mix(0.84, 1.14, patch1 * 0.65 + patch2 * 0.35);
          diffuseColor.rgb *= vec3(lawnVar * 0.92, lawnVar * 1.08, lawnVar * 0.88);
          `,
        );
      this.injectOutdoorAtmosphereFog(shader);
    };

    const groundMesh = new THREE.Mesh(new THREE.CircleGeometry(46, 56), groundMat);
    groundMesh.rotation.x = -Math.PI / 2;
    groundMesh.receiveShadow = true;
    this.backyardGroup.add(groundMesh);

    // Subtle trampled play-lane dirt/scuff footwork decals behind both outdoor HolyBoards
    const scuffMat = new THREE.MeshBasicMaterial({
      map: this.createPlayLaneScuffTexture(),
      transparent: true,
      opacity: 0.72,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
    });
    for (const laneZ of [SOUTH_BOARD_Z + 0.62, NORTH_BOARD_Z - 0.62]) {
      const scuff = new THREE.Mesh(new THREE.PlaneGeometry(1.48, 1.15), scuffMat);
      scuff.rotation.x = -Math.PI / 2;
      scuff.position.set(0, 0.004, laneZ);
      this.backyardGroup.add(scuff);
    }

    // 2. Lush Clustered 3-Blade Curved Grass Tufts (5,600 tufts = 16,800 natural leaning blades with root AO!)
    const tuftCount = 5600;
    const tuftGeo = this.createGrassTuftGeometry();
    const tuftMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness: 0.8,
      metalness: 0.0,
      side: THREE.DoubleSide,
    });
    tuftMat.onBeforeCompile = (shader) => {
      shader.uniforms.uWindTime = this.grassUniformTime;
      shader.vertexShader =
        `uniform float uWindTime;\nvarying float vBladeH;\n` +
        shader.vertexShader.replace(
          '#include <begin_vertex>',
          /* glsl */ `
          #include <begin_vertex>
          vBladeH = clamp(position.y / 0.125, 0.0, 1.0);
          #ifdef USE_INSTANCING
            vec4 instWorld = instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0);
          #else
            vec4 instWorld = vec4(0.0, 0.0, 0.0, 1.0);
          #endif
          float gust = sin(uWindTime * 1.85 + instWorld.x * 0.68 + instWorld.z * 0.52) * 0.032
                     + sin(uWindTime * 3.4 + instWorld.z * 1.3) * 0.011;
          transformed.x += gust * vBladeH * vBladeH;
          transformed.z += gust * 0.55 * vBladeH * vBladeH;
          `,
        );
      shader.fragmentShader =
        `varying float vBladeH;\n` +
        shader.fragmentShader.replace(
          '#include <color_fragment>',
          /* glsl */ `
          #include <color_fragment>
          // Root-to-tip ambient occlusion so grass melts naturally into the lawn soil!
          float ao = mix(0.42, 1.15, smoothstep(0.0, 0.85, vBladeH));
          diffuseColor.rgb *= ao;
          `,
        );
    };

    const grassInst = new THREE.InstancedMesh(tuftGeo, tuftMat, tuftCount);
    grassInst.receiveShadow = true;

    const dummy = new THREE.Object3D();
    const color = new THREE.Color();
    let seed = 104729;
    const rand = () => {
      seed = (seed * 16807) % 2147483647;
      return (seed - 1) / 2147483646;
    };

    for (let i = 0; i < tuftCount; i++) {
      const radius = Math.pow(rand(), 0.72) * 11.2;
      const angle = rand() * Math.PI * 2;
      const x = Math.cos(angle) * radius;
      const z = Math.sin(angle) * radius;

      const inSouthBoard =
        Math.abs(x) < BOARD_WIDTH * 0.56 && Math.abs(z - SOUTH_BOARD_Z) < BOARD_LENGTH * 0.54;
      const inNorthBoard =
        Math.abs(x) < BOARD_WIDTH * 0.56 && Math.abs(z - NORTH_BOARD_Z) < BOARD_LENGTH * 0.54;
      const inPatioDeck =
        Math.abs(x + 3.72) < 1.56 && Math.abs(z + 2.85) < 1.38;
      const inBbqPad = Math.hypot(x + 1.12, z + 4.58) < 0.78;

      const underBoard = inSouthBoard || inNorthBoard || inPatioDeck || inBbqPad;
      const scaleY = underBoard ? 0.18 + rand() * 0.08 : 0.42 + rand() * 0.48;
      const scaleXZ = 1.05 + rand() * 0.75;

      dummy.position.set(x, 0, z);
      dummy.rotation.set((rand() - 0.5) * 0.34, rand() * Math.PI * 2, (rand() - 0.5) * 0.34);
      dummy.scale.set(scaleXZ, scaleY, scaleXZ);
      dummy.updateMatrix();
      grassInst.setMatrixAt(i, dummy.matrix);

      color.setHSL(0.25 + (rand() - 0.5) * 0.04, 0.46 + rand() * 0.14, 0.22 + rand() * 0.11);
      grassInst.setColorAt(i, color);
    }
    grassInst.instanceMatrix.needsUpdate = true;
    if (grassInst.instanceColor) grassInst.instanceColor.needsUpdate = true;
    this.backyardGroup.add(grassInst);

    // 3. Weathered Cedar Privacy Fence with Individual Posts, Top Rails & Poly Haven Wood PBR!
    const fenceMat = new THREE.MeshStandardMaterial({
      map: plankTex.map,
      normalMap: plankTex.normalMap,
      normalScale: new THREE.Vector2(1.0, 1.0),
      roughnessMap: plankTex.roughnessMap,
      roughness: 0.88,
    });
    const postMat = new THREE.MeshStandardMaterial({
      color: 0x6b4e38,
      map: plankTex.map,
      roughness: 0.9,
    });
    const fenceSize = 10.6;
    const fenceH = 2.05;

    const addFenceRun = (x1: number, z1: number, x2: number, z2: number) => {
      const dx = x2 - x1;
      const dz = z2 - z1;
      const len = Math.hypot(dx, dz);
      const rotY = -Math.atan2(dz, dx);
      const midX = (x1 + x2) / 2;
      const midZ = (z1 + z2) / 2;

      const panel = new THREE.Mesh(new THREE.BoxGeometry(len, fenceH, 0.06), fenceMat);
      panel.position.set(midX, fenceH / 2, midZ);
      panel.rotation.y = rotY;
      panel.castShadow = true;
      panel.receiveShadow = true;
      this.backyardGroup.add(panel);

      // Top cap rail + horizontal stringers
      const cap = new THREE.Mesh(new THREE.BoxGeometry(len, 0.055, 0.12), postMat);
      cap.position.set(midX, fenceH + 0.02, midZ);
      cap.rotation.y = rotY;
      cap.castShadow = true;
      this.backyardGroup.add(cap);

      const steps = Math.max(2, Math.round(len / 2.65));
      for (let i = 0; i <= steps; i++) {
        const t = i / steps;
        const px = x1 + dx * t;
        const pz = z1 + dz * t;
        const post = new THREE.Mesh(new THREE.BoxGeometry(0.13, fenceH + 0.12, 0.13), postMat);
        post.position.set(px, (fenceH + 0.12) / 2, pz);
        post.castShadow = true;
        this.backyardGroup.add(post);
      }
    };

    addFenceRun(-fenceSize, -fenceSize, fenceSize, -fenceSize);
    addFenceRun(fenceSize, -fenceSize, fenceSize, fenceSize);
    addFenceRun(fenceSize, fenceSize, -fenceSize, fenceSize);
    addFenceRun(-fenceSize, fenceSize, -fenceSize, -fenceSize);

    // 4. REAL Branching PBR Instanced Backyard Trees & Bushes (@dgreenheck/ez-tree -> MeshStandardMaterial + GPU InstancedMesh!)
    const oakA = this.createEzTreeArchetype('Oak Medium', 8.5, 1024);
    const ashA = this.createEzTreeArchetype('Ash Medium', 7.8, 2048);
    const bushA = this.createEzTreeArchetype('Bush 1', 2.2, 3072);

    const oakPlacements: TreePlacement[] = [];
    const ashPlacements: TreePlacement[] = [];
    const bushPlacements: TreePlacement[] = [];

    const treeSpots: Array<[number, number, number, 'oak' | 'ash' | 'bush', number]> = [
      [-9.5, -12.2, 1.1, 'oak', 0.4],
      [-2.2, -13.0, 1.0, 'ash', 1.7],
      [6.4, -12.6, 1.15, 'oak', 2.8],
      [12.8, -6.5, 1.05, 'ash', 0.9],
      [12.8, 3.8, 1.1, 'oak', 4.1],
      [-12.8, -4.0, 1.1, 'ash', 5.2],
      [-12.4, 5.2, 1.05, 'oak', 1.3],
      [-4.8, 12.8, 1.05, 'oak', 3.4],
      [5.8, 12.6, 1.0, 'ash', 2.1],
      // Cozy backyard corner shrubs inside the fence
      [-8.8, -8.8, 1.0, 'bush', 0.5],
      [8.6, -8.6, 1.15, 'bush', 2.2],
      [-8.8, 8.6, 1.0, 'bush', 3.8],
    ];
    for (const [tx, tz, sc, kind, ry] of treeSpots) {
      const target = kind === 'oak' ? oakPlacements : kind === 'ash' ? ashPlacements : bushPlacements;
      target.push({ x: tx, y: 0, z: tz, scale: sc, rotY: ry });
      this.addContactShadow(this.backyardGroup, tx, 0, tz, kind === 'bush' ? 2.4 : 4.2, kind === 'bush' ? 2.4 : 4.2, 0.42);
    }
    this.addInstancedTrees(this.backyardGroup, oakA, oakPlacements, true);
    this.addInstancedTrees(this.backyardGroup, ashA, ashPlacements, true);
    this.addInstancedTrees(this.backyardGroup, bushA, bushPlacements, true);

    // 5. Overhead Patio String Lights (wooden posts + catenary wires + HDR glowing Edison bulbs!)
    const poleMat = new THREE.MeshStandardMaterial({ color: 0x3b2a1e, map: plankTex.map, roughness: 0.85 });
    const wireMat = new THREE.MeshBasicMaterial({ color: 0x16181c });
    this.stringBulbMat = new THREE.MeshStandardMaterial({
      color: 0xfff3d4,
      emissive: new THREE.Color(0xffaa38),
      emissiveIntensity: 2.2,
      roughness: 0.15,
      toneMapped: false, // drives real AgX selective Bloom halo!
    });

    const poleCoords: Array<[number, number]> = [
      [-5.2, -5.6],
      [5.2, -5.6],
      [5.2, 5.6],
      [-5.2, 5.6],
    ];
    for (const [px, pz] of poleCoords) {
      const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.072, 4.1, 10), poleMat);
      pole.position.set(px, 2.05, pz);
      pole.castShadow = true;
      this.backyardGroup.add(pole);
    }

    const spans: Array<[THREE.Vector3, THREE.Vector3]> = [
      [new THREE.Vector3(-5.2, 3.95, -5.6), new THREE.Vector3(5.2, 3.95, -5.6)],
      [new THREE.Vector3(-5.2, 3.95, 5.6), new THREE.Vector3(5.2, 3.95, 5.6)],
      [new THREE.Vector3(-5.2, 3.95, -5.6), new THREE.Vector3(-5.2, 3.95, 5.6)],
      [new THREE.Vector3(5.2, 3.95, -5.6), new THREE.Vector3(5.2, 3.95, 5.6)],
    ];

    const bulbGeo = new THREE.SphereGeometry(0.044, 10, 10);
    this.stringBulbHaloMat = new THREE.SpriteMaterial({
      map: this.assets.sprites.glowOrb,
      color: 0xffb347,
      transparent: true,
      opacity: 0.65,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      toneMapped: false,
    });
    for (const [pA, pB] of spans) {
      const mid = pA.clone().lerp(pB, 0.5);
      mid.y -= 0.42;
      const curve = new THREE.QuadraticBezierCurve3(pA, mid, pB);
      const cable = new THREE.Mesh(new THREE.TubeGeometry(curve, 22, 0.007, 6, false), wireMat);
      this.backyardGroup.add(cable);

      const bulbsPerSpan = 9;
      for (let i = 1; i < bulbsPerSpan; i++) {
        const pt = curve.getPoint(i / bulbsPerSpan);
        const bulb = new THREE.Mesh(bulbGeo, this.stringBulbMat);
        bulb.position.set(pt.x, pt.y - 0.055, pt.z);
        this.backyardGroup.add(bulb);

        // Warm atmospheric Edison bulb glow halo (active in Night Glow & subtly in Golden Hour!)
        const halo = new THREE.Sprite(this.stringBulbHaloMat);
        halo.position.set(pt.x, pt.y - 0.055, pt.z);
        halo.scale.set(0.32, 0.32, 1);
        this.stringBulbHaloGroup.add(halo);
      }
    }
    this.backyardGroup.add(this.stringBulbHaloGroup);

    for (const lz of [-2.4, 2.4]) {
      const ptLight = new THREE.PointLight(0xffb55a, 0, 13, 1.4);
      ptLight.position.set(0, 3.3, lz);
      this.backyardGroup.add(ptLight);
      this.stringLights.push(ptLight);
    }

    // 6. Blender-Sculpted Backyard Hero Props (Weathered Cedar Patio Deck Pad + Picnic Table, Flagstone BBQ Pad, Kettle BBQ, Red Cooler!)
    // Framed inside portrait Title Orbit & FPV sightlines without ever intruding on court or players!
    const patioDeckGroup = new THREE.Group();
    patioDeckGroup.position.set(-3.72, 0, -2.85);
    patioDeckGroup.rotation.y = 0.28;
    const deckPlankMat = new THREE.MeshStandardMaterial({
      color: 0x9b7a5a,
      map: plankTex.map,
      normalMap: plankTex.normalMap,
      roughnessMap: plankTex.roughnessMap,
      aoMap: plankTex.aoMap,
      aoMapIntensity: 0.5,
      roughness: 0.86,
    });
    const deckRim = new THREE.Mesh(new THREE.BoxGeometry(2.86, 0.048, 2.52), postMat);
    deckRim.position.y = 0.024;
    deckRim.receiveShadow = true;
    patioDeckGroup.add(deckRim);
    for (let i = 0; i < 11; i++) {
      const dp = new THREE.Mesh(new THREE.BoxGeometry(2.74, 0.016, 0.195), deckPlankMat);
      dp.position.set(0, 0.056, -1.06 + i * 0.212);
      dp.receiveShadow = true;
      patioDeckGroup.add(dp);
    }
    this.backyardGroup.add(patioDeckGroup);
    this.addContactShadow(this.backyardGroup, -3.72, 0, -2.85, 3.3, 3.0, 0.42);

    const picnic = this.assets.models.picnicTable.clone(true);
    picnic.position.set(-3.65, 0.064, -2.85);
    picnic.rotation.y = 0.28;
    this.backyardGroup.add(picnic);
    this.addContactShadow(this.backyardGroup, -3.65, 0.064, -2.85, 2.35, 2.35, 0.48);

    // Flagstone paver pad cleanly grounding the Kettle BBQ off the grass
    const bbqPadMat = new THREE.MeshStandardMaterial({
      color: 0x8d8882,
      map: rockTex.map,
      normalMap: rockTex.normalMap,
      roughnessMap: rockTex.roughnessMap,
      aoMap: rockTex.aoMap,
      aoMapIntensity: 0.45,
      roughness: 0.9,
    });
    const bbqPad = new THREE.Mesh(new THREE.CylinderGeometry(0.68, 0.72, 0.024, 8), bbqPadMat);
    bbqPad.position.set(-1.12, 0.012, -4.58);
    bbqPad.rotation.y = 0.32;
    bbqPad.receiveShadow = true;
    this.backyardGroup.add(bbqPad);

    const bbq = this.assets.models.kettleBbq.clone(true);
    bbq.position.set(-1.12, 0.024, -4.58);
    bbq.rotation.y = 0.65;
    this.backyardGroup.add(bbq);
    this.addContactShadow(this.backyardGroup, -1.12, 0.024, -4.58, 0.92, 0.92, 0.54);

    // Realistic animated 4x4 flipbook charcoal BBQ smoke curling up against the fence & summer sky!
    this.spawnSmokeEmitter(
      this.backyardGroup,
      new THREE.Vector3(-1.08, 1.08, -4.56),
      this.bbqSmokeParticles,
      11,
      0.28,
      1.35,
      0.34,
      0.42,
      0.0,
    );

    const cooler = this.assets.models.cooler.clone(true);
    cooler.position.set(-2.75, 0, 0.45);
    cooler.rotation.y = 0.42;
    this.backyardGroup.add(cooler);
    this.addContactShadow(this.backyardGroup, -2.75, 0, 0.45, 0.95, 0.65, 0.52);

    // 6b. Crisp Vivid-Blue Summer Sky Atmosphere Overlay for Sunny BBQ (infuses vibrant azure down to the fence horizon!)
    const sunnySkyMat = new THREE.ShaderMaterial({
      uniforms: {
        uTime: this.sunnySkyTime,
      },
      vertexShader: /* glsl */ `
        varying vec3 vWorldDir;
        void main() {
          vWorldDir = normalize(position);
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform float uTime;
        varying vec3 vWorldDir;

        float hash21(vec2 p) {
          p = fract(p * vec2(123.34, 456.21));
          p += dot(p, p + 45.32);
          return fract(p.x * p.y);
        }

        float valueNoise(vec2 p) {
          vec2 i = floor(p);
          vec2 f = fract(p);
          vec2 u = f * f * (3.0 - 2.0 * f);
          return mix(
            mix(hash21(i), hash21(i + vec2(1.0, 0.0)), u.x),
            mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), u.x),
            u.y
          );
        }

        float fbm(vec2 p) {
          float v = 0.0;
          float a = 0.5;
          for (int i = 0; i < 3; i++) {
            v += a * valueNoise(p);
            p = p * 2.05 + vec2(17.3, 9.2);
            a *= 0.5;
          }
          return v;
        }

        void main() {
          vec3 dir = normalize(vWorldDir);
          float elev = dir.y;
          if (elev < -0.02) discard;

          // Rich bright summer azure gradient (eliminates horizon silver-grey washout above cedar fence!)
          float hT = clamp(elev, 0.0, 1.0);
          vec3 horizonAzure = vec3(0.20, 0.58, 0.98);
          vec3 midAzure = vec3(0.07, 0.36, 0.88);
          vec3 zenithCobalt = vec3(0.03, 0.18, 0.62);
          vec3 skyCol = mix(horizonAzure, midAzure, smoothstep(0.0, 0.28, hT));
          skyCol = mix(skyCol, zenithCobalt, smoothstep(0.24, 0.78, hT));

          // Subtle fair-weather drifting high summer cirrus/cumulus wisps above elev +10 deg
          vec2 cloudUv = dir.xz / (elev + 0.24) * 0.72 + vec2(uTime * 0.0045, uTime * 0.002);
          float cNoise = fbm(cloudUv * 1.45);
          float cloudMask = smoothstep(0.57, 0.78, cNoise) * smoothstep(0.09, 0.22, elev) * (1.0 - smoothstep(0.55, 0.90, elev));
          vec3 finalCol = mix(skyCol, vec3(0.95, 0.97, 1.0), cloudMask * 0.72);

          // Blend smoothly over the real photographic Poly Haven qwantani_noon_puresky HDRI
          float baseAlpha = mix(0.52, 0.24, smoothstep(0.04, 0.42, hT)) * smoothstep(-0.01, 0.04, elev);
          float alpha = clamp(baseAlpha + cloudMask * 0.36, 0.0, 0.78);
          gl_FragColor = vec4(finalCol, alpha);
        }
      `,
      side: THREE.BackSide,
      transparent: true,
      depthWrite: false,
      fog: false,
    });
    this.sunnySkyDome = new THREE.Mesh(new THREE.SphereGeometry(74, 32, 20), sunnySkyMat);
    // Keep default renderOrder (0) so opaque ground, fence & trees render first and reject sky pixels via Early-Z!
    this.backyardGroup.add(this.sunnySkyDome);

    // 7. Soft Round Glowing Night Fireflies & Sunlit Pollen Dust (using soft radial glowOrb sprite!)
    const fireflyCount = 75;
    this.fireflyBasePositions = new Float32Array(fireflyCount * 3);
    const ffPos = new Float32Array(fireflyCount * 3);
    for (let i = 0; i < fireflyCount; i++) {
      const fx = (Math.random() - 0.5) * 14;
      const fy = 0.35 + Math.random() * 2.8;
      const fz = (Math.random() - 0.5) * 14;
      this.fireflyBasePositions[i * 3] = fx;
      this.fireflyBasePositions[i * 3 + 1] = fy;
      this.fireflyBasePositions[i * 3 + 2] = fz;
      ffPos[i * 3] = fx;
      ffPos[i * 3 + 1] = fy;
      ffPos[i * 3 + 2] = fz;
    }
    const ffGeo = new THREE.BufferGeometry();
    ffGeo.setAttribute('position', new THREE.BufferAttribute(ffPos, 3));
    const ffMat = new THREE.PointsMaterial({
      map: this.assets.sprites.glowOrb,
      color: 0xd9ff66,
      size: 0.22,
      transparent: true,
      opacity: 0.92,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      toneMapped: false,
    });
    this.firefliesPoints = new THREE.Points(ffGeo, ffMat);
    this.backyardGroup.add(this.firefliesPoints);

    const dustGeo = ffGeo.clone();
    const dustMat = new THREE.PointsMaterial({
      map: this.assets.sprites.glowOrb,
      color: 0xffe4a8,
      size: 0.085,
      transparent: true,
      opacity: 0.36,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    this.goldenDustPoints = new THREE.Points(dustGeo, dustMat);
    this.backyardGroup.add(this.goldenDustPoints);

    // Crisp multi-tier starry night sky + subtle luminous waxing crescent moon (visible in Night Glow!)
    const starTex = this.createStarPointTexture();
    const starPalette = [
      new THREE.Color(0xd8ecff),
      new THREE.Color(0xffffff),
      new THREE.Color(0xb8d8ff),
      new THREE.Color(0xfff1d6),
    ];
    let sSeed = 77319;
    const sRand = () => {
      sSeed = (sSeed * 16807) % 2147483647;
      return (sSeed - 1) / 2147483646;
    };

    // Layer 1: 680 fine razor-sharp diamond-pinpoint background stars right down to the treeline!
    const fineCount = 680;
    const finePos = new Float32Array(fineCount * 3);
    const fineCol = new Float32Array(fineCount * 3);
    for (let i = 0; i < fineCount; i++) {
      const theta = sRand() * Math.PI * 2;
      const phi = 0.065 + Math.pow(sRand(), 0.78) * (Math.PI * 0.42);
      const r = 68;
      finePos[i * 3] = Math.cos(theta) * Math.cos(phi) * r;
      finePos[i * 3 + 1] = Math.sin(phi) * r;
      finePos[i * 3 + 2] = Math.sin(theta) * Math.cos(phi) * r;

      const base = starPalette[i % starPalette.length];
      const bright = 0.55 + sRand() * 0.65;
      fineCol[i * 3] = base.r * bright;
      fineCol[i * 3 + 1] = base.g * bright;
      fineCol[i * 3 + 2] = base.b * bright;
    }
    const fineStarGeo = new THREE.BufferGeometry();
    fineStarGeo.setAttribute('position', new THREE.BufferAttribute(finePos, 3));
    fineStarGeo.setAttribute('color', new THREE.BufferAttribute(fineCol, 3));
    const fineStars = new THREE.Points(
      fineStarGeo,
      new THREE.PointsMaterial({
        map: starTex,
        size: 0.62,
        vertexColors: true,
        transparent: true,
        opacity: 0.96,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        fog: false,
        toneMapped: false,
      }),
    );
    this.nightSkyGroup.add(fineStars);

    // Layer 2: 95 brighter gently twinkling hero stars!
    const heroCount = 95;
    const heroPos = new Float32Array(heroCount * 3);
    const heroCol = new Float32Array(heroCount * 3);
    this.heroStarBaseColors = new Float32Array(heroCount * 3);
    for (let i = 0; i < heroCount; i++) {
      const theta = sRand() * Math.PI * 2;
      const phi = 0.08 + Math.pow(sRand(), 0.85) * (Math.PI * 0.36);
      const r = 66.5;
      heroPos[i * 3] = Math.cos(theta) * Math.cos(phi) * r;
      heroPos[i * 3 + 1] = Math.sin(phi) * r;
      heroPos[i * 3 + 2] = Math.sin(theta) * Math.cos(phi) * r;

      const base = starPalette[i % starPalette.length];
      const bright = 1.05 + sRand() * 0.45;
      this.heroStarBaseColors[i * 3] = base.r * bright;
      this.heroStarBaseColors[i * 3 + 1] = base.g * bright;
      this.heroStarBaseColors[i * 3 + 2] = base.b * bright;
      heroCol[i * 3] = this.heroStarBaseColors[i * 3];
      heroCol[i * 3 + 1] = this.heroStarBaseColors[i * 3 + 1];
      heroCol[i * 3 + 2] = this.heroStarBaseColors[i * 3 + 2];
    }
    const heroStarGeo = new THREE.BufferGeometry();
    heroStarGeo.setAttribute('position', new THREE.BufferAttribute(heroPos, 3));
    heroStarGeo.setAttribute('color', new THREE.BufferAttribute(heroCol, 3));
    this.heroStarsPoints = new THREE.Points(
      heroStarGeo,
      new THREE.PointsMaterial({
        map: starTex,
        size: 1.18,
        vertexColors: true,
        transparent: true,
        opacity: 1.0,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        fog: false,
        toneMapped: false,
      }),
    );
    this.nightSkyGroup.add(this.heroStarsPoints);

    // Subtle luminous waxing crescent moon positioned in the open starry sky gap above the north fence!
    const moonMat = new THREE.SpriteMaterial({
      map: this.createCrescentMoonTexture(),
      color: new THREE.Color(1.32, 1.40, 1.56), // subtle HDR pop for ethereal moonlight halo under AgX Bloom!
      transparent: true,
      opacity: 0.98,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      fog: false,
      toneMapped: false,
    });
    const crescentMoon = new THREE.Sprite(moonMat);
    crescentMoon.position.set(6.4, 8.2, -64.5);
    crescentMoon.scale.set(4.0, 4.0, 1);
    this.nightSkyGroup.add(crescentMoon);

    this.backyardGroup.add(this.nightSkyGroup);
  }

  /** Builds a realistic 3-blade curved tapered grass tuft (looks 3x lusher per instance!). */
  private createGrassTuftGeometry(): THREE.BufferGeometry {
    const positions: number[] = [];
    const indices: number[] = [];
    const blades = [
      { ox: 0, oz: 0, rot: 0, h: 0.125, bend: 0.022 },
      { ox: 0.016, oz: 0.008, rot: 2.1, h: 0.105, bend: 0.026 },
      { ox: -0.014, oz: 0.01, rot: 4.2, h: 0.115, bend: 0.024 },
    ];

    let vOff = 0;
    for (const b of blades) {
      const c = Math.cos(b.rot);
      const s = Math.sin(b.rot);
      const pushV = (lx: number, ly: number, lz: number) => {
        positions.push(b.ox + lx * c - lz * s, ly, b.oz + lx * s + lz * c);
      };
      pushV(-0.011, 0, 0);
      pushV(0.011, 0, 0);
      pushV(0.006, b.h * 0.55, b.bend * 0.4);
      pushV(-0.006, b.h * 0.55, b.bend * 0.4);
      pushV(0, b.h, b.bend);

      indices.push(vOff, vOff + 1, vOff + 2, vOff, vOff + 2, vOff + 3, vOff + 3, vOff + 2, vOff + 4);
      vOff += 5;
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geo.setIndex(indices);
    geo.computeVertexNormals();
    return geo;
  }

  // ============================================================================
  // COTTAGE LAKESIDE BEACH + PLANAR REFLECTIVE LAKE + ROARING BONFIRE!
  // ============================================================================
  private buildCottageWorld(): void {
    const sandTex = this.assets.textures.sand;
    const plankTex = this.assets.textures.woodPlanks;
    const rockTex = this.assets.textures.rock;

    // 1. Sculpted Beach Peninsula + Distant Pine-Covered Mossy-Granite Across-The-Lake Shoreline Ridge!
    const beachGeo = new THREE.PlaneGeometry(84, 84, 128, 128);
    beachGeo.rotateX(-Math.PI / 2);
    const pos = beachGeo.getAttribute('position');
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i);
      const z = pos.getZ(i);
      pos.setY(i, getCottageTerrainHeight(x, z));
    }
    beachGeo.computeVertexNormals();

    // Real Poly Haven Beach Sand -> Height-Blended Pine-Needle Forest Floor + Multi-Layer Normal Maps + Wave-Synced Wet Shoreline + Shallow Caustics!
    const sandMat = new THREE.MeshStandardMaterial({
      map: sandTex.map,
      normalMap: sandTex.normalMap,
      normalScale: new THREE.Vector2(0.95, 0.95),
      roughnessMap: sandTex.roughnessMap,
      aoMap: sandTex.aoMap,
      aoMapIntensity: 0.4,
      roughness: 0.92,
      metalness: 0.02,
    });
    const rockMapTex = rockTex.map ?? sandTex.map;
    const forestMapTex = this.assets.textures.grass.map ?? sandTex.map;
    const barkMapTex = this.assets.textures.bark.map ?? rockMapTex;
    const rockNormTex = rockTex.normalMap ?? sandTex.normalMap;
    const barkNormTex = this.assets.textures.bark.normalMap ?? rockNormTex;
    sandMat.onBeforeCompile = (shader) => {
      shader.uniforms.uFarRockMap = { value: rockMapTex };
      shader.uniforms.uFarForestMap = { value: forestMapTex };
      shader.uniforms.uPineDuffMap = { value: barkMapTex };
      shader.uniforms.uRockNormalMap = { value: rockNormTex };
      shader.uniforms.uBarkNormalMap = { value: barkNormTex };
      shader.uniforms.uTime = this.grassUniformTime;
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vWorldPos;')
        .replace('#include <worldpos_vertex>', '#include <worldpos_vertex>\nvWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;');
      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <common>',
          '#include <common>\nuniform sampler2D uFarRockMap;\nuniform sampler2D uFarForestMap;\nuniform sampler2D uPineDuffMap;\nuniform sampler2D uRockNormalMap;\nuniform sampler2D uBarkNormalMap;\nuniform float uTime;\nvarying vec3 vWorldPos;',
        )
        .replace(
          '#include <map_fragment>',
          /* glsl */ `
          #ifdef USE_MAP
            // 2-tap rotated stochastic anti-tiling erases visible sand grid repetition across the beach!
            mat2 sandRot = mat2(0.7986, -0.6018, 0.6018, 0.7986);
            vec2 sandUvB = sandRot * (vMapUv * 0.71) + vec2(0.29, 0.53);
            float sandTileW = smoothstep(0.22, 0.78, sin(vWorldPos.x * 0.38 + cos(vWorldPos.z * 0.33)) * 0.5 + 0.5);
            vec4 sampledDiffuseColor = mix(texture2D(map, vMapUv), texture2D(map, sandUvB), sandTileW * 0.46);
            diffuseColor *= sampledDiffuseColor;
          #endif
          `,
        )
        .replace(
          '#include <color_fragment>',
          /* glsl */ `
          #include <color_fragment>
          // Wave-synced wet dark shoreline wash zone right along lake waterline (-0.14m -> +0.26m)!
          float aboveWater = vWorldPos.y - (${WATER_LEVEL.toFixed(3)});
          float waveWash = sin(uTime * 1.45 + vWorldPos.x * 0.85 + vWorldPos.z * 0.65) * 0.032;
          float wetBand = 1.0 - smoothstep(-0.04, 0.24 + waveWash, aboveWater);

          // Organic shoreline edge noise so sand-to-forest transitions curve like a real Muskoka cove!
          float edgeWobble = sin(vWorldPos.z * 0.46 + 0.7) * 0.52
                           + cos(vWorldPos.z * 1.12 - vWorldPos.x * 0.34) * 0.26
                           + sin(vWorldPos.x * 0.58 + vWorldPos.z * 0.31) * 0.28;
          float southWobble = sin(vWorldPos.x * 0.44 + 1.1) * 0.56
                            + cos(vWorldPos.x * 0.92 - vWorldPos.z * 0.28) * 0.26;

          // Smooth golden beach sand -> pine-needle duff -> mossy boreal forest floor on cottage bluff & south woods
          float bluffMask = smoothstep(-3.15, -5.05, vWorldPos.x + edgeWobble * 0.55);
          float southMask = smoothstep(5.85, 8.10, vWorldPos.z + southWobble * 0.55);
          float dryGround = smoothstep(-0.04, 0.16, aboveWater);
          float rawNearForest = max(bluffMask, southMask) * dryGround;

          // Distant Canadian Shield shoreline across the lake (z < -13.5 || x > 13.5)
          float rawFarIsland = smoothstep(12.2, 15.2, max(vWorldPos.x, -vWorldPos.z));

          float hNearForest = 0.0;
          float hFarIsland = 0.0;

          if (rawNearForest > 0.001 || rawFarIsland > 0.001) {
            vec2 rockUv = vWorldPos.xz * 0.22;
            vec2 forestUv = vWorldPos.xz * 0.17;
            vec2 duffUv = vWorldPos.xz * 0.34;
            vec3 rockSample = texture2D(uFarRockMap, rockUv).rgb;
            vec3 forestSample = texture2D(uFarForestMap, forestUv).rgb;
            vec3 duffSample = texture2D(uPineDuffMap, duffUv).rgb;

            // Height-sharpened layer masks so pine needles & mossy granite settle into micro-crevices organically!
            float sandH = dot(diffuseColor.rgb, vec3(0.35, 0.45, 0.20));
            float duffH = dot(duffSample, vec3(0.4, 0.4, 0.2));
            float rockH = dot(rockSample, vec3(0.35, 0.45, 0.2));
            hNearForest = clamp(smoothstep(-0.18, 0.18, (rawNearForest - 0.46) + (duffH - sandH) * 0.32), 0.0, 1.0);
            hFarIsland = clamp(smoothstep(-0.16, 0.16, (rawFarIsland - 0.48) + (rockH - sandH) * 0.26), 0.0, 1.0);

            // Rich dark fallen pine-needle humus + boreal woodland moss patches (deep linear RGB!)
            float mossPatch = clamp(
              (sin(vWorldPos.x * 0.52 + cos(vWorldPos.z * 0.47)) * 0.5 + 0.5) * 0.65 +
              (cos(vWorldPos.x * 1.18 - vWorldPos.z * 0.86) * 0.5 + 0.5) * 0.35,
              0.0,
              1.0
            );
            float duffCrevice = 0.74 + 0.34 * (sin(vWorldPos.x * 0.78 + vWorldPos.z * 0.62) * 0.5 + 0.5);

            vec3 pineNeedles = mix(duffSample, rockSample, 0.35) * vec3(0.22, 0.145, 0.085) + vec3(0.018, 0.011, 0.006);
            vec3 borealMoss = forestSample * vec3(0.125, 0.225, 0.105) + vec3(0.010, 0.020, 0.009);
            vec3 nearWoodsEarth = mix(pineNeedles, borealMoss, smoothstep(0.28, 0.78, mossPatch) * 0.72) * duffCrevice;

            if (rawNearForest > 0.001) {
              float needleFringe = smoothstep(0.02, 0.42, rawNearForest) * (1.0 - smoothstep(0.48, 0.90, rawNearForest));
              vec3 sandWithNeedles = mix(diffuseColor.rgb, pineNeedles * 1.35, needleFringe * 0.58);
              diffuseColor.rgb = mix(sandWithNeedles, nearWoodsEarth, hNearForest);
            }

            if (rawFarIsland > 0.001) {
              float farMossMask = clamp(
                smoothstep(0.16, 1.15, aboveWater) * 0.58 + mossPatch * 0.46,
                0.0,
                1.0
              );
              vec3 darkGranite = rockSample * vec3(0.20, 0.21, 0.20) + vec3(0.014, 0.016, 0.015);
              vec3 darkBoreal = mix(pineNeedles * 0.92, borealMoss * 0.95, 0.58);
              vec3 farEarth = mix(darkGranite, darkBoreal, farMossMask) * duffCrevice;
              diffuseColor.rgb = mix(diffuseColor.rgb, farEarth, hFarIsland);
            }
          }

          diffuseColor.rgb *= mix(1.0, 0.46, wetBand * (1.0 - hNearForest * 0.65));

          // Gentle dual-sine refracted water caustics shimmering on shallow submerged shoreline sand!
          float subMask = smoothstep(0.03, -0.05, aboveWater) * smoothstep(-0.78, -0.10, aboveWater);
          if (subMask > 0.001) {
            vec2 cUv = vWorldPos.xz * 2.55;
            float c1 = sin(cUv.x + uTime * 1.32 + sin(cUv.y * 1.18 - uTime * 0.88));
            float c2 = cos(cUv.y * 1.12 - uTime * 1.12 + cos(cUv.x * 1.28 + uTime * 0.76));
            float caust = pow(clamp((c1 * c2) * 0.5 + 0.5, 0.0, 1.0), 2.8);
            diffuseColor.rgb += vec3(0.26, 0.20, 0.13) * caust * subMask * 0.62;
          }

          // Subtle macro beach variation to avoid tiling
          float duneVar = sin(vWorldPos.x * 0.35 + vWorldPos.z * 0.25) * 0.06;
          diffuseColor.rgb *= (1.0 + duneVar);
          `,
        )
        .replace(
          '#include <roughnessmap_fragment>',
          /* glsl */ `
          #include <roughnessmap_fragment>
          float earthMatte = max(hFarIsland, hNearForest);
          roughnessFactor = mix(roughnessFactor, 0.96, earthMatte);
          roughnessFactor = mix(roughnessFactor, 0.14, wetBand * (1.0 - earthMatte * 0.62));
          `,
        )
        .replace(
          '#include <normal_fragment_maps>',
          /* glsl */ `
          #ifdef USE_NORMALMAP_TANGENTSPACE
            vec3 sandN = texture2D( normalMap, vNormalMapUv ).xyz * 2.0 - 1.0;
            vec3 blendedN = sandN;
            if (hNearForest > 0.005) {
              vec3 duffN = texture2D( uBarkNormalMap, vWorldPos.xz * 0.34 ).xyz * 2.0 - 1.0;
              blendedN = mix(blendedN, duffN, hNearForest);
            }
            if (hFarIsland > 0.005) {
              vec3 rockN = texture2D( uRockNormalMap, vWorldPos.xz * 0.22 ).xyz * 2.0 - 1.0;
              blendedN = mix(blendedN, rockN, hFarIsland);
            }
            // Water-smoothed wet sand shows sleeker specular reflections
            float wetSmooth = 1.0 - wetBand * 0.45 * (1.0 - max(hNearForest, hFarIsland));
            blendedN.xy *= normalScale * wetSmooth;
            normal = normalize( tbn * normalize(blendedN) );
          #endif
          `,
        );
      this.injectOutdoorAtmosphereFog(shader);
    };

    const beachMesh = new THREE.Mesh(beachGeo, sandMat);
    beachMesh.receiveShadow = true;
    this.cottageGroup.add(beachMesh);

    // Cottage boardwalk flagstone stepping stones leading from cabin porch stairs out toward bonfire & court!
    const stepStoneMat = new THREE.MeshStandardMaterial({
      color: 0x7b7874,
      map: rockTex.map,
      normalMap: rockTex.normalMap,
      roughnessMap: rockTex.roughnessMap,
      aoMap: rockTex.aoMap,
      aoMapIntensity: 0.45,
      roughness: 0.9,
    });
    const stepStoneCoords: Array<[number, number, number, number, number]> = [
      [-6.05, -1.78, 0.56, 0.38, 0.24],
      [-5.25, -2.06, 0.50, 0.36, -0.18],
      [-4.48, -2.38, 0.54, 0.40, 0.35],
      [-3.68, -2.66, 0.48, 0.35, -0.12],
      [-2.88, -2.86, 0.52, 0.36, 0.22],
    ];
    const stepStoneGeo = new THREE.CylinderGeometry(0.5, 0.55, 0.045, 7);
    for (const [sx, sz, sw, sd, srot] of stepStoneCoords) {
      const sy = getCottageTerrainHeight(sx, sz);
      const stone = new THREE.Mesh(stepStoneGeo, stepStoneMat);
      stone.scale.set(sw, 1.0, sd);
      stone.position.set(sx, sy + 0.012, sz);
      stone.rotation.y = srot;
      stone.receiveShadow = true;
      stone.castShadow = false;
      this.cottageGroup.add(stone);
    }

    // 2. ZERO-EXTRA-PASS AAA PLANAR-REFLECTIVE TWILIGHT LAKE WATER
    //    - 128x128 analytical terrain heightmap DataTexture for exact shoreline depth feathering (0 extra passes!)
    //    - 3 gentle shore-damped Gerstner vertex swells
    //    - True 0.02 water Schlick Fresnel + Beer-Lambert shallow-to-deep color absorption
    //    - Animated shoreline swash foam + concentric ripples around canoe & 6 dock pilings + Normal-Map Specular AA!
    const isMobileWater =
      typeof navigator !== 'undefined' && /Mobi|Android|iPhone|iPad/i.test(navigator.userAgent);
    const waterRtSize = isMobileWater ? 512 : 768;
    const cottageHeightMapTex = this.createCottageHeightMapTexture();

    this.lakeWater = new Water(new THREE.PlaneGeometry(78, 78, 44, 44), {
      textureWidth: waterRtSize,
      textureHeight: waterRtSize,
      waterNormals: this.assets.sprites.waterNormals,
      sunDirection: new THREE.Vector3(0.56, 0.13, -0.82).normalize(),
      sunColor: 0xff9438,
      waterColor: 0x091c40,
      distortionScale: 1.85,
      fog: true,
    });
    this.lakeWater.rotation.x = -Math.PI / 2;
    this.lakeWater.position.set(6, WATER_LEVEL, -6);

    const waterMat = this.lakeWater.material;
    // Upgrade Water.js planar reflection texture to HalfFloatType for unclipped HDR sky & fire reflections!
    const mirrorTex = waterMat.uniforms['mirrorSampler']?.value as THREE.Texture | undefined;
    if (mirrorTex) {
      mirrorTex.type = THREE.HalfFloatType;
      mirrorTex.needsUpdate = true;
    }

    waterMat.transparent = true;
    waterMat.depthWrite = false;
    waterMat.uniforms['size'].value = 3.1;
    waterMat.uniforms['uTerrainHeightMap'] = { value: cottageHeightMapTex };
    waterMat.uniforms['uBonfirePos'] = {
      value: new THREE.Vector3(BONFIRE_POS.x, 0.78, BONFIRE_POS.z),
    };
    waterMat.uniforms['uBonfireFlicker'] = this.lakeBonfireFlicker;
    waterMat.uniforms['uHeightFogColor'] = this.outdoorHeightFogColor;
    waterMat.uniforms['uHeightFogDensity'] = this.outdoorHeightFogDensity;
    waterMat.uniforms['uHeightFogMaxY'] = this.outdoorHeightFogMaxY;
    waterMat.uniforms['uMieStrength'] = this.outdoorMieStrength;

    // Gentle shore-damped 3-wave Gerstner swells in vertex shader!
    waterMat.vertexShader = waterMat.vertexShader
      .replace(
        'uniform float time;',
        'uniform float time;\nuniform sampler2D uTerrainHeightMap;',
      )
      .replace(
        /void main\(\)\s*\{[\s\S]*?gl_Position\s*=\s*projectionMatrix\s*\*\s*mvPosition;/,
        /* glsl */ `void main() {
          vec4 wp = modelMatrix * vec4( position, 1.0 );
          vec2 vhUv = clamp( ( wp.xz + 42.0 ) / 84.0, 0.0, 1.0 );
          float vBedY = -1.5 + texture2D( uTerrainHeightMap, vhUv ).r * 2.1;
          float vDepth = max( 0.0, (${WATER_LEVEL.toFixed(3)}) - vBedY );
          float shoreDamp = smoothstep( 0.06, 0.45, vDepth );

          float tG = time * 2.1;
          float p1 = dot( wp.xz, vec2( -0.82, 0.57 ) ) * 0.62 + tG * 1.15;
          float p2 = dot( wp.xz, vec2( -0.42, -0.91 ) ) * 0.95 + tG * 1.42;
          float p3 = dot( wp.xz, vec2( 0.35, 0.94 ) ) * 1.38 + tG * 1.78;
          float dy = ( sin( p1 ) * 0.014 + sin( p2 ) * 0.009 + sin( p3 ) * 0.005 ) * shoreDamp;
          vec2 dxz = ( vec2( -0.82, 0.57 ) * cos( p1 ) * 0.012 + vec2( -0.42, -0.91 ) * cos( p2 ) * 0.007 ) * shoreDamp;
          wp.y += dy;
          wp.xz += dxz;

          worldPosition = wp;
          mirrorCoord = textureMatrix * wp;
          vec4 mvPosition = viewMatrix * wp;
          gl_Position = projectionMatrix * mvPosition;`,
      );

    waterMat.fragmentShader = waterMat.fragmentShader
      .replace(
        'uniform vec3 waterColor;',
        /* glsl */ `
        uniform vec3 waterColor;
        uniform sampler2D uTerrainHeightMap;
        uniform vec3 uBonfirePos;
        uniform float uBonfireFlicker;
        uniform vec3 uHeightFogColor;
        uniform float uHeightFogDensity;
        uniform float uHeightFogMaxY;
        uniform float uMieStrength;

        vec2 concentricRipple( vec2 p, vec2 center, float t, float freq, float decay ) {
          vec2 dVec = p - center;
          float d = length( dVec );
          if ( d > 2.4 || d < 0.04 ) return vec2( 0.0 );
          float wave = cos( d * freq - t * 3.6 ) * exp( -d * decay ) * smoothstep( 0.04, 0.16, d );
          return ( dVec / d ) * wave;
        }
        `,
      )
      .replace(
        'vec3 surfaceNormal = normalize( noise.xzy * vec3( 1.5, 1.0, 1.5 ) );',
        /* glsl */ `
        // Query exact lakebed depth from zero-extra-pass analytical terrain heightmap!
        vec2 hUv = clamp( ( worldPosition.xz + 42.0 ) / 84.0, 0.0, 1.0 );
        float bedY = -1.5 + texture2D( uTerrainHeightMap, hUv ).r * 2.1;
        float waterDepth = max( 0.0, (${WATER_LEVEL.toFixed(3)}) - bedY );

        // Gentle concentric rings radiating from the red cottage canoe & all 6 dock pilings!
        vec2 wpXZ = worldPosition.xz;
        float rt = time * 1.8;
        vec2 ringN = vec2( 0.0 );
        ringN += concentricRipple( wpXZ, vec2( 2.95, -1.65 ), rt, 15.0, 1.75 ) * 0.16;
        ringN += concentricRipple( wpXZ, vec2( 2.30, -4.27 ), rt + 0.4, 20.0, 2.6 ) * 0.10;
        ringN += concentricRipple( wpXZ, vec2( 2.30, -2.83 ), rt + 1.1, 20.0, 2.6 ) * 0.10;
        ringN += concentricRipple( wpXZ, vec2( 3.80, -4.27 ), rt + 1.8, 20.0, 2.6 ) * 0.10;
        ringN += concentricRipple( wpXZ, vec2( 3.80, -2.83 ), rt + 2.5, 20.0, 2.6 ) * 0.10;
        ringN += concentricRipple( wpXZ, vec2( 5.40, -4.27 ), rt + 3.2, 20.0, 2.6 ) * 0.10;
        ringN += concentricRipple( wpXZ, vec2( 5.40, -2.83 ), rt + 3.9, 20.0, 2.6 ) * 0.10;

        vec3 surfaceNormal = normalize( vec3( noise.x * 1.45 + ringN.x, max( 0.25, noise.z ), noise.y * 1.45 + ringN.y ) );

        // Normal-Map Specular Anti-Aliasing (Kaplanyan/Toksvig variance dampening suppresses far-lake glitter!)
        vec3 dNdx = dFdx( surfaceNormal );
        vec3 dNdy = dFdy( surfaceNormal );
        float normVar = clamp( dot( dNdx, dNdx ) + dot( dNdy, dNdy ), 0.0, 1.0 );
        float specAA = 1.0 / ( 1.0 + normVar * 14.0 );
        float aaShiny = mix( 150.0, 34.0, clamp( normVar * 10.0, 0.0, 1.0 ) );
        `,
      )
      .replace(
        'sunLight( surfaceNormal, eyeDirection, 100.0, 2.0, 0.5, diffuseLight, specularLight );',
        /* glsl */ `
        sunLight( surfaceNormal, eyeDirection, aaShiny, 2.55 * specAA, 0.42, diffuseLight, specularLight );
        // Crisp warm twilight sunset sheen + flickering shoreline bonfire glints across lake ripples!
        vec3 sunRefl = normalize( reflect( -sunDirection, surfaceNormal ) );
        float sunBroad = pow( max( 0.0, dot( eyeDirection, sunRefl ) ), 26.0 ) * specAA;
        specularLight += sunBroad * sunColor * 0.34;

        vec3 toFire = uBonfirePos - worldPosition.xyz;
        float fireDist = length( toFire );
        vec3 fireDir = toFire / max( fireDist, 0.001 );
        vec3 fireRefl = normalize( reflect( -fireDir, surfaceNormal ) );
        float fireAtten = 1.0 / ( 1.0 + fireDist * fireDist * 0.042 );
        float fireSpec = pow( max( 0.0, dot( eyeDirection, fireRefl ) ), 48.0 ) * specAA;
        float fireBroad = pow( max( 0.0, dot( eyeDirection, fireRefl ) ), 10.0 );
        vec3 bonfireGlint = vec3( 1.0, 0.48, 0.12 ) * ( fireSpec * 1.9 + fireBroad * 0.24 ) * fireAtten * uBonfireFlicker;
        `,
      )
      .replace(
        'float rf0 = 0.3;',
        'float rf0 = 0.02;',
      )
      .replace(
        'vec3 albedo = mix( ( sunColor * diffuseLight * 0.3 + scatter ) * getShadowMask(), ( vec3( 0.1 ) + reflectionSample * 0.9 + reflectionSample * specularLight ), reflectance);',
        /* glsl */ `
        // Beer-Lambert shallow-to-deep color absorption (clear golden-teal shoreline -> deep twilight indigo lake!)
        vec3 absorption = exp( -waterDepth * vec3( 2.35, 1.05, 0.58 ) );
        float shMask = getShadowMask();
        vec3 shallowBody = vec3( 0.12, 0.18, 0.19 ) * ( 0.65 + 0.35 * shMask ) + sunColor * diffuseLight * 0.16;
        vec3 deepWater = ( sunColor * diffuseLight * 0.18 + scatter * vec3( 0.72, 0.88, 1.38 ) + vec3( 0.008, 0.024, 0.064 ) ) * shMask;
        vec3 waterBody = mix( deepWater, shallowBody, absorption * 0.72 );

        vec3 twilightRefl = reflectionSample * vec3( 0.84, 0.90, 1.08 ) + vec3( 0.010, 0.022, 0.056 );
        vec3 glints = specularLight * ( 0.42 + reflectionSample * 0.65 ) + bonfireGlint;
        vec3 albedo = mix( waterBody, twilightRefl, clamp( reflectance * 0.98 + 0.06, 0.06, 0.96 ) ) + glints;

        // Animated lacy shoreline swash foam bands hugging the sandy cove & boulders (domain-warped for organic curves!)
        float foamWarp = noise.x * 0.055 + sin( wpXZ.x * 0.95 + wpXZ.y * 0.72 ) * 0.028;
        float foamDepth = max( 0.0, waterDepth + foamWarp );
        float swash = sin( foamDepth * 32.0 - time * 3.8 + noise.x * 5.0 + noise.y * 3.8 );
        float swashBreak = smoothstep( -0.35, 0.55, sin( wpXZ.x * 2.1 - wpXZ.y * 1.7 + noise.y * 4.2 ) );
        float swashBand = smoothstep( 0.36, 0.88, swash ) * swashBreak * smoothstep( 0.28, 0.025, foamDepth ) * smoothstep( 0.0, 0.032, waterDepth );
        float lapLine = smoothstep( 0.064, 0.014, foamDepth ) * smoothstep( 0.0, 0.018, waterDepth ) * ( 0.38 + 0.62 * smoothstep( -0.2, 0.8, sin( wpXZ.x * 2.9 + wpXZ.y * 2.4 - time * 3.2 + noise.x * 5.5 ) ) );
        float foamMask = clamp( swashBand * 0.36 + lapLine * 0.32, 0.0, 0.54 );
        vec3 foamColor = vec3( 0.56, 0.54, 0.60 ) + sunColor * 0.18;
        albedo = mix( albedo, foamColor, foamMask );
        `,
      )
      .replace(
        'gl_FragColor = vec4( outgoingLight, alpha );',
        /* glsl */ `
        // Soft shoreline depth-feathered alpha (eliminates hard sand-water intersection seam!)
        float shoreAlpha = smoothstep( 0.0, 0.068, waterDepth );
        float bodyAlpha = mix( shoreAlpha * 0.76, 1.0, smoothstep( 0.05, 0.24, waterDepth ) );
        float finalAlpha = clamp( bodyAlpha + foamMask * 0.38, 0.0, 1.0 ) * alpha;
        gl_FragColor = vec4( outgoingLight, finalAlpha );
        `,
      )
      .replace(
        '#include <fog_fragment>',
        /* glsl */ `
        #include <fog_fragment>
        #ifdef USE_FOG
          float wfDist = length( worldPosition.xyz - cameraPosition );
          float wfHeight = exp( -max( 0.0, worldPosition.y + 0.16 ) * 1.12 ) * smoothstep( uHeightFogMaxY + 1.6, -0.20, worldPosition.y );
          float wfFactor = clamp( 1.0 - exp( -wfDist * uHeightFogDensity * wfHeight ), 0.0, 0.36 );
          vec3 wfRay = normalize( worldPosition.xyz - cameraPosition );
          float wfMie = pow( max( 0.0, dot( wfRay, sunDirection ) ), 6.0 ) * uMieStrength * smoothstep( 5.0, 28.0, wfDist );
          gl_FragColor.rgb = mix( gl_FragColor.rgb, uHeightFogColor + sunColor * wfMie * 0.55, wfFactor );
        #endif
        `,
      );
    waterMat.needsUpdate = true;
    this.cottageGroup.add(this.lakeWater);

    // 3. Weathered Plank Cottage Dock + Glowing Dock Lantern (positioned cleanly inside lakeside sightlines!)
    const dockMat = new THREE.MeshStandardMaterial({
      map: plankTex.map,
      normalMap: plankTex.normalMap,
      roughnessMap: plankTex.roughnessMap,
      roughness: 0.86,
    });
    const pilingMat = new THREE.MeshStandardMaterial({
      color: 0x453224,
      map: this.assets.textures.bark.map,
      roughness: 0.94,
    });
    const dockGroup = new THREE.Group();
    dockGroup.position.set(1.95, 0, -3.55);

    // Individual weathered dock planks extending out over the water (+X)
    for (let i = 0; i < 16; i++) {
      const plank = new THREE.Mesh(new THREE.BoxGeometry(0.22, 0.06, 1.65), dockMat);
      plank.position.set(i * 0.24, 0.18, 0);
      plank.castShadow = true;
      plank.receiveShadow = true;
      dockGroup.add(plank);
    }
    for (const px of [0.35, 1.85, 3.45]) {
      for (const pz of [-0.72, 0.72]) {
        const piling = new THREE.Mesh(new THREE.CylinderGeometry(0.085, 0.095, 1.4, 10), pilingMat);
        piling.position.set(px, -0.15, pz);
        piling.castShadow = true;
        dockGroup.add(piling);
      }
    }
    // Dock lantern post with real selective-bloom glowing glass!
    const lPost = new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.055, 1.25, 10), pilingMat);
    lPost.position.set(3.45, 0.75, 0.72);
    dockGroup.add(lPost);
    const lGlow = new THREE.Mesh(
      new THREE.CylinderGeometry(0.085, 0.075, 0.22, 10),
      new THREE.MeshStandardMaterial({
        color: 0xffe6a6,
        emissive: 0xffa030,
        emissiveIntensity: 3.4,
        toneMapped: false,
      }),
    );
    lGlow.position.set(3.45, 1.44, 0.72);
    dockGroup.add(lGlow);
    this.cottageGroup.add(dockGroup);

    // 4. Blender-Sculpted Classic Red Cottage Canoe bobbing gently right beside the dock in view!
    this.canoeObj = this.assets.models.canoe.clone(true);
    this.canoeObj.position.set(2.95, WATER_LEVEL + 0.02, -1.65);
    this.canoeObj.rotation.y = 0.55;
    this.cottageGroup.add(this.canoeObj);

    // 5. Natural Granite Shoreline Boulders (nudged ~47 cm+ clear of the red canoe's right gunwale!)
    const shoreRockMat = new THREE.MeshStandardMaterial({
      map: rockTex.map,
      normalMap: rockTex.normalMap,
      roughnessMap: rockTex.roughnessMap,
      roughness: 0.9,
    });
    const shoreRocks: Array<[number, number, number]> = [
      [2.48, -0.05, 0.28],
      [2.96, 0.12, 0.2],
      [2.6, 1.9, 0.34],
      [2.95, 2.35, 0.22],
      [1.95, -5.6, 0.36],
      [-0.4, -5.85, 0.32],
    ];
    for (const [rx, rz, rs] of shoreRocks) {
      const ry = getCottageTerrainHeight(rx, rz);
      const rock = new THREE.Mesh(new THREE.IcosahedronGeometry(rs, 2), shoreRockMat);
      rock.scale.set(1.25, 0.62, 1.05);
      rock.position.set(rx, ry + rs * 0.18, rz);
      rock.rotation.set(rx * 0.3, rz, rx * 0.2);
      rock.castShadow = true;
      rock.receiveShadow = true;
      this.cottageGroup.add(rock);
    }

    // Far-shoreline Canadian Shield mossy granite boulders & rocky ledges anchoring the evergreen undergrowth!
    const farRockMat = new THREE.MeshStandardMaterial({
      color: 0x4b544c,
      map: rockTex.map,
      normalMap: rockTex.normalMap,
      roughnessMap: rockTex.roughnessMap,
      roughness: 0.95,
    });
    const farShoreLedges: Array<[number, number, number, number, number]> = [
      [-19.8, -15.8, 1.85, 0.76, 1.25],
      [-16.0, -15.6, 1.75, 0.74, 1.15],
      [-12.2, -15.4, 1.5, 0.72, 1.1],
      [-8.4, -15.2, 1.8, 0.65, 1.2],
      [-4.6, -15.1, 1.6, 0.78, 1.05],
      [-1.1, -15.0, 1.9, 0.68, 1.15],
      [2.5, -15.1, 1.7, 0.74, 1.1],
      [6.1, -15.2, 1.85, 0.7, 1.15],
      [9.8, -15.4, 1.65, 0.72, 1.1],
      [13.4, -15.3, 1.75, 0.76, 1.2],
      [15.3, -11.4, 1.5, 0.7, 1.6],
      [15.4, -6.2, 1.45, 0.72, 1.7],
      [15.2, -0.8, 1.55, 0.68, 1.65],
      [15.4, 5.2, 1.4, 0.74, 1.6],
      [15.3, 10.6, 1.5, 0.7, 1.5],
      [15.4, 15.6, 1.65, 0.72, 1.7],
      [15.3, 20.6, 1.7, 0.75, 1.65],
      [15.5, 25.4, 1.75, 0.74, 1.6],
    ];
    const farRockGeo = new THREE.IcosahedronGeometry(1.0, 2);
    for (const [fx, fz, sx, sy, sz] of farShoreLedges) {
      const fy = getCottageTerrainHeight(fx, fz);
      const ledge = new THREE.Mesh(farRockGeo, farRockMat);
      ledge.scale.set(sx, sy, sz);
      ledge.position.set(fx, fy - sy * 0.15, fz);
      ledge.rotation.set(fx * 0.11, fz * 0.27, fx * 0.08);
      ledge.receiveShadow = true;
      this.cottageGroup.add(ledge);
    }

    // 6. BLENDER-SCULPTED ROARING STONE-RING BONFIRE at BONFIRE_POS (clear of Red opponent in FPV!)
    const firepit = this.assets.models.firepit.clone(true);
    firepit.position.copy(BONFIRE_POS);
    firepit.traverse((obj) => {
      if ((obj as THREE.Mesh).isMesh && obj.name === 'EmberBed') {
        this.emberBedMesh = obj as THREE.Mesh;
        const m = this.emberBedMesh.material as THREE.MeshStandardMaterial;
        m.toneMapped = false;
      }
    });
    this.cottageGroup.add(firepit);
    this.addContactShadow(this.cottageGroup, BONFIRE_POS.x, 0, BONFIRE_POS.z, 2.2, 2.2, 0.62);

    // Layered Volumetric Camera-Facing Flame Tongue Billboards + Wispy Woodsmoke + Soft Round Sparks!
    this.buildVolumetricBonfireFX(BONFIRE_POS);

    // 7. Authentic Blender-Sculpted Muskoka Chairs neatly angled around the roaring bonfire on solid beach sand!
    //    Model front is local -Z (from Blender +Y), so rotY = atan2(-(tx - cx), -(tz - cz)) faces BONFIRE_POS cleanly.
    const chair1X = -2.52;
    const chair1Z = -4.92;
    const chair1 = this.assets.models.muskokaChair.clone(true);
    chair1.position.set(chair1X, 0, chair1Z);
    chair1.rotation.y = Math.atan2(-(BONFIRE_POS.x - chair1X), -(BONFIRE_POS.z - chair1Z));
    this.tintChairWood(chair1, 0x3b769e);
    this.cottageGroup.add(chair1);
    this.addContactShadow(this.cottageGroup, chair1X, 0, chair1Z, 1.18, 1.18, 0.55);

    const chair2X = -2.48;
    const chair2Z = -3.45;
    const chair2 = this.assets.models.muskokaChair.clone(true);
    chair2.position.set(chair2X, 0, chair2Z);
    chair2.rotation.y = Math.atan2(-(BONFIRE_POS.x - chair2X), -(BONFIRE_POS.z - chair2Z));
    this.tintChairWood(chair2, 0xb54032);
    this.cottageGroup.add(chair2);
    this.addContactShadow(this.cottageGroup, chair2X, 0, chair2Z, 1.18, 1.18, 0.55);

    const beachCooler = this.assets.models.cooler.clone(true);
    beachCooler.position.set(-2.45, 0, 1.65);
    beachCooler.rotation.y = 0.55;
    this.cottageGroup.add(beachCooler);
    this.addContactShadow(this.cottageGroup, -2.45, 0, 1.65, 0.95, 0.65, 0.5);

    // 8. BLENDER-SCULPTED TIMBER COTTAGE CABIN (cleanly set on level pad y=0.22 -> embedded flush at y=0.14!)
    const cottage = this.assets.models.cottage.clone(true);
    const cotX = -10.1;
    const cotZ = -1.6;
    cottage.position.set(cotX, 0.14, cotZ);
    cottage.rotation.y = 0.28;
    cottage.traverse((obj) => {
      if ((obj as THREE.Mesh).isMesh) {
        const mat = (obj as THREE.Mesh).material as THREE.MeshStandardMaterial;
        if (mat?.name === 'WindowGlow') {
          mat.toneMapped = false;
          mat.emissiveIntensity = 3.4;
        }
      }
    });
    this.cottageGroup.add(cottage);

    // 9. LUSH UPRIGHT NORTHERN EVERGREEN SHORELINE FOREST + OVERLAPPING EVERGREEN BUSHES
    const pineSm = this.createEzTreeArchetype('Pine Small', 7.4, 4096, (t) => {
      t.options.branch.start[1] = 0.24; // clean upright northern pine silhouette!
      t.options.leaves.size = 1.24;
      t.options.leaves.tint = 0x769c72;
    });
    const pineMd = this.createEzTreeArchetype('Pine Medium', 9.5, 5120, (t) => {
      t.options.branch.start[1] = 0.28;
      t.options.leaves.size = 1.28;
      t.options.leaves.tint = 0x658a64;
    });
    const evergreenBushTall = this.createEzTreeArchetype('Bush 3', 3.4, 6144, (t) => {
      t.options.branch.start[1] = 0.02;
      t.options.branch.start[2] = 0.08;
      t.options.leaves.start = 0.0;
      t.options.leaves.count = 7;
      t.options.leaves.size = 3.8;
      t.options.leaves.tint = 0x5c8058;
    });
    const evergreenBushLow = this.createEzTreeArchetype('Bush 3', 2.4, 7168, (t) => {
      t.options.branch.start[1] = 0.01;
      t.options.branch.start[2] = 0.05;
      t.options.leaves.start = 0.0;
      t.options.leaves.count = 8;
      t.options.leaves.size = 4.1;
      t.options.leaves.tint = 0x4b6e4a;
    });

    // Collect batched GPU InstancedMesh placements (near-shore casts shadows; far-shore skips shadow pass for 60fps!)
    const nearPineSmBatch: TreePlacement[] = [];
    const nearPineMdBatch: TreePlacement[] = [];
    const nearBushTallBatch: TreePlacement[] = [];
    const nearBushLowBatch: TreePlacement[] = [];
    const farPineSmBatch: TreePlacement[] = [];
    const farPineMdBatch: TreePlacement[] = [];
    const farBushTallBatch: TreePlacement[] = [];
    const farBushLowBatch: TreePlacement[] = [];

    // Near-shore cottage bluff & south woods pine trees — EVERY single one sits on dark mossy forest floor
    // with sculpted mossy root mounds, Poly Haven granite forest rocks, woodland tufts & low Bush 3 undergrowth!
    const nearPineSpots: Array<[number, number, number, 'sm' | 'md', number]> = [
      // Left cottage pine bluff (all x <= -6.2, well inside mossy bluff forest floor!)
      [-6.8, -6.1, 0.96, 'sm', 0.6],
      [-9.8, -6.5, 1.12, 'md', 1.8],
      [-11.4, -1.6, 1.14, 'md', 3.6],
      [-11.0, 2.4, 1.10, 'md', 2.9],
      [-7.6, 5.4, 1.02, 'sm', 0.4],
      [-6.5, 8.2, 1.06, 'md', 1.4],
      [-9.2, 9.2, 1.12, 'md', 4.8],
      // South forest ridge behind the beach (all z >= 8.4, deep inside mossy south woods — zero bare sand!)
      [-3.8, 8.8, 0.98, 'sm', 4.1],
      [-0.8, 9.8, 0.96, 'sm', 2.2],
      [1.2, 9.6, 0.92, 'sm', 5.1],
    ];

    // Sculpted mossy pine-needle root mound geometry & material for natural tree grounding
    const rootMoundGeo = new THREE.SphereGeometry(1.0, 14, 8, 0, Math.PI * 2, 0, Math.PI * 0.52);
    const mPos = rootMoundGeo.getAttribute('position');
    for (let i = 0; i < mPos.count; i++) {
      const mx = mPos.getX(i);
      const my = mPos.getY(i);
      const mz = mPos.getZ(i);
      const ripple = 1.0 + Math.sin(mx * 4.5 + mz * 3.8) * 0.08 + Math.cos(mx * 2.9 - mz * 5.1) * 0.06;
      mPos.setXYZ(i, mx * ripple, my * 0.24 * ripple, mz * ripple);
    }
    rootMoundGeo.computeVertexNormals();
    const rootMoundMat = new THREE.MeshStandardMaterial({
      color: 0x3b452e,
      map: this.assets.textures.grass.map,
      normalMap: rockTex.normalMap,
      normalScale: new THREE.Vector2(0.85, 0.85),
      roughness: 0.96,
      metalness: 0.0,
    });

    // Collect woodland moss/fern ground tuft transforms around every near-shore pine & cottage bluff edge
    const forestTuftTransforms: Array<{ x: number; y: number; z: number; sx: number; sy: number; ry: number; h: number }> = [];
    let fSeed = 51923;
    const fRand = () => {
      fSeed = (fSeed * 16807) % 2147483647;
      return (fSeed - 1) / 2147483646;
    };

    for (const [px, pz, sc, kind, ry] of nearPineSpots) {
      const py = getCottageTerrainHeight(px, pz);
      (kind === 'md' ? nearPineMdBatch : nearPineSmBatch).push({
        x: px,
        y: py - 0.52,
        z: pz,
        scale: sc,
        rotY: ry,
        colorJitter: fRand(),
      });

      // 1. Dark mossy pine-needle root mound hugging the trunk collar
      const mound = new THREE.Mesh(rootMoundGeo, rootMoundMat);
      const moundR = (kind === 'md' ? 1.48 : 1.24) * sc;
      mound.scale.set(moundR, 1.0 + fRand() * 0.25, moundR * (0.9 + fRand() * 0.2));
      mound.position.set(px, py - 0.04, pz);
      mound.rotation.y = fRand() * Math.PI * 2;
      mound.receiveShadow = true;
      this.cottageGroup.add(mound);

      // 2. Soft dark under-canopy forest floor contact shadow
      this.addContactShadow(this.cottageGroup, px, py + 0.01, pz, moundR * 2.4, moundR * 2.4, 0.52);

      // 3. 2-3 Poly Haven mossy granite forest rocks nestled around the root collar
      const rockCount = 2 + (fRand() > 0.45 ? 1 : 0);
      for (let r = 0; r < rockCount; r++) {
        const ang = (r / rockCount) * Math.PI * 2 + fRand() * 1.1;
        const dist = 0.52 + fRand() * 0.55;
        const rx = px + Math.cos(ang) * dist;
        const rz = pz + Math.sin(ang) * dist;
        const ryGround = getCottageTerrainHeight(rx, rz);
        const rSize = 0.24 + fRand() * 0.22;
        const rock = new THREE.Mesh(farRockGeo, farRockMat);
        rock.scale.set(rSize * (1.1 + fRand() * 0.35), rSize * (0.55 + fRand() * 0.22), rSize * (0.95 + fRand() * 0.3));
        rock.position.set(rx, ryGround + rSize * 0.12, rz);
        rock.rotation.set(fRand() * 0.4, fRand() * Math.PI * 2, fRand() * 0.4);
        rock.castShadow = true;
        rock.receiveShadow = true;
        this.cottageGroup.add(rock);
      }

      // 4. Low evergreen conifer undergrowth bush (Bush 3) anchoring the pine base on the camera-facing side!
      const toCenterAng = Math.atan2(-pz, -px);
      const bushAng1 = toCenterAng + (fRand() - 0.5) * 0.85;
      const b1Dist = 0.85 + fRand() * 0.35;
      const b1x = px + Math.cos(bushAng1) * b1Dist;
      const b1z = pz + Math.sin(bushAng1) * b1Dist;
      const b1y = getCottageTerrainHeight(b1x, b1z);
      nearBushLowBatch.push({
        x: b1x,
        y: b1y - 0.36,
        z: b1z,
        scale: 0.78 + fRand() * 0.26,
        rotY: fRand() * Math.PI * 2,
        colorJitter: fRand(),
      });

      if (kind === 'md' || pz > 7.5 || px > -7.8) {
        const bushAng2 = toCenterAng + (fRand() > 0.5 ? 1 : -1) * (1.15 + fRand() * 0.55);
        const b2Dist = 0.95 + fRand() * 0.42;
        const b2x = px + Math.cos(bushAng2) * b2Dist;
        const b2z = pz + Math.sin(bushAng2) * b2Dist;
        const b2y = getCottageTerrainHeight(b2x, b2z);
        nearBushLowBatch.push({
          x: b2x,
          y: b2y - 0.38,
          z: b2z,
          scale: 0.68 + fRand() * 0.26,
          rotY: fRand() * Math.PI * 2,
          colorJitter: fRand(),
        });
      }

      // 5. Woodland moss/fern soil tufts ringing every pine root mound
      for (let t = 0; t < 26; t++) {
        const ta = fRand() * Math.PI * 2;
        const td = 0.35 + Math.pow(fRand(), 0.75) * 1.85;
        const tx = px + Math.cos(ta) * td;
        const tz = pz + Math.sin(ta) * td;
        // Keep a wide clean perimeter around the cottage front steps (zero pale grass spikes in front of cabin!)
        if (tx > -7.2 && Math.abs(tz + 1.6) < 3.5) continue;
        forestTuftTransforms.push({
          x: tx,
          y: getCottageTerrainHeight(tx, tz) - 0.01,
          z: tz,
          sx: 1.45 + fRand() * 1.1,
          sy: 0.9 + fRand() * 1.25,
          ry: fRand() * Math.PI * 2,
          h: fRand(),
        });
      }
    }

    // Extra cottage bluff & south-ridge woodland fern/sedge tufts for a seamless beach-to-woods edge
    for (let t = 0; t < 160; t++) {
      const isSouth = t >= 95;
      const tx = isSouth ? -8.0 + fRand() * 10.2 : -11.4 + fRand() * 5.6;
      const tz = isSouth ? 6.9 + fRand() * 4.2 : -6.6 + fRand() * 14.5;
      // Keep the sandy path & front yard within 3.5m of the cottage porch stairs completely clean!
      if (!isSouth && tx > -7.2 && Math.abs(tz + 1.6) < 3.5) continue;
      const ty = getCottageTerrainHeight(tx, tz);
      if (ty < WATER_LEVEL + 0.14) continue;
      forestTuftTransforms.push({
        x: tx,
        y: ty - 0.01,
        z: tz,
        sx: 1.35 + fRand() * 1.15,
        sy: 0.75 + fRand() * 1.1,
        ry: fRand() * Math.PI * 2,
        h: fRand(),
      });
    }

    const forestTuftGeo = this.createGrassTuftGeometry();
    const forestTuftMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness: 0.9,
      metalness: 0.0,
      side: THREE.DoubleSide,
    });
    // GPU wind sway + root-to-tip ambient occlusion + subtle sunset backlit rim on Cottage woodland tufts!
    forestTuftMat.onBeforeCompile = (shader) => {
      shader.uniforms.uWindTime = this.grassUniformTime;
      shader.vertexShader =
        `uniform float uWindTime;\nvarying float vBladeH;\nvarying vec3 vWorldPos;\n` +
        shader.vertexShader.replace(
          '#include <begin_vertex>',
          /* glsl */ `
          #include <begin_vertex>
          vBladeH = clamp(position.y / 0.125, 0.0, 1.0);
          #ifdef USE_INSTANCING
            vec4 instWorld = instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0);
          #else
            vec4 instWorld = vec4(0.0, 0.0, 0.0, 1.0);
          #endif
          float gust = sin(uWindTime * 1.65 + instWorld.x * 0.62 + instWorld.z * 0.48) * 0.028
                     + sin(uWindTime * 3.1 + instWorld.z * 1.15) * 0.010;
          transformed.x += gust * vBladeH * vBladeH;
          transformed.z += gust * 0.52 * vBladeH * vBladeH;
          vec4 ftWp = vec4(transformed, 1.0);
          #ifdef USE_INSTANCING
            ftWp = instanceMatrix * ftWp;
          #endif
          vWorldPos = (modelMatrix * ftWp).xyz;
          `,
        );
      shader.fragmentShader =
        `varying float vBladeH;\nvarying vec3 vWorldPos;\n` +
        shader.fragmentShader.replace(
          '#include <color_fragment>',
          /* glsl */ `
          #include <color_fragment>
          float ao = mix(0.45, 1.12, smoothstep(0.0, 0.85, vBladeH));
          diffuseColor.rgb *= ao;
          `,
        );
      this.injectOutdoorAtmosphereFog(shader);
    };
    const forestTuftInst = new THREE.InstancedMesh(forestTuftGeo, forestTuftMat, forestTuftTransforms.length);
    forestTuftInst.receiveShadow = true;
    const fDummy = new THREE.Object3D();
    const fColor = new THREE.Color();
    const mossPalette = [0x23331b, 0x1d2b17, 0x2b3b20, 0x382a1e, 0x2f251b];
    forestTuftTransforms.forEach((ft, idx) => {
      fDummy.position.set(ft.x, ft.y, ft.z);
      fDummy.rotation.set((fRand() - 0.5) * 0.25, ft.ry, (fRand() - 0.5) * 0.25);
      fDummy.scale.set(ft.sx, ft.sy, ft.sx);
      fDummy.updateMatrix();
      forestTuftInst.setMatrixAt(idx, fDummy.matrix);
      // Use sRGB-decoded dark boreal moss & fallen pine-needle colors (never pale linear cream!)
      fColor.setHex(mossPalette[Math.floor(ft.h * mossPalette.length) % mossPalette.length]);
      forestTuftInst.setColorAt(idx, fColor);
    });
    forestTuftInst.instanceMatrix.needsUpdate = true;
    if (forestTuftInst.instanceColor) forestTuftInst.instanceColor.needsUpdate = true;
    this.cottageGroup.add(forestTuftInst);

    const pineSpots: Array<[number, number, number, 'sm' | 'md' | 'bushA' | 'bushB', number]> = [
      // Extra cottage-bluff & south-woods filler shrubs linking pines seamlessly into Muskoka woods
      [-5.6, -5.2, 0.92, 'bushB', 1.1],
      [-8.8, -5.8, 1.05, 'bushA', 2.6],
      [-5.9, 4.4, 0.92, 'bushB', 3.4],
      [-5.2, 7.2, 0.98, 'bushB', 0.8],
      [-2.3, 8.2, 0.94, 'bushB', 2.1],
      [0.3, 8.6, 0.90, 'bushB', 4.3],
      // Extra far-horizon SW/SE ridge-tail pines so no bare distant hill crests peek through
      [-14.5, 11.2, 1.15, 'md', 1.4],
      [-10.2, 13.4, 1.12, 'sm', 2.8],
      [15.8, 22.8, 1.18, 'md', 0.9],

      // Continuous staggered two-row dense evergreen treeline across the north shoreline ridge (+ NW tail)!
      [-20.6, -18.6, 1.18, 'md', 2.4],
      [-17.8, -18.1, 1.10, 'sm', 0.7],
      [-15.2, -18.2, 1.1, 'sm', 1.2],
      [-12.6, -18.8, 1.18, 'md', 0.5],
      [-10.1, -18.0, 1.05, 'sm', 1.9],
      [-7.6, -18.9, 1.16, 'md', 3.1],
      [-5.1, -17.9, 1.04, 'sm', 0.8],
      [-2.7, -18.6, 1.15, 'md', 2.4],
      [-0.3, -17.9, 1.02, 'sm', 4.0],
      [2.1, -18.7, 1.16, 'md', 1.3],
      [4.5, -17.9, 1.05, 'sm', 3.5],
      [6.9, -18.8, 1.18, 'md', 2.1],
      [9.4, -18.0, 1.06, 'sm', 0.7],
      [11.9, -18.7, 1.15, 'md', 3.8],
      [14.5, -17.8, 1.12, 'sm', 2.6],
      // Back ridge fill pines for deep boreal forest depth
      [-16.2, -21.4, 1.26, 'md', 1.5],
      [-11.0, -21.2, 1.25, 'md', 2.2],
      [-6.2, -21.5, 1.28, 'md', 0.4],
      [-1.4, -21.2, 1.22, 'md', 3.9],
      [3.4, -21.4, 1.26, 'md', 1.7],
      [8.2, -21.2, 1.24, 'md', 4.5],
      [13.0, -20.8, 1.2, 'md', 0.9],
      [17.8, -20.2, 1.22, 'md', 3.1],

      // Dense overlapping evergreen shoreline undergrowth wall blanketing the ENTIRE north far ridge base!
      [-20.2, -16.5, 1.28, 'bushA', 1.7],
      [-18.2, -16.2, 1.26, 'bushB', 3.2],
      [-16.2, -16.4, 1.25, 'bushA', 0.9],
      [-14.2, -16.4, 1.22, 'bushA', 0.6],
      [-12.2, -16.1, 1.26, 'bushB', 1.9],
      [-10.2, -16.3, 1.28, 'bushA', 3.1],
      [-8.3, -16.0, 1.24, 'bushB', 0.4],
      [-6.4, -16.2, 1.3, 'bushA', 2.3],
      [-4.5, -15.9, 1.28, 'bushB', 4.2],
      [-2.6, -16.1, 1.32, 'bushA', 1.5],
      [-0.8, -15.9, 1.26, 'bushB', 3.6],
      [1.0, -16.1, 1.3, 'bushA', 0.8],
      [2.8, -15.9, 1.28, 'bushB', 2.7],
      [4.7, -16.1, 1.32, 'bushA', 4.4],
      [6.6, -16.0, 1.26, 'bushB', 1.2],
      [8.5, -16.2, 1.3, 'bushA', 3.3],
      [10.4, -16.1, 1.24, 'bushB', 0.5],
      [12.3, -16.3, 1.28, 'bushA', 2.1],
      [14.2, -16.2, 1.25, 'bushB', 3.9],
      // Second inner overlap band directly in front of north pine trunks
      [-13.0, -17.3, 1.24, 'bushA', 1.3],
      [-9.2, -17.2, 1.22, 'bushA', 2.8],
      [-5.4, -17.1, 1.24, 'bushA', 0.9],
      [-1.7, -17.0, 1.26, 'bushA', 3.4],
      [1.9, -17.0, 1.25, 'bushA', 1.6],
      [5.6, -17.1, 1.26, 'bushA', 4.1],
      [9.4, -17.2, 1.22, 'bushA', 2.0],
      [13.1, -17.1, 1.24, 'bushA', 3.7],

      // East shore island dense two-row evergreen treeline + extended southern/eastern tail (zero bare green slope!)
      [18.2, -14.0, 1.15, 'md', 4.3],
      [18.5, -10.0, 1.08, 'sm', 1.8],
      [18.6, -6.2, 1.14, 'md', 1.2],
      [18.4, -2.5, 1.06, 'sm', 3.1],
      [18.7, 1.4, 1.15, 'md', 3.6],
      [18.5, 5.4, 1.1, 'sm', 0.9],
      [18.6, 9.4, 1.14, 'md', 2.5],
      [18.3, 13.0, 1.08, 'sm', 4.0],
      [18.5, 16.4, 1.16, 'md', 1.4],
      [18.2, 19.8, 1.10, 'sm', 2.9],
      [18.6, 23.2, 1.18, 'md', 0.6],
      [18.4, 26.6, 1.12, 'sm', 3.7],
      // East back ridge row so deep forest rises behind the front east pines on every orbit angle!
      [21.6, -12.2, 1.24, 'md', 1.1],
      [21.8, -7.2, 1.26, 'md', 3.4],
      [21.5, -2.0, 1.22, 'md', 0.8],
      [21.9, 3.2, 1.26, 'md', 2.6],
      [21.6, 8.2, 1.24, 'md', 4.2],
      [21.8, 13.2, 1.28, 'md', 1.9],
      [21.6, 18.2, 1.25, 'md', 3.5],
      [21.9, 23.4, 1.26, 'md', 0.5],
      // Continuous east shoreline conifer undergrowth wall extending through the entire southern/eastern tail!
      [16.2, -13.4, 1.25, 'bushA', 1.1],
      [16.0, -10.8, 1.24, 'bushB', 2.7],
      [16.2, -8.0, 1.28, 'bushA', 0.4],
      [16.0, -5.2, 1.26, 'bushB', 3.8],
      [16.2, -2.4, 1.3, 'bushA', 1.9],
      [16.0, 0.5, 1.26, 'bushB', 4.3],
      [16.2, 3.4, 1.28, 'bushA', 0.7],
      [16.1, 6.4, 1.25, 'bushB', 2.4],
      [16.2, 9.4, 1.26, 'bushA', 3.5],
      [16.1, 12.2, 1.24, 'bushB', 1.5],
      [16.2, 14.8, 1.28, 'bushA', 2.9],
      [16.0, 17.5, 1.26, 'bushB', 0.6],
      [16.2, 20.2, 1.30, 'bushA', 4.1],
      [16.1, 22.9, 1.26, 'bushB', 1.8],
      [16.3, 25.6, 1.28, 'bushA', 3.2],
      // Second inner overlap band directly in front of east pine trunks
      [17.3, -4.0, 1.22, 'bushA', 2.2],
      [17.3, 1.8, 1.24, 'bushA', 0.9],
      [17.3, 7.6, 1.25, 'bushA', 3.6],
      [17.3, 13.6, 1.26, 'bushA', 1.4],
      [17.3, 19.2, 1.26, 'bushA', 4.0],
      [17.3, 24.4, 1.24, 'bushA', 2.5],
    ];
    for (const [px, pz, sc, kind, ry] of pineSpots) {
      const py = getCottageTerrainHeight(px, pz);
      const isFarShore = pz < -13.5 || px > 13.5;
      // Root deeply into hillside slope so ZERO horizontal trunk cutoffs ever appear from any orbit/FPV angle!
      const sinkDepth =
        kind === 'bushA' || kind === 'bushB'
          ? isFarShore
            ? 0.58
            : 0.35
          : isFarShore
            ? 0.95
            : 0.55;
      const entry: TreePlacement = {
        x: px,
        y: py - sinkDepth,
        z: pz,
        scale: sc,
        rotY: ry,
        colorJitter: fRand(),
      };
      if (isFarShore) {
        if (kind === 'md') farPineMdBatch.push(entry);
        else if (kind === 'sm') farPineSmBatch.push(entry);
        else if (kind === 'bushA') farBushTallBatch.push(entry);
        else farBushLowBatch.push(entry);
      } else {
        if (kind === 'md') nearPineMdBatch.push(entry);
        else if (kind === 'sm') nearPineSmBatch.push(entry);
        else if (kind === 'bushA') nearBushTallBatch.push(entry);
        else nearBushLowBatch.push(entry);
      }
    }

    // Batch entire Cottage evergreen forest into 8 GPU InstancedMesh pairs (drops ~240 draw calls -> 16!)
    this.addInstancedTrees(this.cottageGroup, pineSm, nearPineSmBatch, true);
    this.addInstancedTrees(this.cottageGroup, pineMd, nearPineMdBatch, true);
    this.addInstancedTrees(this.cottageGroup, evergreenBushTall, nearBushTallBatch, true);
    this.addInstancedTrees(this.cottageGroup, evergreenBushLow, nearBushLowBatch, true);
    this.addInstancedTrees(this.cottageGroup, pineSm, farPineSmBatch, false);
    this.addInstancedTrees(this.cottageGroup, pineMd, farPineMdBatch, false);
    this.addInstancedTrees(this.cottageGroup, evergreenBushTall, farBushTallBatch, false);
    this.addInstancedTrees(this.cottageGroup, evergreenBushLow, farBushLowBatch, false);
  }

  private tintChairWood(chair: THREE.Object3D, hexColor: number): void {
    chair.traverse((obj) => {
      if ((obj as THREE.Mesh).isMesh) {
        const mesh = obj as THREE.Mesh;
        const orig = mesh.material as THREE.MeshStandardMaterial;
        if (!orig || orig.name === 'HardwareBolt') return;
        const cloned = orig.clone();
        cloned.color.setHex(hexColor);
        mesh.material = cloned;
      }
    });
  }

  /** Creates a camera-facing GPU billboard ShaderMaterial sampling a 4x4 animated flipbook with smooth cross-frame blending. */
  private createFlipbookBillboardMaterial(options: {
    map: THREE.Texture;
    color: THREE.Color;
    additive: boolean;
    isFlame: boolean;
    fireTint?: number;
  }): THREE.ShaderMaterial {
    return new THREE.ShaderMaterial({
      uniforms: {
        uMap: { value: options.map },
        uColor: { value: options.color.clone() },
        uScale: { value: new THREE.Vector2(1, 1) },
        uRot: { value: 0 },
        uFrame: { value: 0 },
        uOpacity: { value: 1 },
        uTime: this.grassUniformTime,
        uPhase: { value: 0 },
        uFireTint: { value: options.fireTint ?? 0 },
      },
      vertexShader: /* glsl */ `
        uniform vec2 uScale;
        uniform float uRot;
        varying vec2 vUv;
        void main() {
          vUv = uv;
          // Spherical camera-aligned billboard in view space (matches THREE.Sprite with zero CPU lookAt!)
          vec4 mvCenter = modelViewMatrix * vec4(0.0, 0.0, 0.0, 1.0);
          float c = cos(uRot);
          float s = sin(uRot);
          vec2 rPos = vec2(position.x * c - position.y * s, position.x * s + position.y * c);
          mvCenter.xy += rPos * uScale;
          gl_Position = projectionMatrix * mvCenter;
        }
      `,
      fragmentShader: options.isFlame
        ? /* glsl */ `
          uniform sampler2D uMap;
          uniform vec3 uColor;
          uniform float uFrame;
          uniform float uOpacity;
          uniform float uTime;
          uniform float uPhase;
          varying vec2 vUv;

          vec4 sampleCell(vec2 uv, float idx) {
            float i = mod(floor(idx), 16.0);
            float col = mod(i, 4.0);
            float row = floor(i / 4.0);
            vec2 cellUv = (uv * 0.94 + 0.03 + vec2(col, 3.0 - row)) * 0.25;
            return texture2D(uMap, cellUv);
          }

          void main() {
            vec2 uv = vUv;
            // Subtle upward heat-shimmer turbulence inside each flame tongue
            uv.x = clamp(uv.x + sin(uv.y * 9.0 - uTime * 7.5 + uPhase) * 0.035 * uv.y, 0.02, 0.98);
            float f0 = floor(uFrame);
            float f1 = mod(f0 + 1.0, 16.0);
            float blend = fract(uFrame);
            vec4 tex = mix(sampleCell(uv, f0), sampleCell(uv, f1), blend);
            // Soft bottom & radial fade so flames meld smoothly out of glowing logs (zero hard clipping edge!)
            float bottomSoft = smoothstep(0.0, 0.16, vUv.y);
            float edgeSoft = smoothstep(0.0, 0.12, vUv.x) * smoothstep(1.0, 0.88, vUv.x);
            float a = tex.a * uOpacity * bottomSoft * edgeSoft;
            if (a < 0.008) discard;
            // HDR blackbody emission drives authentic warm AgX Bloom!
            gl_FragColor = vec4(tex.rgb * uColor * 1.48, a);
          }
        `
        : /* glsl */ `
          uniform sampler2D uMap;
          uniform vec3 uColor;
          uniform float uFrame;
          uniform float uOpacity;
          uniform float uFireTint;
          varying vec2 vUv;

          vec4 sampleCell(vec2 uv, float idx) {
            float i = mod(floor(idx), 16.0);
            float col = mod(i, 4.0);
            float row = floor(i / 4.0);
            vec2 cellUv = (uv * 0.94 + 0.03 + vec2(col, 3.0 - row)) * 0.25;
            return texture2D(uMap, cellUv);
          }

          void main() {
            float f0 = floor(uFrame);
            float f1 = mod(f0 + 1.0, 16.0);
            float blend = fract(uFrame);
            vec4 tex = mix(sampleCell(vUv, f0), sampleCell(vUv, f1), blend);
            float a = tex.a * uOpacity;
            if (a < 0.004) discard;
            // Subtle warm campfire under-lighting on the bottom belly of rising woodsmoke!
            vec3 smokeCol = mix(uColor, vec3(0.95, 0.48, 0.18), (1.0 - vUv.y) * uFireTint);
            gl_FragColor = vec4(tex.rgb * smokeCol, a);
          }
        `,
      transparent: true,
      depthWrite: false,
      blending: options.additive ? THREE.AdditiveBlending : THREE.NormalBlending,
      toneMapped: !options.isFlame,
      fog: false,
    });
  }

  private buildVolumetricBonfireFX(origin: THREE.Vector3): void {
    // 11 Camera-facing 4x4 animated flipbook flame billboards (HDR toneMapped: false -> natural Bloom glow!)
    const flameSpecs: Array<[number, number, number, number, number, number]> = [
      // [ox, oz, baseY, w, h, speed]
      [0.0, 0.0, 0.62, 0.72, 1.25, 4.2],
      [0.14, 0.08, 0.52, 0.54, 0.98, 4.9],
      [-0.15, 0.06, 0.54, 0.56, 1.02, 4.6],
      [0.08, -0.14, 0.5, 0.52, 0.92, 5.2],
      [-0.11, -0.12, 0.48, 0.5, 0.88, 4.8],
      [0.0, 0.04, 0.44, 0.46, 0.78, 5.6],
      [0.2, -0.05, 0.42, 0.42, 0.74, 5.4],
      [-0.2, 0.02, 0.42, 0.42, 0.72, 5.1],
      [0.04, 0.18, 0.4, 0.4, 0.68, 5.8],
      [-0.04, -0.18, 0.4, 0.4, 0.68, 5.5],
      [0.0, 0.0, 0.76, 0.44, 0.92, 6.2],
    ];

    flameSpecs.forEach(([ox, oz, by, bw, bh, sp], idx) => {
      const mat = this.createFlipbookBillboardMaterial({
        map: this.assets.sprites.flameFlipbook,
        color: new THREE.Color(idx % 3 === 0 ? 0xffd682 : 0xff8432),
        additive: true,
        isFlame: true,
      });
      mat.uniforms.uScale.value.set(bw, bh);
      mat.uniforms.uOpacity.value = 0.90;
      mat.uniforms.uPhase.value = idx * 1.37;
      const mesh = new THREE.Mesh(this.flipbookQuadGeo, mat);
      mesh.position.set(origin.x + ox, by, origin.z + oz);
      mesh.frustumCulled = false;
      this.cottageGroup.add(mesh);
      this.flameBillboards.push({
        mesh,
        mat,
        offsetX: ox,
        offsetZ: oz,
        phase: idx * 1.37,
        speed: sp,
        baseW: bw,
        baseH: bh,
        baseY: by,
      });
    });

    // Wispy curling 4x4 flipbook campfire woodsmoke drifting above the roaring flames (with warm fire-lit underside!)
    this.spawnSmokeEmitter(
      this.cottageGroup,
      new THREE.Vector3(origin.x, 1.12, origin.z),
      this.bonfireSmokeParticles,
      9,
      0.58,
      2.15,
      0.26,
      0.52,
      0.42,
    );

    // 55 Soft Round Glowing Bonfire Sparks rising & swirling into the evening sky!
    const emberCount = 55;
    const emberPos = new Float32Array(emberCount * 3);
    this.emberData = [];
    for (let i = 0; i < emberCount; i++) {
      const life = Math.random() * 2.5;
      const p: EmberParticle = {
        x: origin.x,
        y: 0.35 + life * 1.2,
        z: origin.z,
        vy: 0.8 + Math.random() * 1.15,
        phase: Math.random() * Math.PI * 2,
        radius: 0.08 + Math.random() * 0.4,
        life,
        maxLife: 1.7 + Math.random() * 1.6,
      };
      this.emberData.push(p);
      emberPos[i * 3] = origin.x;
      emberPos[i * 3 + 1] = p.y;
      emberPos[i * 3 + 2] = origin.z;
    }
    const emberGeo = new THREE.BufferGeometry();
    emberGeo.setAttribute('position', new THREE.BufferAttribute(emberPos, 3));
    const emberMat = new THREE.PointsMaterial({
      map: this.assets.sprites.glowOrb,
      color: 0xffa638,
      size: 0.14,
      transparent: true,
      opacity: 0.95,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      toneMapped: false,
    });
    this.emberPoints = new THREE.Points(emberGeo, emberMat);
    this.cottageGroup.add(this.emberPoints);
  }

  private spawnSmokeEmitter(
    parent: THREE.Object3D,
    origin: THREE.Vector3,
    targetArr: SmokeParticle[],
    count: number,
    baseScale: number,
    maxScale: number,
    maxOpacity: number,
    riseSpeed: number,
    fireTint = 0,
  ): void {
    for (let i = 0; i < count; i++) {
      const mat = this.createFlipbookBillboardMaterial({
        map: this.assets.sprites.smokeFlipbook,
        color: new THREE.Color(0xdce4ee),
        additive: false,
        isFlame: false,
        fireTint,
      });
      mat.uniforms.uOpacity.value = 0;
      const mesh = new THREE.Mesh(this.flipbookQuadGeo, mat);
      mesh.position.copy(origin);
      mesh.frustumCulled = false;
      parent.add(mesh);
      const maxAge = 2.8 + (i % 3) * 0.7;
      targetArr.push({
        mesh,
        mat,
        origin: origin.clone(),
        age: (i / count) * maxAge,
        maxAge,
        driftX: 0.14 + (Math.random() - 0.3) * 0.18,
        driftZ: (Math.random() - 0.5) * 0.16,
        riseSpeed: riseSpeed * (0.85 + Math.random() * 0.35),
        baseScale,
        maxScale,
        maxOpacity,
        rot: Math.random() * Math.PI * 2,
        rotSpeed: (Math.random() - 0.5) * 0.42,
        frameOffset: (i / count) * 16,
        fireTint,
      });
    }
  }

  private updateSmokeList(list: SmokeParticle[], dt: number, visible: boolean, tintHex: number): void {
    for (const p of list) {
      p.mesh.visible = visible;
      if (!visible) continue;
      p.age += dt;
      if (p.age >= p.maxAge) {
        p.age = 0;
      }
      const t = p.age / p.maxAge; // 0..1
      p.rot += p.rotSpeed * dt;
      const u = p.mat.uniforms;
      (u.uColor.value as THREE.Color).setHex(tintHex);
      u.uRot.value = p.rot;
      // Advance smoothly through all 16 gaseous curling flipbook frames across the puff's lifetime!
      u.uFrame.value = (p.frameOffset + t * 14.0) % 16.0;
      // Warm campfire glow fades out naturally as smoke rises away from the firebed
      u.uFireTint.value = p.fireTint * Math.max(0, 1.0 - t * 1.45);
      // Smooth fade-in then graceful dissolve
      const fadeIn = Math.min(1, t / 0.22);
      const fadeOut = Math.pow(Math.max(0, 1 - t), 1.4);
      u.uOpacity.value = fadeIn * fadeOut * p.maxOpacity;

      const sc = p.baseScale + (p.maxScale - p.baseScale) * Math.pow(t, 0.78);
      (u.uScale.value as THREE.Vector2).set(sc, sc);
      p.mesh.position.set(
        p.origin.x + p.driftX * p.age + Math.sin(this.elapsed * 1.1 + p.maxAge * 3) * 0.1 * t,
        p.origin.y + p.riseSpeed * p.age,
        p.origin.z + p.driftZ * p.age,
      );
    }
  }

  /**
   * Switches seamlessly between The Man Cave garage & all 4 outdoor themes!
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
      this.backyardGroup.visible = false;
      this.cottageGroup.visible = false;
      this.stringLights.forEach((l) => (l.intensity = 0));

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

    // Restore outdoor shadow frustum & fill light position when leaving an enclosed indoor setting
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

    const isCottage = theme === 'cottage';
    const isNight = theme === 'night';

    this.backyardGroup.visible = !isCottage;
    this.cottageGroup.visible = isCottage;

    this.firefliesPoints.visible = isNight;
    this.nightSkyGroup.visible = isNight;
    this.sunnySkyDome.visible = theme === 'sunny';
    this.goldenDustPoints.visible = theme === 'golden';
    this.stringBulbHaloGroup.visible = isNight || theme === 'golden';
    this.stringBulbHaloMat.opacity = isNight ? 0.68 : 0.22;

    // Apply real photographic Poly Haven HDRI background + physically accurate PMREM IBL!
    this.assets
      .getHdri(theme)
      .then((hdri) => {
        if (this.currentTheme !== theme) return;
        this.scene.background = hdri.background;
        this.scene.environment = hdri.envMap;
      })
      .catch(() => {});

    if (theme === 'golden') {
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
      this.stringBulbMat.emissiveIntensity = 1.6;
      this.stringLights.forEach((l) => (l.intensity = 1.0));
      this.scene.fog = new THREE.FogExp2(0xc88e6b, 0.0085);
    } else if (theme === 'sunny') {
      // Vibrant clear midday blue summer day!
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
      this.stringBulbMat.emissiveIntensity = 0.08;
      this.stringLights.forEach((l) => (l.intensity = 0));
      this.scene.fog = new THREE.FogExp2(0x7ec2ff, 0.0036);
    } else if (theme === 'night') {
      // Deep moody starlit & moonlit backyard illuminated by rich warm Edison string lights & electric neon LED holes!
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
      this.stringBulbMat.emissiveIntensity = 5.0;
      this.stringLights.forEach((l) => (l.intensity = 11.5));
      this.scene.fog = new THREE.FogExp2(0x060c1c, 0.013);
    } else if (theme === 'cottage') {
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
      this.stringLights.forEach((l) => (l.intensity = 0));
      this.scene.fog = new THREE.FogExp2(0x322a48, 0.0064);
    }

    // Sync shared outdoor foliage backlighting, height mist & warm Mie sun-scatter uniforms!
    this.outdoorSunDir.value.copy(this.sunLight.position).normalize();
    const sunScale = Math.min(1.18, Math.max(0.08, this.sunLight.intensity / 2.8));
    this.outdoorSunLightCol.value.copy(this.sunLight.color).multiplyScalar(sunScale);
    if (theme === 'golden') {
      this.outdoorHeightFogColor.value.setHex(0xd6966a);
      this.outdoorHeightFogDensity.value = 0.013;
      this.outdoorHeightFogMaxY.value = 2.5;
      this.outdoorMieStrength.value = 0.28;
    } else if (theme === 'sunny') {
      this.outdoorHeightFogColor.value.setHex(0x9ed2ff);
      this.outdoorHeightFogDensity.value = 0.0045;
      this.outdoorHeightFogMaxY.value = 2.2;
      this.outdoorMieStrength.value = 0.14;
    } else if (theme === 'night') {
      this.outdoorHeightFogColor.value.setHex(0x0a142d);
      this.outdoorHeightFogDensity.value = 0.017;
      this.outdoorHeightFogMaxY.value = 2.0;
      this.outdoorMieStrength.value = 0.04;
    } else if (theme === 'cottage') {
      this.outdoorHeightFogColor.value.setHex(0x4b3f66);
      this.outdoorHeightFogDensity.value = 0.022;
      this.outdoorHeightFogMaxY.value = 1.9;
      this.outdoorMieStrength.value = 0.28;
    }

    this.callbacks.onNightModeChanged?.(meta.isNightGlow);
    this.callbacks.onSettingChanged?.(meta);
  }

  public update(dt: number): void {
    this.elapsed += dt;

    // Delegate cleanly to active extensible setting module (e.g. Garage Man Cave) & skip outdoor-only work!
    if (this.activeModule) {
      this.activeModule.update(dt, this.elapsed, this.currentTheme);
      return;
    }

    this.grassUniformTime.value = this.elapsed;
    this.sunnySkyTime.value = this.elapsed;

    // Subtle crisp hero-star twinkle in Night Glow
    if (this.nightSkyGroup.visible) {
      const colAttr = this.heroStarsPoints.geometry.getAttribute('color') as THREE.BufferAttribute;
      const base = this.heroStarBaseColors;
      for (let i = 0; i < colAttr.count; i++) {
        const twinkle = 0.78 + 0.32 * Math.sin(this.elapsed * (1.8 + (i % 5) * 0.45) + i * 2.13);
        const ix = i * 3;
        colAttr.setXYZ(i, base[ix] * twinkle, base[ix + 1] * twinkle, base[ix + 2] * twinkle);
      }
      colAttr.needsUpdate = true;
    }

    // Backyard wispy BBQ smoke (only in Sunny BBQ & Golden Hour!)
    this.updateSmokeList(
      this.bbqSmokeParticles,
      dt,
      this.currentTheme === 'sunny' || this.currentTheme === 'golden',
      this.currentTheme === 'sunny' ? 0xf2f7fc : 0xe6ddd4,
    );

    // Night fireflies & golden hour sunlit dust
    if (this.firefliesPoints.visible || this.goldenDustPoints.visible) {
      const targetPts = this.firefliesPoints.visible
        ? this.firefliesPoints
        : this.goldenDustPoints;
      const attr = targetPts.geometry.getAttribute('position') as THREE.BufferAttribute;
      const base = this.fireflyBasePositions;
      for (let i = 0; i < attr.count; i++) {
        const ix = i * 3;
        attr.setXYZ(
          i,
          base[ix] + Math.sin(this.elapsed * 0.8 + i * 1.7) * 0.35,
          base[ix + 1] + Math.sin(this.elapsed * 1.2 + i * 2.3) * 0.22,
          base[ix + 2] + Math.cos(this.elapsed * 0.7 + i * 1.3) * 0.35,
        );
      }
      attr.needsUpdate = true;
    }

    // Cottage Lakeside animations: Water.js ripples, canoe bob, volumetric roaring fire, wispy smoke & sparks!
    if (this.currentTheme === 'cottage') {
      const waterUniforms = this.lakeWater.material.uniforms;
      waterUniforms['time'].value += dt * 0.42;

      const flicker =
        1.0 +
        Math.sin(this.elapsed * 11.4) * 0.14 +
        Math.sin(this.elapsed * 19.3 + 1.2) * 0.09 +
        Math.cos(this.elapsed * 6.5) * 0.1;

      this.bonfireLight.intensity = 18.5 * flicker;
      this.lakeBonfireFlicker.value = flicker;
      this.bonfireLight.position.x = BONFIRE_POS.x + Math.sin(this.elapsed * 12.5) * 0.05;
      this.bonfireLight.position.y = 1.05 + Math.cos(this.elapsed * 9.2) * 0.05;

      if (this.emberBedMesh) {
        const m = this.emberBedMesh.material as THREE.MeshStandardMaterial;
        m.emissiveIntensity = 3.2 * flicker;
      }

      // Animate layered 4x4 flipbook flame billboards roaring organically!
      for (const f of this.flameBillboards) {
        const t = this.elapsed * f.speed + f.phase;
        const stretch = 0.90 + Math.sin(t) * 0.16 + Math.cos(t * 1.7) * 0.08;
        const swayX = Math.sin(t * 0.75) * 0.06;
        const swayZ = Math.cos(t * 0.68) * 0.055;
        f.mesh.position.set(
          BONFIRE_POS.x + f.offsetX + swayX,
          f.baseY + (stretch - 1.0) * 0.22,
          BONFIRE_POS.z + f.offsetZ + swayZ,
        );
        (f.mat.uniforms.uScale.value as THREE.Vector2).set(
          f.baseW * (0.94 + Math.cos(t * 1.3) * 0.09),
          f.baseH * stretch,
        );
        // Smooth 14 fps animated 4x4 fire flipbook playback with per-tongue phase offset!
        f.mat.uniforms.uFrame.value = (this.elapsed * (11.5 + f.speed * 0.7) + f.phase * 2.3) % 16.0;
      }

      // Wispy bonfire woodsmoke (warm fire-lit underside tint!)
      this.updateSmokeList(this.bonfireSmokeParticles, dt, true, 0xa89aa4);

      // Gentle lakeside bob for the red cottage canoe
      this.canoeObj.position.y = WATER_LEVEL + 0.02 + Math.sin(this.elapsed * 1.55) * 0.026;
      this.canoeObj.rotation.z = Math.sin(this.elapsed * 1.25) * 0.032;

      // Swirling rising soft round glowing embers!
      const eAttr = this.emberPoints.geometry.getAttribute('position') as THREE.BufferAttribute;
      for (let i = 0; i < this.emberData.length; i++) {
        const p = this.emberData[i];
        p.life += dt;
        if (p.life >= p.maxLife) {
          p.life = 0;
          p.radius = 0.06 + Math.random() * 0.34;
          p.phase = Math.random() * Math.PI * 2;
        }
        const progress = p.life / p.maxLife;
        const swirlAng = p.phase + this.elapsed * 2.1 + progress * 4.2;
        const r = p.radius * (1.0 + progress * 1.85);
        eAttr.setXYZ(
          i,
          p.x + Math.cos(swirlAng) * r,
          0.35 + p.life * p.vy,
          p.z + Math.sin(swirlAng) * r,
        );
      }
      eAttr.needsUpdate = true;
    } else {
      this.updateSmokeList(this.bonfireSmokeParticles, dt, false, 0xa89aa4);
    }
  }
}
