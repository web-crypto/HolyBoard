import { MAX_FLATNESS_TILT_DEG } from '../game/constants';
import { computeCancelledThrowIndices } from '../game/rules';
import type {
  AiDifficulty,
  BoardSide,
  GameMode,
  HalfRoundResolution,
  HoleValue,
  PlayerNames,
  TeamId,
  ThemeId,
  ThrowArc,
} from '../game/types';

export type ThrowHudStep = 'hidden' | 'aim' | 'power' | 'flatness' | 'locked';

export interface DoReMiWatchState {
  neededHole: 1 | 3 | 5;
  kind: 'triple' | 'straight';
}

/**
 * Checks whether a player's first 2 throws in a turn can complete a Do-Re-Mi on Throw #3:
 * - Same hole twice (e.g. [3, 3] -> needs hole 3 for Triple 3s)
 * - Two distinct scoring holes (e.g. [1, 5] -> needs hole 3 for 1-3-5 Sweep)
 */
export function computeDoReMiWatch(throws: ReadonlyArray<HoleValue>): DoReMiWatchState | null {
  if (throws.length !== 2) return null;
  const [a, b] = throws;
  if (a === 0 || b === 0) return null;
  if (a === b) {
    return { neededHole: a, kind: 'triple' };
  }
  const needed = (9 - a - b) as 1 | 3 | 5;
  if (needed === 1 || needed === 3 || needed === 5) {
    return { neededHole: needed, kind: 'straight' };
  }
  return null;
}

export interface HudCallbacks {
  onStartGame: () => void;
  onSelectTheme: (theme: ThemeId) => void;
  onSelectMode: (mode: GameMode) => void;
  onSelectDifficulty: (diff: AiDifficulty) => void;
  onSelectArc: (arc: ThrowArc) => void;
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

  // Top scoreboard
  private blueNameEl = document.getElementById('hud-blue-name')!;
  private redNameEl = document.getElementById('hud-red-name')!;
  private blueScoreEl = document.getElementById('hud-blue-score')!;
  private redScoreEl = document.getElementById('hud-red-score')!;
  private blueDotsEl = document.getElementById('hud-blue-dots')!;
  private redDotsEl = document.getElementById('hud-red-dots')!;
  private turnBannerEl = document.getElementById('hud-turn-banner')!;
  private doReMiWatchEl = document.getElementById('hud-doremi-watch')!;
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
  private powerArcBadge = document.getElementById('power-arc-badge');
  private powerFill = document.getElementById('power-fill')!;
  private powerKnob = document.getElementById('power-knob')!;
  private flatnessWrap = document.getElementById('flatness-wrap')!;
  private flatnessWasher = document.getElementById('flatness-washer')!;
  private flatnessZone = document.getElementById('flatness-zone')!;
  private arcSelector = document.getElementById('arc-selector');

  // Floating popups
  private calloutEl = document.getElementById('floating-callout')!;
  private calloutTimeout: number | null = null;
  private currentTheme: ThemeId = 'garage';

  constructor(callbacks: HudCallbacks) {
    this.cb = callbacks;
    this.bindEvents();
  }

  private guardPointerDown(el: Element | null): void {
    el?.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
    });
  }

  private bindEvents(): void {
    // Bulletproof top HUD & spectator controls: never let pointerdown leak to the canvas!
    this.guardPointerDown(document.querySelector('.scoreboard'));
    this.guardPointerDown(document.getElementById('btn-home'));
    this.guardPointerDown(document.getElementById('btn-mute'));
    this.guardPointerDown(document.getElementById('btn-cycle-theme'));
    this.guardPointerDown(this.aiBanner);
    this.guardPointerDown(document.getElementById('btn-skip-ai'));
    this.guardPointerDown(this.arcSelector);

    // Shot Arc Selector pills: stop pointerdown AND click propagation so tapping never locks Aim/Power!
    document.querySelectorAll<HTMLButtonElement>('[data-arc]').forEach((btn) => {
      btn.addEventListener('pointerdown', (e) => {
        e.stopPropagation();
      });
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const arc = btn.dataset.arc as ThrowArc;
        this.setSelectedArc(arc);
        this.cb.onSelectArc(arc);
      });
    });

    document.getElementById('btn-play')?.addEventListener('click', () => this.cb.onStartGame());
    document.getElementById('btn-home')?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.cb.onReturnHome();
    });
    document.getElementById('btn-tally-next')?.addEventListener('click', () => this.cb.onNextRoundContinue());
    document.getElementById('btn-pass-ready')?.addEventListener('click', () => this.cb.onPassReady());
    document.getElementById('btn-rematch')?.addEventListener('click', () => this.cb.onRematch());
    document.getElementById('btn-victory-home')?.addEventListener('click', () => this.cb.onReturnHome());
    document.getElementById('btn-skip-ai')?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.cb.onSkipAiTurn();
    });

    this.muteBtn.addEventListener('click', (e) => {
      e.stopPropagation();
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

    const themeOrder: ThemeId[] = ['garage', 'golden', 'sunny', 'night', 'cottage'];
    document.getElementById('btn-cycle-theme')?.addEventListener('click', (e) => {
      e.stopPropagation();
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

    // Customize team names modal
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
  }

  private readCustomNamesFromInputs(): PlayerNames {
    const val = (id: string, fallback: string) =>
      ((document.getElementById(id) as HTMLInputElement | null)?.value || '').trim() || fallback;
    return {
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
    set('input-blue-p1', names.blueP1);
    set('input-blue-p2', names.blueP2);
    set('input-red-p1', names.redP1);
    set('input-red-p2', names.redP2);
    this.applyPlayerNames(names);
  }

  public applyPlayerNames(_names: PlayerNames): void {
    this.blueNameEl.textContent = 'Blue Crew';
    this.redNameEl.textContent = 'Red Squad';
  }

  public highlightThemeButtons(theme: ThemeId): void {
    this.currentTheme = theme;
    document.querySelectorAll<HTMLButtonElement>('[data-theme]').forEach((b) => {
      b.classList.toggle('active', b.dataset.theme === theme);
    });
    const themeIcons: Record<ThemeId, string> = {
      garage: '🍺',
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
    this.doReMiWatchEl.classList.add('hidden');
    this.doReMiAlertEl.classList.add('hidden');
    this.highlightPowerWatchTick(null);
    if (this.calloutTimeout !== null) {
      window.clearTimeout(this.calloutTimeout);
      this.calloutTimeout = null;
    }
    this.calloutEl.classList.remove('show');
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
    activeTurnThrows?: HoleValue[];
    isActiveHuman?: boolean;
  }): void {
    this.blueScoreEl.textContent = String(params.blueScore);
    this.redScoreEl.textContent = String(params.redScore);

    // Cross out cancelled same-hole washers live on the top HUD (skip while defending a Do-Re-Mi walk-off)
    const { blueCancelled, redCancelled } = params.pendingDoReMiTeam
      ? {
          blueCancelled: params.blueThrows.map(() => false),
          redCancelled: params.redThrows.map(() => false),
        }
      : computeCancelledThrowIndices(params.blueThrows, params.redThrows);

    this.renderThrowDots(this.blueDotsEl, params.blueThrows, 'blue', blueCancelled);
    this.renderThrowDots(this.redDotsEl, params.redThrows, 'red', redCancelled);

    const sideLabel = params.activeSide === 'south' ? 'SOUTH → NORTH' : 'NORTH → SOUTH';
    this.turnBannerEl.innerHTML = `<span class="team-dot ${params.activeTeam}"></span> ${escapeHtml(params.activePlayerLabel)} · <span class="muted">${sideLabel}</span>`;

    const activeThrows =
      params.activeTurnThrows ?? (params.activeTeam === 'blue' ? params.blueThrows : params.redThrows);
    const watch = computeDoReMiWatch(activeThrows);
    const isCancelling =
      params.pendingDoReMiTeam !== null && params.pendingDoReMiTeam !== params.activeTeam;
    const isHuman = params.isActiveHuman ?? true;

    if (watch) {
      this.doReMiWatchEl.classList.remove('hidden');
      this.doReMiWatchEl.classList.toggle('cancel-mode', isCancelling);
      this.doReMiAlertEl.classList.add('hidden');

      const h = watch.neededHole;
      if (isHuman) {
        if (isCancelling) {
          this.doReMiWatchEl.textContent =
            watch.kind === 'triple'
              ? `🔥 DO-RE-MI WATCH · HIT HOLE ${h} FOR TRIPLE ${h}s TO CANCEL!`
              : `🔥 DO-RE-MI WATCH · HIT HOLE ${h} TO CANCEL DO-RE-MI!`;
        } else {
          this.doReMiWatchEl.textContent =
            watch.kind === 'triple'
              ? `🔥 DO-RE-MI WATCH · HIT HOLE ${h} FOR TRIPLE ${h}s!`
              : `🔥 DO-RE-MI WATCH · HIT HOLE ${h} TO WIN!`;
        }
      } else {
        const who = params.activePlayerLabel.toUpperCase();
        if (isCancelling) {
          this.doReMiWatchEl.textContent = `🔥 DO-RE-MI WATCH · ${who} NEEDS HOLE ${h} TO CANCEL!`;
        } else {
          this.doReMiWatchEl.textContent =
            watch.kind === 'triple'
              ? `🔥 DO-RE-MI WATCH · ${who} NEEDS HOLE ${h} FOR TRIPLE ${h}s!`
              : `🔥 DO-RE-MI WATCH · ${who} NEEDS HOLE ${h} TO WIN!`;
        }
      }
      this.highlightPowerWatchTick(h);
    } else {
      this.doReMiWatchEl.classList.add('hidden');
      this.doReMiWatchEl.classList.remove('cancel-mode');
      this.highlightPowerWatchTick(null);

      if (params.pendingDoReMiTeam) {
        this.doReMiAlertEl.classList.remove('hidden');
        const oppName = params.pendingDoReMiTeam === 'blue' ? 'RED' : 'BLUE';
        this.doReMiAlertEl.textContent = `⚡ DO-RE-MI! ${oppName} MUST MATCH DO-RE-MI TO CANCEL!`;
      } else {
        this.doReMiAlertEl.classList.add('hidden');
      }
    }
  }

  private highlightPowerWatchTick(hole: 1 | 3 | 5 | null): void {
    const target = hole ? String(hole) : '';
    document.querySelectorAll<HTMLElement>('.power-tick[data-hole]').forEach((el) => {
      el.classList.toggle('watch-target', target !== '' && el.dataset.hole === target);
    });
  }

  private renderThrowDots(
    container: HTMLElement,
    throws: HoleValue[],
    team: TeamId,
    cancelled: boolean[],
  ): void {
    let html = '';
    for (let i = 0; i < 3; i++) {
      if (i < throws.length) {
        const v = throws[i];
        if (v > 0) {
          const cancelCls = cancelled[i] ? ' cancelled' : '';
          const titleAttr = cancelled[i] ? ' title="Cancelled"' : '';
          html += `<span class="w-dot scored ${team}${cancelCls}"${titleAttr}>${v}</span>`;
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
    this.arcSelector?.classList.toggle('hidden', step !== 'aim' && step !== 'power');

    if (step === 'aim') {
      this.dockPromptEl.textContent = 'TAP ANYWHERE TO LOCK AIM';
    } else if (step === 'power') {
      this.dockPromptEl.textContent = 'TAP TO LOCK THROW POWER';
    } else if (step === 'flatness') {
      this.dockPromptEl.textContent = 'TAP ON GREEN LINE FOR FLAT FRISBEE TOSS!';
    } else {
      this.dockPromptEl.textContent = '';
    }
  }

  public setSelectedArc(arc: ThrowArc): void {
    document.querySelectorAll<HTMLButtonElement>('[data-arc]').forEach((btn) => {
      const isSelected = btn.dataset.arc === arc;
      btn.classList.toggle('active', isSelected);
      btn.setAttribute('aria-pressed', isSelected ? 'true' : 'false');
    });
    if (this.powerArcBadge) {
      this.powerArcBadge.textContent = arc === 'low' ? 'LOW' : arc === 'high' ? 'HIGH' : 'MID';
      this.powerArcBadge.className = `power-arc-badge ${arc}`;
    }
  }

  public setPowerTargets(targets: Record<1 | 3 | 5, number>): void {
    ([1, 3, 5] as const).forEach((hole) => {
      const tick = document.querySelector<HTMLElement>(`.power-tick[data-hole="${hole}"]`);
      if (!tick) return;
      const pct = Math.max(4, Math.min(96, targets[hole] * 100));
      tick.style.bottom = `${pct.toFixed(1)}%`;
    });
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

  public showCallout(
    text: string,
    variant: 'info' | 'gold' | 'green' | 'warn' | 'doremi' | 'knockin' | 'cancel' = 'info',
    durationMs = 1550,
  ): void {
    if (this.calloutTimeout !== null) {
      window.clearTimeout(this.calloutTimeout);
    }
    this.calloutEl.textContent = text;
    this.calloutEl.className = `floating-callout show ${variant}`;
    this.calloutTimeout = window.setTimeout(() => {
      this.calloutEl.classList.remove('show');
    }, durationMs);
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
        const hasCancel = h.cancelled > 0;
        const cancelText = hasCancel
          ? h.cancelled === 1
            ? '🚫 CANCELLED'
            : `🚫 ${h.cancelled}× CANCEL`
          : '—';
        const blueNet = h.blueNetPoints > 0 ? `+${h.blueNetPoints}` : hasCancel ? '0' : '—';
        const redNet = h.redNetPoints > 0 ? `+${h.redNetPoints}` : hasCancel ? '0' : '—';
        const blueCountHtml =
          hasCancel && h.blueNetPoints === 0
            ? `<s class="t-cancelled-count">${h.blueCount} in</s>`
            : `${h.blueCount} in`;
        const redCountHtml =
          hasCancel && h.redNetPoints === 0
            ? `<s class="t-cancelled-count">${h.redCount} in</s>`
            : `${h.redCount} in`;
        return `
          <div class="tally-row${hasCancel ? ' has-cancel' : ''}">
            <span class="t-hole">HOLE ${h.hole} <small>(${h.hole}pt)</small></span>
            <span class="t-val blue">${blueCountHtml} · <b>${blueNet}</b></span>
            <span class="t-cancel${hasCancel ? ' cancelled' : ''}">${cancelText}</span>
            <span class="t-val red">${redCountHtml} · <b>${redNet}</b></span>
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
  }): void {
    const badge = document.getElementById('victory-badge')!;
    const title = document.getElementById('victory-title')!;
    const sub = document.getElementById('victory-sub')!;
    const statsEl = document.getElementById('victory-stats')!;

    badge.textContent =
      params.winReason === 'do-re-mi' ? '⚡ WALK-OFF DO-RE-MI!' : '🏆 21 ON THE DOT!';
    title.textContent = `${params.winnerLabel.toUpperCase()} WINS!`;
    title.className = `victory-title ${params.winner}`;
    sub.textContent = `Final Score: ${params.blueScore} – ${params.redScore}`;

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
