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

export interface GarageShGrid {
  dims: [number, number, number];
  min: [number, number, number];
  max: [number, number, number];
  probes: number[][][];
}

export interface GarageBakeMeta {
  lightMapSoftKneeK?: number;
  lightMapIntensity?: number;
  aoMapIntensity?: number;
  envIntensity?: number;
  exposure?: number;
  pongEnvFile?: string;
  shGrid?: GarageShGrid;
  [key: string]: unknown;
}

export interface LoadedGarageAssets {
  room: THREE.Group | null;
  lightMap: THREE.Texture | null;
  aoMap: THREE.Texture | null;
  env: LoadedHdri;
  pongEnvMap: THREE.Texture | null;
  meta: GarageBakeMeta | null;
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
    flameFlipbook: THREE.CanvasTexture;
    smokeFlipbook: THREE.CanvasTexture;
    waterNormals: THREE.CanvasTexture;
  };
  garage: LoadedGarageAssets;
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
        tex.colorSpace = isSRGB ? THREE.SRGBColorSpace : THREE.NoColorSpace;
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
  // Load Poly Haven packed ARM texture (R = AO, G = Roughness, B = Metalness) in place of separate rough.jpg
  // so download size & VRAM drop while unlocking Three.js micro-AO + Lagarde specular occlusion across all worlds!
  const [map, normalMap, armTex] = await Promise.all([
    hasDiffuse ? loadTex(`${base}/diff.jpg`, true, repeatX, repeatY) : Promise.resolve(undefined),
    loadTex(`${base}/nor.jpg`, false, repeatX, repeatY),
    loadTex(`${base}/arm.jpg`, false, repeatX, repeatY),
  ]);
  if (armTex) {
    armTex.colorSpace = THREE.NoColorSpace;
    armTex.channel = 0;
    return { map, normalMap, roughnessMap: armTex, aoMap: armTex };
  }
  const roughnessMap = await loadTex(`${base}/rough.jpg`, false, repeatX, repeatY);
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

function loadOptionalGlb(url: string): Promise<THREE.Group | null> {
  return new Promise((resolve) => {
    gltfLoader.load(
      url,
      (gltf) => {
        // Baked static room geometry receives dynamic shadows from players/boards/washers
        // without wasting mobile shadow-map rasterization on static walls or blocking ceiling light!
        gltf.scene.traverse((obj) => {
          if ((obj as THREE.Mesh).isMesh) {
            const m = obj as THREE.Mesh;
            m.castShadow = false;
            m.receiveShadow = true;
          }
        });
        resolve(gltf.scene);
      },
      undefined,
      () => resolve(null),
    );
  });
}

/** Loads a UV2 baked map (lightMap or aoMap) with mandatory Three.js 0.172 glTF TEXCOORD_1 settings. */
function loadUv2Map(url: string, isSRGB: boolean): Promise<THREE.Texture | null> {
  return new Promise((resolve) => {
    textureLoader.load(
      url,
      (tex) => {
        tex.colorSpace = isSRGB ? THREE.SRGBColorSpace : THREE.NoColorSpace;
        tex.channel = 1; // Mandatory in three@0.172 for glTF TEXCOORD_1 (uv1)!
        tex.flipY = false; // glTF UV origin is top-left!
        tex.wrapS = THREE.ClampToEdgeWrapping;
        tex.wrapT = THREE.ClampToEdgeWrapping;
        tex.anisotropy = 4;
        tex.needsUpdate = true;
        resolve(tex);
      },
      undefined,
      () => resolve(null),
    );
  });
}

async function loadOptionalJson<T>(url: string): Promise<T | null> {
  try {
    const res = await fetch(url);
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

function loadOptionalHdrEnv(
  url: string,
  pmrem: THREE.PMREMGenerator,
): Promise<LoadedHdri | null> {
  return new Promise((resolve) => {
    rgbeLoader.load(
      url,
      (hdrTex) => {
        hdrTex.mapping = THREE.EquirectangularReflectionMapping;
        const envRT = pmrem.fromEquirectangular(hdrTex);
        resolve({
          background: hdrTex,
          envMap: envRT.texture,
        });
      },
      undefined,
      () => resolve(null),
    );
  });
}

/**
 * Fallback indoor PMREM light-room cubemap (warm overhead string lights + icy-cyan East fridge
 * + cool blue West arcade glow) used only if garage_env.hdr has not been baked yet.
 */
function createFallbackGarageEnv(pmrem: THREE.PMREMGenerator): LoadedHdri {
  const lightRoom = new THREE.Scene();
  lightRoom.background = new THREE.Color(0x16120e);

  const shellMat = new THREE.MeshBasicMaterial({
    color: 0x3b3128,
    side: THREE.BackSide,
  });
  const shell = new THREE.Mesh(new THREE.BoxGeometry(6.4, 2.88, 8.5), shellMat);
  shell.position.set(0.35, 1.44, 0);
  lightRoom.add(shell);

  // Warm 2700K ceiling string-light reflection cards
  const warmMat = new THREE.MeshBasicMaterial({ color: new THREE.Color(3.6, 2.3, 1.1) });
  for (const [x, z] of [
    [-1.4, -2.2],
    [1.4, -2.2],
    [0.0, 0.0],
    [-1.4, 2.2],
    [1.4, 2.2],
  ]) {
    const card = new THREE.Mesh(new THREE.PlaneGeometry(1.4, 0.35), warmMat);
    card.position.set(x, 2.72, z);
    card.rotation.x = Math.PI / 2;
    lightRoom.add(card);
  }

  // Icy-cyan mini-fridge reflection card on East wall (+X)
  const cyanMat = new THREE.MeshBasicMaterial({ color: new THREE.Color(0.5, 4.4, 5.2) });
  const fridgeCard = new THREE.Mesh(new THREE.PlaneGeometry(0.75, 0.9), cyanMat);
  fridgeCard.position.set(3.42, 0.65, -0.95);
  fridgeCard.rotation.y = -Math.PI / 2;
  lightRoom.add(fridgeCard);

  // Subtle retro blue arcade reflection card on West wall (-X)
  const arcadeMat = new THREE.MeshBasicMaterial({ color: new THREE.Color(0.6, 1.3, 2.4) });
  const arcadeCard = new THREE.Mesh(new THREE.PlaneGeometry(0.6, 0.6), arcadeMat);
  arcadeCard.position.set(-2.72, 1.28, -0.22);
  arcadeCard.rotation.y = Math.PI / 2;
  lightRoom.add(arcadeCard);

  const envRT = pmrem.fromScene(lightRoom, 0.04);
  shell.geometry.dispose();
  shellMat.dispose();
  warmMat.dispose();
  cyanMat.dispose();
  arcadeMat.dispose();

  return {
    background: envRT.texture,
    envMap: envRT.texture,
  };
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

/** Seamless 4x4 (16-frame) animated blackbody bonfire flame flipbook atlas! */
function createFlameFlipbookTexture(): THREE.CanvasTexture {
  const cols = 4;
  const rows = 4;
  const cell = 128;
  const size = cell * cols;
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d')!;
  const img = ctx.createImageData(size, size);
  const d = img.data;
  const TAU = Math.PI * 2;

  for (let frame = 0; frame < cols * rows; frame++) {
    const col = frame % cols;
    const row = Math.floor(frame / cols);
    const phi = (frame / (cols * rows)) * TAU;
    const ox = col * cell;
    const oy = row * cell;

    for (let py = 0; py < cell; py++) {
      // v = 0 at cell bottom, 1 at cell top
      const v = 1 - py / (cell - 1);
      for (let px = 0; px < cell; px++) {
        const u = (px / (cell - 1)) * 2 - 1;

        // Rising turbulent curl + detaching tip lick (periodic across phi ∈ [0, TAU))
        const curl =
          Math.sin(v * 6.2 - phi) * 0.16 * v +
          Math.sin(v * 12.6 - phi * 2.0 + 1.1) * 0.075 * v +
          Math.cos(v * 4.2 + phi) * 0.045 * (1 - v * 0.4);
        const width =
          Math.pow(Math.max(0.001, 1 - v), 0.68) *
          (0.64 + 0.24 * Math.sin(v * Math.PI) + 0.08 * Math.sin(v * 7.5 - phi));
        const dx = (u - curl) / Math.max(0.055, width);
        const radial = Math.max(0, 1 - dx * dx);

        // Multi-harmonic rising flame tongues & licking voids
        const streak =
          0.66 +
          0.34 *
            Math.sin(u * 7.5 + v * 6.8 - phi) *
            Math.cos(v * 10.5 - phi * 2.0 - u * 3.8);
        const tipLick =
          0.84 + 0.24 * Math.sin(v * 9.5 - phi * 2.0 + u * 4.5) * Math.max(0, v - 0.35);

        // Generous cell border margins so bilinear filtering never bleeds across flipbook tiles
        const edgeFade = Math.min(1, Math.max(0, (0.92 - Math.abs(u)) / 0.14));
        const bottomFade = Math.min(1, Math.max(0, (v - 0.04) / 0.16));
        const topFade = Math.min(1, Math.max(0, (0.95 - v) / 0.28));
        const intensity = Math.min(
          1,
          Math.pow(radial, 1.32) * bottomFade * topFade * edgeFade * Math.max(0, streak * tipLick),
        );

        // Blackbody campfire temperature gradient (incandescent white-yellow base -> amber -> crimson tip)
        const heat = Math.min(1, Math.max(0, intensity * (1.32 - v * 0.72)));
        const r = Math.min(255, Math.round(heat > 0.14 ? 255 : heat * 1820));
        const g = Math.min(255, Math.round(Math.pow(heat, 1.42) * 248));
        const b = Math.min(255, Math.round(Math.pow(heat, 3.1) * 218));
        const a = Math.min(255, Math.round(Math.pow(intensity, 0.88) * 255));

        const idx = ((oy + py) * size + (ox + px)) * 4;
        d[idx] = r;
        d[idx + 1] = g;
        d[idx + 2] = b;
        d[idx + 3] = a;
      }
    }
  }

  ctx.putImageData(img, 0, 0);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = false;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  return tex;
}

/** Seamless 4x4 (16-frame) curling gaseous smoke flipbook atlas! */
function createSmokeFlipbookTexture(): THREE.CanvasTexture {
  const cols = 4;
  const rows = 4;
  const cell = 128;
  const size = cell * cols;
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d')!;
  ctx.clearRect(0, 0, size, size);

  const TAU = Math.PI * 2;
  let seed = 419283;
  const rand = () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };

  // Pre-generate 22 drifting soft cloud lobes with periodic Lissajous curl orbits
  const lobes = Array.from({ length: 22 }, () => ({
    baseAng: rand() * TAU,
    baseDist: Math.pow(rand(), 0.72) * 24,
    orbitR: 3.5 + rand() * 6.5,
    orbitPhase: rand() * TAU,
    orbitFreq: rand() > 0.5 ? 1 : 2,
    r: 16 + rand() * 20,
    alpha: 0.055 + rand() * 0.06,
  }));

  for (let frame = 0; frame < cols * rows; frame++) {
    const col = frame % cols;
    const row = Math.floor(frame / cols);
    const phi = (frame / (cols * rows)) * TAU;
    const ox = col * cell;
    const oy = row * cell;
    const cx = ox + cell * 0.5;
    const cy = oy + cell * 0.5;

    ctx.save();
    ctx.beginPath();
    ctx.rect(ox + 2, oy + 2, cell - 4, cell - 4);
    ctx.clip();

    for (const l of lobes) {
      const ang = l.baseAng + Math.sin(phi + l.orbitPhase) * 0.35;
      const lx = cx + Math.cos(ang) * l.baseDist + Math.cos(phi * l.orbitFreq + l.orbitPhase) * l.orbitR;
      const ly = cy + Math.sin(ang) * l.baseDist + Math.sin(phi * l.orbitFreq + l.orbitPhase * 1.3) * l.orbitR;
      const lr = l.r * (0.9 + 0.14 * Math.sin(phi + l.orbitPhase));
      const g = ctx.createRadialGradient(lx, ly, 1, lx, ly, lr);
      g.addColorStop(0, `rgba(242, 245, 250, ${l.alpha})`);
      g.addColorStop(0.52, `rgba(218, 224, 232, ${l.alpha * 0.52})`);
      g.addColorStop(1, 'rgba(200, 208, 220, 0)');
      ctx.fillStyle = g;
      ctx.fillRect(ox, oy, cell, cell);
    }

    // Soft radial mask inside each cell so smoke puffs never touch flipbook tile edges
    ctx.globalCompositeOperation = 'destination-in';
    const mask = ctx.createRadialGradient(cx, cy, cell * 0.18, cx, cy, cell * 0.46);
    mask.addColorStop(0, 'rgba(255,255,255,1)');
    mask.addColorStop(0.75, 'rgba(255,255,255,0.85)');
    mask.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = mask;
    ctx.fillRect(ox, oy, cell, cell);
    ctx.restore();
  }

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = false;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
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

    const url =
      theme === 'garage'
        ? './assets/garage/garage_env.hdr'
        : `./assets/hdris/${theme}.hdr`;

    const promise = new Promise<LoadedHdri>((resolve, reject) => {
      rgbeLoader.load(
        url,
        (hdrTex) => {
          hdrTex.mapping = THREE.EquirectangularReflectionMapping;
          const envRT = pmrem.fromEquirectangular(hdrTex);
          resolve({
            background: hdrTex,
            envMap: envRT.texture,
          });
        },
        undefined,
        (err) => {
          if (theme === 'garage') {
            resolve(createFallbackGarageEnv(pmrem));
          } else {
            reject(err);
          }
        },
      );
    });
    hdriCache.set(theme, promise);
    return promise;
  };

  const loadGarageAssets = async (): Promise<LoadedGarageAssets> => {
    const [room, lightMap, aoMap, env, meta] = await Promise.all([
      loadOptionalGlb('./assets/garage/garage_room.glb'),
      loadUv2Map('./assets/garage/garage_lightmap.webp', true),
      loadUv2Map('./assets/garage/garage_ao.webp', false),
      getHdri('garage'),
      loadOptionalJson<GarageBakeMeta>('./assets/garage/garage_bake_meta.json'),
    ]);

    let pongEnvMap: THREE.Texture | null = null;
    if (meta?.pongEnvFile) {
      const pongEnv = await loadOptionalHdrEnv(`./assets/garage/${meta.pongEnvFile}`, pmrem);
      pongEnvMap = pongEnv?.envMap ?? null;
    }

    return {
      room,
      lightMap,
      aoMap,
      env,
      pongEnvMap,
      meta,
    };
  };

  // Pre-load default Man Cave garage bundle, all photoscanned PBR textures, and all 9 Blender GLB models in parallel!
  const [
    garage,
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
    loadGarageAssets(),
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

  // Warm outdoor HDRIs silently in the background so switching themes is instant!
  void getHdri('golden');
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
      flameFlipbook: createFlameFlipbookTexture(),
      smokeFlipbook: createSmokeFlipbookTexture(),
      waterNormals: createWaterNormalsTexture(),
    },
    garage,
    getHdri,
  };
}
