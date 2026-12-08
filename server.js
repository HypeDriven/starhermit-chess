// =============================================================================
// starhermit-chess/server.js — the single authoritative game-server script for Chess.
//
// This file is uploaded to the starhermit platform as the game's server script
// and executed inside the platform's sandboxed GameScriptHost (Jint). It is the
// ONLY authority over game rules, results, colors and Elo. Clients send
// commands; nothing a client says is trusted until this script validates it,
// and only messages this script returns in `broadcast` are relayed to the
// other client.
//
// Host contract (see starhermit src/Platform.Application/Services/GameScript*):
// the host loads this file into a fresh, constrained JS engine per invocation
// (memory limit + statement/time limit are the platform's per-game budgets)
// and calls one of the functions on `globalThis.game`:
//
//   game.createSession(ctx)          -> called once when a session is created
//   game.onPlayerMessage(ctx)        -> a client sent a command (ctx.message)
//   game.onTick(ctx)                 -> periodic timer (move-timeout sweeps)
//
// It also reads `game.tickRateHz` at provision time to decide how often to call
// onTick. Declaring it is what keeps the move deadline prompt: a script that
// says nothing is ticked at the platform's slow 0.25 Hz default.
// `game.replays` is read at the same moment and is
// what makes the platform keep a finished session's state for the replay
// viewer; a script that says nothing gets no replays.
//
// ctx = {
//   now:          ms since epoch (host clock — scripts get no Date access)
//   random:       float in [0,1) supplied by the host per invocation
//   sessionId:    string
//   players:      [{ id, name }]                 // session participants
//   sessionState: object|null                    // this script's session doc
//   playerStates: { [playerId]: object|null }    // this script's per-player
//                                                // docs (Elo, history, pairing
//                                                // colors) — each capped by the
//                                                // per-player state budget
//   message:      { from, data } | undefined     // onPlayerMessage only
// }
//
// Every entry point returns:
// {
//   ok:            bool,
//   error:         string           (when !ok; sent only to the sender)
//   sessionState:  object           (replaces stored session state)
//   playerStates:  { id: object }   (replaces stored docs for these players)
//   broadcast:     [{ to: [ids]|'all', data }]   // validated relay messages
//   eloUpdates:    { id: number }   (host publishes to the game leaderboard)
//   result:        { kind:'white'|'black'|'draw', reason } (ends the session;
//                  host archives sessionState as the replay)
// }
// =============================================================================
'use strict';

// ---------------------------------------------------------------------------
// Tunables
// ---------------------------------------------------------------------------
var HOUR_MS = 60 * 60 * 1000;
var TIME_CONTROLS = {
  default: { moveMs: 24 * HOUR_MS },
  daily12: { moveMs: 12 * HOUR_MS },
  daily3: { moveMs: 72 * HOUR_MS },
  bullet: { bankMs: 60 * 1000, incrementMs: 0 },
  blitz: { bankMs: 3 * 60 * 1000, incrementMs: 2 * 1000 },
  rapid: { bankMs: 10 * 60 * 1000, incrementMs: 5 * 1000 },
  classical: { bankMs: 30 * 60 * 1000, incrementMs: 0 },
  chess960: { moveMs: 24 * HOUR_MS },
};
var MOVE_TIMEOUT_MS = TIME_CONTROLS.default.moveMs;
var CONDITIONAL_LIMIT = 8;
var ELO_K = 32;
var ELO_START = 1200;
var HISTORY_KEEP = 30;          // recent finished games kept per player (replays)
var PAIRINGS_KEEP = 200;        // remembered last-color-vs entries per player

// ---------------------------------------------------------------------------
// Chess engine — board is a 64-slot array, index = rank*8+file, rank 0 = White's
// back rank ("a1"=0). Pieces are single chars: PNBRQK white, pnbrqk black.
// ---------------------------------------------------------------------------

var START_BOARD =
  'RNBQKBNR' + 'PPPPPPPP' + '........' + '........' +
  '........' + '........' + 'pppppppp' + 'rnbqkbnr';

function isWhitePiece(p) { return p >= 'A' && p <= 'Z'; }
function pieceColor(p) { return p === '.' ? null : (isWhitePiece(p) ? 'white' : 'black'); }
function sq(file, rank) { return rank * 8 + file; }
function fileOf(i) { return i % 8; }
function rankOf(i) { return (i - i % 8) / 8; }
function onBoard(f, r) { return f >= 0 && f < 8 && r >= 0 && r < 8; }

function algebraic(i) {
  return 'abcdefgh'[fileOf(i)] + (rankOf(i) + 1);
}
function parseSquare(s) {
  if (typeof s !== 'string' || s.length !== 2) return -1;
  var f = 'abcdefgh'.indexOf(s[0]);
  var r = '12345678'.indexOf(s[1]);
  return (f < 0 || r < 0) ? -1 : sq(f, r);
}

// Scharnagl numbering: bishops on opposite colors, then queen, then one of
// ten knight pairs. The remaining three squares hold rook, king, rook.
function chess960Rank(index) {
  var rank = ['.', '.', '.', '.', '.', '.', '.', '.'];
  rank[(index % 4) * 2 + 1] = 'B';
  index = Math.floor(index / 4);
  rank[(index % 4) * 2] = 'B';
  index = Math.floor(index / 4);
  var free = rank.map(function (piece, file) { return piece === '.' ? file : -1; }).filter(function (file) { return file >= 0; });
  rank[free.splice(index % 6, 1)[0]] = 'Q';
  var pair = Math.floor(index / 6);
  var left = 0;
  while (pair >= 4 - left) { pair -= 4 - left; left++; }
  var right = left + pair + 1;
  rank[free[right]] = rank[free[left]] = 'N';
  free.splice(right, 1);
  free.splice(left, 1);
  rank[free[0]] = rank[free[2]] = 'R';
  rank[free[1]] = 'K';
  return rank.join('');
}

function validStart960(index) { return Number.isInteger(index) && index >= 0 && index < 960; }

function newGameState(start960) {
  var g = {
    board: START_BOARD,
    turn: 'white',
    // castling rights: K/Q = white king/queen side, k/q = black
    castling: { K: true, Q: true, k: true, q: true },
    epSquare: -1,          // en-passant target square, or -1
    halfmoveClock: 0,      // for the 50-move rule
    fullmove: 1,
    moves: [],             // [{from,to,promo,san,at}] — the replay record
    positionCounts: {},    // repetition detection: key -> count
    status: 'active',      // active | finished
  };
  if (validStart960(start960)) {
    var rank = chess960Rank(start960);
    var queenRook = rank.indexOf('R'), kingRook = rank.lastIndexOf('R');
    g.board = rank + START_BOARD.slice(8, 56) + rank.toLowerCase();
    g.start960 = start960;
    g.variant = 'chess960';
    g.castlingRooks = { K: kingRook, Q: queenRook, k: kingRook + 56, q: queenRook + 56 };
  }
  // The opening position is an occurrence like any other: without it, a line
  // that shuffles back to the start would need a fourth visit to draw.
  g.positionCounts[positionKey(g)] = 1;
  return g;
}

function boardSet(board, i, p) {
  return board.substring(0, i) + p + board.substring(i + 1);
}

// --- attack detection --------------------------------------------------------

var KNIGHT_DELTAS = [[1, 2], [2, 1], [2, -1], [1, -2], [-1, -2], [-2, -1], [-2, 1], [-1, 2]];
var KING_DELTAS = [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]];
var ROOK_DIRS = [[1, 0], [-1, 0], [0, 1], [0, -1]];
var BISHOP_DIRS = [[1, 1], [1, -1], [-1, 1], [-1, -1]];

// Is square i attacked by `byColor`?
function isAttacked(board, i, byColor) {
  var f = fileOf(i), r = rankOf(i), d, k, p;
  // pawns (they attack diagonally toward the enemy)
  var pr = byColor === 'white' ? r - 1 : r + 1;
  var pawn = byColor === 'white' ? 'P' : 'p';
  if (onBoard(f - 1, pr) && board[sq(f - 1, pr)] === pawn) return true;
  if (onBoard(f + 1, pr) && board[sq(f + 1, pr)] === pawn) return true;
  // knights
  var knight = byColor === 'white' ? 'N' : 'n';
  for (k = 0; k < 8; k++) {
    d = KNIGHT_DELTAS[k];
    if (onBoard(f + d[0], r + d[1]) && board[sq(f + d[0], r + d[1])] === knight) return true;
  }
  // king
  var king = byColor === 'white' ? 'K' : 'k';
  for (k = 0; k < 8; k++) {
    d = KING_DELTAS[k];
    if (onBoard(f + d[0], r + d[1]) && board[sq(f + d[0], r + d[1])] === king) return true;
  }
  // sliders
  var rook = byColor === 'white' ? 'R' : 'r';
  var bishop = byColor === 'white' ? 'B' : 'b';
  var queen = byColor === 'white' ? 'Q' : 'q';
  for (k = 0; k < 4; k++) {
    d = ROOK_DIRS[k];
    var ff = f + d[0], rr = r + d[1];
    while (onBoard(ff, rr)) {
      p = board[sq(ff, rr)];
      if (p !== '.') { if (p === rook || p === queen) return true; break; }
      ff += d[0]; rr += d[1];
    }
  }
  for (k = 0; k < 4; k++) {
    d = BISHOP_DIRS[k];
    var f2 = f + d[0], r2 = r + d[1];
    while (onBoard(f2, r2)) {
      p = board[sq(f2, r2)];
      if (p !== '.') { if (p === bishop || p === queen) return true; break; }
      f2 += d[0]; r2 += d[1];
    }
  }
  return false;
}

function findKing(board, color) {
  var king = color === 'white' ? 'K' : 'k';
  for (var i = 0; i < 64; i++) if (board[i] === king) return i;
  return -1;
}

function inCheck(board, color) {
  var ki = findKing(board, color);
  return ki >= 0 && isAttacked(board, ki, color === 'white' ? 'black' : 'white');
}

var STANDARD_ROOKS = { K: 7, Q: 0, k: 63, q: 56 };

function rookForCastling(g, color, side) {
  var key = color === 'white' ? side : side.toLowerCase();
  return (g.castlingRooks || STANDARD_ROOKS)[key];
}

function clearCastlePath(board, from, to) {
  for (var i = Math.min(from, to); i <= Math.max(from, to); i++) if (board[i] !== '.') return false;
  return true;
}

function castleMove(g, from, color, side) {
  var home = color === 'white' ? 0 : 7;
  var variant = g.variant === 'chess960';
  if (rankOf(from) !== home || (!variant && fileOf(from) !== 4)) return null;
  if (!g.castling[color === 'white' ? side : side.toLowerCase()]) return null;
  var rookFrom = rookForCastling(g, color, side), rook = color === 'white' ? 'R' : 'r';
  if (rankOf(rookFrom) !== home || g.board[rookFrom] !== rook || (side === 'K' ? rookFrom <= from : rookFrom >= from)) return null;
  var kingTo = sq(side === 'K' ? 6 : 2, home), rookTo = sq(side === 'K' ? 5 : 3, home);
  var noKing = boardSet(g.board, from, '.');
  var clear = boardSet(noKing, rookFrom, '.');
  if (!clearCastlePath(clear, from, kingTo) || !clearCastlePath(clear, rookFrom, rookTo)) return null;

  // Test the starting and transit squares with the king lifted. The final
  // position is checked with the rook deployed, including rook-only castling.
  var enemy = color === 'white' ? 'black' : 'white';
  if (isAttacked(noKing, from, enemy)) return null;
  var step = kingTo > from ? 1 : -1;
  for (var i = from + step; from !== kingTo && i !== kingTo; i += step) if (isAttacked(noKing, i, enemy)) return null;
  if (isAttacked(boardSet(clear, rookTo, rook), kingTo, enemy)) return null;

  // King-to-rook coordinates disambiguate an adjacent king move and represent
  // a castle in which the king already stands on its final square.
  return { from: from, to: variant ? rookFrom : kingTo, isCastle: side, castleKingTo: kingTo };
}

// --- pseudo-legal move generation -------------------------------------------

// Returns [{from,to,promo?,isEp?,isCastle?,is2?}] without self-check filtering.
function pseudoMovesFrom(g, from) {
  var board = g.board, piece = board[from];
  if (piece === '.') return [];
  var color = pieceColor(piece);
  var f = fileOf(from), r = rankOf(from);
  var out = [], k, d;

  function push(to, extra) {
    var m = { from: from, to: to };
    if (extra) for (var key in extra) m[key] = extra[key];
    // pawn promotion expansion happens in legalMovesFrom
    out.push(m);
  }
  function tryStep(ff, rr) {
    if (!onBoard(ff, rr)) return;
    var t = sq(ff, rr), tp = board[t];
    if (tp === '.' || pieceColor(tp) !== color) push(t);
  }
  function slide(dirs) {
    for (var k2 = 0; k2 < dirs.length; k2++) {
      var d2 = dirs[k2], ff = f + d2[0], rr = r + d2[1];
      while (onBoard(ff, rr)) {
        var t = sq(ff, rr), tp = board[t];
        if (tp === '.') push(t);
        else { if (pieceColor(tp) !== color) push(t); break; }
        ff += d2[0]; rr += d2[1];
      }
    }
  }

  var up = piece.toLowerCase();
  if (up === 'p') {
    var dir = color === 'white' ? 1 : -1;
    var startRank = color === 'white' ? 1 : 6;
    // forward
    if (onBoard(f, r + dir) && board[sq(f, r + dir)] === '.') {
      push(sq(f, r + dir));
      if (r === startRank && board[sq(f, r + 2 * dir)] === '.') push(sq(f, r + 2 * dir), { is2: true });
    }
    // captures
    for (k = -1; k <= 1; k += 2) {
      if (!onBoard(f + k, r + dir)) continue;
      var t = sq(f + k, r + dir), tp = board[t];
      if (tp !== '.' && pieceColor(tp) !== color) push(t);
      else if (t === g.epSquare && tp === '.') push(t, { isEp: true });
    }
  } else if (up === 'n') {
    for (k = 0; k < 8; k++) { d = KNIGHT_DELTAS[k]; tryStep(f + d[0], r + d[1]); }
  } else if (up === 'b') slide(BISHOP_DIRS);
  else if (up === 'r') slide(ROOK_DIRS);
  else if (up === 'q') slide(ROOK_DIRS.concat(BISHOP_DIRS));
  else if (up === 'k') {
    for (k = 0; k < 8; k++) { d = KING_DELTAS[k]; tryStep(f + d[0], r + d[1]); }
    var kingCastle = castleMove(g, from, color, 'K');
    var queenCastle = castleMove(g, from, color, 'Q');
    if (kingCastle) out.push(kingCastle);
    if (queenCastle) out.push(queenCastle);
  }
  return out;
}

// Apply a pseudo-legal move to a copy of the position; returns new {board, epSquare, castling}.
function applyMoveToBoard(g, m) {
  var board = g.board;
  var piece = board[m.from];
  var color = pieceColor(piece);
  var epSquare = -1;
  var castling = { K: g.castling.K, Q: g.castling.Q, k: g.castling.k, q: g.castling.q };

  board = boardSet(board, m.from, '.');
  if (m.isCastle) {
    var home = color === 'white' ? 0 : 7;
    board = boardSet(board, rookForCastling(g, color, m.isCastle), '.');
    board = boardSet(board, sq(m.isCastle === 'K' ? 5 : 3, home), color === 'white' ? 'R' : 'r');
    board = boardSet(board, m.castleKingTo, piece);
  } else {
    // En passant removes the pawn behind the target square.
    if (m.isEp) {
      var capRank = color === 'white' ? rankOf(m.to) - 1 : rankOf(m.to) + 1;
      board = boardSet(board, sq(fileOf(m.to), capRank), '.');
    }
    var landing = m.promo
      ? (color === 'white' ? m.promo.toUpperCase() : m.promo.toLowerCase())
      : piece;
    board = boardSet(board, m.to, landing);
  }
  if (m.is2) epSquare = color === 'white' ? m.from + 8 : m.from - 8;

  // castling-right bookkeeping
  var pl = piece.toLowerCase();
  if (pl === 'k') { if (color === 'white') { castling.K = castling.Q = false; } else { castling.k = castling.q = false; } }
  var rooks = g.castlingRooks || STANDARD_ROOKS;
  if (m.from === rooks.Q || m.to === rooks.Q) castling.Q = false;
  if (m.from === rooks.K || m.to === rooks.K) castling.K = false;
  if (m.from === rooks.q || m.to === rooks.q) castling.q = false;
  if (m.from === rooks.k || m.to === rooks.k) castling.k = false;

  return { board: board, epSquare: epSquare, castling: castling };
}

// Fully legal moves from a square (self-check filtered, promotions expanded).
function legalMovesFrom(g, from) {
  var piece = g.board[from];
  if (piece === '.' || pieceColor(piece) !== g.turn) return [];
  var pseudo = pseudoMovesFrom(g, from);
  var legal = [];
  for (var i = 0; i < pseudo.length; i++) {
    var m = pseudo[i];
    var next = applyMoveToBoard(g, m);
    if (inCheck(next.board, g.turn)) continue;
    // promotion expansion
    var isPromo = piece.toLowerCase() === 'p' &&
      (rankOf(m.to) === 7 || rankOf(m.to) === 0);
    if (isPromo) {
      var promos = ['q', 'r', 'b', 'n'];
      for (var k = 0; k < 4; k++) {
        var pm = { from: m.from, to: m.to, promo: promos[k] };
        if (m.isEp) pm.isEp = true;
        legal.push(pm);
      }
    } else legal.push(m);
  }
  return legal;
}

function allLegalMoves(g) {
  var out = [];
  for (var i = 0; i < 64; i++) {
    if (g.board[i] !== '.' && pieceColor(g.board[i]) === g.turn)
      out = out.concat(legalMovesFrom(g, i));
  }
  return out;
}

// Position key for threefold repetition (board + turn + castling + ep).
function positionKey(g) {
  if (g.castlingRooks) {
    var rookFiles = ['K', 'Q', 'k', 'q'].map(function (key) {
      return g.castling[key] ? g.castlingRooks[key] : '-';
    });
    return g.board + '|' + g.turn + '|' + rookFiles.join(',') + '|' + g.epSquare;
  }
  return g.board + '|' + g.turn + '|' +
    (g.castling.K ? 'K' : '') + (g.castling.Q ? 'Q' : '') +
    (g.castling.k ? 'k' : '') + (g.castling.q ? 'q' : '') + '|' + g.epSquare;
}

function insufficientMaterial(board) {
  // K vs K, K+B vs K, K+N vs K, K+B vs K+B with same-color bishops
  var minor = [], bishopsSquares = [];
  for (var i = 0; i < 64; i++) {
    var p = board[i];
    if (p === '.' || p.toLowerCase() === 'k') continue;
    var pl = p.toLowerCase();
    if (pl === 'q' || pl === 'r' || pl === 'p') return false;
    minor.push(pl);
    if (pl === 'b') bishopsSquares.push((fileOf(i) + rankOf(i)) % 2);
  }
  if (minor.length <= 1) return true;
  if (minor.length === 2 && bishopsSquares.length === 2 && bishopsSquares[0] === bishopsSquares[1]) return true;
  return false;
}

// SAN-ish notation for the replay record (disambiguation kept simple).
function sanFor(g, m, gaveCheck, wasMate) {
  var piece = g.board[m.from];
  var pl = piece.toLowerCase();
  var capture = g.board[m.to] !== '.' || m.isEp;
  var s;
  if (m.isCastle === 'K') s = 'O-O';
  else if (m.isCastle === 'Q') s = 'O-O-O';
  else {
    s = pl === 'p'
      ? (capture ? 'abcdefgh'[fileOf(m.from)] + 'x' : '')
      : piece.toUpperCase().replace('P', '') + (capture ? 'x' : '');
    if (pl !== 'p') {
      // SAN disambiguation: prefer the file, fall back to the rank when a rival
      // shares the file, and use the whole square when it shares both.
      var ambiguous = false, sharesFile = false, sharesRank = false;
      for (var i = 0; i < 64; i++) {
        if (i === m.from || g.board[i] !== piece) continue;
        var others = legalMovesFrom(g, i);
        for (var k = 0; k < others.length; k++) {
          if (others[k].to !== m.to) continue;
          ambiguous = true;
          if (fileOf(i) === fileOf(m.from)) sharesFile = true;
          if (rankOf(i) === rankOf(m.from)) sharesRank = true;
          break;
        }
      }
      if (ambiguous) {
        var fileCh = 'abcdefgh'[fileOf(m.from)], rankCh = String(rankOf(m.from) + 1);
        var hint = !sharesFile ? fileCh : (!sharesRank ? rankCh : fileCh + rankCh);
        s = s.substring(0, 1) + hint + s.substring(1);
      }
    }
    s += algebraic(m.to);
    if (m.promo) s += '=' + m.promo.toUpperCase();
  }
  if (wasMate) s += '#';
  else if (gaveCheck) s += '+';
  return s;
}

// Validate and apply a move request {from:'e2', to:'e4', promo?:'q'}.
// Returns {ok, error?, san?, gameOver?:{kind,reason}}. Mutates g.
function makeMove(g, req, now) {
  var from = parseSquare(req.from), to = parseSquare(req.to);
  if (from < 0 || to < 0) return { ok: false, error: 'Malformed square.' };
  var promo = null;
  if (req.promo != null) {
    if (['q', 'r', 'b', 'n'].indexOf(String(req.promo).toLowerCase()) < 0)
      return { ok: false, error: 'Invalid promotion piece.' };
    promo = String(req.promo).toLowerCase();
  }
  var candidates = legalMovesFrom(g, from);
  var m = null;
  for (var i = 0; i < candidates.length; i++) {
    var c = candidates[i];
    if (c.to === to && (c.promo || null) === promo) { m = c; break; }
  }
  if (!m) {
    // promotion move sent without promo piece
    for (i = 0; i < candidates.length; i++) {
      if (candidates[i].to === to && candidates[i].promo)
        return { ok: false, error: 'Promotion piece required (q, r, b or n).' };
    }
    return { ok: false, error: 'Illegal move.' };
  }

  var movedPiece = g.board[m.from];
  var wasCapture = !m.isCastle && (g.board[m.to] !== '.' || !!m.isEp);
  var next = applyMoveToBoard(g, m);
  var mover = g.turn;
  var opponent = mover === 'white' ? 'black' : 'white';

  // SAN must be computed against the pre-move position, but check/mate against
  // the post-move one — compute post-move facts first on a probe state.
  var probe = {
    board: next.board, turn: opponent, castling: next.castling,
    epSquare: next.epSquare, halfmoveClock: 0, fullmove: 1,
    variant: g.variant, castlingRooks: g.castlingRooks,
  };
  var gaveCheck = inCheck(next.board, opponent);
  var replyMoves = allLegalMoves(probe);
  var wasMate = gaveCheck && replyMoves.length === 0;
  var san = sanFor(g, m, gaveCheck, wasMate);

  g.board = next.board;
  g.castling = next.castling;
  g.epSquare = next.epSquare;
  g.turn = opponent;
  if (movedPiece.toLowerCase() === 'p' || wasCapture) g.halfmoveClock = 0;
  else g.halfmoveClock++;
  if (mover === 'black') g.fullmove++;
  g.moves.push({ from: req.from, to: req.to, promo: promo || undefined, san: san, at: now });

  var key = positionKey(g);
  g.positionCounts[key] = (g.positionCounts[key] || 0) + 1;

  if (wasMate) return { ok: true, san: san, gameOver: { kind: mover, reason: 'checkmate' } };
  if (replyMoves.length === 0) return { ok: true, san: san, gameOver: { kind: 'draw', reason: 'stalemate' } };
  if (g.positionCounts[key] >= 3) return { ok: true, san: san, gameOver: { kind: 'draw', reason: 'threefold-repetition' } };
  if (g.halfmoveClock >= 100) return { ok: true, san: san, gameOver: { kind: 'draw', reason: 'fifty-move-rule' } };
  if (insufficientMaterial(g.board)) return { ok: true, san: san, gameOver: { kind: 'draw', reason: 'insufficient-material' } };
  return { ok: true, san: san };
}

// ---------------------------------------------------------------------------
// Elo
// ---------------------------------------------------------------------------

function expectedScore(a, b) { return 1 / (1 + Math.pow(10, (b - a) / 400)); }

// result: 1 = a wins, 0 = b wins, 0.5 = draw. Returns [newA, newB].
function eloAfter(a, b, result) {
  var ea = expectedScore(a, b);
  return [
    Math.round(a + ELO_K * (result - ea)),
    Math.round(b + ELO_K * ((1 - result) - (1 - ea))),
  ];
}

// ---------------------------------------------------------------------------
// Per-player persistent doc (lives under the platform's per-player state
// budget — default 5 MB, platform-enforced). Everything here is script-owned.
// ---------------------------------------------------------------------------

function defaultPlayerDoc() {
  return {
    elo: ELO_START,
    wins: 0, losses: 0, draws: 0,
    practiceWins: 0,        // wins against hal — the practice-wins leaderboard
    // last color played against each opponent, for strict alternation
    lastColorVs: {},        // opponentId -> 'white' | 'black'
    lastColorOrder: [],     // LRU of opponentIds so the map stays bounded
    recentGames: [],        // finished games, newest first (replay index)
  };
}

function playerDoc(ctx, id) {
  if (!ctx.playerStates[id]) ctx.playerStates[id] = defaultPlayerDoc();
  return ctx.playerStates[id];
}

function rememberColor(doc, oppId, color) {
  if (!(oppId in doc.lastColorVs)) {
    doc.lastColorOrder.push(oppId);
    if (doc.lastColorOrder.length > PAIRINGS_KEEP) {
      var evict = doc.lastColorOrder.shift();
      delete doc.lastColorVs[evict];
    }
  }
  doc.lastColorVs[oppId] = color;
}

// ---------------------------------------------------------------------------
// Session lifecycle
// ---------------------------------------------------------------------------

function otherId(s, id) { return s.white === id ? s.black : s.white; }
function colorOf(s, id) { return s.white === id ? 'white' : (s.black === id ? 'black' : null); }

function timeControlKey(key) {
  return typeof key === 'string' && Object.prototype.hasOwnProperty.call(TIME_CONTROLS, key) ? key : 'default';
}

function initializeClock(s, key, now) {
  s.control = timeControlKey(key);
  var control = TIME_CONTROLS[s.control];
  if (control.bankMs) s.clock = { white: control.bankMs, black: control.bankMs, since: now };
  s.deadline = now + (control.bankMs || control.moveMs);
}

function advanceClock(s, mover, now) {
  var control = TIME_CONTROLS[timeControlKey(s.control)];
  if (s.clock) {
    s.clock[mover] = Math.max(0, s.clock[mover] - Math.max(0, now - s.clock.since)) + control.incrementMs;
    s.clock.since = now;
  }
  s.deadline = now + (s.clock ? s.clock[s.game.turn] : control.moveMs);
}

// Top-level `summary` is the one platform-readable window into session state
// (used for the "my games" list: whose move, deadline, move count).
function syncSummary(s) {
  s.summary = {
    turnPlayerId: s.game.status === 'active' ? (s.game.turn === 'white' ? s.white : s.black) : null,
    deadline: s.game.status === 'active' ? s.deadline : null,
    status: s.game.status,
    moveCount: s.game.moves.length,
  };
}

function publicSessionView(s, ctx) {
  var whiteElo = ctx ? playerDoc(ctx, s.white).elo : ELO_START;
  var blackElo = ctx ? playerDoc(ctx, s.black).elo : ELO_START;
  return {
    type: 'state',
    white: s.white, black: s.black,
    ratings: { white: whiteElo, black: blackElo },
    board: s.game.board, turn: s.game.turn,
    start960: validStart960(s.game.start960) ? s.game.start960 : null,
    // moves is snapshotted: an AI reply can mutate the game inside the same
    // invocation after this view was built for the human's own move message
    moves: s.game.moves.slice(),
    status: s.game.status,
    result: s.result || null,
    deadline: s.deadline,
    control: timeControlKey(s.control),
    clock: s.clock ? { white: s.clock.white, black: s.clock.black } : null,
    drawOfferBy: s.drawOfferBy || null,
    ai: s.aiId ? colorOf(s, s.aiId) : null,   // which color the AI plays, if any
    aiName: s.aiId ? (PRACTICE_BOTS[s.bot] || PRACTICE_BOTS.hal).name : null,
    bot: s.bot || null,
  };
}

// Ends the session: updates both player docs, produces eloUpdates + result.
// The AI has a normal per-game player document, so games against hal affect
// both players' ratings and records exactly like human-vs-human games.
// ---------------------------------------------------------------------------
// Achievements: declared on the game object (game.achievements) and granted
// only here, from what the script itself refereed. hal's seat earns nothing.
// ---------------------------------------------------------------------------

// What a finished game earns each human player: player id -> keys.
function gameAchievements(s, kind, reason, whiteDoc, blackDoc) {
  var out = {};
  [['white', s.white, whiteDoc], ['black', s.black, blackDoc]].forEach(function (seat) {
    var color = seat[0], id = seat[1], doc = seat[2];
    if (id === s.aiId) return;
    var keys = [];
    var won = kind === color;
    if (won) keys.push('first-win');
    if (won && s.aiId) keys.push('beat-hal');
    if (won && reason === 'checkmate') keys.push('checkmate');
    if (won && reason === 'checkmate' && s.game.moves.length <= 4) keys.push('fools-mate');
    if (doc.elo >= 1400) keys.push('rating-1400');
    if (doc.wins + doc.losses + doc.draws >= 10) keys.push('regular');
    var last3 = doc.recentGames.slice(0, 3);
    if (last3.length === 3 && last3.every(function (g) {
      return g.result === (g.white === id ? 'white' : 'black');
    })) keys.push('streak-3');
    if (keys.length) out[id] = keys;
  });
  return out;
}

// Adds `more` (player id -> keys) to a result's achievements.
function addAchievements(out, more) {
  if (!more) return out;
  for (var id in more) {
    if (!more[id] || !more[id].length) continue;
    out.achievements = out.achievements || {};
    out.achievements[id] = (out.achievements[id] || []).concat(more[id]);
  }
  return out;
}

function finishGame(ctx, s, kind, reason) {
  var whiteDoc = playerDoc(ctx, s.white);
  var blackDoc = playerDoc(ctx, s.black);

  var score = kind === 'white' ? 1 : (kind === 'black' ? 0 : 0.5);
  var next = eloAfter(whiteDoc.elo, blackDoc.elo, score);
  var eloBefore = { white: whiteDoc.elo, black: blackDoc.elo };
  whiteDoc.elo = next[0];
  blackDoc.elo = next[1];
  if (kind === 'white') { whiteDoc.wins++; blackDoc.losses++; }
  else if (kind === 'black') { blackDoc.wins++; whiteDoc.losses++; }
  else { whiteDoc.draws++; blackDoc.draws++; }

  if (s.clock) s.clock[s.game.turn] = Math.max(0, s.deadline - ctx.now);
  s.game.status = 'finished';
  delete s.conditionals;
  s.result = { kind: kind, reason: reason, at: ctx.now };

  var summary = {
    sessionId: ctx.sessionId,
    white: s.white, black: s.black,
    result: kind, reason: reason, at: ctx.now, control: timeControlKey(s.control),
    moveCount: s.game.moves.length,
    eloBefore: eloBefore,
    eloAfter: { white: whiteDoc.elo, black: blackDoc.elo },
  };
  whiteDoc.recentGames.unshift(summary);
  blackDoc.recentGames.unshift(summary);
  if (whiteDoc.recentGames.length > HISTORY_KEEP) whiteDoc.recentGames.length = HISTORY_KEEP;
  if (blackDoc.recentGames.length > HISTORY_KEEP) blackDoc.recentGames.length = HISTORY_KEEP;

  var updates = {};
  updates[s.white] = whiteDoc;
  updates[s.black] = blackDoc;
  var elo = {};
  elo[s.white] = whiteDoc.elo;
  elo[s.black] = blackDoc.elo;

  var eloBeforeById = {};
  eloBeforeById[s.white] = eloBefore.white;
  eloBeforeById[s.black] = eloBefore.black;

  syncSummary(s);

  // A practice win against hal counts on the game's own practice-wins board
  // (leaderboards.json): the human's running total of wins against hal.
  var scores = null;
  if (s.aiId && kind !== 'draw') {
    var winnerId = kind === 'white' ? s.white : s.black;
    if (winnerId !== s.aiId) {
      var wDoc = winnerId === s.white ? whiteDoc : blackDoc;
      wDoc.practiceWins = (wDoc.practiceWins || 0) + 1;
      scores = { 'practice-wins': {} };
      scores['practice-wins'][winnerId] = wDoc.practiceWins;
    }
  }

  return {
    playerStates: updates,
    eloUpdates: elo,
    scores: scores,
    achievements: gameAchievements(s, kind, reason, whiteDoc, blackDoc),
    // Persisted as the session's result record and surfaced in replay listings —
    // rich enough for a client to show "who won, why, and the rating change".
    result: {
      kind: kind, reason: reason, at: ctx.now, control: timeControlKey(s.control),
      white: s.white, black: s.black,
      moveCount: s.game.moves.length,
      eloBefore: eloBeforeById,
      eloAfter: elo,
    },
  };
}

// ---------------------------------------------------------------------------
// Greedy AI (practice sessions). The platform flags the AI seat with ai:true
// in createSession; this script then plays that seat itself. Pure material
// greed: take the most valuable capture/promotion available, otherwise any
// move, with tie-breaks derived from the host-supplied random.
// ---------------------------------------------------------------------------
var PIECE_VALUE = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };
var PRACTICE_BOTS = {
  hal: { name: 'hal', style: 'greedy' },
  rook: { name: 'Rook', style: 'attack', depth: 3, nodes: 460 },
  sage: { name: 'Sage', style: 'position', depth: 3, nodes: 540 },
  ward: { name: 'Ward', style: 'guard', depth: 3, nodes: 500 },
};

function positionValue(g, style) {
  var score = 0;
  var whiteKing = g.board.indexOf('K'), blackKing = g.board.indexOf('k');
  for (var i = 0; i < 64; i++) {
    var piece = g.board[i];
    if (piece === '.') continue;
    var white = isWhitePiece(piece), kind = piece.toLowerCase();
    var rank = white ? rankOf(i) : 7 - rankOf(i);
    var center = 7 - Math.abs(fileOf(i) - 3.5) - Math.abs(rank - 3.5);
    var square = kind === 'p' ? rank * 7 + center * 2
      : (kind === 'n' || kind === 'b') ? center * 8
      : kind === 'k' && rank === 0 && (fileOf(i) === 6 || fileOf(i) === 2) ? 20 : 0;
    if (style === 'attack' && kind !== 'k' && kind !== 'p') {
      var enemyKing = white ? blackKing : whiteKing;
      square += 4 * (14 - Math.abs(fileOf(i) - fileOf(enemyKing)) - Math.abs(rankOf(i) - rankOf(enemyKing)));
    } else if (style === 'position' && kind !== 'k') {
      square += center * 4;
    } else if (style === 'guard') {
      var king = white ? whiteKing : blackKing;
      if (kind === 'p' && Math.abs(fileOf(i) - fileOf(king)) <= 1 && rankOf(i) === rankOf(king) + (white ? 1 : -1)) square += 20;
      if (kind === 'k' && rank === 0 && (fileOf(i) === 6 || fileOf(i) === 2)) square += 38;
    }
    score += (white ? 1 : -1) * (PIECE_VALUE[kind] * 100 + square);
  }
  return g.turn === 'white' ? score : -score;
}

function afterSearchMove(g, move) {
  var next = applyMoveToBoard(g, move);
  next.turn = g.turn === 'white' ? 'black' : 'white';
  next.variant = g.variant;
  next.castlingRooks = g.castlingRooks;
  return next;
}

function movePriority(g, move) {
  var target = move.isCastle ? '.' : g.board[move.to].toLowerCase();
  var capture = move.isEp ? 1 : (PIECE_VALUE[target] || 0);
  return capture * 30 - (capture ? PIECE_VALUE[g.board[move.from].toLowerCase()] : 0)
    + (move.promo ? PIECE_VALUE[move.promo] * 12 : 0) + (move.isCastle ? 4 : 0);
}

// Compare the played move with every legal alternative at the deepest fully
// searched depth. An interrupted iteration leaves the last complete scores.
function analysePosition(g, requested, maxDepth, nodeLimit, style) {
  var root = allLegalMoves(g);
  if (!root.length) return null;
  var played = requested && root.find(function (m) {
    return m.from === parseSquare(requested.from) && m.to === parseSquare(requested.to)
      && (m.promo || null) === (requested.promo || null);
  });
  var budget = nodeLimit;
  function search(state, depth, ply, alpha, beta, principal) {
    if (--budget < 0) return 0;
    // Offline opponents must answer within the local authority's fuel limit.
    // The review path still checks every leaf for exact terminal positions.
    if (style && depth === 0 && !inCheck(state.board, state.turn)) {
      return insufficientMaterial(state.board) ? 0 : positionValue(state, style);
    }
    var replies = allLegalMoves(state);
    if (!replies.length) return inCheck(state.board, state.turn) ? -30000 + ply : 0;
    if (insufficientMaterial(state.board)) return 0;
    if (depth === 0) return positionValue(state, style);
    replies.sort(function (a, b) { return movePriority(state, b) - movePriority(state, a); });
    for (var i = 0; i < replies.length; i++) {
      var score = -search(afterSearchMove(state, replies[i]), depth - 1, ply + 1, -beta, -alpha);
      if (budget < 0) return 0;
      if (score >= beta) return score;
      if (score > alpha) {
        alpha = score;
        if (principal) principal.move = replies[i];
      }
    }
    return alpha;
  }

  var completed = null, playedReply = null;
  for (var depth = 1; depth <= maxDepth; depth++) {
    var scores = [], bestScore = -Infinity;
    for (var i = 0; i < root.length && budget >= 0; i++) {
      // Record the reply to the attempted move from the same search that
      // scored it. The analysis budget stays the same.
      var principal = root[i] === played ? { move: null } : null;
      var score = -search(afterSearchMove(g, root[i]), depth - 1, 1, -Infinity, style ? -bestScore : Infinity, principal);
      scores.push({ move: root[i], score: score, reply: principal && principal.move });
      bestScore = Math.max(score, bestScore);
    }
    if (budget < 0) break;
    scores.sort(function (a, b) { return b.score - a.score || (style ? 0 : movePriority(g, b.move) - movePriority(g, a.move)); });
    root = scores.map(function (item) { return item.move; });
    var actual = played && scores.find(function (item) { return item.move === played; });
    playedReply = actual ? actual.reply : null;
    completed = { best: scores[0].move, score: scores[0].score, playedScore: actual ? actual.score : null, depth: depth };
  }
  if (completed) {
    completed.playedReply = null;
    if (playedReply) {
      var afterPlayed = afterSearchMove(g, played);
      var afterReply = afterSearchMove(afterPlayed, playedReply);
      var check = inCheck(afterReply.board, afterReply.turn);
      completed.playedReply = sanFor(afterPlayed, playedReply, check, check && !allLegalMoves(afterReply).length);
    }
  }
  return completed;
}

function greedyPick(g, seed) {
  var moves = allLegalMoves(g);
  if (!moves.length) return null;
  // tiny LCG so the single host random float yields a whole tie-break sequence
  var state = (Math.floor(seed * 2147483645) % 2147483646) + 1;
  function rnd() { state = (state * 48271) % 2147483647; return state / 2147483647; }
  var best = null, bestScore = -1, ties = 0;
  for (var i = 0; i < moves.length; i++) {
    var m = moves[i], score = 0;
    var target = g.board[m.to];
    if (!m.isCastle && target !== '.') score += PIECE_VALUE[target.toLowerCase()] || 0;
    if (m.isEp) score += 1;
    if (m.promo) score += (PIECE_VALUE[m.promo] || 0) - 1;
    if (score > bestScore) { bestScore = score; best = m; ties = 1; }
    else if (score === bestScore) { ties++; if (rnd() < 1 / ties) best = m; }
  }
  return best;
}

// The offline client has time to search several plies. The local authority
// still checks the proposed move, and hosted sessions never use this path.
function styledPracticeMove(g, key) {
  var bot = PRACTICE_BOTS[key];
  if (!bot || !bot.depth) return null;
  var result = analysePosition(g, null, bot.depth, bot.nodes, bot.style);
  return result ? result.best : greedyPick(g, 0.5);
}

// While the AI seat is to move in an active game, play one greedy
// move: mutates s and appends to `out` exactly like a player's move would.
function aiReply(ctx, s, out) {
  if (!s.aiId || s.bot || s.game.status !== 'active') return;
  var aiColor = colorOf(s, s.aiId);
  if (s.game.turn !== aiColor) return;
  var m = greedyPick(s.game, ctx.random);
  if (!m) return;
  var req = { from: algebraic(m.from), to: algebraic(m.to), promo: m.promo || null };
  var res = makeMove(s.game, req, ctx.now);
  if (!res.ok) return; // unreachable for a legal move; worst case the human wins on time
  s.drawOfferBy = null;
  s.deadline = ctx.now + MOVE_TIMEOUT_MS;
  syncSummary(s);
  out.broadcast.push({
    to: 'all',
    data: { type: 'moved', by: aiColor, san: res.san, from: req.from, to: req.to, promo: req.promo, view: publicSessionView(s, ctx) },
  });
  if (res.gameOver) {
    var fin = finishGame(ctx, s, res.gameOver.kind, res.gameOver.reason);
    // Ratings and records only persist if they leave with the invocation: a game
    // hal ends (mate, stalemate, a drawn ending) must publish them just as a
    // human-ended one does. Merge rather than replace — createSession already
    // put both practice docs in `out`.
    out.playerStates = out.playerStates || {};
    for (var pid in fin.playerStates) out.playerStates[pid] = fin.playerStates[pid];
    out.eloUpdates = fin.eloUpdates;
    if (fin.scores) out.scores = fin.scores;
    addAchievements(out, fin.achievements);
    out.result = fin.result;
    out.broadcast.push({ to: 'all', data: { type: 'game-over', result: s.result, view: publicSessionView(s, ctx) } });
  }
}

function conditionalMessage(s, id) {
  var saved = s.conditionals && s.conditionals[colorOf(s, id)];
  return {
    to: [id],
    data: { type: 'conditionals', ply: s.game.moves.length, lines: saved ? saved.lines.slice() : [] },
  };
}

function conditionalMove(request) {
  if (!request || parseSquare(request.from) < 0 || parseSquare(request.to) < 0) return null;
  var promo = request.promo == null ? null : request.promo;
  if (promo !== null && ['q', 'r', 'n', 'b'].indexOf(promo) < 0) return null;
  return { from: request.from, to: request.to, promo: promo };
}

function sameMove(a, b) {
  return a.from === b.from && a.to === b.to && (a.promo || null) === (b.promo || null);
}

function saveConditional(ctx, s, id, color, data) {
  if (s.aiId || s.clock || s.game.turn === color || data.ply !== s.game.moves.length)
    return { ok: false, error: 'Conditional replies are only available while waiting in a Daily game.' };
  var expect = conditionalMove(data.expect);
  var reply = conditionalMove(data.reply);
  if (!expect || !reply) return { ok: false, error: 'Invalid conditional reply.' };
  var probe = Object.assign({}, s.game, { moves: [], positionCounts: Object.assign({}, s.game.positionCounts) });
  var imagined = makeMove(probe, expect, ctx.now);
  if (!imagined.ok || imagined.gameOver || !makeMove(probe, reply, ctx.now).ok)
    return { ok: false, error: 'Invalid conditional reply.' };
  s.conditionals = s.conditionals || {};
  var saved = s.conditionals[color];
  if (!saved || saved.ply !== data.ply) saved = { ply: data.ply, lines: [] };
  var index = saved.lines.findIndex(function (line) { return sameMove(line.expect, expect); });
  if (index < 0 && saved.lines.length >= CONDITIONAL_LIMIT)
    return { ok: false, error: 'You can save up to eight conditional replies.' };
  saved.lines[index < 0 ? saved.lines.length : index] = { expect: expect, reply: reply };
  s.conditionals[color] = saved;
  return { ok: true, sessionState: s, broadcast: [conditionalMessage(s, id)] };
}

function playSessionMove(ctx, s, out, id, color, request) {
  var epTo = parseSquare(request.to);
  var wasEp = legalMovesFrom(s.game, parseSquare(request.from)).some(function (c) { return c.to === epTo && c.isEp; });
  var res = makeMove(s.game, request, ctx.now);
  if (!res.ok) return res;
  s.drawOfferBy = null;
  advanceClock(s, color, ctx.now);
  syncSummary(s);
  out.broadcast.push({
    to: 'all',
    data: { type: 'moved', by: color, san: res.san, from: request.from, to: request.to, promo: request.promo || null, view: publicSessionView(s, ctx) },
  });
  var moveKeys = [];
  if (res.san.indexOf('=') >= 0) moveKeys.push('promotion');
  if (wasEp) moveKeys.push('en-passant');
  if (moveKeys.length) { var mk = {}; mk[id] = moveKeys; addAchievements(out, mk); }
  if (res.gameOver) {
    var fin = finishGame(ctx, s, res.gameOver.kind, res.gameOver.reason);
    out.playerStates = fin.playerStates;
    out.eloUpdates = fin.eloUpdates;
    if (fin.scores) out.scores = fin.scores;
    addAchievements(out, fin.achievements);
    out.result = fin.result;
    out.broadcast.push({ to: 'all', data: { type: 'game-over', result: s.result, view: publicSessionView(s, ctx) } });
  }
  return res;
}

function applyConditional(ctx, s, out, id, ply) {
  var color = s.game.turn;
  var saved = s.conditionals && s.conditionals[color];
  if (!saved) return;
  delete s.conditionals[color];
  if (saved.ply === ply) {
    var actual = s.game.moves[s.game.moves.length - 1];
    var branch = saved.lines.find(function (line) { return sameMove(line.expect, actual); });
    if (branch) playSessionMove(ctx, s, out, id, color, branch.reply);
  }
  out.broadcast.push(conditionalMessage(s, id));
}

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------

// The move deadline has passed: the player to move loses on time (a draw when
// no move was ever made). Null while the clock is still running.
function timeoutResult(ctx, s) {
  if (!s || s.game.status !== 'active' || ctx.now < s.deadline) return null;
  var fin;
  if (s.game.moves.length === 0 && !s.clock) {
    fin = finishGame(ctx, s, 'draw', 'timeout-no-moves');
  } else {
    var winner = s.game.turn === 'white' ? 'black' : 'white';
    fin = finishGame(ctx, s, winner, 'timeout');
  }
  return addAchievements({
    ok: true, sessionState: s,
    playerStates: fin.playerStates, eloUpdates: fin.eloUpdates, result: fin.result,
    scores: fin.scores || {},
    broadcast: [{ to: 'all', data: { type: 'game-over', result: s.result, view: publicSessionView(s, ctx) } }],
  }, fin.achievements);
}

// Four-seat event rooms use one authoritative session for their separate boards.
var CHESS_EVENT_MODES = ['swiss', 'arena', 'simul'];
var ARENA_MS = 12 * 60 * 1000;
var EVENT_BOARD_LIMIT = 48;

function chessEventMode(ctx) {
  var mode = ctx.room && ctx.room.metadata && ctx.room.metadata.chessEvent;
  return CHESS_EVENT_MODES.indexOf(mode) < 0 ? null : mode;
}

function chessEventStanding(s) {
  return s.entrants.map(function (entry) {
    var tie = entry.opponents.reduce(function (total, id) { return total + s.entrants.find(function (opp) { return opp.id === id; }).points; }, 0);
    return { id: entry.id, name: entry.name, points: entry.points, played: entry.opponents.length, tie: tie };
  }).sort(function (a, b) {
    return b.points - a.points || (s.mode === 'swiss' ? b.tie - a.tie : b.played - a.played) || a.id.localeCompare(b.id);
  });
}

function chessEventPair(entrants) {
  // The pool is at most eight seats. Search all pairings so an avoidable
  // rematch does not happen just because the top two players already met.
  if (!entrants.length) return { penalty: 0, pairs: [] };
  var first = entrants[0];
  var best = null;
  for (var i = 1; i < entrants.length; i++) {
    var other = entrants[i];
    var rest = entrants.slice(1, i).concat(entrants.slice(i + 1));
    var result = chessEventPair(rest);
    var repeats = first.opponents.filter(function (id) { return id === other.id; }).length;
    var penalty = result.penalty + 10000 * repeats + 100 * Math.abs(first.points - other.points) + i;
    if (!best || penalty < best.penalty) best = { penalty: penalty, pairs: [[first, other]].concat(result.pairs) };
  }
  return best;
}

function chessEventStartBoard(s, a, b, now) {
  var aWhite = s.mode === 'simul' || a.balance < b.balance || (a.balance === b.balance && s.boards.length % 2 === 0);
  a.balance += aWhite ? 1 : -1;
  b.balance += aWhite ? -1 : 1;
  a.waiting = false;
  b.waiting = false;
  var board = {
    id: s.boards.length + 1, round: s.round,
    white: aWhite ? a.id : b.id, black: aWhite ? b.id : a.id,
    game: newGameState(), result: null,
  };
  initializeClock(board, s.mode === 'simul' ? 'rapid' : 'blitz', now);
  s.boards.push(board);
}

function chessEventPairRound(s, now) {
  var pool = chessEventStanding(s).map(function (row) { return s.entrants.find(function (entry) { return entry.id === row.id; }); })
    .filter(function (entry) { return !entry.withdrawn; });
  if (s.mode === 'arena') pool = pool.filter(function (entry) { return entry.waiting; });
  if (pool.length % 2) {
    if (s.mode === 'swiss') {
      var index = pool.length - 1;
      while (index > 0 && pool[index].bye) index--;
      var bye = pool.splice(index, 1)[0];
      bye.points += 1;
      bye.bye = true;
      bye.byeRound = s.round;
    } else {
      var latest = pool.reduce(function (index, entry, i) { return entry.queuedAt >= pool[index].queuedAt ? i : index; }, 0);
      pool.splice(latest, 1);
    }
  }
  var matches = chessEventPair(pool).pairs;
  var before = s.boards.length;
  for (var i = 0; i < matches.length && s.boards.length < EVENT_BOARD_LIMIT; i++) {
    chessEventStartBoard(s, matches[i][0], matches[i][1], now);
  }
  return s.boards.length > before;
}

function chessEventSyncSummary(s) {
  var active = s.boards.filter(function (board) { return !board.result; }).sort(function (a, b) { return a.deadline - b.deadline; })[0];
  s.summary = {
    turnPlayerId: active ? active[active.game.turn] : null,
    deadline: active ? active.deadline : null,
    status: s.ended ? 'finished' : 'active',
    moveCount: s.boards.reduce(function (count, board) { return count + board.game.moves.length; }, 0),
  };
}

function chessEventView(s, id) {
  return {
    type: 'event-state', mode: s.mode, round: s.round, rounds: s.rounds,
    endAt: s.endAt, ended: s.ended,
    waiting: s.entrants.find(function (entry) { return entry.id === id; }).waiting,
    byeRound: s.entrants.find(function (entry) { return entry.id === id; }).byeRound || null,
    standings: chessEventStanding(s),
    boards: s.boards.filter(function (board) { return colorOf(board, id); }).map(function (board) {
      return {
        id: board.id, round: board.round, white: board.white, black: board.black,
        turn: board.game.turn, moves: board.game.moves.slice(), result: board.result, control: board.control,
        deadline: board.deadline, clock: { white: board.clock.white, black: board.clock.black },
      };
    }),
  };
}

function chessEventOutput(s, recipient) {
  var listeners = recipient ? [recipient] : s.entrants.map(function (entry) { return entry.id; });
  var out = {
    ok: true, sessionState: s,
    broadcast: listeners.map(function (id) { return { to: [id], data: chessEventView(s, id) }; }),
  };
  if (s.ended) {
    var standing = chessEventStanding(s);
    out.result = { kind: 'event', reason: s.mode, standings: standing };
  }
  return out;
}

function chessEventFinishBoard(s, board, outcome, now) {
  board.clock[board.game.turn] = Math.max(0, board.deadline - now);
  board.result = outcome;
  board.game.status = 'finished';
  if (outcome.kind === 'unscored') return;
  var white = s.entrants.find(function (entry) { return entry.id === board.white; });
  var black = s.entrants.find(function (entry) { return entry.id === board.black; });
  white.points += outcome.kind === 'white' ? 1 : outcome.kind === 'draw' ? 0.5 : 0;
  black.points += outcome.kind === 'black' ? 1 : outcome.kind === 'draw' ? 0.5 : 0;
  white.opponents.push(black.id);
  black.opponents.push(white.id);
  if (s.mode === 'arena') {
    white.waiting = white.bot;
    black.waiting = black.bot;
    white.queuedAt = now;
    black.queuedAt = now;
  }
}

function chessEventAdvance(s, ctx, bots) {
  if (s.ended) return false;
  var changed = false;
  for (var e = 0; e < s.entrants.length; e++) {
    var entrant = s.entrants[e];
    if (entrant.withdrawn || !ctx.presence || !ctx.presence[entrant.id] || !ctx.presence[entrant.id].left) continue;
    entrant.withdrawn = true;
    entrant.waiting = false;
    changed = true;
  }
  for (var i = 0; i < s.boards.length; i++) {
    var board = s.boards[i];
    if (board.result) continue;
    var side = board.game.turn;
    var whiteLeft = s.entrants.some(function (entry) { return entry.id === board.white && entry.withdrawn; });
    var blackLeft = s.entrants.some(function (entry) { return entry.id === board.black && entry.withdrawn; });
    if (whiteLeft || blackLeft) {
      chessEventFinishBoard(s, board, { kind: whiteLeft === blackLeft ? 'unscored' : whiteLeft ? 'black' : 'white', reason: 'abandoned' }, ctx.now);
      changed = true;
    } else if (board.deadline <= ctx.now && (s.endAt === null || board.deadline <= s.endAt)) {
      chessEventFinishBoard(s, board, { kind: side === 'white' ? 'black' : 'white', reason: 'timeout' }, ctx.now);
      changed = true;
    } else if (s.endAt !== null && s.endAt <= ctx.now) {
      chessEventFinishBoard(s, board, { kind: 'unscored', reason: 'arena-ended' }, ctx.now);
      changed = true;
    } else if (bots && s.entrants.some(function (entry) { return entry.id === board[side] && entry.bot; })) {
      var botMove = greedyPick(board.game, ctx.random);
      if (!botMove) continue;
      var request = { from: algebraic(botMove.from), to: algebraic(botMove.to), promo: botMove.promo || null };
      var result = makeMove(board.game, request, ctx.now);
      if (!result.ok) continue;
      advanceClock(board, side, ctx.now);
      if (result.gameOver) chessEventFinishBoard(s, board, result.gameOver, ctx.now);
      changed = true;
    }
  }
  if (s.entrants.filter(function (entry) { return !entry.withdrawn; }).length < 2) {
    s.ended = true;
    return true;
  }
  if (s.mode === 'arena') {
    if (s.endAt <= ctx.now || (s.boards.length >= EVENT_BOARD_LIMIT && s.boards.every(function (board) { return board.result; }))) {
      s.ended = true;
      return true;
    }
    if (s.entrants.filter(function (entry) { return entry.waiting; }).length >= 2 && chessEventPairRound(s, ctx.now)) changed = true;
  } else if (s.boards.every(function (board) { return board.result; })) {
    if (s.round >= s.rounds) s.ended = true;
    else { s.round++; chessEventPairRound(s, ctx.now); }
    changed = true;
  }
  return changed;
}

function chessEventCreate(ctx, mode) {
  var seats = ctx.players || [];
  var min = mode === 'simul' ? 3 : 4;
  if (seats.length < min || seats.length > 8 || seats.some(function (seat, index) {
    return !seat.id || seats.findIndex(function (other) { return other.id === seat.id; }) !== index;
  })) return { ok: false, error: 'This chess event needs more players.' };
  var slotZero = (ctx.room.roster || []).find(function (seat) { return seat.slot === 0 && seat.team === 0 && seat.userId; });
  var entrants = seats.map(function (seat) {
    return { id: seat.id, name: seat.displayName || seat.name || seat.id, bot: !!seat.ai, points: 0, opponents: [], balance: 0, waiting: true, queuedAt: ctx.now };
  });
  var s = {
    kind: 'chess-event', mode: mode, entrants: entrants, boards: [], round: 1,
    rounds: mode === 'swiss' ? 3 : 1, endAt: mode === 'arena' ? ctx.now + ARENA_MS : null, ended: false,
  };
  if (mode === 'simul') {
    var exhibitor = entrants.find(function (entry) { return slotZero && slotZero.userId === entry.id; }) || entrants[0];
    entrants.forEach(function (entry) { if (entry.id !== exhibitor.id) chessEventStartBoard(s, exhibitor, entry, ctx.now); });
  } else {
    chessEventPairRound(s, ctx.now);
  }
  chessEventSyncSummary(s);
  return chessEventOutput(s);
}

function chessEventCommand(ctx, s) {
  var id = ctx.message.from;
  var entry = s.entrants.find(function (p) { return p.id === id && !p.bot; });
  if (!entry) return { ok: false, error: 'You are not a player in this event.' };
  var request = ctx.message.data || {};
  var changed = chessEventAdvance(s, ctx, false);
  if (s.ended || request.type === 'sync') {
    if (changed) chessEventSyncSummary(s);
    return chessEventOutput(s, changed ? null : id);
  }
  var board = s.boards.find(function (match) { return match.id === request.board && !match.result && colorOf(match, id); });
  if (request.type === 'event-queue' && typeof request.ready === 'boolean' && s.mode === 'arena' && !s.boards.some(function (match) { return !match.result && colorOf(match, id); })) {
    if (entry.waiting !== request.ready) entry.queuedAt = ctx.now;
    entry.waiting = request.ready;
  } else if (board && request.type === 'event-resign') {
    chessEventFinishBoard(s, board, { kind: board.white === id ? 'black' : 'white', reason: 'resignation' }, ctx.now);
  } else if (board && request.type === 'event-move' && board[board.game.turn] === id) {
    var mover = board.game.turn;
    var res = makeMove(board.game, request, ctx.now);
    if (!res.ok) return { ok: false, error: res.error };
    advanceClock(board, mover, ctx.now);
    if (res.gameOver) chessEventFinishBoard(s, board, res.gameOver, ctx.now);
  } else {
    if (changed) { chessEventSyncSummary(s); return chessEventOutput(s); }
    return { ok: false, error: 'This event action is not available now.' };
  }
  chessEventAdvance(s, ctx, false);
  chessEventSyncSummary(s);
  return chessEventOutput(s);
}

globalThis.game = {
  queues: Object.keys(TIME_CONTROLS).map(function (key) { return { key: key, teams: 2, teamSize: 1 }; }),

  // Every move also checks the deadline, independent of tick frequency.
  tickRateHz: 1,

  // Correspondence games outlive their players' visits: a session pauses while
  // nobody is connected instead of ending as abandoned after five minutes. The
  // The clock runs through a disconnect for both Daily and Live games.
  persistent: true,

  // Granted only by this script (gameAchievements, and promotion / en passant
  // when the move is played); hal's seat earns none.
  achievements: [
    { key: 'first-win', name: 'First win', description: 'Win a game.', points: 10 },
    { key: 'beat-hal', name: 'Beat hal', description: 'Win a rated game against hal.', points: 10 },
    { key: 'checkmate', name: 'Checkmate', description: 'Win a game by checkmate.', points: 10 },
    { key: 'promotion', name: 'Promoted', description: 'Promote a pawn.', points: 5 },
    { key: 'en-passant', name: 'En passant', description: 'Capture a pawn en passant.', points: 10, secret: true },
    { key: 'regular', name: 'Club regular', description: 'Finish ten games.', points: 10 },
    { key: 'streak-3', name: 'On a roll', description: 'Win three games in a row.', points: 25 },
    { key: 'rating-1400', name: 'Rising', description: 'Reach a rating of 1400.', points: 25 },
    { key: 'fools-mate', name: 'Fool\'s mate', description: 'Checkmate in two moves.', points: 25, secret: true },
  ],

  // Keep finished sessions as replays. The platform records none unless a game
  // asks, and the client's replay viewer steps the move log in `state.game.moves`
  // through this same rules file, so the archived state is the whole feature.
  replays: true,

  // A new session between exactly two players. Colors: random the first time a
  // pair meets, then alternate on every subsequent game between the same two.
  createSession: function (ctx) {
    var eventMode = chessEventMode(ctx);
    if (eventMode) return chessEventCreate(ctx, eventMode);
    if (!ctx.players || ctx.players.length !== 2)
      return { ok: false, error: 'Chess needs exactly 2 players.' };
    var a = ctx.players[0].id, b = ctx.players[1].id;
    if (a === b) return { ok: false, error: 'Cannot play yourself.' };

    // AI session: colors are random every time (no pairing memory), and hal
    // opens immediately when white. Elo and records are still fully rated.
    var aiEntry = ctx.players[0].ai ? ctx.players[0] : (ctx.players[1].ai ? ctx.players[1] : null);
    if (aiEntry) {
      if (ctx.players[0].ai && ctx.players[1].ai)
        return { ok: false, error: 'Practice needs a human.' };
      var humanId = aiEntry.id === a ? b : a;
      var humanDoc = playerDoc(ctx, humanId);
      var aiDoc = playerDoc(ctx, aiEntry.id);
      var practicePlayerStates = {};
      practicePlayerStates[humanId] = humanDoc;
      practicePlayerStates[aiEntry.id] = aiDoc;
      // A practice game the client kept on the device resumes from its moves
      // (offline only: on the platform sessionState is the platform's, and a new
      // session's is null). Every move is replayed through makeMove, so only a
      // legal, unfinished game resumes.
      var saved = ctx.sessionState && ctx.sessionState.resumePractice;
      var humanIsWhite = saved ? saved.humanWhite === true : ctx.random < 0.5;
      var start960 = saved ? saved.start960 : ctx.sessionState && ctx.sessionState.start960;
      var bot = (saved || ctx.sessionState || {}).bot;
      var ps = {
        white: humanIsWhite ? humanId : aiEntry.id,
        black: humanIsWhite ? aiEntry.id : humanId,
        aiId: aiEntry.id,
        bot: ctx.sessionId === 'practice' && Object.prototype.hasOwnProperty.call(PRACTICE_BOTS, bot) ? bot : null,
        game: newGameState(start960),
        createdAt: ctx.now,
        deadline: ctx.now + MOVE_TIMEOUT_MS,
        result: null,
        drawOfferBy: null,
      };
      if (saved) {
        if (!Array.isArray(saved.moves) || saved.moves.length > 1000)
          return { ok: false, error: 'Cannot resume this practice game.' };
        for (var mi = 0; mi < saved.moves.length; mi++) {
          var sm = saved.moves[mi] || {};
          var replayed = makeMove(ps.game, { from: sm.from, to: sm.to, promo: sm.promo || null }, ctx.now);
          if (!replayed.ok || replayed.gameOver) return { ok: false, error: 'Cannot resume this practice game.' };
        }
      }
      syncSummary(ps);
      var pout = { ok: true, sessionState: ps, playerStates: practicePlayerStates, broadcast: [] };
      aiReply(ctx, ps, pout);
      pout.broadcast.push({ to: 'all', data: publicSessionView(ps, ctx) });
      return pout;
    }

    var aDoc = playerDoc(ctx, a);
    var bDoc = playerDoc(ctx, b);

    var aIsWhite;
    var prev = aDoc.lastColorVs[b];
    if (prev === 'white') aIsWhite = false;        // alternate
    else if (prev === 'black') aIsWhite = true;
    else aIsWhite = ctx.random < 0.5;              // first meeting: random

    var white = aIsWhite ? a : b;
    var black = aIsWhite ? b : a;
    rememberColor(aDoc, b, aIsWhite ? 'white' : 'black');
    rememberColor(bDoc, a, aIsWhite ? 'black' : 'white');

    var s = {
      white: white, black: black,
      // Color selection uses the first binary digit. Use the remaining value
      // so both first-time color assignments can reach every opening.
      game: newGameState(ctx.matchmaking && ctx.matchmaking.queue === 'chess960' ? Math.floor((ctx.random * 2 % 1) * 960) : undefined),
      createdAt: ctx.now,
      result: null,
      drawOfferBy: null,
    };
    initializeClock(s, ctx.matchmaking && ctx.matchmaking.queue, ctx.now);
    syncSummary(s);

    var playerStates = {};
    playerStates[a] = aDoc;
    playerStates[b] = bDoc;

    return {
      ok: true,
      sessionState: s,
      playerStates: playerStates,
      broadcast: [{ to: 'all', data: publicSessionView(s, ctx) }],
    };
  },

  // Every client command flows through here. Nothing is relayed unless this
  // function explicitly returns it in `broadcast`.
  onPlayerMessage: function (ctx) {
    var s = ctx.sessionState;
    if (!s) return { ok: false, error: 'No such session.' };
    if (s.kind === 'chess-event') return chessEventCommand(ctx, s);
    var from = ctx.message.from;
    var data = ctx.message.data || {};
    var color = colorOf(s, from);
    if (!color) return { ok: false, error: 'You are not a player in this game.' };

    // A paused session gets no ticks: a deadline that passed while nobody was
    // connected is adjudicated by the first command after the resume (the
    // client's sync on connect), before anything else, so a late move never lands.
    var late = timeoutResult(ctx, s);
    if (late) return late;

    // --- commands that work on finished games -----------------------------
    if (data.type === 'sync') {
      var broadcast = [{ to: [from], data: publicSessionView(s, ctx) }];
      if (!s.aiId && !s.clock && s.game.status === 'active') broadcast.push(conditionalMessage(s, from));
      return { ok: true, broadcast: broadcast };
    }
    if (s.game.status !== 'active')
      return { ok: false, error: 'Game is over.' };

    // --- game commands ----------------------------------------------------
    if (data.type === 'save-conditional') return saveConditional(ctx, s, from, color, data);
    if (data.type === 'clear-conditionals') {
      var expectation = conditionalMove(data.expect);
      if (data.expect != null && !expectation) return { ok: false, error: 'Invalid conditional reply.' };
      var saved = s.conditionals && s.conditionals[color];
      if (saved && saved.ply === data.ply) {
        if (expectation) {
          saved.lines = saved.lines.filter(function (line) { return !sameMove(line.expect, expectation); });
        }
        if (!expectation || !saved.lines.length) delete s.conditionals[color];
      }
      return { ok: true, sessionState: s, broadcast: [conditionalMessage(s, from)] };
    }

    if (data.type === 'practice-ai-move') {
      var botColor = s.aiId && colorOf(s, s.aiId);
      if (ctx.sessionId !== 'practice' || !s.bot || from === s.aiId || botColor !== s.game.turn || data.ply !== s.game.moves.length) {
        return { ok: false, error: 'Not your turn.' };
      }
      var botOut = { ok: true, sessionState: s, broadcast: [] };
      var botResult = playSessionMove(ctx, s, botOut, s.aiId, botColor, data);
      return botResult.ok ? botOut : { ok: false, error: botResult.error };
    }

    if (data.type === 'move') {
      if (s.game.turn !== color) return { ok: false, error: 'Not your turn.' };
      var ply = s.game.moves.length;
      var out = { ok: true, sessionState: s, broadcast: [] };
      var res = playSessionMove(ctx, s, out, from, color, data);
      if (!res.ok) return { ok: false, error: res.error };
      if (!res.gameOver) {
        if (s.aiId) aiReply(ctx, s, out);
        else applyConditional(ctx, s, out, otherId(s, from), ply);
      }
      return out;
    }

    if (data.type === 'resign') {
      var winner = color === 'white' ? 'black' : 'white';
      var fin2 = finishGame(ctx, s, winner, 'resignation');
      return addAchievements({
        ok: true, sessionState: s,
        playerStates: fin2.playerStates, eloUpdates: fin2.eloUpdates, result: fin2.result,
        scores: fin2.scores || {},
        broadcast: [{ to: 'all', data: { type: 'game-over', result: s.result, view: publicSessionView(s, ctx) } }],
      }, fin2.achievements);
    }

    if (data.type === 'offer-draw') {
      if (s.aiId) {
        // hal declines instantly; no pending-offer state
        return { ok: true, broadcast: [{ to: 'all', data: { type: 'draw-declined', by: colorOf(s, s.aiId) } }] };
      }
      if (s.drawOfferBy === color) return { ok: false, error: 'Draw already offered.' };
      if (s.drawOfferBy) {
        // both sides have now offered — that's an agreement
        var fin3 = finishGame(ctx, s, 'draw', 'agreement');
        return addAchievements({
          ok: true, sessionState: s,
          playerStates: fin3.playerStates, eloUpdates: fin3.eloUpdates, result: fin3.result,
          scores: fin3.scores || {},
          broadcast: [{ to: 'all', data: { type: 'game-over', result: s.result, view: publicSessionView(s, ctx) } }],
        }, fin3.achievements);
      }
      s.drawOfferBy = color;
      return {
        ok: true, sessionState: s,
        broadcast: [{ to: 'all', data: { type: 'draw-offered', by: color } }],
      };
    }

    if (data.type === 'accept-draw') {
      if (!s.drawOfferBy || s.drawOfferBy === color)
        return { ok: false, error: 'No draw offer to accept.' };
      var fin4 = finishGame(ctx, s, 'draw', 'agreement');
      return addAchievements({
        ok: true, sessionState: s,
        playerStates: fin4.playerStates, eloUpdates: fin4.eloUpdates, result: fin4.result,
        scores: fin4.scores || {},
        broadcast: [{ to: 'all', data: { type: 'game-over', result: s.result, view: publicSessionView(s, ctx) } }],
      }, fin4.achievements);
    }

    if (data.type === 'decline-draw') {
      if (!s.drawOfferBy || s.drawOfferBy === color)
        return { ok: false, error: 'No draw offer to decline.' };
      s.drawOfferBy = null;
      return {
        ok: true, sessionState: s,
        broadcast: [{ to: 'all', data: { type: 'draw-declined', by: color } }],
      };
    }

    return { ok: false, error: 'Unknown command: ' + String(data.type) };
  },

  // Adjudicate expired clocks while neither player is issuing a command.
  onTick: function (ctx) {
    var s = ctx.sessionState;
    if (s && s.kind === 'chess-event') {
      if (!chessEventAdvance(s, ctx, true)) return { ok: true };
      chessEventSyncSummary(s);
      return chessEventOutput(s);
    }
    return timeoutResult(ctx, ctx.sessionState) || { ok: true };
  },
};

// ---------------------------------------------------------------------------
// Client-side reuse. The browser client loads this same file to get legal-move
// highlighting and replay stepping without duplicating the rules. The platform
// host only ever calls `globalThis.game`; nothing here grants the client any
// authority — every command is still validated server-side.
// ---------------------------------------------------------------------------
globalThis.chessRules = {
  timeControls: TIME_CONTROLS,
  START_BOARD: START_BOARD,
  newGameState: newGameState,
  legalMovesFrom: legalMovesFrom,
  allLegalMoves: allLegalMoves,
  makeMove: makeMove,
  sanFor: sanFor,
  analysePosition: analysePosition,
  styledPracticeMove: styledPracticeMove,
  positionKey: positionKey,
  inCheck: inCheck,
  pieceColor: pieceColor,
  parseSquare: parseSquare,
  algebraic: algebraic,
  fileOf: fileOf,
  rankOf: rankOf,
  greedyPick: greedyPick,
};

// ---------------------------------------------------------------------------
// Local static server. `PORT=8000 node server.js` serves this directory so the
// game can be opened and played without the platform. The guard is skipped in
// the browser (no require/process) and in the platform's Jint sandbox (same),
// so the authoritative-script behaviour above is unchanged in both.
// ---------------------------------------------------------------------------
if (typeof require === 'function' && typeof process !== 'undefined' &&
    process.versions && process.versions.node && typeof __dirname === 'string') {
  (function () {
    var http = require('http');
    var fs = require('fs');
    var path = require('path');
    var ROOT = __dirname;
    var PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 8000;
    var MIME = {
      '.html': 'text/html; charset=utf-8',
      '.js': 'text/javascript; charset=utf-8',
      '.mjs': 'text/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.json': 'application/json; charset=utf-8',
      '.txt': 'text/plain; charset=utf-8',
      '.md': 'text/markdown; charset=utf-8',
      '.svg': 'image/svg+xml',
      '.png': 'image/png',
      '.ico': 'image/x-icon',
      '.glb': 'model/gltf-binary',
      '.wasm': 'application/wasm',
      '.opus': 'audio/ogg',
      '.webp': 'image/webp',
    };
    http.createServer(function (req, res) {
      var pathname;
      try {
        pathname = decodeURIComponent(new URL(req.url || '/', 'http://localhost').pathname);
      } catch (e) {
        res.writeHead(400); res.end('Bad request'); return;
      }
      if (pathname === '/') pathname = '/index.html';
      var file = path.normalize(path.join(ROOT, pathname));
      if (file !== ROOT && file.indexOf(ROOT + path.sep) !== 0) {
        res.writeHead(403); res.end('Forbidden'); return;
      }
      fs.readFile(file, function (err, data) {
        if (err) { res.writeHead(404); res.end('Not found'); return; }
        res.writeHead(200, {
          'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
        });
        res.end(data);
      });
    }).listen(PORT, function () {
      console.log('StarHermit Chess — local server on http://localhost:' + PORT);
    });
  })();
}
