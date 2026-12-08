/**
 * StarHermit Chess — rules + server-script checks (dev only, not shipped).
 *
 * server.js is the authoritative game script: the platform runs it in a
 * sandbox, and the browser client loads the same file for move highlighting.
 * This test loads it the way the browser does — as a plain script with no
 * `require` in scope, so its optional local-static-server tail stays dormant —
 * and exercises the rules directly plus the `globalThis.game` entry points.
 *
 *   node tests/rules.mjs
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// eslint-disable-next-line no-new-func
new Function(await readFile(path.join(ROOT, 'server.js'), 'utf8'))();

const R = globalThis.chessRules;
const GAME = globalThis.game;

let failures = 0;
function check(name, fn) {
  try {
    fn();
    console.log('ok - ' + name);
  } catch (e) {
    failures++;
    console.log('FAIL - ' + name + '\n  ' + (e && e.message));
  }
}
function eq(actual, expected, what) {
  if (actual !== expected) {
    throw new Error(`${what || 'value'}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}
function ok(cond, what) { if (!cond) throw new Error(what || 'expected truthy'); }

const idx = (s) => '12345678'.indexOf(s[1]) * 8 + 'abcdefgh'.indexOf(s[0]);
const clone = (g) => JSON.parse(JSON.stringify(g));

/** A bare position: `map` is {'a1':'K', ...}; everything else is a clean slate. */
function stateFrom(map, turn) {
  const g = R.newGameState();
  const b = '.'.repeat(64).split('');
  for (const s of Object.keys(map)) b[idx(s)] = map[s];
  g.board = b.join('');
  g.turn = turn;
  g.castling = { K: false, Q: false, k: false, q: false };
  g.epSquare = -1;
  g.positionCounts = {};
  return g;
}

/** Play a list of coordinate moves, asserting each is accepted. */
function play(g, moves) {
  const sans = [];
  for (const mv of moves) {
    const res = R.makeMove(g, { from: mv.slice(0, 2), to: mv.slice(2, 4), promo: mv[4] }, 0);
    if (!res.ok) throw new Error(`${mv} rejected: ${res.error}`);
    sans.push(res.san);
    if (res.gameOver) return { sans, gameOver: res.gameOver };
  }
  return { sans, gameOver: null };
}

// ---------------------------------------------------------------- move generation
check('perft(1..3) from the opening position', () => {
  const perft = (g, depth) => {
    const moves = R.allLegalMoves(g);
    if (depth === 1) return moves.length;
    let n = 0;
    for (const m of moves) {
      const next = clone(g);
      const res = R.makeMove(next, {
        from: R.algebraic(m.from), to: R.algebraic(m.to), promo: m.promo || undefined,
      }, 0);
      if (!res.ok) throw new Error('legal move rejected by makeMove: ' + JSON.stringify(m));
      n += perft(next, depth - 1);
    }
    return n;
  };
  eq(perft(R.newGameState(), 1), 20, 'perft(1)');
  eq(perft(R.newGameState(), 2), 400, 'perft(2)');
  eq(perft(R.newGameState(), 3), 8902, 'perft(3)');
});

check('castling, en passant and promotion are playable and scored', () => {
  // 1.e4 d5 2.Nf3 dxe4 3.Ng5 Nf6 4.Bc4 e6 5.O-O — kingside castling
  const g = R.newGameState();
  const { sans } = play(g, ['e2e4', 'd7d5', 'g1f3', 'd5e4', 'f3g5', 'g8f6', 'f1c4', 'e7e6', 'e1g1']);
  eq(sans[3], 'dxe4', 'pawn capture SAN');
  eq(sans[8], 'O-O', 'castling SAN');
  eq(g.board[idx('g1')], 'K', 'king landed on g1');
  eq(g.board[idx('f1')], 'R', 'rook landed on f1');

  // en passant: black's double push is captured behind the target square
  const ep = stateFrom({ e1: 'K', e8: 'k', e5: 'P', d7: 'p' }, 'black');
  play(ep, ['d7d5']);
  eq(ep.epSquare, idx('d6'), 'en-passant target');
  const res = R.makeMove(ep, { from: 'e5', to: 'd6' }, 0);
  ok(res.ok, 'en passant should be legal: ' + res.error);
  eq(ep.board[idx('d5')], '.', 'captured pawn removed');
  eq(res.san, 'exd6', 'en passant SAN');

  // promotion requires a piece, and produces it
  const pr = stateFrom({ e1: 'K', e8: 'k', b7: 'P' }, 'white');
  eq(R.makeMove(clone(pr), { from: 'b7', to: 'b8' }, 0).error,
    'Promotion piece required (q, r, b or n).', 'missing promo piece');
  const pres = R.makeMove(pr, { from: 'b7', to: 'b8', promo: 'q' }, 0);
  ok(pres.ok, 'promotion should be legal');
  eq(pr.board[idx('b8')], 'Q', 'promoted piece');
  eq(pres.san, 'b8=Q+', 'promotion SAN');
});

check('Chess960 seeds generate all 960 mirrored positions with legal back ranks', () => {
  const ranks = new Set();
  for (let index = 0; index < 960; index++) {
    const g = R.newGameState(index);
    const white = g.board.slice(0, 8);
    const rook1 = white.indexOf('R'), rook2 = white.lastIndexOf('R');
    const king = white.indexOf('K');
    eq([...white].sort().join(''), 'BBKNNQRR', `pieces at ${index}`);
    eq(g.board.slice(56), white.toLowerCase(), `mirrored rank at ${index}`);
    ok(rook1 < king && king < rook2, `king between rooks at ${index}`);
    ok((white.indexOf('B') + white.lastIndexOf('B')) % 2 === 1, `opposite-color bishops at ${index}`);
    eq(g.castlingRooks.q, rook1 + 56, 'Black queen-side rook');
    eq(g.castlingRooks.K, rook2, 'White king-side rook');
    ranks.add(white);
  }
  eq(ranks.size, 960, 'distinct openings');
  eq(R.newGameState(518).board, R.START_BOARD, 'orthodox setup number');
  for (const invalid of [-1, 960, 1.1, '0', null, NaN]) eq(R.newGameState(invalid).variant, undefined, `invalid ${invalid}`);
});

function castle960(map, turn, right, square) {
  const g = stateFrom(map, turn);
  g.variant = 'chess960';
  g.castling[right] = true;
  g.castlingRooks = { K: -1, Q: -1, k: -1, q: -1, [right]: idx(square) };
  return g;
}

check('Chess960 castles by both pieces, transposition, king only, or rook only', () => {
  for (const [king, rook] of [['e1', 'h1'], ['f1', 'g1'], ['e1', 'f1'], ['g1', 'h1']]) {
    const g = castle960({ [king]: 'K', [rook]: 'R', a8: 'k' }, 'white', 'K', rook);
    const castle = R.legalMovesFrom(g, idx(king)).find(move => move.isCastle);
    eq(castle?.to, idx(rook), `protocol targets the rook in ${king}/${rook}`);
    eq(castle.castleKingTo, idx('g1'), 'king always lands on g1');
    eq(R.makeMove(g, { from: king, to: rook }, 100).san, 'O-O', `castle ${king}/${rook}`);
    eq(g.board.slice(0, 8), '.....RK.', 'two pieces end on f1/g1');
    eq(g.halfmoveClock, 1, 'own rook is not captured');
    eq(g.castling.K, false, 'cannot castle again');
    eq(g.moves[0].to, rook, 'log keeps the unambiguous rook target');
  }
  const black = castle960({ h1: 'K', d8: 'k', c8: 'r' }, 'black', 'q', 'c8');
  eq(R.makeMove(black, { from: 'd8', to: 'c8' }, 100).san, 'O-O-O', 'Black transposition');
  eq(black.board.slice(56), '..kr....', 'black queen-side board');
});

check('Chess960 protects king transit and destination and tracks designated rook rights', () => {
  const noCastle = (g, from, to) => eq(R.makeMove(g, { from, to }, 100).ok, false, 'castle was illegal');
  noCastle(castle960({ e1: 'K', h1: 'R', a8: 'k', e8: 'r' }, 'white', 'K', 'h1'), 'e1', 'h1');
  noCastle(castle960({ e1: 'K', h1: 'R', a8: 'k', f8: 'r' }, 'white', 'K', 'h1'), 'e1', 'h1');
  noCastle(castle960({ e1: 'K', h1: 'R', f1: 'N', a8: 'k' }, 'white', 'K', 'h1'), 'e1', 'h1');
  noCastle(castle960({ e1: 'K', b1: 'R', a1: 'r', h8: 'k' }, 'white', 'Q', 'b1'), 'e1', 'b1');
  const adjacent = castle960({ f1: 'K', h1: 'R', a8: 'k' }, 'white', 'K', 'h1');
  const step = R.makeMove(adjacent, { from: 'f1', to: 'g1' }, 100);
  eq(step.san, 'Kg1', 'an ordinary adjacent king move stays distinct');
  eq(adjacent.board[idx('h1')], 'R', 'the rook is still in place');
  const moved = castle960({ e1: 'K', f1: 'R', e8: 'k', a8: 'r' }, 'white', 'K', 'f1');
  play(moved, ['f1f2', 'e8e7', 'f2f1']);
  eq(moved.castling.K, false, 'moving the designated rook clears the right');
  const captured = castle960({ e1: 'K', g1: 'R', e8: 'k', g8: 'r' }, 'black', 'K', 'g1');
  eq(R.makeMove(captured, { from: 'g8', to: 'g1' }, 100).ok, true, 'the rook was captured');
  eq(captured.castling.K, false, 'capturing a designated rook clears the right');
});

check('Chess960 queue shares one host seed and offline practice keeps that seed on resume', () => {
  const humanPlayers = [{ id: 'a' }, { id: 'b' }];
  const ctx = { now: 1, random: 0.123, sessionId: 'match', players: humanPlayers, playerStates: {}, sessionState: null };
  const standard = GAME.createSession(ctx);
  const hosted = GAME.createSession({ ...ctx, matchmaking: { queue: 'chess960' } });
  eq(standard.sessionState.game.board, R.START_BOARD, 'ordinary game is unchanged');
  eq(hosted.sessionState.game.start960, 236, 'host-owned shared opening');
  eq(hosted.broadcast[0].data.start960, 236, 'clients receive the same opening');
  eq(hosted.broadcast[0].data.board, R.newGameState(236).board, 'board for both clients');

  const practiceCtx = { ...ctx, sessionId: 'practice', players: [{ id: 'a' }, { id: 'bot', ai: true }] };
  const offline = GAME.createSession({ ...practiceCtx, sessionState: { start960: 37 } });
  const turn = GAME.onPlayerMessage({ ...practiceCtx, sessionState: offline.sessionState, message: { from: 'a', data: { type: 'move', from: 'e2', to: 'e4' } } });
  ok(turn.ok, 'practice mover and bot both play');
  const resumed = GAME.createSession({ ...practiceCtx, random: 0.8, sessionState: { resumePractice: {
    humanWhite: true, start960: 37, moves: turn.sessionState.game.moves,
  } } });
  ok(resumed.ok, 'resumed');
  eq(resumed.sessionState.game.start960, 37, 'original opening is kept');
  eq(resumed.sessionState.game.board, turn.sessionState.game.board, 'same board after resume');
});

// ---------------------------------------------------------------- SAN
check('SAN disambiguates by file, by rank, and by both', () => {
  // two knights on different files reaching d2 -> file
  const byFile = stateFrom({ e1: 'K', e8: 'k', f3: 'N', b1: 'N' }, 'white');
  eq(R.makeMove(byFile, { from: 'f3', to: 'd2' }, 0).san, 'Nfd2', 'file hint');

  // two rooks on the same file reaching a3 -> rank
  const byRank = stateFrom({ e1: 'K', e8: 'k', a1: 'R', a5: 'R' }, 'white');
  eq(R.makeMove(byRank, { from: 'a1', to: 'a3' }, 0).san, 'R1a3', 'rank hint');

  // three queens reaching d3, one sharing the file and one the rank -> square
  const bySquare = stateFrom({ e1: 'K', e8: 'k', a3: 'Q', d6: 'Q', a6: 'Q' }, 'white');
  eq(R.makeMove(bySquare, { from: 'a6', to: 'd3' }, 0).san, 'Qa6d3', 'full-square hint');

  // an unambiguous move carries no hint at all
  const plain = stateFrom({ e1: 'K', e8: 'k', c3: 'N' }, 'white');
  eq(R.makeMove(plain, { from: 'c3', to: 'd5' }, 0).san, 'Nd5', 'no hint');
});

// ---------------------------------------------------------------- draws
check('threefold repetition counts the opening position', () => {
  // Two knight round-trips bring the start position back for the third time.
  const g = R.newGameState();
  const out = play(g, ['g1f3', 'g8f6', 'f3g1', 'f6g8', 'g1f3', 'g8f6', 'f3g1', 'f6g8']);
  ok(out.gameOver, 'the eighth ply should end the game');
  eq(out.gameOver.kind, 'draw', 'result kind');
  eq(out.gameOver.reason, 'threefold-repetition', 'result reason');
});

check('checkmate, stalemate and insufficient material are detected', () => {
  const mate = R.newGameState();
  const foolsMate = play(mate, ['f2f3', 'e7e5', 'g2g4', 'd8h4']);
  eq(foolsMate.gameOver && foolsMate.gameOver.reason, 'checkmate', 'fool\'s mate');
  eq(foolsMate.gameOver.kind, 'black', 'mate winner');
  eq(foolsMate.sans[3], 'Qh4#', 'mate SAN');

  // Ka6 covers a7/b7, the rook arriving on b1 covers b8: black is not in check
  // and has no move at all.
  const stale = stateFrom({ a8: 'k', a6: 'K', h1: 'R' }, 'white');
  const sres = R.makeMove(stale, { from: 'h1', to: 'b1' }, 0);
  eq(sres.gameOver && sres.gameOver.reason, 'stalemate', 'stalemate');

  const bare = stateFrom({ e1: 'K', e8: 'k', d5: 'N', e5: 'p' }, 'white');
  const bres = R.makeMove(bare, { from: 'd5', to: 'e7' }, 0);
  ok(!bres.gameOver, 'K+N vs K+P is still a game');
  const kn = stateFrom({ e1: 'K', e8: 'k', d5: 'N', c7: 'p' }, 'white');
  const kres = R.makeMove(kn, { from: 'd5', to: 'c7' }, 0);
  eq(kres.gameOver && kres.gameOver.reason, 'insufficient-material', 'K+N vs K');
});

// ---------------------------------------------------------------- entry points
check('a game hal ends still publishes ratings and records', () => {
  const human = 'human-1', hal = 'hal-1';
  // White (the human) hangs the queen on d1; black's only capture is mate.
  const g = stateFrom({ a1: 'K', a2: 'P', b2: 'P', d2: 'Q', h8: 'k', d8: 'r' }, 'white');
  const s = {
    white: human, black: hal, aiId: hal, game: g,
    createdAt: 0, deadline: 10, result: null, drawOfferBy: null,
  };
  const ctx = {
    now: 1, random: 0.5, sessionId: 'sess-1',
    players: [{ id: human }, { id: hal, ai: true }],
    sessionState: s,
    playerStates: {},
    message: { from: human, data: { type: 'move', from: 'd2', to: 'd1' } },
  };
  const out = GAME.onPlayerMessage(ctx);
  ok(out.ok, 'move should be accepted: ' + out.error);
  eq(s.game.moves.length, 2, 'hal replied');
  eq(s.game.moves[1].san, 'Rxd1#', 'hal mates');
  eq(out.result && out.result.kind, 'black', 'hal wins');
  ok(out.eloUpdates, 'eloUpdates must leave with the invocation');
  ok(out.playerStates && out.playerStates[human] && out.playerStates[hal],
    'both player documents must be persisted');
  ok(out.eloUpdates[hal] > 1200, 'hal gained rating');
  ok(out.eloUpdates[human] < 1200, 'the human lost rating');
  eq(out.playerStates[human].losses, 1, 'human loss recorded');
  eq(out.playerStates[hal].wins, 1, 'hal win recorded');
});

check('a practice win against hal posts to the practice-wins board', () => {
  const human = 'human-1', hal = 'hal-1';
  // White (the human) mates with Qd8#; the back rank is sealed by black's own pawns.
  const g = stateFrom({ a1: 'K', d1: 'Q', g8: 'k', f7: 'p', g7: 'p', h7: 'p' }, 'white');
  const mk = (data, practiceWins) => ({
    now: 1, random: 0.5, sessionId: 'sess-pw',
    players: [{ id: human }, { id: hal, ai: true }],
    sessionState: { white: human, black: hal, aiId: hal, game: JSON.parse(JSON.stringify(g)),
      createdAt: 0, deadline: 10, result: null, drawOfferBy: null },
    playerStates: practiceWins == null ? {} : { [human]: { elo: 1200, wins: 0, losses: 0, draws: 0,
      practiceWins, lastColorVs: {}, lastColorOrder: [], recentGames: [] } },
    message: { from: human, data },
  });
  const out = GAME.onPlayerMessage(mk({ type: 'move', from: 'd1', to: 'd8' }));
  eq(out.result && out.result.kind, 'white', 'the human mates');
  eq(out.scores['practice-wins'][human], 1, 'first practice win scores 1');
  eq(out.playerStates[human].practiceWins, 1, 'practice wins kept in the player doc');
  const again = GAME.onPlayerMessage(mk({ type: 'move', from: 'd1', to: 'd8' }, 4));
  eq(again.scores['practice-wins'][human], 5, 'the running total is posted');
  const lost = GAME.onPlayerMessage(mk({ type: 'resign' }));
  eq(Object.keys(lost.scores).length, 0, 'a loss posts nothing');
});

check('resignation, draw agreement and the move deadline end a game', () => {
  const a = 'p-a', b = 'p-b';
  const mk = (msgFrom, data, deadline = 5000) => ({
    now: 1000, random: 0.25, sessionId: 'sess-2',
    players: [{ id: a }, { id: b }],
    sessionState: {
      white: a, black: b, game: R.newGameState(),
      createdAt: 0, deadline, result: null, drawOfferBy: null,
    },
    playerStates: {},
    message: { from: msgFrom, data },
  });

  const resign = mk(a, { type: 'resign' });
  const rout = GAME.onPlayerMessage(resign);
  eq(rout.result.kind, 'black', 'resigning hands the win over');
  ok(rout.eloUpdates[b] > rout.eloUpdates[a], 'the winner rates above the loser');

  const offer = mk(a, { type: 'offer-draw' });
  ok(GAME.onPlayerMessage(offer).ok, 'draw offer accepted');
  eq(offer.sessionState.drawOfferBy, 'white', 'offer recorded');
  offer.message = { from: b, data: { type: 'accept-draw' } };
  const dout = GAME.onPlayerMessage(offer);
  eq(dout.result.kind, 'draw', 'draw agreed');
  eq(dout.result.reason, 'agreement', 'draw reason');

  // A player who is not in the session is refused outright.
  const stranger = mk('nobody', { type: 'resign' });
  eq(GAME.onPlayerMessage(stranger).ok, false, 'strangers cannot command');

  // Deadline passed with no move played at all: a draw, not a loss.
  const tick = mk(a, { type: 'sync' }, 500);
  const tout = GAME.onTick(tick);
  eq(tout.result.reason, 'timeout-no-moves', 'unplayed game times out as a draw');
  eq(tout.result.kind, 'draw', 'unplayed timeout kind');

  // Deadline passed after a move: the player on the clock loses.
  const late = mk(a, { type: 'sync' }, 500);
  play(late.sessionState.game, ['e2e4']);
  const lout = GAME.onTick(late);
  eq(lout.result.reason, 'timeout', 'timeout reason');
  eq(lout.result.kind, 'white', 'black was on the clock and lost');

  // Sessions pause while nobody is connected (no ticks): the first command
  // after the deadline — the sync on reconnect, or a late move — ends the game
  // on time before it is handled.
  eq(GAME.persistent, true, 'sessions are persistent');
  const resumed = mk(b, { type: 'sync' }, 500);
  play(resumed.sessionState.game, ['e2e4']);
  const sout = GAME.onPlayerMessage(resumed);
  eq(sout.result && sout.result.reason, 'timeout', 'the sync after a pause adjudicates the deadline');
  eq(sout.broadcast[0].data.type, 'game-over', 'everyone hears the game is over');
  const lateMove = mk(b, { type: 'move', from: 'e7', to: 'e5' }, 500);
  play(lateMove.sessionState.game, ['e2e4']);
  const mout = GAME.onPlayerMessage(lateMove);
  eq(mout.result && mout.result.kind, 'white', 'a move after the deadline loses on time instead');
  eq(lateMove.sessionState.game.moves.length, 1, 'and is not played');
});

check('a client cannot move out of turn or play an illegal move', () => {
  const a = 'p-a', b = 'p-b';
  const ctx = {
    now: 1, random: 0.5, sessionId: 'sess-3',
    players: [{ id: a }, { id: b }],
    sessionState: {
      white: a, black: b, game: R.newGameState(),
      createdAt: 0, deadline: 1e12, result: null, drawOfferBy: null,
    },
    playerStates: {},
    message: { from: b, data: { type: 'move', from: 'e7', to: 'e5' } },
  };
  eq(GAME.onPlayerMessage(ctx).error, 'Not your turn.', 'black cannot open');
  ctx.message = { from: a, data: { type: 'move', from: 'e2', to: 'e5' } };
  eq(GAME.onPlayerMessage(ctx).error, 'Illegal move.', 'three-square pawn push');
  ctx.message = { from: a, data: { type: 'move', from: 'zz', to: '99' } };
  eq(GAME.onPlayerMessage(ctx).error, 'Malformed square.', 'garbage squares');
  ctx.message = { from: a, data: { type: 'launch-nukes' } };
  eq(GAME.onPlayerMessage(ctx).ok, false, 'unknown commands are refused');
  eq(ctx.sessionState.game.moves.length, 0, 'nothing was recorded');
});

check('colours alternate between the same pair, and the manifest knobs are declared', () => {
  const a = 'p-a', b = 'p-b';
  const mk = (random) => ({
    now: 1, random, sessionId: 'sess-4',
    players: [{ id: a }, { id: b }],
    sessionState: null, playerStates: {},
  });
  const first = mk(0.1);
  const f = GAME.createSession(first);
  const firstWhite = f.sessionState.white;
  const second = mk(0.9);
  second.playerStates = f.playerStates;
  const s = GAME.createSession(second);
  ok(s.sessionState.white !== firstWhite, 'the second game swaps colours');
  const third = mk(0.9);
  third.playerStates = s.playerStates;
  eq(GAME.createSession(third).sessionState.white, firstWhite, 'and the third swaps back');

  eq(GAME.tickRateHz, 1, 'tick rate declared');
  eq(GAME.replays, true, 'replays requested');
  eq(GAME.createSession({ ...mk(0.5), players: [{ id: a }] }).ok, false, 'chess needs two players');
});

check('a kept practice game resumes only from a legal, unfinished move list', () => {
  const human = 'you', hal = 'hal';
  const mk = (resumePractice) => ({
    now: 1, random: 0.1, sessionId: 'practice',
    players: [{ id: human }, { id: hal, ai: true }],
    sessionState: resumePractice ? { resumePractice } : null,
    playerStates: {},
  });
  const mv = (m) => ({ from: m.slice(0, 2), to: m.slice(2, 4), promo: null });
  // Black (the human) to move after 1. e4 e5 2. Nf3: hal does not move on resume.
  const out = GAME.createSession(mk({ humanWhite: false, moves: ['e2e4', 'e7e5', 'g1f3'].map(mv) }));
  ok(out.ok, 'resumes: ' + out.error);
  eq(out.sessionState.black, human, 'the kept colour, not the random one');
  eq(out.sessionState.game.moves.length, 3, 'all moves replayed');
  eq(out.sessionState.game.turn, 'black', 'the human to move');
  const view = out.broadcast[out.broadcast.length - 1].data;
  eq(view.moves.length, 3, 'the state broadcast carries the moves');
  // White (the human) after 1. e4 e5: hal moves only when it is hal's turn.
  const w = GAME.createSession(mk({ humanWhite: true, moves: ['e2e4', 'e7e5'].map(mv) }));
  eq(w.sessionState.game.moves.length, 2, 'white to move: no hal reply');
  eq(GAME.createSession(mk({ humanWhite: true, moves: ['e2e5'].map(mv) })).ok, false, 'an illegal move is refused');
  const mate = ['f2f3', 'e7e5', 'g2g4', 'd8h4'].map(mv);
  eq(GAME.createSession(mk({ humanWhite: true, moves: mate })).ok, false, 'a finished game is refused');
  eq(GAME.createSession(mk({ humanWhite: true, moves: 'e2e4' })).ok, false, 'a malformed list is refused');
  ok(GAME.createSession(mk(null)).ok, 'no kept game: a new one');
});

check('achievements are granted by the script for what it refereed, never to hal', () => {
  const human = 'human-1', hal = 'hal-1', other = 'human-2';
  const declared = new Set(GAME.achievements.map((a) => a.key));
  // Mating hal: a win, a win against hal, a checkmate.
  const g = stateFrom({ a1: 'K', d1: 'Q', g8: 'k', f7: 'p', g7: 'p', h7: 'p' }, 'white');
  const mate = GAME.onPlayerMessage({
    now: 1, random: 0.5, sessionId: 'sess-a1',
    players: [{ id: human }, { id: hal, ai: true }],
    sessionState: { white: human, black: hal, aiId: hal, game: g, createdAt: 0, deadline: 10, result: null, drawOfferBy: null },
    playerStates: {},
    message: { from: human, data: { type: 'move', from: 'd1', to: 'd8' } },
  });
  const got = mate.achievements[human];
  for (const k of ['first-win', 'beat-hal', 'checkmate']) ok(got.includes(k), 'mating hal earns ' + k);
  ok(!mate.achievements[hal], 'hal earns nothing');
  for (const k of got) ok(declared.has(k), k + ' is declared');

  // Resignation between people: the winner's first win; the loser gets nothing.
  const res = GAME.onPlayerMessage({
    now: 1, random: 0.5, sessionId: 'sess-a2',
    players: [{ id: human }, { id: other }],
    sessionState: { white: human, black: other, game: R.newGameState(), createdAt: 0, deadline: 10, result: null, drawOfferBy: null },
    playerStates: {},
    message: { from: human, data: { type: 'resign' } },
  });
  ok(res.achievements[other].includes('first-win'), 'the winner of a resignation');
  ok(!res.achievements[human], 'the player who resigned earns nothing');

  // Promotion and en passant are granted on the move itself.
  const moveIn = (board, turn, data, setup) => {
    const st = stateFrom(board, turn);
    if (setup) setup(st);
    return GAME.onPlayerMessage({
      now: 1, random: 0.5, sessionId: 'sess-a3',
      players: [{ id: human }, { id: other }],
      sessionState: { white: human, black: other, game: st, createdAt: 0, deadline: 10, result: null, drawOfferBy: null },
      playerStates: {},
      message: { from: human, data },
    });
  };
  const promo = moveIn({ a1: 'K', h8: 'k', b7: 'P' }, 'white', { type: 'move', from: 'b7', to: 'b8', promo: 'q' });
  ok(promo.ok && promo.achievements[human].includes('promotion'), 'promoting earns promotion');
  const ep = moveIn({ a1: 'K', h8: 'k', e5: 'P', d5: 'p' }, 'white', { type: 'move', from: 'e5', to: 'd6' },
    (st) => { st.epSquare = idx('d6'); });
  ok(ep.ok, 'en passant played: ' + ep.error);
  ok(ep.achievements && ep.achievements[human].includes('en-passant'), 'capturing en passant earns en-passant');
  const quiet = moveIn({ a1: 'K', h8: 'k', e2: 'P' }, 'white', { type: 'move', from: 'e2', to: 'e4' });
  ok(!quiet.achievements, 'a quiet move earns nothing');
});

console.log(failures ? `\n${failures} check(s) FAILED` : '\nRULES PASS — all checks clean');
process.exit(failures ? 1 : 0);
