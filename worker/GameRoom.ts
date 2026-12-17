import { detectDoReMi, otherTeam, resolveHalfRound } from '../src/game/rules';
import type { AiDifficulty, HoleValue, TeamId, ThemeId } from '../src/game/types';
import {
  ALL_SEATS,
  ALLOWED_EMOTES,
  getActiveSeatOwner,
  getPlayerTeam,
  sanitizePlayerName,
  sanitizeRoomCode,
  type CellyBroadcast,
  type ClientMessage,
  type OnlineEmote,
  type OnlineFormat,
  type RoomState,
  type SeatId,
  type ServerMessage,
  type SettledWasherSnapshot,
} from '../src/net/protocol';

export interface HibernatableSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  serializeAttachment(value: unknown): void;
  deserializeAttachment(): unknown;
}

export interface DurableStorageLike {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
}

export interface DurableObjectStateLike {
  storage: DurableStorageLike;
  acceptWebSocket(ws: HibernatableSocket): void;
  getWebSockets(): HibernatableSocket[];
}

interface SocketAttachment {
  clientId?: string;
}

const VALID_THEMES = new Set<ThemeId>(['garage', 'golden', 'sunny', 'night', 'cottage']);
const VALID_DIFFS = new Set<AiDifficulty>(['chill', 'pro', 'legend']);
const VALID_EMOTES = new Set<string>(ALLOWED_EMOTES);

function isHoleValue(v: unknown): v is HoleValue {
  return v === 0 || v === 1 || v === 3 || v === 5;
}

function sanitizeThrows(arr: unknown): HoleValue[] {
  if (!Array.isArray(arr)) return [];
  const out: HoleValue[] = [];
  for (const v of arr.slice(0, 3)) {
    out.push(isHoleValue(v) ? v : 0);
  }
  return out;
}

function sanitizeSettledWashers(arr: unknown): SettledWasherSnapshot[] {
  if (!Array.isArray(arr)) return [];
  const out: SettledWasherSnapshot[] = [];
  for (const item of arr.slice(0, 6)) {
    if (!item || typeof item !== 'object') continue;
    const raw = item as Partial<SettledWasherSnapshot>;
    if (
      typeof raw.id !== 'string' ||
      (raw.team !== 'blue' && raw.team !== 'red') ||
      (raw.turnHalf !== 1 && raw.turnHalf !== 2) ||
      (raw.throwSlot !== 0 && raw.throwSlot !== 1 && raw.throwSlot !== 2) ||
      !Array.isArray(raw.pos) ||
      raw.pos.length !== 3 ||
      !Array.isArray(raw.quat) ||
      raw.quat.length !== 4
    ) {
      continue;
    }
    out.push({
      id: raw.id.slice(0, 24),
      team: raw.team,
      turnHalf: raw.turnHalf,
      throwSlot: raw.throwSlot,
      pos: [Number(raw.pos[0]) || 0, Number(raw.pos[1]) || 0, Number(raw.pos[2]) || 0],
      quat: [
        Number(raw.quat[0]) || 0,
        Number(raw.quat[1]) || 0,
        Number(raw.quat[2]) || 0,
        Number(raw.quat[3]) || 1,
      ],
      hole: isHoleValue(raw.hole) ? raw.hole : 0,
    });
  }
  return out;
}

function createInitialRoom(params: {
  code: string;
  hostId: string;
  hostName: string;
  format: OnlineFormat;
  theme: ThemeId;
  aiDifficulty: AiDifficulty;
}): RoomState {
  const seats: Record<SeatId, string | null> =
    params.format === '1v1'
      ? {
          blue_south: params.hostId,
          blue_north: params.hostId,
          red_south: null,
          red_north: null,
        }
      : {
          blue_south: params.hostId,
          blue_north: null,
          red_south: null,
          red_north: null,
        };

  return {
    code: params.code,
    format: params.format,
    theme: params.theme,
    aiDifficulty: params.aiDifficulty,
    hostId: params.hostId,
    phase: 'lobby',
    players: {
      [params.hostId]: {
        id: params.hostId,
        name: params.hostName,
        connected: true,
      },
    },
    seats,
    scores: { blue: 0, red: 0 },
    activeSide: 'south',
    firstTeamThisHalf: 'blue',
    activeTeam: 'blue',
    turnInHalf: 1,
    firstThrows: [],
    secondThrows: [],
    pendingDoReMiTeam: null,
    nextFirstTeamAfterTally: 'blue',
    settledWashers: [],
    lastResolution: null,
    tallyReadyIds: [],
    matchId: 0,
    turnSeq: 0,
  };
}

/**
 * Cloudflare SQLite-backed Durable Object managing one online HolyBoard room.
 * Uses WebSocket Hibernation API (`acceptWebSocket`, `webSocketMessage`, `webSocketClose`)
 * and runs the exact authoritative rules from `src/game/rules.ts`.
 */
export class GameRoom {
  private state: DurableObjectStateLike;
  private room: RoomState | null = null;
  private roomCodeHint = '';
  private loaded = false;

  constructor(state: DurableObjectStateLike, _env?: unknown) {
    this.state = state;
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    const saved = await this.state.storage.get<RoomState>('room');
    if (saved) {
      this.room = saved;
      this.roomCodeHint = saved.code;
      this.syncConnectionFlagsFromSockets();
    }
    this.loaded = true;
  }

  private async persist(): Promise<void> {
    if (this.room) {
      await this.state.storage.put('room', this.room);
    }
  }

  private syncConnectionFlagsFromSockets(): void {
    if (!this.room) return;
    const liveIds = new Set<string>();
    for (const ws of this.state.getWebSockets()) {
      const att = ws.deserializeAttachment() as SocketAttachment | null;
      if (att?.clientId) liveIds.add(att.clientId);
    }
    for (const p of Object.values(this.room.players)) {
      p.connected = liveIds.has(p.id);
    }
  }

  private send(ws: HibernatableSocket, msg: ServerMessage): void {
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      // Closed socket; close handler will clean up.
    }
  }

  private broadcast(msg: ServerMessage, exclude?: HibernatableSocket): void {
    const payload = JSON.stringify(msg);
    for (const ws of this.state.getWebSockets()) {
      if (ws === exclude) continue;
      try {
        ws.send(payload);
      } catch {
        // Ignore dead sockets during broadcast
      }
    }
  }

  private getClientId(ws: HibernatableSocket): string | null {
    const att = ws.deserializeAttachment() as SocketAttachment | null;
    return att?.clientId ?? null;
  }

  public async fetch(request: Request): Promise<Response> {
    await this.ensureLoaded();
    const url = new URL(request.url);
    const codeParam = sanitizeRoomCode(url.searchParams.get('code') || url.pathname.split('/').pop() || '');
    if (codeParam) {
      this.roomCodeHint = codeParam;
    }

    if (request.headers.get('Upgrade')?.toLowerCase() === 'websocket') {
      const WebSocketPairCtor = (
        globalThis as unknown as {
          WebSocketPair: new () => { 0: WebSocket; 1: HibernatableSocket };
        }
      ).WebSocketPair;
      const pair = new WebSocketPairCtor();
      const client = pair[0];
      const server = pair[1];
      this.state.acceptWebSocket(server);
      return new Response(null, { status: 101, webSocket: client } as ResponseInit & {
        webSocket: WebSocket;
      });
    }

    // Lightweight room existence check (GET /api/room/:code without Upgrade)
    if (!this.room) {
      return Response.json({ exists: false }, { status: 404 });
    }
    return Response.json({
      exists: true,
      code: this.room.code,
      format: this.room.format,
      phase: this.room.phase,
      playerCount: Object.values(this.room.players).filter((p) => p.connected).length,
    });
  }

  public async webSocketMessage(
    ws: HibernatableSocket,
    rawMessage: string | ArrayBuffer,
  ): Promise<void> {
    await this.ensureLoaded();

    let msg: ClientMessage;
    try {
      const text =
        typeof rawMessage === 'string'
          ? rawMessage
          : new TextDecoder().decode(new Uint8Array(rawMessage));
      msg = JSON.parse(text) as ClientMessage;
    } catch {
      this.send(ws, { type: 'error', message: 'Invalid message payload.' });
      return;
    }

    if (!msg || typeof msg.type !== 'string') return;

    if (msg.type === 'ping') {
      this.send(ws, { type: 'pong', t: Number(msg.t) || Date.now() });
      return;
    }

    if (msg.type === 'hello') {
      await this.handleHello(ws, msg);
      return;
    }

    const clientId = this.getClientId(ws);
    if (!clientId || !this.room) {
      this.send(ws, { type: 'error', message: 'Not joined to a room.' });
      return;
    }

    switch (msg.type) {
      case 'set_name':
        await this.handleSetName(clientId, msg.name);
        break;
      case 'set_format':
        await this.handleSetFormat(ws, clientId, msg.format);
        break;
      case 'set_theme':
        await this.handleSetTheme(ws, clientId, msg.theme);
        break;
      case 'set_difficulty':
        await this.handleSetDifficulty(ws, clientId, msg.difficulty);
        break;
      case 'claim_seat':
        await this.handleClaimSeat(ws, clientId, msg.seat);
        break;
      case 'start_match':
        await this.handleStartMatch(ws, clientId);
        break;
      case 'throw_launch':
        this.handleThrowLaunch(ws, clientId, msg);
        break;
      case 'washer_frames':
        this.handleWasherFrames(ws, clientId, msg);
        break;
      case 'throw_fx':
        this.handleThrowFx(ws, clientId, msg);
        break;
      case 'throw_complete':
        await this.handleThrowComplete(ws, clientId, msg);
        break;
      case 'tally_ready':
        await this.handleTallyReady(clientId);
        break;
      case 'rematch':
        await this.handleStartMatch(ws, clientId);
        break;
      case 'return_lobby':
        await this.handleReturnLobby(ws, clientId);
        break;
      case 'emote':
        this.handleEmote(clientId, msg.emoji);
        break;
    }
  }

  public async webSocketClose(ws: HibernatableSocket): Promise<void> {
    await this.ensureLoaded();
    await this.handleDisconnect(ws);
  }

  public async webSocketError(ws: HibernatableSocket): Promise<void> {
    await this.ensureLoaded();
    await this.handleDisconnect(ws);
  }

  private async handleHello(
    ws: HibernatableSocket,
    msg: Extract<ClientMessage, { type: 'hello' }>,
  ): Promise<void> {
    const clientId = String(msg.clientId || '').trim().slice(0, 48);
    if (!clientId) {
      this.send(ws, { type: 'error', message: 'Missing client ID.' });
      return;
    }

    const name = sanitizePlayerName(msg.name, 'Player');

    if (!this.room) {
      if (!msg.create) {
        this.send(ws, {
          type: 'error',
          message: 'Room not found — double-check the code or create a new room.',
        });
        return;
      }

      const format: OnlineFormat = msg.format === '2v2' ? '2v2' : '1v1';
      const theme: ThemeId = msg.theme && VALID_THEMES.has(msg.theme) ? msg.theme : 'garage';
      const aiDifficulty: AiDifficulty =
        msg.aiDifficulty && VALID_DIFFS.has(msg.aiDifficulty) ? msg.aiDifficulty : 'pro';
      const code = this.roomCodeHint || 'ROOM';

      this.room = createInitialRoom({
        code,
        hostId: clientId,
        hostName: name,
        format,
        theme,
        aiDifficulty,
      });
    } else {
      // Close any superseded socket belonging to this same reconnecting clientId
      for (const other of this.state.getWebSockets()) {
        if (other !== ws && this.getClientId(other) === clientId) {
          try {
            other.serializeAttachment({});
            other.close(1000, 'Reconnected on another socket');
          } catch {
            // ignore
          }
        }
      }

      const existing = this.room.players[clientId];
      if (existing) {
        existing.connected = true;
        if (msg.name && msg.name.trim()) {
          existing.name = name;
        }
      } else {
        this.room.players[clientId] = {
          id: clientId,
          name,
          connected: true,
        };
        if (this.room.phase === 'lobby') {
          this.autoAssignSeat(clientId);
        }
      }

      // If previous host was offline, promote a connected player to host
      if (!this.room.players[this.room.hostId]?.connected) {
        this.room.hostId = clientId;
      }
    }

    ws.serializeAttachment({ clientId } satisfies SocketAttachment);
    await this.persist();
    this.broadcast({ type: 'state', room: this.room });
  }

  private autoAssignSeat(playerId: string): void {
    if (!this.room) return;
    if (this.room.format === '1v1') {
      if (!this.room.seats.blue_south) {
        this.room.seats.blue_south = playerId;
        this.room.seats.blue_north = playerId;
      } else if (!this.room.seats.red_south) {
        this.room.seats.red_south = playerId;
        this.room.seats.red_north = playerId;
      }
      return;
    }

    // 2v2: fill opposite teams first (South ends), then North teammates
    const order: SeatId[] = ['blue_south', 'red_south', 'blue_north', 'red_north'];
    for (const seat of order) {
      if (!this.room.seats[seat]) {
        this.room.seats[seat] = playerId;
        return;
      }
    }
  }

  private async handleDisconnect(ws: HibernatableSocket): Promise<void> {
    const clientId = this.getClientId(ws);
    if (!clientId || !this.room) return;

    // Only mark disconnected if no other live socket carries the same clientId
    const stillConnected = this.state
      .getWebSockets()
      .some((other) => other !== ws && this.getClientId(other) === clientId);
    if (stillConnected) return;

    const player = this.room.players[clientId];
    if (player) {
      player.connected = false;
    }

    // Promote another connected player to host if host left so the room never stalls
    if (this.room.hostId === clientId) {
      const replacement = Object.values(this.room.players).find(
        (p) => p.connected && p.id !== clientId,
      );
      if (replacement) {
        this.room.hostId = replacement.id;
      }
    }

    // If room was waiting on tally ready, check whether remaining connected players are all ready
    if (this.room.phase === 'tally') {
      this.maybeAdvanceAfterTally();
    }

    await this.persist();
    this.broadcast({ type: 'state', room: this.room });
  }

  private async handleSetName(clientId: string, rawName: string): Promise<void> {
    if (!this.room || !this.room.players[clientId]) return;
    this.room.players[clientId].name = sanitizePlayerName(rawName, this.room.players[clientId].name);
    await this.persist();
    this.broadcast({ type: 'state', room: this.room });
  }

  private async handleSetFormat(
    ws: HibernatableSocket,
    clientId: string,
    format: OnlineFormat,
  ): Promise<void> {
    if (!this.room) return;
    if (clientId !== this.room.hostId) {
      this.send(ws, { type: 'error', message: 'Only the host can change match format.' });
      return;
    }
    if (this.room.phase !== 'lobby') return;
    if (format !== '1v1' && format !== '2v2') return;
    if (this.room.format === format) return;

    this.room.format = format;
    if (format === '1v1') {
      const blueCaptain = this.room.seats.blue_south || this.room.seats.blue_north;
      const redCaptain = this.room.seats.red_south || this.room.seats.red_north;
      this.room.seats = {
        blue_south: blueCaptain,
        blue_north: blueCaptain,
        red_south: redCaptain,
        red_north: redCaptain,
      };
    } else {
      // Switching 1v1 -> 2v2 frees North seats for teammates 3 & 4
      if (this.room.seats.blue_south && this.room.seats.blue_north === this.room.seats.blue_south) {
        this.room.seats.blue_north = null;
      }
      if (this.room.seats.red_south && this.room.seats.red_north === this.room.seats.red_south) {
        this.room.seats.red_north = null;
      }
      // Auto-seat any unseated connected lobby players into the newly opened North seats
      for (const p of Object.values(this.room.players)) {
        if (!p.connected) continue;
        if (!getPlayerTeam(this.room, p.id)) {
          this.autoAssignSeat(p.id);
        }
      }
    }

    await this.persist();
    this.broadcast({ type: 'state', room: this.room });
  }

  private async handleSetTheme(
    ws: HibernatableSocket,
    clientId: string,
    theme: ThemeId,
  ): Promise<void> {
    if (!this.room) return;
    if (clientId !== this.room.hostId) {
      this.send(ws, { type: 'error', message: 'Only the host can switch the setting.' });
      return;
    }
    if (!VALID_THEMES.has(theme)) return;
    this.room.theme = theme;
    await this.persist();
    this.broadcast({ type: 'state', room: this.room });
  }

  private async handleSetDifficulty(
    ws: HibernatableSocket,
    clientId: string,
    difficulty: AiDifficulty,
  ): Promise<void> {
    if (!this.room || clientId !== this.room.hostId) {
      this.send(ws, { type: 'error', message: 'Only the host can change AI skill.' });
      return;
    }
    if (!VALID_DIFFS.has(difficulty)) return;
    this.room.aiDifficulty = difficulty;
    await this.persist();
    this.broadcast({ type: 'state', room: this.room });
  }

  private async handleClaimSeat(
    ws: HibernatableSocket,
    clientId: string,
    seatOrTeam: SeatId | TeamId,
  ): Promise<void> {
    if (!this.room) return;
    if (this.room.phase !== 'lobby') {
      this.send(ws, { type: 'error', message: 'Seats lock once a match starts.' });
      return;
    }

    if (this.room.format === '1v1') {
      const targetTeam: TeamId =
        seatOrTeam === 'red' || seatOrTeam === 'red_south' || seatOrTeam === 'red_north'
          ? 'red'
          : 'blue';
      const southKey: SeatId = targetTeam === 'blue' ? 'blue_south' : 'red_south';
      const northKey: SeatId = targetTeam === 'blue' ? 'blue_north' : 'red_north';
      const currentOwner = this.room.seats[southKey];
      if (currentOwner && currentOwner !== clientId && this.room.players[currentOwner]?.connected) {
        this.send(ws, { type: 'error', message: 'That team is already claimed.' });
        return;
      }
      // Vacate any prior seat held by clientId
      for (const s of ALL_SEATS) {
        if (this.room.seats[s] === clientId) this.room.seats[s] = null;
      }
      this.room.seats[southKey] = clientId;
      this.room.seats[northKey] = clientId;
    } else {
      const targetSeat: SeatId | null = ALL_SEATS.includes(seatOrTeam as SeatId)
        ? (seatOrTeam as SeatId)
        : seatOrTeam === 'blue'
          ? !this.room.seats.blue_south
            ? 'blue_south'
            : 'blue_north'
          : seatOrTeam === 'red'
            ? !this.room.seats.red_south
              ? 'red_south'
              : 'red_north'
            : null;
      if (!targetSeat) return;

      const occupant = this.room.seats[targetSeat];
      if (occupant && occupant !== clientId && this.room.players[occupant]?.connected) {
        this.send(ws, { type: 'error', message: 'That seat is already taken.' });
        return;
      }
      for (const s of ALL_SEATS) {
        if (this.room.seats[s] === clientId) this.room.seats[s] = null;
      }
      this.room.seats[targetSeat] = clientId;
    }

    await this.persist();
    this.broadcast({ type: 'state', room: this.room });
  }

  private async handleStartMatch(ws: HibernatableSocket, clientId: string): Promise<void> {
    if (!this.room) return;
    if (clientId !== this.room.hostId) {
      this.send(ws, { type: 'error', message: 'Only the host can start the match.' });
      return;
    }

    // Clear disconnected players from seats when starting a fresh match in lobby
    if (this.room.phase === 'lobby') {
      for (const s of ALL_SEATS) {
        const pid = this.room.seats[s];
        if (pid && !this.room.players[pid]?.connected) {
          this.room.seats[s] = null;
        }
      }
      // Ensure host always has a seat
      if (!getPlayerTeam(this.room, clientId)) {
        this.autoAssignSeat(clientId);
      }
    }

    this.room.phase = 'playing';
    this.room.scores = { blue: 0, red: 0 };
    this.room.activeSide = 'south';
    this.room.firstTeamThisHalf = 'blue';
    this.room.activeTeam = 'blue';
    this.room.turnInHalf = 1;
    this.room.firstThrows = [];
    this.room.secondThrows = [];
    this.room.pendingDoReMiTeam = null;
    this.room.nextFirstTeamAfterTally = 'blue';
    this.room.settledWashers = [];
    this.room.lastResolution = null;
    this.room.tallyReadyIds = [];
    this.room.matchId += 1;
    this.room.turnSeq += 1;

    await this.persist();
    this.broadcast({ type: 'state', room: this.room });
  }

  private async handleReturnLobby(ws: HibernatableSocket, clientId: string): Promise<void> {
    if (!this.room) return;
    if (clientId !== this.room.hostId) {
      this.send(ws, { type: 'error', message: 'Only the host can return to the lobby.' });
      return;
    }
    this.room.phase = 'lobby';
    this.room.firstThrows = [];
    this.room.secondThrows = [];
    this.room.pendingDoReMiTeam = null;
    this.room.settledWashers = [];
    this.room.lastResolution = null;
    this.room.tallyReadyIds = [];
    this.room.turnSeq += 1;
    await this.persist();
    this.broadcast({ type: 'state', room: this.room });
  }

  private canControlCurrentTurn(clientId: string): boolean {
    if (!this.room || this.room.phase !== 'playing') return false;
    const owner = getActiveSeatOwner(this.room);
    if (owner === clientId) return true;
    // Empty (AI Fill) seat or temporarily disconnected seat owner -> host runs AI/control
    if (!owner && clientId === this.room.hostId) return true;
    if (owner && !this.room.players[owner]?.connected && clientId === this.room.hostId) return true;
    return false;
  }

  private handleThrowLaunch(
    ws: HibernatableSocket,
    clientId: string,
    msg: Extract<ClientMessage, { type: 'throw_launch' }>,
  ): void {
    if (!this.room || !this.canControlCurrentTurn(clientId)) return;
    if (msg.turnSeq !== this.room.turnSeq) return;
    this.broadcast(
      {
        type: 'throw_launch',
        turnSeq: msg.turnSeq,
        washerId: msg.washerId,
        team: msg.team,
        side: msg.side,
        turnHalf: msg.turnHalf,
        throwSlot: msg.throwSlot,
        input: msg.input,
        startPos: msg.startPos,
        startQuat: msg.startQuat,
      },
      ws,
    );
  }

  private handleWasherFrames(
    ws: HibernatableSocket,
    clientId: string,
    msg: Extract<ClientMessage, { type: 'washer_frames' }>,
  ): void {
    if (!this.room || !this.canControlCurrentTurn(clientId)) return;
    if (msg.turnSeq !== this.room.turnSeq) return;
    this.broadcast(
      {
        type: 'washer_frames',
        turnSeq: msg.turnSeq,
        activeId: msg.activeId,
        washers: msg.washers,
      },
      ws,
    );
  }

  private handleThrowFx(
    ws: HibernatableSocket,
    clientId: string,
    msg: Extract<ClientMessage, { type: 'throw_fx' }>,
  ): void {
    if (!this.room || !this.canControlCurrentTurn(clientId)) return;
    if (msg.turnSeq !== this.room.turnSeq) return;
    this.broadcast(
      {
        type: 'throw_fx',
        turnSeq: msg.turnSeq,
        event: msg.event,
      },
      ws,
    );
  }

  private async handleThrowComplete(
    ws: HibernatableSocket,
    clientId: string,
    msg: Extract<ClientMessage, { type: 'throw_complete' }>,
  ): Promise<void> {
    if (!this.room) return;
    if (!this.canControlCurrentTurn(clientId)) {
      this.send(ws, { type: 'error', message: 'Not your turn to complete a throw.' });
      return;
    }
    if (msg.turnSeq !== this.room.turnSeq) return;

    const throwerTeam = this.room.activeTeam;
    const throwerSide = this.room.activeSide;
    const scoredHole: HoleValue = isHoleValue(msg.scoredHole) ? msg.scoredHole : 0;

    this.room.firstThrows = sanitizeThrows(msg.firstThrows);
    this.room.secondThrows = sanitizeThrows(msg.secondThrows);
    this.room.settledWashers = sanitizeSettledWashers(msg.settledWashers);

    // Check if Turn 2 knocked in Thrower 1's washer to complete a Do-Re-Mi
    if (
      this.room.turnInHalf === 2 &&
      !this.room.pendingDoReMiTeam &&
      this.room.firstThrows.length === 3 &&
      detectDoReMi(this.room.firstThrows).achieved
    ) {
      this.room.pendingDoReMiTeam = this.room.firstTeamThisHalf;
    }

    let celly: CellyBroadcast | undefined;
    const activeTurnThrows =
      this.room.turnInHalf === 1 ? this.room.firstThrows : this.room.secondThrows;

    if (activeTurnThrows.length < 3) {
      this.room.turnSeq += 1;
    } else if (this.room.turnInHalf === 1) {
      if (detectDoReMi(this.room.firstThrows).achieved) {
        this.room.pendingDoReMiTeam = this.room.firstTeamThisHalf;
        celly = {
          team: this.room.firstTeamThisHalf,
          side: this.room.activeSide,
          isCancel: false,
        };
      }
      this.room.turnInHalf = 2;
      this.room.activeTeam = otherTeam(this.room.firstTeamThisHalf);
      this.room.turnSeq += 1;
    } else {
      // Turn 2 finished all 3 throws -> authoritative half-round scoring!
      const drm1 = detectDoReMi(this.room.firstThrows);
      const drm2 = detectDoReMi(this.room.secondThrows);
      if (drm2.achieved) {
        celly = {
          team: this.room.activeTeam,
          side: this.room.activeSide,
          isCancel: drm1.achieved,
        };
      }

      const res = resolveHalfRound({
        firstTeam: this.room.firstTeamThisHalf,
        firstThrows: this.room.firstThrows,
        secondThrows: this.room.secondThrows,
        scores: this.room.scores,
      });

      this.room.scores.blue = res.blueScore.after;
      this.room.scores.red = res.redScore.after;
      this.room.lastResolution = res;
      this.room.nextFirstTeamAfterTally = res.nextFirstTeam;
      this.room.pendingDoReMiTeam = null;
      this.room.tallyReadyIds = [];
      this.room.phase = res.winner ? 'victory' : 'tally';
      this.room.turnSeq += 1;
    }

    await this.persist();
    this.broadcast({
      type: 'throw_resolved',
      turnSeq: msg.turnSeq,
      throwerTeam,
      throwerSide,
      scoredHole,
      wasCancel: Boolean(msg.wasCancel),
      onDeck: Boolean(msg.onDeck),
      celly,
      room: this.room,
    });
  }

  private getRequiredTallyReadyIds(): string[] {
    if (!this.room) return [];
    const seatedIds = new Set<string>();
    for (const s of ALL_SEATS) {
      const pid = this.room.seats[s];
      if (pid && this.room.players[pid]?.connected) {
        seatedIds.add(pid);
      }
    }
    return Array.from(seatedIds);
  }

  private maybeAdvanceAfterTally(): boolean {
    if (!this.room || this.room.phase !== 'tally') return false;
    const required = this.getRequiredTallyReadyIds();
    const readySet = new Set(this.room.tallyReadyIds);
    const allReady = required.length === 0 || required.every((id) => readySet.has(id));
    if (!allReady) return false;

    this.room.activeSide = this.room.activeSide === 'south' ? 'north' : 'south';
    this.room.firstTeamThisHalf = this.room.nextFirstTeamAfterTally;
    this.room.activeTeam = this.room.firstTeamThisHalf;
    this.room.turnInHalf = 1;
    this.room.firstThrows = [];
    this.room.secondThrows = [];
    this.room.pendingDoReMiTeam = null;
    this.room.settledWashers = [];
    this.room.lastResolution = null;
    this.room.tallyReadyIds = [];
    this.room.phase = 'playing';
    this.room.turnSeq += 1;
    return true;
  }

  private async handleTallyReady(clientId: string): Promise<void> {
    if (!this.room || this.room.phase !== 'tally') return;
    if (!this.room.tallyReadyIds.includes(clientId)) {
      this.room.tallyReadyIds.push(clientId);
    }
    this.maybeAdvanceAfterTally();
    await this.persist();
    this.broadcast({ type: 'state', room: this.room });
  }

  private handleEmote(clientId: string, emoji: OnlineEmote): void {
    if (!this.room || !VALID_EMOTES.has(emoji)) return;
    const player = this.room.players[clientId];
    if (!player) return;
    this.broadcast({
      type: 'emote',
      fromId: clientId,
      fromName: player.name,
      team: getPlayerTeam(this.room, clientId),
      emoji,
    });
  }
}
