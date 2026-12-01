import { DEFAULT_SETTINGS, createInitialState, getNextHeadPosition, spawnTokens } from '../game/engine';
import { Direction, GameSettings, GameState, Position } from '../types/game';
import { createCampaignObjectives } from '../game/objectives';
import { CampaignLevel, SpawnConfig } from './levelSchema';

let campaignPlaytestLevel: CampaignLevel | null = null;

const OPPOSITE_DIRECTION: Record<Direction, Direction> = {
  UP: 'DOWN',
  RIGHT: 'LEFT',
  DOWN: 'UP',
  LEFT: 'RIGHT',
};

const DIRECTIONS: Direction[] = ['UP', 'RIGHT', 'DOWN', 'LEFT'];

export function isSpawnEnabled(spawn: SpawnConfig): boolean {
  return spawn.enabled !== false;
}

export function getEnabledSpawns(level: CampaignLevel): SpawnConfig[] {
  return level.spawns.filter(isSpawnEnabled);
}

export function getExportableCampaignLevel(level: CampaignLevel): CampaignLevel {
  return {
    ...level,
    skillsAvailable: level.skillsAvailable ?? 'after_race',
    spawns: getEnabledSpawns(level).map(({ enabled: _enabled, name, ...spawn }) => {
      const trimmedName = name?.trim();
      return {
        ...spawn,
        ...(trimmedName ? { name: trimmedName } : {}),
        equippedSkill: spawn.equippedSkill ?? (isAvalenaStyle(spawn.aiStyle) ? 'dart' : null),
      };
    }),
  };
}

export function isAvalenaStyle(style: SpawnConfig['aiStyle'] | undefined): boolean {
  return typeof style === 'string' && style.toLowerCase() === 'avalena';
}

export function setCampaignPlaytestLevel(level: CampaignLevel): void {
  campaignPlaytestLevel = structuredClone(level);
}

export function getCampaignPlaytestLevel(): CampaignLevel | null {
  return campaignPlaytestLevel;
}

export function getCampaignPlaytestSettings(level: CampaignLevel): GameSettings {
  const difficulty = {
    GREEDY: 'HARD',
    TURTLE: 'EASY',
    CUTOFF: 'MEDIUM',
    HEADHUNTER: 'HARD',
    PATROL: 'MEDIUM',
    AVALENA: 'HARD',
    avalena: 'HARD',
    OPPORTUNIST: 'HARD',
    opportunist: 'HARD',
    V2: 'HARD',
    v2: 'HARD',
    V3: 'HARD',
    v3: 'HARD',
    CONSTRICTOR: 'HARD',
    constrictor: 'HARD',
    V4: 'HARD',
    v4: 'HARD',
    LEGACY_EASY: 'EASY',
    legacy_easy: 'EASY',
    LEGACY_MEDIUM: 'MEDIUM',
    legacy_medium: 'MEDIUM',
    LEGACY_HARD: 'HARD',
    legacy_hard: 'HARD',
  } as const;

  const difficultyForStyle = (style: SpawnConfig['aiStyle']) => difficulty[style] ?? 'HARD';
  const aiSpawns = getEnabledSpawns(level).slice(1);
  return {
    ...DEFAULT_SETTINGS,
    gridSize: level.gridSize,
    raceTurns: level.phases.raceTurns,
    shrinkEveryTurns: level.phases.shrinkEveryTurns,
    shrinkEnabled: level.phases.shrinkEnabled ?? true,
    botDifficulty: difficultyForStyle(aiSpawns[0]?.aiStyle ?? 'GREEDY'),
    levelId: level.id,
    levelName: level.name,
    aiStyle: aiSpawns[0]?.aiStyle ?? 'GREEDY',
    campaignAiDifficulties: Object.fromEntries(
      aiSpawns.map((spawn, index) => [`p${index + 2}`, difficultyForStyle(spawn.aiStyle)]),
    ),
    campaignAiStyles: Object.fromEntries(
      aiSpawns.map((spawn, index) => [`p${index + 2}`, spawn.aiStyle]),
    ),
    skillsAvailable: level.skillsAvailable ?? 'after_race',
  };
}

export function createSpawnBody(
  spawn: SpawnConfig,
  gridSize: number,
  walls: Set<string>,
  occupied: Set<string>,
): Position[] {
  const length = spawn.startLength;
  const head = spawn.position;
  const cellKey = (position: Position) => `${position.x},${position.y}`;
  const isAvailable = (position: Position, path: Position[]) =>
    position.x >= 0 &&
    position.x < gridSize &&
    position.y >= 0 &&
    position.y < gridSize &&
    !walls.has(cellKey(position)) &&
    !occupied.has(cellKey(position)) &&
    !path.some(segment => segment.x === position.x && segment.y === position.y);

  if (!Number.isInteger(length) || length < 1) {
    throw new Error('SNAKE START LENGTH MUST BE A POSITIVE WHOLE NUMBER');
  }
  if (length > gridSize * gridSize - walls.size - occupied.size) {
    throw new Error('NOT ENOUGH OPEN CELLS TO FIT THE SNAKE START LENGTH');
  }
  if (!isAvailable(head, [])) {
    throw new Error('SNAKE SPAWN MUST BE INSIDE THE BOARD AND CLEAR OF WALLS');
  }

  const body = [head];
  const behindHead = getNextHeadPosition(head, OPPOSITE_DIRECTION[spawn.direction]);
  if (length > 1 && !isAvailable(behindHead, body)) {
    throw new Error('SNAKE SPAWN NEEDS AN OPEN CELL BEHIND ITS STARTING DIRECTION');
  }
  if (length > 1) body.push(behindHead);

  let searchNodes = 0;
  const extendBody = (): boolean => {
    if (body.length === length) return true;
    if (++searchNodes > 25000) return false;
    const tail = body[body.length - 1];
    for (const direction of DIRECTIONS) {
      const next = getNextHeadPosition(tail, direction);
      if (!isAvailable(next, body)) continue;
      body.push(next);
      if (extendBody()) return true;
      body.pop();
    }
    return false;
  };

  if (!extendBody()) {
    throw new Error('UNABLE TO FIT THE SNAKE START LENGTH AROUND THE WALLS');
  }
  return body;
}

export function createCampaignPlaytestState(
  level: CampaignLevel,
  settings: GameSettings = getCampaignPlaytestSettings(level),
  playerNames: { p1?: string; p2?: string } = { p1: 'PLAYER 1', p2: 'BOT' },
): GameState {
  const enabledSpawns = getEnabledSpawns(level);
  const walls = level.walls.map(wall => ({ ...wall }));
  const wallCells = new Set(walls.map(wall => `${wall.x},${wall.y}`));
  const initial = createInitialState(settings, playerNames);
  const colors = ['#0F380F', '#306230', '#8B1E0F', '#5B2C83'];
  const snakes = enabledSpawns.map((spawn, index) => {
    const occupied = new Set<string>();
    for (const previous of enabledSpawns.slice(0, index)) {
      const previousBody = previous.body
        ? previous.body.map(position => ({ ...position }))
        : createSpawnBody(previous, level.gridSize, wallCells, occupied);
      previousBody.forEach(position => occupied.add(`${position.x},${position.y}`));
    }
    const body = spawn.body
      ? spawn.body.map(position => ({ ...position }))
      : createSpawnBody(spawn, level.gridSize, wallCells, occupied);
    const template = initial.snakes[index] ?? initial.snakes[1];
    const avalena = index > 0 && isAvalenaStyle(spawn.aiStyle);
    const customName = spawn.name?.trim();
    const defaultName = index === 0 ? template.name : avalena ? 'AVALENA' : `BOT ${index + 1}`;
    return {
      ...template,
      id: `p${index + 1}`,
      name: (customName ? customName.toUpperCase() : defaultName).slice(0, 14),
      color: colors[index] ?? template.color,
      body,
      direction: spawn.direction,
      // START SCORE is tokens only. Skill points are a separate starting field —
      // no hardcoded default; the level editor's startingSkillPoints controls it.
      score: spawn.startingScore ?? 0,
      skillPoints: spawn.startingSkillPoints ?? 0,
      equippedSkill: spawn.equippedSkill ?? (avalena ? 'dart' : null),
      pendingSkill: null,
      startLength: body.length,
      startingScore: spawn.startingScore ?? 0,
    };
  });
  const occupied = new Set(snakes.flatMap(snake => snake.body.map(position => `${position.x},${position.y}`)));
  const tokens = level.tokens.positions.length > 0
    ? level.tokens.positions.slice(0, level.tokens.count).map(position => ({ ...position }))
    : spawnTokens(level.tokens.count, level.gridSize, 0, snakes, [], walls);

  for (const token of tokens) {
    const key = `${token.x},${token.y}`;
    if (
      token.x < 0 ||
      token.x >= level.gridSize ||
      token.y < 0 ||
      token.y >= level.gridSize ||
      wallCells.has(key) ||
      occupied.has(key)
    ) {
      throw new Error('TOKENS MUST BE INSIDE THE BOARD AND CLEAR OF SNAKES AND WALLS');
    }
    occupied.add(key);
  }

  return {
    ...initial,
    gridSize: level.gridSize,
    phase: 'RACING',
    snakes,
    tokens,
    totalThinkTime: Object.fromEntries(snakes.map(snake => [snake.id, 0])),
    readyConfirmed: Object.fromEntries(snakes.map(snake => [snake.id, true])),
    skillsAvailable: level.skillsAvailable ?? settings.skillsAvailable ?? 'after_race',
    campaignTokenRules: {
      count: level.tokens.positions.length > 0 ? tokens.length : level.tokens.count,
      respawn: level.tokens.mode !== 'FIXED_SET' && level.tokens.respawn,
      mode: level.tokens.mode,
      tokensEatenInRound: 0,
    },
    campaignObjectives: createCampaignObjectives(
      level.objectives.primary,
      level.objectives.bonus,
      snakes[0]?.score ?? 0,
      snakes[1]?.score ?? 0,
      snakes[0]?.spEarned ?? 0,
      snakes[1]?.spEarned ?? 0,
      level.objectives.required,
    ),
    walls,
  };
}

export function parseCampaignLevelJson(jsonText: string): CampaignLevel {
  const parsed = JSON.parse(jsonText) as CampaignLevel;
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    !parsed.id ||
    !parsed.name ||
    typeof parsed.gridSize !== 'number' ||
    !Array.isArray(parsed.walls) ||
    !Array.isArray(parsed.spawns) ||
    !parsed.tokens ||
    typeof parsed.tokens.count !== 'number' ||
    !Array.isArray(parsed.tokens.positions)
  ) {
    throw new Error('INVALID LEVEL SCHEMA: MISSING REQUIRED FIELDS');
  }
  const enabledSpawns = getEnabledSpawns(parsed);
  if (enabledSpawns.length < 2) {
    throw new Error('CUSTOM LEVEL REQUIRES AT LEAST 2 ENABLED SPAWNS');
  }
  return {
    ...parsed,
    skillsAvailable: parsed.skillsAvailable ?? 'after_race',
    spawns: parsed.spawns.map(spawn => ({
      ...spawn,
      enabled: spawn.enabled !== false,
      startingScore: spawn.startingScore ?? 0,
      startingSkillPoints: spawn.startingSkillPoints ?? (isAvalenaStyle(spawn.aiStyle) ? 3 : 0),
      aiStyle: spawn.aiStyle ?? 'GREEDY',
      equippedSkill: spawn.equippedSkill ?? (isAvalenaStyle(spawn.aiStyle) ? 'dart' : null),
    })),
    tokens: {
      ...parsed.tokens,
      mode: parsed.tokens.mode ?? 'ESCALATING',
      respawn: parsed.tokens.mode === 'FIXED_SET' ? false : Boolean(parsed.tokens.respawn),
    },
  };
}

export function getMultiplayerCustomLevelSettings(
  level: CampaignLevel,
  baseSettings: GameSettings = DEFAULT_SETTINGS,
): GameSettings {
  return {
    ...baseSettings,
    gridSize: level.gridSize,
    raceTurns: level.phases?.raceTurns ?? baseSettings.raceTurns,
    shrinkEveryTurns: level.phases?.shrinkEveryTurns ?? baseSettings.shrinkEveryTurns,
    shrinkEnabled: level.phases?.shrinkEnabled ?? baseSettings.shrinkEnabled ?? true,
    levelId: level.id,
    levelName: level.name,
    skillsAvailable: level.skillsAvailable ?? baseSettings.skillsAvailable ?? 'after_race',
  };
}

export function createMultiplayerCustomLevelState(
  level: CampaignLevel,
  settings: GameSettings = getMultiplayerCustomLevelSettings(level),
  playerNames: { p1?: string; p2?: string } = { p1: 'PLAYER 1', p2: 'PLAYER 2' },
): GameState {
  // Cap at 2 players online — use the first 2 enabled spawns, ignore extras silently.
  const twoSpawns = getEnabledSpawns(level).slice(0, 2);
  if (twoSpawns.length < 2) {
    throw new Error('CUSTOM LEVEL REQUIRES AT LEAST 2 ENABLED SPAWNS');
  }

  const effectiveSettings = getMultiplayerCustomLevelSettings(level, settings);
  const walls = level.walls.map(wall => ({ ...wall }));
  const wallCells = new Set(walls.map(wall => `${wall.x},${wall.y}`));
  const initial = createInitialState(effectiveSettings, playerNames);
  const colors = ['#0F380F', '#306230'];

  const snakes = twoSpawns.map((spawn, index) => {
    const occupied = new Set<string>();
    for (const previous of twoSpawns.slice(0, index)) {
      const previousBody = previous.body
        ? previous.body.map(position => ({ ...position }))
        : createSpawnBody(previous, level.gridSize, wallCells, occupied);
      previousBody.forEach(position => occupied.add(`${position.x},${position.y}`));
    }
    const body = spawn.body
      ? spawn.body.map(position => ({ ...position }))
      : createSpawnBody(spawn, level.gridSize, wallCells, occupied);
    const template = initial.snakes[index];
    const seatName = index === 0
      ? (playerNames.p1 || 'PLAYER 1').toUpperCase().slice(0, 14)
      : (playerNames.p2 || 'PLAYER 2').toUpperCase().slice(0, 14);
    return {
      ...template,
      id: index === 0 ? 'p1' : 'p2',
      name: seatName,
      color: colors[index] ?? template.color,
      body,
      direction: spawn.direction,
      queuedDirection: null,
      score: spawn.startingScore ?? 0,
      skillPoints: spawn.startingSkillPoints ?? 0,
      isAlive: true,
      equippedSkill: spawn.equippedSkill ?? (isAvalenaStyle(spawn.aiStyle) ? 'dart' : null),
      pendingSkill: null,
      startLength: body.length,
      startingScore: spawn.startingScore ?? 0,
    };
  });

  const occupied = new Set(snakes.flatMap(snake => snake.body.map(position => `${position.x},${position.y}`)));
  const tokens = level.tokens.positions.length > 0
    ? level.tokens.positions.slice(0, level.tokens.count).map(position => ({ ...position }))
    : spawnTokens(level.tokens.count, level.gridSize, 0, snakes, [], walls);

  for (const token of tokens) {
    const key = `${token.x},${token.y}`;
    if (
      token.x < 0 ||
      token.x >= level.gridSize ||
      token.y < 0 ||
      token.y >= level.gridSize ||
      wallCells.has(key) ||
      occupied.has(key)
    ) {
      throw new Error('TOKENS MUST BE INSIDE THE BOARD AND CLEAR OF SNAKES AND WALLS');
    }
    occupied.add(key);
  }

  return {
    ...initial,
    gridSize: level.gridSize,
    phase: 'RACING',
    snakes,
    tokens,
    totalThinkTime: Object.fromEntries(snakes.map(snake => [snake.id, 0])),
    readyConfirmed: Object.fromEntries(snakes.map(snake => [snake.id, false])),
    skillsAvailable: level.skillsAvailable ?? effectiveSettings.skillsAvailable ?? 'after_race',
    campaignTokenRules: {
      count: level.tokens.positions.length > 0 ? tokens.length : level.tokens.count,
      respawn: level.tokens.mode !== 'FIXED_SET' && level.tokens.respawn,
      mode: level.tokens.mode,
      tokensEatenInRound: 0,
    },
    walls,
  };
}
