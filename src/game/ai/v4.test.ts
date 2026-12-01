import assert from 'node:assert/strict';
import test from 'node:test';
import { Direction, GameState, Position, Snake } from '../../types/game';
import { createInitialState, DEFAULT_SETTINGS, getNextHeadPosition, isCellInArena, isOppositeDirection, processGameTick, queueSnakeDirection } from '../engine';
import { V4_PROFILE } from './brains/v4';
import { calculateAIMove as greedyMove } from './greedy';
import { buildAIPlan, calculateAIMoveCandidates, imminentStepLosingReachable } from './index';
import { advanceSim, buildAIPlan as planWithProfile } from './planner';
import { floodFillArea } from './shared/rating';
import { ALL_DIRECTIONS, getOpponentBodyThreat, initialSim, posKey, simToGameState } from './shared/sim';
import suppliedBoards from './fixtures/v4-boards.json' with { type: 'json' };

type BoardSnake = Pick<Snake, 'id' | 'body' | 'direction'> & Partial<Snake>;
type ReplayBoard = Pick<GameState, 'phase' | 'tick' | 'round' | 'ringInset' | 'tokens'> & {
  board: string;
  gridSize: number;
  snakes: BoardSnake[];
};

function board(snakes: BoardSnake[], fields: Partial<GameState>): GameState {
  return {
    ...createInitialState(), phaseTurnsRemaining: 20, round: 3, ...fields,
    snakes: snakes.map(s => ({
      name: s.id, score: 0, skillPoints: 0, tokensSinceLock: 0, isAlive: true,
      color: '#000', queuedDirection: null, equippedSkill: null, pendingSkill: null, ...s,
    })),
  };
}

const argsFor = (gameState: GameState) => ({
  gameState, gridSize: 8, botRole: 'p2', difficulty: 'HARD' as const, aiStyle: 'v4', raceTurns: 20,
});
const positions = (...cells: [number, number][]): Position[] => cells.map(([x, y]) => ({ x, y }));

// Replay the returned moves against the same visible-board opponent, then
// measure the actual endpoint independently of the planner's cached scores.
function endpoint(state: GameState, moves: { direction: Direction }[]) {
  let sim = initialSim(state);
  const eats: Position[] = [];
  for (const { direction } of moves) {
    const outcome = advanceSim(state, sim, 8, 'p2', direction);
    sim = outcome.sim;
    if (outcome.botAteCell) eats.push(outcome.botAteCell);
  }
  const view = simToGameState(state, sim);
  const bot = view.snakes.find(s => s.id === 'p2')!;
  const blocked = new Set(view.walls?.map(posKey));
  for (const s of view.snakes) {
    for (const key of getOpponentBodyThreat(s, view.tokens)) blocked.add(key);
  }
  const exits = ALL_DIRECTIONS.filter(dir => {
    const cell = getNextHeadPosition(bot.body[0], dir);
    return !isOppositeDirection(dir, bot.direction) && isCellInArena(cell, 8, view.ringInset)
      && !blocked.has(posKey(cell)) && floodFillArea(cell, view, 8, bot) >= bot.body.length;
  });
  return { eats, exits: exits.length, length: bot.body.length, area: floodFillArea(bot.body[0], view, 8, bot) };
}

const lockRatings: Record<string, { dir: Direction; score: number }[]> = {
  '20261127-1505 t50': [{ dir: 'RIGHT', score: -9943.5 }],
  '20261127-1522 t71': [{ dir: 'LEFT', score: -9943 }],
  '20261129-0041 t52': [],
  '20261129-0042 t36': [{ dir: 'UP', score: -9790 }, { dir: 'RIGHT', score: -9851 }],
  '20261129-0047 t64': [],
};

for (const { board: name, snakes, ...fields } of suppliedBoards as ReplayBoard[]) {
  const state = board(snakes, fields);
  const args = argsFor(state);
  if (name in lockRatings) {
    test(`${name} reproduces the Hard lock-tick ratings and least-bad move`, () => {
      const rated = calculateAIMoveCandidates(state, 8, 'p2', 'HARD');
      assert.deepEqual(rated, lockRatings[name]);
      assert.ok(rated.every(m => imminentStepLosingReachable(state, 8, 'p2', m.dir, 'constrictor', 'HARD')));
      const result = buildAIPlan(args);
      assert.equal(result.lockCount, 1);
      assert.deepEqual(result.plan[0], buildAIPlan({ ...args, aiStyle: 'constrictor' }).plan[0]);
    });
  } else {
    test(`${name} takes a rated escape and ends with room and two flood-verified exits`, () => {
      const { plan } = buildAIPlan(args);
      assert.ok(plan.length > 0 && plan.length <= 6);
      const first = plan[0].direction;
      assert.ok(calculateAIMoveCandidates(state, 8, 'p2', 'HARD').some(m => m.dir === first));
      assert.equal(imminentStepLosingReachable(state, 8, 'p2', first, 'v4', 'HARD'), false);
      const end = endpoint(state, plan);
      assert.ok(end.exits >= 2, `only ${end.exits} exits`);
      assert.ok(end.area >= end.length + 2, `area ${end.area}, length ${end.length}`);
    });
  }
}

// Constructed scenarios below are separate from the ten replay snapshots.
const rival: BoardSnake = { id: 'p1', direction: 'LEFT', body: positions([6, 6], [7, 6], [7, 7]) };
const racer: BoardSnake = {
  id: 'p2', direction: 'RIGHT', body: positions([2, 3], [1, 3], [0, 3], [0, 4], [1, 4], [2, 4]),
  score: 3, skillPoints: 3,
};

test('v4 locks the safe three-token route and earns six SP in the turn-based engine', () => {
  const state = board([rival, racer], {
    tokens: positions([2, 2], [3, 3], [4, 3], [5, 3]),
    campaignTokenRules: { count: 4, mode: 'FIXED_SET', respawn: false, tokensEatenInRound: 0 },
  });
  const { plan, lockCount } = buildAIPlan(argsFor(state));
  assert.equal(plan.length, 6);
  assert.equal(lockCount, 6);
  const end = endpoint(state, plan);
  assert.equal(end.eats.length, 3);
  assert.ok(end.exits >= 2 && end.area >= end.length + 2);

  function drive(directions: Direction[]) {
    let live = structuredClone(state);
    for (const direction of directions) {
      const [human, bot] = live.snakes;
      const opponentMove = greedyMove(live, 8, human.id, 'HARD');
      assert.ok(opponentMove);
      queueSnakeDirection(human, opponentMove);
      queueSnakeDirection(bot, direction);
      live = processGameTick(live, { ...DEFAULT_SETTINGS, shrinkEnabled: false }, 0).nextState;
      assert.ok(live.snakes.every(s => s.isAlive));
    }
    return live.snakes[1];
  }
  const chained = drive(plan.slice(0, lockCount).map(e => e.direction));
  assert.equal(chained.tokensSinceLock, 3);
  assert.equal(chained.skillPoints - state.snakes[1].skillPoints, 6);
  assert.equal(drive(['UP', 'UP', 'UP', 'RIGHT', 'RIGHT', 'DOWN']).tokensSinceLock, 1);
});

test('two eats and a safe finish extend a normally one-move lock up to the score cap', () => {
  const state = board([rival, {
    ...racer, body: positions([2, 0], [1, 0], [1, 1], [2, 1], [3, 1], [4, 1]),
    score: 1, startingScore: 1, startLength: 6,
  }], { tokens: positions([3, 0], [4, 0], [5, 0]) });
  const args = argsFor(state);
  const result = buildAIPlan(args);
  const ordinary = planWithProfile(args, { ...V4_PROFILE, chainLockMinEats: undefined });
  assert.deepEqual(result.plan, ordinary.plan);
  assert.equal(ordinary.lockCount, 1);
  assert.equal(endpoint(state, result.plan).eats.length, 2);
  assert.equal(result.lockCount, Math.min(result.plan.length, 3 + state.snakes[1].score));
  assert.equal(result.lockCount, 4);
});

test('even a highly rewarded eat loses to an open finish when it strands the grown body', () => {
  const state = board([{ id: 'p2', direction: 'UP', body: positions([3, 3], [3, 4], [3, 5]) }], {
    round: 2, tokens: positions([2, 3]), walls: positions([0, 2], [1, 2], [2, 2], [0, 4], [1, 4], [2, 4]),
  });
  const args = argsFor(state);
  const pocket = endpoint(state, [{ direction: 'LEFT' }]);
  assert.equal(pocket.eats.length, 1);
  assert.ok(pocket.area < pocket.length + 2 && pocket.exits === 0);
  assert.notEqual(buildAIPlan(args).plan[0].direction, 'LEFT');

  const expensiveEat = { ...V4_PROFILE, maxSimDepth: 1, earlyTokenBonus: 10000 };
  const unchecked = planWithProfile(args, { ...expensiveEat, routeEndLibertyMargin: undefined, routeEndExitPenalty: 0 });
  assert.equal(unchecked.plan[0].direction, 'LEFT');
  const open = endpoint(state, planWithProfile(args, expensiveEat).plan);
  assert.ok(open.area >= open.length + 2 && open.exits >= 2);
});

test('the early-race bonus claims an adjacent token on rounds one and two', () => {
  const state = board([{ ...rival, body: positions([1, 5], [2, 5]), skillPoints: 7, score: 5 }, racer], {
    tokens: positions([2, 2], [5, 5]),
  });
  const laterPlan = buildAIPlan(argsFor(state)).plan;
  assert.equal(endpoint(state, laterPlan).eats.length, 0);
  for (const round of [1, 2]) {
    const early = { ...state, round };
    const earlyPlan = buildAIPlan(argsFor(early)).plan;
    assert.equal(earlyPlan[0].direction, 'UP');
    assert.equal(endpoint(early, earlyPlan).eats.length, 1);
    assert.deepEqual(planWithProfile(argsFor(early), { ...V4_PROFILE, earlyTokenBonus: 0 }).plan, laterPlan);
  }
});

test('an open first eat can set up a fresh cluster, and an existing intent cannot collect that setup twice', () => {
  const state = board([{ id: 'p2', direction: 'UP', body: positions([3, 3], [3, 4], [3, 5]) }], {
    round: 2, tokens: positions([2, 3], [4, 3], [6, 3], [6, 2]),
  });
  const args = argsFor(state);
  const oneStep = { ...V4_PROFILE, maxSimDepth: 1, intentStepBonus: 0 };
  assert.equal(planWithProfile(args, { ...oneStep, setupValueDiscount: 0 }).plan[0].direction, 'RIGHT');
  // Eating left keeps the other three tokens connected for the following lock.
  assert.equal(planWithProfile(args, oneStep).plan[0].direction, 'LEFT');
  const intent = {
    tokenKeys: ['6,3', '6,2'], anchor: { x: 6, y: 3 }, createdTick: 0, lastDistance: 3, locksWithoutProgress: 0,
  };
  assert.equal(planWithProfile({ ...args, intent }, oneStep).plan[0].direction, 'RIGHT');
});

test('route-end coverage prices the projected stronger opponent and ignores its hidden inputs', () => {
  const state = board([{ ...rival, body: positions([1, 0], [2, 0]), skillPoints: 7, score: 5 }, racer], {
    tokens: positions([2, 2], [5, 5]),
  });
  const args = argsFor(state);
  const oneStep = { ...V4_PROFILE, maxSimDepth: 1 };
  assert.equal(planWithProfile(args, { ...oneStep, coveragePenalty: 0 }).plan[0].direction, 'UP');
  const avoid = planWithProfile(args, oneStep);
  assert.equal(avoid.plan[0].direction, 'RIGHT');
  const hidden = structuredClone(state);
  hidden.snakes[0].queuedDirection = 'DOWN';
  hidden.snakes[0].pendingSkill = { skillId: 'dart', direction: 'DOWN' };
  assert.deepEqual(planWithProfile(argsFor(hidden), oneStep), avoid);

  // The eat brings the bot level on SP and its longer body then wins the trade.
  const catchUp = structuredClone(state);
  catchUp.snakes[0].skillPoints = 4;
  assert.equal(planWithProfile(argsFor(catchUp), oneStep).plan[0].direction, 'UP');
});
