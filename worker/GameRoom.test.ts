import { describe, expect, it } from 'vitest';
import type { ClientMessage, ServerMessage } from '../src/net/protocol';
import {
  GameRoom,
  type DurableObjectStateLike,
  type HibernatableSocket,
} from './GameRoom';
import workerEntry from './index';

class FakeSocket implements HibernatableSocket {
  public sent: ServerMessage[] = [];
  public closed = false;
  private attachment: unknown = null;

  send(data: string): void {
    this.sent.push(JSON.parse(data) as ServerMessage);
  }
  close(): void {
    this.closed = true;
  }
  serializeAttachment(value: unknown): void {
    this.attachment = value;
  }
  deserializeAttachment(): unknown {
    return this.attachment;
  }
  last(): ServerMessage | undefined {
    return this.sent[this.sent.length - 1];
  }
}

class FakeRoomHarness {
  public storageMap = new Map<string, unknown>();
  public sockets: FakeSocket[] = [];
  public room: GameRoom;

  constructor(code = 'KRAZ') {
    const state: DurableObjectStateLike = {
      storage: {
        get: async <T>(key: string) => this.storageMap.get(key) as T | undefined,
        put: async (key: string, value: unknown) => {
          this.storageMap.set(key, structuredClone(value));
        },
      },
      acceptWebSocket: (ws) => {
        this.sockets.push(ws as FakeSocket);
      },
      getWebSockets: () => this.sockets.filter((s) => !s.closed),
    };
    this.room = new GameRoom(state);
    // Seed room code hint via lightweight status fetch
    void this.room.fetch(new Request(`https://room.internal/api/room/${code}`));
  }

  connect(): FakeSocket {
    const ws = new FakeSocket();
    this.sockets.push(ws);
    return ws;
  }

  async send(ws: FakeSocket, msg: ClientMessage): Promise<void> {
    await this.room.webSocketMessage(ws, JSON.stringify(msg));
  }

  async disconnect(ws: FakeSocket): Promise<void> {
    ws.closed = true;
    await this.room.webSocketClose(ws);
  }
}

describe('Online Multiplayer GameRoom Durable Object', () => {
  it('runs a full 1v1 half-round with throw relay, same-hole cancellation, and side swap', async () => {
    const h = new FakeRoomHarness('KRAZ');
    const hostWs = h.connect();
    const guestWs = h.connect();

    // Host creates 1v1 room -> owns blue_south & blue_north
    await h.send(hostWs, {
      type: 'hello',
      clientId: 'p1',
      name: 'Mike',
      create: true,
      format: '1v1',
      theme: 'garage',
    });

    // Guest joins -> auto-assigned red_south & red_north
    await h.send(guestWs, {
      type: 'hello',
      clientId: 'p2',
      name: 'Dave',
    });

    const lobbyMsg = guestWs.last();
    expect(lobbyMsg?.type).toBe('state');
    if (lobbyMsg?.type !== 'state') throw new Error('expected state');
    expect(lobbyMsg.room.seats).toEqual({
      blue_south: 'p1',
      blue_north: 'p1',
      red_south: 'p2',
      red_north: 'p2',
    });

    // Host starts match
    await h.send(hostWs, { type: 'start_match' });
    const startMsg = hostWs.last();
    expect(startMsg?.type).toBe('state');
    if (startMsg?.type !== 'state') throw new Error('expected state');
    expect(startMsg.room.phase).toBe('playing');
    expect(startMsg.room.activeTeam).toBe('blue');
    expect(startMsg.room.activeSide).toBe('south');

    let seq = startMsg.room.turnSeq;

    // Unauthorized guest cannot complete Blue's throw
    await h.send(guestWs, {
      type: 'throw_complete',
      turnSeq: seq,
      scoredHole: 5,
      firstThrows: [5],
      secondThrows: [],
      settledWashers: [],
      wasCancel: false,
      onDeck: false,
    });
    expect(guestWs.last()?.type).toBe('error');

    // Host relays live throw launch & pose frame to Guest only
    await h.send(hostWs, {
      type: 'throw_launch',
      turnSeq: seq,
      washerId: '1-0',
      team: 'blue',
      side: 'south',
      turnHalf: 1,
      throwSlot: 0,
      input: { aimNormalized: 0, powerNormalized: 0.49, flatnessNormalized: 0, arc: 'mid' },
      startPos: [0.1, 1.0, 2.4],
      startQuat: [0, 0, 0, 1],
    });
    expect(guestWs.last()?.type).toBe('throw_launch');

    // Blue finishes 3 throws: [3, 5, 0]
    for (const [idx, hole] of ([3, 5, 0] as const).entries()) {
      const firstSoFar = ([3, 5, 0] as const).slice(0, idx + 1);
      await h.send(hostWs, {
        type: 'throw_complete',
        turnSeq: seq,
        scoredHole: hole,
        firstThrows: [...firstSoFar],
        secondThrows: [],
        settledWashers: [
          {
            id: `1-${idx}`,
            team: 'blue',
            turnHalf: 1,
            throwSlot: idx as 0 | 1 | 2,
            pos: [0, 0.04, -2.5],
            quat: [0, 0, 0, 1],
            hole,
          },
        ],
        wasCancel: false,
        onDeck: false,
      });
      const resolved = guestWs.last();
      expect(resolved?.type).toBe('throw_resolved');
      if (resolved?.type === 'throw_resolved') {
        seq = resolved.room.turnSeq;
      }
    }

    // Now it's Turn 2 (Red = p2)!
    const turn2State = guestWs.last();
    expect(turn2State?.type).toBe('throw_resolved');
    if (turn2State?.type !== 'throw_resolved') throw new Error('expected resolved');
    expect(turn2State.room.turnInHalf).toBe(2);
    expect(turn2State.room.activeTeam).toBe('red');

    // Red throws [3, 1, 0] -> Hole 3 cancels Blue's 3! Blue nets +5, Red nets +1!
    for (const [idx, hole] of ([3, 1, 0] as const).entries()) {
      const secondSoFar = ([3, 1, 0] as const).slice(0, idx + 1);
      await h.send(guestWs, {
        type: 'throw_complete',
        turnSeq: seq,
        scoredHole: hole,
        firstThrows: [3, 5, 0],
        secondThrows: [...secondSoFar],
        settledWashers: [],
        wasCancel: hole === 3,
        onDeck: false,
      });
      const resolved = hostWs.last();
      expect(resolved?.type).toBe('throw_resolved');
      if (resolved?.type === 'throw_resolved') {
        seq = resolved.room.turnSeq;
      }
    }

    const tallyEvt = hostWs.last();
    expect(tallyEvt?.type).toBe('throw_resolved');
    if (tallyEvt?.type !== 'throw_resolved') throw new Error('expected tally');
    expect(tallyEvt.room.phase).toBe('tally');
    expect(tallyEvt.room.scores).toEqual({ blue: 5, red: 1 });
    expect(tallyEvt.room.nextFirstTeamAfterTally).toBe('blue');

    // Both players click Ready -> room flips cleanly to North board!
    await h.send(hostWs, { type: 'tally_ready' });
    const waitMsg = hostWs.last();
    expect(waitMsg?.type === 'state' && waitMsg.room.phase).toBe('tally');

    await h.send(guestWs, { type: 'tally_ready' });
    const flipped = hostWs.last();
    expect(flipped?.type).toBe('state');
    if (flipped?.type !== 'state') throw new Error('expected state');
    expect(flipped.room.phase).toBe('playing');
    expect(flipped.room.activeSide).toBe('north');
    expect(flipped.room.activeTeam).toBe('blue');
    expect(flipped.room.firstThrows).toEqual([]);
  });

  it('supports 2v2 4-player seat assignment, Do-Re-Mi walk-off, emotes, and reconnects', async () => {
    const h = new FakeRoomHarness('CAVE');
    const [s1, s2, s3, s4] = [h.connect(), h.connect(), h.connect(), h.connect()];

    await h.send(s1, { type: 'hello', clientId: 'a', name: 'P1', create: true, format: '2v2' });
    await h.send(s2, { type: 'hello', clientId: 'b', name: 'P2' });
    await h.send(s3, { type: 'hello', clientId: 'c', name: 'P3' });
    await h.send(s4, { type: 'hello', clientId: 'd', name: 'P4' });

    const st = s4.last();
    expect(st?.type).toBe('state');
    if (st?.type !== 'state') throw new Error('expected state');
    expect(st.room.seats).toEqual({
      blue_south: 'a',
      red_south: 'b',
      blue_north: 'c',
      red_north: 'd',
    });

    // Emote broadcasts to everyone with sender team
    await h.send(s3, { type: 'emote', emoji: '🍺' });
    const em = s1.last();
    expect(em).toMatchObject({ type: 'emote', fromName: 'P3', team: 'blue', emoji: '🍺' });

    // Start match and simulate P1 hitting 1-3-5 Do-Re-Mi -> broadcasts celly!
    await h.send(s1, { type: 'start_match' });
    let seq = (s1.last() as Extract<ServerMessage, { type: 'state' }>).room.turnSeq;

    for (const [idx, hole] of ([1, 3, 5] as const).entries()) {
      await h.send(s1, {
        type: 'throw_complete',
        turnSeq: seq,
        scoredHole: hole,
        firstThrows: ([1, 3, 5] as const).slice(0, idx + 1),
        secondThrows: [],
        settledWashers: [],
        wasCancel: false,
        onDeck: false,
      });
      const res = s2.last() as Extract<ServerMessage, { type: 'throw_resolved' }>;
      seq = res.room.turnSeq;
      if (idx === 2) {
        expect(res.celly).toEqual({ team: 'blue', side: 'south', isCancel: false });
        expect(res.room.pendingDoReMiTeam).toBe('blue');
      }
    }

    // P2 disconnects & reconnects on a fresh socket -> keeps exact red_south seat!
    await h.disconnect(s2);
    const s2Rejoined = h.connect();
    await h.send(s2Rejoined, { type: 'hello', clientId: 'b', name: 'P2' });
    const rejoined = s2Rejoined.last();
    expect(rejoined?.type).toBe('state');
    if (rejoined?.type === 'state') {
      expect(rejoined.room.seats.red_south).toBe('b');
      expect(rejoined.room.players.b.connected).toBe(true);
      expect(rejoined.room.pendingDoReMiTeam).toBe('blue');
    }
  });

  it('preserves ?room=CODE invite path across the Man Cave password login gate', async () => {
    const env = {
      ASSETS: { fetch: async () => new Response('OK', { status: 200 }) },
    };

    const loginPage = await workerEntry.fetch(
      new Request('https://holyboard.workers.dev/?room=KRAZ', {
        headers: { Accept: 'text/html' },
      }),
      env,
    );
    expect(loginPage.status).toBe(401);
    const html = await loginPage.text();
    expect(html).toContain('value="/?room=KRAZ"');

    // Submit with a custom SITE_PASSWORD override to avoid hardcoding any password
    const form = new URLSearchParams({ password: 'test-override', next: '/?room=KRAZ' });
    const authRes = await workerEntry.fetch(
      new Request('https://holyboard.workers.dev/__auth', {
        method: 'POST',
        body: form,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      }),
      { ...env, SITE_PASSWORD: 'test-override' },
    );
    expect(authRes.status).toBe(303);
    expect(authRes.headers.get('Location')).toBe('/?room=KRAZ');
  });
});
