import assert from 'node:assert/strict';
import test from 'node:test';
import { createInitialState, DEFAULT_SETTINGS } from './engine';
import { createReplayDataObject, parseAndValidateReplayData, TurnDecision } from './replayFile';

const states = [createInitialState(), { ...createInitialState(), tick: 1 }];

test('replay v2 exports and parses decision metadata', () => {
  const decisions: TurnDecision[] = [
    { tick: 1, seat: 'p1', queue: ['UP', 'LEFT'], lockedAt: 1000, autoLock: false },
    { tick: 1, seat: 'p2', queue: ['RIGHT'], lockedAt: 1010, autoLock: true },
  ];
  const agentDriven = { p1: false, p2: true };
  const replay = createReplayDataObject(states, DEFAULT_SETTINGS, decisions, agentDriven);

  assert.equal(replay.version, 2);
  assert.deepEqual(
    parseAndValidateReplayData(JSON.stringify(replay)),
    {
      states: replay.states,
      settings: replay.settings,
      decisions,
      agentDriven,
    },
  );
});

test('replay settings retain campaign level and AI style metadata', () => {
  const settings = {
    ...DEFAULT_SETTINGS,
    levelId: 'boss-01',
    levelName: 'THE BOSS',
    aiStyle: 'HEADHUNTER' as const,
  };
  const replay = createReplayDataObject(states, settings, [], { p1: false, p2: false });

  assert.equal(replay.settings.levelId, 'boss-01');
  assert.equal(replay.settings.levelName, 'THE BOSS');
  assert.equal(replay.settings.aiStyle, 'HEADHUNTER');
  assert.deepEqual(parseAndValidateReplayData(JSON.stringify(replay)).settings, replay.settings);
});

test('legacy replay v1 defaults decision metadata', () => {
  const replay = {
    format: 'snake-royale-replay',
    version: 1,
    states,
  };

  const parsed = parseAndValidateReplayData(JSON.stringify(replay));

  assert.deepEqual(parsed.decisions, []);
  assert.deepEqual(parsed.agentDriven, { p1: false, p2: false });
});

test('replays identify the primary bot in quickplay and with campaign seat overrides', () => {
  const hard = { ...DEFAULT_SETTINGS, botDifficulty: 'HARD' as const };
  const quickplay = createReplayDataObject(states, hard, [], { p1: false, p2: true });
  assert.equal(quickplay.settings.aiStyle, undefined);
  assert.equal(quickplay.settings.botDifficulty, 'HARD');
  assert.equal(quickplay.settings.brainId, 'constrictor');

  const campaign = createReplayDataObject(states, {
    ...DEFAULT_SETTINGS,
    aiStyle: 'GREEDY',
    campaignAiDifficulties: { p2: 'HARD', p3: 'EASY' },
    campaignAiStyles: { p2: 'v4', p3: 'TURTLE' },
  }, [], { p1: false, p2: true });
  const parsed = parseAndValidateReplayData(JSON.stringify(campaign));
  assert.equal(parsed.settings?.aiStyle, 'GREEDY');
  assert.equal(parsed.settings?.botDifficulty, 'HARD');
  assert.equal(parsed.settings?.brainId, 'v4');
});

test('older v2 settings without brain attribution still round-trip', () => {
  const replay = createReplayDataObject(states, DEFAULT_SETTINGS, [], { p1: false, p2: true });
  const { brainId, botDifficulty, ...oldSettings } = replay.settings;
  const parsed = parseAndValidateReplayData(JSON.stringify({ ...replay, settings: oldSettings }));
  assert.deepEqual(parsed.settings, oldSettings);
  assert.deepEqual(parsed.states, states);
});

test('replay v2 rejects malformed decision metadata', () => {
  const replay = createReplayDataObject(states, DEFAULT_SETTINGS, [], { p1: false, p2: false });

  assert.throws(
    () => parseAndValidateReplayData(JSON.stringify({ ...replay, decisions: [{ tick: 1, seat: 'p1' }] })),
    /That file isn't a Snake Royale replay/,
  );
});
