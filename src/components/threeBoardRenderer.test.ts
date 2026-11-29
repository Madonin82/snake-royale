import assert from 'node:assert/strict';
import test from 'node:test';
import { createInitialState, DEFAULT_SETTINGS } from '../game/engine';
import { getTheme } from '../game/themes';
import type { BoardRenderProps } from './GameBoard';
import { boardAnimation, cellToWorld, describeBoard } from './threeBoardRenderer';

function boardProps(gridSize = 8): BoardRenderProps {
  const settings = { ...DEFAULT_SETTINGS, gridSize };
  return { settings, gameState: createInitialState(settings), theme: getTheme() };
}

for (const size of [8, 12, 16]) {
  test(`${size}×${size} cell centers map back to the same pointer cells with row zero at the top`, () => {
    const edge = (size - 1) / 2;
    assert.deepEqual(cellToWorld({ x: 0, y: 0 }, size), { x: -edge, y: edge });
    assert.deepEqual(cellToWorld({ x: size - 1, y: size - 1 }, size), { x: edge, y: -edge });
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const world = cellToWorld({ x, y }, size);
        assert.equal(world.x + size / 2, x + 0.5);
        assert.equal(size / 2 - world.y, y + 0.5);
      }
    }
  });
}

test('telegraph switches on the 200 ms boundaries', () => {
  assert.deepEqual([0, 199, 200, 399, 400, 599, 600].map(t => boardAnimation(t, false).telegraphVisible),
    [true, true, false, false, true, true, false]);
});

test('token pulse and endpoint alpha have their own periods and amplitudes', () => {
  const close = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) < 1e-12);
  close(boardAnimation(0, false).tokenPulse, 0.94);
  close(boardAnimation(120 * Math.PI, false).tokenPulse, 1);
  close(boardAnimation(360 * Math.PI, false).tokenPulse, 0.88);
  close(boardAnimation(0, false).endpointAlpha, 0.18);
  close(boardAnimation(100 * Math.PI, false).endpointAlpha, 0.30);
  close(boardAnimation(300 * Math.PI, false).endpointAlpha, 0.06);
});

test('disabled animations show the full token, steady warning and fixed endpoint wash', () => {
  for (const time of [0, 240, 12345]) {
    assert.deepEqual(boardAnimation(time, true), { telegraphVisible: true, tokenPulse: 1, endpointAlpha: 0.25 });
  }
});

test('tokens, closed ring, warning ring and campaign walls come from the displayed state', () => {
  const props = boardProps(12);
  Object.assign(props.gameState, {
    gridSize: 8, ringInset: 1, isTelegraphingShrink: true, telegraphRingInset: 2,
    walls: [{ x: 3, y: 4 }], tokens: [{ x: 3, y: 3 }, { x: 4, y: 3 }],
  });
  const board = describeBoard(props);
  assert.equal(board.gridSize, 8);
  assert.deepEqual(board.tokens, [{ x: 3, y: 3 }, { x: 4, y: 3 }]);
  assert.deepEqual(board.campaignWalls, [{ x: 3, y: 4 }]);
  assert.equal(board.shrinkWalls.length, 28);
  assert.equal(board.telegraph.length, 20);
  assert.ok(board.shrinkWalls.every(({ x, y }) => x === 0 || x === 7 || y === 0 || y === 7));
  assert.ok(board.telegraph.every(({ x, y }) => Math.min(x, y, 7 - x, 7 - y) === 1));
  props.gameState.gridSize = undefined;
  props.gameState.isTelegraphingShrink = false;
  assert.equal(describeBoard(props).gridSize, 12);
  assert.deepEqual(describeBoard(props).telegraph, []);
});

test('rattle replaces the mirrored wall, keeps the owner seat and supports ownerless replays', () => {
  const props = boardProps();
  props.gameState.snakes[0].isAlive = false;
  const owned = { x: 2, y: 1, ownerId: 'p2' };
  const ownerless = { x: 4, y: 2 };
  const unknown = { x: 3, y: 5, ownerId: 'missing' };
  const ordinary = { x: 3, y: 1 };
  props.gameState.rattleWalls = [owned, ownerless, unknown];
  props.gameState.walls = [owned, ordinary, ownerless, unknown];
  const board = describeBoard(props);
  assert.deepEqual(board.campaignWalls, [ordinary]);
  assert.deepEqual(board.rattleWalls, [
    { cell: owned, color: props.theme.players[1].rattleWall },
    { cell: ownerless, color: props.theme.board.rattleFallback },
    { cell: unknown, color: props.theme.board.rattleFallback },
  ]);
  props.theme = getTheme('classic');
  props.gameState.snakes[1].color = '#987654';
  assert.equal(describeBoard(props).rattleWalls[0].color, '#987654');
});

test('plans retain their endpoint and per-seat ink, while a lock takes precedence even when empty', () => {
  const props = boardProps();
  const plan = [{ x: 3, y: 2 }, { x: 3, y: 3 }];
  const locked = [{ x: 4, y: 4 }];
  props.plannedPaths = { p1: plan, p2: [{ x: 6, y: 5 }] };
  props.lockedPaths = { p2: locked };
  const board = describeBoard(props);
  assert.deepEqual(board.planned, [{ cells: plan, color: 0x1f6e58, firstPlayer: true }]);
  assert.deepEqual(board.locked, [{ cells: locked, color: 0xa84a22, firstPlayer: false }]);
  props.lockedPaths.p1 = [];
  assert.deepEqual(describeBoard(props).planned, []);
});

test('seat pips use the palette accent where present and keep original Classic heads unmarked', () => {
  const props = boardProps();
  for (const name of ['warm-cream', 'sepia', 'pocket-gray', 'classic']) {
    props.theme = getTheme(name);
    const { bodies } = describeBoard(props);
    assert.equal(bodies[1].seatPip, name === 'classic' ? undefined : props.theme.players[1].accent);
  }
});

test('dead snakes fade to the palette shade with a direction marker except during their fatal lunge or flash', () => {
  const props = boardProps();
  const snake = props.gameState.snakes[0];
  snake.isAlive = false;
  snake.deathPosition = { x: -1, y: 2 };
  const dead = describeBoard(props);
  assert.equal(dead.bodies[0].opacity, 0.72);
  assert.equal(dead.bodies[0].head, props.theme.board.deadSnake);
  assert.equal(dead.bodies[1].opacity, 1);
  assert.deepEqual(dead.deathMarkers, [{ cell: snake.body[0], direction: snake.direction }]);
  props.fatalMoveAnimating = [snake.id];
  const fatal = describeBoard(props);
  assert.equal(fatal.bodies[0].fatal, true);
  assert.equal(fatal.bodies[0].opacity, 1);
  assert.equal(fatal.bodies[0].head, props.theme.players[0].head);
  assert.deepEqual(fatal.deathMarkers, []);

  props.fatalMoveAnimating = [];
  for (const kind of ['DEATH', 'BOSS_DEATH'] as const) {
    props.hitstop = { kind, durationMs: 300, flashCells: [snake.deathPosition] };
    const flash = describeBoard(props);
    assert.equal(flash.bodies[0].opacity, 1);
    assert.deepEqual(flash.deathFlash, [{ x: 0, y: 2 }]);
    assert.deepEqual(flash.deathMarkers, []);
  }
  props.hitstop = { kind: 'DEATH', durationMs: 300, flashCells: [{ x: 6, y: 6 }] };
  assert.equal(describeBoard(props).bodies[0].opacity, 0.72);
  snake.body = [];
  assert.deepEqual(describeBoard(props).deathMarkers[0].cell, snake.deathPosition);
});

test('dart hitstop fades and clamps trail heads, and denied cells survive every hitstop kind', () => {
  const props = boardProps();
  props.gameState.dartTrail = [{ snakeId: 'p2', cells: [{ x: 0, y: 10 }, { x: 4, y: 4 }] }];
  props.deniedCells = [{ x: 1, y: 2 }];
  props.hitstop = { kind: 'DART', durationMs: 150, flashCells: [] };
  const dart = describeBoard(props);
  const color = props.theme.players[1].dartTrail;
  assert.deepEqual(dart.dartTrail, [
    { cell: { x: 0, y: 7 }, color, opacity: 0.25 }, { cell: { x: 4, y: 4 }, color, opacity: 0.425 },
  ]);
  assert.deepEqual(dart.deniedCells, props.deniedCells);
  props.hitstop = { kind: 'TOKEN', durationMs: 100, flashCells: [] };
  assert.deepEqual(describeBoard(props).dartTrail, []);
  assert.deepEqual(describeBoard(props).deniedCells, props.deniedCells);
});
