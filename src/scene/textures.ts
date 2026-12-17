import * as THREE from 'three';

export interface PBRTextureSet {
  map: THREE.CanvasTexture;
  normalMap: THREE.CanvasTexture;
  roughnessMap: THREE.CanvasTexture;
}

/** Deterministic PRNG for consistent crisp procedural textures. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Converts a grayscale height canvas into a tangent-space normal map canvas. */
function heightToNormalMap(heightCanvas: HTMLCanvasElement, strength = 2.4): THREE.CanvasTexture {
  const w = heightCanvas.width;
  const h = heightCanvas.height;
  const srcCtx = heightCanvas.getContext('2d')!;
  const src = srcCtx.getImageData(0, 0, w, h).data;

  const outCanvas = document.createElement('canvas');
  outCanvas.width = w;
  outCanvas.height = h;
  const outCtx = outCanvas.getContext('2d')!;
  const outImg = outCtx.createImageData(w, h);
  const dst = outImg.data;

  const sample = (x: number, y: number): number => {
    const cx = ((x % w) + w) % w;
    const cy = ((y % h) + h) % h;
    return src[(cy * w + cx) * 4] / 255;
  };

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const tl = sample(x - 1, y - 1);
      const t = sample(x, y - 1);
      const tr = sample(x + 1, y - 1);
      const l = sample(x - 1, y);
      const r = sample(x + 1, y);
      const bl = sample(x - 1, y + 1);
      const b = sample(x, y + 1);
      const br = sample(x + 1, y + 1);

      const dx = (tr + 2 * r + br - (tl + 2 * l + bl)) * strength;
      const dy = (bl + 2 * b + br - (tl + 2 * t + tr)) * strength;
      const dz = 1.0;
      const invLen = 1 / Math.hypot(dx, dy, dz);

      const idx = (y * w + x) * 4;
      dst[idx] = Math.round((-dx * invLen * 0.5 + 0.5) * 255);
      dst[idx + 1] = Math.round((-dy * invLen * 0.5 + 0.5) * 255);
      dst[idx + 2] = Math.round((dz * invLen * 0.5 + 0.5) * 255);
      dst[idx + 3] = 255;
    }
  }

  outCtx.putImageData(outImg, 0, 0);
  const tex = new THREE.CanvasTexture(outCanvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.anisotropy = 8;
  return tex;
}

function finalizeTexture(
  canvas: HTMLCanvasElement,
  isSRGB: boolean,
  repeatX = 1,
  repeatY = 1,
): THREE.CanvasTexture {
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(repeatX, repeatY);
  tex.anisotropy = 8;
  if (isSRGB) {
    tex.colorSpace = THREE.SRGBColorSpace;
  }
  return tex;
}

/**
 * Royal/navy blue marine outdoor carpet PBR set matching the photo's HolyBoard deck.
 */
export function createBlueCarpetTextures(): PBRTextureSet {
  const size = 512;
  const rand = mulberry32(4219);

  const colorCanvas = document.createElement('canvas');
  colorCanvas.width = size;
  colorCanvas.height = size;
  const cCtx = colorCanvas.getContext('2d')!;

  const heightCanvas = document.createElement('canvas');
  heightCanvas.width = size;
  heightCanvas.height = size;
  const hCtx = heightCanvas.getContext('2d')!;

  const roughCanvas = document.createElement('canvas');
  roughCanvas.width = size;
  roughCanvas.height = size;
  const rCtx = roughCanvas.getContext('2d')!;

  // Base rich royal-navy indoor/outdoor carpet tone
  cCtx.fillStyle = '#1f3f7a';
  cCtx.fillRect(0, 0, size, size);
  hCtx.fillStyle = '#707070';
  hCtx.fillRect(0, 0, size, size);
  rCtx.fillStyle = '#e5e5e5';
  rCtx.fillRect(0, 0, size, size);

  // Subtle woven backing grid
  for (let i = 0; i < size; i += 6) {
    cCtx.fillStyle = 'rgba(14, 30, 62, 0.25)';
    cCtx.fillRect(i, 0, 2, size);
    cCtx.fillRect(0, i, size, 2);
  }

  // Dense speckled carpet tufts & curled polypropylene fibers
  for (let i = 0; i < 24000; i++) {
    const x = rand() * size;
    const y = rand() * size;
    const len = 2.5 + rand() * 5.0;
    const ang = rand() * Math.PI * 2;
    const shade = rand();

    // Mix of navy shadow, royal blue body, and slight silver-blue marine carpet fleck
    let col: string;
    if (shade < 0.25) {
      col = `rgba(17, 37, 78, ${0.55 + rand() * 0.35})`;
    } else if (shade < 0.72) {
      col = `rgba(38, 76, 146, ${0.55 + rand() * 0.35})`;
    } else if (shade < 0.92) {
      col = `rgba(68, 114, 186, ${0.45 + rand() * 0.35})`;
    } else {
      col = `rgba(145, 178, 224, ${0.32 + rand() * 0.25})`;
    }

    cCtx.strokeStyle = col;
    cCtx.lineWidth = 1.1 + rand() * 1.1;
    cCtx.beginPath();
    cCtx.moveTo(x, y);
    cCtx.lineTo(x + Math.cos(ang) * len, y + Math.sin(ang) * len);
    cCtx.stroke();

    const hv = Math.floor(85 + rand() * 155);
    hCtx.strokeStyle = `rgb(${hv},${hv},${hv})`;
    hCtx.lineWidth = 1.4;
    hCtx.beginPath();
    hCtx.moveTo(x, y);
    hCtx.lineTo(x + Math.cos(ang) * len, y + Math.sin(ang) * len);
    hCtx.stroke();
  }

  // Slight roughness variation
  for (let i = 0; i < 4000; i++) {
    const x = rand() * size;
    const y = rand() * size;
    const rv = Math.floor(205 + rand() * 45);
    rCtx.fillStyle = `rgb(${rv},${rv},${rv})`;
    rCtx.fillRect(x, y, 3, 3);
  }

  const map = finalizeTexture(colorCanvas, true, 1.8, 4.6);
  const normalMap = heightToNormalMap(heightCanvas, 3.0);
  normalMap.repeat.set(1.8, 4.6);
  const roughnessMap = finalizeTexture(roughCanvas, false, 1.8, 4.6);

  return { map, normalMap, roughnessMap };
}

/**
 * Light blonde pine/birch plywood PBR textures (matches the photo's wooden box & cut rims).
 */
export function createPlywoodTextures(repeatX = 1, repeatY = 1): PBRTextureSet {
  const size = 512;
  const rand = mulberry32(9913);

  const colorCanvas = document.createElement('canvas');
  colorCanvas.width = size;
  colorCanvas.height = size;
  const cCtx = colorCanvas.getContext('2d')!;

  const heightCanvas = document.createElement('canvas');
  heightCanvas.width = size;
  heightCanvas.height = size;
  const hCtx = heightCanvas.getContext('2d')!;

  const roughCanvas = document.createElement('canvas');
  roughCanvas.width = size;
  roughCanvas.height = size;
  const rCtx = roughCanvas.getContext('2d')!;

  const cImg = cCtx.createImageData(size, size);
  const hImg = hCtx.createImageData(size, size);
  const rImg = rCtx.createImageData(size, size);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const nx = x / size;
      const ny = y / size;

      // Flowing birch/pine cathedral grain rings
      const wave =
        Math.sin(nx * 24 + Math.sin(ny * 6.28318) * 2.2) * 0.5 +
        Math.sin(nx * 58 + ny * 6.28318 * 2 + Math.cos(nx * 14) * 1.4) * 0.28 +
        Math.sin((nx * 11 + Math.sin(ny * 12.56) * 0.35) * 6.28318) * 0.22;

      const grain = Math.sin(wave * 5.2) * 0.5 + 0.5;
      const fineStreak = (rand() - 0.5) * 0.08;
      const t = Math.min(1, Math.max(0, grain * 0.78 + fineStreak + 0.12));

      // Warm blonde plywood palette (#e8cfa3 -> #bd935c)
      const r = Math.round(186 + t * 52);
      const g = Math.round(145 + t * 62);
      const b = Math.round(96 + t * 58);

      const idx = (y * size + x) * 4;
      cImg.data[idx] = r;
      cImg.data[idx + 1] = g;
      cImg.data[idx + 2] = b;
      cImg.data[idx + 3] = 255;

      const hv = Math.round(115 + t * 80);
      hImg.data[idx] = hv;
      hImg.data[idx + 1] = hv;
      hImg.data[idx + 2] = hv;
      hImg.data[idx + 3] = 255;

      const rv = Math.round(150 + (1 - t) * 70);
      rImg.data[idx] = rv;
      rImg.data[idx + 1] = rv;
      rImg.data[idx + 2] = rv;
      rImg.data[idx + 3] = 255;
    }
  }

  cCtx.putImageData(cImg, 0, 0);
  hCtx.putImageData(hImg, 0, 0);
  rCtx.putImageData(rImg, 0, 0);

  const map = finalizeTexture(colorCanvas, true, repeatX, repeatY);
  const normalMap = heightToNormalMap(heightCanvas, 1.5);
  normalMap.repeat.set(repeatX, repeatY);
  const roughnessMap = finalizeTexture(roughCanvas, false, repeatX, repeatY);

  return { map, normalMap, roughnessMap };
}

/**
 * White braided nylon rope carry handle texture.
 */
export function createRopeTextures(): { map: THREE.CanvasTexture; normalMap: THREE.CanvasTexture } {
  const size = 256;
  const colorCanvas = document.createElement('canvas');
  colorCanvas.width = size;
  colorCanvas.height = size;
  const cCtx = colorCanvas.getContext('2d')!;

  const heightCanvas = document.createElement('canvas');
  heightCanvas.width = size;
  heightCanvas.height = size;
  const hCtx = heightCanvas.getContext('2d')!;

  cCtx.fillStyle = '#eceef2';
  cCtx.fillRect(0, 0, size, size);
  hCtx.fillStyle = '#808080';
  hCtx.fillRect(0, 0, size, size);

  for (let i = -size; i < size * 2; i += 16) {
    cCtx.strokeStyle = '#c9ced6';
    cCtx.lineWidth = 4;
    cCtx.beginPath();
    cCtx.moveTo(i, 0);
    cCtx.lineTo(i + size, size);
    cCtx.stroke();

    cCtx.strokeStyle = '#ffffff';
    cCtx.lineWidth = 4;
    cCtx.beginPath();
    cCtx.moveTo(i + 8, 0);
    cCtx.lineTo(i + 8 - size, size);
    cCtx.stroke();

    hCtx.strokeStyle = '#dadada';
    hCtx.lineWidth = 6;
    hCtx.beginPath();
    hCtx.moveTo(i, 0);
    hCtx.lineTo(i + size, size);
    hCtx.stroke();
  }

  const map = finalizeTexture(colorCanvas, true, 8, 2);
  const normalMap = heightToNormalMap(heightCanvas, 2.2);
  normalMap.repeat.set(8, 2);
  return { map, normalMap };
}

/**
 * Backyard lush grass ground base texture.
 */
export function createGrassGroundTextures(): PBRTextureSet {
  const size = 512;
  const rand = mulberry32(7331);

  const colorCanvas = document.createElement('canvas');
  colorCanvas.width = size;
  colorCanvas.height = size;
  const cCtx = colorCanvas.getContext('2d')!;

  const heightCanvas = document.createElement('canvas');
  heightCanvas.width = size;
  heightCanvas.height = size;
  const hCtx = heightCanvas.getContext('2d')!;

  const roughCanvas = document.createElement('canvas');
  roughCanvas.width = size;
  roughCanvas.height = size;
  const rCtx = roughCanvas.getContext('2d')!;

  cCtx.fillStyle = '#2d5c22';
  cCtx.fillRect(0, 0, size, size);
  hCtx.fillStyle = '#686868';
  hCtx.fillRect(0, 0, size, size);
  rCtx.fillStyle = '#dcdcdc';
  rCtx.fillRect(0, 0, size, size);

  // Organic soil & lush patches
  for (let i = 0; i < 450; i++) {
    const x = rand() * size;
    const y = rand() * size;
    const rad = 10 + rand() * 34;
    const g = cCtx.createRadialGradient(x, y, 0, x, y, rad);
    const bright = rand() > 0.45;
    g.addColorStop(0, bright ? 'rgba(72, 134, 42, 0.26)' : 'rgba(34, 70, 24, 0.28)');
    g.addColorStop(1, 'rgba(0,0,0,0)');
    cCtx.fillStyle = g;
    cCtx.fillRect(x - rad, y - rad, rad * 2, rad * 2);
  }

  // Dense grass blade micro-detail
  for (let i = 0; i < 16000; i++) {
    const x = rand() * size;
    const y = rand() * size;
    const ang = rand() * Math.PI * 2;
    const len = 3 + rand() * 7;
    const pick = rand();
    cCtx.strokeStyle =
      pick < 0.35
        ? 'rgba(34, 78, 25, 0.6)'
        : pick < 0.78
          ? 'rgba(70, 132, 38, 0.55)'
          : 'rgba(116, 165, 52, 0.45)';
    cCtx.lineWidth = 1.2;
    cCtx.beginPath();
    cCtx.moveTo(x, y);
    cCtx.lineTo(x + Math.cos(ang) * len, y + Math.sin(ang) * len);
    cCtx.stroke();

    const hv = Math.floor(80 + rand() * 140);
    hCtx.strokeStyle = `rgb(${hv},${hv},${hv})`;
    hCtx.beginPath();
    hCtx.moveTo(x, y);
    hCtx.lineTo(x + Math.cos(ang) * len, y + Math.sin(ang) * len);
    hCtx.stroke();
  }

  const map = finalizeTexture(colorCanvas, true, 16, 16);
  const normalMap = heightToNormalMap(heightCanvas, 2.0);
  normalMap.repeat.set(16, 16);
  const roughnessMap = finalizeTexture(roughCanvas, false, 16, 16);

  return { map, normalMap, roughnessMap };
}

/**
 * Cottage beach lakeside sand PBR texture with soft wind ripples and fine pebbles.
 */
export function createBeachSandTextures(): PBRTextureSet {
  const size = 512;
  const rand = mulberry32(5512);

  const colorCanvas = document.createElement('canvas');
  colorCanvas.width = size;
  colorCanvas.height = size;
  const cCtx = colorCanvas.getContext('2d')!;

  const heightCanvas = document.createElement('canvas');
  heightCanvas.width = size;
  heightCanvas.height = size;
  const hCtx = heightCanvas.getContext('2d')!;

  const roughCanvas = document.createElement('canvas');
  roughCanvas.width = size;
  roughCanvas.height = size;
  const rCtx = roughCanvas.getContext('2d')!;

  const cImg = cCtx.createImageData(size, size);
  const hImg = hCtx.createImageData(size, size);
  const rImg = rCtx.createImageData(size, size);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const nx = x / size;
      const ny = y / size;
      const ripple =
        Math.sin(ny * Math.PI * 16 + Math.sin(nx * Math.PI * 4) * 1.4) * 0.5 + 0.5;
      const grain = (rand() - 0.5) * 0.22;
      const sparkle = rand() > 0.992 ? 0.35 : 0;

      const t = Math.min(1, Math.max(0, ripple * 0.35 + 0.48 + grain));
      const idx = (y * size + x) * 4;

      // Warm golden Canadian cottage beach sand
      cImg.data[idx] = Math.min(255, Math.round(196 + t * 44 + sparkle * 40));
      cImg.data[idx + 1] = Math.min(255, Math.round(166 + t * 42 + sparkle * 38));
      cImg.data[idx + 2] = Math.min(255, Math.round(124 + t * 34 + sparkle * 35));
      cImg.data[idx + 3] = 255;

      const hv = Math.round(90 + ripple * 95 + (rand() - 0.5) * 45);
      hImg.data[idx] = hv;
      hImg.data[idx + 1] = hv;
      hImg.data[idx + 2] = hv;
      hImg.data[idx + 3] = 255;

      const rv = sparkle > 0 ? 70 : Math.round(205 + rand() * 38);
      rImg.data[idx] = rv;
      rImg.data[idx + 1] = rv;
      rImg.data[idx + 2] = rv;
      rImg.data[idx + 3] = 255;
    }
  }

  cCtx.putImageData(cImg, 0, 0);
  hCtx.putImageData(hImg, 0, 0);
  rCtx.putImageData(rImg, 0, 0);

  const map = finalizeTexture(colorCanvas, true, 12, 12);
  const normalMap = heightToNormalMap(heightCanvas, 1.8);
  normalMap.repeat.set(12, 12);
  const roughnessMap = finalizeTexture(roughCanvas, false, 12, 12);

  return { map, normalMap, roughnessMap };
}

/**
 * Weathered cedar fence / cottage dock wood planks.
 */
export function createCedarPlankTexture(): PBRTextureSet {
  const size = 512;
  const rand = mulberry32(2026);

  const colorCanvas = document.createElement('canvas');
  colorCanvas.width = size;
  colorCanvas.height = size;
  const cCtx = colorCanvas.getContext('2d')!;

  const heightCanvas = document.createElement('canvas');
  heightCanvas.width = size;
  heightCanvas.height = size;
  const hCtx = heightCanvas.getContext('2d')!;

  const roughCanvas = document.createElement('canvas');
  roughCanvas.width = size;
  roughCanvas.height = size;
  const rCtx = roughCanvas.getContext('2d')!;

  const planks = 6;
  const pw = size / planks;

  for (let p = 0; p < planks; p++) {
    const shade = 0.85 + rand() * 0.28;
    const r = Math.round(138 * shade);
    const g = Math.round(94 * shade);
    const b = Math.round(62 * shade);
    cCtx.fillStyle = `rgb(${r},${g},${b})`;
    cCtx.fillRect(p * pw, 0, pw, size);

    hCtx.fillStyle = '#9c9c9c';
    hCtx.fillRect(p * pw, 0, pw, size);
    rCtx.fillStyle = '#cfcfcf';
    rCtx.fillRect(p * pw, 0, pw, size);

    // Wood streaks along plank
    for (let s = 0; s < 140; s++) {
      const sx = p * pw + rand() * pw;
      cCtx.fillStyle = rand() > 0.5 ? 'rgba(65,38,18,0.18)' : 'rgba(215,172,126,0.12)';
      cCtx.fillRect(sx, 0, 1 + rand() * 2, size);
    }

    // Dark plank seam
    cCtx.fillStyle = '#2d1c10';
    cCtx.fillRect(p * pw, 0, 3, size);
    hCtx.fillStyle = '#202020';
    hCtx.fillRect(p * pw, 0, 3, size);
  }

  const map = finalizeTexture(colorCanvas, true, 4, 1);
  const normalMap = heightToNormalMap(heightCanvas, 2.0);
  normalMap.repeat.set(4, 1);
  const roughnessMap = finalizeTexture(roughCanvas, false, 4, 1);
  return { map, normalMap, roughnessMap };
}
