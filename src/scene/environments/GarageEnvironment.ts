import * as THREE from 'three';
import type { ThemeId } from '../../game/types';
import type { HolyBoardAssets } from '../AssetLoader';
import type {
  CameraBounds,
  EnvironmentActivationContext,
  EnvironmentSettingModule,
  RoomWallBounds,
  SettingMetadata,
} from './types';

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
  },
};

interface AnimatedEmissive {
  mat: THREE.MeshStandardMaterial;
  baseIntensity: number;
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
 * Wires Blender Cycles pure-irradiance UV2 lightMap + AO map in Three.js 0.172.
 * Strips ONLY `iblIrradiance` on baked static surfaces so Cycles GI owns diffuse shadows cleanly
 * while PMREM keeps 100% crisp specular & clearcoat reflections!
 * (Dynamic players, HolyBoards & steel washers are NOT patched and receive full PMREM diffuse + dynamic shadows.)
 */
function applyGarageBakedGI(
  mat: THREE.MeshStandardMaterial,
  lightMap: THREE.Texture,
  lightMapIntensity: number,
  aoMap: THREE.Texture | null,
  aoMapIntensity: number,
): void {
  mat.lightMap = lightMap;
  mat.lightMapIntensity = lightMapIntensity;
  if (aoMap) {
    mat.aoMap = aoMap;
    mat.aoMapIntensity = aoMapIntensity;
  }
  const key = aoMap ? 'garage-baked-gi-ao-v3' : 'garage-baked-gi-v3';
  mat.customProgramCacheKey = () => key;
  mat.onBeforeCompile = (shader) => {
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <lights_fragment_maps>',
        THREE.ShaderChunk.lights_fragment_maps.replace(
          'iblIrradiance += getIBLIrradiance( geometryNormal );',
          '/* baked Cycles lightMap owns diffuse GI */',
        ),
      )
      .replace(
        '#include <lights_fragment_end>',
        // Keep dynamic player/board shadows & live specular/clearcoat intact while attenuating directDiffuse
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
  private fridgeSpecularLight: THREE.PointLight;
  private arcadePointLight: THREE.PointLight;
  private baseFridgeLightIntensity = 2.4;
  private baseFridgeSpecIntensity = 5.4;
  private baseArcadeLightIntensity = 0.85;

  // Animated emissive material handles for living CRT flicker & subtle fridge/bulb life
  private bulbEmissives: AnimatedEmissive[] = [];
  private fridgeEmissives: AnimatedEmissive[] = [];
  private arcadeScreenEmissives: AnimatedEmissive[] = [];
  private arcadeMarqueeEmissives: AnimatedEmissive[] = [];

  constructor(assets: HolyBoardAssets) {
    this.assets = assets;
    this.root.name = 'GarageManCaveRoot';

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
    // 1) Lower floor cyan spill near fridge door
    this.fridgePointLight = new THREE.PointLight(0x46f0ff, 0, 4.6, 2.0);
    this.fridgePointLight.position.set(2.72, 0.56, -0.95);
    this.root.add(this.fridgePointLight);

    // 2) Upper-fridge specular kicker aligned right with the glowing upper glass & LED bar (y ≈ 0.99m)
    //    above the Beer Pong tabletop (y = 0.76m) so glossy K R A Z clearcoat catches Photo 2's cyan sheen!
    this.fridgeSpecularLight = new THREE.PointLight(0x64f6ff, 0, 5.2, 1.8);
    this.fridgeSpecularLight.position.set(2.86, 0.98, -0.95);
    this.root.add(this.fridgeSpecularLight);

    this.arcadePointLight = new THREE.PointLight(0x58a8ff, 0, 2.6, 2.0);
    this.arcadePointLight.position.set(-1.92, 1.24, -0.22);
    this.root.add(this.arcadePointLight);

    if (assets.garage.room) {
      this.mountBakedGarageRoom(assets.garage.room);
    } else {
      this.buildFallbackGarageRoom();
    }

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

      // 2. Hero Physical Glass & High-Gloss Clearcoat Contrast Upgrades!
      if (lower.includes('pongtablegloss')) {
        const phys = (mat as THREE.MeshPhysicalMaterial).isMeshPhysicalMaterial
          ? (mat as THREE.MeshPhysicalMaterial)
          : upgradeToPhysicalMaterial(mat, {});
        // Mirror-gloss epoxy bar coat catching Photo 2's blazing icy-cyan fridge reflection!
        phys.roughness = phys.roughnessMap ? 0.22 : 0.05;
        phys.metalness = 0.0;
        phys.clearcoat = 1.0;
        phys.clearcoatRoughness = 0.025;
        phys.reflectivity = 1.0;
        phys.ior = 1.58;
        phys.envMapIntensity = 2.5;
        if (pongEnvMap) {
          phys.envMap = pongEnvMap;
        }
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
        lower.startsWith('can')
      ) {
        mat.envMapIntensity = Math.max(mat.envMapIntensity, 1.25);
      } else if (lower.includes('tin') || lower.includes('sign')) {
        mat.envMapIntensity = Math.max(mat.envMapIntensity, 0.95);
      }

      // 3. Wire Cycles UV2 Baked GI Lightmap + Specular AO on every static mesh carrying uv1!
      if (hasUv1 && lightMap) {
        applyGarageBakedGI(mat, lightMap, lightMapIntensity, aoMap, aoMapIntensity);
      }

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

    // Moody 2700K indoor ambient lift for dynamic characters/boards/hands
    ctx.hemiLight.color.setHex(0xffd09a);
    ctx.hemiLight.groundColor.setHex(0x22160e);
    ctx.hemiLight.intensity = this.hasBakedLightMap ? 0.14 : 0.56;

    // Subtle icy-cyan East-side fill matching the beverage fridge glow across dynamic actors
    ctx.fillLight.color.setHex(0x6ceeff);
    ctx.fillLight.intensity = this.hasBakedLightMap ? 0.16 : 0.34;
    ctx.fillLight.position.set(3.2, 1.35, -0.95);

    ctx.bonfireLight.intensity = 0;
    ctx.porchLight.intensity = 0;

    this.baseFridgeLightIntensity = this.hasBakedLightMap ? 2.4 : 4.6;
    this.baseFridgeSpecIntensity = this.hasBakedLightMap ? 5.4 : 6.0;
    this.baseArcadeLightIntensity = this.hasBakedLightMap ? 0.85 : 1.5;
    this.fridgePointLight.intensity = this.baseFridgeLightIntensity;
    this.fridgeSpecularLight.intensity = this.baseFridgeSpecIntensity;
    this.arcadePointLight.intensity = this.baseArcadeLightIntensity;
  }

  public deactivate(): void {
    this.root.visible = false;
    this.fridgePointLight.intensity = 0;
    this.fridgeSpecularLight.intensity = 0;
    this.arcadePointLight.intensity = 0;
  }

  public update(_dt: number, elapsed: number, _theme: ThemeId): void {
    if (!this.root.visible) return;

    // 1. Subtle living icy-cyan beverage fridge hum/pulse (both lower spill & upper tabletop specular kicker!)
    const fridgePulse =
      1.0 + Math.sin(elapsed * 1.45) * 0.028 + Math.sin(elapsed * 3.7 + 0.8) * 0.014;
    this.fridgePointLight.intensity = this.baseFridgeLightIntensity * fridgePulse;
    this.fridgeSpecularLight.intensity = this.baseFridgeSpecIntensity * fridgePulse;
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
