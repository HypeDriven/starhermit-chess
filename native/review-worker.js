import "../server.js";

// Use the same evaluator and castling rules that the game uses on the board.
globalThis.onmessage = ({ data: { position, move } }) => {
  const rules = globalThis.chessRules;
  const result = rules.analysePosition(position, move, 3, 1500);
  const sign = position.turn === "white" ? 1 : -1;
  const rawScore = result?.playedScore ?? result?.score ?? 0;
  postMessage({
    color: position.turn,
    loss: result?.playedScore == null ? 0 : result.score - result.playedScore,
    best: result ? rules.sanFor(position, result.best, false, false) : move.san,
    evalCp: sign * rawScore,
    bestFrom: result?.best?.from ?? -1,
    bestTo: result?.best?.to ?? -1,
  });
};
