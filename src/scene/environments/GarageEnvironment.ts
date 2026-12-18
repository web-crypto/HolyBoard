import * as THREE from 'three';
import { RectAreaLightUniformsLib } from 'three/examples/jsm/lights/RectAreaLightUniformsLib.js';
import type { ThemeId } from '../../game/types';
import type { GarageShGrid, HolyBoardAssets } from '../AssetLoader';
import type {
  CameraBounds,
  EnvironmentActivationContext,
  EnvironmentSettingModule,
  RoomWallBounds,
  SettingMetadata,
} from './types';

let ltcUniformsInitialized = false;
function ensureRectAreaLightUniforms(): void {
  if (ltcUniformsInitialized) return;
  RectAreaLightUniformsLib.init();
  ltcUniformsInitialized = true;
}

/** Exact zero-collision interior room shell bounds (verified in Stage 1 blueprint). */
export const GARAGE_ROOM_BOUNDS: RoomWallBounds = {
  minX: -2.85,
  maxX: 3.55,
  minZ: -4.25,
  maxZ: 4.25,
  ceilingY: 2.88,
};

/** Hard indoor camera safety clamp & enclosed framing paths for all 10 camera modes. */
export const GARAGE_CAMERA_BOUNDS: CameraBounds = {
  minX: -2.42,
  maxX: 3.08,
  minY: 0.28,
  maxY: 2.48,
  minZ: -3.82,
  maxZ: 3.82,
  titleOrbit: {
    centerX: 0.18,
    centerZ: -0.16,
    radX: 1.66,
    radZ: 2.28,
    camYDesktop: 1.72,
    camYPortrait: 1.64,
    lookX: 0.1,
    lookYDesktop: 1.08,
    lookYPortrait: 1.12,
    lookZ: -0.35,
    startAngle: 0.42, // Opens looking NW across HolyBoards, pong table, cyan fridge, Coors wall & Mario mural
    fovBoost: 6,
  },
  victoryOrbit: {
    centerX: 0.2,
    centerZ: 0,
    radX: 1.72,
    radZ: 2.55,
    camY: 1.78,
    lookX: 0,
    lookY: 1.04,
    lookZ: 0,
    fovBoost: 6,
  },
  stepOnBoard: {
    sideX: 1.28,
    backOffset: 1.16, // z = ±(2.52 + 1.16) = ±3.68 on the thrower's vacated open side!
  },
  aiSpectate: {
    sideX: 1.28,
    backOffset: 1.08, // z = ±(2.52 + 1.08) = ±3.60 on the thrower's vacated open side!
  },
  sideSwap: {
    southX: 1.85,
    northX: -1.65,
    camY: 2.02,
    zScale: 0.72,
  },
};

export const GARAGE_METADATA: SettingMetadata = {
  id: 'garage',
  label: 'The Man Cave',
  icon: '🍺',
  isEnclosed: true,
  isNightGlow: false,
  groundSurface: 'carpet',
  ambientAudio: 'garage',
  cameraBounds: GARAGE_CAMERA_BOUNDS,
  roomWalls: GARAGE_ROOM_BOUNDS,
  impactDustStyle: 'carpet_beige',
  postProcessing: {
    toneMappingExposure: 0.9,
    bloomThreshold: 0.9,
    bloomSmoothing: 0.28,
    bloomIntensity: 0.62,
    vignetteOffset: 0.3,
    vignetteDarkness: 0.42,
    colorTemp: 0.08,
    colorTint: 0.0,
    contrast: 1.05,
    saturation: 1.06,
    filmGrain: 0.026,
    sharpen: 0.22,
  },
};

interface AnimatedEmissive {
  mat: THREE.MeshStandardMaterial;
  baseIntensity: number;
}

interface GarageBpcemOptions {
  probePos: [number, number, number];
  boxMin: [number, number, number];
  boxMax: [number, number, number];
}

interface GarageBakedGIOptions {
  lightMap: THREE.Texture;
  lightMapIntensity: number;
  aoMap: THREE.Texture | null;
  aoMapIntensity: number;
}

interface GarageShaderOptions {
  bakedGI?: GarageBakedGIOptions;
  bpcem?: GarageBpcemOptions;
  specularAA?: boolean;
}

const GARAGE_BPCEM_MIN: [number, number, number] = [
  GARAGE_ROOM_BOUNDS.minX,
  0.0,
  GARAGE_ROOM_BOUNDS.minZ,
];
const GARAGE_BPCEM_MAX: [number, number, number] = [
  GARAGE_ROOM_BOUNDS.maxX,
  GARAGE_ROOM_BOUNDS.ceilingY,
  GARAGE_ROOM_BOUNDS.maxZ,
];
// Tight East plane matching the raised beverage fridge glass face (x ≈ 2.924m) so PongTableGloss
// BPCEM reflections anchor directly in front of the fridge with zero azimuth stretch or rightward drift!
const PONG_BPCEM_MAX: [number, number, number] = [
  2.95,
  GARAGE_ROOM_BOUNDS.ceilingY,
  GARAGE_ROOM_BOUNDS.maxZ,
];
const ROOM_PROBE_CENTER: [number, number, number] = [0.0, 1.35, 0.0];
const PONG_PROBE_CENTER: [number, number, number] = [2.07, 0.84, -1.05];

function isValidShGrid(grid: GarageShGrid | undefined | null): grid is GarageShGrid {
  if (!grid) return false;
  if (!Array.isArray(grid.dims) || grid.dims.length !== 3) return false;
  if (!Array.isArray(grid.min) || grid.min.length !== 3) return false;
  if (!Array.isArray(grid.max) || grid.max.length !== 3) return false;
  const total = grid.dims[0] * grid.dims[1] * grid.dims[2];
  return total > 0 && Array.isArray(grid.probes) && grid.probes.length >= total && grid.probes[0]?.length === 9;
}

/**
 * Copies standard PBR properties into a MeshPhysicalMaterial so hero reflective surfaces
 * (epoxy pong table, fridge/CRT glass, fabric couch) gain clearcoat/sheen without losing glTF maps.
 */
function upgradeToPhysicalMaterial(
  src: THREE.MeshStandardMaterial,
  overrides: THREE.MeshPhysicalMaterialParameters,
): THREE.MeshPhysicalMaterial {
  const phys = new THREE.MeshPhysicalMaterial({
    name: src.name,
    color: src.color.clone(),
    map: src.map,
    normalMap: src.normalMap,
    normalScale: src.normalScale.clone(),
    roughnessMap: src.roughnessMap,
    metalnessMap: src.metalnessMap,
    emissive: src.emissive.clone(),
    emissiveMap: src.emissiveMap,
    emissiveIntensity: src.emissiveIntensity,
    roughness: src.roughness,
    metalness: src.metalness,
    alphaMap: src.alphaMap,
    alphaTest: src.alphaTest,
    transparent: src.transparent,
    opacity: src.opacity,
    side: src.side,
    vertexColors: src.vertexColors,
    envMapIntensity: src.envMapIntensity,
    ...overrides,
  });
  return phys;
}

/**
 * Unified composable Man Cave v3 shader enhancer for Three.js 0.172:
 * - Baked Cycles GI (`bakedGI`): wires UV2 lightMap + AO, strips BOTH PMREM `iblIrradiance` AND
 *   dynamic `LightProbe` SH irradiance on baked static surfaces so Cycles GI never gets double-lit,
 *   while keeping dynamic shadows, specular/clearcoat, and LTC RectAreaLight reflections crisp!
 * - Lagarde Box-Projected Cubemap (`bpcem`): parallax-corrects world-space reflection vectors against
 *   `GARAGE_ROOM_BOUNDS` so glossy epoxy tabletop, glass, and metal reflections stay razor-anchored in 3D space!
 * - Kaplanyan-Hill Normal-Map Specular AA (`specularAA`): clamps screen-space normal variance to
 *   eliminate sub-pixel shimmer on mirror-gloss clearcoat edges!
 */
function applyGarageShaderEnhancements(
  mat: THREE.MeshStandardMaterial,
  opts: GarageShaderOptions,
): void {
  const { bakedGI, bpcem, specularAA } = opts;
  if (!bakedGI && !bpcem && !specularAA) return;

  if (bakedGI) {
    mat.lightMap = bakedGI.lightMap;
    mat.lightMapIntensity = bakedGI.lightMapIntensity;
    if (bakedGI.aoMap) {
      mat.aoMap = bakedGI.aoMap;
      mat.aoMapIntensity = bakedGI.aoMapIntensity;
    }
  }

  const key = [
    'garage-v4',
    bakedGI ? (bakedGI.aoMap ? 'gi-ao' : 'gi') : 'nogi',
    bpcem ? 'bpcem' : 'nobpcem',
    specularAA ? 'aa' : 'noaa',
  ].join('-');
  mat.customProgramCacheKey = () => key;

  mat.onBeforeCompile = (shader) => {
    if (bpcem) {
      shader.uniforms.uBpcemBoxMin = {
        value: new THREE.Vector3(bpcem.boxMin[0], bpcem.boxMin[1], bpcem.boxMin[2]),
      };
      shader.uniforms.uBpcemBoxMax = {
        value: new THREE.Vector3(bpcem.boxMax[0], bpcem.boxMax[1], bpcem.boxMax[2]),
      };
      shader.uniforms.uBpcemProbePos = {
        value: new THREE.Vector3(bpcem.probePos[0], bpcem.probePos[1], bpcem.probePos[2]),
      };

      shader.vertexShader = shader.vertexShader
        .replace(
          '#include <common>',
          '#include <common>\nvarying vec3 vBpcemWorldPos;',
        )
        .replace(
          '#include <worldpos_vertex>',
          /* glsl */ `
          #include <worldpos_vertex>
          vec4 bpcemWorldPos = vec4( transformed, 1.0 );
          #ifdef USE_BATCHING
            bpcemWorldPos = batchingMatrix * bpcemWorldPos;
          #endif
          #ifdef USE_INSTANCING
            bpcemWorldPos = instanceMatrix * bpcemWorldPos;
          #endif
          vBpcemWorldPos = ( modelMatrix * bpcemWorldPos ).xyz;
          `,
        );

      const bpcemPreamble = /* glsl */ `
      varying vec3 vBpcemWorldPos;
      uniform vec3 uBpcemBoxMin;
      uniform vec3 uBpcemBoxMax;
      uniform vec3 uBpcemProbePos;

      vec3 parallaxCorrectBpcem( const in vec3 worldDir, const in vec3 worldPos ) {
        vec3 p = clamp( worldPos, uBpcemBoxMin + vec3( 0.02 ), uBpcemBoxMax - vec3( 0.02 ) );
        vec3 nDir = normalize( worldDir );
        vec3 safeDir = vec3(
          abs( nDir.x ) < 1e-5 ? ( nDir.x < 0.0 ? -1e-5 : 1e-5 ) : nDir.x,
          abs( nDir.y ) < 1e-5 ? ( nDir.y < 0.0 ? -1e-5 : 1e-5 ) : nDir.y,
          abs( nDir.z ) < 1e-5 ? ( nDir.z < 0.0 ? -1e-5 : 1e-5 ) : nDir.z
        );
        vec3 tMax = ( uBpcemBoxMax - p ) / safeDir;
        vec3 tMin = ( uBpcemBoxMin - p ) / safeDir;
        vec3 tFar = max( tMax, tMin );
        float dist = max( min( min( tFar.x, tFar.y ), tFar.z ), 0.0 );
        vec3 hitPos = p + nDir * dist;
        vec3 corr = hitPos - uBpcemProbePos;
        float len = length( corr );
        return len > 1e-5 ? corr / len : nDir;
      }
      `;

      const patchedEnvChunk = THREE.ShaderChunk.envmap_physical_pars_fragment.replace(
        'reflectVec = inverseTransformDirection( reflectVec, viewMatrix );',
        'reflectVec = inverseTransformDirection( reflectVec, viewMatrix );\nreflectVec = parallaxCorrectBpcem( reflectVec, vBpcemWorldPos );',
      );

      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <envmap_physical_pars_fragment>',
        `${bpcemPreamble}\n${patchedEnvChunk}`,
      );
    }

    if (specularAA) {
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <lights_physical_fragment>',
        /* glsl */ `
        #include <lights_physical_fragment>
        {
          vec3 aaDndu = dFdx( normal );
          vec3 aaDndv = dFdy( normal );
          float aaVar = 0.25 * ( dot( aaDndu, aaDndu ) + dot( aaDndv, aaDndv ) );
          float aaKernel = min( 2.0 * aaVar, 0.16 );
          material.roughness = sqrt( clamp( material.roughness * material.roughness + aaKernel, 0.0028, 1.0 ) );
          #ifdef USE_CLEARCOAT
            vec3 aaCcDu = dFdx( clearcoatNormal );
            vec3 aaCcDv = dFdy( clearcoatNormal );
            float aaCcVar = 0.25 * ( dot( aaCcDu, aaCcDu ) + dot( aaCcDv, aaCcDv ) );
            float aaCcKernel = min( 2.0 * aaCcVar, 0.12 );
            material.clearcoatRoughness = sqrt( clamp( material.clearcoatRoughness * material.clearcoatRoughness + aaCcKernel, 0.0028, 1.0 ) );
          #endif
        }
        `,
      );
    }

    if (bakedGI) {
      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <lights_fragment_begin>',
          THREE.ShaderChunk.lights_fragment_begin.replace(
            'irradiance += getLightProbeIrradiance( lightProbe, geometryNormal );',
            '/* baked Cycles lightMap owns diffuse GI; skip dynamic LightProbe SH on static room meshes */',
          ),
        )
        .replace(
          '#include <lights_fragment_maps>',
          THREE.ShaderChunk.lights_fragment_maps.replace(
            'iblIrradiance += getIBLIrradiance( geometryNormal );',
            '/* baked Cycles lightMap owns diffuse GI */',
          ),
        )
        .replace(
          '#include <lights_fragment_end>',
          // Keep dynamic player/board shadows & live specular/clearcoat/LTC intact while attenuating directDiffuse
          // on baked static surfaces so dynamic lights never wash out Cycles GI contrast!
          '#include <lights_fragment_end>\nreflectedLight.directDiffuse *= 0.26;',
        )
        .replace(
          '#include <aomap_fragment>',
          THREE.ShaderChunk.aomap_fragment.replace(
            'reflectedLight.indirectDiffuse *= ambientOcclusion;',
            '/* Cycles GI already contains diffuse AO; aoMap drives specular & clearcoat occlusion */',
          ),
        );
    }
  };
  mat.needsUpdate = true;
}

/**
 * Photorealistic enclosed "The Man Cave" garage setting module:
 * - Loads Blender 4.5 Cycles-baked garage_room.glb + UV2 lightMap + AO + 360° garage_env.hdr PMREM
 * - Upgrades hero materials (clearcoated Beer Pong Table, Fridge/CRT glass, selective-bloom bulbs & fridge LED)
 * - Blends live dynamic shadow-casting indoor key light + icy-cyan fridge & arcade CRT fill seamlessly
 * - Falls back gracefully to an enclosed placeholder room if garage_room.glb is not yet baked.
 */
export class GarageEnvironment implements EnvironmentSettingModule {
  public readonly id = 'garage';
  public readonly root = new THREE.Group();
  public readonly supportedThemes: readonly ThemeId[] = ['garage'];

  private assets: HolyBoardAssets;
  private metadata: SettingMetadata;
  private hasBakedLightMap = false;

  // Dedicated dynamic indoor accent lights (non-shadow for 60fps mobile)
  private fridgePointLight: THREE.PointLight;
  private fridgeRectLight: THREE.RectAreaLight;
  private arcadePointLight: THREE.PointLight;
  private baseFridgeLightIntensity = 1.45;
  private baseFridgeRectIntensity = 2.2;
  private baseArcadeLightIntensity = 0.85;

  // Dynamic 3x2x4 SH irradiance probe grid for players, FPV hands, HolyBoards & spinning steel washers
  private shGrid: GarageShGrid | null = null;
  private lightProbe: THREE.LightProbe | null = null;
  private readonly defaultProbeFocus = new THREE.Vector3(0, 1.15, 0);

  // GPU-animated floating dust motes & subtle view-angle-faded volumetric light cones
  private dustUniforms = {
    uTime: { value: 0 },
    uPixelRatio: { value: 1 },
  };
  private fridgeConePulseUniform: { value: number } | null = null;

  // Animated emissive material handles for living CRT flicker & subtle fridge/bulb life
  private bulbEmissives: AnimatedEmissive[] = [];
  private fridgeEmissives: AnimatedEmissive[] = [];
  private arcadeScreenEmissives: AnimatedEmissive[] = [];
  private arcadeMarqueeEmissives: AnimatedEmissive[] = [];

  constructor(assets: HolyBoardAssets) {
    this.assets = assets;
    this.root.name = 'GarageManCaveRoot';

    // Initialize LTC lookup textures once before mounting our RectAreaLight beverage fridge!
    ensureRectAreaLightUniforms();

    // Sync exposure preset with garage_bake_meta.json if provided by the Blender baker
    const meta = assets.garage.meta;
    this.metadata = {
      ...GARAGE_METADATA,
      postProcessing: {
        ...GARAGE_METADATA.postProcessing,
        toneMappingExposure:
          typeof meta?.exposure === 'number'
            ? meta.exposure
            : GARAGE_METADATA.postProcessing.toneMappingExposure,
      },
    };

    // Dedicated living indoor accent lights:
    // 1) Subtle lower floor cyan spill near fridge door base
    this.fridgePointLight = new THREE.PointLight(0x46f0ff, 0, 4.4, 2.0);
    this.fridgePointLight.position.set(2.72, 0.48, -0.95);
    this.root.add(this.fridgePointLight);

    // 2) Real LTC RectAreaLight positioned flush at the glowing beverage fridge glass door (x = 2.92m),
    //    shining -X across the epoxy K R A Z Beer Pong tabletop & steel washers with translucent cyan sheen!
    this.fridgeRectLight = new THREE.RectAreaLight(0x32e6ff, 0, 0.44, 0.78);
    this.fridgeRectLight.position.set(2.92, 0.64, -0.95);
    this.fridgeRectLight.lookAt(0.0, 0.64, -0.95);
    this.root.add(this.fridgeRectLight);

    this.arcadePointLight = new THREE.PointLight(0x58a8ff, 0, 2.6, 2.0);
    this.arcadePointLight.position.set(-1.92, 1.24, -0.22);
    this.root.add(this.arcadePointLight);

    // Optional 3x2x4 Cycles SH irradiance probe grid for dynamic actors (graceful no-op if not yet baked)
    if (isValidShGrid(meta?.shGrid)) {
      this.shGrid = meta.shGrid;
      this.lightProbe = new THREE.LightProbe(new THREE.SphericalHarmonics3(), 0);
      this.root.add(this.lightProbe);
    }

    if (assets.garage.room) {
      this.mountBakedGarageRoom(assets.garage.room);
    } else {
      this.buildFallbackGarageRoom();
    }

    this.buildAtmosphericDustMotes();
    this.buildVolumetricLightCones();

    this.root.visible = false;
  }

  public getMetadata(_theme: ThemeId): SettingMetadata {
    return this.metadata;
  }

  public getGroundHeight(_x: number, _z: number): number {
    return 0;
  }

  private mountBakedGarageRoom(roomGlb: THREE.Group): void {
    const { lightMap, aoMap, pongEnvMap, meta } = this.assets.garage;
    this.hasBakedLightMap = Boolean(lightMap);

    // Calibrated inverse of Cycles DIFFUSE bake (soft-knee K=4.0):
    // Blender Cycles DIFFUSE (Color=False) outputs `irradiance / PI` (unit-albedo Lambertian radiance),
    // while Three.js 0.172 RE_IndirectDiffuse applies `BRDF_Lambert = RECIPROCAL_PI * diffuseColor`.
    // Multiplying the K-calibrated intensity (3.6) by Math.PI restores exact 1:1 Cycles GI luminance!
    const baseLightMapIntensity =
      typeof meta?.lightMapIntensity === 'number'
        ? meta.lightMapIntensity
        : typeof meta?.lightMapSoftKneeK === 'number'
          ? Math.min(3.85, Math.max(2.6, meta.lightMapSoftKneeK * 0.9))
          : 3.6;
    const lightMapIntensity = baseLightMapIntensity * Math.PI;
    const aoMapIntensity = typeof meta?.aoMapIntensity === 'number' ? meta.aoMapIntensity : 0.75;

    const processedCache = new Map<string, THREE.Material>();

    const processMaterial = (
      orig: THREE.Material,
      hasUv1: boolean,
      mesh: THREE.Mesh,
    ): THREE.Material => {
      const name = orig.name || '';
      const lower = name.toLowerCase();
      const cacheKey = `${orig.uuid}:${hasUv1 ? 'uv1' : 'no'}`;
      const cached = processedCache.get(cacheKey);
      if (cached) {
        if (
          lower.includes('bulbemissive') ||
          lower.includes('fridgeglow') ||
          lower.includes('fridgeglass') ||
          lower.includes('crtglass') ||
          lower.includes('arcadescreenglow') ||
          lower.includes('arcademarqueeglow') ||
          lower.includes('garagedoorwindow') ||
          lower.includes('redcupshade') ||
          lower.includes('whitecupshade')
        ) {
          mesh.receiveShadow = false;
        }
        return cached;
      }

      if (!(orig as THREE.MeshStandardMaterial).isMeshStandardMaterial) {
        processedCache.set(cacheKey, orig);
        return orig;
      }

      let mat: THREE.MeshStandardMaterial = orig as THREE.MeshStandardMaterial;

      // 1. Selective AgX Bloom Emissives (toneMapped: false on light cores, NEVER receive lightMap or shadows!)
      if (lower.includes('bulbemissive')) {
        mat.toneMapped = false;
        mat.emissive.setHex(0xffd288);
        mat.emissiveIntensity = 4.4;
        mat.roughness = 0.14;
        mat.envMapIntensity = 0.75;
        mat.needsUpdate = true;
        mesh.castShadow = false;
        mesh.receiveShadow = false;
        this.bulbEmissives.push({ mat, baseIntensity: mat.emissiveIntensity });
        processedCache.set(cacheKey, mat);
        return mat;
      }

      if (lower.includes('fridgeglow_led')) {
        mat.toneMapped = false;
        if (mat.emissive.getHex() === 0x000000) mat.emissive.setHex(0xb5ffff);
        mat.emissiveIntensity = 4.8;
        mat.roughness = 0.15;
        mat.envMapIntensity = 0.45;
        mat.needsUpdate = true;
        mesh.castShadow = false;
        mesh.receiveShadow = false;
        this.fridgeEmissives.push({ mat, baseIntensity: mat.emissiveIntensity });
        processedCache.set(cacheKey, mat);
        return mat;
      }

      if (lower.includes('fridgeglow')) {
        mat.toneMapped = false;
        if (mat.emissive.getHex() === 0x000000) mat.emissive.setHex(0x64f2ff);
        mat.emissiveIntensity = 2.8;
        mat.roughness = 0.25;
        mat.envMapIntensity = 0.45;
        mat.needsUpdate = true;
        mesh.castShadow = false;
        mesh.receiveShadow = false;
        this.fridgeEmissives.push({ mat, baseIntensity: mat.emissiveIntensity });
        processedCache.set(cacheKey, mat);
        return mat;
      }

      if (lower.includes('redcupshade')) {
        // Keep toneMapped: true so AgX preserves rich cherry-crimson red instead of bleaching to pale pink!
        mat.toneMapped = true;
        mat.color.setHex(0xb0120c);
        mat.emissive.setHex(0xd4140a);
        mat.emissiveIntensity = 0.85;
        mat.roughness = 0.2;
        mat.envMapIntensity = 0.75;
        mat.needsUpdate = true;
        mesh.castShadow = false;
        mesh.receiveShadow = false;
        processedCache.set(cacheKey, mat);
        return mat;
      }

      if (lower.includes('whitecupshade')) {
        mat.toneMapped = true;
        mat.emissive.setHex(0xebb268);
        mat.emissiveIntensity = 0.78;
        mat.roughness = 0.24;
        mat.envMapIntensity = 0.65;
        mat.needsUpdate = true;
        mesh.castShadow = false;
        mesh.receiveShadow = false;
        processedCache.set(cacheKey, mat);
        return mat;
      }

      if (lower.includes('garagedoorwindow')) {
        mat.roughness = 0.25;
        mat.envMapIntensity = 0.7;
        mat.needsUpdate = true;
        mesh.castShadow = false;
        mesh.receiveShadow = false;
        processedCache.set(cacheKey, mat);
        return mat;
      }

      if (lower.includes('arcadescreenglow')) {
        mat.toneMapped = false;
        if (!mat.emissiveMap && mat.map) {
          mat.emissiveMap = mat.map;
          mat.emissive.setHex(0xffffff);
        } else if (mat.emissive.getHex() === 0x000000) {
          mat.emissive.setHex(0xffffff);
        }
        mat.emissiveIntensity = 1.45;
        mat.roughness = 0.12;
        mat.envMapIntensity = 0.9;
        mat.needsUpdate = true;
        mesh.castShadow = false;
        mesh.receiveShadow = false;
        this.arcadeScreenEmissives.push({ mat, baseIntensity: mat.emissiveIntensity });
        processedCache.set(cacheKey, mat);
        return mat;
      }

      if (lower.includes('arcademarqueeglow')) {
        mat.toneMapped = false;
        if (!mat.emissiveMap && mat.map) {
          mat.emissiveMap = mat.map;
          mat.emissive.setHex(0xffffff);
        } else if (mat.emissive.getHex() === 0x000000) {
          mat.emissive.setHex(0xffe4b8);
        }
        mat.emissiveIntensity = 1.9;
        mat.roughness = 0.18;
        mat.envMapIntensity = 0.6;
        mat.needsUpdate = true;
        mesh.castShadow = false;
        mesh.receiveShadow = false;
        this.arcadeMarqueeEmissives.push({ mat, baseIntensity: mat.emissiveIntensity });
        processedCache.set(cacheKey, mat);
        return mat;
      }

      // 2. Hero Physical Glass & High-Gloss Clearcoat Contrast Upgrades + BPCEM & Specular AA!
      let bpcemOpts: GarageBpcemOptions | undefined;
      let enableSpecularAA = false;

      if (lower.includes('pongtablegloss')) {
        const phys = (mat as THREE.MeshPhysicalMaterial).isMeshPhysicalMaterial
          ? (mat as THREE.MeshPhysicalMaterial)
          : upgradeToPhysicalMaterial(mat, {});
        // Glossy epoxy bar coat catching translucent icy-cyan fridge sheen while keeping K R A Z crisp & legible!
        phys.roughness = phys.roughnessMap ? 0.28 : 0.08;
        phys.metalness = 0.0;
        phys.clearcoat = 1.0;
        phys.clearcoatRoughness = 0.055;
        phys.reflectivity = 1.0;
        phys.ior = 1.58;
        phys.envMapIntensity = 1.25;
        if (pongEnvMap) {
          phys.envMap = pongEnvMap;
        }
        bpcemOpts = {
          probePos: pongEnvMap ? PONG_PROBE_CENTER : ROOM_PROBE_CENTER,
          boxMin: GARAGE_BPCEM_MIN,
          boxMax: pongEnvMap ? PONG_BPCEM_MAX : GARAGE_BPCEM_MAX,
        };
        enableSpecularAA = true;
        mat = phys;
      } else if (lower.includes('fridgeglass')) {
        const phys = upgradeToPhysicalMaterial(mat, {
          color: new THREE.Color(0xdffaff),
          roughness: 0.05,
          metalness: 0.0,
          clearcoat: 1.0,
          clearcoatRoughness: 0.04,
          reflectivity: 1.0,
          transparent: true,
          opacity: Math.min(mat.opacity > 0.05 ? mat.opacity : 0.22, 0.26),
          depthWrite: false,
          envMapIntensity: 1.45,
        });
        applyGarageShaderEnhancements(phys, {
          bpcem: {
            probePos: ROOM_PROBE_CENTER,
            boxMin: GARAGE_BPCEM_MIN,
            boxMax: GARAGE_BPCEM_MAX,
          },
        });
        mesh.castShadow = false;
        mesh.receiveShadow = false;
        processedCache.set(cacheKey, phys);
        return phys;
      } else if (lower.includes('crtglass')) {
        const phys = upgradeToPhysicalMaterial(mat, {
          roughness: 0.05,
          metalness: 0.0,
          clearcoat: 1.0,
          clearcoatRoughness: 0.05,
          reflectivity: 1.0,
          envMapIntensity: 1.3,
        });
        applyGarageShaderEnhancements(phys, {
          bpcem: {
            probePos: ROOM_PROBE_CENTER,
            boxMin: GARAGE_BPCEM_MIN,
            boxMax: GARAGE_BPCEM_MAX,
          },
        });
        mesh.castShadow = false;
        mesh.receiveShadow = false;
        processedCache.set(cacheKey, phys);
        return phys;
      } else if (lower.includes('frameglass')) {
        const phys = upgradeToPhysicalMaterial(mat, {
          roughness: 0.05,
          metalness: 0.0,
          clearcoat: 1.0,
          clearcoatRoughness: 0.05,
          envMapIntensity: 1.25,
        });
        bpcemOpts = {
          probePos: ROOM_PROBE_CENTER,
          boxMin: GARAGE_BPCEM_MIN,
          boxMax: GARAGE_BPCEM_MAX,
        };
        mat = phys;
      } else if (
        lower.includes('couch') &&
        (lower.includes('fabric') || lower.includes('stripe') || lower.includes('pillow'))
      ) {
        const phys = upgradeToPhysicalMaterial(mat, {
          roughness: Math.max(mat.roughness, 0.9),
          metalness: 0.0,
          sheen: 0.48,
          sheenRoughness: 0.84,
          sheenColor: new THREE.Color(0x755b48),
          envMapIntensity: 0.32,
        });
        mat = phys;
      } else if (lower.includes('carpet')) {
        mat.roughness = Math.max(mat.roughness, 0.91);
        mat.envMapIntensity = 0.28;
      } else if (lower.includes('drywall') || lower.includes('ceiling') || lower.includes('mural')) {
        mat.roughness = Math.max(mat.roughness, 0.86);
        mat.envMapIntensity = 0.22;
      } else if (
        lower.includes('track') ||
        lower.includes('galvanized') ||
        lower.includes('steel') ||
        lower.includes('chrome') ||
        lower.includes('brass') ||
        lower.startsWith('can') ||
        mat.metalness >= 0.45
      ) {
        mat.envMapIntensity = Math.max(mat.envMapIntensity, 1.25);
        bpcemOpts = {
          probePos: ROOM_PROBE_CENTER,
          boxMin: GARAGE_BPCEM_MIN,
          boxMax: GARAGE_BPCEM_MAX,
        };
      } else if (lower.includes('tin') || lower.includes('sign')) {
        mat.envMapIntensity = Math.max(mat.envMapIntensity, 0.95);
        bpcemOpts = {
          probePos: ROOM_PROBE_CENTER,
          boxMin: GARAGE_BPCEM_MIN,
          boxMax: GARAGE_BPCEM_MAX,
        };
      }

      // 3. Wire unified Cycles UV2 Baked GI Lightmap + Specular AO + Lagarde BPCEM + Specular AA!
      applyGarageShaderEnhancements(mat, {
        bakedGI:
          hasUv1 && lightMap
            ? { lightMap, lightMapIntensity, aoMap, aoMapIntensity }
            : undefined,
        bpcem: bpcemOpts,
        specularAA: enableSpecularAA,
      });

      processedCache.set(cacheKey, mat);
      return mat;
    };

    roomGlb.traverse((obj) => {
      if (!(obj as THREE.Mesh).isMesh) return;
      const mesh = obj as THREE.Mesh;
      mesh.castShadow = false;
      mesh.receiveShadow = true;

      const hasUv1 = Boolean(mesh.geometry?.getAttribute('uv1'));

      if (Array.isArray(mesh.material)) {
        mesh.material = mesh.material.map((m) => processMaterial(m, hasUv1, mesh));
      } else if (mesh.material) {
        mesh.material = processMaterial(mesh.material, hasUv1, mesh);
      }
    });

    this.root.add(roomGlb);
  }

  /**
   * Lightweight graceful enclosed room fallback used ONLY if garage_room.glb has not been exported yet.
   * Matches exact room coordinates X∈[-2.85, +3.55], Z∈[-4.25, +4.25], Y∈[0, 2.88].
   */
  private buildFallbackGarageRoom(): void {
    const { minX, maxX, minZ, maxZ, ceilingY } = GARAGE_ROOM_BOUNDS;
    const width = maxX - minX;
    const depth = maxZ - minZ;
    const centerX = (minX + maxX) / 2;
    const centerZ = (minZ + maxZ) / 2;

    const carpetTex = this.assets.textures.carpet;
    const floorMat = new THREE.MeshStandardMaterial({
      color: 0xb8a48c,
      normalMap: carpetTex.normalMap,
      normalScale: new THREE.Vector2(0.8, 0.8),
      roughnessMap: carpetTex.roughnessMap,
      aoMap: carpetTex.aoMap,
      aoMapIntensity: 0.75,
      roughness: 0.94,
      metalness: 0.0,
      envMapIntensity: 0.3,
    });
    const floor = new THREE.Mesh(new THREE.PlaneGeometry(width, depth), floorMat);
    floor.rotation.x = -Math.PI / 2;
    floor.position.set(centerX, 0, centerZ);
    floor.receiveShadow = true;
    this.root.add(floor);

    const wallMat = new THREE.MeshStandardMaterial({
      color: 0xd8d1c5,
      roughness: 0.88,
      metalness: 0.0,
      envMapIntensity: 0.25,
    });

    // North, South, West, East walls & ceiling (castShadow = false so ceiling never blocks key light)
    const northWall = new THREE.Mesh(new THREE.PlaneGeometry(width, ceilingY), wallMat);
    northWall.position.set(centerX, ceilingY / 2, minZ);
    northWall.receiveShadow = true;
    this.root.add(northWall);

    const southWall = new THREE.Mesh(new THREE.PlaneGeometry(width, ceilingY), wallMat);
    southWall.rotation.y = Math.PI;
    southWall.position.set(centerX, ceilingY / 2, maxZ);
    southWall.receiveShadow = true;
    this.root.add(southWall);

    const westWall = new THREE.Mesh(new THREE.PlaneGeometry(depth, ceilingY), wallMat);
    westWall.rotation.y = Math.PI / 2;
    westWall.position.set(minX, ceilingY / 2, centerZ);
    westWall.receiveShadow = true;
    this.root.add(westWall);

    const eastWall = new THREE.Mesh(new THREE.PlaneGeometry(depth, ceilingY), wallMat);
    eastWall.rotation.y = -Math.PI / 2;
    eastWall.position.set(maxX, ceilingY / 2, centerZ);
    eastWall.receiveShadow = true;
    this.root.add(eastWall);

    const ceiling = new THREE.Mesh(new THREE.PlaneGeometry(width, depth), wallMat);
    ceiling.rotation.x = Math.PI / 2;
    ceiling.position.set(centerX, ceilingY, centerZ);
    this.root.add(ceiling);

    // Fallback icy-cyan mini-fridge glow proxy on East wall + warm ceiling string bulbs
    const fridgeGlowMat = new THREE.MeshStandardMaterial({
      color: 0xdffcff,
      emissive: new THREE.Color(0x5ef2ff),
      emissiveIntensity: 2.8,
      roughness: 0.2,
      toneMapped: false,
    });
    const fridgeBox = new THREE.Mesh(new THREE.BoxGeometry(0.54, 0.86, 0.58), fridgeGlowMat);
    fridgeBox.position.set(3.23, 0.43, -0.95);
    this.root.add(fridgeBox);
    this.fridgeEmissives.push({ mat: fridgeGlowMat, baseIntensity: 2.8 });

    const bulbMat = new THREE.MeshStandardMaterial({
      color: 0xfff0d4,
      emissive: new THREE.Color(0xffbc66),
      emissiveIntensity: 3.6,
      roughness: 0.16,
      toneMapped: false,
    });
    const bulbGeo = new THREE.SphereGeometry(0.036, 8, 8);
    for (let iz = -3; iz <= 3; iz++) {
      for (const ix of [-1.6, 0.3, 2.1]) {
        const b = new THREE.Mesh(bulbGeo, bulbMat);
        b.position.set(ix, 2.66, iz * 1.05);
        this.root.add(b);
      }
    }
    this.bulbEmissives.push({ mat: bulbMat, baseIntensity: 3.6 });
  }

  /**
   * 120 GPU-animated floating Man Cave dust motes (`THREE.Points`, zero CPU per-frame loop!):
   * Warm 2700K tungsten amber drifting through the court, transitioning smoothly to icy-cyan near x > 1.7 by the fridge!
   */
  private buildAtmosphericDustMotes(): void {
    const count = 120;
    const positions = new Float32Array(count * 3);
    const phases = new Float32Array(count * 3); // x: phase, y: drift speed, z: base point size

    let seed = 602214;
    const rand = () => {
      seed = (seed * 16807) % 2147483647;
      return (seed - 1) / 2147483646;
    };

    for (let i = 0; i < count; i++) {
      // Distribute across interior play lane, pong/fridge zone, and cozy overhead string-light pools
      const x = -2.25 + rand() * 5.25; // [-2.25, +3.00]
      const y = 0.38 + Math.pow(rand(), 0.78) * 2.18; // [0.38, 2.56], weighted slightly richer aloft
      const z = -3.65 + rand() * 7.3; // [-3.65, +3.65]
      positions[i * 3] = x;
      positions[i * 3 + 1] = y;
      positions[i * 3 + 2] = z;

      phases[i * 3] = rand() * Math.PI * 2;
      phases[i * 3 + 1] = 0.22 + rand() * 0.38;
      phases[i * 3 + 2] = 2.6 + rand() * 3.4;
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geo.setAttribute('aPhase', new THREE.BufferAttribute(phases, 3));

    const mat = new THREE.ShaderMaterial({
      uniforms: this.dustUniforms,
      vertexShader: /* glsl */ `
        attribute vec3 aPhase;
        uniform float uTime;
        uniform float uPixelRatio;
        varying vec3 vColor;
        varying float vAlpha;

        void main() {
          float t = uTime * aPhase.y + aPhase.x;
          vec3 p = position;
          p.x += sin( t * 0.85 + position.z * 0.7 ) * 0.14;
          p.y += sin( t * 0.55 + position.x * 0.9 ) * 0.11 + cos( t * 0.31 ) * 0.05;
          p.z += cos( t * 0.72 + position.y * 1.1 ) * 0.14;

          vec4 worldPos = modelMatrix * vec4( p, 1.0 );
          vec4 mvPos = viewMatrix * worldPos;

          // Warm 2700K amber across the lane transitioning to icy-cyan near x > 1.7 by the beverage fridge
          float fridgeMix = smoothstep( 1.45, 2.45, worldPos.x ) * ( 1.0 - smoothstep( 0.85, 2.55, abs( worldPos.z + 0.95 ) ) );
          float arcadeMix = smoothstep( -1.35, -2.25, worldPos.x ) * ( 1.0 - smoothstep( 0.65, 2.0, abs( worldPos.z + 0.22 ) ) );
          vec3 warmCol = vec3( 1.0, 0.78, 0.48 );
          vec3 cyanCol = vec3( 0.44, 0.95, 1.0 );
          vec3 arcadeCol = vec3( 0.52, 0.74, 1.0 );
          vColor = mix( warmCol, cyanCol, fridgeMix );
          vColor = mix( vColor, arcadeCol, arcadeMix * 0.55 );

          // Gentle twinkle + soft near-camera & boundary fade so dust never distracts in FPV
          float viewDist = max( 0.2, -mvPos.z );
          float nearFade = smoothstep( 0.45, 1.25, viewDist );
          float farFade = 1.0 - smoothstep( 6.0, 10.0, viewDist );
          float twinkle = 0.45 + 0.55 * sin( uTime * ( 0.9 + aPhase.y * 1.4 ) + aPhase.x * 3.1 );
          float poolBoost = mix( 0.72, 1.15, max( smoothstep( 1.35, 2.45, worldPos.y ), fridgeMix ) );
          vAlpha = 0.24 * twinkle * nearFade * farFade * poolBoost;

          gl_PointSize = clamp( aPhase.z * uPixelRatio * ( 2.2 / viewDist ), 1.4, 8.5 );
          gl_Position = projectionMatrix * mvPos;
        }
      `,
      fragmentShader: /* glsl */ `
        varying vec3 vColor;
        varying float vAlpha;

        void main() {
          vec2 d = gl_PointCoord - vec2( 0.5 );
          float r2 = dot( d, d );
          if ( r2 > 0.25 ) discard;
          float soft = exp( -r2 * 18.0 );
          float a = vAlpha * soft;
          gl_FragColor = vec4( vColor, a );
        }
      `,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });

    const dustPoints = new THREE.Points(geo, mat);
    dustPoints.name = 'GarageDustMotes';
    dustPoints.frustumCulled = false;
    this.root.add(dustPoints);
  }

  /**
   * 5 subtle view-angle-faded additive Volumetric Light Cones spilling gently from:
   * - 3 hero overhead string-light clusters (North court, South court, Center/Pong table)
   * - 1 icy-cyan beverage fridge door beam
   * - 1 South twilight garage-door window shaft
   */
  private buildVolumetricLightCones(): void {
    const createCone = (cfg: {
      name: string;
      origin: [number, number, number];
      target: [number, number, number];
      topRadius: number;
      bottomRadius: number;
      height: number;
      colorHex: number;
      opacity: number;
      scale?: [number, number, number];
      trackFridgePulse?: boolean;
    }) => {
      // Open-ended frustum extending from y = 0 (source) down to y = -height (far end)
      const geo = new THREE.CylinderGeometry(cfg.topRadius, cfg.bottomRadius, cfg.height, 28, 1, true);
      geo.translate(0, -cfg.height * 0.5, 0);

      const pulseUniform = { value: 1.0 };
      if (cfg.trackFridgePulse) {
        this.fridgeConePulseUniform = pulseUniform;
      }

      const mat = new THREE.ShaderMaterial({
        uniforms: {
          uColor: { value: new THREE.Color(cfg.colorHex) },
          uOpacity: { value: cfg.opacity },
          uPulse: pulseUniform,
        },
        vertexShader: /* glsl */ `
          varying vec3 vNormalView;
          varying vec3 vViewDir;
          varying vec2 vConeUv;
          varying float vViewDist;

          void main() {
            vConeUv = uv;
            vec4 mvPos = modelViewMatrix * vec4( position, 1.0 );
            vNormalView = normalize( normalMatrix * normal );
            vViewDir = normalize( -mvPos.xyz );
            vViewDist = length( mvPos.xyz );
            gl_Position = projectionMatrix * mvPos;
          }
        `,
        fragmentShader: /* glsl */ `
          uniform vec3 uColor;
          uniform float uOpacity;
          uniform float uPulse;
          varying vec3 vNormalView;
          varying vec3 vViewDir;
          varying vec2 vConeUv;
          varying float vViewDist;

          void main() {
            // Smooth silhouette Fresnel fade so volumetric edges dissolve completely into the room
            float viewFade = pow( abs( dot( normalize( vNormalView ), normalize( vViewDir ) ) ), 2.6 );
            // Soft source cap + smooth inverse falloff toward the floor/room
            float topSoft = smoothstep( 1.0, 0.84, vConeUv.y );
            float bottomFade = pow( smoothstep( 0.0, 0.88, vConeUv.y ), 1.45 );
            float nearCamFade = smoothstep( 0.4, 1.15, vViewDist );
            float alpha = uOpacity * uPulse * viewFade * topSoft * bottomFade * nearCamFade;
            gl_FragColor = vec4( uColor, alpha );
          }
        `,
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        side: THREE.FrontSide,
      });

      const mesh = new THREE.Mesh(geo, mat);
      mesh.name = cfg.name;
      mesh.position.set(cfg.origin[0], cfg.origin[1], cfg.origin[2]);

      const dir = new THREE.Vector3(
        cfg.target[0] - cfg.origin[0],
        cfg.target[1] - cfg.origin[1],
        cfg.target[2] - cfg.origin[2],
      ).normalize();
      mesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, -1, 0), dir);
      if (cfg.scale) {
        mesh.scale.set(cfg.scale[0], cfg.scale[1], cfg.scale[2]);
      }
      mesh.castShadow = false;
      mesh.receiveShadow = false;
      this.root.add(mesh);
    };

    // 1. North HolyBoard overhead string-light cluster
    createCone({
      name: 'VolCone_NorthCourt',
      origin: [0.0, 2.58, -2.35],
      target: [0.0, 0.2, -2.35],
      topRadius: 0.22,
      bottomRadius: 1.24,
      height: 2.32,
      colorHex: 0xffc272,
      opacity: 0.044,
    });

    // 2. South HolyBoard overhead string-light cluster
    createCone({
      name: 'VolCone_SouthCourt',
      origin: [0.0, 2.58, 2.35],
      target: [0.0, 0.2, 2.35],
      topRadius: 0.22,
      bottomRadius: 1.24,
      height: 2.32,
      colorHex: 0xffc272,
      opacity: 0.042,
    });

    // 3. Center / Beer Pong overhead string-light cluster
    createCone({
      name: 'VolCone_CenterPong',
      origin: [0.92, 2.58, -0.38],
      target: [1.15, 0.25, -0.52],
      topRadius: 0.24,
      bottomRadius: 1.32,
      height: 2.3,
      colorHex: 0xffbe6b,
      opacity: 0.038,
    });

    // 4. Icy-cyan beverage fridge door beam spilling -X across the Beer Pong table & court
    createCone({
      name: 'VolCone_CyanFridge',
      origin: [2.92, 0.64, -0.95],
      target: [1.35, 0.44, -0.95],
      topRadius: 0.24,
      bottomRadius: 0.88,
      height: 1.72,
      colorHex: 0x38ecff,
      opacity: 0.044,
      trackFridgePulse: true,
    });

    // 5. South twilight garage door windows shaft
    createCone({
      name: 'VolCone_SouthTwilight',
      origin: [0.35, 2.18, 4.18],
      target: [0.35, 0.85, 2.35],
      topRadius: 0.44,
      bottomRadius: 1.12,
      height: 2.1,
      colorHex: 0x6ca2e8,
      opacity: 0.036,
      scale: [1.35, 1.0, 0.44],
    });
  }

  /**
   * Trilinearly interpolates the baked 3x2x4 Cycles SH irradiance probe grid (`idx = ix + dims[0] * (iy + dims[1] * iz)`)
   * into `lightProbe.sh` at `focusPos` (zero per-frame allocations; graceful no-op if `shGrid` isn't present).
   */
  public updateDynamicProbe(focusPos: THREE.Vector3): void {
    const grid = this.shGrid;
    const probe = this.lightProbe;
    if (!grid || !probe || !this.root.visible) return;

    const [nx, ny, nz] = grid.dims;
    const [minX, minY, minZ] = grid.min;
    const [maxX, maxY, maxZ] = grid.max;

    const spanX = Math.max(1e-5, maxX - minX);
    const spanY = Math.max(1e-5, maxY - minY);
    const spanZ = Math.max(1e-5, maxZ - minZ);

    const ux = THREE.MathUtils.clamp((focusPos.x - minX) / spanX, 0, 1) * (nx - 1);
    const uy = THREE.MathUtils.clamp((focusPos.y - minY) / spanY, 0, 1) * (ny - 1);
    const uz = THREE.MathUtils.clamp((focusPos.z - minZ) / spanZ, 0, 1) * (nz - 1);

    const x0 = Math.floor(ux);
    const y0 = Math.floor(uy);
    const z0 = Math.floor(uz);
    const x1 = Math.min(x0 + 1, nx - 1);
    const y1 = Math.min(y0 + 1, ny - 1);
    const z1 = Math.min(z0 + 1, nz - 1);

    const fx = ux - x0;
    const fy = uy - y0;
    const fz = uz - z0;

    const w000 = (1 - fx) * (1 - fy) * (1 - fz);
    const w100 = fx * (1 - fy) * (1 - fz);
    const w010 = (1 - fx) * fy * (1 - fz);
    const w110 = fx * fy * (1 - fz);
    const w001 = (1 - fx) * (1 - fy) * fz;
    const w101 = fx * (1 - fy) * fz;
    const w011 = (1 - fx) * fy * fz;
    const w111 = fx * fy * fz;

    const probes = grid.probes;
    const p000 = probes[x0 + nx * (y0 + ny * z0)];
    const p100 = probes[x1 + nx * (y0 + ny * z0)];
    const p010 = probes[x0 + nx * (y1 + ny * z0)];
    const p110 = probes[x1 + nx * (y1 + ny * z0)];
    const p001 = probes[x0 + nx * (y0 + ny * z1)];
    const p101 = probes[x1 + nx * (y0 + ny * z1)];
    const p011 = probes[x0 + nx * (y1 + ny * z1)];
    const p111 = probes[x1 + nx * (y1 + ny * z1)];

    if (!p000 || !p100 || !p010 || !p110 || !p001 || !p101 || !p011 || !p111) return;

    const coeffs = probe.sh.coefficients;
    for (let c = 0; c < 9; c++) {
      const c000 = p000[c];
      const c100 = p100[c];
      const c010 = p010[c];
      const c110 = p110[c];
      const c001 = p001[c];
      const c101 = p101[c];
      const c011 = p011[c];
      const c111 = p111[c];
      coeffs[c].set(
        c000[0] * w000 +
          c100[0] * w100 +
          c010[0] * w010 +
          c110[0] * w110 +
          c001[0] * w001 +
          c101[0] * w101 +
          c011[0] * w011 +
          c111[0] * w111,
        c000[1] * w000 +
          c100[1] * w100 +
          c010[1] * w010 +
          c110[1] * w110 +
          c001[1] * w001 +
          c101[1] * w101 +
          c011[1] * w011 +
          c111[1] * w111,
        c000[2] * w000 +
          c100[2] * w100 +
          c010[2] * w010 +
          c110[2] * w110 +
          c001[2] * w001 +
          c101[2] * w101 +
          c011[2] * w011 +
          c111[2] * w111,
      );
    }
  }

  public activate(_theme: ThemeId, ctx: EnvironmentActivationContext): void {
    this.root.visible = true;

    const meta = this.assets.garage.meta;
    const envIntensity =
      typeof meta?.envIntensity === 'number'
        ? meta.envIntensity
        : this.hasBakedLightMap
          ? 1.0
          : 0.85;

    // Enclosed cozy room — zero outdoor fog, deep dark backdrop, room-accurate Cycles PMREM IBL
    ctx.scene.fog = null;
    ctx.scene.background = new THREE.Color(0x0b0908);
    ctx.scene.backgroundIntensity = 1.0;
    ctx.scene.environment = this.assets.garage.env.envMap;
    ctx.scene.environmentIntensity = envIntensity;

    // Dedicated shadow-casting 2700K tungsten overhead key light for moving dynamic actors (players, HolyBoards, washers):
    // Static baked surfaces attenuate directDiffuse (0.26x) so grounded player/board shadows appear without washing out GI!
    ctx.sunLight.color.setHex(0xffc684);
    ctx.sunLight.intensity = this.hasBakedLightMap ? 0.54 : 1.85;
    ctx.sunLight.position.set(0.35, 2.74, -0.35);
    ctx.sunLight.shadow.camera.near = 0.2;
    ctx.sunLight.shadow.camera.far = 8.5;
    const d = 4.4;
    ctx.sunLight.shadow.camera.left = -d;
    ctx.sunLight.shadow.camera.right = d;
    ctx.sunLight.shadow.camera.top = d;
    ctx.sunLight.shadow.camera.bottom = -d;
    ctx.sunLight.shadow.bias = -0.0002;
    ctx.sunLight.shadow.normalBias = 0.014;
    ctx.sunLight.shadow.camera.updateProjectionMatrix();

    // Moody 2700K indoor ambient lift for dynamic characters/boards/hands (dialed back cleanly when 3x2x4 SH LightProbe is active!)
    ctx.hemiLight.color.setHex(0xffd09a);
    ctx.hemiLight.groundColor.setHex(0x22160e);
    ctx.hemiLight.intensity = this.lightProbe ? 0.06 : this.hasBakedLightMap ? 0.14 : 0.56;

    // Subtle icy-cyan East-side fill matching the beverage fridge glow across dynamic actors
    ctx.fillLight.color.setHex(0x6ceeff);
    ctx.fillLight.intensity = this.hasBakedLightMap ? 0.16 : 0.34;
    ctx.fillLight.position.set(3.2, 1.35, -0.95);

    ctx.bonfireLight.intensity = 0;
    ctx.porchLight.intensity = 0;

    this.baseFridgeLightIntensity = this.hasBakedLightMap ? 1.45 : 3.2;
    this.baseFridgeRectIntensity = this.hasBakedLightMap ? 2.2 : 3.4;
    this.baseArcadeLightIntensity = this.hasBakedLightMap ? 0.85 : 1.5;
    this.fridgePointLight.intensity = this.baseFridgeLightIntensity;
    this.fridgeRectLight.intensity = this.baseFridgeRectIntensity;
    this.arcadePointLight.intensity = this.baseArcadeLightIntensity;

    if (this.lightProbe) {
      this.lightProbe.intensity = 0.85;
      this.updateDynamicProbe(this.defaultProbeFocus);
    }

    this.dustUniforms.uPixelRatio.value =
      typeof window !== 'undefined' ? Math.min(window.devicePixelRatio || 1, 2) : 1;
  }

  public deactivate(): void {
    this.root.visible = false;
    this.fridgePointLight.intensity = 0;
    this.fridgeRectLight.intensity = 0;
    this.arcadePointLight.intensity = 0;
    if (this.lightProbe) {
      this.lightProbe.intensity = 0;
    }
  }

  public update(_dt: number, elapsed: number, _theme: ThemeId): void {
    if (!this.root.visible) return;

    this.dustUniforms.uTime.value = elapsed;

    // 1. Subtle living icy-cyan beverage fridge hum/pulse (LTC RectAreaLight + subtle floor spill + volumetric cone!)
    const fridgePulse =
      1.0 + Math.sin(elapsed * 1.45) * 0.028 + Math.sin(elapsed * 3.7 + 0.8) * 0.014;
    this.fridgePointLight.intensity = this.baseFridgeLightIntensity * fridgePulse;
    this.fridgeRectLight.intensity = this.baseFridgeRectIntensity * fridgePulse;
    if (this.fridgeConePulseUniform) {
      this.fridgeConePulseUniform.value = fridgePulse;
    }
    for (const entry of this.fridgeEmissives) {
      entry.mat.emissiveIntensity = entry.baseIntensity * fridgePulse;
    }

    // 2. Authentic gentle retro arcade CRT attract-mode luminance flicker
    const crtFlicker =
      0.95 +
      Math.sin(elapsed * 7.8) * 0.045 +
      Math.sin(elapsed * 19.3 + 1.4) * 0.032 +
      Math.cos(elapsed * 3.1) * 0.04;
    this.arcadePointLight.intensity = this.baseArcadeLightIntensity * crtFlicker;
    for (const entry of this.arcadeScreenEmissives) {
      entry.mat.emissiveIntensity = entry.baseIntensity * crtFlicker;
    }

    // 3. Subtle warm filament life on marquee & hanging red-cup string lights
    const marqueeShimmer = 0.985 + Math.sin(elapsed * 4.2 + 0.4) * 0.02;
    for (const entry of this.arcadeMarqueeEmissives) {
      entry.mat.emissiveIntensity = entry.baseIntensity * marqueeShimmer;
    }

    const bulbShimmer = 0.99 + Math.sin(elapsed * 2.1) * 0.015;
    for (const entry of this.bulbEmissives) {
      entry.mat.emissiveIntensity = entry.baseIntensity * bulbShimmer;
    }
  }
}
