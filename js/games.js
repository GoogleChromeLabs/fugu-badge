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

// "Don't Puff!" (5x5 CSP + Human-Legible Solver + Mercy Swap) & Puffer Tac Toe AI

export const GRID_SIZE = 5;
export const CELL_COUNT = 25;
export const PUFFER_COUNT = 5;
export const PEARL_GOAL = CELL_COUNT - PUFFER_COUNT;
export const ALL_CELLS_MASK = (1 << CELL_COUNT) - 1;

export const NEIGHBOR_MASK = (() => {
  const masks = new Int32Array(CELL_COUNT);
  for (let i = 0; i < CELL_COUNT; i++) {
    const r = Math.floor(i / GRID_SIZE);
    const c = i % GRID_SIZE;
    let m = 0;
    for (let dr = -1; dr <= 1; dr++) {
      for (let dc = -1; dc <= 1; dc++) {
        if (!dr && !dc) continue;
        const nr = r + dr;
        const nc = c + dc;
        if (nr >= 0 && nr < GRID_SIZE && nc >= 0 && nc < GRID_SIZE) {
          m |= 1 << (nr * GRID_SIZE + nc);
        }
      }
    }
    masks[i] = m;
  }
  return masks;
})();

export function popcount32(x) {
  let v = x | 0;
  v -= (v >>> 1) & 0x55555555;
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  return (Math.imul((v + (v >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24);
}

export function bitsToIndices(mask) {
  const out = [];
  for (let i = 0; i < CELL_COUNT; i++) {
    if ((mask & (1 << i)) !== 0) out.push(i);
  }
  return out;
}

export function cellCoord(idx) {
  return `R${Math.floor(idx / GRID_SIZE) + 1}C${(idx % GRID_SIZE) + 1}`;
}

// Precompute all C(25, 5) = 53,130 five-puffer bitmasks once (< 5 ms).
export const ALL_WORLDS = (() => {
  const worlds = new Uint32Array(53130);
  let k = 0;
  for (let a = 0; a < 21; a++) {
    const ma = 1 << a;
    for (let b = a + 1; b < 22; b++) {
      const mab = ma | (1 << b);
      for (let c = b + 1; c < 23; c++) {
        const mabc = mab | (1 << c);
        for (let d = c + 1; d < 24; d++) {
          const mabcd = mabc | (1 << d);
          for (let e = d + 1; e < 25; e++) {
            worlds[k++] = mabcd | (1 << e);
          }
        }
      }
    }
  }
  return worlds;
})();

export function clueForWorldCell(worldMask, idx) {
  return popcount32(worldMask & NEIGHBOR_MASK[idx]);
}

export function floodRevealFromWorld(revealedMask, worldMask, startIdx) {
  let nextMask = revealedMask;
  const queue = [startIdx];
  while (queue.length > 0) {
    const cur = queue.shift();
    const bit = 1 << cur;
    if ((nextMask & bit) !== 0 || (worldMask & bit) !== 0) continue;
    nextMask |= bit;
    if (clueForWorldCell(worldMask, cur) === 0) {
      let nb = NEIGHBOR_MASK[cur] & ~nextMask & ~worldMask;
      while (nb) {
        const lsb = nb & -nb;
        const ni = 31 - Math.clz32(lsb);
        queue.push(ni);
        nb ^= lsb;
      }
    }
  }
  return nextMask;
}

export function cluesArrayForWorld(worldMask, revealedMask) {
  const clues = new Int8Array(CELL_COUNT).fill(-1);
  for (let i = 0; i < CELL_COUNT; i++) {
    if ((revealedMask & (1 << i)) !== 0) {
      clues[i] = clueForWorldCell(worldMask, i);
    }
  }
  return clues;
}

export function getConsistentWorlds(revealedMask, clues, candidatePool = ALL_WORLDS) {
  const revealedIndices = bitsToIndices(revealedMask);
  const out = [];
  for (let wi = 0; wi < candidatePool.length; wi++) {
    const w = candidatePool[wi];
    if ((w & revealedMask) !== 0) continue;
    let ok = true;
    for (let j = 0; j < revealedIndices.length; j++) {
      const ci = revealedIndices[j];
      if (popcount32(w & NEIGHBOR_MASK[ci]) !== clues[ci]) {
        ok = false;
        break;
      }
    }
    if (ok) out.push(w);
  }
  return out;
}

/**
 * Human-legible deduction solver using three explainable rule families:
 *   1. singleClueSafe / singleCluePuffer
 *   2. pairSubsetElimination
 *   3. globalRemainingPufferCount
 */
export function findHumanDeductions(revealedMask, clues) {
  let knownSafe = 0;
  let knownPuf = 0;
  const safeReasons = new Map();
  const pufferReasons = new Map();
  const revealedIndices = bitsToIndices(revealedMask);

  const addSafe = (mask, makeReason) => {
    let m = mask & ~revealedMask & ~knownSafe & ~knownPuf;
    while (m) {
      const lsb = m & -m;
      const idx = 31 - Math.clz32(lsb);
      knownSafe |= lsb;
      if (!safeReasons.has(idx)) safeReasons.set(idx, makeReason(idx));
      m ^= lsb;
    }
  };

  const addPuffer = (mask, makeReason) => {
    let m = mask & ~revealedMask & ~knownSafe & ~knownPuf;
    while (m) {
      const lsb = m & -m;
      const idx = 31 - Math.clz32(lsb);
      knownPuf |= lsb;
      if (!pufferReasons.has(idx)) pufferReasons.set(idx, makeReason(idx));
      m ^= lsb;
    }
  };

  let progress = true;
  while (progress) {
    const prevSafe = knownSafe;
    const prevPuf = knownPuf;

    // 1. Single-clue saturation
    for (let k = 0; k < revealedIndices.length; k++) {
      const i = revealedIndices[k];
      const u = NEIGHBOR_MASK[i] & ~revealedMask & ~knownSafe & ~knownPuf;
      if (!u) continue;
      const rem = clues[i] - popcount32(NEIGHBOR_MASK[i] & knownPuf);
      const uCnt = popcount32(u);
      if (rem === 0) {
        addSafe(u, (c) =>
          `Clue ${cellCoord(i)} (${clues[i]}) already has all puffers accounted for, so ${cellCoord(c)} is safe.`
        );
      } else if (rem === uCnt) {
        addPuffer(u, (c) =>
          `Clue ${cellCoord(i)} needs ${rem} more puffer${rem > 1 ? "s" : ""} across only ${uCnt} shell${uCnt > 1 ? "s" : ""}, proving ${cellCoord(c)} hides a puffer.`
        );
      }
    }

    // 2. Pair / subset elimination across overlapping clues
    for (let ai = 0; ai < revealedIndices.length; ai++) {
      const a = revealedIndices[ai];
      const ua = NEIGHBOR_MASK[a] & ~revealedMask & ~knownSafe & ~knownPuf;
      if (!ua) continue;
      const remA = clues[a] - popcount32(NEIGHBOR_MASK[a] & knownPuf);
      for (let bi = 0; bi < revealedIndices.length; bi++) {
        if (ai === bi) continue;
        const b = revealedIndices[bi];
        const ub = NEIGHBOR_MASK[b] & ~revealedMask & ~knownSafe & ~knownPuf;
        if (!ub || (ua & ub) === 0) continue;
        const remB = clues[b] - popcount32(NEIGHBOR_MASK[b] & knownPuf);
        const onlyB = ub & ~ua;
        const onlyA = ua & ~ub;
        const onlyBCnt = popcount32(onlyB);
        if (remB - remA === onlyBCnt && (onlyB !== 0 || onlyA !== 0)) {
          if (onlyB !== 0) {
            addPuffer(onlyB, (c) =>
              `Comparing ${cellCoord(a)} (${remA} left) and ${cellCoord(b)} (${remB} left) forces all remaining puffers into ${cellCoord(c)}.`
            );
          }
          if (onlyA !== 0) {
            addSafe(onlyA, (c) =>
              `Comparing ${cellCoord(a)} (${remA} left) and ${cellCoord(b)} (${remB} left) proves ${cellCoord(c)} cannot hide a puffer.`
            );
          }
        }
      }
    }

    // 3. Global remaining puffer count
    const unknownAll = ALL_CELLS_MASK & ~revealedMask & ~knownSafe & ~knownPuf;
    if (unknownAll !== 0) {
      const remGlobal = PUFFER_COUNT - popcount32(knownPuf);
      const unkCnt = popcount32(unknownAll);
      if (remGlobal === 0) {
        addSafe(unknownAll, (c) =>
          `All 5 puffers are accounted for, so remaining shell ${cellCoord(c)} is safe.`
        );
      } else if (remGlobal === unkCnt) {
        addPuffer(unknownAll, (c) =>
          `Only ${unkCnt} unverified shell${unkCnt > 1 ? "s" : ""} remain and all ${remGlobal} must hide puffers, proving ${cellCoord(c)} is a puffer.`
        );
      }
    }

    progress = knownSafe !== prevSafe || knownPuf !== prevPuf;
  }

  return {
    provablySafeMask: knownSafe,
    provablyPufferMask: knownPuf,
    safeReasons,
    pufferReasons,
  };
}

export function evaluateHumanSolvability(worldMask, startRevealedMask) {
  let rev = startRevealedMask;
  const clues = new Int8Array(CELL_COUNT).fill(-1);
  for (let i = 0; i < CELL_COUNT; i++) {
    if ((rev & (1 << i)) !== 0) clues[i] = clueForWorldCell(worldMask, i);
  }
  while (popcount32(rev) < PEARL_GOAL) {
    const ded = findHumanDeductions(rev, clues);
    if (ded.provablySafeMask === 0) {
      return { solvable: false, solvedCount: popcount32(rev) };
    }
    let m = ded.provablySafeMask;
    while (m) {
      const lsb = m & -m;
      const idx = 31 - Math.clz32(lsb);
      m ^= lsb;
      const nextRev = floodRevealFromWorld(rev, worldMask, idx);
      let added = nextRev & ~rev;
      while (added) {
        const ab = added & -added;
        const ai = 31 - Math.clz32(ab);
        clues[ai] = clueForWorldCell(worldMask, ai);
        added ^= ab;
      }
      rev = nextRev;
    }
  }
  return { solvable: true, solvedCount: PEARL_GOAL };
}

function defaultRng() {
  return Math.random();
}

function shuffledSample(arr, limit, rng) {
  const copy = arr.slice();
  const n = Math.min(limit, copy.length);
  for (let i = 0; i < n; i++) {
    const j = i + Math.floor(rng() * (copy.length - i));
    const tmp = copy[i];
    copy[i] = copy[j];
    copy[j] = tmp;
  }
  return copy.slice(0, n);
}

export class DontPuffGame {
  constructor(options = {}) {
    this.rng = options.rng || defaultRng;
    this.flipRng = options.flipRng || defaultRng;
    this.bestPearls = options.bestPearls ?? 0;
    this.bestHolder = options.bestHolder || "Maya";
    this.reset();
  }

  reset() {
    this.status = "ready"; // ready | playing | banked | puffed | cleared
    this.worldMask = 0;
    this.revealedMask = 0;
    this.flaggedMask = 0;
    this.clues = new Int8Array(CELL_COUNT).fill(-1);
    this.mercySwaps = 0;
    this.hitCell = -1;
    this.lossReason = null;
    this.lossDetail = null;
    this.lastOpenedMask = 0;
    let flips = 0;
    for (let i = 0; i < CELL_COUNT; i++) {
      if (this.flipRng() < 0.5) flips |= 1 << i;
    }
    this.pufferFlipMask = flips;
  }

  get pearls() {
    return popcount32(this.revealedMask);
  }

  /** Build a human-solvable starting world with 0-clue cascade around startIdx. */
  _pickOpeningWorld(startIdx) {
    const forbidden = (1 << startIdx) | NEIGHBOR_MASK[startIdx];
    const zeroCluePool = [];
    for (let i = 0; i < ALL_WORLDS.length; i++) {
      if ((ALL_WORLDS[i] & forbidden) === 0) zeroCluePool.push(ALL_WORLDS[i]);
    }
    const candidates = shuffledSample(zeroCluePool, 140, this.rng);
    let bestW = candidates[0];
    let bestScore = -1;
    for (let i = 0; i < candidates.length; i++) {
      const w = candidates[i];
      const openMask = floodRevealFromWorld(0, w, startIdx);
      const openCnt = popcount32(openMask);
      if (openCnt >= PEARL_GOAL) continue;
      const evalRes = evaluateHumanSolvability(w, openMask);
      const ded1 = findHumanDeductions(openMask, cluesArrayForWorld(w, openMask));
      const hintCnt = popcount32(ded1.provablySafeMask);
      // Strongly prefer full human-solvable boards with a pleasant 3-9 pearl opening cascade.
      const cascadeBonus = openCnt >= 3 && openCnt <= 9 ? 20 : 0;
      const score = (evalRes.solvable ? 1000 : evalRes.solvedCount * 10) + cascadeBonus + Math.min(hintCnt, 5);
      if (score > bestScore) {
        bestScore = score;
        bestW = w;
        if (evalRes.solvable && cascadeBonus > 0 && hintCnt > 0) break;
      }
    }
    return bestW;
  }

  toggleFlag(idx) {
    if (this.status !== "playing" && this.status !== "ready") return false;
    if ((this.revealedMask & (1 << idx)) !== 0) return false;
    this.flaggedMask ^= 1 << idx;
    return true;
  }

  getHint() {
    if (this.status === "ready") {
      return {
        cell: 12,
        available: true,
        reason: "Tap any clam shell to begin -- your first tap always opens a safe zero-neighbor cascade.",
        safeCells: [12],
        pufferCells: [],
      };
    }
    if (this.status !== "playing") {
      return { cell: null, available: false, reason: "Dive finished. Start a New Dive to hunt again!", safeCells: [], pufferCells: [] };
    }
    const ded = findHumanDeductions(this.revealedMask, this.clues);
    const safeCells = bitsToIndices(ded.provablySafeMask).filter((c) => (this.flaggedMask & (1 << c)) === 0);
    const pufferCells = bitsToIndices(ded.provablyPufferMask);
    if (safeCells.length > 0) {
      const cell = safeCells[0];
      return {
        cell,
        available: true,
        reason: ded.safeReasons.get(cell),
        safeCells,
        pufferCells,
      };
    }
    // Check if an unrevealed cell is safe when player flagged something mistakenly
    const allSafe = bitsToIndices(ded.provablySafeMask);
    if (allSafe.length > 0) {
      const cell = allSafe[0];
      return {
        cell,
        available: true,
        reason: `Unflag ${cellCoord(cell)}: ${ded.safeReasons.get(cell)}`,
        safeCells: allSafe,
        pufferCells,
      };
    }
    return {
      cell: null,
      available: false,
      reason: "No single-rule deduction is visible yet -- any unflagged square not proven to hide a puffer triggers Consistent-World Mercy Swap.",
      safeCells: [],
      pufferCells,
    };
  }

  getSnapshot() {
    const endReveal = this.status === "banked" || this.status === "puffed" || this.status === "cleared";
    const cells = [];
    for (let i = 0; i < CELL_COUNT; i++) {
      const bit = 1 << i;
      const open = (this.revealedMask & bit) !== 0;
      const isPuffer = this.worldMask !== 0 && (this.worldMask & bit) !== 0;
      const flagged = (this.flaggedMask & bit) !== 0;
      cells.push({
        idx: i,
        open,
        count: open ? this.clues[i] : -1,
        type: isPuffer ? "puffer" : "pearl",
        revealed: endReveal && isPuffer,
        hit: i === this.hitCell,
        flagged,
        flipX: (this.pufferFlipMask & bit) !== 0,
      });
    }
    return {
      status: this.status,
      pearls: this.pearls,
      bestPearls: this.bestPearls,
      bestHolder: this.bestHolder,
      mercySwaps: this.mercySwaps,
      lossReason: this.lossReason,
      lossDetail: this.lossDetail,
      cells,
    };
  }

  _applyReveal(idx, holder = "You") {
    const nextRev = floodRevealFromWorld(this.revealedMask, this.worldMask, idx);
    const newlyOpened = nextRev & ~this.revealedMask;
    this.lastOpenedMask = newlyOpened;
    this.revealedMask = nextRev;
    this.flaggedMask &= ~nextRev;
    for (let i = 0; i < CELL_COUNT; i++) {
      if ((newlyOpened & (1 << i)) !== 0) {
        this.clues[i] = clueForWorldCell(this.worldMask, i);
      }
    }
    if (this.pearls >= PEARL_GOAL) {
      this.status = "cleared";
      this._recordBest(holder);
    }
  }

  _recordBest(holder = "You") {
    if (this.pearls > this.bestPearls) {
      this.bestPearls = this.pearls;
      this.bestHolder = holder;
      return true;
    }
    return false;
  }

  /**
   * Perform a tap on `idx` (0..24) enforcing human-legible deductions,
   * Consistent-World Mercy Swap when ambiguous, and explicit loss reasons.
   * Partial credit is awarded for opened pearls even when a dive puffs.
   */
  tap(idx, holder = "You") {
    if (idx < 0 || idx >= CELL_COUNT) throw new RangeError(`Cell index out of bounds: ${idx}`);
    if (this.status !== "ready" && this.status !== "playing") return this.getSnapshot();
    const bit = 1 << idx;
    if ((this.revealedMask & bit) !== 0 || (this.flaggedMask & bit) !== 0) {
      return this.getSnapshot();
    }

    // Tap 1: construct guaranteed 0-clue cascade board.
    if (this.status === "ready") {
      this.worldMask = this._pickOpeningWorld(idx);
      this.status = "playing";
      this._applyReveal(idx, holder);
      return this.getSnapshot();
    }

    const ded = findHumanDeductions(this.revealedMask, this.clues);
    const worlds = getConsistentWorlds(this.revealedMask, this.clues);
    let andMask = ALL_CELLS_MASK;
    const worldsWithoutIdx = [];
    for (let i = 0; i < worlds.length; i++) {
      const w = worlds[i];
      andMask &= w;
      if ((w & bit) === 0) worldsWithoutIdx.push(w);
    }
    const unrevealed = ALL_CELLS_MASK & ~this.revealedMask;
    const exactPufferMask = unrevealed & andMask;

    // Ambiguous state: no human-deducible safe cell exists.
    if (ded.provablySafeMask === 0) {
      if ((exactPufferMask & bit) !== 0 || worldsWithoutIdx.length === 0) {
        this.hitCell = idx;
        this.status = "puffed";
        this.lossReason = "clicked_provable_puffer";
        const provingClues = bitsToIndices(NEIGHBOR_MASK[idx] & this.revealedMask);
        const ruleMsg =
          ded.pufferReasons.get(idx) ||
          `Every valid 5-puffer layout matching the visible clues puts a puffer at ${cellCoord(idx)}.`;
        this.lossDetail = {
          clickedCell: idx,
          provingClueCells: provingClues,
          missedSafeCells: [],
          reason: ruleMsg,
        };
        if (this.pearls > 0) this._recordBest(holder);
        return this.getSnapshot();
      }

      // Consistent-World Mercy Swap: adopt a safe world in worldsWithoutIdx that stays human-solvable.
      const currentIsSafeAndGood = (() => {
        if ((this.worldMask & bit) !== 0) return false;
        const nextRev = floodRevealFromWorld(this.revealedMask, this.worldMask, idx);
        return evaluateHumanSolvability(this.worldMask, nextRev).solvable;
      })();

      if (!currentIsSafeAndGood) {
        const pool = shuffledSample(worldsWithoutIdx, 180, this.rng);
        let bestW = pool[0];
        let bestTuple = [-1, -1, -1];
        for (let i = 0; i < pool.length; i++) {
          const w = pool[i];
          const nextRev = floodRevealFromWorld(this.revealedMask, w, idx);
          const nextClues = cluesArrayForWorld(w, nextRev);
          const newSafe = popcount32(findHumanDeductions(nextRev, nextClues).provablySafeMask);
          const evalRes = evaluateHumanSolvability(w, nextRev);
          const t0 = evalRes.solvable ? 1 : 0;
          const t1 = evalRes.solvedCount;
          const t2 = newSafe;
          if (
            t0 > bestTuple[0] ||
            (t0 === bestTuple[0] && (t1 > bestTuple[1] || (t1 === bestTuple[1] && t2 > bestTuple[2])))
          ) {
            bestTuple = [t0, t1, t2];
            bestW = w;
            if (t0 === 1 && t2 >= 2) break;
          }
        }
        if (bestW !== this.worldMask) {
          this.worldMask = bestW;
          this.mercySwaps += 1;
        }
      }
      this._applyReveal(idx, holder);
      return this.getSnapshot();
    }

    // Human-deducible safe move existed!
    if ((this.worldMask & bit) !== 0) {
      this.hitCell = idx;
      this.status = "puffed";
      this.lossReason = "missed_safe_deduction";
      const missedSafeCells = bitsToIndices(ded.provablySafeMask);
      const firstSafe = missedSafeCells[0];
      this.lossDetail = {
        clickedCell: idx,
        provingClueCells: bitsToIndices(NEIGHBOR_MASK[idx] & this.revealedMask),
        missedSafeCells,
        reason: ded.safeReasons.get(firstSafe) || `${cellCoord(firstSafe)} was provably safe.`,
      };
      if (this.pearls > 0) this._recordBest(holder);
      return this.getSnapshot();
    }

    this._applyReveal(idx, holder);
    return this.getSnapshot();
  }

  bankPearls(holder = "You") {
    if (this.status !== "playing" || this.pearls <= 0) return this.getSnapshot();
    this.status = "banked";
    const isRecord = this._recordBest(holder);
    return { ...this.getSnapshot(), isRecord };
  }
}

// -------------------------------------------------------------------------
// Puffer Tac Toe AI (O = Fugu, X = Challenger)
// -------------------------------------------------------------------------
export const TTT_LINES = [
  [0, 1, 2], [3, 4, 5], [6, 7, 8],
  [0, 3, 6], [1, 4, 7], [2, 5, 8],
  [0, 4, 8], [2, 4, 6],
];

export function checkTttWinner(board) {
  for (const [a, b, c] of TTT_LINES) {
    if (board[a] && board[a] === board[b] && board[a] === board[c]) {
      return { winner: board[a], line: [a, b, c] };
    }
  }
  return board.includes(null) ? { winner: null, line: [] } : { winner: "DRAW", line: [] };
}

function minimaxTtt(board, isO, depth) {
  const res = checkTttWinner(board);
  if (res.winner === "O") return 10 - depth;
  if (res.winner === "X") return depth - 10;
  if (res.winner === "DRAW") return 0;

  let best = isO ? -Infinity : Infinity;
  const mark = isO ? "O" : "X";
  for (let i = 0; i < 9; i++) {
    if (board[i] === null) {
      board[i] = mark;
      const val = minimaxTtt(board, !isO, depth + 1);
      board[i] = null;
      best = isO ? Math.max(best, val) : Math.min(best, val);
    }
  }
  return best;
}

export function findImmediateTttMove(board, mark) {
  for (let i = 0; i < 9; i++) {
    if (board[i] === null) {
      board[i] = mark;
      const w = checkTttWinner(board).winner === mark;
      board[i] = null;
      if (w) return i;
    }
  }
  return -1;
}

export function pickFuguTttMove(board) {
  let bestIdx = -1;
  let bestScore = -Infinity;
  const prefs = [4, 0, 2, 6, 8, 1, 3, 5, 7];
  for (const i of prefs) {
    if (board[i] === null) {
      board[i] = "O";
      const score = minimaxTtt(board, false, 0);
      board[i] = null;
      if (score > bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }
  }
  return bestIdx;
}

export class TicTacToeGame {
  constructor(scores = {}) {
    this.fuguWins = scores.fuguWins ?? 0;
    this.humanWins = scores.humanWins ?? 0;
    this.draws = scores.draws ?? 0;
    this.forkWindowRate = typeof scores.forkWindowRate === "number" ? scores.forkWindowRate : 0;
    this._rng = typeof scores.rng === "function" ? scores.rng : Math.random;
    this.reset();
  }

  reset() {
    this.board = Array(9).fill(null);
    this.lastMove = -1;
    this.winner = null; // null | "O" | "X" | "DRAW"
    this.winLine = [];
    this.allowForkWindow = this._rng() < this.forkWindowRate;
    this.slipsLeft = 2;
    this._plannedMove = null;
  }

  _computeFuguMove() {
    if (this._plannedMove !== null && this.board[this._plannedMove] === null) {
      return this._plannedMove;
    }
    const winNow = findImmediateTttMove(this.board, "O");
    if (winNow >= 0) {
      this._plannedMove = winNow;
      return winNow;
    }
    const blockNow = findImmediateTttMove(this.board, "X");
    if (blockNow >= 0) {
      this._plannedMove = blockNow;
      return blockNow;
    }
    if (this.allowForkWindow && this.slipsLeft > 0) {
      let xCount = 0;
      for (let i = 0; i < 9; i++) {
        if (this.board[i] === "X") xCount += 1;
      }
      if (xCount >= 1) {
        const safeMoves = [];
        let bestScore = -Infinity;
        for (let i = 0; i < 9; i++) {
          if (this.board[i] !== null) continue;
          this.board[i] = "O";
          const givesImmediateWin = findImmediateTttMove(this.board, "X") >= 0;
          const score = givesImmediateWin ? -99 : minimaxTtt(this.board, false, 0);
          this.board[i] = null;
          if (!givesImmediateWin) {
            safeMoves.push({ idx: i, score });
            if (score > bestScore) bestScore = score;
          }
        }
        if (safeMoves.length > 0) {
          let pool = [];
          if (xCount === 1) {
            const losing = safeMoves.filter((m) => m.score < 0);
            const nonBest = safeMoves.filter((m) => m.score < bestScore);
            const nonCenter = safeMoves.filter((m) => m.idx !== 4);
            pool = losing.length > 0 ? losing : (nonBest.length > 0 ? nonBest : (nonCenter.length > 0 ? nonCenter : safeMoves));
          } else {
            const nonBest = safeMoves.filter((m) => m.score < bestScore);
            const edges = safeMoves.filter((m) => m.idx === 1 || m.idx === 3 || m.idx === 5 || m.idx === 7);
            const nonCenter = safeMoves.filter((m) => m.idx !== 4);
            pool = nonBest.length > 0 ? nonBest : (edges.length > 0 ? edges : (nonCenter.length > 0 ? nonCenter : safeMoves));
          }
          const idxPick = Math.min(pool.length - 1, Math.max(0, Math.floor(this._rng() * pool.length)));
          const pick = pool[idxPick].idx;
          this._plannedMove = pick;
          this.slipsLeft -= 1;
          return pick;
        }
      }
    }
    const best = pickFuguTttMove(this.board);
    this._plannedMove = best;
    return best;
  }

  playHumanOnly(idx) {
    if (this.winner || idx < 0 || idx > 8 || this.board[idx]) return this.getSnapshot();
    this._plannedMove = null;
    this.board[idx] = "X";
    this.lastMove = idx;
    const res = checkTttWinner(this.board);
    if (res.winner === "X") this.humanWins += 1;
    else if (res.winner === "DRAW") this.draws += 1;
    this.winner = res.winner;
    this.winLine = res.line;
    return this.getSnapshot();
  }

  peekFuguMove() {
    if (this.winner) return -1;
    return this._computeFuguMove();
  }

  playFuguTurn() {
    if (this.winner) return this.getSnapshot();
    const ai = this._computeFuguMove();
    this._plannedMove = null;
    if (ai >= 0) {
      this.board[ai] = "O";
      this.lastMove = ai;
    }
    const res = checkTttWinner(this.board);
    if (res.winner === "O") this.fuguWins += 1;
    else if (res.winner === "DRAW") this.draws += 1;
    this.winner = res.winner;
    this.winLine = res.line;
    return this.getSnapshot();
  }

  playHumanMove(idx) {
    if (this.winner || idx < 0 || idx > 8 || this.board[idx]) return this.getSnapshot();
    this.playHumanOnly(idx);
    if (!this.winner) {
      this.playFuguTurn();
    }
    return this.getSnapshot();
  }

  getSnapshot() {
    return {
      board: this.board.slice(),
      lastMove: this.lastMove,
      winner: this.winner,
      winLine: this.winLine.slice(),
      fuguWins: this.fuguWins,
      humanWins: this.humanWins,
      draws: this.draws,
    };
  }
}

// -------------------------------------------------------------------------
// Reef Memory (Interactive Badge LED Sequence Game)
// -------------------------------------------------------------------------
export const MEMORY_CORNERS = Object.freeze([0, 3, 6, 9]);
export const MEMORY_STEP_MS = 500;
export const MEMORY_SWIPE_STEP_MS = 750;
export const MEMORY_GAP_MS = 500;

// Blues, purples, greens, and slightly yellow-leaning chartreuse (no pure yellow, orange, or red).
export const MEMORY_CORNER_COLORS = Object.freeze({
  0: Object.freeze({ idx: 0, name: "Cyan", hex: "#00c3ff", rgb: Object.freeze([0, 195, 255]) }),
  3: Object.freeze({ idx: 3, name: "Violet", hex: "#9b55ff", rgb: Object.freeze([155, 85, 255]) }),
  6: Object.freeze({ idx: 6, name: "Emerald", hex: "#19e68c", rgb: Object.freeze([25, 230, 140]) }),
  9: Object.freeze({ idx: 9, name: "Chartreuse", hex: "#afee1a", rgb: Object.freeze([175, 238, 26]) }),
});

// Adjacent C-arc swipe segments only: 0-3, 3-6, 6-9 in either direction (never 0-9 or 9-0).
export const MEMORY_SWIPE_PATHS = Object.freeze({
  "0->3": Object.freeze({ code: "a", from: 0, to: 3, leds: Object.freeze([0, 1, 2, 3]) }),
  "3->0": Object.freeze({ code: "b", from: 3, to: 0, leds: Object.freeze([3, 2, 1, 0]) }),
  "3->6": Object.freeze({ code: "c", from: 3, to: 6, leds: Object.freeze([3, 4, 5, 6]) }),
  "6->3": Object.freeze({ code: "d", from: 6, to: 3, leds: Object.freeze([6, 5, 4, 3]) }),
  "6->9": Object.freeze({ code: "e", from: 6, to: 9, leds: Object.freeze([6, 7, 8, 9]) }),
  "9->6": Object.freeze({ code: "f", from: 9, to: 6, leds: Object.freeze([9, 8, 7, 6]) }),
});

const MEMORY_SWIPE_LIST = Object.freeze(Object.values(MEMORY_SWIPE_PATHS));
const MEMORY_CODE_TO_STEP = Object.freeze(
  Object.fromEntries([
    ...MEMORY_CORNERS.map((c) => [
      String(c),
      Object.freeze({ type: "tap", from: c, to: c, leds: Object.freeze([c]) }),
    ]),
    ...MEMORY_SWIPE_LIST.map((s) => [
      s.code,
      Object.freeze({ type: "swipe", from: s.from, to: s.to, leds: s.leds }),
    ]),
  ])
);

export const MEMORY_MISS_COLORS = Object.freeze([
  Object.freeze({ name: "Crimson", hex: "#ff261e", rgb: Object.freeze([255, 38, 30]) }),
  Object.freeze({ name: "Vermilion", hex: "#ff4d1a", rgb: Object.freeze([255, 77, 26]) }),
  Object.freeze({ name: "Tangerine", hex: "#ff6b14", rgb: Object.freeze([255, 107, 20]) }),
  Object.freeze({ name: "Coral Ember", hex: "#ff3338", rgb: Object.freeze([255, 51, 56]) }),
  Object.freeze({ name: "Flame Orange", hex: "#ff7f11", rgb: Object.freeze([255, 127, 17]) }),
]);

export const MEMORY_MISS_CREATURES = Object.freeze(["starfish", "jellyfish", "octopus"]);

// Horizontal 800x480 stage coordinates for the 4 corner targets and active snap reach near Fugu.
export const MEMORY_STAGE_CORNER_COORDS = Object.freeze({
  0: Object.freeze({ x: 344, y: 413 }),
  3: Object.freeze({ x: 88, y: 413 }),
  6: Object.freeze({ x: 88, y: 67 }),
  9: Object.freeze({ x: 344, y: 67 }),
});
export const MEMORY_STAGE_ACTIVE_MAX_X = 544;

export function findNearestMemoryCorner(stageX, stageY) {
  if (
    typeof stageX !== "number" ||
    typeof stageY !== "number" ||
    !Number.isFinite(stageX) ||
    !Number.isFinite(stageY)
  ) {
    return null;
  }
  if (stageX < -12 || stageX > MEMORY_STAGE_ACTIVE_MAX_X || stageY < -12 || stageY > 492) {
    return null;
  }
  let best = null;
  let bestDistSq = Infinity;
  for (const corner of MEMORY_CORNERS) {
    const pt = MEMORY_STAGE_CORNER_COORDS[corner];
    const dx = stageX - pt.x;
    const dy = stageY - pt.y;
    const d2 = dx * dx + dy * dy;
    if (d2 < bestDistSq) {
      bestDistSq = d2;
      best = corner;
    }
  }
  return best;
}

export function isValidMemoryCorner(idx) {
  return idx === 0 || idx === 3 || idx === 6 || idx === 9;
}

export function isValidMemorySwipe(from, to) {
  return Object.prototype.hasOwnProperty.call(MEMORY_SWIPE_PATHS, `${from}->${to}`);
}

export function getMemoryMovePath(move) {
  if (!move) return [];
  if (move.type === "tap" && isValidMemoryCorner(move.from)) return [move.from];
  const entry = MEMORY_SWIPE_PATHS[`${move.from}->${move.to}`];
  return entry ? entry.leds.slice() : [];
}

export function encodeMemoryStep(step) {
  if (!step) throw new TypeError("Missing memory step");
  if (step.type === "tap") {
    if (!isValidMemoryCorner(step.from) || step.to !== step.from) {
      throw new RangeError(`Invalid memory tap corner: ${step.from}`);
    }
    return String(step.from);
  }
  if (step.type === "swipe") {
    const entry = MEMORY_SWIPE_PATHS[`${step.from}->${step.to}`];
    if (!entry) throw new RangeError(`Invalid memory swipe: ${step.from}->${step.to}`);
    return entry.code;
  }
  throw new RangeError(`Unknown memory step type: ${step.type}`);
}

export function decodeMemoryStep(code) {
  const k = String(code || "");
  if (!Object.prototype.hasOwnProperty.call(MEMORY_CODE_TO_STEP, k)) return null;
  const s = MEMORY_CODE_TO_STEP[k];
  return { type: s.type, from: s.from, to: s.to, leds: s.leds.slice() };
}

export function encodeMemorySequence(steps) {
  return (Array.isArray(steps) ? steps : []).map(encodeMemoryStep).join("");
}

export class ReefMemoryGame {
  constructor(options = {}) {
    this.rng = typeof options.rng === "function" ? options.rng : defaultRng;
    this.bestScore = typeof options.bestScore === "number" ? options.bestScore : 0;
    this.reset();
  }

  reset() {
    this.status = "idle"; // idle | showing | awaiting_input | round_clear | missed
    this.sequence = [];
    this.stepIndex = 0;
    this.score = 0;
    this.round = 0;
    this.lastHit = null;
    this.lastMiss = null;
  }

  _pickIndex(len) {
    const r = this.rng();
    const clamped = Number.isFinite(r) ? Math.min(0.999999999, Math.max(0, r)) : 0;
    return Math.floor(clamped * len);
  }

  _makeStep(allowSwipe) {
    if (!allowSwipe) {
      const c = MEMORY_CORNERS[this._pickIndex(MEMORY_CORNERS.length)];
      return { type: "tap", from: c, to: c };
    }
    const totalChoices = MEMORY_CORNERS.length + MEMORY_SWIPE_LIST.length;
    const pick = this._pickIndex(totalChoices);
    if (pick < MEMORY_CORNERS.length) {
      const c = MEMORY_CORNERS[pick];
      return { type: "tap", from: c, to: c };
    }
    const sw = MEMORY_SWIPE_LIST[pick - MEMORY_CORNERS.length];
    return { type: "swipe", from: sw.from, to: sw.to };
  }

  start() {
    this.reset();
    this.sequence.push(this._makeStep(false));
    this.round = 1;
    this.stepIndex = 0;
    this.status = "showing";
    return this.getSnapshot();
  }

  markReadyForInput() {
    if (this.status === "showing") {
      this.status = "awaiting_input";
    }
    return this.getSnapshot();
  }

  nextRound() {
    if (this.status !== "round_clear" && this.status !== "showing") {
      return this.start();
    }
    const allowSwipe = this.sequence.length >= 2;
    this.sequence.push(this._makeStep(allowSwipe));
    this.round = this.sequence.length;
    this.stepIndex = 0;
    this.lastHit = null;
    this.status = "showing";
    return this.getSnapshot();
  }

  encodeForBadge() {
    const s = encodeMemorySequence(this.sequence);
    const durationMs = this.sequence.reduce(
      (sum, step) => sum + (step.type === "swipe" ? MEMORY_SWIPE_STEP_MS : MEMORY_STEP_MS) + MEMORY_GAP_MS,
      0
    );
    return {
      s,
      steps: this.sequence.length,
      durationMs,
    };
  }

  submitInput(move) {
    if (this.status !== "awaiting_input") {
      return { accepted: false, result: "ignored", snapshot: this.getSnapshot() };
    }
    if (!move || !isValidMemoryCorner(move.from) || !isValidMemoryCorner(move.to)) {
      return { accepted: false, result: "invalid", snapshot: this.getSnapshot() };
    }
    const norm =
      move.from === move.to
        ? { type: "tap", from: move.from, to: move.from }
        : { type: "swipe", from: move.from, to: move.to };
    if (norm.type === "swipe" && !isValidMemorySwipe(norm.from, norm.to)) {
      return { accepted: false, result: "invalid", snapshot: this.getSnapshot() };
    }

    const expected = this.sequence[this.stepIndex];
    const matched =
      expected &&
      norm.type === expected.type &&
      norm.from === expected.from &&
      norm.to === expected.to;

    if (matched) {
      this.lastHit = { step: { ...expected }, stepIndex: this.stepIndex };
      this.stepIndex += 1;
      if (this.stepIndex >= this.sequence.length) {
        this.score = this.sequence.length;
        if (this.score > this.bestScore) this.bestScore = this.score;
        this.status = "round_clear";
        return {
          accepted: true,
          result: "round_clear",
          expected: { ...expected },
          move: norm,
          snapshot: this.getSnapshot(),
        };
      }
      return {
        accepted: true,
        result: "step_ok",
        expected: { ...expected },
        move: norm,
        snapshot: this.getSnapshot(),
      };
    }

    const missColor = MEMORY_MISS_COLORS[this._pickIndex(MEMORY_MISS_COLORS.length)];
    const missCreature = MEMORY_MISS_CREATURES[this._pickIndex(MEMORY_MISS_CREATURES.length)];
    this.status = "missed";
    this.lastMiss = {
      expected: expected ? { ...expected } : null,
      actual: norm,
      color: missColor,
      creature: missCreature,
      stepIndex: this.stepIndex,
    };
    return {
      accepted: true,
      result: "miss",
      expected: expected ? { ...expected } : null,
      actual: norm,
      missColor,
      missCreature,
      snapshot: this.getSnapshot(),
    };
  }

  getSnapshot() {
    return {
      status: this.status,
      round: this.round,
      score: this.score,
      bestScore: this.bestScore,
      stepIndex: this.stepIndex,
      sequenceLength: this.sequence.length,
      sequence: this.sequence.map((st) => ({ ...st })),
      lastHit: this.lastHit ? { ...this.lastHit, step: { ...this.lastHit.step } } : null,
      lastMiss: this.lastMiss ? { ...this.lastMiss } : null,
    };
  }
}
