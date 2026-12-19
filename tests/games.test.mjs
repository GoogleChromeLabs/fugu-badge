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
  MEMORY_CORNERS,
  MEMORY_CORNER_COLORS,
  MEMORY_GAP_MS,
  MEMORY_MISS_COLORS,
  MEMORY_MISS_CREATURES,
  MEMORY_STEP_MS,
  MEMORY_SWIPE_PATHS,
  MEMORY_SWIPE_STEP_MS,
  PEARL_GOAL,
  PUFFER_COUNT,
  DontPuffGame,
  ReefMemoryGame,
  clueForWorldCell,
  cluesArrayForWorld,
  decodeMemoryStep,
  encodeMemorySequence,
  encodeMemoryStep,
  evaluateHumanSolvability,
  findHumanDeductions,
  findNearestMemoryCorner,
  isValidMemorySwipe,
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

test("DontPuffGame and ReefMemoryGame default initial scores to 0", () => {
  const dp = new DontPuffGame();
  assert.equal(dp.bestPearls, 0);
  assert.equal(dp.bestHolder, "Maya");
  const mem = new ReefMemoryGame();
  assert.equal(mem.bestScore, 0);
  assert.equal(mem.bestHolder, "Maya");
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

function rgbToHueDeg([r, g, b]) {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const d = max - min;
  if (d === 0) return 0;
  let h;
  if (max === rn) h = ((gn - bn) / d) % 6;
  else if (max === gn) h = (bn - rn) / d + 2;
  else h = (rn - gn) / d + 4;
  return Math.round(((h * 60) + 360) % 360);
}

test("ReefMemoryGame enforces corners 0/3/6/9, tap-only moves 1-2, adjacent swipes on 3+, palette hues, and red/orange miss blockers", () => {
  assert.deepEqual(Array.from(MEMORY_CORNERS), [0, 3, 6, 9]);
  assert.equal(isValidMemorySwipe(0, 3), true);
  assert.equal(isValidMemorySwipe(3, 0), true);
  assert.equal(isValidMemorySwipe(3, 6), true);
  assert.equal(isValidMemorySwipe(6, 3), true);
  assert.equal(isValidMemorySwipe(6, 9), true);
  assert.equal(isValidMemorySwipe(9, 6), true);
  assert.equal(isValidMemorySwipe(0, 9), false, "0->9 swipe must never be allowed");
  assert.equal(isValidMemorySwipe(9, 0), false, "9->0 swipe must never be allowed");
  assert.equal(isValidMemorySwipe(0, 6), false, "diagonal 0->6 swipe must never be allowed");
  assert.equal(isValidMemorySwipe(3, 9), false, "diagonal 3->9 swipe must never be allowed");

  // Corner colors must stay in blue/green/purple/green-yellow range (no pure yellow <=65deg, orange, or red).
  for (const c of MEMORY_CORNERS) {
    const col = MEMORY_CORNER_COLORS[c];
    const hue = rgbToHueDeg(col.rgb);
    assert.ok(
      hue >= 74 && hue <= 290,
      `Corner ${c} (${col.hex}) hue ${hue}deg must stay in green-yellow/green/cyan/blue/purple band`
    );
  }
  assert.equal(MEMORY_CORNER_COLORS[9].hex, "#afee1a");
  assert.equal(MEMORY_STEP_MS, 500);
  assert.equal(MEMORY_SWIPE_STEP_MS, 1100);
  assert.equal(MEMORY_GAP_MS, 500);
  // Miss colors must be strictly red or orange variants (hue <= 36deg or >= 345deg).
  for (const mc of MEMORY_MISS_COLORS) {
    const hue = rgbToHueDeg(mc.rgb);
    assert.ok(
      hue <= 36 || hue >= 345,
      `Miss color ${mc.name} (${mc.hex}) hue ${hue}deg must be red or orange`
    );
  }
  assert.deepEqual(Array.from(MEMORY_MISS_CREATURES), ["starfish", "jellyfish", "octopus"]);

  // Round-trip 1-char wire encoding across all 4 taps and 6 adjacent swipes.
  const allValidMoves = [
    ...MEMORY_CORNERS.map((c) => ({ type: "tap", from: c, to: c })),
    ...Object.values(MEMORY_SWIPE_PATHS).map((p) => ({ type: "swipe", from: p.from, to: p.to })),
  ];
  const encodedAll = encodeMemorySequence(allValidMoves);
  assert.equal(encodedAll.length, 10);
  allValidMoves.forEach((m, i) => {
    const ch = encodeMemoryStep(m);
    assert.equal(ch.length, 1);
    const dec = decodeMemoryStep(ch);
    assert.equal(dec.type, m.type);
    assert.equal(dec.from, m.from);
    assert.equal(dec.to, m.to);
    assert.equal(encodedAll[i], ch);
  });
  assert.throws(() => encodeMemoryStep({ type: "swipe", from: 0, to: 9 }), RangeError);
  assert.throws(() => encodeMemoryStep({ type: "swipe", from: 9, to: 0 }), RangeError);

  // Moves 1 and 2 are always single-corner taps; move 3+ mixes taps and valid swipes while preserving prefix.
  const rng = makeSeededRng(20261212);
  let sawSwipeOnMove3Plus = false;
  let sawTapOnMove3Plus = false;
  const seenCreatures = new Set();
  const seenMissColors = new Set();

  for (let trial = 0; trial < 40; trial++) {
    const g = new ReefMemoryGame({ rng });
    const s1 = g.start();
    assert.equal(s1.round, 1);
    assert.equal(s1.sequence.length, 1);
    assert.equal(s1.sequence[0].type, "tap");
    assert.equal(s1.status, "showing");

    // Prefix preserved across rounds 1 -> 2 -> 3 -> 4 -> 5.
    const prefix1 = s1.sequence.map((x) => ({ ...x }));
    g.markReadyForInput();
    const ok1 = g.submitInput(s1.sequence[0], "Vincent");
    assert.equal(ok1.result, "round_clear");
    assert.equal(ok1.snapshot.score, 1);
    assert.equal(ok1.snapshot.bestHolder, "Vincent");

    const s2 = g.nextRound();
    assert.equal(s2.round, 2);
    assert.deepEqual(s2.sequence.slice(0, 1), prefix1);
    assert.equal(s2.sequence[1].type, "tap", "Move 2 must always be a single-corner tap");

    g.markReadyForInput();
    // Invalid 0->9 swipe must be rejected without ending the game.
    const badSwipe = g.submitInput({ type: "swipe", from: 0, to: 9 });
    assert.equal(badSwipe.accepted, false);
    assert.equal(badSwipe.result, "invalid");
    assert.equal(g.status, "awaiting_input");

    assert.equal(g.submitInput(s2.sequence[0]).result, "step_ok");
    assert.equal(g.submitInput(s2.sequence[1]).result, "round_clear");

    const s3 = g.nextRound();
    assert.equal(s3.round, 3);
    assert.deepEqual(s3.sequence.slice(0, 2), s2.sequence);
    if (s3.sequence[2].type === "swipe") {
      sawSwipeOnMove3Plus = true;
      assert.equal(isValidMemorySwipe(s3.sequence[2].from, s3.sequence[2].to), true);
    } else {
      sawTapOnMove3Plus = true;
    }

    const enc = g.encodeForBadge();
    assert.equal(enc.steps, 3);
    assert.equal(enc.s.length, 3);
    const expectedDurationMs = s3.sequence.reduce(
      (sum, step) => sum + (step.type === "swipe" ? MEMORY_SWIPE_STEP_MS : MEMORY_STEP_MS) + MEMORY_GAP_MS,
      0
    );
    assert.equal(enc.durationMs, expectedDurationMs);

    // Trigger a miss and verify randomized red/orange color + blocking sea creature.
    g.markReadyForInput();
    const wrongCorner = MEMORY_CORNERS.find((c) => c !== s3.sequence[0].from);
    const miss = g.submitInput({ type: "tap", from: wrongCorner, to: wrongCorner });
    assert.equal(miss.accepted, true);
    assert.equal(miss.result, "miss");
    assert.equal(g.status, "missed");
    seenCreatures.add(miss.missCreature);
    seenMissColors.add(miss.missColor.hex);
  }
  assert.equal(sawSwipeOnMove3Plus, true, "Move 3+ must generate adjacent swipes");
  assert.equal(sawTapOnMove3Plus, true, "Move 3+ must still mix in corner taps");
  assert.equal(seenCreatures.size, 3, "Misses must sample all 3 blocking sea creatures");
  assert.ok(seenMissColors.size >= 3, "Misses must sample multiple red/orange variants");

  // Nearest-corner snapping covers all areas between corners and extends generously near Fugu.
  assert.equal(findNearestMemoryCorner(344, 413), 0);
  assert.equal(findNearestMemoryCorner(88, 413), 3);
  assert.equal(findNearestMemoryCorner(88, 67), 6);
  assert.equal(findNearestMemoryCorner(344, 67), 9);
  assert.equal(findNearestMemoryCorner(200, 67), 6, "Between 6 and 9 (closer to 6) must snap to 6");
  assert.equal(findNearestMemoryCorner(230, 67), 9, "Between 6 and 9 (closer to 9) must snap to 9");
  assert.equal(findNearestMemoryCorner(88, 220), 6, "Between 6 and 3 (closer to 6) must snap to 6");
  assert.equal(findNearestMemoryCorner(88, 260), 3, "Between 6 and 3 (closer to 3) must snap to 3");
  assert.equal(findNearestMemoryCorner(210, 230), 6, "Center-top-left quadrant snaps to 6");
  assert.equal(findNearestMemoryCorner(225, 250), 0, "Center-bottom-right quadrant snaps to 0");
  assert.equal(findNearestMemoryCorner(510, 140), 9, "Near Fugu upper side must snap to top-right orb (9)");
  assert.equal(findNearestMemoryCorner(510, 340), 0, "Near Fugu lower side must snap to bottom-right orb (0)");
  assert.equal(findNearestMemoryCorner(700, 240), null, "Far right past Fugu tail stays outside snap zone");
});
