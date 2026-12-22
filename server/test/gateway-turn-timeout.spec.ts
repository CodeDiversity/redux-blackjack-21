import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { io, type Socket } from 'socket.io-client';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { GameState, LobbyState } from '../src/shared/types';

// Regressions for the table stalling in player_turn: an idle player, or the
// active player leaving, must not block the round forever.

async function listen<T = any>(socket: Socket, event: string, predicate?: (p: T) => boolean): Promise<T> {
  return new Promise<T>((resolve) => {
    const handler = (p: T) => { if (!predicate || predicate(p)) { socket.off(event, handler); resolve(p); } };
    socket.on(event, handler);
  });
}

describe('gateway player_turn liveness', () => {
  let app: INestApplication;
  let url: string;
  let dir: string;
  let config: Record<string, number>;
  let playerSeq = 100;

  const connect = async () => {
    const id = `00000000-0000-4000-8000-${String(playerSeq++).padStart(12, '0')}`;
    const s = io(url, { transports: ['websocket'], forceNew: true, auth: { playerId: id } });
    await new Promise<void>((r) => s.on('connect', () => r()));
    return s;
  };

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'bj21-turn-timeout-'));
    process.env.DB_PATH = join(dir, 'blackjack.db');
    jest.resetModules();
    // Mutate the same Config instance the freshly-required app will use.
    config = require('../src/config').Config;
    config.DEALING_DURATION_MS = 50;
    const { AppModule } = require('../src/app.module');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.listen(0);
    url = `http://localhost:${app.getHttpServer().address().port}`;
  });

  afterAll(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('auto-stands an idle player and settles the round', async () => {
    config.TURN_TIMEOUT_MS = 300;
    const host = await connect();
    const lobby = listen<LobbyState>(host, 'lobby:state');
    host.emit('room:create', { name: 'Idle' });
    await lobby;

    const turn = listen<GameState>(host, 'game:state', (s) => s.phase === 'player_turn');
    const settled = listen<GameState>(host, 'game:state', (s) => s.phase === 'settled');
    host.emit('round:ready');
    await listen<GameState>(host, 'game:state', (s) => s.phase === 'betting');
    host.emit('bet:place', { amount: 10 });

    const t = await turn;
    expect(t.phaseEndsAt).not.toBeNull();
    // Player never acts — the timer must move the round on.
    const done = await settled;
    expect(done.players.find((p) => p.status !== 'empty')!.hands[0].stood).toBe(true);
    host.disconnect();
  }, 10_000);

  it('passes the turn on when the active player leaves', async () => {
    config.TURN_TIMEOUT_MS = 60_000;  // make sure it's the leave, not the timer
    config.DISCONNECT_GRACE_MS = 200;
    const host = await connect();
    const guest = await connect();
    const lobby = listen<LobbyState>(host, 'lobby:state');
    const hostAck = await new Promise<{ seatId: string; roomId: string }>((r) => host.emit('room:create', { name: 'Leaver' }, r));
    const { roomId } = await lobby;
    const guestAck = await new Promise<{ seatId: string }>((r) => guest.emit('room:join', { roomId, name: 'Stayer' }, r));

    const turn = listen<GameState>(guest, 'game:state', (s) => s.phase === 'player_turn');
    host.emit('round:ready');
    await listen<GameState>(guest, 'game:state', (s) => s.phase === 'betting');
    host.emit('bet:place', { amount: 10 });
    guest.emit('bet:place', { amount: 10 });
    const t = await turn;
    expect(t.players[t.activeSeat!].id).toBe(hostAck.seatId);  // host is seat 0

    const guestIdx = t.players.findIndex((p) => p.id === guestAck.seatId);
    const moved = listen<GameState>(guest, 'game:state', (s) =>
      s.phase === 'settled' || (s.phase === 'player_turn' && s.activeSeat === guestIdx));
    host.disconnect();
    const after = await moved;
    if (after.phase === 'player_turn') expect(after.activeSeat).toBe(guestIdx);
    guest.disconnect();
  }, 10_000);
});
