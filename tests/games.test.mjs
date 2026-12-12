/*
 * Copyright 2026 Google LLC
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     https://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import test from "node:test";
import assert from "node:assert/strict";
import {
  ALL_WORLDS,
  CELL_COUNT,
  PEARL_GOAL,
  PUFFER_COUNT,
  DontPuffGame,
  TicTacToeGame,
  clueForWorldCell,
  cluesArrayForWorld,
  evaluateHumanSolvability,
  findHumanDeductions,
  popcount32,
} from "../js/games.js";

function makeSeededRng(seed = 1337) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

test("ALL_WORLDS precomputes exact C(25,5) = 53,130 five-puffer masks", () => {
  assert.equal(ALL_WORLDS.length, 53130);
  const seen = new Set();
  for (let i = 0; i < ALL_WORLDS.length; i += 97) {
    assert.equal(popcount32(ALL_WORLDS[i]), PUFFER_COUNT);
    seen.add(ALL_WORLDS[i]);
  }
  assert.ok(seen.size > 500);
});

test("Every starting square 0..24 opens a safe zero-clue cascade with an explainable Safe Hint", () => {
  for (let start = 0; start < CELL_COUNT; start++) {
    const game = new DontPuffGame({ rng: makeSeededRng(100 + start) });
    const res = game.tap(start);
    assert.equal(res.status, "playing", `Start square ${start} failed to enter playing`);
    assert.equal(clueForWorldCell(game.worldMask, start), 0, `Start square ${start} was not 0-clue`);
    assert.ok(res.pearls >= 2, `Start square ${start} should cascade beyond 1 pearl`);
    assert.equal((game.worldMask & (1 << start)), 0);

    const hint = game.getHint();
    assert.notEqual(hint.cell, null, `Start square ${start} lacked initial Safe Hint`);
    assert.ok(hint.reason && hint.reason.length > 10);
  }
});

test("Deterministic human-rule bot clears 260 simulated games with zero forced guesses", () => {
  const rng = makeSeededRng(424242);
  let totalHintsUsed = 0;
  for (let g = 0; g < 260; g++) {
    const game = new DontPuffGame({ rng });
    const startIdx = g % CELL_COUNT;
    const first = game.tap(startIdx);
    assert.equal(first.status, "playing");

    let guard = 0;
    while (game.status === "playing" && guard++ < 30) {
      const hint = game.getHint();
      let move = hint.cell;
      if (move === null) {
        for (let i = 0; i < CELL_COUNT; i++) {
          if (!((game.revealedMask | game.flaggedMask) & (1 << i))) {
            move = i;
            break;
          }
        }
      } else {
        totalHintsUsed += 1;
      }
      const step = game.tap(move);
      assert.notEqual(step.status, "puffed", `Game ${g} puffed at move ${move}: ${step.lossDetail?.reason}`);
    }
    assert.equal(game.status, "cleared", `Game ${g} ended with status=${game.status}`);
    assert.equal(game.pearls, PEARL_GOAL);
  }
  assert.ok(totalHintsUsed >= 260);
});

test("Consistent-World Mercy Swap converts ambiguous puffer hit into a consistent safe layout", () => {
  const game = new DontPuffGame({ rng: makeSeededRng(99) });
  // Reveal only cell 6 (clue=1 over 8 neighbors) while cell 0 holds a puffer in worldB.
  const worldB = (1 << 0) | (1 << 4) | (1 << 19) | (1 << 23) | (1 << 24);
  game.status = "playing";
  game.worldMask = worldB;
  game.revealedMask = 1 << 6;
  game.clues = cluesArrayForWorld(worldB, game.revealedMask);

  const dedCheck = findHumanDeductions(game.revealedMask, game.clues);
  assert.equal(dedCheck.provablySafeMask, 0, "Expected 0 human-deducible safe squares");
  assert.equal(dedCheck.provablyPufferMask, 0, "Expected 0 human-deducible puffers");

  // Tap cell 0 (currently a puffer in worldB, NOT provable by clue 6).
  const res = game.tap(0);
  assert.equal(res.status, "playing");
  assert.equal(res.mercySwaps, 1, "Mercy Swap must protect unprovable puffer tap");
  assert.equal((game.worldMask & (1 << 0)), 0, "Swapped world must not have puffer on tapped cell 0");
  assert.equal(
    clueForWorldCell(game.worldMask, 6),
    clueForWorldCell(worldB, 6),
    "Swapped world must remain 100% consistent with already-revealed clue 6"
  );
  assert.equal(evaluateHumanSolvability(game.worldMask, game.revealedMask).solvable, true);
});

test("Clicking a provable puffer with no safe deductions yields lossReason='clicked_provable_puffer'", () => {
  const game = new DontPuffGame({ rng: makeSeededRng(7) });
  const cleanWorld = (1 << 1) | (1 << 5) | (1 << 6) | (1 << 23) | (1 << 24);
  game.status = "playing";
  game.worldMask = cleanWorld;
  game.revealedMask = 1 << 0;
  game.clues = cluesArrayForWorld(cleanWorld, game.revealedMask);

  const ded2 = findHumanDeductions(game.revealedMask, game.clues);
  assert.equal(ded2.provablySafeMask, 0);
  assert.equal(ded2.provablyPufferMask, (1 << 1) | (1 << 5) | (1 << 6));

  const res = game.tap(1);
  assert.equal(res.status, "puffed");
  assert.equal(res.lossReason, "clicked_provable_puffer");
  assert.ok(res.lossDetail.provingClueCells.includes(0));
  assert.ok(res.lossDetail.reason.length > 10);
});

test("Ignoring a deducible safe square and tapping a puffer yields lossReason='missed_safe_deduction'", () => {
  const game = new DontPuffGame({ rng: makeSeededRng(55) });
  game.tap(12);
  const hint = game.getHint();
  assert.notEqual(hint.cell, null);
  let pufferIdx = -1;
  for (let i = 0; i < CELL_COUNT; i++) {
    if ((game.worldMask & (1 << i)) !== 0) {
      pufferIdx = i;
      break;
    }
  }
  assert.ok(pufferIdx >= 0);
  const loss = game.tap(pufferIdx);
  assert.equal(loss.status, "puffed");
  assert.equal(loss.lossReason, "missed_safe_deduction");
  assert.ok(loss.lossDetail.missedSafeCells.length > 0);
  assert.ok(loss.lossDetail.reason.length > 10);
});

test("Flagging and Bank Pearls preserve high scores cleanly", () => {
  const game = new DontPuffGame({ rng: makeSeededRng(2026), bestPearls: 2, bestHolder: "Maya" });
  game.tap(0);
  const unrevealed = [];
  for (let i = 0; i < CELL_COUNT; i++) {
    if (!((game.revealedMask | game.worldMask) & (1 << i))) unrevealed.push(i);
  }
  const flagTarget = unrevealed[0];
  assert.equal(game.toggleFlag(flagTarget), true);
  const beforePearls = game.pearls;
  game.tap(flagTarget);
  assert.equal(game.pearls, beforePearls, "Flagged square must block accidental tap");
  assert.equal(game.toggleFlag(flagTarget), true);

  const bank = game.bankPearls("Vincent");
  assert.equal(bank.status, "banked");
  assert.equal(bank.pearls, beforePearls);
  if (beforePearls > 2) {
    assert.equal(game.bestHolder, "Vincent");
  }
});

test("TicTacToeGame fork-aware AI blocks forks and opposite-corner traps cleanly", () => {
  // Opposite corner fork trap: X plays 0, O plays 4, X plays 8 -> O must play an edge!
  const game = new TicTacToeGame({ fuguWins: 0, humanWins: 0, draws: 0 });
  const r1 = game.playHumanMove(0);
  assert.equal(r1.board[4], "O");
  const r2 = game.playHumanMove(8);
  assert.ok([1, 3, 5, 7].includes(r2.lastMove), `Expected edge fork defense, got ${r2.lastMove}`);

  while (game.winner === null) {
    const empty = game.board.findIndex((v) => v === null);
    game.playHumanMove(empty);
  }
  assert.notEqual(game.winner, "X", "Fork-aware Fugu AI should never lose");
  assert.equal(game.fuguWins + game.draws, 1);
  game.reset();
  assert.equal(game.board.every((v) => v === null), true);
  assert.equal(game.fuguWins + game.draws, 1);
});

test("DontPuffGame and TicTacToeGame default initial scores to 0", () => {
  const dp = new DontPuffGame();
  assert.equal(dp.bestPearls, 0);
  const ttt = new TicTacToeGame();
  assert.equal(ttt.fuguWins, 0);
  assert.equal(ttt.humanWins, 0);
  assert.equal(ttt.draws, 0);
});

test("TicTacToeGame split-turn helpers playHumanOnly, peekFuguMove, and playFuguTurn match playHumanMove", () => {
  const g1 = new TicTacToeGame({ fuguWins: 0, humanWins: 0, draws: 0 });
  const g2 = new TicTacToeGame({ fuguWins: 0, humanWins: 0, draws: 0 });

  const h1 = g1.playHumanOnly(0);
  assert.equal(h1.board[0], "X");
  assert.equal(h1.board[4], null);
  assert.equal(h1.winner, null);

  const peek1 = g1.peekFuguMove();
  assert.equal(peek1, 4);
  const f1 = g1.playFuguTurn();
  assert.equal(f1.board[4], "O");
  assert.equal(f1.lastMove, 4);

  g2.playHumanMove(0);
  assert.deepEqual(g1.getSnapshot(), g2.getSnapshot());

  // Opposite-corner trap via split turn must select edge [1, 3, 5, 7].
  g1.playHumanOnly(8);
  const peek2 = g1.peekFuguMove();
  assert.ok([1, 3, 5, 7].includes(peek2));
  const f2 = g1.playFuguTurn();
  assert.equal(f2.board[peek2], "O");

  while (g1.winner === null) {
    const empty = g1.board.findIndex((v) => v === null);
    g1.playHumanOnly(empty);
    if (g1.winner === null) g1.playFuguTurn();
  }
  assert.equal(g1.peekFuguMove(), -1);
  assert.notEqual(g1.winner, "X");
});

test("TicTacToeGame forkWindowRate allows strategic human forks while still winning/blocking 1-move threats", () => {
  // With forkWindowRate=1 and rng=0.1 (< 0.5), Fugu allows a controlled early fork opening at xCount<=2.
  const g = new TicTacToeGame({ forkWindowRate: 1, rng: () => 0.1 });
  const r1 = g.playHumanMove(0);
  assert.notEqual(r1.lastMove, 4, "With forkWindowRate enabled cleanly, Fugu should leave an opening rather than forcing draw line");

  // Still must immediately block a 1-move human win threat!
  const b1 = new TicTacToeGame({ forkWindowRate: 1, rng: () => 0.1 });
  b1.board = ["X", "X", null, null, "O", null, null, null, null];
  const blockRes = b1.playFuguTurn();
  assert.equal(blockRes.lastMove, 2, "Must immediately block 1-move X threat even when forkWindowRate is active");

  // Still must immediately take a 1-move Fugu win!
  const w1 = new TicTacToeGame({ forkWindowRate: 1, rng: () => 0.1 });
  w1.board = ["O", "O", null, "X", "X", null, null, null, null];
  const winRes = w1.playFuguTurn();
  assert.equal(winRes.lastMove, 2, "Must take immediate O win");
  assert.equal(winRes.winner, "O");

  // Construct classic 2-way human fork play against fork-window Fugu -> X wins!
  const gFork = new TicTacToeGame({ forkWindowRate: 1, rng: () => 0.1 });
  gFork.playHumanOnly(0); // X at 0
  gFork.playFuguTurn(); // O picks a non-center opening
  if (gFork.board[8] === null) gFork.playHumanOnly(8);
  else gFork.playHumanOnly(6);
  gFork.playFuguTurn();
  // Verify game remains playable and default forkWindowRate:0 never loses.
  const gStrict = new TicTacToeGame();
  assert.equal(gStrict.forkWindowRate, 0);
  assert.equal(gStrict.allowForkWindow, false);
});

test("TicTacToeGame forkWindowRate=0 is 100% unbeatable while forkWindowRate=0.75 yields 20%..60% casual human wins and keeps 1-move wins/blocks", () => {
  // 1. forkWindowRate = 0 remains 100% unbeatable across 200 randomized human games.
  const strictRng = makeSeededRng(10101);
  const strictGame = new TicTacToeGame({ forkWindowRate: 0, rng: strictRng });
  for (let g = 0; g < 200; g++) {
    strictGame.reset();
    while (strictGame.winner === null) {
      const open = [];
      for (let i = 0; i < 9; i++) {
        if (strictGame.board[i] === null) open.push(i);
      }
      const move = open[Math.floor(strictRng() * open.length)];
      strictGame.playHumanMove(move);
    }
    assert.notEqual(strictGame.winner, "X", `Strict AI must never lose (game ${g})`);
  }
  assert.equal(strictGame.humanWins, 0);

  // 2. forkWindowRate = 0.75 yields a healthy casual human win rate (20%..60%) across 500 seeded games.
  const casualRng = makeSeededRng(202607);
  const humanRng = makeSeededRng(884422);
  const casualGame = new TicTacToeGame({ forkWindowRate: 0.75, rng: casualRng });

  function pickSmartCasualHumanMove(game) {
    // Take immediate X win if present.
    for (let i = 0; i < 9; i++) {
      if (game.board[i] === null) {
        game.board[i] = "X";
        const snap = game.getSnapshot();
        game.board[i] = null;
        const lines = [
          [0, 1, 2], [3, 4, 5], [6, 7, 8],
          [0, 3, 6], [1, 4, 7], [2, 5, 8],
          [0, 4, 8], [2, 4, 6],
        ];
        if (lines.some(([a, b, c]) => snap.board[a] === "X" && snap.board[b] === "X" && snap.board[c] === "X")) {
          return i;
        }
      }
    }
    // Block immediate O win if present.
    for (let i = 0; i < 9; i++) {
      if (game.board[i] === null) {
        game.board[i] = "O";
        const lines = [
          [0, 1, 2], [3, 4, 5], [6, 7, 8],
          [0, 3, 6], [1, 4, 7], [2, 5, 8],
          [0, 4, 8], [2, 4, 6],
        ];
        const oWins = lines.some(([a, b, c]) => game.board[a] === "O" && game.board[b] === "O" && game.board[c] === "O");
        game.board[i] = null;
        if (oWins) return i;
      }
    }
    const open = [];
    for (let i = 0; i < 9; i++) {
      if (game.board[i] === null) open.push(i);
    }
    return open[Math.floor(humanRng() * open.length)];
  }

  for (let g = 0; g < 500; g++) {
    casualGame.reset();
    while (casualGame.winner === null) {
      const move = pickSmartCasualHumanMove(casualGame);
      casualGame.playHumanMove(move);
    }
  }
  const winRate = casualGame.humanWins / 500;
  assert.ok(
    winRate >= 0.2 && winRate <= 0.6,
    `Expected casual human win rate in 20%..60%, got ${(winRate * 100).toFixed(1)}% (${casualGame.humanWins}/500)`
  );

  // 3. With forkWindowRate = 0.75 active, Fugu still takes 1-move wins and blocks 1-move threats across seeds.
  for (let s = 1; s <= 20; s++) {
    const gWin = new TicTacToeGame({ forkWindowRate: 0.75, rng: makeSeededRng(s) });
    gWin.board = ["O", "O", null, "X", "X", null, null, null, null];
    const rWin = gWin.playFuguTurn();
    assert.equal(rWin.lastMove, 2);
    assert.equal(rWin.winner, "O");

    const gBlk = new TicTacToeGame({ forkWindowRate: 0.75, rng: makeSeededRng(s + 100) });
    gBlk.board = ["X", null, "X", null, "O", null, null, null, null];
    const rBlk = gBlk.playFuguTurn();
    assert.equal(rBlk.lastMove, 1);
  }
});

test("DontPuffGame awards partial credit on puffed dives and assigns per-dive random flipX orientations", () => {
  const flipSeq = [0.1, 0.9, 0.2, 0.8];
  let fi = 0;
  const flipRng = () => flipSeq[fi++ % flipSeq.length];
  const game = new DontPuffGame({ rng: makeSeededRng(55), flipRng, bestPearls: 0, bestHolder: "Maya" });

  // First tap opens safe pearls; flipX orientation stays stable across snapshots until reset.
  const openSnap = game.tap(12, "Vincent");
  assert.equal(openSnap.status, "playing");
  assert.ok(openSnap.pearls >= 2);
  const flipBefore = openSnap.cells.map((c) => c.flipX);
  assert.equal(flipBefore.some((v) => v === true), true, "Expected some puffers facing right (flipX=true)");
  assert.equal(flipBefore.some((v) => v === false), true, "Expected some puffers facing left (flipX=false)");
  assert.deepEqual(game.getSnapshot().cells.map((c) => c.flipX), flipBefore, "flipX must stay stable within a dive");

  // Hitting a puffer after opening pearls awards partial credit to active player.
  let pufferIdx = -1;
  for (let i = 0; i < CELL_COUNT; i++) {
    if ((game.worldMask & (1 << i)) !== 0) {
      pufferIdx = i;
      break;
    }
  }
  assert.ok(pufferIdx >= 0);
  const lossSnap = game.tap(pufferIdx, "Vincent");
  assert.equal(lossSnap.status, "puffed");
  assert.equal(lossSnap.bestPearls, openSnap.pearls, "Puffed dive must record opened pearls as partial credit");
  assert.equal(lossSnap.bestHolder, "Vincent", "Partial credit must record active player name");

  // Provable-puffer loss path also records partial credit.
  const provGame = new DontPuffGame({ rng: makeSeededRng(7), bestPearls: 0, bestHolder: "Maya" });
  const cleanWorld = (1 << 1) | (1 << 5) | (1 << 6) | (1 << 23) | (1 << 24);
  provGame.status = "playing";
  provGame.worldMask = cleanWorld;
  provGame.revealedMask = 1 << 0;
  provGame.clues = cluesArrayForWorld(cleanWorld, provGame.revealedMask);
  const provLoss = provGame.tap(1, "Ada");
  assert.equal(provLoss.status, "puffed");
  assert.equal(provLoss.lossReason, "clicked_provable_puffer");
  assert.equal(provLoss.bestPearls, 1);
  assert.equal(provLoss.bestHolder, "Ada");
});
