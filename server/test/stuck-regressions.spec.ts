import { applyAction, createInitialState } from '../src/game/state-machine';
import type { Card, GameState } from '../src/shared/types';

// Regressions for "table gets stuck" bugs: a seat whose turn it is but who
// cannot act, or a round that can never reach the dealer.

const c = (rank: Card['rank']): Card => ({ rank, suit: '♠' });
const deck = (...ranks: Card['rank'][]) => {
  const cards = ranks.map(c);
  return () => {
    const next = cards.shift();
    if (!next) throw new Error('test deck exhausted');
    return next;
  };
};
const filler = () => c('2');

function seated(n: number): GameState {
  const s = createInitialState('R', n);
  return { ...s, players: s.players.map((p) => ({ ...p, status: 'betting' as const })) };
}

/** Bet for every seat, deal from `draw`, and finish the dealing phase. */
function dealRound(s: GameState, draw: () => Card): GameState {
  if (s.phase === 'lobby') s = applyAction(s, { type: 'round:ready', seatId: '__server__' }, filler);
  for (const p of s.players) s = applyAction(s, { type: 'bet:place', seatId: p.id, amount: 10 }, filler);
  s = applyAction(s, { type: 'round:betDeadline', seatId: '__server__' }, draw);
  return applyAction(s, { type: 'round:dealingComplete', seatId: '__server__' }, filler);
}

describe('stale activeHandIndex across rounds', () => {
  it('first seat can act in the next round after busting', () => {
    let s = seated(1);
    const id = s.players[0].id;
    // Player 10,6 vs dealer upcard 9; hit K busts. Dealer hole 10.
    s = dealRound(s, deck('10', '6', '9'));
    s = applyAction(s, { type: 'hand:hit', seatId: id, handIndex: 0 }, deck('K', '10'));
    expect(s.phase).toBe('settled');

    s = applyAction(s, { type: 'round:advance', seatId: '__server__' }, filler);
    s = dealRound(s, deck('5', '6', '9'));
    expect(s.activeSeat).toBe(0);
    expect(s.players[0].activeHandIndex).toBe(0);
    expect(() => applyAction(s, { type: 'hand:stand', seatId: id, handIndex: 0 }, deck('10', '10'))).not.toThrow();
  });

  it('first seat can act in the next round after splitting', () => {
    let s = seated(1);
    const id = s.players[0].id;
    s = dealRound(s, deck('8', '8', '9'));
    s = applyAction(s, { type: 'hand:split', seatId: id, handIndex: 0 }, deck('10', '10'));
    s = applyAction(s, { type: 'hand:stand', seatId: id, handIndex: 0 }, filler);
    s = applyAction(s, { type: 'hand:stand', seatId: id, handIndex: 1 }, deck('10'));
    expect(s.phase).toBe('settled');

    s = applyAction(s, { type: 'round:advance', seatId: '__server__' }, filler);
    s = dealRound(s, deck('5', '6', '9'));
    expect(s.players[0].activeHandIndex).toBe(0);
  });

  it('hitting a single hand to bust does not push activeHandIndex out of range', () => {
    let s = seated(2);
    const a = s.players[0].id;
    s = dealRound(s, deck('10', '6', '5', '6', '9'));
    s = applyAction(s, { type: 'hand:hit', seatId: a, handIndex: 0 }, deck('K'));
    expect(s.players[0].activeHandIndex).toBe(0);
    expect(s.activeSeat).toBe(1);
  });
});

describe('seat:forfeit (player leaves mid-round)', () => {
  it('forfeiting the active seat passes the turn to the next player', () => {
    let s = seated(2);
    const a = s.players[0].id;
    s = dealRound(s, deck('10', '6', '5', '6', '9'));
    expect(s.activeSeat).toBe(0);
    s = applyAction(s, { type: 'seat:forfeit', seatId: a }, filler);
    expect(s.phase).toBe('player_turn');
    expect(s.activeSeat).toBe(1);
    expect(s.players[0].hands.every((h) => h.stood)).toBe(true);
  });

  it('forfeiting the last unfinished seat lets the dealer play and settle', () => {
    let s = seated(1);
    const a = s.players[0].id;
    s = dealRound(s, deck('10', '6', '9'));
    s = applyAction(s, { type: 'seat:forfeit', seatId: a }, deck('10'));
    expect(s.phase).toBe('settled');
  });

  it('forfeiting a non-active seat leaves the turn alone and is skipped later', () => {
    let s = seated(2);
    const [a, b] = s.players.map((p) => p.id);
    s = dealRound(s, deck('10', '6', '5', '6', '9'));
    s = applyAction(s, { type: 'seat:forfeit', seatId: b }, filler);
    expect(s.activeSeat).toBe(0);
    s = applyAction(s, { type: 'hand:stand', seatId: a, handIndex: 0 }, deck('10'));
    expect(s.phase).toBe('settled');
  });

  it('forfeit during dealing reaches the dealer once dealing completes', () => {
    let s = seated(1);
    const a = s.players[0].id;
    s = applyAction(s, { type: 'round:ready', seatId: '__server__' }, filler);
    s = applyAction(s, { type: 'bet:place', seatId: a, amount: 10 }, filler);
    s = applyAction(s, { type: 'round:betDeadline', seatId: '__server__' }, deck('10', '6', '9'));
    s = applyAction(s, { type: 'seat:forfeit', seatId: a }, filler);
    // Simulate leaveRoom emptying the seat before dealing finishes.
    s = { ...s, players: s.players.map((p) => ({ ...p, status: 'empty' as const })) };
    s = applyAction(s, { type: 'round:dealingComplete', seatId: '__server__' }, deck('10'));
    expect(s.phase).toBe('settled');
  });

  it('is rejected outside dealing / player_turn', () => {
    const s = seated(1);
    expect(() => applyAction(s, { type: 'seat:forfeit', seatId: s.players[0].id }, filler)).toThrow('INVALID_PHASE');
  });
});
