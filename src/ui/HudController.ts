import { MAX_FLATNESS_TILT_DEG } from '../game/constants';
import type {
  AiDifficulty,
  BoardSide,
  GameMode,
  HalfRoundResolution,
  HoleValue,
  PlayerNames,
  TeamId,
  ThemeId,
} from '../game/types';

export type ThrowHudStep = 'hidden' | 'aim' | 'power' | 'flatness' | 'locked';

export interface HudCallbacks {
  onStartGame: () => void;
  onSelectTheme: (theme: ThemeId) => void;
  onSelectMode: (mode: GameMode) => void;
  onSelectDifficulty: (diff: AiDifficulty) => void;
  onToggleMute: () => boolean;
  onReturnHome: () => void;
  onNextRoundContinue: () => void;
  onPassReady: () => void;
  onSkipAiTurn: () => void;
  onUpdateNames: (names: PlayerNames) => void;
  onRematch: () => void;
}

export class HudController {
  private cb: HudCallbacks;

  // Root overlays
  private titleScreen = document.getElementById('title-screen')!;
  private gameHud = document.getElementById('game-hud')!;
  private throwDock = document.getElementById('throw-dock')!;
  private tallyModal = document.getElementById('tally-modal')!;
  private victoryModal = document.getElementById('victory-modal')!;
  private passModal = document.getElementById('pass-modal')!;
  private customizeModal = document.getElementById('customize-modal')!;
  private rulesModal = document.getElementById('rules-modal')!;
  private aiBanner = document.getElementById('ai-banner')!;

  // Title birthday banner
  private bdayBanner = document.getElementById('bday-banner')!;
  private bdayNameSpan = document.getElementById('bday-name')!;

  // Top scoreboard
  private blueNameEl = document.getElementById('hud-blue-name')!;
  private redNameEl = document.getElementById('hud-red-name')!;
  private blueScoreEl = document.getElementById('hud-blue-score')!;
  private redScoreEl = document.getElementById('hud-red-score')!;
  private blueDotsEl = document.getElementById('hud-blue-dots')!;
  private redDotsEl = document.getElementById('hud-red-dots')!;
  private turnBannerEl = document.getElementById('hud-turn-banner')!;
  private doReMiAlertEl = document.getElementById('hud-doremi-alert')!;
  private muteBtn = document.getElementById('btn-mute')!;

  // 3-Touch meter elements
  private stepPill1 = document.getElementById('step-pill-1')!;
  private stepPill2 = document.getElementById('step-pill-2')!;
  private stepPill3 = document.getElementById('step-pill-3')!;
  private dockPromptEl = document.getElementById('dock-prompt')!;
  private aimBarWrap = document.getElementById('aim-bar-wrap')!;
  private aimCursor = document.getElementById('aim-cursor')!;
  private powerWrap = document.getElementById('power-wrap')!;
  private powerFill = document.getElementById('power-fill')!;
  private powerKnob = document.getElementById('power-knob')!;
  private flatnessWrap = document.getElementById('flatness-wrap')!;
  private flatnessWasher = document.getElementById('flatness-washer')!;
  private flatnessZone = document.getElementById('flatness-zone')!;

  // Floating popups
  private calloutEl = document.getElementById('floating-callout')!;
  private calloutTimeout: number | null = null;
  private currentTheme: ThemeId = 'golden';

  constructor(callbacks: HudCallbacks) {
    this.cb = callbacks;
    this.bindEvents();
  }

  private bindEvents(): void {
    document.getElementById('btn-play')?.addEventListener('click', () => this.cb.onStartGame());
    document.getElementById('btn-home')?.addEventListener('click', () => this.cb.onReturnHome());
    document.getElementById('btn-tally-next')?.addEventListener('click', () => this.cb.onNextRoundContinue());
    document.getElementById('btn-pass-ready')?.addEventListener('click', () => this.cb.onPassReady());
    document.getElementById('btn-rematch')?.addEventListener('click', () => this.cb.onRematch());
    document.getElementById('btn-victory-home')?.addEventListener('click', () => this.cb.onReturnHome());
    document.getElementById('btn-skip-ai')?.addEventListener('click', () => this.cb.onSkipAiTurn());

    this.muteBtn.addEventListener('click', () => {
      const isMuted = this.cb.onToggleMute();
      this.muteBtn.textContent = isMuted ? '🔇' : '🔊';
    });

    // Theme buttons (both on title screen AND quick-cycle button in top HUD!)
    document.querySelectorAll<HTMLButtonElement>('[data-theme]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const theme = btn.dataset.theme as ThemeId;
        this.highlightThemeButtons(theme);
        this.cb.onSelectTheme(theme);
      });
    });

    const themeOrder: ThemeId[] = ['golden', 'sunny', 'night', 'cottage'];
    document.getElementById('btn-cycle-theme')?.addEventListener('click', () => {
      const idx = themeOrder.indexOf(this.currentTheme);
      const next = themeOrder[(idx + 1) % themeOrder.length];
      this.highlightThemeButtons(next);
      this.cb.onSelectTheme(next);
    });

    // Mode buttons
    document.querySelectorAll<HTMLButtonElement>('[data-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mode = btn.dataset.mode as GameMode;
        document.querySelectorAll('[data-mode]').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        const diffRow = document.getElementById('difficulty-row');
        if (diffRow) diffRow.style.display = mode === 'ai' ? 'flex' : 'none';
        this.cb.onSelectMode(mode);
      });
    });

    // Difficulty buttons
    document.querySelectorAll<HTMLButtonElement>('[data-diff]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const diff = btn.dataset.diff as AiDifficulty;
        document.querySelectorAll('[data-diff]').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        this.cb.onSelectDifficulty(diff);
      });
    });

    // Rules modal
    document.getElementById('btn-open-rules')?.addEventListener('click', () => {
      this.rulesModal.classList.remove('hidden');
    });
    document.getElementById('btn-close-rules')?.addEventListener('click', () => {
      this.rulesModal.classList.add('hidden');
    });

    // Customize / Birthday modal
    document.getElementById('btn-open-customize')?.addEventListener('click', () => {
      this.customizeModal.classList.remove('hidden');
    });
    document.getElementById('btn-close-customize')?.addEventListener('click', () => {
      this.customizeModal.classList.add('hidden');
    });
    document.getElementById('btn-save-names')?.addEventListener('click', () => {
      const names = this.readCustomNamesFromInputs();
      this.applyPlayerNames(names);
      this.cb.onUpdateNames(names);
      this.customizeModal.classList.add('hidden');
    });
    document.getElementById('btn-copy-bday-link')?.addEventListener('click', () => {
      const names = this.readCustomNamesFromInputs();
      this.applyPlayerNames(names);
      this.cb.onUpdateNames(names);
      const url = new URL(window.location.href);
      if (names.birthdayName) url.searchParams.set('bday', names.birthdayName);
      else url.searchParams.delete('bday');
      url.searchParams.set('p1', names.blueP1);
      url.searchParams.set('p2', names.blueP2);
      const linkBtn = document.getElementById('btn-copy-bday-link')!;
      navigator.clipboard?.writeText(url.toString()).catch(() => {});
      const prev = linkBtn.textContent;
      linkBtn.textContent = '✓ LINK COPIED!';
      window.setTimeout(() => (linkBtn.textContent = prev), 1800);
    });
  }

  private readCustomNamesFromInputs(): PlayerNames {
    const val = (id: string, fallback: string) =>
      ((document.getElementById(id) as HTMLInputElement | null)?.value || '').trim() || fallback;
    return {
      birthdayName: ((document.getElementById('input-bday') as HTMLInputElement | null)?.value || '').trim(),
      blueP1: val('input-blue-p1', 'You'),
      blueP2: val('input-blue-p2', 'Teammate'),
      redP1: val('input-red-p1', 'Rival 1'),
      redP2: val('input-red-p2', 'Rival 2'),
    };
  }

  public hydrateCustomInputs(names: PlayerNames): void {
    const set = (id: string, v: string) => {
      const el = document.getElementById(id) as HTMLInputElement | null;
      if (el) el.value = v;
    };
    set('input-bday', names.birthdayName);
    set('input-blue-p1', names.blueP1);
    set('input-blue-p2', names.blueP2);
    set('input-red-p1', names.redP1);
    set('input-red-p2', names.redP2);
    this.applyPlayerNames(names);
  }

  public applyPlayerNames(names: PlayerNames): void {
    if (names.birthdayName) {
      this.bdayBanner.classList.remove('hidden');
      this.bdayNameSpan.textContent = names.birthdayName.toUpperCase();
    } else {
      this.bdayBanner.classList.add('hidden');
    }
    this.blueNameEl.textContent = names.birthdayName
      ? `${names.birthdayName}'s Crew`
      : 'Blue Crew';
    this.redNameEl.textContent = 'Red Squad';
  }

  public highlightThemeButtons(theme: ThemeId): void {
    this.currentTheme = theme;
    document.querySelectorAll<HTMLButtonElement>('[data-theme]').forEach((b) => {
      b.classList.toggle('active', b.dataset.theme === theme);
    });
    const themeIcons: Record<ThemeId, string> = {
      golden: '🌅',
      sunny: '☀️',
      night: '🌙',
      cottage: '🔥',
    };
    const cycleBtn = document.getElementById('btn-cycle-theme');
    if (cycleBtn) cycleBtn.textContent = themeIcons[theme];
  }

  public showTitle(): void {
    this.titleScreen.classList.remove('hidden');
    this.gameHud.classList.add('hidden');
    this.tallyModal.classList.add('hidden');
    this.victoryModal.classList.add('hidden');
    this.passModal.classList.add('hidden');
    this.aiBanner.classList.add('hidden');
    this.setThrowStep('hidden');
  }

  public showInGame(): void {
    this.titleScreen.classList.add('hidden');
    this.gameHud.classList.remove('hidden');
    this.tallyModal.classList.add('hidden');
    this.victoryModal.classList.add('hidden');
    this.passModal.classList.add('hidden');
  }

  public updateScoreboard(params: {
    blueScore: number;
    redScore: number;
    blueThrows: HoleValue[];
    redThrows: HoleValue[];
    activeTeam: TeamId;
    activePlayerLabel: string;
    activeSide: BoardSide;
    pendingDoReMiTeam: TeamId | null;
  }): void {
    this.blueScoreEl.textContent = String(params.blueScore);
    this.redScoreEl.textContent = String(params.redScore);

    this.renderThrowDots(this.blueDotsEl, params.blueThrows, 'blue');
    this.renderThrowDots(this.redDotsEl, params.redThrows, 'red');

    const sideLabel = params.activeSide === 'south' ? 'SOUTH → NORTH' : 'NORTH → SOUTH';
    this.turnBannerEl.innerHTML = `<span class="team-dot ${params.activeTeam}"></span> ${escapeHtml(params.activePlayerLabel)} · <span class="muted">${sideLabel}</span>`;

    if (params.pendingDoReMiTeam) {
      this.doReMiAlertEl.classList.remove('hidden');
      const oppName = params.pendingDoReMiTeam === 'blue' ? 'RED' : 'BLUE';
      this.doReMiAlertEl.textContent = `⚡ DO-RE-MI! ${oppName} MUST MATCH DO-RE-MI TO CANCEL!`;
    } else {
      this.doReMiAlertEl.classList.add('hidden');
    }
  }

  private renderThrowDots(container: HTMLElement, throws: HoleValue[], team: TeamId): void {
    let html = '';
    for (let i = 0; i < 3; i++) {
      if (i < throws.length) {
        const v = throws[i];
        if (v > 0) {
          html += `<span class="w-dot scored ${team}">${v}</span>`;
        } else {
          html += `<span class="w-dot missed">×</span>`;
        }
      } else {
        html += `<span class="w-dot pending"></span>`;
      }
    }
    container.innerHTML = html;
  }

  public setAiTurnBanner(visible: boolean, label?: string): void {
    if (visible) {
      this.aiBanner.classList.remove('hidden');
      const txt = document.getElementById('ai-banner-text');
      if (txt && label) txt.textContent = label;
    } else {
      this.aiBanner.classList.add('hidden');
    }
  }

  public showPassPrompt(playerName: string, team: TeamId, side: BoardSide): void {
    const title = document.getElementById('pass-title')!;
    const sub = document.getElementById('pass-sub')!;
    title.textContent = `${playerName}'s Turn`;
    title.className = `pass-title ${team}`;
    sub.textContent =
      side === 'south'
        ? 'Stepping onto the South Board · 3 Washers'
        : 'Stepping onto the North Board · 3 Washers';
    this.passModal.classList.remove('hidden');
  }

  public hidePassPrompt(): void {
    this.passModal.classList.add('hidden');
  }

  public setThrowStep(step: ThrowHudStep): void {
    if (step === 'hidden') {
      this.throwDock.classList.add('hidden');
      this.powerWrap.classList.add('hidden');
      return;
    }

    this.throwDock.classList.remove('hidden');
    this.stepPill1.className = `step-pill ${step === 'aim' ? 'active' : 'done'}`;
    this.stepPill2.className = `step-pill ${step === 'power' ? 'active' : step === 'flatness' || step === 'locked' ? 'done' : ''}`;
    this.stepPill3.className = `step-pill ${step === 'flatness' ? 'active' : step === 'locked' ? 'done' : ''}`;

    this.aimBarWrap.classList.toggle('hidden', step !== 'aim');
    this.powerWrap.classList.toggle('hidden', step !== 'power' && step !== 'flatness');
    this.flatnessWrap.classList.toggle('hidden', step !== 'flatness');

    if (step === 'aim') {
      this.dockPromptEl.textContent = 'TAP ANYWHERE TO LOCK AIM';
    } else if (step === 'power') {
      this.dockPromptEl.textContent = 'TAP TO LOCK THROW POWER';
    } else if (step === 'flatness') {
      this.dockPromptEl.textContent = 'TAP ON GREEN LINE FOR FLAT FRISBEE TOSS!';
    } else {
      this.dockPromptEl.textContent = 'NICE RELEASE...';
    }
  }

  public updateAimMeter(aimNormalized: number): void {
    const pct = (aimNormalized * 0.5 + 0.5) * 100;
    this.aimCursor.style.left = `${pct.toFixed(1)}%`;
  }

  public updatePowerMeter(powerNormalized: number): void {
    const pct = Math.max(0, Math.min(100, powerNormalized * 100));
    this.powerFill.style.height = `${pct.toFixed(1)}%`;
    this.powerKnob.style.bottom = `${pct.toFixed(1)}%`;
  }

  public updateFlatnessMeter(flatnessNormalized: number): void {
    const deg = flatnessNormalized * MAX_FLATNESS_TILT_DEG;
    this.flatnessWasher.style.transform = `rotate(${deg.toFixed(1)}deg)`;
    const abs = Math.abs(flatnessNormalized);
    const isPerfect = abs < 0.14;
    const isClean = abs < 0.28;
    this.flatnessWasher.classList.toggle('perfect', isPerfect);
    this.flatnessZone.classList.toggle('lit', isPerfect);
    this.flatnessWasher.classList.toggle('clean', !isPerfect && isClean);
  }

  public showCallout(text: string, variant: 'info' | 'gold' | 'green' | 'warn' | 'doremi' = 'info'): void {
    if (this.calloutTimeout !== null) {
      window.clearTimeout(this.calloutTimeout);
    }
    this.calloutEl.textContent = text;
    this.calloutEl.className = `floating-callout show ${variant}`;
    this.calloutTimeout = window.setTimeout(() => {
      this.calloutEl.classList.remove('show');
    }, 1550);
  }

  public showRoundTally(res: HalfRoundResolution, blueTeamLabel: string): void {
    const rowsEl = document.getElementById('tally-rows')!;
    const headlineEl = document.getElementById('tally-headline')!;
    const summaryEl = document.getElementById('tally-summary')!;

    if (res.doReMiCancelled) {
      headlineEl.textContent = '⚡ DOUBLE DO-RE-MI! CANCELLED!';
      headlineEl.className = 'tally-headline gold';
    } else if (res.overtimeTie) {
      headlineEl.textContent = '🔥 21-21 TIE! SUDDEN DEATH AT 18!';
      headlineEl.className = 'tally-headline gold';
    } else if (res.blueScore.busted || res.redScore.busted) {
      headlineEl.textContent = '💥 OVER 21 — BOUNCE BACK!';
      headlineEl.className = 'tally-headline warn';
    } else {
      headlineEl.textContent = 'ROUND SCORE & CANCELLATIONS';
      headlineEl.className = 'tally-headline';
    }

    rowsEl.innerHTML = res.holes
      .map((h) => {
        const cancelText = h.cancelled > 0 ? `${h.cancelled} cancelled` : 'No cancel';
        const blueNet = h.blueNetPoints > 0 ? `+${h.blueNetPoints}` : '—';
        const redNet = h.redNetPoints > 0 ? `+${h.redNetPoints}` : '—';
        return `
          <div class="tally-row">
            <span class="t-hole">HOLE ${h.hole} <small>(${h.hole}pt)</small></span>
            <span class="t-val blue">${h.blueCount} in · <b>${blueNet}</b></span>
            <span class="t-cancel">${cancelText}</span>
            <span class="t-val red">${h.redCount} in · <b>${redNet}</b></span>
          </div>
        `;
      })
      .join('');

    const blueBustNote = res.blueScore.busted
      ? ` <span class="bust-tag">OVER BY ${res.blueScore.bustOver} → ${res.blueScore.after}</span>`
      : '';
    const redBustNote = res.redScore.busted
      ? ` <span class="bust-tag">OVER BY ${res.redScore.bustOver} → ${res.redScore.after}</span>`
      : '';

    summaryEl.innerHTML = `
      <div class="tally-score-box blue">
        <div class="ts-label">${escapeHtml(blueTeamLabel)}</div>
        <div class="ts-delta">+${res.blueRoundPoints}</div>
        <div class="ts-total">${res.blueScore.before} → <b>${res.blueScore.after}</b>${blueBustNote}</div>
      </div>
      <div class="tally-score-box red">
        <div class="ts-label">Red Squad</div>
        <div class="ts-delta">+${res.redRoundPoints}</div>
        <div class="ts-total">${res.redScore.before} → <b>${res.redScore.after}</b>${redBustNote}</div>
      </div>
    `;

    this.tallyModal.classList.remove('hidden');
  }

  public hideRoundTally(): void {
    this.tallyModal.classList.add('hidden');
  }

  public showVictory(params: {
    winner: TeamId;
    winReason: 'do-re-mi' | '21-exact' | 'none';
    winnerLabel: string;
    blueScore: number;
    redScore: number;
    stats: { fivesSunk: number; perfectFlats: number; totalThrows: number };
    birthdayName: string;
  }): void {
    const badge = document.getElementById('victory-badge')!;
    const title = document.getElementById('victory-title')!;
    const sub = document.getElementById('victory-sub')!;
    const statsEl = document.getElementById('victory-stats')!;

    badge.textContent =
      params.winReason === 'do-re-mi' ? '⚡ WALK-OFF DO-RE-MI!' : '🏆 21 ON THE DOT!';
    title.textContent = `${params.winnerLabel.toUpperCase()} WINS!`;
    title.className = `victory-title ${params.winner}`;

    if (params.birthdayName && params.winner === 'blue') {
      sub.textContent = `🎂 Happy Birthday ${params.birthdayName}! Champion of the HolyBoard!`;
    } else {
      sub.textContent = `Final Score: ${params.blueScore} – ${params.redScore}`;
    }

    statsEl.innerHTML = `
      <div class="v-stat"><span>${params.stats.perfectFlats}</span><small>Perfect Flats</small></div>
      <div class="v-stat"><span>${params.stats.fivesSunk}</span><small>5-Pointers</small></div>
      <div class="v-stat"><span>${params.stats.totalThrows}</span><small>Throws</small></div>
    `;

    this.victoryModal.classList.remove('hidden');
  }
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&#39;';
    }
  });
}
