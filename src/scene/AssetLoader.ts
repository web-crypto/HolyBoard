import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { RGBELoader } from 'three/examples/jsm/loaders/RGBELoader.js';
import type { ThemeId } from '../game/types';

export interface LoadedPBRSet {
  map?: THREE.Texture;
  normalMap?: THREE.Texture;
  roughnessMap?: THREE.Texture;
  aoMap?: THREE.Texture;
}

export interface LoadedModels {
  cottage: THREE.Group;
  muskokaChair: THREE.Group;
  kettleBbq: THREE.Group;
  canoe: THREE.Group;
  firepit: THREE.Group;
  picnicTable: THREE.Group;
  cooler: THREE.Group;
  fpvHands: THREE.Group;
  playerCharacter: THREE.Group;
}

export interface LoadedHdri {
  background: THREE.Texture;
  envMap: THREE.Texture;
}

export interface HolyBoardAssets {
  models: LoadedModels;
  textures: {
    grass: LoadedPBRSet;
    sand: LoadedPBRSet;
    woodPlanks: LoadedPBRSet;
    plywood: LoadedPBRSet;
    rock: LoadedPBRSet;
    bark: LoadedPBRSet;
    carpet: LoadedPBRSet;
  };
  sprites: {
    contactShadow: THREE.CanvasTexture;
    glowOrb: THREE.CanvasTexture;
    smokePuff: THREE.CanvasTexture;
    flameTongue: THREE.CanvasTexture;
    waterNormals: THREE.CanvasTexture;
  };
  getHdri: (theme: ThemeId) => Promise<LoadedHdri>;
}

const textureLoader = new THREE.TextureLoader();
const gltfLoader = new GLTFLoader();
const rgbeLoader = new RGBELoader();

function loadTex(
  url: string,
  isSRGB: boolean,
  repeatX = 1,
  repeatY = 1,
): Promise<THREE.Texture | undefined> {
  return new Promise((resolve) => {
    textureLoader.load(
      url,
      (tex) => {
        tex.wrapS = THREE.RepeatWrapping;
        tex.wrapT = THREE.RepeatWrapping;
        tex.repeat.set(repeatX, repeatY);
        tex.anisotropy = 8;
        if (isSRGB) tex.colorSpace = THREE.SRGBColorSpace;
        resolve(tex);
      },
      undefined,
      () => resolve(undefined),
    );
  });
}

async function loadPBRSet(
  folder: string,
  repeatX = 1,
  repeatY = 1,
  hasDiffuse = true,
): Promise<LoadedPBRSet> {
  const base = `./assets/textures/${folder}`;
  const [map, normalMap, roughnessMap] = await Promise.all([
    hasDiffuse ? loadTex(`${base}/diff.jpg`, true, repeatX, repeatY) : Promise.resolve(undefined),
    loadTex(`${base}/nor.jpg`, false, repeatX, repeatY),
    loadTex(`${base}/rough.jpg`, false, repeatX, repeatY),
  ]);
  return { map, normalMap, roughnessMap };
}

function loadGlb(filename: string): Promise<THREE.Group> {
  return new Promise((resolve, reject) => {
    gltfLoader.load(
      `./assets/models/${filename}`,
      (gltf) => {
        gltf.scene.traverse((obj) => {
          if ((obj as THREE.Mesh).isMesh) {
            const m = obj as THREE.Mesh;
            m.castShadow = true;
            m.receiveShadow = true;
          }
        });
        resolve(gltf.scene);
      },
      undefined,
      (err) => reject(new Error(`Failed loading ${filename}: ${String(err)}`)),
    );
  });
}

/** Soft radial ground contact-shadow decal texture (eliminates any floating look!). */
function createContactShadowTexture(): THREE.CanvasTexture {
  const size = 128;
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d')!;
  const g = ctx.createRadialGradient(size / 2, size / 2, 4, size / 2, size / 2, size / 2);
  g.addColorStop(0, 'rgba(0, 0, 0, 0.72)');
  g.addColorStop(0.45, 'rgba(0, 0, 0, 0.36)');
  g.addColorStop(0.8, 'rgba(0, 0, 0, 0.08)');
  g.addColorStop(1, 'rgba(0, 0, 0, 0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, size, size);
  const tex = new THREE.CanvasTexture(c);
  return tex;
}

/** Soft round glowing orb texture for fireflies & bonfire sparks (never hard squares!). */
function createGlowOrbTexture(): THREE.CanvasTexture {
  const size = 64;
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d')!;
  const g = ctx.createRadialGradient(32, 32, 1, 32, 32, 31);
  g.addColorStop(0, 'rgba(255, 255, 255, 1.0)');
  g.addColorStop(0.25, 'rgba(255, 240, 200, 0.85)');
  g.addColorStop(0.55, 'rgba(255, 180, 90, 0.32)');
  g.addColorStop(1, 'rgba(255, 120, 40, 0.0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, size, size);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** Realistic wispy multi-lobed semi-transparent smoke cloud billboard texture! */
function createSmokePuffTexture(): THREE.CanvasTexture {
  const size = 256;
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d')!;
  ctx.clearRect(0, 0, size, size);

  // Layer 26 soft offset organic wisps so smoke looks gaseous & wispy, never like spheres!
  let seed = 918273;
  const rand = () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };

  for (let i = 0; i < 28; i++) {
    const ang = rand() * Math.PI * 2;
    const dist = Math.pow(rand(), 0.7) * 58;
    const x = 128 + Math.cos(ang) * dist;
    const y = 128 + Math.sin(ang) * dist;
    const r = 34 + rand() * 52;
    const g = ctx.createRadialGradient(x, y, 2, x, y, r);
    const a = 0.055 + rand() * 0.065;
    g.addColorStop(0, `rgba(240, 244, 248, ${a})`);
    g.addColorStop(0.55, `rgba(218, 224, 232, ${a * 0.55})`);
    g.addColorStop(1, 'rgba(200, 208, 220, 0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, size, size);
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** Organic tapered flickering bonfire flame tongue billboard texture! */
function createFlameTongueTexture(): THREE.CanvasTexture {
  const size = 256;
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d')!;
  const img = ctx.createImageData(size, size);
  const d = img.data;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      // v = 0 at bottom, 1 at top
      const u = (x / (size - 1)) * 2 - 1;
      const v = 1 - y / (size - 1);

      // Organic teardrop + flame wisp curl distortion
      const curl = Math.sin(v * 7.2 + 0.5) * 0.14 * v + Math.sin(v * 14.5) * 0.06 * v;
      const width = Math.pow(Math.max(0.001, 1 - v), 0.72) * (0.68 + 0.25 * Math.sin(v * Math.PI));
      const dx = (u - curl) / Math.max(0.06, width);
      const radial = Math.max(0, 1 - dx * dx);

      // Multi-harmonic wispy streaks inside flame
      const streak =
        0.72 +
        0.28 * Math.sin(u * 9.5 + v * 6.5) * Math.cos(v * 11.0 - u * 4.0);

      const bottomFade = Math.min(1, v / 0.14);
      const topFade = Math.min(1, Math.max(0, (1 - v) / 0.28));
      const intensity = Math.pow(radial, 1.35) * bottomFade * topFade * streak;

      // Blackbody campfire temperature gradient (white-yellow hot base -> orange -> crimson tip)
      const heat = Math.min(1, Math.max(0, intensity * (1.28 - v * 0.72)));
      const r = Math.min(255, Math.round(heat > 0.15 ? 255 : heat * 1700));
      const g = Math.min(255, Math.round(Math.pow(heat, 1.45) * 245));
      const b = Math.min(255, Math.round(Math.pow(heat, 3.2) * 210));
      const a = Math.min(255, Math.round(Math.pow(intensity, 0.9) * 255));

      const idx = (y * size + x) * 4;
      d[idx] = r;
      d[idx + 1] = g;
      d[idx + 2] = b;
      d[idx + 3] = a;
    }
  }
  ctx.putImageData(img, 0, 0);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** Seamless periodic multi-octave tileable normal map for Three.js Water.js ripples! */
function createWaterNormalsTexture(): THREE.CanvasTexture {
  const size = 256;
  const h = new Float32Array(size * size);
  const TAU = Math.PI * 2;

  // Sum periodic directional wave harmonics (exact seamless wrap across 0..TAU!)
  const waves: Array<[number, number, number, number]> = [
    [2, 1, 0.35, 0.4],
    [-1, 3, 0.28, 1.7],
    [4, -2, 0.18, 2.9],
    [-3, -4, 0.14, 0.8],
    [6, 3, 0.09, 4.1],
    [-5, 7, 0.07, 5.2],
    [9, -6, 0.05, 1.1],
    [-8, -9, 0.04, 3.6],
  ];

  for (let y = 0; y < size; y++) {
    const v = (y / size) * TAU;
    for (let x = 0; x < size; x++) {
      const u = (x / size) * TAU;
      let sum = 0;
      for (const [fx, fy, amp, ph] of waves) {
        sum += Math.sin(u * fx + v * fy + ph) * amp;
      }
      h[y * size + x] = sum;
    }
  }

  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d')!;
  const img = ctx.createImageData(size, size);
  const dst = img.data;
  const strength = 2.6;

  for (let y = 0; y < size; y++) {
    const ym = (y - 1 + size) % size;
    const yp = (y + 1) % size;
    for (let x = 0; x < size; x++) {
      const xm = (x - 1 + size) % size;
      const xp = (x + 1) % size;
      const dx = (h[y * size + xp] - h[y * size + xm]) * strength;
      const dy = (h[yp * size + x] - h[ym * size + x]) * strength;
      const inv = 1 / Math.hypot(dx, dy, 1.0);
      const idx = (y * size + x) * 4;
      dst[idx] = Math.round((-dx * inv * 0.5 + 0.5) * 255);
      dst[idx + 1] = Math.round((-dy * inv * 0.5 + 0.5) * 255);
      dst[idx + 2] = Math.round((inv * 0.5 + 0.5) * 255);
      dst[idx + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  return tex;
}

export async function loadAllHolyBoardAssets(
  renderer: THREE.WebGLRenderer,
): Promise<HolyBoardAssets> {
  const pmrem = new THREE.PMREMGenerator(renderer);
  pmrem.compileEquirectangularShader();

  const hdriCache = new Map<ThemeId, Promise<LoadedHdri>>();

  const getHdri = (theme: ThemeId): Promise<LoadedHdri> => {
    const existing = hdriCache.get(theme);
    if (existing) return existing;

    const promise = new Promise<LoadedHdri>((resolve, reject) => {
      rgbeLoader.load(
        `./assets/hdris/${theme}.hdr`,
        (hdrTex) => {
          hdrTex.mapping = THREE.EquirectangularReflectionMapping;
          const envRT = pmrem.fromEquirectangular(hdrTex);
          resolve({
            background: hdrTex,
            envMap: envRT.texture,
          });
        },
        undefined,
        (err) => reject(err),
      );
    });
    hdriCache.set(theme, promise);
    return promise;
  };

  // Pre-load default golden HDRI, all photoscanned PBR textures, and all 9 Blender GLB models in parallel!
  const [
    ,
    grass,
    sand,
    woodPlanks,
    plywood,
    rock,
    bark,
    carpet,
    cottage,
    muskokaChair,
    kettleBbq,
    canoe,
    firepit,
    picnicTable,
    cooler,
    fpvHands,
    playerCharacter,
  ] = await Promise.all([
    getHdri('golden'),
    loadPBRSet('grass', 14, 14, true),
    loadPBRSet('sand', 14, 14, true),
    loadPBRSet('wood_planks', 3, 1, true),
    loadPBRSet('plywood', 1.4, 2.8, true),
    loadPBRSet('rock', 2, 2, true),
    loadPBRSet('bark', 2, 4, true),
    loadPBRSet('carpet', 2.4, 6.0, false),
    loadGlb('cottage.glb'),
    loadGlb('muskoka_chair.glb'),
    loadGlb('kettle_bbq.glb'),
    loadGlb('canoe.glb'),
    loadGlb('firepit.glb'),
    loadGlb('picnic_table.glb'),
    loadGlb('cooler.glb'),
    loadGlb('fpv_hands.glb'),
    loadGlb('player_character.glb'),
  ]);

  // Warm other 3 HDRIs silently in the background so switching themes is instant!
  void getHdri('cottage');
  void getHdri('sunny');
  void getHdri('night');

  return {
    models: {
      cottage,
      muskokaChair,
      kettleBbq,
      canoe,
      firepit,
      picnicTable,
      cooler,
      fpvHands,
      playerCharacter,
    },
    textures: {
      grass,
      sand,
      woodPlanks,
      plywood,
      rock,
      bark,
      carpet,
    },
    sprites: {
      contactShadow: createContactShadowTexture(),
      glowOrb: createGlowOrbTexture(),
      smokePuff: createSmokePuffTexture(),
      flameTongue: createFlameTongueTexture(),
      waterNormals: createWaterNormalsTexture(),
    },
    getHdri,
  };
}
