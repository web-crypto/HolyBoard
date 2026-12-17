import type { ThemeId, ThrowArc } from '../game/types';
import type { CollisionSoundKind } from '../physics/PhysicsWorld';

/**
 * Pure Procedural Web Audio Synthesizer:
 * - Metallic washer clinks, frisbee air whoosh, carpet thuds, plywood clacks, hole rattles
 * - Tactile 3-touch lock tones + Perfect Flat harmonic shimmer + Do-Re-Mi Watch tension cue
 * - Celebratory Do-Re-Mi / 21 fanfares & bust slide
 * - Theme-matched ambient soundscapes with smooth cross-fades & mute compliance:
 *   - Garage Man Cave: subtle 60/120Hz mini-fridge hum + quiet indoor room tone + rare muffled arcade attract bleep
 *   - Cottage: crackling bonfire + gentle lapping lake shoreline whisper
 *   - Night Glow: warm soft night crickets + quiet night air
 *   - Golden Hour / Sunny BBQ: gentle summer breeze
 */
export class SoundEngine {
  private ctx: AudioContext | null = null;
  private whiteNoiseBuffer: AudioBuffer | null = null;
  private pinkNoiseBuffer: AudioBuffer | null = null;
  public muted = false;

  // Ambient nodes
  private currentAmbientTheme: ThemeId = 'garage';
  private fireGain: GainNode | null = null;
  private fireCrackleBus: GainNode | null = null;
  private lakeGain: GainNode | null = null;
  private nightGain: GainNode | null = null;
  private nightAirGain: GainNode | null = null;
  private breezeGain: GainNode | null = null;
  private breezeFilter: BiquadFilterNode | null = null;
  private fridgeHumGain: GainNode | null = null;
  private garageRoomGain: GainNode | null = null;
  private garageArcadeBus: GainNode | null = null;
  private ambientTimer: number | null = null;
  private cricketCooldown = 0;
  private arcadeCooldown = 4600;

  public unlock(): void {
    if (!this.ctx) {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) return;
      this.ctx = new AudioCtx();
      this.whiteNoiseBuffer = this.createNoiseBuffer(this.ctx, 3.0);
      this.pinkNoiseBuffer = this.createPinkNoiseBuffer(this.ctx, 4.0);
      this.setupAmbience();
    }
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume();
    }
    this.updateAmbientLevels();
  }

  public setMuted(muted: boolean): void {
    this.muted = muted;
    this.updateAmbientLevels(true);
  }

  public setAmbientTheme(theme: ThemeId): void {
    this.currentAmbientTheme = theme;
    this.updateAmbientLevels(false);
  }

  public vibrate(pattern: number | number[]): void {
    if (this.muted) return;
    try {
      navigator.vibrate?.(pattern);
    } catch {
      // ignore unsupported browsers
    }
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
      b2 = 0.96900 * b2 + white * 0.1538520;
      b3 = 0.86650 * b3 + white * 0.3104856;
      b4 = 0.55000 * b4 + white * 0.5329522;
      b5 = -0.7616 * b5 - white * 0.0168980;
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
    if (!this.ctx || !this.whiteNoiseBuffer || !this.pinkNoiseBuffer) return;
    const ctx = this.ctx;

    // 1. COTTAGE BONFIRE: warm low-pass roaring fire rumble + crackle bus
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
    this.fireGain.connect(ctx.destination);
    fireSrc.start();

    this.fireCrackleBus = ctx.createGain();
    this.fireCrackleBus.gain.value = 0;
    this.fireCrackleBus.connect(ctx.destination);

    // 2. COTTAGE LAKE SHORELINE: gentle lapping water whisper modulated by a slow wave LFO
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
    this.lakeGain.connect(ctx.destination);
    lakeSrc.start(0, 0.7);

    // 3. NIGHT GLOW: ultra-soft night air bed + master bus for warm soft crickets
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
    this.nightAirGain.connect(ctx.destination);
    nightAirSrc.start(0, 1.4);

    this.nightGain = ctx.createGain();
    this.nightGain.gain.value = 0;
    this.nightGain.connect(ctx.destination);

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
    this.breezeGain.connect(ctx.destination);
    breezeSrc.start(0, 2.3);

    // 5. GARAGE MAN CAVE: subtle 60/120 Hz mini-fridge compressor hum + warm quiet room tone + muffled arcade bus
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
    this.fridgeHumGain.connect(ctx.destination);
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
    this.garageRoomGain.connect(ctx.destination);
    roomToneSrc.start(0, 1.9);

    this.garageArcadeBus = ctx.createGain();
    this.garageArcadeBus.gain.value = 0;
    this.garageArcadeBus.connect(ctx.destination);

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

  private updateAmbientLevels(fast = false): void {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    const tau = fast ? 0.08 : 0.45;
    const active = !this.muted;
    const theme = this.currentAmbientTheme;

    const fade = (node: GainNode | null, target: number) => {
      if (!node) return;
      node.gain.cancelScheduledValues(now);
      node.gain.setTargetAtTime(target, now, tau);
    };

    const isGarage = active && theme === 'garage';
    const isCottage = active && theme === 'cottage';
    const isNight = active && theme === 'night';
    const isGolden = active && theme === 'golden';
    const isSunny = active && theme === 'sunny';

    // Garage Man Cave: subtle 60/120Hz mini-fridge hum + quiet indoor room tone + rare muffled arcade bleep
    fade(this.fridgeHumGain, isGarage ? 0.011 : 0.0);
    fade(this.garageRoomGain, isGarage ? 0.008 : 0.0);
    fade(this.garageArcadeBus, isGarage ? 1.0 : 0.0);

    // Cottage: warm bonfire + crackling + subtle lakeside water lap
    fade(this.fireGain, isCottage ? 0.135 : 0.0);
    fade(this.fireCrackleBus, isCottage ? 1.0 : 0.0);
    fade(this.lakeGain, isCottage ? 0.052 : 0.0);

    // Night Glow: soft twilight air + gentle crickets bus
    fade(this.nightAirGain, isNight ? 0.016 : 0.0);
    fade(this.nightGain, isNight ? 1.0 : 0.0);

    // Golden Hour / Sunny BBQ: ultra-subtle warm summer breeze
    fade(this.breezeGain, isSunny ? 0.038 : isGolden ? 0.032 : 0.0);
    if (this.breezeFilter && (isSunny || isGolden)) {
      this.breezeFilter.frequency.setTargetAtTime(isSunny ? 640 : 490, now, 0.5);
    }
  }

  /** Rare, ultra-subtle muffled retro arcade cabinet attract bleep across the garage. */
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
    if (this.muted || !this.ctx) return;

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
      gain.connect(this.ctx.destination);
      osc.start(now);
      osc.stop(now + 0.19);
    }
  }

  public playWasherClink(): void {
    if (this.muted || !this.ctx) return;
    const now = this.ctx.currentTime;
    this.tone(2150, 'sine', 0.09, 0.075, now);
    this.tone(3320, 'sine', 0.07, 0.05, now + 0.008);
  }

  public playArcSelect(arc: ThrowArc): void {
    this.vibrate(9);
    if (this.muted || !this.ctx) return;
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

  public playThrowWhoosh(flatnessError: number): void {
    if (this.muted || !this.ctx || !this.whiteNoiseBuffer) return;
    const now = this.ctx.currentTime;
    const src = this.ctx.createBufferSource();
    src.buffer = this.whiteNoiseBuffer;

    const filter = this.ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.Q.value = flatnessError < 0.16 ? 3.2 : 1.4;
    filter.frequency.setValueAtTime(420, now);
    filter.frequency.exponentialRampToValueAtTime(1450, now + 0.09);
    filter.frequency.exponentialRampToValueAtTime(320, now + 0.24);

    const gain = this.ctx.createGain();
    gain.gain.setValueAtTime(0.001, now);
    gain.gain.linearRampToValueAtTime(0.16, now + 0.06);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.26);

    src.connect(filter);
    filter.connect(gain);
    gain.connect(this.ctx.destination);
    src.start(now, 0, 0.28);
  }

  public playImpact(kind: CollisionSoundKind, intensity: number): void {
    if (this.muted || !this.ctx) return;
    const clamped = Math.min(1, Math.max(0.15, intensity));
    const now = this.ctx.currentTime;

    if (kind === 'carpet') {
      // Muffled blue carpet thud
      const osc = this.ctx.createOscillator();
      const g = this.ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(135 + clamped * 45, now);
      osc.frequency.exponentialRampToValueAtTime(52, now + 0.09);
      g.gain.setValueAtTime(0.22 * clamped, now);
      g.gain.exponentialRampToValueAtTime(0.001, now + 0.1);
      osc.connect(g);
      g.connect(this.ctx.destination);
      osc.start(now);
      osc.stop(now + 0.11);
    } else if (kind === 'wood') {
      // Crisp hollow plywood clack!
      this.tone(420 + clamped * 160, 'triangle', 0.07, 0.18 * clamped, now);
      this.tone(860, 'sine', 0.045, 0.11 * clamped, now);
    } else if (kind === 'washer') {
      // Bright painted-steel washer TING!
      this.tone(1860, 'sine', 0.16, 0.15 * clamped, now);
      this.tone(2940, 'sine', 0.12, 0.11 * clamped, now);
      this.tone(4480, 'sine', 0.08, 0.06 * clamped, now);
    } else if (kind === 'ground') {
      if (this.currentAmbientTheme === 'garage') {
        // Dense indoor carpet-over-concrete garage slab thump!
        const osc = this.ctx.createOscillator();
        const g = this.ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(118 + clamped * 36, now);
        osc.frequency.exponentialRampToValueAtTime(46, now + 0.075);
        g.gain.setValueAtTime(0.18 * clamped, now);
        g.gain.exponentialRampToValueAtTime(0.001, now + 0.085);
        osc.connect(g);
        g.connect(this.ctx.destination);
        osc.start(now);
        osc.stop(now + 0.095);
      } else {
        this.tone(92, 'sine', 0.08, 0.14 * clamped, now);
      }
      if (this.whiteNoiseBuffer) {
        const src = this.ctx.createBufferSource();
        src.buffer = this.whiteNoiseBuffer;
        const filt = this.ctx.createBiquadFilter();
        const g = this.ctx.createGain();
        if (this.currentAmbientTheme === 'cottage') {
          // Crisp soft beach sand splash shush
          filt.type = 'bandpass';
          filt.frequency.value = 1750 + clamped * 450;
          filt.Q.value = 1.1;
          g.gain.setValueAtTime(0.095 * clamped, now);
          g.gain.exponentialRampToValueAtTime(0.0008, now + 0.11);
        } else if (this.currentAmbientTheme === 'garage') {
          // Crisp short low-pile indoor carpet scuff
          filt.type = 'bandpass';
          filt.frequency.value = 640 + clamped * 180;
          filt.Q.value = 1.0;
          g.gain.setValueAtTime(0.048 * clamped, now);
          g.gain.exponentialRampToValueAtTime(0.0008, now + 0.06);
        } else {
          // Soft backyard lawn turf thud/brush
          filt.type = 'lowpass';
          filt.frequency.value = 720;
          g.gain.setValueAtTime(0.06 * clamped, now);
          g.gain.exponentialRampToValueAtTime(0.0008, now + 0.075);
        }
        src.connect(filt);
        filt.connect(g);
        g.connect(this.ctx.destination);
        src.start(now, Math.random() * 1.4, 0.13);
      }
    } else if (kind === 'hole') {
      // Satisfying hollow box rattle-clunk!
      this.vibrate([22, 30, 36]);
      this.tone(240, 'triangle', 0.09, 0.22, now);
      this.tone(360, 'triangle', 0.08, 0.16, now + 0.055);
      this.tone(175, 'sine', 0.12, 0.2, now + 0.095);
    }

    // Subtle +24 ms (0.18×) enclosed-garage early wall reflection on indoor wood, washer, carpet & hole impacts
    if (this.currentAmbientTheme === 'garage') {
      this.playGarageSlapback(kind, clamped, now + 0.024);
    }
  }

  private playGarageSlapback(
    kind: CollisionSoundKind,
    intensity: number,
    echoTime: number,
  ): void {
    const scale = 0.18;
    if (kind === 'wood') {
      this.tone(395 + intensity * 145, 'triangle', 0.065, 0.18 * intensity * scale, echoTime);
      this.tone(810, 'sine', 0.04, 0.11 * intensity * scale, echoTime);
    } else if (kind === 'washer') {
      this.tone(1820, 'sine', 0.14, 0.15 * intensity * scale, echoTime);
      this.tone(2860, 'sine', 0.1, 0.11 * intensity * scale, echoTime);
    } else if (kind === 'carpet') {
      this.tone(118 + intensity * 30, 'sine', 0.075, 0.2 * intensity * scale, echoTime);
    } else if (kind === 'hole') {
      this.tone(232, 'triangle', 0.085, 0.22 * scale, echoTime);
      this.tone(348, 'triangle', 0.075, 0.16 * scale, echoTime + 0.055);
    }
  }

  public playScoreChime(holeValue: 1 | 3 | 5): void {
    if (this.muted || !this.ctx) return;
    const now = this.ctx.currentTime;
    if (holeValue === 1) {
      this.tone(587.33, 'triangle', 0.2, 0.16, now + 0.08); // D5
      this.tone(880, 'sine', 0.24, 0.14, now + 0.15); // A5
    } else if (holeValue === 3) {
      this.tone(659.25, 'triangle', 0.2, 0.18, now + 0.06); // E5
      this.tone(830.61, 'triangle', 0.22, 0.16, now + 0.13); // G#5
      this.tone(987.77, 'sine', 0.28, 0.16, now + 0.2); // B5
    } else {
      // Big 5-pointer chord!
      this.tone(523.25, 'triangle', 0.2, 0.18, now + 0.04);
      this.tone(659.25, 'triangle', 0.22, 0.18, now + 0.1);
      this.tone(783.99, 'triangle', 0.25, 0.18, now + 0.16);
      this.tone(1046.5, 'sine', 0.38, 0.2, now + 0.22);
    }
  }

  /** Crisp, unmistakable metallic wipe-out sting when a throw cancels an opponent's same-hole washer. */
  public playCancelSound(holeValue: 1 | 3 | 5): void {
    this.vibrate([22, 26, 38]);
    if (this.muted || !this.ctx) return;
    const now = this.ctx.currentTime;
    const base = holeValue === 5 ? 698.46 : holeValue === 3 ? 622.25 : 554.37;
    // Metallic clash + descending "cancelled" double-hit (distinct from rising score chime)
    this.tone(1980, 'sine', 0.09, 0.1, now + 0.03);
    this.tone(base, 'triangle', 0.17, 0.18, now + 0.05);
    this.tone(base * 0.749, 'triangle', 0.28, 0.19, now + 0.15); // crisp descending fourth
    this.tone(base * 0.5, 'sine', 0.26, 0.12, now + 0.16);
  }

  public playDoReMiWatchCue(): void {
    this.vibrate([12, 24, 18]);
    if (this.muted || !this.ctx) return;
    const now = this.ctx.currentTime;
    // Rising high-stakes harmonic pulse (A5 -> E6)
    this.tone(880, 'triangle', 0.22, 0.12, now);
    this.tone(1318.51, 'sine', 0.34, 0.13, now + 0.09);
  }

  /** Hype metallic spark + celebratory upward chime when a sitting washer gets knocked into a hole! */
  public playKnockInChime(holeValue: 1 | 3 | 5 = 3): void {
    this.vibrate([22, 24, 34, 24, 52]);
    if (this.muted || !this.ctx) return;
    const now = this.ctx.currentTime;
    // Crisp bright steel clash accent
    this.tone(2240, 'sine', 0.11, 0.12, now);
    this.tone(3380, 'sine', 0.09, 0.08, now + 0.01);

    const chord =
      holeValue === 5
        ? [587.33, 739.99, 880, 1174.66, 1479.98]
        : holeValue === 3
          ? [523.25, 659.25, 783.99, 1046.5]
          : [493.88, 659.25, 783.99];
    chord.forEach((freq, i) => {
      this.tone(freq, i === chord.length - 1 ? 'sine' : 'triangle', 0.28, 0.17, now + 0.03 + i * 0.052);
    });
  }

  /** Crisp low cinematic suspense swell as Throw #3 closes in during Do-Re-Mi Watch slow-mo! */
  public playDoReMiSuspense(): void {
    this.vibrate([16, 95, 26]);
    if (this.muted || !this.ctx) return;
    const now = this.ctx.currentTime;
    const ctx = this.ctx;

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
    swellGain.connect(ctx.destination);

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
      g.connect(ctx.destination);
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
    if (this.muted || !this.ctx) return;
    const now = this.ctx.currentTime;
    const ctx = this.ctx;

    // 1. Punchy low knuckle-bump thud
    const thudOsc = ctx.createOscillator();
    const thudGain = ctx.createGain();
    thudOsc.type = 'sine';
    thudOsc.frequency.setValueAtTime(160, now);
    thudOsc.frequency.exponentialRampToValueAtTime(46, now + 0.14);
    thudGain.gain.setValueAtTime(0.32, now);
    thudGain.gain.exponentialRampToValueAtTime(0.001, now + 0.16);
    thudOsc.connect(thudGain);
    thudGain.connect(ctx.destination);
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
      g.connect(ctx.destination);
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
    if (this.muted || !this.ctx) return;
    const now = this.ctx.currentTime;
    const notes = [523.25, 587.33, 659.25, 783.99, 1046.5, 1318.5];
    notes.forEach((freq, i) => {
      this.tone(freq, 'triangle', 0.32, 0.2, now + i * 0.075);
    });
  }

  public playWinFanfare(): void {
    this.vibrate([40, 40, 40, 50, 120]);
    if (this.muted || !this.ctx) return;
    const now = this.ctx.currentTime;
    const chord = [523.25, 659.25, 783.99, 1046.5, 1318.5, 1567.98];
    chord.forEach((f, idx) => {
      this.tone(f, 'triangle', 0.55, 0.18, now + idx * 0.085);
    });
  }

  public playBustSound(): void {
    this.vibrate([60, 40, 90]);
    if (this.muted || !this.ctx) return;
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
  ): void {
    if (!this.ctx) return;
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, startTime);
    gain.gain.setValueAtTime(0.0001, startTime);
    gain.gain.linearRampToValueAtTime(volume, startTime + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0008, startTime + dur);
    osc.connect(gain);
    gain.connect(this.ctx.destination);
    osc.start(startTime);
    osc.stop(startTime + dur + 0.02);
  }
}
