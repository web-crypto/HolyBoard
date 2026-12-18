import * as THREE from 'three';
import { BlendFunction, Effect, EffectAttribute } from 'postprocessing';

export interface CinematicGradeParams {
  colorTemp?: number;
  colorTint?: number;
  contrast?: number;
  saturation?: number;
  filmGrain?: number;
  sharpen?: number;
}

const FRAGMENT_SHADER = /* glsl */ `
uniform float uTemp;
uniform float uTint;
uniform float uContrast;
uniform float uSaturation;
uniform float uGrain;
uniform float uSharpen;
uniform float uChroma;
uniform float uTime;

float cgPerceptualLuma(vec3 rgb) {
  float lum = max(dot(rgb, vec3(0.2126, 0.7152, 0.0722)), 0.0);
  // Smooth perceptual compression so HDR bloom sources (4.0+) never ring during CAS
  return sqrt(lum / (1.0 + lum));
}

float cgGrainHash(vec2 coord) {
  return fract(52.9829189 * fract(dot(coord, vec2(0.06711056, 0.00583715))));
}

void mainImage(const in vec4 inputColor, const in vec2 uv, out vec4 outputColor) {
  vec3 color = max(inputColor.rgb, vec3(0.0));

  // 1. Lightweight 5-tap Contrast-Adaptive Sharpening (CAS) merged at zero extra pass cost!
  // Computes local detail in perceptually compressed luma space so wall art, board badges,
  // and marine carpet weave stay tack-sharp without dark halos around bright glowing lights.
  if (uSharpen > 0.001) {
    float lC = cgPerceptualLuma(texture2D(inputBuffer, uv).rgb);
    float lN = cgPerceptualLuma(texture2D(inputBuffer, uv + vec2(0.0, texelSize.y)).rgb);
    float lS = cgPerceptualLuma(texture2D(inputBuffer, uv - vec2(0.0, texelSize.y)).rgb);
    float lE = cgPerceptualLuma(texture2D(inputBuffer, uv + vec2(texelSize.x, 0.0)).rgb);
    float lW = cgPerceptualLuma(texture2D(inputBuffer, uv - vec2(texelSize.x, 0.0)).rgb);

    float mn = min(min(lN, lS), min(lE, lW));
    mn = min(mn, lC);
    float mx = max(max(lN, lS), max(lE, lW));
    mx = max(mx, lC);

    float amp = clamp(min(mn, 1.0 - mx) / max(mx, 0.0001), 0.0, 1.0);
    amp = sqrt(amp);

    float s = clamp(uSharpen, 0.0, 1.0);
    float peak = -1.0 / mix(9.0, 5.2, s);
    float w = amp * peak * s;
    float lSharp = (lC + w * (lN + lS + lE + lW)) / max(1.0 + 4.0 * w, 0.2);
    float ratio = clamp(lSharp / max(lC, 0.001), 0.85, 1.18);

    float curLum = dot(color, vec3(0.2126, 0.7152, 0.0722));
    // Fade CAS cleanly in crushed blacks and saturated bloom peaks
    float detailGuard = smoothstep(0.015, 0.08, curLum) * (1.0 - smoothstep(0.72, 0.96, curLum));
    color *= mix(1.0, ratio * ratio, detailGuard);
  }

  // 1b. Transient radial micro chromatic-aberration pulse on hard knock-ins, cancels & fist-bumps!
  // Zero cost during normal play (uChroma == 0); runs cleanly post-AgX with zero extra pass.
  if (uChroma > 0.00005) {
    vec2 dir = uv - vec2(0.5);
    float radial = dot(dir, dir) * 2.2;
    vec2 shift = dir * uChroma * radial;
    vec3 caR = texture2D(inputBuffer, clamp(uv + shift, vec2(0.001), vec2(0.999))).rgb;
    vec3 caB = texture2D(inputBuffer, clamp(uv - shift, vec2(0.001), vec2(0.999))).rgb;
    float caMix = clamp(uChroma * 110.0, 0.0, 0.55);
    color.r = mix(color.r, caR.r, caMix);
    color.b = mix(color.b, caB.b, caMix);
  }

  // 2. White balance (color temperature & green-magenta tint) in post-AgX linear space
  vec3 wb = vec3(
    1.0 + uTemp * 0.14 + uTint * 0.05,
    1.0 - uTint * 0.09,
    1.0 - uTemp * 0.15 + uTint * 0.05
  );
  color = clamp(color * wb, 0.0, 1.0);

  // 3. Perceptual S-curve contrast + saturation
  vec3 pCol = pow(color, vec3(1.0 / 2.2));
  vec3 sCurve = pCol * pCol * (3.0 - 2.0 * pCol);
  float cAmt = clamp(uContrast - 1.0, -0.35, 0.45);
  if (cAmt >= 0.0) {
    pCol = mix(pCol, sCurve, cAmt);
  } else {
    pCol = mix(pCol, vec3(0.5), -cAmt * 0.45);
  }

  float pLum = dot(pCol, vec3(0.2126, 0.7152, 0.0722));
  pCol = clamp(mix(vec3(pLum), pCol, uSaturation), 0.0, 1.0);

  // 4. Subtle luminance-weighted shadow film grain (animated at 24fps film cadence;
  // strongest in shadows/dark midtones, smoothly zero on bright highlights!)
  if (uGrain > 0.0001) {
    vec2 px = floor(uv * resolution);
    float frameSeed = fract(floor(uTime * 24.0) * 0.1031);
    float g1 = cgGrainHash(px + vec2(frameSeed * 137.0, frameSeed * 73.0));
    float g2 = cgGrainHash(px + vec2((frameSeed + 0.37) * 91.0, (frameSeed + 0.19) * 163.0));
    float grain = g1 + g2 - 1.0;
    float shadowWeight = (1.0 - smoothstep(0.16, 0.74, pLum)) * smoothstep(0.01, 0.08, pLum);
    pCol = clamp(pCol + grain * uGrain * shadowWeight, 0.0, 1.0);
  }

  outputColor = vec4(pow(pCol, vec3(2.2)), inputColor.a);
}
`;

/**
 * Single-pass merged post-AgX finishing effect:
 * - 5-tap Contrast-Adaptive Sharpening (CAS)
 * - White balance (temperature & tint) + subtle S-curve contrast + saturation
 * - Luminance-weighted shadow film grain (zero noise on bright highlights)
 *
 * Designed to merge directly inside the AgX EffectPass at zero extra full-screen pass cost.
 */
export class CinematicGradeEffect extends Effect {
  constructor(initial: CinematicGradeParams = {}) {
    super('CinematicGradeEffect', FRAGMENT_SHADER, {
      attributes: EffectAttribute.NONE,
      blendFunction: BlendFunction.SRC,
      uniforms: new Map<string, THREE.Uniform<number>>([
        ['uTemp', new THREE.Uniform(initial.colorTemp ?? 0.0)],
        ['uTint', new THREE.Uniform(initial.colorTint ?? 0.0)],
        ['uContrast', new THREE.Uniform(initial.contrast ?? 1.06)],
        ['uSaturation', new THREE.Uniform(initial.saturation ?? 1.04)],
        ['uGrain', new THREE.Uniform(initial.filmGrain ?? 0.016)],
        ['uSharpen', new THREE.Uniform(initial.sharpen ?? 0.32)],
        ['uChroma', new THREE.Uniform(0.0)],
        ['uTime', new THREE.Uniform(0.0)],
      ]),
    });
  }

  public setChromaticPulse(amount: number): void {
    this.uniforms.get('uChroma')!.value = Math.max(0, Math.min(0.008, amount));
  }

  public setGrading(params: CinematicGradeParams): void {
    if (params.colorTemp !== undefined) {
      this.uniforms.get('uTemp')!.value = params.colorTemp;
    }
    if (params.colorTint !== undefined) {
      this.uniforms.get('uTint')!.value = params.colorTint;
    }
    if (params.contrast !== undefined) {
      this.uniforms.get('uContrast')!.value = params.contrast;
    }
    if (params.saturation !== undefined) {
      this.uniforms.get('uSaturation')!.value = params.saturation;
    }
    if (params.filmGrain !== undefined) {
      this.uniforms.get('uGrain')!.value = params.filmGrain;
    }
    if (params.sharpen !== undefined) {
      this.uniforms.get('uSharpen')!.value = params.sharpen;
    }
  }

  public override update(
    _renderer: THREE.WebGLRenderer,
    _inputBuffer: THREE.WebGLRenderTarget,
    deltaTime = 0,
  ): void {
    const timeUniform = this.uniforms.get('uTime');
    if (timeUniform) {
      timeUniform.value = ((timeUniform.value as number) + deltaTime) % 1000.0;
    }
  }
}
