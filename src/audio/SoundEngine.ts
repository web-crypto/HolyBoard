import type { ThemeId } from '../game/types';
import type { CollisionSoundKind } from '../physics/PhysicsWorld';

/**
 * Pure Procedural Web Audio Synthesizer:
 * - Metallic washer clinks, frisbee air whoosh, carpet thuds, plywood clacks, hole rattles
 * - Tactile 3-touch lock tones + Perfect Flat harmonic shimmer
 * - Celebratory Do-Re-Mi / 21 fanfares & bust slide
 * - Live roaring crackling bonfire + gentle lake ambient soundscape for Cottage theme!
 */
export class SoundEngine {
  private ctx: AudioContext | null = null;
  private noiseBuffer: AudioBuffer | null = null;
  public muted = false;

  // Ambient nodes
  private currentAmbientTheme: ThemeId = 'golden';
  private fireGain: GainNode | null = null;
  private crackleTimer: number | null = null;

  public unlock(): void {
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) return;
      this.ctx = new AudioCtx();
      this.noiseBuffer = this.createNoiseBuffer(this.ctx, 2.0);
      this.setupBonfireAmbience();
    }
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume();
    }
    this.updateAmbientLevels();
  }

  public setMuted(muted: boolean): void {
    this.muted = muted;
    this.updateAmbientLevels();
  }

  public setAmbientTheme(theme: ThemeId): void {
    this.currentAmbientTheme = theme;
    this.updateAmbientLevels();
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

  private setupBonfireAmbience(): void {
    if (!this.ctx || !this.noiseBuffer) return;

    // Warm low-pass roaring fire rumble
    const src = this.ctx.createBufferSource();
    src.buffer = this.noiseBuffer;
    src.loop = true;

    const filter = this.ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.value = 240;

    this.fireGain = this.ctx.createGain();
    this.fireGain.gain.value = 0;

    src.connect(filter);
    filter.connect(this.fireGain);
    this.fireGain.connect(this.ctx.destination);
    src.start();

    // Organic random wood-pop crackles while on Cottage theme
    if (this.crackleTimer === null) {
      this.crackleTimer = window.setInterval(() => {
        if (
          this.muted ||
          this.currentAmbientTheme !== 'cottage' ||
          !this.ctx ||
          this.ctx.state !== 'running'
        ) {
          return;
        }
        if (Math.random() < 0.58) {
          this.playFireCrackle();
        }
      }, 210);
    }
  }

  private updateAmbientLevels(): void {
    if (!this.ctx || !this.fireGain) return;
    const now = this.ctx.currentTime;
    const target = !this.muted && this.currentAmbientTheme === 'cottage' ? 0.14 : 0.0;
    this.fireGain.gain.cancelScheduledValues(now);
    this.fireGain.gain.setTargetAtTime(target, now, 0.25);
  }

  private playFireCrackle(): void {
    if (!this.ctx || !this.noiseBuffer) return;
    const now = this.ctx.currentTime;
    const src = this.ctx.createBufferSource();
    src.buffer = this.noiseBuffer;

    const bp = this.ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = 1800 + Math.random() * 2600;
    bp.Q.value = 2.4;

    const gain = this.ctx.createGain();
    const vol = 0.03 + Math.random() * 0.055;
    gain.gain.setValueAtTime(vol, now);
    gain.gain.exponentialRampToValueAtTime(0.0008, now + 0.028 + Math.random() * 0.03);

    src.connect(bp);
    bp.connect(gain);
    gain.connect(this.ctx.destination);
    src.start(now, Math.random() * 1.2, 0.08);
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

  public playThrowWhoosh(flatnessError: number): void {
    if (this.muted || !this.ctx || !this.noiseBuffer) return;
    const now = this.ctx.currentTime;
    const src = this.ctx.createBufferSource();
    src.buffer = this.noiseBuffer;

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
      this.tone(92, 'sine', 0.08, 0.14 * clamped, now);
    } else if (kind === 'hole') {
      // Satisfying hollow box rattle-clunk!
      this.vibrate([22, 30, 36]);
      this.tone(240, 'triangle', 0.09, 0.22, now);
      this.tone(360, 'triangle', 0.08, 0.16, now + 0.055);
      this.tone(175, 'sine', 0.12, 0.2, now + 0.095);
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
