import type { AiDifficulty, ThemeId } from '../game/types';
import {
  sanitizePlayerName,
  sanitizeRoomCode,
  type ClientMessage,
  type OnlineEmote,
  type OnlineFormat,
  type RoomState,
  type SeatId,
  type ServerMessage,
} from './protocol';

export type RoomConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'reconnecting';

export interface RoomClientCallbacks {
  onStatusChange: (status: RoomConnectionStatus, detail?: string) => void;
  onRoomState: (room: RoomState) => void;
  onServerMessage: (msg: ServerMessage) => void;
  onError: (message: string) => void;
}

const CLIENT_ID_STORAGE_KEY = 'holyboard_online_client_id_v1';
const PLAYER_NAME_STORAGE_KEY = 'holyboard_online_player_name_v1';

function getOrCreateClientId(): string {
  try {
    const existing = window.sessionStorage.getItem(CLIENT_ID_STORAGE_KEY);
    if (existing && existing.length >= 6) return existing;
    const generated =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID().replace(/-/g, '').slice(0, 16)
        : `p_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36).slice(-4)}`;
    window.sessionStorage.setItem(CLIENT_ID_STORAGE_KEY, generated);
    return generated;
  } catch {
    return `p_${Math.random().toString(36).slice(2, 12)}`;
  }
}

export function loadSavedOnlineName(): string {
  try {
    return sanitizePlayerName(window.localStorage.getItem(PLAYER_NAME_STORAGE_KEY) || '', '');
  } catch {
    return '';
  }
}

export function saveOnlineName(name: string): void {
  try {
    const clean = sanitizePlayerName(name, '');
    if (clean) window.localStorage.setItem(PLAYER_NAME_STORAGE_KEY, clean);
  } catch {
    // ignore storage errors
  }
}

/**
 * Browser WebSocket client for Cloudflare Durable Object HolyBoard rooms.
 * Handles auto-reconnect on mobile screen-lock / Wi-Fi handoffs, keepalive heartbeats,
 * and clean typed messaging.
 */
export class RoomClient {
  public readonly clientId: string;
  public room: RoomState | null = null;
  public status: RoomConnectionStatus = 'disconnected';

  private cb: RoomClientCallbacks;
  private ws: WebSocket | null = null;
  private roomCode = '';
  private playerName = 'Player';
  private pendingCreateOpts: {
    format: OnlineFormat;
    theme: ThemeId;
    aiDifficulty: AiDifficulty;
  } | null = null;
  private intentionalClose = false;
  private reconnectAttempts = 0;
  private reconnectTimer: number | null = null;
  private heartbeatTimer: number | null = null;
  private onVisibilityChangeBound: () => void;

  constructor(callbacks: RoomClientCallbacks) {
    this.cb = callbacks;
    this.clientId = getOrCreateClientId();
    this.onVisibilityChangeBound = () => {
      if (
        document.visibilityState === 'visible' &&
        this.roomCode &&
        !this.intentionalClose &&
        (!this.ws || this.ws.readyState !== WebSocket.OPEN)
      ) {
        this.reconnectAttempts = 0;
        this.openSocket(true);
      }
    };
    document.addEventListener('visibilitychange', this.onVisibilityChangeBound);
  }

  public getRoomCode(): string {
    return this.roomCode;
  }

  public isConnected(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN && this.room !== null;
  }

  public async createRoom(params: {
    name: string;
    format: OnlineFormat;
    theme: ThemeId;
    aiDifficulty: AiDifficulty;
  }): Promise<void> {
    this.disconnect();
    this.playerName = sanitizePlayerName(params.name, 'Player 1');
    saveOnlineName(this.playerName);
    this.setStatus('connecting', 'Creating room...');

    let code = '';
    try {
      const res = await fetch('/api/room/create', { method: 'POST' });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(
          res.status === 404 || res.status === 503
            ? 'Online rooms require the live Cloudflare Worker server (deploy & open your .workers.dev link!).'
            : text || `Failed to create room (HTTP ${res.status})`,
        );
      }
      const data = (await res.json()) as { code?: string };
      code = sanitizeRoomCode(data.code || '');
      if (!code) throw new Error('Server did not return a room code.');
    } catch (err) {
      this.setStatus('disconnected');
      this.cb.onError(
        err instanceof Error ? err.message : 'Could not reach room server — check connection.',
      );
      return;
    }

    this.roomCode = code;
    this.pendingCreateOpts = {
      format: params.format,
      theme: params.theme,
      aiDifficulty: params.aiDifficulty,
    };
    this.intentionalClose = false;
    this.reconnectAttempts = 0;
    this.openSocket(false);
  }

  public joinRoom(codeRaw: string, name: string): void {
    const code = sanitizeRoomCode(codeRaw);
    if (code.length < 3) {
      this.cb.onError('Enter a valid 4-letter room code.');
      return;
    }
    this.disconnect();
    this.roomCode = code;
    this.playerName = sanitizePlayerName(name, 'Player');
    saveOnlineName(this.playerName);
    this.pendingCreateOpts = null;
    this.intentionalClose = false;
    this.reconnectAttempts = 0;
    this.setStatus('connecting', `Joining ${code}...`);
    this.openSocket(false);
  }

  public disconnect(): void {
    this.intentionalClose = true;
    this.clearTimers();
    if (this.ws) {
      try {
        this.ws.onopen = null;
        this.ws.onmessage = null;
        this.ws.onclose = null;
        this.ws.onerror = null;
        this.ws.close(1000, 'Left room');
      } catch {
        // ignore
      }
      this.ws = null;
    }
    this.room = null;
    this.roomCode = '';
    this.pendingCreateOpts = null;
    this.setStatus('disconnected');
  }

  public send(msg: ClientMessage): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    try {
      this.ws.send(JSON.stringify(msg));
      return true;
    } catch {
      return false;
    }
  }

  public setFormat(format: OnlineFormat): void {
    this.send({ type: 'set_format', format });
  }

  public setTheme(theme: ThemeId): void {
    this.send({ type: 'set_theme', theme });
  }

  public setDifficulty(difficulty: AiDifficulty): void {
    this.send({ type: 'set_difficulty', difficulty });
  }

  public setName(name: string): void {
    this.playerName = sanitizePlayerName(name, this.playerName);
    saveOnlineName(this.playerName);
    this.send({ type: 'set_name', name: this.playerName });
  }

  public claimSeat(seat: SeatId | 'blue' | 'red'): void {
    this.send({ type: 'claim_seat', seat });
  }

  public startMatch(): void {
    this.send({ type: 'start_match' });
  }

  public sendTallyReady(): void {
    this.send({ type: 'tally_ready' });
  }

  public sendRematch(): void {
    this.send({ type: 'rematch' });
  }

  public sendReturnLobby(): void {
    this.send({ type: 'return_lobby' });
  }

  public sendEmote(emoji: OnlineEmote): void {
    this.send({ type: 'emote', emoji });
  }

  private openSocket(isReconnect: boolean): void {
    this.clearTimers();
    if (this.ws) {
      try {
        this.ws.onopen = null;
        this.ws.onmessage = null;
        this.ws.onclose = null;
        this.ws.onerror = null;
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }

    if (isReconnect) {
      this.setStatus('reconnecting', `Reconnecting to ${this.roomCode}...`);
    }

    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${proto}//${window.location.host}/api/room/${encodeURIComponent(this.roomCode)}`;
    const ws = new WebSocket(wsUrl);
    this.ws = ws;

    let receivedValidMessage = false;

    ws.onopen = () => {
      this.reconnectAttempts = 0;
      const createOpts = this.pendingCreateOpts;
      this.send({
        type: 'hello',
        clientId: this.clientId,
        name: this.playerName,
        create: Boolean(createOpts),
        format: createOpts?.format,
        theme: createOpts?.theme,
        aiDifficulty: createOpts?.aiDifficulty,
      });
      this.pendingCreateOpts = null;

      this.heartbeatTimer = window.setInterval(() => {
        this.send({ type: 'ping', t: Date.now() });
      }, 24000);
    };

    ws.onmessage = (ev) => {
      if (typeof ev.data !== 'string') return;
      let msg: ServerMessage;
      try {
        msg = JSON.parse(ev.data) as ServerMessage;
      } catch {
        return;
      }
      if (!msg || typeof msg.type !== 'string') return;
      receivedValidMessage = true;

      if (msg.type === 'pong') return;

      if (msg.type === 'error') {
        // If room was not found before ever joining, stop reconnecting cleanly!
        if (!this.room && msg.message.toLowerCase().includes('not found')) {
          this.intentionalClose = true;
          this.disconnect();
        }
        this.cb.onError(msg.message);
        return;
      }

      if (msg.type === 'state') {
        this.room = msg.room;
        if (this.status !== 'connected') {
          this.setStatus('connected', msg.room.code);
        }
        this.cb.onRoomState(msg.room);
        return;
      }

      if (msg.type === 'throw_resolved') {
        this.room = msg.room;
        if (this.status !== 'connected') {
          this.setStatus('connected', msg.room.code);
        }
        this.cb.onServerMessage(msg);
        return;
      }

      this.cb.onServerMessage(msg);
    };

    ws.onerror = () => {
      // onclose handles reconnect / error reporting cleanly
    };

    ws.onclose = () => {
      if (this.heartbeatTimer !== null) {
        window.clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = null;
      }
      if (this.intentionalClose || !this.roomCode) {
        return;
      }

      // If we NEVER connected even once, likely wrong code or local Vite dev server without Worker
      if (!this.room && !receivedValidMessage && this.reconnectAttempts >= 1) {
        this.disconnect();
        this.cb.onError(
          'Could not connect to online room — make sure you are on your live Cloudflare URL.',
        );
        return;
      }

      this.reconnectAttempts += 1;
      if (this.reconnectAttempts > 8) {
        this.disconnect();
        this.cb.onError('Connection lost — rejoin the room code to continue.');
        return;
      }

      const delayMs = Math.min(4500, 600 * Math.pow(1.5, this.reconnectAttempts - 1));
      this.setStatus('reconnecting', `Reconnecting (${this.reconnectAttempts})...`);
      this.reconnectTimer = window.setTimeout(() => {
        this.reconnectTimer = null;
        if (!this.intentionalClose && this.roomCode) {
          this.openSocket(true);
        }
      }, delayMs);
    };
  }

  private setStatus(status: RoomConnectionStatus, detail?: string): void {
    this.status = status;
    this.cb.onStatusChange(status, detail);
  }

  private clearTimers(): void {
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.heartbeatTimer !== null) {
      window.clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }
}
