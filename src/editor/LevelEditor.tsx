import React, { useState, useRef, useEffect, useCallback } from 'react';
import { CampaignObjective, Position, Direction, SkillId, SkillsAvailableConfig } from '../types/game';
import { parseCampaignObjective } from '../game/objectives';
import { getHudStyle, getPlayerColorPalette } from '../game/playerColors';
import type { GraphicsTheme } from '../game/themes';
import { CampaignLevel } from './levelSchema';
import {
  createCampaignPlaytestState,
  createSpawnBody,
  getCampaignPlaytestLevel,
  getExportableCampaignLevel,
  isAvalenaStyle,
  isSpawnEnabled,
  setCampaignPlaytestLevel,
} from './playtestSession';

type Tool = 'WALL' | 'TOKEN' | 'ERASER' | `SPAWN_${number}` | `PAINT_${number}`;
type ObjectiveKind = CampaignObjective['kind'];

const OBJECTIVE_OPTIONS: Array<{
  kind: ObjectiveKind;
  label: string;
  hasParam: boolean;
  defaultTarget: number;
}> = [
  { kind: 'survival', label: 'SURVIVAL (LAST LIVING PLAYER WINS)', hasParam: false, defaultTarget: 0 },
  { kind: 'collect', label: 'COLLECT N TOKENS', hasParam: true, defaultTarget: 5 },
  { kind: 'first_to', label: 'FIRST TO N TOKENS', hasParam: true, defaultTarget: 10 },
  { kind: 'first_to_sp', label: 'FIRST TO N SP', hasParam: true, defaultTarget: 10 },
  { kind: 'survive', label: 'SURVIVE N TURNS', hasParam: true, defaultTarget: 30 },
  { kind: 'win_under', label: 'WIN IN UNDER N TURNS', hasParam: true, defaultTarget: 40 },
  { kind: 'shutout', label: 'SHUTOUT (NO PARAMETER)', hasParam: false, defaultTarget: 0 },
  { kind: 'outscore', label: 'OUTSCORE BY N', hasParam: true, defaultTarget: 5 },
];

function formatObjectiveString(kind: ObjectiveKind, target: number): string {
  if (kind === 'shutout') return 'SHUTOUT';
  if (kind === 'survival') return 'SURVIVAL';
  const safeTarget = Math.max(1, Math.floor(target) || 1);
  return `${kind.toUpperCase()}:${safeTarget}`;
}

function getObjectiveParts(text: string): { kind: ObjectiveKind; target: number } {
  const parsed = parseCampaignObjective(text);
  if (parsed) {
    return {
      kind: parsed.kind,
      target: parsed.kind === 'shutout' || parsed.kind === 'survival' ? 5 : parsed.target,
    };
  }
  return { kind: 'survival', target: 5 };
}

const NEXT_DIRECTION: Record<Direction, Direction> = {
  UP: 'RIGHT',
  RIGHT: 'DOWN',
  DOWN: 'LEFT',
  LEFT: 'UP',
};

const DIRECTION_ARROWS: Record<Direction, string> = {
  UP: '▲',
  RIGHT: '▶',
  DOWN: '▼',
  LEFT: '◀',
};

const getPaintedDirection = (body: Position[]): Direction | undefined => {
  if (body.length < 2) return undefined;
  const head = body[0];
  const neck = body[1];
  if (neck.x < head.x) return 'RIGHT';
  if (neck.x > head.x) return 'LEFT';
  if (neck.y < head.y) return 'DOWN';
  return 'UP';
};

const DEFAULT_LEVEL: CampaignLevel = {
  id: 'custom-stage-01',
  name: 'UNTITLED STAGE',
  description: 'SURVIVE AND OUTSLITHER THE OPPONENT IN THE ARENA.',
  gridSize: 8,
  walls: [],
  skillsAvailable: 'after_race',
  spawns: [
    { enabled: true, position: { x: 1, y: 1 }, direction: 'RIGHT', startLength: 3, startingScore: 0, startingSkillPoints: 0, aiStyle: 'GREEDY', equippedSkill: null },
    { enabled: true, position: { x: 6, y: 6 }, direction: 'LEFT', startLength: 3, startingScore: 0, startingSkillPoints: 0, aiStyle: 'GREEDY', equippedSkill: null },
    { enabled: true, position: { x: 1, y: 6 }, direction: 'UP', startLength: 3, startingScore: 0, startingSkillPoints: 0, aiStyle: 'TURTLE', equippedSkill: null },
    { enabled: false, position: { x: 6, y: 1 }, direction: 'DOWN', startLength: 3, startingScore: 0, startingSkillPoints: 0, aiStyle: 'TURTLE', equippedSkill: null },
  ],
  tokens: {
    positions: [],
    count: 2,
    respawn: true,
    mode: 'ESCALATING',
  },
  phases: {
    raceTurns: 40,
    shrinkEveryTurns: 6,
    shrinkEnabled: true,
  },
  objectives: {
    primary: 'SURVIVAL',
    required: [],
    bonus: [],
  },
};

const DEFAULT_LEVEL_STORAGE_KEY = 'snake-royale-editor-default-level';

function loadDefaultLevel(): CampaignLevel | null {
  try {
    const raw = localStorage.getItem(DEFAULT_LEVEL_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') return parsed as CampaignLevel;
  } catch {
    // Ignore corrupt storage
  }
  return null;
}

export const LevelEditor: React.FC<{ theme: GraphicsTheme }> = ({ theme }) => {
  const [level, setLevel] = useState<CampaignLevel>(() => getCampaignPlaytestLevel() ?? loadDefaultLevel() ?? { ...DEFAULT_LEVEL });
  const levelRef = useRef(level);
  levelRef.current = level;
  const [activeTool, setActiveTool] = useState<Tool>('WALL');
  const [isMouseDown, setIsMouseDown] = useState(false);
  const [requiredDraftKind, setRequiredDraftKind] = useState<ObjectiveKind>('first_to');
  const [requiredDraftTarget, setRequiredDraftTarget] = useState<number>(10);
  const [bonusDraftKind, setBonusDraftKind] = useState<ObjectiveKind>('first_to');
  const [bonusDraftTarget, setBonusDraftTarget] = useState<number>(10);
  const [statusMessage, setStatusMessage] = useState<string>('READY');
  const fileInputRef = useRef<HTMLInputElement>(null);
  const primaryParts = getObjectiveParts(level.objectives.primary);
  const updateSpawn = (index: number, changes: Partial<CampaignLevel['spawns'][number]>) => {
    setLevel(prev => ({
      ...prev,
      spawns: prev.spawns.map((spawn, spawnIndex) =>
        spawnIndex === index ? { ...spawn, ...changes } : spawn,
      ),
    }));
  };

  const handlePrimaryObjectiveChange = (kind: ObjectiveKind, target: number) => {
    const formatted = formatObjectiveString(kind, target);
    setLevel(prev => ({
      ...prev,
      objectives: {
        ...prev.objectives,
        primary: formatted,
      },
    }));
  };

  const handleAddRequiredObjective = () => {
    const formatted = formatObjectiveString(requiredDraftKind, requiredDraftTarget);
    setLevel(prev => ({
      ...prev,
      objectives: {
        ...prev.objectives,
        required: [...(prev.objectives.required ?? []), formatted],
      },
    }));
  };

  const handleRemoveRequiredObjective = (removeIndex: number) => {
    setLevel(prev => ({
      ...prev,
      objectives: {
        ...prev.objectives,
        required: (prev.objectives.required ?? []).filter((_, idx) => idx !== removeIndex),
      },
    }));
  };

  const handleAddBonusObjective = () => {
    const formatted = formatObjectiveString(bonusDraftKind, bonusDraftTarget);
    setLevel(prev => ({
      ...prev,
      objectives: {
        ...prev.objectives,
        bonus: [...prev.objectives.bonus, formatted],
      },
    }));
  };

  const handleRemoveBonusObjective = (removeIndex: number) => {
    setLevel(prev => ({
      ...prev,
      objectives: {
        ...prev.objectives,
        bonus: prev.objectives.bonus.filter((_, idx) => idx !== removeIndex),
      },
    }));
  };

  // Stop mouse painting on global mouseup
  useEffect(() => {
    const handleMouseUp = () => setIsMouseDown(false);
    window.addEventListener('mouseup', handleMouseUp);
    return () => window.removeEventListener('mouseup', handleMouseUp);
  }, []);

  const showStatus = (msg: string) => {
    setStatusMessage(msg);
    setTimeout(() => {
      setStatusMessage('READY');
    }, 3000);
  };

  // Handle cell click / drag paint
  const handleCellInteract = useCallback(
    (x: number, y: number, isInitialClick: boolean) => {
      if (activeTool === 'WALL' || activeTool === 'TOKEN') {
        const snakeOccupiesCell = levelRef.current.spawns.some(spawn =>
          isSpawnEnabled(spawn) &&
          (spawn.body ?? [spawn.position]).some(segment => segment.x === x && segment.y === y),
        );
        if (snakeOccupiesCell) {
          showStatus(`REMOVE THE SNAKE BEFORE PLACING A ${activeTool === 'WALL' ? 'WALL' : 'TOKEN'} HERE`);
          return;
        }
      }

      if (activeTool.startsWith('PAINT_')) {
        const prev = levelRef.current;
        const spawnIndex = Number(activeTool.slice('PAINT_'.length));
        const spawn = prev.spawns[spawnIndex];
        if (!spawn || !isSpawnEnabled(spawn)) return;
        const position = { x, y };
        const body = spawn.body ?? [];
        const wallCells = new Set(prev.walls.map(wall => `${wall.x},${wall.y}`));
        const occupiedByOtherSnake = prev.spawns.some((otherSpawn, index) => {
          if (index === spawnIndex || !isSpawnEnabled(otherSpawn)) return false;
          try {
            const occupied = new Set<string>();
            const preceding = prev.spawns.slice(0, index).filter(isSpawnEnabled);
            let otherBody: Position[] = [];
            for (const earlier of preceding) {
              otherBody = earlier.body
                ? earlier.body.map(segment => ({ ...segment }))
                : createSpawnBody(earlier, prev.gridSize, wallCells, occupied);
              otherBody.forEach(segment => occupied.add(`${segment.x},${segment.y}`));
            }
            otherBody = otherSpawn.body
              ? otherSpawn.body.map(segment => ({ ...segment }))
              : createSpawnBody(otherSpawn, prev.gridSize, wallCells, occupied);
            return otherBody.some(segment => segment.x === x && segment.y === y);
          } catch {
            return otherSpawn.position.x === x && otherSpawn.position.y === y;
          }
        });
        const rejection = prev.walls.some(wall => wall.x === x && wall.y === y)
          ? 'SNAKE BODY CANNOT OVERLAP A WALL'
          : prev.tokens.positions.some(token => token.x === x && token.y === y)
            ? 'SNAKE BODY CANNOT OVERLAP A TOKEN'
            : occupiedByOtherSnake
              ? 'SNAKE BODY CANNOT OVERLAP THE OTHER SNAKE'
              : body.some(segment => segment.x === x && segment.y === y)
                ? 'SNAKE BODY CANNOT OVERLAP ITSELF'
                : body.length > 0 &&
                  Math.abs(body[body.length - 1].x - x) + Math.abs(body[body.length - 1].y - y) !== 1
                  ? 'BODY SEGMENTS MUST BE CONTIGUOUS'
                  : null;

        if (x < 0 || x >= prev.gridSize || y < 0 || y >= prev.gridSize) {
          showStatus('SNAKE BODY MUST STAY INSIDE THE BOARD');
          return;
        }
        if (rejection) {
          showStatus(rejection);
          return;
        }
        if (!isInitialClick && !isMouseDown) return;

        const nextBody = [...body, position];
        const direction = getPaintedDirection(nextBody);
        const next = {
          ...prev,
          spawns: prev.spawns.map((currentSpawn, index) => index === spawnIndex
            ? {
                ...currentSpawn,
                position: body.length === 0 ? position : currentSpawn.position,
                startLength: nextBody.length,
                body: nextBody,
                ...(direction ? { direction } : {}),
              }
            : currentSpawn),
        };
        levelRef.current = next;
        setLevel(next);
        return;
      }

      setLevel((prev) => {
        const isWall = prev.walls.some((w) => w.x === x && w.y === y);
        const isToken = prev.tokens.positions.some((t) => t.x === x && t.y === y);
        const spawnIndex = activeTool.startsWith('SPAWN_') ? Number(activeTool.slice('SPAWN_'.length)) : -1;
        const clickedSpawnIndex = prev.spawns.findIndex(spawn =>
          isSpawnEnabled(spawn) && spawn.position.x === x && spawn.position.y === y,
        );

        if (activeTool === 'WALL') {
          if (isWall) return prev;
          return {
            ...prev,
            walls: [...prev.walls, { x, y }],
            tokens: {
              ...prev.tokens,
              positions: prev.tokens.positions.filter((t) => !(t.x === x && t.y === y)),
            },
          };
        }

        if (activeTool === 'TOKEN') {
          if (isToken) return prev;
          return {
            ...prev,
            walls: prev.walls.filter((w) => !(w.x === x && w.y === y)),
            tokens: {
              ...prev.tokens,
              positions: [...prev.tokens.positions, { x, y }],
            },
          };
        }

        if (activeTool === 'ERASER') {
          return {
            ...prev,
            walls: prev.walls.filter((w) => !(w.x === x && w.y === y)),
            tokens: {
              ...prev.tokens,
              positions: prev.tokens.positions.filter((t) => !(t.x === x && t.y === y)),
            },
            spawns: prev.spawns.map(spawn =>
              spawn.body?.some(segment => segment.x === x && segment.y === y)
                ? { ...spawn, body: undefined, startLength: 3 }
                : spawn,
            ),
          };
        }

        if (spawnIndex >= 0) {
          if (!isInitialClick) return prev;
          const spawn = prev.spawns[spawnIndex];
          if (!spawn || !isSpawnEnabled(spawn)) return prev;
          if (clickedSpawnIndex === spawnIndex) {
            if (spawn.body) return prev;
            return {
              ...prev,
              spawns: prev.spawns.map((currentSpawn, index) => index === spawnIndex
                ? { ...currentSpawn, direction: NEXT_DIRECTION[currentSpawn.direction] }
                : currentSpawn),
            };
          }
          return {
            ...prev,
            walls: prev.walls.filter((w) => !(w.x === x && w.y === y)),
            tokens: {
              ...prev.tokens,
              positions: prev.tokens.positions.filter((t) => !(t.x === x && t.y === y)),
            },
            spawns: prev.spawns.map((currentSpawn, index) => index === spawnIndex
              ? { ...currentSpawn, position: { x, y }, body: undefined }
              : currentSpawn),
          };
        }

        return prev;
      });
    },
    [activeTool, isMouseDown]
  );

  // Grid size change with confirm
  const handleGridSizeChange = (newSize: number) => {
    if (newSize === level.gridSize) return;
    const confirmed = window.confirm(
      `CHANGING GRID SIZE TO ${newSize}X${newSize} WILL CLEAR ALL WALLS, FIXED TOKENS, AND PAINTED SNAKES. PROCEED?`
    );
    if (!confirmed) return;

    setLevel((prev) => ({
      ...prev,
      gridSize: newSize,
      walls: [],
      tokens: {
        ...prev.tokens,
        positions: [],
      },
      spawns: prev.spawns.map((spawn, index) => ({
        ...spawn,
        position: index === 0
          ? { x: 1, y: 1 }
          : { x: newSize - 2, y: newSize - 2 },
        body: undefined,
      })),
    }));
    showStatus(`GRID CHANGED TO ${newSize}X${newSize}`);
  };

  // Export JSON
  const handleExportJson = () => {
    try {
      const exportLevel = getExportableCampaignLevel(level);
      const jsonStr = JSON.stringify(exportLevel, null, 2);
      const blob = new Blob([jsonStr], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      const filename = `${level.id || 'campaign-level'}.json`;
      link.href = url;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);
      showStatus(`EXPORTED ${filename}`);
    } catch (err) {
      alert(`FAILED TO EXPORT: ${err}`);
    }
  };

  // Import JSON
  const handleImportJson = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = (event) => {
      try {
        const parsed = JSON.parse(event.target?.result as string) as CampaignLevel;
        // Basic schema verification
        if (
          !parsed.id ||
          !parsed.name ||
          typeof parsed.gridSize !== 'number' ||
          !Array.isArray(parsed.walls) ||
          !Array.isArray(parsed.spawns) ||
          parsed.spawns.length < 2 ||
          !parsed.tokens ||
          !parsed.phases ||
          !parsed.objectives
        ) {
          throw new Error('INVALID LEVEL SCHEMA: MISSING REQUIRED FIELDS');
        }

        const nextSpawns = DEFAULT_LEVEL.spawns.map((defaultSpawn, index) => {
          const importedSpawn = parsed.spawns[index];
          if (!importedSpawn) {
            return { ...defaultSpawn, enabled: false };
          }
          return {
            ...importedSpawn,
            enabled: importedSpawn.enabled !== false,
            ...(importedSpawn.name?.trim() ? { name: importedSpawn.name.trim() } : {}),
            startingScore: importedSpawn.startingScore ?? 0,
            startingSkillPoints: importedSpawn.startingSkillPoints ?? 0,
            aiStyle: importedSpawn.aiStyle ?? 'GREEDY',
          };
        });

        const nextLevel = {
          ...parsed,
          spawns: nextSpawns,
          tokens: { ...parsed.tokens, mode: parsed.tokens.mode ?? 'ESCALATING' },
          objectives: {
            ...parsed.objectives,
            required: parsed.objectives.required ?? [],
            bonus: parsed.objectives.bonus ?? [],
          },
        };
        levelRef.current = nextLevel;
        setLevel(nextLevel);
        showStatus(`LOADED ${file.name}`);
      } catch (err: any) {
        alert(`ERROR LOADING FILE: ${err.message || err}`);
      } finally {
        if (fileInputRef.current) fileInputRef.current.value = '';
      }
    };
    reader.readAsText(file);
  };

  // Clear everything
  const handleClear = () => {
    const confirmed = window.confirm('CLEAR ALL LEVEL DATA AND RESET TO DEFAULT?');
    if (!confirmed) return;
    setLevel({ ...DEFAULT_LEVEL });
    showStatus('RESET TO DEFAULTS');
  };

  // Save current level as the default for next load
  const handleSetDefault = () => {
    try {
      localStorage.setItem(DEFAULT_LEVEL_STORAGE_KEY, JSON.stringify(level));
      showStatus('SAVED AS DEFAULT LEVEL');
    } catch {
      showStatus('FAILED TO SAVE DEFAULT');
    }
  };

  // Clear the saved default (revert to built-in defaults on next load)
  const handleClearDefault = () => {
    try {
      localStorage.removeItem(DEFAULT_LEVEL_STORAGE_KEY);
      showStatus('DEFAULT CLEARED');
    } catch {
      showStatus('FAILED TO CLEAR DEFAULT');
    }
  };

  const handlePlaytest = () => {
    try {
      createCampaignPlaytestState(level);
    } catch (error) {
      showStatus(error instanceof Error ? error.message : 'INVALID LEVEL FOR PLAYTEST');
      return;
    }
    setCampaignPlaytestLevel(level);
    window.location.hash = '#/level-editor/playtest';
  };

  return (
    <div style={getHudStyle(theme)} className="w-screen h-screen flex flex-col text-hud-ink font-mono select-none overflow-hidden uppercase">
      {/* Top Header */}
      <header className="flex items-center justify-between px-4 py-2 bg-hud-card border-b-4 border-hud-border shrink-0">
        <div className="flex items-center gap-3">
          <span className="font-black text-lg tracking-wider">
            SNAKE ROYALE // CAMPAIGN LEVEL EDITOR
          </span>
          <span className="px-2 py-0.5 text-xs bg-hud-ink text-hud-card font-bold">
            DEV TOOL
          </span>
        </div>
        <div className="flex items-center gap-4 text-xs font-bold">
          <span className="text-hud-secondary">ROUTE: #/level-editor</span>
          <span className="bg-hud-slot px-2 py-1 border-2 border-hud-border">
            STATUS: {statusMessage}
          </span>
          <a
            href="#/"
            className="px-2 py-1 bg-hud-secondary text-hud-card hover:bg-hud-ink border-2 border-hud-border"
          >
            EXIT TO GAME
          </a>
        </div>
      </header>

      {/* Main Content Area */}
      <div className="flex-1 flex min-h-0 divide-x-4 divide-hud-border">
        {/* Left Column: Palette & Canvas */}
        <div className="w-1/2 flex flex-col p-4 bg-hud-card min-h-0 overflow-y-auto items-center justify-between">
          {/* Tool Palette Bar */}
          <div className="w-full max-w-[500px] mb-3">
            <div className="text-xs font-black mb-1">TOOL PALETTE:</div>
            <div className="grid grid-cols-4 gap-2">
              <button
                type="button"
                onClick={() => setActiveTool('WALL')}
                className={`py-2 px-1 text-xs font-black border-4 border-hud-border transition-colors ${
                  activeTool === 'WALL'
                    ? 'bg-hud-ink text-hud-card'
                    : 'bg-hud-slot hover:bg-hud-card text-hud-ink'
                }`}
              >
                ■ WALL
              </button>
              <button
                type="button"
                onClick={() => setActiveTool('TOKEN')}
                className={`py-2 px-1 text-xs font-black border-4 border-hud-border transition-colors ${
                  activeTool === 'TOKEN'
                    ? 'bg-hud-ink text-hud-card'
                    : 'bg-hud-slot hover:bg-hud-card text-hud-ink'
                }`}
              >
                ◆ TOKEN
              </button>
              {level.spawns.slice(0, 4).map((spawn, index) => {
                const palette = getPlayerColorPalette(`p${index + 1}`, index, theme);
                return (
                <React.Fragment key={index}>
                  <button
                    type="button"
                    disabled={!isSpawnEnabled(spawn)}
                    onClick={() => setActiveTool(`SPAWN_${index}`)}
                    style={palette.style}
                    className={`py-2 px-1 text-[10px] font-black border-4 ${palette.borderColor} transition-colors disabled:opacity-40 disabled:cursor-not-allowed flex items-center justify-center gap-1 ${
                      activeTool === `SPAWN_${index}`
                        ? `${palette.chipBg} ${index >= 2 ? 'text-white' : 'text-hud-card'}`
                        : 'bg-hud-slot hover:bg-hud-card text-hud-ink'
                    }`}
                  >
                    <span className={`w-2.5 h-2.5 shrink-0 ${palette.chipBg} border border-hud-border`} />
                    <span>P{index + 1} SPAWN</span>
                  </button>
                  <button
                    type="button"
                    disabled={!isSpawnEnabled(spawn)}
                    onClick={() => setActiveTool(`PAINT_${index}`)}
                    style={palette.style}
                    className={`py-2 px-1 text-[10px] font-black border-4 ${palette.borderColor} transition-colors disabled:opacity-40 disabled:cursor-not-allowed flex items-center justify-center gap-1 ${
                      activeTool === `PAINT_${index}`
                        ? `${palette.chipBg} ${index >= 2 ? 'text-white' : 'text-hud-card'}`
                        : 'bg-hud-slot hover:bg-hud-card text-hud-ink'
                    }`}
                  >
                    <span className={`w-2.5 h-2.5 shrink-0 ${palette.chipBg} border border-hud-border`} />
                    <span>P{index + 1} PAINT</span>
                  </button>
                </React.Fragment>
                );
              })}
              <button
                type="button"
                onClick={() => setActiveTool('ERASER')}
                className={`py-2 px-1 text-xs font-black border-4 border-hud-border transition-colors ${
                  activeTool === 'ERASER'
                    ? 'bg-hud-ink text-hud-card'
                    : 'bg-hud-slot hover:bg-hud-card text-hud-ink'
                }`}
              >
                ✕ ERASE
              </button>
            </div>
            <div className="flex gap-2 mt-2">
              {level.spawns.slice(0, 4).map((spawn, index) => (
                <button
                  key={index}
                  type="button"
                  onClick={() => updateSpawn(index, { body: undefined, startLength: 3 })}
                  className="flex-1 py-1 border-2 border-hud-border bg-hud-slot text-[9px] font-black"
                >
                  CLEAR P{index + 1} BODY
                </button>
              ))}
            </div>
            <div className="text-[10px] text-hud-secondary mt-1 tracking-tight">
              * SPAWN USES DIRECTION/LENGTH. PAINT: CLICK HEAD, THEN DRAG CONTIGUOUS CELLS.
            </div>
          </div>

          {/* Grid Canvas */}
          <div className="flex-1 flex items-center justify-center w-full min-h-0">
            <div
              className="border-4 border-hud-border bg-hud-slot p-1.5 shadow-[inset_0_0_8px_rgba(15,56,15,0.4)]"
              onMouseDown={() => setIsMouseDown(true)}
            >
              <div
                className="grid gap-[2px] bg-hud-ink"
                style={{
                  gridTemplateColumns: `repeat(${level.gridSize}, minmax(0, 1fr))`,
                  width: `${Math.min(460, level.gridSize * 48)}px`,
                  height: `${Math.min(460, level.gridSize * 48)}px`,
                }}
              >
                {Array.from({ length: level.gridSize }).map((_, y) =>
                  Array.from({ length: level.gridSize }).map((__, x) => {
                    const isWall = level.walls.some((w) => w.x === x && w.y === y);
                    const isToken = level.tokens.positions.some((t) => t.x === x && t.y === y);
                    const spawnIndex = level.spawns.findIndex(spawn =>
                      isSpawnEnabled(spawn) &&
                      (spawn.body ?? [spawn.position]).some(segment => segment.x === x && segment.y === y),
                    );
                    const snakeSegmentIndex = spawnIndex < 0
                      ? -1
                      : level.spawns[spawnIndex].body?.findIndex(segment => segment.x === x && segment.y === y) ?? 0;

                    let cellColor = theme.board.background;
                    let cellContent = null;

                    if (isWall) {
                      cellColor = theme.board.wallOuter;
                    } else if (spawnIndex >= 0) {
                      const spawn = level.spawns[spawnIndex];
                      cellColor = getPlayerColorPalette(`p${spawnIndex + 1}`, spawnIndex, theme).hex;
                      cellContent = (
                        <div className="text-hud-card font-black text-xs leading-none flex flex-col items-center justify-center">
                          <span>{snakeSegmentIndex === 0 ? `P${spawnIndex + 1}` : snakeSegmentIndex}</span>
                          {snakeSegmentIndex === 0 && (
                            <span className="text-[10px]">{DIRECTION_ARROWS[spawn.direction]}</span>
                          )}
                        </div>
                      );
                    } else if (isToken) {
                      cellContent = (
                        <div className="w-3.5 h-3.5 rotate-45 border" style={{ backgroundColor: theme.board.tokenBlink, borderColor: theme.board.tokenOutline }} />
                      );
                    }

                    return (
                      <div
                        key={`${x}-${y}`}
                        onMouseDown={(e) => {
                          e.preventDefault();
                          handleCellInteract(x, y, true);
                        }}
                        onMouseEnter={() => {
                          if (isMouseDown && !activeTool.startsWith('SPAWN_')) {
                            handleCellInteract(x, y, false);
                          }
                        }}
                        style={{ backgroundColor: cellColor }}
                        className="w-full h-full flex items-center justify-center cursor-pointer transition-colors select-none"
                        title={`(${x}, ${y})`}
                      >
                        {cellContent}
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          </div>

          {/* Grid Stats Footer */}
          <div className="text-xs font-bold text-hud-secondary mt-2 flex gap-4">
            <span>GRID: {level.gridSize}X{level.gridSize}</span>
            <span>WALLS: {level.walls.length}</span>
            <span>FIXED TOKENS: {level.tokens.positions.length}</span>
          </div>
        </div>

        {/* Right Column: Properties Panel */}
        <div className="w-1/2 flex flex-col p-4 bg-hud-slot overflow-y-auto">
          <div className="text-sm font-black mb-3 border-b-2 border-hud-border pb-1">
            LEVEL PROPERTIES
          </div>

          <div className="space-y-3 text-xs">
            {/* Level ID, Name, Description */}
            <div>
              <label className="block font-black mb-1">LEVEL ID (SLUG):</label>
              <input
                type="text"
                value={level.id}
                onChange={(e) => setLevel({ ...level, id: e.target.value.toLowerCase().replace(/[^a-z0-9_-]/g, '') })}
                className="w-full bg-hud-card border-2 border-hud-border px-2 py-1 font-mono font-bold text-hud-ink outline-none"
                placeholder="e.g. maze-snake-01"
              />
            </div>

            <div>
              <label className="block font-black mb-1">NAME:</label>
              <input
                type="text"
                value={level.name}
                onChange={(e) => setLevel({ ...level, name: e.target.value.toUpperCase() })}
                className="w-full bg-hud-card border-2 border-hud-border px-2 py-1 font-mono font-bold text-hud-ink outline-none"
                placeholder="e.g. THE MAZE"
              />
            </div>

            <div>
              <label className="block font-black mb-1">DESCRIPTION (ONE-LINE BRIEFING):</label>
              <input
                type="text"
                value={level.description}
                onChange={(e) => setLevel({ ...level, description: e.target.value.toUpperCase() })}
                className="w-full bg-hud-card border-2 border-hud-border px-2 py-1 font-mono font-bold text-hud-ink outline-none"
                placeholder="e.g. SURVIVE 30 TURNS INSIDE THE LABYRINTH."
              />
            </div>

            {/* Grid Size */}
            <div>
              <label className="block font-black mb-1">GRID SIZE:</label>
              <select
                value={level.gridSize}
                onChange={(e) => handleGridSizeChange(Number(e.target.value))}
                className="w-full bg-hud-card border-2 border-hud-border px-2 py-1 font-mono font-bold text-hud-ink outline-none cursor-pointer"
              >
                {Array.from({ length: 13 }, (_, index) => index + 4).map(size => (
                  <option key={size} value={size}>{size}X{size}</option>
                ))}
              </select>
            </div>

            {/* Skills Available */}
            <div>
              <label className="block font-black mb-1">SKILLS AVAILABLE:</label>
              <select
                value={level.skillsAvailable === undefined || level.skillsAvailable === 'after_race' ? 'after_race' : level.skillsAvailable.startsWith('after_turns:') ? 'after_turns' : level.skillsAvailable}
                onChange={(e) => {
                  const sel = e.target.value;
                  if (sel === 'after_turns') {
                    setLevel({ ...level, skillsAvailable: 'after_turns:30' as SkillsAvailableConfig });
                  } else {
                    setLevel({ ...level, skillsAvailable: sel as SkillsAvailableConfig });
                  }
                }}
                className="w-full bg-hud-card border-2 border-hud-border px-2 py-1 font-mono font-bold text-hud-ink outline-none cursor-pointer"
              >
                <option value="immediate">IMMEDIATE</option>
                <option value="after_race">AFTER RACE</option>
                <option value="after_turns">AFTER N TURNS</option>
              </select>
              {(level.skillsAvailable ?? 'after_race').startsWith('after_turns:') && (
                <label className="flex flex-col gap-1 font-bold mt-2">
                  TURNS
                  <input type="number" min="0" value={Number((level.skillsAvailable as string).slice('after_turns:'.length)) || 0}
                    onChange={e => setLevel({ ...level, skillsAvailable: `after_turns:${Math.max(0, parseInt(e.target.value) || 0)}` as SkillsAvailableConfig })}
                    className="w-full bg-hud-card border-2 border-hud-border px-2 py-1 font-mono font-bold outline-none" />
                </label>
              )}
            </div>

            {/* Spawn configuration — 2 cards per side (Left: P1, P2; Right: P3, P4) */}
            <div className="pt-1 border-t-2 border-hud-border">
              <div className="font-black mb-1.5 flex items-center justify-between">
                <span>PLAYER & BOT SPAWN CARDS (LEFT: P1, P2 · RIGHT: P3, P4)</span>
              </div>
              <div className="grid grid-cols-1 xl:grid-cols-2 gap-2">
                {[
                  [0, 1],
                  [2, 3],
                ].map((sideIndices, sideIdx) => (
                  <div key={sideIdx} className="flex flex-col gap-2">
                    {sideIndices.map((index) => {
                      const spawn = level.spawns[index];
                      if (!spawn) return null;
                      const enabled = isSpawnEnabled(spawn);
                      const palette = getPlayerColorPalette(`p${index + 1}`, index, theme);
                      const defaultNamePlaceholder = index === 0
                        ? 'PLAYER 1'
                        : isAvalenaStyle(spawn.aiStyle)
                          ? 'AVALENA'
                          : `BOT ${index + 1}`;
                      const displayLabel = spawn.name?.trim() || defaultNamePlaceholder;
                      return (
                        <div
                          key={index}
                          style={palette.style}
                          className={`grid grid-cols-2 gap-2 border-4 ${palette.borderColor} bg-hud-card/60 p-2 transition-opacity ${
                            enabled ? palette.defaultShadow : 'opacity-55 border-dashed'
                          }`}
                        >
                          <div className="col-span-2 flex items-center justify-between font-black border-b border-hud-border/40 pb-1">
                            <span className="flex items-center gap-1.5 min-w-0">
                              <span className={`w-3.5 h-3.5 shrink-0 ${palette.chipBg} inline-block border-2 border-hud-border`} />
                              <span className="truncate">
                                P{index + 1}: {displayLabel} ({index === 0 ? 'HUMAN' : 'BOT'})
                              </span>
                            </span>
                            <label className="flex items-center gap-1.5 cursor-pointer text-[10px] shrink-0">
                              <input
                                type="checkbox"
                                checked={enabled}
                                onChange={e => updateSpawn(index, { enabled: e.target.checked })}
                                className="accent-hud-ink cursor-pointer"
                              />
                              <span>ENABLED</span>
                            </label>
                          </div>
                          <label className="col-span-2 flex flex-col gap-1 font-bold">
                            NAME (DEFAULT: {defaultNamePlaceholder})
                            <input
                              type="text"
                              maxLength={14}
                              value={spawn.name ?? ''}
                              placeholder={defaultNamePlaceholder}
                              onChange={e => updateSpawn(index, { name: e.target.value.toUpperCase() })}
                              className="w-full bg-hud-card border-2 border-hud-border px-2 py-1 font-mono font-bold outline-none placeholder:text-hud-secondary/60"
                            />
                          </label>
                          <label className="flex flex-col gap-1 font-bold">
                            LENGTH
                            <input type="number" min="1" max="50" value={spawn.startLength}
                              onChange={e => updateSpawn(index, { startLength: Math.max(1, parseInt(e.target.value) || 1) })}
                              className="w-full bg-hud-card border-2 border-hud-border px-2 py-1 font-mono font-bold outline-none" />
                          </label>
                          <label className="flex flex-col gap-1 font-bold">
                            START SCORE
                            <input type="number" min="0" value={spawn.startingScore}
                              onChange={e => updateSpawn(index, { startingScore: Math.max(0, parseInt(e.target.value) || 0) })}
                              className="w-full bg-hud-card border-2 border-hud-border px-2 py-1 font-mono font-bold outline-none" />
                          </label>
                          <label className="flex flex-col gap-1 font-bold">
                            START SKILL PTS
                            <input type="number" min="0" value={spawn.startingSkillPoints ?? 0}
                              onChange={e => updateSpawn(index, { startingSkillPoints: Math.max(0, parseInt(e.target.value) || 0) })}
                              className="w-full bg-hud-card border-2 border-hud-border px-2 py-1 font-mono font-bold outline-none" />
                          </label>
                          <label className="flex flex-col gap-1 font-bold">
                            DIRECTION
                            <select value={spawn.direction} onChange={e => updateSpawn(index, { direction: e.target.value as Direction })}
                              className="w-full bg-hud-card border-2 border-hud-border px-2 py-1 font-mono font-bold outline-none">
                              {(['UP', 'RIGHT', 'DOWN', 'LEFT'] as const).map(direction => <option key={direction} value={direction}>{direction}</option>)}
                            </select>
                          </label>
                          {index > 0 && (
                            <label className="flex flex-col gap-1 font-bold">
                              AI STYLE
                              <select value={spawn.aiStyle === 'V4' ? 'v4' : spawn.aiStyle} onChange={e => updateSpawn(index, { aiStyle: e.target.value as CampaignLevel['spawns'][number]['aiStyle'] })}
                                className="w-full bg-hud-card border-2 border-hud-border px-2 py-1 font-mono font-bold outline-none">
                                <option value="GREEDY">GREEDY</option>
                                <option value="TURTLE">TURTLE</option>
                                <option value="CUTOFF">CUTOFF</option>
                                <option value="HEADHUNTER">HEADHUNTER</option>
                                <option value="PATROL">PATROL</option>
                                <option value="AVALENA">AVALENA</option>
                                <option value="OPPORTUNIST">OPPORTUNIST</option>
                                <option value="V2">V2</option>
                                <option value="CONSTRICTOR">Constrictor</option>
                                <option value="v4">V4</option>
                                <option value="LEGACY_EASY">LEGACY EASY</option>
                                <option value="LEGACY_MEDIUM">LEGACY MEDIUM</option>
                                <option value="LEGACY_HARD">LEGACY HARD</option>
                              </select>
                            </label>
                          )}
                          <label className="flex flex-col gap-1 font-bold">
                            SKILL
                            <select value={spawn.equippedSkill ?? ''} onChange={e => updateSpawn(index, { equippedSkill: (e.target.value || null) as SkillId | null })}
                              className="w-full bg-hud-card border-2 border-hud-border px-2 py-1 font-mono font-bold outline-none">
                              <option value="">NONE</option>
                              <option value="dart">DART</option>
                              <option value="rattle">RATTLE</option>
                            </select>
                          </label>
                          <div className="col-span-2 text-[9px] font-bold opacity-80">
                            CELL {spawn.position.x},{spawn.position.y} · {spawn.body ? `${spawn.body.length} PAINTED CELLS` : 'AUTO BODY'}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ))}
              </div>
            </div>

            {/* Tokens */}
            <div className="space-y-1.5 pt-1 border-t-2 border-hud-border">
              <div>
                <label className="block font-black mb-1">TOKEN SPAWN MODE:</label>
                <select
                  value={level.tokens.mode}
                  onChange={(e) => {
                    const mode = e.target.value as CampaignLevel['tokens']['mode'];
                    setLevel({
                      ...level,
                      tokens: {
                        ...level.tokens,
                        mode,
                        respawn: mode === 'FIXED_SET' ? false : level.tokens.respawn,
                      },
                    });
                  }}
                  className="w-full bg-hud-card border-2 border-hud-border px-2 py-1 font-mono font-bold text-hud-ink outline-none cursor-pointer"
                >
                  <option value="ESCALATING">ESCALATING (+1 TOKEN EACH ROUND)</option>
                  <option value="FIXED">FIXED (CONSTANT TOKENS EACH ROUND)</option>
                  <option value="FIXED_SET">FIXED SET (ONE-TIME BOARD TOKENS ONLY)</option>
                </select>
                <div className="text-[9px] font-bold text-hud-secondary mt-1 leading-snug">
                  {level.tokens.mode === 'ESCALATING'
                    ? 'Wave size starts at Round 1 Token Count and grows by +1 each round.'
                    : level.tokens.mode === 'FIXED'
                    ? 'Maintains the exact Round 1 Token Count on the board across all rounds.'
                    : 'No respawns: once the initial tokens are eaten, Phase 2 (Shrink) begins immediately.'}
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2 pt-1">
                <div>
                  <label className="block font-black mb-1">
                    {level.tokens.positions.length > 0 ? 'MAX INITIAL TOKENS (CAP):' : 'ROUND 1 TOKEN COUNT:'}
                  </label>
                  <input
                    type="number"
                    min="1"
                    max="20"
                    value={level.tokens.count}
                    onChange={(e) =>
                      setLevel({
                        ...level,
                        tokens: {
                          ...level.tokens,
                          count: Math.max(1, parseInt(e.target.value) || 1),
                        },
                      })
                    }
                    className="w-full bg-hud-card border-2 border-hud-border px-2 py-1 font-mono font-bold text-hud-ink outline-none"
                  />
                </div>

                <div>
                  <label className="block font-black mb-1">TOKEN RESPAWN:</label>
                  <button
                    type="button"
                    disabled={level.tokens.mode === 'FIXED_SET'}
                    onClick={() =>
                      setLevel({
                        ...level,
                        tokens: {
                          ...level.tokens,
                          respawn: !level.tokens.respawn,
                        },
                      })
                    }
                    className={`w-full py-1 font-black border-2 border-hud-border disabled:opacity-50 disabled:cursor-not-allowed ${
                      level.tokens.respawn
                        ? 'bg-hud-ink text-hud-card'
                        : 'bg-hud-card text-hud-ink'
                    }`}
                  >
                    {level.tokens.respawn ? 'ENABLED [ON]' : 'DISABLED [OFF]'}
                  </button>
                </div>
              </div>

              {/* Placed Tokens vs Token Count Override Explanation Banner */}
              <div
                data-testid="editor-token-override-hint"
                className="bg-hud-card/65 border border-hud-border p-1.5 text-[9px] font-bold text-hud-ink leading-snug"
              >
                {level.tokens.positions.length === 0 ? (
                  <span>
                    <strong className="font-black">PLACED TOKENS (0):</strong> None painted on canvas. Match starts by spawning{' '}
                    <strong className="font-black">{level.tokens.count} random token(s)</strong>.
                  </span>
                ) : level.tokens.positions.length > level.tokens.count ? (
                  <span>
                    <strong className="font-black">PLACED TOKENS ({level.tokens.positions.length}) OVERRIDDEN BY CAP ({level.tokens.count}):</strong>{' '}
                    Only the first <strong className="font-black">{level.tokens.count}</strong> painted token(s) will spawn! Increase{' '}
                    <em>Max Initial Tokens</em> to {level.tokens.positions.length} to use all painted tokens.
                  </span>
                ) : (
                  <span>
                    <strong className="font-black">PLACED TOKENS ({level.tokens.positions.length} ACTIVE):</strong> Painted board positions override random Round 1 spawns (uses your{' '}
                    <strong className="font-black">{level.tokens.positions.length}</strong> painted token(s), capped at {level.tokens.count}).
                  </span>
                )}
              </div>
            </div>

            {/* Phases */}
            <div className="grid grid-cols-2 gap-2 pt-1 border-t-2 border-hud-border">
              <div>
                <label className="block font-black mb-1">RACE TURNS (PHASE 1):</label>
                <input
                  type="number"
                  min="0"
                  max="300"
                  value={level.phases.raceTurns}
                  onChange={(e) =>
                    setLevel({
                      ...level,
                      phases: {
                        ...level.phases,
                        raceTurns: Math.max(0, parseInt(e.target.value) || 0),
                      },
                    })
                  }
                  className="w-full bg-hud-card border-2 border-hud-border px-2 py-1 font-mono font-bold text-hud-ink outline-none"
                />
              </div>

              <div>
                <label className="block font-black mb-1">SHRINK EVERY N TURNS:</label>
                <input
                  type="number"
                  min="1"
                  max="50"
                  value={level.phases.shrinkEveryTurns}
                  onChange={(e) =>
                    setLevel({
                      ...level,
                      phases: {
                        ...level.phases,
                        shrinkEveryTurns: Math.max(1, parseInt(e.target.value) || 1),
                      },
                    })
                  }
                  className="w-full bg-hud-card border-2 border-hud-border px-2 py-1 font-mono font-bold text-hud-ink outline-none"
                />
              </div>

              <div className="col-span-2">
                <label className="block font-black mb-1">SHRINK PHASE:</label>
                <button
                  type="button"
                  onClick={() =>
                    setLevel({
                      ...level,
                      phases: {
                        ...level.phases,
                        shrinkEnabled: !(level.phases.shrinkEnabled ?? true),
                      },
                    })
                  }
                  className={`w-full py-1 font-black border-2 border-hud-border ${
                    (level.phases.shrinkEnabled ?? true)
                      ? 'bg-hud-ink text-hud-card'
                      : 'bg-hud-card text-hud-ink'
                  }`}
                >
                  {(level.phases.shrinkEnabled ?? true) ? 'ENABLED [ON]' : 'DISABLED [OFF]'}
                </button>
                {(level.phases.shrinkEnabled ?? true) ? null : (
                  <span className="block mt-1 text-[9px] font-bold leading-snug">
                    No shrink: after the token race the ring never closes and no new tokens spawn (tokens on the board stay edible). The match runs until one snake remains — last survivor wins.
                  </span>
                )}
              </div>
            </div>

            {/* Objectives */}
            <div className="pt-1 border-t-2 border-hud-border space-y-2">
              <div className="flex items-center justify-between">
                <label className="block font-black">PRIMARY OBJECTIVE:</label>
                <span className="px-1.5 py-0.5 bg-hud-ink text-hud-card font-black text-[10px]">
                  {level.objectives.primary}
                </span>
              </div>
              <div className="flex gap-2">
                <select
                  value={primaryParts.kind}
                  onChange={(e) => {
                    const nextKind = e.target.value as ObjectiveKind;
                    const opt = OBJECTIVE_OPTIONS.find(o => o.kind === nextKind);
                    const nextTarget = (primaryParts.kind === 'shutout' || primaryParts.kind === 'survival') && opt?.hasParam
                      ? opt.defaultTarget
                      : primaryParts.target;
                    handlePrimaryObjectiveChange(nextKind, nextTarget);
                  }}
                  className="flex-1 bg-hud-card border-2 border-hud-border px-2 py-1 font-mono font-bold text-hud-ink outline-none cursor-pointer"
                >
                  {OBJECTIVE_OPTIONS.map(opt => (
                    <option key={opt.kind} value={opt.kind}>{opt.label}</option>
                  ))}
                </select>
                {primaryParts.kind !== 'shutout' && primaryParts.kind !== 'survival' && (
                  <input
                    type="number"
                    min="1"
                    max="999"
                    value={primaryParts.target}
                    onChange={(e) =>
                      handlePrimaryObjectiveChange(
                        primaryParts.kind,
                        Math.max(1, parseInt(e.target.value) || 1),
                      )
                    }
                    className="w-20 bg-hud-card border-2 border-hud-border px-2 py-1 font-mono font-bold text-hud-ink outline-none"
                  />
                )}
              </div>
              {primaryParts.kind === 'survival' && (
                <div className="text-[9px] font-bold text-hud-secondary leading-snug">
                  Last living player wins. If remaining snakes die on the same turn, tiebreak rules (skill points, then length) decide the winner.
                </div>
              )}
            </div>

            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <label className="block font-black">REQUIRED OBJECTIVES:</label>
                <span className="text-[10px] font-bold text-hud-secondary">
                  DRAFT: {formatObjectiveString(requiredDraftKind, requiredDraftTarget)}
                </span>
              </div>
              <div className="flex gap-2">
                <select
                  value={requiredDraftKind}
                  onChange={(e) => {
                    const nextKind = e.target.value as ObjectiveKind;
                    const opt = OBJECTIVE_OPTIONS.find(o => o.kind === nextKind);
                    setRequiredDraftKind(nextKind);
                    if (opt?.hasParam) {
                      setRequiredDraftTarget(opt.defaultTarget);
                    }
                  }}
                  className="flex-1 bg-hud-card border-2 border-hud-border px-2 py-1 font-mono font-bold text-hud-ink outline-none cursor-pointer"
                >
                  {OBJECTIVE_OPTIONS.map(opt => (
                    <option key={opt.kind} value={opt.kind}>{opt.label}</option>
                  ))}
                </select>
                {requiredDraftKind !== 'shutout' && requiredDraftKind !== 'survival' && (
                  <input
                    type="number"
                    min="1"
                    max="999"
                    value={requiredDraftTarget}
                    onChange={(e) => setRequiredDraftTarget(Math.max(1, parseInt(e.target.value) || 1))}
                    className="w-16 bg-hud-card border-2 border-hud-border px-2 py-1 font-mono font-bold text-hud-ink outline-none"
                  />
                )}
                <button
                  type="button"
                  onClick={handleAddRequiredObjective}
                  className="px-2.5 py-1 bg-hud-ink text-hud-card font-black border-2 border-hud-border hover:bg-hud-secondary shrink-0"
                >
                  + ADD REQUIRED
                </button>
              </div>
              {(level.objectives.required ?? []).length === 0 ? (
                <div className="text-[10px] font-bold text-hud-secondary border border-hud-border bg-hud-card/50 px-2 py-1.5">
                  NO REQUIRED OBJECTIVES CONFIGURED.
                </div>
              ) : (
                <div className="space-y-1">
                  {(level.objectives.required ?? []).map((reqStr, idx) => (
                    <div
                      key={`${reqStr}-${idx}`}
                      className="flex items-center justify-between bg-hud-card border-2 border-hud-border px-2 py-1"
                    >
                      <span className="font-mono font-black text-hud-ink">{reqStr}</span>
                      <button
                        type="button"
                        onClick={() => handleRemoveRequiredObjective(idx)}
                        className="px-1.5 py-0.5 bg-hud-ink text-hud-card text-[10px] font-black hover:bg-[#8B1E0F] hover:text-white"
                      >
                        ✕
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <label className="block font-black">BONUS OBJECTIVES:</label>
                <span className="text-[10px] font-bold text-hud-secondary">
                  DRAFT: {formatObjectiveString(bonusDraftKind, bonusDraftTarget)}
                </span>
              </div>
              <div className="flex gap-2">
                <select
                  value={bonusDraftKind}
                  onChange={(e) => {
                    const nextKind = e.target.value as ObjectiveKind;
                    const opt = OBJECTIVE_OPTIONS.find(o => o.kind === nextKind);
                    setBonusDraftKind(nextKind);
                    if (opt?.hasParam) {
                      setBonusDraftTarget(opt.defaultTarget);
                    }
                  }}
                  className="flex-1 bg-hud-card border-2 border-hud-border px-2 py-1 font-mono font-bold text-hud-ink outline-none cursor-pointer"
                >
                  {OBJECTIVE_OPTIONS.map(opt => (
                    <option key={opt.kind} value={opt.kind}>{opt.label}</option>
                  ))}
                </select>
                {bonusDraftKind !== 'shutout' && bonusDraftKind !== 'survival' && (
                  <input
                    type="number"
                    min="1"
                    max="999"
                    value={bonusDraftTarget}
                    onChange={(e) => setBonusDraftTarget(Math.max(1, parseInt(e.target.value) || 1))}
                    className="w-16 bg-hud-card border-2 border-hud-border px-2 py-1 font-mono font-bold text-hud-ink outline-none"
                  />
                )}
                <button
                  type="button"
                  onClick={handleAddBonusObjective}
                  className="px-2.5 py-1 bg-hud-ink text-hud-card font-black border-2 border-hud-border hover:bg-hud-secondary shrink-0"
                >
                  + ADD BONUS
                </button>
              </div>
              {level.objectives.bonus.length === 0 ? (
                <div className="text-[10px] font-bold text-hud-secondary border border-hud-border bg-hud-card/50 px-2 py-1.5">
                  NO BONUS OBJECTIVES CONFIGURED.
                </div>
              ) : (
                <div className="space-y-1">
                  {level.objectives.bonus.map((bonusStr, idx) => (
                    <div
                      key={`${bonusStr}-${idx}`}
                      className="flex items-center justify-between bg-hud-card border-2 border-hud-border px-2 py-1"
                    >
                      <span className="font-mono font-black text-hud-ink">{bonusStr}</span>
                      <button
                        type="button"
                        onClick={() => handleRemoveBonusObjective(idx)}
                        className="px-1.5 py-0.5 bg-hud-ink text-hud-card text-[10px] font-black hover:bg-[#8B1E0F] hover:text-white"
                      >
                        ✕
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Bottom Bar: Action Buttons */}
      <footer className="flex items-center justify-between px-4 py-2.5 bg-hud-card border-t-4 border-hud-border shrink-0">
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={handlePlaytest}
            className="px-4 py-1.5 bg-hud-ink text-hud-card font-black text-xs hover:bg-hud-secondary border-2 border-hud-border active:translate-y-0.5"
          >
            ▶ PLAYTEST
          </button>

          <button
            type="button"
            onClick={handleExportJson}
            className="px-4 py-1.5 bg-hud-ink text-hud-card font-black text-xs hover:bg-hud-secondary border-2 border-hud-border active:translate-y-0.5"
          >
            ▼ EXPORT JSON
          </button>

          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="px-4 py-1.5 bg-hud-slot text-hud-ink font-black text-xs hover:bg-hud-card border-2 border-hud-border active:translate-y-0.5"
          >
            ▲ IMPORT JSON
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept=".json,application/json"
            onChange={handleImportJson}
            className="hidden"
          />

          <button
            type="button"
            onClick={handleClear}
            className="px-4 py-1.5 bg-hud-slot text-hud-ink font-black text-xs hover:bg-[#8B1E0F] hover:text-white border-2 border-hud-border active:translate-y-0.5"
          >
            ✕ CLEAR
          </button>

          <button
            type="button"
            onClick={handleSetDefault}
            className="px-4 py-1.5 bg-hud-slot text-hud-ink font-black text-xs hover:bg-hud-card border-2 border-hud-border active:translate-y-0.5"
            title="Save current level as the default loaded on next visit"
          >
            ★ SET AS DEFAULT
          </button>

          <button
            type="button"
            onClick={handleClearDefault}
            className="px-4 py-1.5 bg-hud-slot text-hud-ink font-black text-xs hover:bg-hud-card border-2 border-hud-border active:translate-y-0.5"
            title="Remove saved default (revert to built-in defaults)"
          >
            ☆ CLEAR DEFAULT
          </button>
        </div>

        <div className="text-[11px] font-bold text-hud-secondary">
          DOWNLOADS AS <span className="text-hud-ink font-black">{level.id || 'level'}.json</span>
        </div>
      </footer>
    </div>
  );
};
