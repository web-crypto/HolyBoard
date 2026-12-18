import type { ThemeId, ThrowArc } from '../game/types';
import type { CollisionSoundKind } from '../physics/PhysicsWorld';

export type FootstepSurface = 'grass' | 'sand' | 'carpet' | 'board';
export type TensionLevel = 'none' | 'match_point' | 'doremi_watch';

interface Vec3Like {
  x: number;
  y: number;
  z: number;
}

interface ListenerPose {
  pos: Vec3Like;
  forward: Vec3Like;
  up: Vec3Like;
}

interface PannerOptions {
  refDistance?: number;
  rolloffFactor?: number;
  maxDistance?: number;
}

const GARAGE_FRIDGE_POS: [number, number, number] = [3.2, 0.62, -0.95];
const GARAGE_ARCADE_POS: [number, number, number] = [-2.7, 1.24, -0.22];
const COTTAGE_BONFIRE_POS: [number, number, number] = [-0.92, 0.45, -4.65];
const COTTAGE_LAKE_POS: [number, number, number] = [5.5, 0.0, -7.5];

/**
 * Pure Procedural 3D Spatial Web Audio Synthesizer:
 * - Master DynamicsCompressorNode limiter + sidechain ambience ducking (zero clipping)
 * - Shared ConvolverNode with 0 KB procedural stereo IRs (Garage Room 0.44s / Outdoor Air 0.22s)
 * - True HRTF 3D spatialization (PannerNode) synced to live camera listener pose
 * - Catch-cup 1450 Hz lowpass obstruction for enclosed washer clinks inside plywood holes
 * - Organic ±6% pitch & filter Q micro-randomization + arc-coupled throw whooshes
 * - Surface-aware footsteps (grass, sand, carpet, resonant hollow birch-plywood board)
 * - Adaptive low harmonic tension pad (match point & Do-Re-Mi watch pulse)
 * - Theme-matched spatial ambient soundscapes with smooth cross-fades & mute compliance
 */
export class SoundEngine {
  private ctx: AudioContext | null = null;
  private whiteNoiseBuffer: AudioBuffer | null = null;
  private pinkNoiseBuffer: AudioBuffer | null = null;
  public muted = false;

  // Master bus, limiter, reverb send & procedural stereo impulse responses
  private masterGain: GainNode | null = null;
  private masterCompressor: DynamicsCompressorNode | null = null;
  private ambienceBus: GainNode | null = null;
  private sfxBus: GainNode | null = null;
  private reverbSendGain: GainNode | null = null;
  private convolver: ConvolverNode | null = null;
  private garageRoomIR: AudioBuffer | null = null;
  private outdoorAirIR: AudioBuffer | null = null;
  private currentReverbZone: 'garage' | 'outdoor' | null = null;

  // Cached listener pose so camera updates before unlock() apply immediately at startup
  private lastListenerPose: ListenerPose | null = null;

  // Ambient nodes & persistent 3D spatial anchors
  private currentAmbientTheme: ThemeId = 'garage';
  private fireGain: GainNode | null = null;
  private fireCrackleBus: GainNode | null = null;
  private firePanner: PannerNode | null = null;
  private lakeGain: GainNode | null = null;
  private lakePanner: PannerNode | null = null;
  private nightGain: GainNode | null = null;
  private nightAirGain: GainNode | null = null;
  private breezeGain: GainNode | null = null;
  private breezeFilter: BiquadFilterNode | null = null;
  private fridgeHumGain: GainNode | null = null;
  private fridgePanner: PannerNode | null = null;
  private garageRoomGain: GainNode | null = null;
  private garageArcadeBus: GainNode | null = null;
  private arcadePanner: PannerNode | null = null;
  private ambientTimer: number | null = null;
  private cricketCooldown = 0;
  private arcadeCooldown = 4600;

  // Adaptive tension pad (C2 + G2 warm drone routed through ambienceBus)
  private currentTensionLevel: TensionLevel = 'none';
  private tensionGain: GainNode | null = null;
  private tensionFilter: BiquadFilterNode | null = null;
  private tensionLfoDepth: GainNode | null = null;

  public unlock(): void {
    if (!this.ctx) {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) return;
      this.ctx = new AudioCtx();
      this.whiteNoiseBuffer = this.createNoiseBuffer(this.ctx, 3.0);
      this.pinkNoiseBuffer = this.createPinkNoiseBuffer(this.ctx, 4.0);
      this.setupMasterBus();
      if (this.lastListenerPose) {
        this.applyListenerPose(this.lastListenerPose, true);
      }
      this.setupAmbience();
    }
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume();
    }
    this.updateMasterMute(true);
    this.updateReverbZone(true);
    this.updateAmbientLevels();
    this.updateTensionLevels(true);
  }

  public setMuted(muted: boolean): void {
    this.muted = muted;
    this.updateMasterMute(true);
    this.updateAmbientLevels(true);
    this.updateTensionLevels(true);
  }

  public setAmbientTheme(theme: ThemeId): void {
    this.currentAmbientTheme = theme;
    this.updateReverbZone(false);
    this.updateAmbientLevels(false);
  }

  /** Smoothly ducks the ambienceBus underneath dramatic cues (suspense, fist-bump celly, win fanfare). */
  public duckAmbience(targetLinear = 0.42, holdSec = 1.1): void {
    if (!this.ctx || !this.ambienceBus) return;
    const now = this.ctx.currentTime;
    const clampedTarget = Math.min(1, Math.max(0.05, targetLinear));
    const hold = Math.max(0.1, holdSec);
    const param = this.ambienceBus.gain;

    this.cancelParamSmooth(param, now);
    param.setTargetAtTime(clampedTarget, now, 0.045);
    param.setTargetAtTime(1.0, now + hold, 0.28);
  }

  /** Syncs the Web Audio 3D AudioListener to the live Three.js camera pose (modern AudioParam + Safari fallback). */
  public updateListener(pos: Vec3Like, forward: Vec3Like, up: Vec3Like): void {
    if (
      !Number.isFinite(pos.x) ||
      !Number.isFinite(pos.y) ||
      !Number.isFinite(pos.z) ||
      !Number.isFinite(forward.x) ||
      !Number.isFinite(forward.y) ||
      !Number.isFinite(forward.z) ||
      !Number.isFinite(up.x) ||
      !Number.isFinite(up.y) ||
      !Number.isFinite(up.z)
    ) {
      return;
    }

    const fLen = Math.hypot(forward.x, forward.y, forward.z);
    const uLen = Math.hypot(up.x, up.y, up.z);
    if (fLen < 1e-5 || uLen < 1e-5) return;

    const pose: ListenerPose = {
      pos: { x: pos.x, y: pos.y, z: pos.z },
      forward: { x: forward.x / fLen, y: forward.y / fLen, z: forward.z / fLen },
      up: { x: up.x / uLen, y: up.y / uLen, z: up.z / uLen },
    };
    this.lastListenerPose = pose;

    if (this.ctx) {
      this.applyListenerPose(pose, false);
    }
  }

  /** Transitions the warm low harmonic tension pad (C2 + G2) across match states. */
  public setTensionState(level: TensionLevel): void {
    this.currentTensionLevel = level;
    this.updateTensionLevels(false);
  }

  public vibrate(pattern: number | number[]): void {
    if (this.muted) return;
    try {
      navigator.vibrate?.(pattern);
    } catch {
      // ignore unsupported browsers
    }
  }

  private cancelParamSmooth(param: AudioParam, now: number): void {
    const withHold = param as AudioParam & {
      cancelAndHoldAtTime?: (cancelTime: number) => AudioParam;
    };
    try {
      if (typeof withHold.cancelAndHoldAtTime === 'function') {
        withHold.cancelAndHoldAtTime(now);
        return;
      }
    } catch {
      // fallback below
    }
    param.cancelScheduledValues(now);
    param.setValueAtTime(param.value, now);
  }

  private applyListenerPose(pose: ListenerPose, immediate: boolean): void {
    if (!this.ctx) return;
    const listener = this.ctx.listener;
    const now = this.ctx.currentTime;
    const { pos, forward, up } = pose;

    if (
      listener.positionX &&
      listener.positionY &&
      listener.positionZ &&
      listener.forwardX &&
      listener.forwardY &&
      listener.forwardZ &&
      listener.upX &&
      listener.upY &&
      listener.upZ
    ) {
      if (immediate) {
        listener.positionX.setValueAtTime(pos.x, now);
        listener.positionY.setValueAtTime(pos.y, now);
        listener.positionZ.setValueAtTime(pos.z, now);
        listener.forwardX.setValueAtTime(forward.x, now);
        listener.forwardY.setValueAtTime(forward.y, now);
        listener.forwardZ.setValueAtTime(forward.z, now);
        listener.upX.setValueAtTime(up.x, now);
        listener.upY.setValueAtTime(up.y, now);
        listener.upZ.setValueAtTime(up.z, now);
      } else {
        const tau = 0.015;
        listener.positionX.setTargetAtTime(pos.x, now, tau);
        listener.positionY.setTargetAtTime(pos.y, now, tau);
        listener.positionZ.setTargetAtTime(pos.z, now, tau);
        listener.forwardX.setTargetAtTime(forward.x, now, tau);
        listener.forwardY.setTargetAtTime(forward.y, now, tau);
        listener.forwardZ.setTargetAtTime(forward.z, now, tau);
        listener.upX.setTargetAtTime(up.x, now, tau);
        listener.upY.setTargetAtTime(up.y, now, tau);
        listener.upZ.setTargetAtTime(up.z, now, tau);
      }
    } else {
      const legacy = listener as AudioListener & {
        setPosition?: (x: number, y: number, z: number) => void;
        setOrientation?: (
          fx: number,
          fy: number,
          fz: number,
          ux: number,
          uy: number,
          uz: number,
        ) => void;
      };
      legacy.setPosition?.(pos.x, pos.y, pos.z);
      legacy.setOrientation?.(forward.x, forward.y, forward.z, up.x, up.y, up.z);
    }
  }

  private setupMasterBus(): void {
    if (!this.ctx) return;
    const ctx = this.ctx;

    // Master output gain (smooth mute compliance)
    this.masterGain = ctx.createGain();
    this.masterGain.gain.value = this.muted ? 0 : 1;
    this.masterGain.connect(ctx.destination);

    // Master bus limiter/compressor: prevents clipping when multiple clinks + fanfare + cancel stack
    this.masterCompressor = ctx.createDynamicsCompressor();
    this.masterCompressor.threshold.value = -14;
    this.masterCompressor.knee.value = 16;
    this.masterCompressor.ratio.value = 4;
    this.masterCompressor.attack.value = 0.004;
    this.masterCompressor.release.value = 0.14;
    this.masterCompressor.connect(this.masterGain);

    // Ambience bus (subject to sidechain ducking) -> masterCompressor
    this.ambienceBus = ctx.createGain();
    this.ambienceBus.gain.value = 1.0;
    this.ambienceBus.connect(this.masterCompressor);

    // SFX bus -> dry masterCompressor AND wet reverbSendGain -> shared ConvolverNode -> masterCompressor
    this.sfxBus = ctx.createGain();
    this.sfxBus.gain.value = 1.0;
    this.sfxBus.connect(this.masterCompressor);

    // Synthesize 0 KB procedural stereo impulse responses for indoor & outdoor acoustic zones
    this.garageRoomIR = this.createGarageRoomIR(ctx);
    this.outdoorAirIR = this.createOutdoorAirIR(ctx);

    this.convolver = ctx.createConvolver();
    this.convolver.normalize = true;
    this.convolver.connect(this.masterCompressor);

    this.reverbSendGain = ctx.createGain();
    this.reverbSendGain.gain.value = 0;
    this.sfxBus.connect(this.reverbSendGain);
    this.reverbSendGain.connect(this.convolver);
  }

  private updateMasterMute(fast = true): void {
    if (!this.ctx || !this.masterGain) return;
    const now = this.ctx.currentTime;
    const target = this.muted ? 0.0 : 1.0;
    this.cancelParamSmooth(this.masterGain.gain, now);
    this.masterGain.gain.setTargetAtTime(target, now, fast ? 0.025 : 0.08);
  }

  private updateReverbZone(fast = false): void {
    if (!this.ctx || !this.convolver || !this.reverbSendGain) return;
    const now = this.ctx.currentTime;
    const targetZone: 'garage' | 'outdoor' =
      this.currentAmbientTheme === 'garage' ? 'garage' : 'outdoor';
    const targetWet = targetZone === 'garage' ? 0.3 : 0.09;

    if (this.currentReverbZone !== targetZone) {
      const nextIR = targetZone === 'garage' ? this.garageRoomIR : this.outdoorAirIR;
      if (nextIR) {
        this.convolver.buffer = nextIR;
      }
      this.currentReverbZone = targetZone;
    }

    this.cancelParamSmooth(this.reverbSendGain.gain, now);
    this.reverbSendGain.gain.setTargetAtTime(targetWet, now, fast ? 0.04 : 0.25);
  }

  /**
   * 0 KB procedural 0.44s stereo Garage Room IR:
   * - Crisp drywall + carpeted-concrete early reflection taps (16, 24, 33, 47, 62 ms), L/R decorrelated
   * - Warm progressively lowpass-damped diffuse room tail
   */
  private createGarageRoomIR(ctx: AudioContext): AudioBuffer {
    const sr = ctx.sampleRate;
    const duration = 0.44;
    const len = Math.floor(sr * duration);
    const buf = ctx.createBuffer(2, len, sr);
    const chL = buf.getChannelData(0);
    const chR = buf.getChannelData(1);

    let seed = 0x517cc1b7;
    const nextRand = (): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return (seed / 0xffffffff) * 2 - 1;
    };

    const taps: Array<{
      msL: number;
      msR: number;
      gainL: number;
      gainR: number;
      widthMs: number;
    }> = [
      { msL: 15.5, msR: 16.7, gainL: 0.62, gainR: -0.5, widthMs: 1.6 },
      { msL: 24.8, msR: 23.3, gainL: -0.46, gainR: 0.56, widthMs: 1.9 },
      { msL: 32.4, msR: 33.9, gainL: 0.4, gainR: 0.35, widthMs: 2.2 },
      { msL: 47.9, msR: 46.3, gainL: -0.3, gainR: 0.33, widthMs: 2.5 },
      { msL: 61.3, msR: 63.0, gainL: 0.23, gainR: -0.21, widthMs: 2.8 },
    ];

    const addTap = (arr: Float32Array, delayMs: number, gain: number, widthMs: number) => {
      const start = Math.floor((delayMs / 1000) * sr);
      const width = Math.max(4, Math.floor((widthMs / 1000) * sr));
      let lp = 0;
      for (let i = 0; i < width && start + i < len; i++) {
        const u = i / width;
        const env = Math.sin(u * Math.PI) * Math.exp(-u * 2.2);
        const raw = i < 3 ? 0.65 + 0.35 * nextRand() : nextRand() * 0.55;
        lp = lp * 0.45 + raw * 0.55;
        arr[start + i] += lp * env * gain;
      }
    };

    for (const tap of taps) {
      addTap(chL, tap.msL, tap.gainL, tap.widthMs);
      addTap(chR, tap.msR, tap.gainR, tap.widthMs);
    }

    const tailStart = Math.floor(0.016 * sr);
    const fadeInSamples = Math.floor(0.022 * sr);
    const fadeOutSamples = Math.floor(0.025 * sr);
    let lpL = 0;
    let lpR = 0;
    for (let i = tailStart; i < len; i++) {
      const t = i / sr;
      const progress = (i - tailStart) / Math.max(1, len - tailStart);
      const build = Math.min(1, (i - tailStart) / Math.max(1, fadeInSamples));
      const decay = Math.exp(-t * 7.8) * Math.pow(1 - progress, 1.35);
      const tailOut = i >= len - fadeOutSamples ? (len - i) / fadeOutSamples : 1;

      const coeff = 0.42 - progress * 0.3;
      lpL += (nextRand() - lpL) * coeff;
      lpR += (nextRand() - lpR) * coeff;

      const amp = 0.34 * build * decay * tailOut;
      chL[i] += lpL * amp;
      chR[i] += lpR * amp;
    }

    return buf;
  }

  /**
   * 0 KB procedural 0.22s stereo Outdoor Air IR:
   * - Very subtle cedar-fence / lakeside cabin slap reflections + airy open-air whisper
   */
  private createOutdoorAirIR(ctx: AudioContext): AudioBuffer {
    const sr = ctx.sampleRate;
    const duration = 0.22;
    const len = Math.floor(sr * duration);
    const buf = ctx.createBuffer(2, len, sr);
    const chL = buf.getChannelData(0);
    const chR = buf.getChannelData(1);

    let seed = 0x2c9277b5;
    const nextRand = (): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return (seed / 0xffffffff) * 2 - 1;
    };

    const slaps: Array<{
      msL: number;
      msR: number;
      gainL: number;
      gainR: number;
      widthMs: number;
    }> = [
      { msL: 27.5, msR: 29.8, gainL: 0.38, gainR: -0.32, widthMs: 3.2 },
      { msL: 55.2, msR: 52.4, gainL: -0.26, gainR: 0.3, widthMs: 4.0 },
      { msL: 89.0, msR: 93.5, gainL: 0.17, gainR: -0.15, widthMs: 4.8 },
    ];

    const addSlap = (arr: Float32Array, delayMs: number, gain: number, widthMs: number) => {
      const start = Math.floor((delayMs / 1000) * sr);
      const width = Math.max(6, Math.floor((widthMs / 1000) * sr));
      let lp = 0;
      for (let i = 0; i < width && start + i < len; i++) {
        const u = i / width;
        const env = Math.sin(u * Math.PI) * Math.exp(-u * 1.8);
        lp = lp * 0.68 + nextRand() * 0.32;
        arr[start + i] += lp * env * gain;
      }
    };

    for (const slap of slaps) {
      addSlap(chL, slap.msL, slap.gainL, slap.widthMs);
      addSlap(chR, slap.msR, slap.gainR, slap.widthMs);
    }

    const tailStart = Math.floor(0.022 * sr);
    const fadeOutSamples = Math.floor(0.03 * sr);
    let lpL = 0;
    let lpR = 0;
    for (let i = tailStart; i < len; i++) {
      const progress = (i - tailStart) / Math.max(1, len - tailStart);
      const decay = Math.exp(-progress * 4.8) * (1 - progress);
      const tailOut = i >= len - fadeOutSamples ? (len - i) / fadeOutSamples : 1;
      const coeff = 0.24 - progress * 0.14;
      lpL += (nextRand() - lpL) * coeff;
      lpR += (nextRand() - lpR) * coeff;
      const amp = 0.2 * decay * tailOut;
      chL[i] += lpL * amp;
      chR[i] += lpR * amp;
    }

    return buf;
  }

  private createPanner(
    pos: [number, number, number],
    opts?: PannerOptions,
  ): PannerNode | null {
    if (!this.ctx) return null;
    const panner = this.ctx.createPanner();
    try {
      panner.panningModel = 'HRTF';
    } catch {
      panner.panningModel = 'equalpower';
    }
    panner.distanceModel = 'inverse';
    panner.refDistance = opts?.refDistance ?? 1.4;
    panner.rolloffFactor = opts?.rolloffFactor ?? 1.1;
    panner.maxDistance = opts?.maxDistance ?? 50;
    this.setPannerPosition(panner, pos);
    return panner;
  }

  private setPannerPosition(panner: PannerNode, pos: [number, number, number]): void {
    if (!this.ctx) return;
    const [x, y, z] = pos;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return;
    const now = this.ctx.currentTime;
    if (panner.positionX && panner.positionY && panner.positionZ) {
      panner.positionX.setValueAtTime(x, now);
      panner.positionY.setValueAtTime(y, now);
      panner.positionZ.setValueAtTime(z, now);
    } else {
      const legacy = panner as PannerNode & {
        setPosition?: (px: number, py: number, pz: number) => void;
      };
      legacy.setPosition?.(x, y, z);
    }
  }

  /**
   * Returns a short-lived HRTF PannerNode routed into sfxBus when worldPos is valid,
   * or falls back cleanly to sfxBus center when omitted.
   */
  private createSpatialOut(
    worldPos: [number, number, number] | undefined,
    cleanupList: AudioNode[],
    opts?: PannerOptions,
  ): AudioNode | null {
    if (!this.ctx || !this.sfxBus) return null;
    if (
      !worldPos ||
      !Number.isFinite(worldPos[0]) ||
      !Number.isFinite(worldPos[1]) ||
      !Number.isFinite(worldPos[2])
    ) {
      return this.sfxBus;
    }
    const panner = this.createPanner(worldPos, {
      refDistance: opts?.refDistance ?? 2.2,
      rolloffFactor: opts?.rolloffFactor ?? 0.65,
      maxDistance: opts?.maxDistance ?? 45,
    });
    if (!panner) return this.sfxBus;
    panner.connect(this.sfxBus);
    cleanupList.push(panner);
    return panner;
  }

  private scheduleDisconnect(nodes: AudioNode[], afterSec: number): void {
    if (nodes.length === 0) return;
    const ms = Math.ceil((afterSec + 0.16) * 1000);
    window.setTimeout(() => {
      for (const node of nodes) {
        try {
          node.disconnect();
        } catch {
          // already disconnected
        }
      }
    }, ms);
  }

  private jitterPitch(maxFrac = 0.06): number {
    return 1 + (Math.random() * 2 - 1) * maxFrac;
  }

  private jitterQ(baseQ: number, maxFrac = 0.16): number {
    return Math.max(0.3, baseQ * (1 + (Math.random() * 2 - 1) * maxFrac));
  }

  private createNoiseBuffer(ctx: AudioContext, seconds: number): AudioBuffer {
    const len = Math.floor(ctx.sampleRate * seconds);
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < len; i++) {
      data[i] = Math.random() * 2 - 1;
    }
    return buf;
  }

  /** Warm pink-spectrum noise buffer (Paul Kellet filter) for natural fire, lake water & summer breeze. */
  private createPinkNoiseBuffer(ctx: AudioContext, seconds: number): AudioBuffer {
    const len = Math.floor(ctx.sampleRate * seconds);
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const data = buf.getChannelData(0);
    let b0 = 0;
    let b1 = 0;
    let b2 = 0;
    let b3 = 0;
    let b4 = 0;
    let b5 = 0;
    let b6 = 0;
    for (let i = 0; i < len; i++) {
      const white = Math.random() * 2 - 1;
      b0 = 0.99886 * b0 + white * 0.0555179;
      b1 = 0.99332 * b1 + white * 0.0750759;
      b2 = 0.969 * b2 + white * 0.153852;
      b3 = 0.8665 * b3 + white * 0.3104856;
      b4 = 0.55 * b4 + white * 0.5329522;
      b5 = -0.7616 * b5 - white * 0.016898;
      const pink = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.11;
      b6 = white * 0.115926;
      data[i] = Math.max(-1, Math.min(1, pink));
    }
    // Cross-fade the final 1024 samples with the start so the 4s loop is completely seamless!
    const fadeSamples = Math.min(1024, Math.floor(len * 0.05));
    for (let i = 0; i < fadeSamples; i++) {
      const t = i / fadeSamples;
      const tailIdx = len - fadeSamples + i;
      data[tailIdx] = data[tailIdx] * (1 - t) + data[i] * t;
    }
    return buf;
  }

  private setupAmbience(): void {
    if (!this.ctx || !this.whiteNoiseBuffer || !this.pinkNoiseBuffer || !this.ambienceBus) return;
    const ctx = this.ctx;
    const ambBus = this.ambienceBus;

    // 1. COTTAGE BONFIRE: warm low-pass roaring fire rumble + crackle bus anchored at (3.8, 0.4, -3.5)
    this.firePanner = this.createPanner(COTTAGE_BONFIRE_POS, {
      refDistance: 1.4,
      rolloffFactor: 1.1,
    });
    const fireOut: AudioNode = this.firePanner ?? ambBus;
    this.firePanner?.connect(ambBus);

    const fireSrc = ctx.createBufferSource();
    fireSrc.buffer = this.pinkNoiseBuffer;
    fireSrc.loop = true;

    const fireFilter = ctx.createBiquadFilter();
    fireFilter.type = 'lowpass';
    fireFilter.frequency.value = 250;

    this.fireGain = ctx.createGain();
    this.fireGain.gain.value = 0;

    fireSrc.connect(fireFilter);
    fireFilter.connect(this.fireGain);
    this.fireGain.connect(fireOut);
    fireSrc.start();

    this.fireCrackleBus = ctx.createGain();
    this.fireCrackleBus.gain.value = 0;
    this.fireCrackleBus.connect(fireOut);

    // 2. COTTAGE LAKE SHORELINE: gentle lapping water whisper anchored at (0, 0.0, -9.5)
    this.lakePanner = this.createPanner(COTTAGE_LAKE_POS, {
      refDistance: 1.4,
      rolloffFactor: 1.1,
    });
    const lakeOut: AudioNode = this.lakePanner ?? ambBus;
    this.lakePanner?.connect(ambBus);

    const lakeSrc = ctx.createBufferSource();
    lakeSrc.buffer = this.pinkNoiseBuffer;
    lakeSrc.loop = true;

    const lakeBand = ctx.createBiquadFilter();
    lakeBand.type = 'bandpass';
    lakeBand.frequency.value = 500;
    lakeBand.Q.value = 0.9;

    const lakeLP = ctx.createBiquadFilter();
    lakeLP.type = 'lowpass';
    lakeLP.frequency.value = 1050;

    // LFO gently swells shoreline lap every ~7.7 seconds
    const lakeSwell = ctx.createGain();
    lakeSwell.gain.value = 0.58;
    const lakeLfo = ctx.createOscillator();
    lakeLfo.type = 'sine';
    lakeLfo.frequency.value = 0.13;
    const lakeLfoAmp = ctx.createGain();
    lakeLfoAmp.gain.value = 0.4;
    const lakeLfoFreq = ctx.createGain();
    lakeLfoFreq.gain.value = 150;
    lakeLfo.connect(lakeLfoAmp);
    lakeLfoAmp.connect(lakeSwell.gain);
    lakeLfo.connect(lakeLfoFreq);
    lakeLfoFreq.connect(lakeBand.frequency);
    lakeLfo.start();

    this.lakeGain = ctx.createGain();
    this.lakeGain.gain.value = 0;

    lakeSrc.connect(lakeBand);
    lakeBand.connect(lakeLP);
    lakeLP.connect(lakeSwell);
    lakeSwell.connect(this.lakeGain);
    this.lakeGain.connect(lakeOut);
    lakeSrc.start(0, 0.7);

    // 3. NIGHT GLOW: ultra-soft night air bed + bus for warm soft crickets
    const nightAirSrc = ctx.createBufferSource();
    nightAirSrc.buffer = this.pinkNoiseBuffer;
    nightAirSrc.loop = true;

    const nightAirLP = ctx.createBiquadFilter();
    nightAirLP.type = 'lowpass';
    nightAirLP.frequency.value = 280;

    this.nightAirGain = ctx.createGain();
    this.nightAirGain.gain.value = 0;

    nightAirSrc.connect(nightAirLP);
    nightAirLP.connect(this.nightAirGain);
    this.nightAirGain.connect(ambBus);
    nightAirSrc.start(0, 1.4);

    this.nightGain = ctx.createGain();
    this.nightGain.gain.value = 0;
    this.nightGain.connect(ambBus);

    // 4. GOLDEN HOUR & SUNNY BBQ: gentle summer breeze through backyard trees
    const breezeSrc = ctx.createBufferSource();
    breezeSrc.buffer = this.pinkNoiseBuffer;
    breezeSrc.loop = true;

    this.breezeFilter = ctx.createBiquadFilter();
    this.breezeFilter.type = 'bandpass';
    this.breezeFilter.frequency.value = 540;
    this.breezeFilter.Q.value = 0.75;

    const breezeLP = ctx.createBiquadFilter();
    breezeLP.type = 'lowpass';
    breezeLP.frequency.value = 1200;

    const breezeSwell = ctx.createGain();
    breezeSwell.gain.value = 0.65;
    const breezeLfo = ctx.createOscillator();
    breezeLfo.type = 'sine';
    breezeLfo.frequency.value = 0.11;
    const breezeLfoAmp = ctx.createGain();
    breezeLfoAmp.gain.value = 0.32;
    const breezeLfoFreq = ctx.createGain();
    breezeLfoFreq.gain.value = 120;
    breezeLfo.connect(breezeLfoAmp);
    breezeLfoAmp.connect(breezeSwell.gain);
    breezeLfo.connect(breezeLfoFreq);
    breezeLfoFreq.connect(this.breezeFilter.frequency);
    breezeLfo.start();

    this.breezeGain = ctx.createGain();
    this.breezeGain.gain.value = 0;

    breezeSrc.connect(this.breezeFilter);
    this.breezeFilter.connect(breezeLP);
    breezeLP.connect(breezeSwell);
    breezeSwell.connect(this.breezeGain);
    this.breezeGain.connect(ambBus);
    breezeSrc.start(0, 2.3);

    // 5. GARAGE MAN CAVE:
    // - 60/120 Hz mini-fridge compressor hum anchored at East wall (3.20, 0.62, -0.95)
    // - Warm quiet indoor room tone (enveloping)
    // - Muffled arcade attract bleeps anchored at West wall (-2.70, 1.24, -0.22)
    this.fridgePanner = this.createPanner(GARAGE_FRIDGE_POS, {
      refDistance: 1.4,
      rolloffFactor: 1.1,
    });
    const fridgeOut: AudioNode = this.fridgePanner ?? ambBus;
    this.fridgePanner?.connect(ambBus);

    const fridgeLp = ctx.createBiquadFilter();
    fridgeLp.type = 'lowpass';
    fridgeLp.frequency.value = 220;

    const hum60 = ctx.createOscillator();
    hum60.type = 'sine';
    hum60.frequency.value = 60;
    const hum60Gain = ctx.createGain();
    hum60Gain.gain.value = 0.72;

    const hum120 = ctx.createOscillator();
    hum120.type = 'sine';
    hum120.frequency.value = 120;
    const hum120Gain = ctx.createGain();
    hum120Gain.gain.value = 0.28;

    this.fridgeHumGain = ctx.createGain();
    this.fridgeHumGain.gain.value = 0;

    hum60.connect(hum60Gain);
    hum120.connect(hum120Gain);
    hum60Gain.connect(fridgeLp);
    hum120Gain.connect(fridgeLp);
    fridgeLp.connect(this.fridgeHumGain);
    this.fridgeHumGain.connect(fridgeOut);
    hum60.start();
    hum120.start();

    const roomToneSrc = ctx.createBufferSource();
    roomToneSrc.buffer = this.pinkNoiseBuffer;
    roomToneSrc.loop = true;

    const roomToneLp = ctx.createBiquadFilter();
    roomToneLp.type = 'lowpass';
    roomToneLp.frequency.value = 320;

    this.garageRoomGain = ctx.createGain();
    this.garageRoomGain.gain.value = 0;

    roomToneSrc.connect(roomToneLp);
    roomToneLp.connect(this.garageRoomGain);
    this.garageRoomGain.connect(ambBus);
    roomToneSrc.start(0, 1.9);

    this.arcadePanner = this.createPanner(GARAGE_ARCADE_POS, {
      refDistance: 1.4,
      rolloffFactor: 1.1,
    });
    const arcadeOut: AudioNode = this.arcadePanner ?? ambBus;
    this.arcadePanner?.connect(ambBus);

    this.garageArcadeBus = ctx.createGain();
    this.garageArcadeBus.gain.value = 0;
    this.garageArcadeBus.connect(arcadeOut);

    // 6. ADAPTIVE TENSION PAD: subtle warm C2 + G2 harmonic drone with 1.6 Hz pulse for Do-Re-Mi watch
    const tensionC2 = ctx.createOscillator();
    tensionC2.type = 'sine';
    tensionC2.frequency.value = 65.41; // C2
    const tensionC2Gain = ctx.createGain();
    tensionC2Gain.gain.value = 0.65;

    const tensionG2 = ctx.createOscillator();
    tensionG2.type = 'triangle';
    tensionG2.frequency.value = 98.0; // G2
    const tensionG2Gain = ctx.createGain();
    tensionG2Gain.gain.value = 0.35;

    this.tensionFilter = ctx.createBiquadFilter();
    this.tensionFilter.type = 'lowpass';
    this.tensionFilter.frequency.value = 220;
    this.tensionFilter.Q.value = 0.8;

    const tensionPulseGain = ctx.createGain();
    tensionPulseGain.gain.value = 1.0;

    const tensionLfo = ctx.createOscillator();
    tensionLfo.type = 'sine';
    tensionLfo.frequency.value = 1.6;
    this.tensionLfoDepth = ctx.createGain();
    this.tensionLfoDepth.gain.value = 0.0;
    tensionLfo.connect(this.tensionLfoDepth);
    this.tensionLfoDepth.connect(tensionPulseGain.gain);
    tensionLfo.start();

    this.tensionGain = ctx.createGain();
    this.tensionGain.gain.value = 0.0;

    tensionC2.connect(tensionC2Gain);
    tensionG2.connect(tensionG2Gain);
    tensionC2Gain.connect(this.tensionFilter);
    tensionG2Gain.connect(this.tensionFilter);
    this.tensionFilter.connect(tensionPulseGain);
    tensionPulseGain.connect(this.tensionGain);
    this.tensionGain.connect(ambBus);
    tensionC2.start();
    tensionG2.start();

    // Single lightweight scheduler for Cottage crackles, Night Glow crickets & rare Man Cave arcade bleeps
    if (this.ambientTimer === null) {
      this.ambientTimer = window.setInterval(() => {
        if (this.muted || !this.ctx || this.ctx.state !== 'running') {
          return;
        }
        if (this.currentAmbientTheme === 'cottage') {
          if (Math.random() < 0.56) {
            this.playFireCrackle();
          }
        } else if (this.currentAmbientTheme === 'night') {
          this.cricketCooldown -= 210;
          if (this.cricketCooldown <= 0) {
            this.playSoftCricketChirp();
            // Natural organic pause between chirps (~0.85s to 2.2s)
            this.cricketCooldown = 850 + Math.random() * 1350;
          }
        } else if (this.currentAmbientTheme === 'garage') {
          this.arcadeCooldown -= 210;
          if (this.arcadeCooldown <= 0) {
            this.playMuffledArcadeBleep();
            // Rare atmospheric background attract-mode bleep (~5.8s to 11.8s)
            this.arcadeCooldown = 5800 + Math.random() * 6000;
          }
        }
      }, 210);
    }
  }

  private updateTensionLevels(fast = false): void {
    if (!this.ctx || !this.tensionGain || !this.tensionLfoDepth || !this.tensionFilter) return;
    const now = this.ctx.currentTime;
    const tau = fast ? 0.08 : 0.55;
    const active = !this.muted;
    const level = active ? this.currentTensionLevel : 'none';

    const targetGain =
      level === 'doremi_watch' ? 0.032 : level === 'match_point' ? 0.018 : 0.0;
    const targetPulseDepth = level === 'doremi_watch' ? 0.28 : 0.0;
    const targetCutoff = level === 'doremi_watch' ? 290 : 220;

    this.cancelParamSmooth(this.tensionGain.gain, now);
    this.tensionGain.gain.setTargetAtTime(targetGain, now, tau);

    this.cancelParamSmooth(this.tensionLfoDepth.gain, now);
    this.tensionLfoDepth.gain.setTargetAtTime(targetPulseDepth, now, tau);

    this.cancelParamSmooth(this.tensionFilter.frequency, now);
    this.tensionFilter.frequency.setTargetAtTime(targetCutoff, now, tau);
  }

  private updateAmbientLevels(fast = false): void {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    const tau = fast ? 0.08 : 0.45;
    const active = !this.muted;
    const theme = this.currentAmbientTheme;

    const fade = (node: GainNode | null, target: number) => {
      if (!node) return;
      this.cancelParamSmooth(node.gain, now);
      node.gain.setTargetAtTime(target, now, tau);
    };

    const isGarage = active && theme === 'garage';
    const isCottage = active && theme === 'cottage';
    const isNight = active && theme === 'night';
    const isGolden = active && theme === 'golden';
    const isSunny = active && theme === 'sunny';

    // Garage Man Cave: spatialized East-wall fridge hum + quiet room tone + West-wall arcade bus
    // (Pre-panner gains compensate cleanly for inverse-distance HRTF attenuation at court distance)
    fade(this.fridgeHumGain, isGarage ? 0.032 : 0.0);
    fade(this.garageRoomGain, isGarage ? 0.008 : 0.0);
    fade(this.garageArcadeBus, isGarage ? 2.4 : 0.0);

    // Cottage: spatialized bonfire + crackles at (3.8, 0.4, -3.5) & lakeside shoreline at (0, 0, -9.5)
    fade(this.fireGain, isCottage ? 0.42 : 0.0);
    fade(this.fireCrackleBus, isCottage ? 2.6 : 0.0);
    fade(this.lakeGain, isCottage ? 0.34 : 0.0);

    // Night Glow: soft twilight air + gentle crickets bus
    fade(this.nightAirGain, isNight ? 0.016 : 0.0);
    fade(this.nightGain, isNight ? 1.0 : 0.0);

    // Golden Hour / Sunny BBQ: ultra-subtle warm summer breeze
    fade(this.breezeGain, isSunny ? 0.038 : isGolden ? 0.032 : 0.0);
    if (this.breezeFilter && (isSunny || isGolden)) {
      this.breezeFilter.frequency.setTargetAtTime(isSunny ? 640 : 490, now, 0.5);
    }
  }

  /** Rare, ultra-subtle muffled retro arcade cabinet attract bleep anchored on the garage West wall. */
  private playMuffledArcadeBleep(): void {
    if (!this.ctx || !this.garageArcadeBus) return;
    const ctx = this.ctx;
    const now = ctx.currentTime;

    const motifs = [
      [523.25, 659.25, 783.99],
      [440.0, 587.33],
      [659.25, 587.33, 659.25],
      [392.0, 523.25, 659.25],
    ];
    const notes = motifs[Math.floor(Math.random() * motifs.length)];

    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 920;
    lp.connect(this.garageArcadeBus);

    notes.forEach((freq, idx) => {
      const t0 = now + idx * 0.075;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'square';
      osc.frequency.setValueAtTime(freq, t0);
      gain.gain.setValueAtTime(0.0001, t0);
      gain.gain.linearRampToValueAtTime(0.0075, t0 + 0.008);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.068);
      osc.connect(gain);
      gain.connect(lp);
      osc.start(t0);
      osc.stop(t0 + 0.075);
    });

    this.scheduleDisconnect([lp], notes.length * 0.075 + 0.12);
  }

  private playFireCrackle(): void {
    if (!this.ctx || !this.whiteNoiseBuffer || !this.fireCrackleBus) return;
    const now = this.ctx.currentTime;
    const src = this.ctx.createBufferSource();
    src.buffer = this.whiteNoiseBuffer;

    const bp = this.ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = 1800 + Math.random() * 2600;
    bp.Q.value = 2.4;

    const gain = this.ctx.createGain();
    const vol = 0.028 + Math.random() * 0.05;
    gain.gain.setValueAtTime(vol, now);
    gain.gain.exponentialRampToValueAtTime(0.0008, now + 0.028 + Math.random() * 0.03);

    src.connect(bp);
    bp.connect(gain);
    gain.connect(this.fireCrackleBus);
    src.start(now, Math.random() * 1.8, 0.08);
  }

  /** Warm, delicate 3-to-4-pulse night cricket chirp routed through the cross-fading night bus. */
  private playSoftCricketChirp(): void {
    if (!this.ctx || !this.nightGain) return;
    const now = this.ctx.currentTime;
    const baseFreq = 3850 + Math.random() * 480;
    const pulses = Math.random() < 0.55 ? 3 : 4;
    const peakVol = 0.009 + Math.random() * 0.007;

    const osc = this.ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(baseFreq, now);

    // Slight warm chorus companion voice for realistic distant meadow depth
    const osc2 = this.ctx.createOscillator();
    osc2.type = 'sine';
    osc2.frequency.setValueAtTime(baseFreq * 1.004, now);

    const env = this.ctx.createGain();
    env.gain.setValueAtTime(0.0001, now);

    const step = 0.046;
    for (let i = 0; i < pulses; i++) {
      const t0 = now + i * step;
      env.gain.setValueAtTime(0.0001, t0);
      env.gain.linearRampToValueAtTime(peakVol, t0 + 0.01);
      env.gain.exponentialRampToValueAtTime(0.0002, t0 + 0.034);
    }

    const totalDur = pulses * step + 0.04;
    osc.connect(env);
    osc2.connect(env);
    env.connect(this.nightGain);

    osc.start(now);
    osc2.start(now);
    osc.stop(now + totalDur);
    osc2.stop(now + totalDur);
  }

  public playTapLock(step: 1 | 2 | 3, quality?: 'perfect' | 'clean' | 'wobble'): void {
    this.vibrate(step === 3 && quality === 'perfect' ? [16, 20, 26] : 14);
    if (this.muted || !this.ctx || !this.sfxBus) return;

    const now = this.ctx.currentTime;
    if (step === 1) {
      this.tone(523.25, 'triangle', 0.09, 0.14, now); // C5
    } else if (step === 2) {
      this.tone(659.25, 'triangle', 0.1, 0.16, now); // E5
    } else if (quality === 'perfect') {
      // Shimmering perfect-flat frisbee zing!
      this.tone(783.99, 'sine', 0.18, 0.18, now); // G5
      this.tone(1046.5, 'triangle', 0.24, 0.15, now + 0.035); // C6
      this.tone(1567.98, 'sine', 0.26, 0.09, now + 0.065); // G6
    } else if (quality === 'clean') {
      this.tone(740, 'triangle', 0.14, 0.15, now);
      this.tone(987.77, 'sine', 0.16, 0.1, now + 0.04);
    } else {
      // Slightly wobbly pitch drop warning
      const osc = this.ctx.createOscillator();
      const gain = this.ctx.createGain();
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(340, now);
      osc.frequency.exponentialRampToValueAtTime(195, now + 0.16);
      gain.gain.setValueAtTime(0.09, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.18);
      osc.connect(gain);
      gain.connect(this.sfxBus);
      osc.start(now);
      osc.stop(now + 0.19);
    }
  }

  public playWasherClink(worldPos?: [number, number, number]): void {
    if (this.muted || !this.ctx || !this.sfxBus) return;
    const now = this.ctx.currentTime;
    const cleanup: AudioNode[] = [];
    const out = this.createSpatialOut(worldPos, cleanup, { refDistance: 2.0, rolloffFactor: 0.65 });
    if (!out) return;
    const p = this.jitterPitch(0.035);
    this.tone(2150 * p, 'sine', 0.09, 0.075, now, out);
    this.tone(3320 * p, 'sine', 0.07, 0.05, now + 0.008, out);
    this.scheduleDisconnect(cleanup, 0.12);
  }

  public playArcSelect(arc: ThrowArc): void {
    this.vibrate(9);
    if (this.muted || !this.ctx || !this.sfxBus) return;
    const now = this.ctx.currentTime;
    if (arc === 'low') {
      this.tone(440, 'triangle', 0.065, 0.1, now);
      this.tone(392, 'sine', 0.075, 0.08, now + 0.025);
    } else if (arc === 'mid') {
      this.tone(587.33, 'triangle', 0.075, 0.1, now);
      this.tone(659.25, 'sine', 0.07, 0.07, now + 0.025);
    } else {
      this.tone(698.46, 'triangle', 0.075, 0.1, now);
      this.tone(932.33, 'sine', 0.095, 0.09, now + 0.03);
    }
  }

  /** Velocity & arc-coupled throw whoosh ('low': snappy high-velocity zip; 'high': airy longer lob). */
  public playThrowWhoosh(flatnessError: number, arc: ThrowArc = 'mid'): void {
    if (this.muted || !this.ctx || !this.whiteNoiseBuffer || !this.sfxBus) return;
    const now = this.ctx.currentTime;
    const src = this.ctx.createBufferSource();
    src.buffer = this.whiteNoiseBuffer;

    const p = this.jitterPitch(0.04);
    const isFlat = flatnessError < 0.16;

    const profile =
      arc === 'low'
        ? {
            startHz: 560 * p,
            peakHz: 1950 * p,
            endHz: 440 * p,
            peakAt: 0.055,
            sweepEnd: 0.17,
            riseAt: 0.035,
            dur: 0.19,
            peakGain: 0.18,
            q: isFlat ? 3.8 : 1.7,
          }
        : arc === 'high'
          ? {
              startHz: 300 * p,
              peakHz: 980 * p,
              endHz: 240 * p,
              peakAt: 0.14,
              sweepEnd: 0.35,
              riseAt: 0.095,
              dur: 0.38,
              peakGain: 0.135,
              q: isFlat ? 2.4 : 1.1,
            }
          : {
              startHz: 420 * p,
              peakHz: 1450 * p,
              endHz: 320 * p,
              peakAt: 0.09,
              sweepEnd: 0.24,
              riseAt: 0.06,
              dur: 0.26,
              peakGain: 0.16,
              q: isFlat ? 3.2 : 1.4,
            };

    const filter = this.ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.Q.value = this.jitterQ(profile.q, 0.08);
    filter.frequency.setValueAtTime(profile.startHz, now);
    filter.frequency.exponentialRampToValueAtTime(profile.peakHz, now + profile.peakAt);
    filter.frequency.exponentialRampToValueAtTime(profile.endHz, now + profile.sweepEnd);

    const gain = this.ctx.createGain();
    gain.gain.setValueAtTime(0.001, now);
    gain.gain.linearRampToValueAtTime(profile.peakGain, now + profile.riseAt);
    gain.gain.exponentialRampToValueAtTime(0.001, now + profile.dur);

    src.connect(filter);
    filter.connect(gain);
    gain.connect(this.sfxBus);
    src.start(now, Math.random() * 1.5, profile.dur + 0.03);
  }

  public playImpact(
    kind: CollisionSoundKind,
    intensity: number,
    worldPos?: [number, number, number],
    inCup?: boolean,
  ): void {
    if (this.muted || !this.ctx || !this.sfxBus) return;
    const ctx = this.ctx;
    const clamped = Math.min(1, Math.max(0.15, intensity));
    const now = ctx.currentTime;

    const cleanup: AudioNode[] = [];
    const spatialOut = this.createSpatialOut(worldPos, cleanup, {
      refDistance: 2.2,
      rolloffFactor: 0.65,
    });
    if (!spatialOut) return;

    // Catch-cup obstruction: 1450 Hz lowpass muffles impacts inside a plywood catch cup authentically
    let out: AudioNode = spatialOut;
    if (inCup === true) {
      const cupFilter = ctx.createBiquadFilter();
      cupFilter.type = 'lowpass';
      cupFilter.frequency.value = 1450;
      cupFilter.Q.value = 0.85;
      cupFilter.connect(spatialOut);
      cleanup.push(cupFilter);
      out = cupFilter;
    }

    let maxDur = 0.25;

    if (kind === 'carpet') {
      // Muffled royal-blue marine carpet thud + subtle carpet-nap brush with ±6% pitch & Q jitter
      const p = this.jitterPitch(0.06);
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime((135 + clamped * 45) * p, now);
      osc.frequency.exponentialRampToValueAtTime(52 * p, now + 0.09);
      g.gain.setValueAtTime(0.22 * clamped, now);
      g.gain.exponentialRampToValueAtTime(0.001, now + 0.1);
      osc.connect(g);
      g.connect(out);
      osc.start(now);
      osc.stop(now + 0.11);

      if (this.whiteNoiseBuffer) {
        const src = ctx.createBufferSource();
        src.buffer = this.whiteNoiseBuffer;
        const bp = ctx.createBiquadFilter();
        bp.type = 'bandpass';
        bp.frequency.value = (560 + clamped * 160) * this.jitterPitch(0.06);
        bp.Q.value = this.jitterQ(1.05, 0.16);
        const ng = ctx.createGain();
        ng.gain.setValueAtTime(0.045 * clamped, now);
        ng.gain.exponentialRampToValueAtTime(0.0008, now + 0.055);
        src.connect(bp);
        bp.connect(ng);
        ng.connect(out);
        src.start(now, Math.random() * 1.5, 0.07);
      }
      maxDur = 0.14;
    } else if (kind === 'wood') {
      // Crisp hollow plywood clack with ±6% pitch & resonant body Q micro-randomization
      const p = this.jitterPitch(0.06);
      const p2 = this.jitterPitch(0.06);
      const bodyFilter = ctx.createBiquadFilter();
      bodyFilter.type = 'peaking';
      bodyFilter.frequency.value = 620 * p;
      bodyFilter.Q.value = this.jitterQ(1.5, 0.18);
      bodyFilter.gain.value = 2.4;
      bodyFilter.connect(out);
      cleanup.push(bodyFilter);

      this.tone((420 + clamped * 160) * p, 'triangle', 0.07, 0.18 * clamped, now, bodyFilter);
      this.tone(860 * p2, 'sine', 0.045, 0.11 * clamped, now, bodyFilter);
      maxDur = 0.11;
    } else if (kind === 'washer') {
      // Bright painted-steel washer TING with ±6% pitch & shimmer Q jitter
      const p = this.jitterPitch(0.06);
      const metalFilter = ctx.createBiquadFilter();
      metalFilter.type = 'peaking';
      metalFilter.frequency.value = 2600 * p;
      metalFilter.Q.value = this.jitterQ(2.4, 0.18);
      metalFilter.gain.value = 2.2;
      metalFilter.connect(out);
      cleanup.push(metalFilter);

      this.tone(1860 * p, 'sine', 0.16, 0.15 * clamped, now, metalFilter);
      this.tone(2940 * p * this.jitterPitch(0.02), 'sine', 0.12, 0.11 * clamped, now, metalFilter);
      this.tone(4480 * p * this.jitterPitch(0.02), 'sine', 0.08, 0.06 * clamped, now, metalFilter);
      maxDur = 0.2;
    } else if (kind === 'ground') {
      const p = this.jitterPitch(0.05);
      if (this.currentAmbientTheme === 'garage') {
        // Dense indoor carpet-over-concrete garage slab thump!
        const osc = ctx.createOscillator();
        const g = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime((118 + clamped * 36) * p, now);
        osc.frequency.exponentialRampToValueAtTime(46 * p, now + 0.075);
        g.gain.setValueAtTime(0.18 * clamped, now);
        g.gain.exponentialRampToValueAtTime(0.001, now + 0.085);
        osc.connect(g);
        g.connect(out);
        osc.start(now);
        osc.stop(now + 0.095);
      } else {
        this.tone(92 * p, 'sine', 0.08, 0.14 * clamped, now, out);
      }
      if (this.whiteNoiseBuffer) {
        const src = ctx.createBufferSource();
        src.buffer = this.whiteNoiseBuffer;
        const filt = ctx.createBiquadFilter();
        const g = ctx.createGain();
        if (this.currentAmbientTheme === 'cottage') {
          // Crisp soft beach sand splash shush
          filt.type = 'bandpass';
          filt.frequency.value = (1750 + clamped * 450) * p;
          filt.Q.value = this.jitterQ(1.1, 0.14);
          g.gain.setValueAtTime(0.095 * clamped, now);
          g.gain.exponentialRampToValueAtTime(0.0008, now + 0.11);
        } else if (this.currentAmbientTheme === 'garage') {
          // Crisp short low-pile indoor carpet scuff
          filt.type = 'bandpass';
          filt.frequency.value = (640 + clamped * 180) * p;
          filt.Q.value = this.jitterQ(1.0, 0.14);
          g.gain.setValueAtTime(0.048 * clamped, now);
          g.gain.exponentialRampToValueAtTime(0.0008, now + 0.06);
        } else {
          // Soft backyard lawn turf thud/brush
          filt.type = 'lowpass';
          filt.frequency.value = 720 * p;
          filt.Q.value = this.jitterQ(0.8, 0.14);
          g.gain.setValueAtTime(0.06 * clamped, now);
          g.gain.exponentialRampToValueAtTime(0.0008, now + 0.075);
        }
        src.connect(filt);
        filt.connect(g);
        g.connect(out);
        src.start(now, Math.random() * 1.4, 0.13);
      }
      maxDur = 0.16;
    } else if (kind === 'hole') {
      // Satisfying hollow box rattle-clunk with ±6% pitch & box resonance Q jitter
      this.vibrate([22, 30, 36]);
      const p = this.jitterPitch(0.06);
      const p2 = this.jitterPitch(0.06);
      const p3 = this.jitterPitch(0.06);
      const boxFilter = ctx.createBiquadFilter();
      boxFilter.type = 'peaking';
      boxFilter.frequency.value = 290 * p;
      boxFilter.Q.value = this.jitterQ(1.6, 0.18);
      boxFilter.gain.value = 2.5;
      boxFilter.connect(out);
      cleanup.push(boxFilter);

      const t1 = 0.055 + (Math.random() - 0.5) * 0.008;
      const t2 = 0.095 + (Math.random() - 0.5) * 0.01;
      this.tone(240 * p, 'triangle', 0.09, 0.22, now, boxFilter);
      this.tone(360 * p2, 'triangle', 0.08, 0.16, now + t1, boxFilter);
      this.tone(175 * p3, 'sine', 0.12, 0.2, now + t2, boxFilter);
      maxDur = 0.26;
    }

    this.scheduleDisconnect(cleanup, maxDur);
  }

  /**
   * Surface-aware procedural footsteps with organic step-to-step pitch/Q variation
   * and optional 3D worldPos HRTF spatialization:
   * - 'grass': soft filtered noise brush + dull turf thump
   * - 'sand': crisp high-mid granular crunch burst
   * - 'carpet': muffled low-mid carpeted-concrete sneaker step
   * - 'board': resonant hollow birch-plywood deck thud (~165 Hz body + ~380 Hz panel tap)
   */
  public playFootstep(surface: FootstepSurface, worldPos?: [number, number, number]): void {
    if (this.muted || !this.ctx || !this.sfxBus) return;
    const ctx = this.ctx;
    const now = ctx.currentTime;
    const cleanup: AudioNode[] = [];
    const out = this.createSpatialOut(worldPos, cleanup, {
      refDistance: 2.0,
      rolloffFactor: 0.75,
    });
    if (!out) return;

    const p = this.jitterPitch(0.07);

    if (surface === 'grass') {
      // Dull turf heel thump
      const osc = ctx.createOscillator();
      const og = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(88 * p, now);
      osc.frequency.exponentialRampToValueAtTime(45 * p, now + 0.065);
      og.gain.setValueAtTime(0.0001, now);
      og.gain.linearRampToValueAtTime(0.095, now + 0.006);
      og.gain.exponentialRampToValueAtTime(0.0008, now + 0.072);
      osc.connect(og);
      og.connect(out);
      osc.start(now);
      osc.stop(now + 0.08);

      // Soft filtered lawn grass brush
      if (this.pinkNoiseBuffer) {
        const src = ctx.createBufferSource();
        src.buffer = this.pinkNoiseBuffer;
        const bp = ctx.createBiquadFilter();
        bp.type = 'bandpass';
        bp.frequency.value = 1150 * this.jitterPitch(0.08);
        bp.Q.value = this.jitterQ(0.95, 0.16);
        const ng = ctx.createGain();
        ng.gain.setValueAtTime(0.0001, now);
        ng.gain.linearRampToValueAtTime(0.068, now + 0.012);
        ng.gain.exponentialRampToValueAtTime(0.0008, now + 0.085);
        src.connect(bp);
        bp.connect(ng);
        ng.connect(out);
        src.start(now, Math.random() * 2.2, 0.1);
      }
      this.scheduleDisconnect(cleanup, 0.14);
    } else if (surface === 'sand') {
      // Soft yielding sand sub-thump
      const osc = ctx.createOscillator();
      const og = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(94 * p, now);
      osc.frequency.exponentialRampToValueAtTime(48 * p, now + 0.055);
      og.gain.setValueAtTime(0.0001, now);
      og.gain.linearRampToValueAtTime(0.058, now + 0.007);
      og.gain.exponentialRampToValueAtTime(0.0008, now + 0.062);
      osc.connect(og);
      og.connect(out);
      osc.start(now);
      osc.stop(now + 0.07);

      // Crisp high-mid granular beach sand crunch burst (two quick heel-to-toe grit impulses)
      if (this.whiteNoiseBuffer) {
        const bursts: Array<{ offset: number; freq: number; peak: number; dur: number }> = [
          { offset: 0, freq: 2450 * p, peak: 0.088, dur: 0.065 },
          { offset: 0.026, freq: 3150 * this.jitterPitch(0.07), peak: 0.056, dur: 0.068 },
        ];
        for (const b of bursts) {
          const t0 = now + b.offset;
          const src = ctx.createBufferSource();
          src.buffer = this.whiteNoiseBuffer;
          const bp = ctx.createBiquadFilter();
          bp.type = 'bandpass';
          bp.frequency.value = b.freq;
          bp.Q.value = this.jitterQ(1.35, 0.18);
          const ng = ctx.createGain();
          ng.gain.setValueAtTime(0.0001, t0);
          ng.gain.linearRampToValueAtTime(b.peak, t0 + 0.008);
          ng.gain.exponentialRampToValueAtTime(0.0008, t0 + b.dur);
          src.connect(bp);
          bp.connect(ng);
          ng.connect(out);
          src.start(t0, Math.random() * 1.8, b.dur + 0.02);
        }
      }
      this.scheduleDisconnect(cleanup, 0.16);
    } else if (surface === 'carpet') {
      // Muffled low-mid carpeted-concrete sneaker step
      const osc = ctx.createOscillator();
      const og = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(108 * p, now);
      osc.frequency.exponentialRampToValueAtTime(48 * p, now + 0.065);
      og.gain.setValueAtTime(0.0001, now);
      og.gain.linearRampToValueAtTime(0.118, now + 0.005);
      og.gain.exponentialRampToValueAtTime(0.0008, now + 0.074);
      osc.connect(og);
      og.connect(out);
      osc.start(now);
      osc.stop(now + 0.082);

      if (this.pinkNoiseBuffer) {
        const src = ctx.createBufferSource();
        src.buffer = this.pinkNoiseBuffer;
        const bp = ctx.createBiquadFilter();
        bp.type = 'bandpass';
        bp.frequency.value = 560 * this.jitterPitch(0.07);
        bp.Q.value = this.jitterQ(1.1, 0.16);
        const ng = ctx.createGain();
        ng.gain.setValueAtTime(0.0001, now);
        ng.gain.linearRampToValueAtTime(0.052, now + 0.007);
        ng.gain.exponentialRampToValueAtTime(0.0008, now + 0.055);
        src.connect(bp);
        bp.connect(ng);
        ng.connect(out);
        src.start(now, Math.random() * 2.2, 0.07);
      }
      this.scheduleDisconnect(cleanup, 0.13);
    } else {
      // 'board': distinct resonant hollow birch-plywood deck thud (~165 Hz body + ~380 Hz panel tap)
      const p2 = this.jitterPitch(0.06);

      // 1. Hollow birch box body resonance (~165 Hz)
      const bodyOsc = ctx.createOscillator();
      const bodyGain = ctx.createGain();
      bodyOsc.type = 'triangle';
      bodyOsc.frequency.setValueAtTime(168 * p, now);
      bodyOsc.frequency.exponentialRampToValueAtTime(144 * p, now + 0.11);
      bodyGain.gain.setValueAtTime(0.0001, now);
      bodyGain.gain.linearRampToValueAtTime(0.2, now + 0.005);
      bodyGain.gain.exponentialRampToValueAtTime(0.0008, now + 0.135);

      const bodyLP = ctx.createBiquadFilter();
      bodyLP.type = 'lowpass';
      bodyLP.frequency.value = 520;
      bodyLP.Q.value = this.jitterQ(1.5, 0.14);

      bodyOsc.connect(bodyLP);
      bodyLP.connect(bodyGain);
      bodyGain.connect(out);
      bodyOsc.start(now);
      bodyOsc.stop(now + 0.145);

      // 2. Birch-plywood deck panel tap (~380 Hz)
      this.tone(380 * p2, 'triangle', 0.058, 0.135, now, out);

      // 3. Brief sneaker-on-carpeted-deck sole contact transient
      if (this.whiteNoiseBuffer) {
        const src = ctx.createBufferSource();
        src.buffer = this.whiteNoiseBuffer;
        const bp = ctx.createBiquadFilter();
        bp.type = 'bandpass';
        bp.frequency.value = 940 * p2;
        bp.Q.value = this.jitterQ(1.4, 0.16);
        const ng = ctx.createGain();
        ng.gain.setValueAtTime(0.0001, now);
        ng.gain.linearRampToValueAtTime(0.068, now + 0.004);
        ng.gain.exponentialRampToValueAtTime(0.0008, now + 0.048);
        src.connect(bp);
        bp.connect(ng);
        ng.connect(out);
        src.start(now, Math.random() * 1.6, 0.06);
      }

      this.scheduleDisconnect(cleanup, 0.2);
    }
  }

  public playScoreChime(holeValue: 1 | 3 | 5, worldPos?: [number, number, number]): void {
    if (this.muted || !this.ctx || !this.sfxBus) return;
    const now = this.ctx.currentTime;
    const cleanup: AudioNode[] = [];
    const out = this.createSpatialOut(worldPos, cleanup, {
      refDistance: 3.0,
      rolloffFactor: 0.45,
    });
    if (!out) return;

    if (holeValue === 1) {
      this.tone(587.33, 'triangle', 0.2, 0.16, now + 0.08, out); // D5
      this.tone(880, 'sine', 0.24, 0.14, now + 0.15, out); // A5
    } else if (holeValue === 3) {
      this.tone(659.25, 'triangle', 0.2, 0.18, now + 0.06, out); // E5
      this.tone(830.61, 'triangle', 0.22, 0.16, now + 0.13, out); // G#5
      this.tone(987.77, 'sine', 0.28, 0.16, now + 0.2, out); // B5
    } else {
      // Big 5-pointer chord!
      this.tone(523.25, 'triangle', 0.2, 0.18, now + 0.04, out);
      this.tone(659.25, 'triangle', 0.22, 0.18, now + 0.1, out);
      this.tone(783.99, 'triangle', 0.25, 0.18, now + 0.16, out);
      this.tone(1046.5, 'sine', 0.38, 0.2, now + 0.22, out);
    }
    this.scheduleDisconnect(cleanup, 0.68);
  }

  /** Crisp, unmistakable metallic wipe-out sting when a throw cancels an opponent's same-hole washer. */
  public playCancelSound(holeValue: 1 | 3 | 5, worldPos?: [number, number, number]): void {
    this.vibrate([22, 26, 38]);
    if (this.muted || !this.ctx || !this.sfxBus) return;
    const now = this.ctx.currentTime;
    const cleanup: AudioNode[] = [];
    const out = this.createSpatialOut(worldPos, cleanup, {
      refDistance: 3.0,
      rolloffFactor: 0.45,
    });
    if (!out) return;

    const base = holeValue === 5 ? 698.46 : holeValue === 3 ? 622.25 : 554.37;
    // Metallic clash + descending "cancelled" double-hit (distinct from rising score chime)
    this.tone(1980, 'sine', 0.09, 0.1, now + 0.03, out);
    this.tone(base, 'triangle', 0.17, 0.18, now + 0.05, out);
    this.tone(base * 0.749, 'triangle', 0.28, 0.19, now + 0.15, out); // crisp descending fourth
    this.tone(base * 0.5, 'sine', 0.26, 0.12, now + 0.16, out);
    this.scheduleDisconnect(cleanup, 0.52);
  }

  public playDoReMiWatchCue(): void {
    this.vibrate([12, 24, 18]);
    if (this.muted || !this.ctx || !this.sfxBus) return;
    const now = this.ctx.currentTime;
    // Rising high-stakes harmonic pulse (A5 -> E6)
    this.tone(880, 'triangle', 0.22, 0.12, now);
    this.tone(1318.51, 'sine', 0.34, 0.13, now + 0.09);
  }

  /** Hype metallic spark + celebratory upward chime when a sitting washer gets knocked into a hole! */
  public playKnockInChime(holeValue: 1 | 3 | 5 = 3, worldPos?: [number, number, number]): void {
    this.vibrate([22, 24, 34, 24, 52]);
    if (this.muted || !this.ctx || !this.sfxBus) return;
    const now = this.ctx.currentTime;
    const cleanup: AudioNode[] = [];
    const out = this.createSpatialOut(worldPos, cleanup, {
      refDistance: 3.0,
      rolloffFactor: 0.45,
    });
    if (!out) return;

    // Crisp bright steel clash accent
    this.tone(2240, 'sine', 0.11, 0.12, now, out);
    this.tone(3380, 'sine', 0.09, 0.08, now + 0.01, out);

    const chord =
      holeValue === 5
        ? [587.33, 739.99, 880, 1174.66, 1479.98]
        : holeValue === 3
          ? [523.25, 659.25, 783.99, 1046.5]
          : [493.88, 659.25, 783.99];
    chord.forEach((freq, i) => {
      this.tone(
        freq,
        i === chord.length - 1 ? 'sine' : 'triangle',
        0.28,
        0.17,
        now + 0.03 + i * 0.052,
        out,
      );
    });
    this.scheduleDisconnect(cleanup, 0.7);
  }

  /** Crisp low cinematic suspense swell as Throw #3 closes in during Do-Re-Mi Watch slow-mo! */
  public playDoReMiSuspense(): void {
    this.vibrate([16, 95, 26]);
    if (this.muted || !this.ctx || !this.sfxBus) return;
    this.duckAmbience(0.42, 1.35);
    const now = this.ctx.currentTime;
    const ctx = this.ctx;
    const sfxOut = this.sfxBus;

    // Warm cinematic sub-fifth swell (C2 + G2) through a gently opening lowpass filter
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(125, now);
    lp.frequency.exponentialRampToValueAtTime(420, now + 0.65);
    lp.frequency.exponentialRampToValueAtTime(140, now + 1.45);
    lp.Q.value = 1.6;

    const swellGain = ctx.createGain();
    swellGain.gain.setValueAtTime(0.0001, now);
    swellGain.gain.linearRampToValueAtTime(0.2, now + 0.55);
    swellGain.gain.exponentialRampToValueAtTime(0.0008, now + 1.5);

    const sub1 = ctx.createOscillator();
    sub1.type = 'sine';
    sub1.frequency.setValueAtTime(65.41, now);
    sub1.frequency.linearRampToValueAtTime(69.3, now + 0.9);

    const sub2 = ctx.createOscillator();
    sub2.type = 'triangle';
    sub2.frequency.setValueAtTime(98.0, now);
    sub2.frequency.linearRampToValueAtTime(103.83, now + 0.9);

    sub1.connect(lp);
    sub2.connect(lp);
    lp.connect(swellGain);
    swellGain.connect(sfxOut);

    sub1.start(now);
    sub2.start(now);
    sub1.stop(now + 1.55);
    sub2.stop(now + 1.55);

    // Subtle dramatic heartbeat pulse + delicate upper tension shimmer
    const beat = (t0: number, amp: number) => {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.type = 'sine';
      o.frequency.setValueAtTime(76, t0);
      o.frequency.exponentialRampToValueAtTime(40, t0 + 0.13);
      g.gain.setValueAtTime(amp, t0);
      g.gain.exponentialRampToValueAtTime(0.0008, t0 + 0.15);
      o.connect(g);
      g.connect(sfxOut);
      o.start(t0);
      o.stop(t0 + 0.16);
    };
    beat(now, 0.15);
    beat(now + 0.38, 0.19);
    this.tone(1046.5, 'sine', 0.85, 0.045, now + 0.18);
  }

  /** Meaty knuckle-bump thump + jubilant Do-Re-Mi celebration fanfare on fist-bump contact! */
  public playFistBumpCelly(): void {
    this.vibrate([36, 26, 30, 26, 95]);
    if (this.muted || !this.ctx || !this.sfxBus) return;
    this.duckAmbience(0.42, 1.25);
    const now = this.ctx.currentTime;
    const ctx = this.ctx;
    const sfxOut = this.sfxBus;

    // 1. Punchy low knuckle-bump thud
    const thudOsc = ctx.createOscillator();
    const thudGain = ctx.createGain();
    thudOsc.type = 'sine';
    thudOsc.frequency.setValueAtTime(160, now);
    thudOsc.frequency.exponentialRampToValueAtTime(46, now + 0.14);
    thudGain.gain.setValueAtTime(0.32, now);
    thudGain.gain.exponentialRampToValueAtTime(0.001, now + 0.16);
    thudOsc.connect(thudGain);
    thudGain.connect(sfxOut);
    thudOsc.start(now);
    thudOsc.stop(now + 0.17);

    // 2. Crisp tactile bump pop transient
    if (this.whiteNoiseBuffer) {
      const src = ctx.createBufferSource();
      src.buffer = this.whiteNoiseBuffer;
      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.value = 920;
      bp.Q.value = 1.4;
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.22, now);
      g.gain.exponentialRampToValueAtTime(0.001, now + 0.065);
      src.connect(bp);
      bp.connect(g);
      g.connect(sfxOut);
      src.start(now, 0.2, 0.08);
    }

    // 3. Jubilant Do-Re-Mi fanfare burst right out of the fist bump!
    const notes = [523.25, 659.25, 783.99, 1046.5, 1318.51, 1567.98];
    notes.forEach((freq, i) => {
      this.tone(freq, i >= 4 ? 'sine' : 'triangle', 0.38, 0.19, now + 0.04 + i * 0.062);
    });
  }

  public playDoReMiFanfare(): void {
    this.vibrate([35, 35, 35, 35, 90]);
    if (this.muted || !this.ctx || !this.sfxBus) return;
    this.duckAmbience(0.42, 1.1);
    const now = this.ctx.currentTime;
    const notes = [523.25, 587.33, 659.25, 783.99, 1046.5, 1318.5];
    notes.forEach((freq, i) => {
      this.tone(freq, 'triangle', 0.32, 0.2, now + i * 0.075);
    });
  }

  public playWinFanfare(): void {
    this.vibrate([40, 40, 40, 50, 120]);
    if (this.muted || !this.ctx || !this.sfxBus) return;
    this.duckAmbience(0.38, 1.45);
    const now = this.ctx.currentTime;
    const chord = [523.25, 659.25, 783.99, 1046.5, 1318.5, 1567.98];
    chord.forEach((f, idx) => {
      this.tone(f, 'triangle', 0.55, 0.18, now + idx * 0.085);
    });
  }

  public playBustSound(): void {
    this.vibrate([60, 40, 90]);
    if (this.muted || !this.ctx || !this.sfxBus) return;
    const now = this.ctx.currentTime;
    const notes = [330, 311, 293, 246];
    notes.forEach((f, i) => {
      this.tone(f, 'sawtooth', 0.2, 0.09, now + i * 0.11);
    });
  }

  private tone(
    freq: number,
    type: OscillatorType,
    dur: number,
    volume: number,
    startTime: number,
    dest?: AudioNode,
  ): void {
    if (!this.ctx) return;
    const target = dest ?? this.sfxBus;
    if (!target) return;
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, startTime);
    gain.gain.setValueAtTime(0.0001, startTime);
    gain.gain.linearRampToValueAtTime(volume, startTime + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0008, startTime + dur);
    osc.connect(gain);
    gain.connect(target);
    osc.start(startTime);
    osc.stop(startTime + dur + 0.02);
  }
}
