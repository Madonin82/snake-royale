import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { BufferEntry, CompactGameState, Direction, GameSettings, GameState, LatencyReport, PlayMode, Position, RattleWall, SkillId } from './types/game';
import { onAuthStateChanged, User } from 'firebase/auth';
import { onValue, ref, remove, set } from 'firebase/database';
import {
  createInitialState,
  DEFAULT_SETTINGS,
  getBufferCapacity,
  getHitstopForTransition,
  getNextHeadPosition,
  HitstopInfo,
  isCellInArena,
  isOppositeDirection,
  processGameTick,
  queueSnakeDirection,
  queueSnakeSkill,
} from './game/engine';
import { getStoredTheme, resolveInitialSettings, saveStoredTheme, saveStoredUserSettings } from './game/settingsStorage';
import { getTheme, type GraphicsTheme, type ThemeId } from './game/themes';
import { getHudStyle } from './game/playerColors';
import { canActivateSkill, canAffordQueuedDart, canAffordQueuedRattle, canAffordQueuedSkill, canQueueRattleWithLength, isValidDartDirection, SKILLS } from './game/skills';
import { buildAIPlan, calculateAIAction, calculateAIMove, imminentStepLosingReachable, planDiverged } from './game/ai';
import type { ChainIntent } from './game/ai';
import { cloneGameState, toCompactGameState } from './game/aiBridge';
import { shouldApplyRtdbBridgeCommand } from './game/aiBridgeRtdb';
import {
  ensureNonEmptyHotseatTimeoutBuffer,
  HotseatReplayBacklog,
  HotseatSeat,
  resolveHotseatAfterRound,
  resolveHotseatPostLock,
} from './game/hotseat';
import { computeVirtualHead, findBfsPath, findFallbackBfsPath, resolveDominantDirection } from './game/mousePathfinding';
import { gamepadController, GamepadMenuAction } from './game/gamepad';
import { generateBridgeSecret, networkManager } from './game/network';
import { ADMIN_UIDS, auth, rtdb } from './firebase';
import {
  areBothOnlinePlayersReady,
  canAcceptState,
  canAdoptMatch,
  canLockOnlineMatch,
  isCurrentMatch,
  isMatchStartAcknowledged,
  mergeOnlineReadyFlags,
  isNewerSequence,
  MatchIdentity,
} from './game/networkProtocol';
import { normalizeGameState } from './game/normalize';
import { undoPlan, clearPlan, lockPlan } from './game/primePlan';
import { exportReplayToFile, parseAndValidateReplayData, TurnDecision } from './game/replayFile';
import {
  adoptThinkTimeSnapshot,
  applyThinkTimeModel,
  createThinkTimeModel,
  getThinkTimeLockEvents,
  getPlanningEnteredEvents,
  ThinkTimeEvent,
  transitionThinkTime,
} from './game/thinkTime';
import { soundEngine } from './audio/soundEngine';
import { GameBoard } from './components/GameBoard';
import { Hud } from './components/Hud';
import { LobbyView } from './components/LobbyView';
import { OnlineRoomLobby } from './components/OnlineRoomLobby';
import { LatencyHarnessModal } from './components/LatencyHarnessModal';
import { SettingsModal } from './components/SettingsModal';
import { InGameMenu } from './components/InGameMenu';
import { MatchEndModal } from './components/MatchEndModal';
import { ControlsOverlay } from './components/ControlsOverlay';
import { ReplayControls } from './components/ReplayControls';
import { LevelEditor } from './editor/LevelEditor';
import { CampaignLevel } from './editor/levelSchema';
import {
  createCampaignPlaytestState,
  createMultiplayerCustomLevelState,
  getCampaignPlaytestLevel,
  getCampaignPlaytestSettings,
  getMultiplayerCustomLevelSettings,
} from './editor/playtestSession';
import { ArrowLeft, Check, Copy, Play, Volume2, VolumeX } from 'lucide-react';

export function computePreviewPlan(
  snake: any,
  buffer: BufferEntry[],
  pendingPrimes: number = 0,
): { body: Position[]; rattleWalls: RattleWall[]; walls: RattleWall[]; darkCells: Set<string> } {
  const body: Position[] = [...snake.body.map((seg: any) => ({ ...seg }))];
  const rattleWalls: RattleWall[] = [];
  const darkCells = new Set<string>();

  for (const entry of buffer) {
    if (entry.type === 'dart') {
      // Dart: 1 normal cell + 2 dart cells in the chosen direction
      for (let i = 0; i < 3; i++) {
        const nextHead = getNextHeadPosition(body[0], entry.direction);
        body.unshift(nextHead);
        body.pop();
      }
    } else if (entry.type === 'rattle') {
      const primes = entry.primes ?? 1;
      for (let p = 0; p < primes && body.length >= 2; p++) {
        const detachedTail = body.pop();
        if (detachedTail) {
          rattleWalls.push({ x: detachedTail.x, y: detachedTail.y, ownerId: snake.id });
          darkCells.add(`${detachedTail.x},${detachedTail.y}`);
        }
      }
      const nextHead = getNextHeadPosition(body[0], entry.direction);
      body.unshift(nextHead);
      body.pop();
    } else {
      const nextHead = getNextHeadPosition(body[0], entry.direction);
      body.unshift(nextHead);
      body.pop();
    }
  }

  for (let p = 0; p < pendingPrimes && body.length >= 2; p++) {
    const detachedTail = body.pop();
    if (detachedTail) {
      rattleWalls.push({ x: detachedTail.x, y: detachedTail.y, ownerId: snake.id });
      darkCells.add(`${detachedTail.x},${detachedTail.y}`);
    }
  }

  return { body, rattleWalls, walls: rattleWalls, darkCells };
}

export function computeCommittedPath(snake: any, buffer: BufferEntry[]): Position[] {
  if (buffer.length === 0) return [];
  let body = [...snake.body.map((seg: any) => ({ ...seg }))];
  const path: Position[] = [];
  for (const entry of buffer) {
    if (entry.type === 'dart') {
      // Dart: 1 normal cell + 2 dart cells — show all intermediate cells
      for (let i = 0; i < 3; i++) {
        const nextHead = getNextHeadPosition(body[0], entry.direction);
        path.push(nextHead);
        body.unshift(nextHead);
        body.pop();
      }
    } else if (entry.type === 'rattle') {
      const primes = entry.primes ?? 1;
      for (let p = 0; p < primes && body.length >= 2; p++) {
        body.pop();
      }
      const nextHead = getNextHeadPosition(body[0], entry.direction);
      path.push(nextHead);
      body.unshift(nextHead);
      body.pop();
    } else {
      const nextHead = getNextHeadPosition(body[0], entry.direction);
      path.push(nextHead);
      body.unshift(nextHead);
      body.pop();
    }
  }
  return path;
}

const FLY_LINGER_MS = 450;

// Active fly effects, for cleanup on game over / unmount. Each entry
// tracks the div, its linger timer, and its onLand callback (fired on
// cleanup so pendingScore/pendingSp settle instead of wedging).
interface ActiveFlyEffect {
  el: HTMLDivElement;
  lingerTimer: ReturnType<typeof setTimeout> | null;
  onLand?: () => void;
}
const activeFlyEffects = new Set<ActiveFlyEffect>();

export function cleanupFlyEffects(): void {
  for (const effect of activeFlyEffects) {
    if (effect.lingerTimer) {
      clearTimeout(effect.lingerTimer);
    }
    effect.el.remove();
    effect.onLand?.();
  }
  activeFlyEffects.clear();
}

function spawnTokenFlyEffect(snakeId: string, state: GameState, defaultGridSize: number, onLand?: () => void) {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  const snake = state.snakes.find(s => s.id === snakeId);
  if (!snake || snake.body.length === 0) return;
  const head = snake.body[0];

  const canvas = document.querySelector('.match-board canvas') as HTMLCanvasElement | null;
  if (!canvas) return;

  const rect = canvas.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) return;

  const gridSize = state.gridSize ?? defaultGridSize ?? 8;
  const cellWidth = rect.width / gridSize;
  const cellHeight = rect.height / gridSize;

  const startX = rect.left + (head.x + 0.5) * cellWidth;
  const startY = rect.top + (head.y + 0.5) * cellHeight;

  // Target card's score element in the HUD
  let targetEl: HTMLElement | null = null;
  const targets = document.querySelectorAll(`[data-score-card="${snakeId}"]`);
  for (let i = 0; i < targets.length; i++) {
    const el = targets[i] as HTMLElement;
    const tRect = el.getBoundingClientRect();
    if (tRect.width > 0 && tRect.height > 0 && el.offsetParent !== null) {
      targetEl = el;
      break;
    }
  }
  if (!targetEl && targets.length > 0) {
    targetEl = targets[0] as HTMLElement;
  }

  let targetX = startX;
  let targetY = startY - 80;
  if (targetEl) {
    const tRect = targetEl.getBoundingClientRect();
    // Land left of center — keeps the token path parallel to the SP path.
    targetX = tRect.left + tRect.width / 2 - cellWidth * 0.4;
    targetY = tRect.top + tRect.height / 2;
  }

  const el = document.createElement('div');
  el.textContent = '+1';
  el.className = 'token-fly-plus-one';
  el.style.fontSize = `${Math.min(cellWidth, cellHeight) * 0.75}px`;
  // Left of center — side by side with the SP +N.
  el.style.left = `${startX - cellWidth * 0.45}px`;
  el.style.top = `${startY}px`;
  el.style.transform = 'translate(-50%, -50%) scale(0.6)';
  el.style.opacity = '1';

  document.body.appendChild(el);
  void el.offsetWidth; // Force synchronous reflow

  // LINGER: sit at the pickup cell, readable, before flying.
  el.style.transform = 'translate(-50%, -50%) scale(1)';
  let cleanedUp = false;
  let lingerTimer: ReturnType<typeof setTimeout> | null = null;
  const effect: ActiveFlyEffect = { el, lingerTimer: null, onLand };
  activeFlyEffects.add(effect);
  const onDone = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    activeFlyEffects.delete(effect);
    if (lingerTimer) {
      clearTimeout(lingerTimer);
      lingerTimer = null;
      effect.lingerTimer = null;
    }
    el.remove();
    if (targetEl) {
      targetEl.classList.remove('score-pulse');
      void targetEl.offsetWidth; // Force reflow to re-trigger CSS keyframes
      targetEl.classList.add('score-pulse');
      setTimeout(() => {
        targetEl?.classList.remove('score-pulse');
      }, 400);
    }
    onLand?.();
  };

  lingerTimer = setTimeout(() => {
    if (cleanedUp) return;
    lingerTimer = null;
    effect.lingerTimer = null;
    // Account for the left-of-center starting position.
    const dx = targetX - (startX - cellWidth * 0.45);
    const dy = targetY - startY;
    el.style.transition = 'transform 600ms cubic-bezier(0.16, 1, 0.3, 1), opacity 600ms cubic-bezier(0.16, 1, 0.3, 1)';
    el.style.transform = `translate(calc(-50% + ${dx}px), calc(-50% + ${dy}px)) scale(1.2)`;
    // Shrink in the final 200ms as the graphic settles into the card.
    setTimeout(() => {
      if (cleanedUp) return;
      el.style.transition = 'transform 200ms cubic-bezier(0.16, 1, 0.3, 1), opacity 200ms cubic-bezier(0.16, 1, 0.3, 1)';
      el.style.transform = `translate(calc(-50% + ${dx}px), calc(-50% + ${dy}px)) scale(0.6)`;
    }, 400);
  }, FLY_LINGER_MS);
  effect.lingerTimer = lingerTimer;

  el.addEventListener('transitionend', onDone, { once: true });
  setTimeout(onDone, FLY_LINGER_MS + 650);
}

function spawnSpFlyEffect(snakeId: string, state: GameState, defaultGridSize: number, spAwarded: number, onLand?: () => void) {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  const snake = state.snakes.find(s => s.id === snakeId);
  if (!snake || snake.body.length === 0) return;
  const head = snake.body[0];

  const canvas = document.querySelector('.match-board canvas') as HTMLCanvasElement | null;
  if (!canvas) return;

  const rect = canvas.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) return;

  const gridSize = state.gridSize ?? defaultGridSize ?? 8;
  const cellWidth = rect.width / gridSize;
  const cellHeight = rect.height / gridSize;

  const startX = rect.left + (head.x + 0.5) * cellWidth;
  const startY = rect.top + (head.y + 0.5) * cellHeight;

  let targetEl: HTMLElement | null = null;
  const targets = document.querySelectorAll(`[data-sp-card="${snakeId}"]`);
  for (let i = 0; i < targets.length; i++) {
    const el = targets[i] as HTMLElement;
    const tRect = el.getBoundingClientRect();
    if (tRect.width > 0 && tRect.height > 0 && el.offsetParent !== null) {
      targetEl = el;
      break;
    }
  }
  if (!targetEl && targets.length > 0) {
    targetEl = targets[0] as HTMLElement;
  }

  let targetX = startX;
  let targetY = startY - 80;
  if (targetEl) {
    const tRect = targetEl.getBoundingClientRect();
    // Land right of center — keeps the SP path parallel to the token path.
    targetX = tRect.left + tRect.width / 2 + cellWidth * 0.4;
    targetY = tRect.top + tRect.height / 2;
  }

  const el = document.createElement('div');
  el.textContent = `+${spAwarded}`;
  el.className = 'sp-fly-plus-n';
  el.style.fontSize = `${Math.min(cellWidth, cellHeight) * 0.75}px`;
  // Right of center — side by side with the token +1.
  el.style.left = `${startX + cellWidth * 0.45}px`;
  el.style.top = `${startY}px`;
  el.style.transform = 'translate(-50%, -50%) scale(0.6)';
  el.style.opacity = '1';

  document.body.appendChild(el);
  void el.offsetWidth;

  // LINGER: sit at the pickup cell, readable, before flying.
  el.style.transform = 'translate(-50%, -50%) scale(1)';
  let cleanedUp = false;
  let lingerTimer: ReturnType<typeof setTimeout> | null = null;
  const effect: ActiveFlyEffect = { el, lingerTimer: null, onLand };
  activeFlyEffects.add(effect);
  const onDone = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    activeFlyEffects.delete(effect);
    if (lingerTimer) {
      clearTimeout(lingerTimer);
      lingerTimer = null;
      effect.lingerTimer = null;
    }
    el.remove();
    if (targetEl) {
      targetEl.classList.remove('score-pulse');
      void targetEl.offsetWidth;
      targetEl.classList.add('score-pulse');
      setTimeout(() => {
        targetEl?.classList.remove('score-pulse');
      }, 400);
    }
    onLand?.();
  };

  lingerTimer = setTimeout(() => {
    if (cleanedUp) return;
    lingerTimer = null;
    effect.lingerTimer = null;
    // Account for the right-of-center starting position.
    const dx = targetX - (startX + cellWidth * 0.45);
    const dy = targetY - startY;
    el.style.transition = 'transform 600ms cubic-bezier(0.16, 1, 0.3, 1), opacity 600ms cubic-bezier(0.16, 1, 0.3, 1)';
    el.style.transform = `translate(calc(-50% + ${dx}px), calc(-50% + ${dy}px)) scale(1.2)`;
    // Shrink in the final 200ms as the graphic settles into the card.
    setTimeout(() => {
      if (cleanedUp) return;
      el.style.transition = 'transform 200ms cubic-bezier(0.16, 1, 0.3, 1), opacity 200ms cubic-bezier(0.16, 1, 0.3, 1)';
      el.style.transform = `translate(calc(-50% + ${dx}px), calc(-50% + ${dy}px)) scale(0.6)`;
    }, 400);
  }, FLY_LINGER_MS);
  effect.lingerTimer = lingerTimer;

  el.addEventListener('transitionend', onDone, { once: true });
  setTimeout(onDone, FLY_LINGER_MS + 650);
}

function createLobbyState(settings: GameSettings): GameState {
  return { ...createInitialState(settings), phase: 'LOBBY' };
}

export const App: React.FC = () => {
  const [currentHash, setCurrentHash] = useState<string>(() => window.location.hash);
  const [signedInUser, setSignedInUser] = useState<User | null>(auth.currentUser);
  const [themeId, setThemeId] = useState(() => getStoredTheme());
  const theme = getTheme(themeId);
  const selectTheme = useCallback((id: ThemeId) => {
    setThemeId(id);
    saveStoredTheme(id);
  }, []);

  useEffect(() => {
    const root = document.documentElement;
    root.style.setProperty('--hud-backdrop', theme.backdrop);
    root.style.setProperty('--hud-card', theme.hud.card);
    root.style.setProperty('--hud-slot', theme.hud.slot);
    root.style.setProperty('--hud-ink', theme.hud.ink);
    root.style.setProperty('--hud-border', theme.hud.border);
    root.style.setProperty('--hud-secondary', theme.hud.secondary);
    root.style.setProperty('--hud-highlight', theme.hud.highlight);
    root.style.setProperty('--hud-highlight-glow', theme.hud.highlightGlow);
    root.style.setProperty('--hud-danger', theme.hud.danger);
  }, [theme]);

  useEffect(() => {
    const handleHashChange = () => {
      setCurrentHash(window.location.hash);
    };
    window.addEventListener('hashchange', handleHashChange);
    return () => window.removeEventListener('hashchange', handleHashChange);
  }, []);

  useEffect(() => {
    return onAuthStateChanged(auth, setSignedInUser);
  }, []);

  const campaignPlaytestLevel = currentHash === '#/level-editor/playtest'
    ? getCampaignPlaytestLevel()
    : null;
  const isEditorRoute = currentHash === '#/level-editor' ||
    (currentHash === '#/level-editor/playtest' && !campaignPlaytestLevel);

  if (isEditorRoute) {
    const isAdmin = Boolean(signedInUser && ADMIN_UIDS.includes(signedInUser.uid));
    if (isAdmin) {
      return <LevelEditor theme={theme} />;
    }

    return (
      <div style={getHudStyle(theme)} className="w-screen h-screen flex flex-col items-center justify-center text-hud-ink font-mono select-none p-4 uppercase">
        <div className="w-full max-w-md bg-hud-card border-4 border-hud-border p-6 text-center shadow-[inset_0_0_12px_rgba(0,0,0,0.25)]">
          <div className="text-2xl font-black mb-3 tracking-wider text-hud-ink">
            ACCESS DENIED
          </div>
          <div className="text-xs font-bold text-hud-secondary mb-6 tracking-wide leading-relaxed">
            THIS TOOL IS RESTRICTED TO ADMINISTRATORS.
          </div>
          <a
            href="#/"
            className="inline-block px-4 py-2 bg-hud-ink text-hud-card font-black text-xs hover:bg-hud-secondary border-2 border-hud-border active:translate-y-0.5"
          >
            RETURN TO GAME
          </a>
        </div>
      </div>
    );
  }

  const isAdmin = Boolean(
    signedInUser &&
    !signedInUser.isAnonymous &&
    ADMIN_UIDS.includes(signedInUser.uid),
  );

  return (
    <GameApp
      key={campaignPlaytestLevel ? `playtest-${campaignPlaytestLevel.id}-${campaignPlaytestLevel.spawns.length}` : 'default'}
      theme={theme}
      onThemeChange={selectTheme}
      campaignPlaytestLevel={campaignPlaytestLevel}
      isAdmin={isAdmin}
    />
  );
};

interface GameAppProps {
  campaignPlaytestLevel: CampaignLevel | null;
  isAdmin?: boolean;
  theme: GraphicsTheme;
  onThemeChange: (id: ThemeId) => void;
}

const GameApp: React.FC<GameAppProps> = ({ campaignPlaytestLevel, isAdmin = false, theme, onThemeChange }) => {
  const aiMode = useMemo(() => new URLSearchParams(window.location.search).get('ai') === '1', []);
  const initialRoomParam = useMemo(() => new URLSearchParams(window.location.search).get('room') || '', []);
  useEffect(() => {
    if (!window.matchMedia('(pointer: coarse) and (max-width: 1024px)').matches) return;

    const orientation = screen.orientation as ScreenOrientation & {
      lock?: (orientation: 'portrait') => Promise<void>;
    };
    if (!orientation || typeof orientation.lock !== 'function') return;

    orientation.lock('portrait').catch(() => {
      // The landscape overlay is the fallback when the browser blocks orientation locking.
    });
  }, []);
  const initialCampaignSettings = useMemo(
    () => campaignPlaytestLevel ? getCampaignPlaytestSettings(campaignPlaytestLevel) : null,
    [campaignPlaytestLevel],
  );
  const initialCampaignState = useMemo(
    () => campaignPlaytestLevel && initialCampaignSettings
      ? createCampaignPlaytestState(campaignPlaytestLevel, initialCampaignSettings)
      : null,
    [campaignPlaytestLevel, initialCampaignSettings],
  );
  const [settings, setSettings] = useState<GameSettings>(() =>
    resolveInitialSettings(initialCampaignSettings)
  );

  // Playtest settings must never reach localStorage: a playtest mount
  // would otherwise overwrite the player's real solo settings with the
  // level's grid size, race turns, bot difficulty and AI style, and the
  // next solo game would silently run the level's settings instead of
  // the player's. Playtest settings live only in this mount's state.
  useEffect(() => {
    if (campaignPlaytestLevel) return;
    saveStoredUserSettings(settings);
  }, [settings, campaignPlaytestLevel]);

  const [playMode, setPlayMode] = useState<PlayMode>('SOLO_AI');
  const [inLobby, setInLobby] = useState<boolean>(!campaignPlaytestLevel);
  const [inOnlineLobby, setInOnlineLobby] = useState<boolean>(false);
  const [showTurnHint, setShowTurnHint] = useState<boolean>(() => {
    try { return localStorage.getItem('snake-royale-turn-hint-dismissed') !== 'true'; } catch { return true; }
  });
  const [onlineRoomId, setOnlineRoomId] = useState<string>('');
  const [bridgeSecret, setBridgeSecret] = useState<string | null>(null);
  const [onlineRole, setOnlineRole] = useState<'p1' | 'p2' | 'spectator' | 'server' | null>(null);
  const [localBridgeArmed, setLocalBridgeArmed] = useState<boolean>(false);
  const localBridgeArmedRef = useRef<boolean>(false);
  const [localBridgeRoomId, setLocalBridgeRoomId] = useState<string>('');
  const localBridgeRoomIdRef = useRef<string>('');
  const [localBridgeSecret, setLocalBridgeSecret] = useState<string | null>(null);
  const [localBridgeReadyPending, setLocalBridgeReadyPending] = useState<boolean>(false);
  const [localBridgeArming, setLocalBridgeArming] = useState<boolean>(false);
  const [localBridgeTargetMode, setLocalBridgeTargetMode] = useState<'LOCAL_2P' | 'LOCAL_HOTSEAT' | 'SOLO_AI'>('LOCAL_2P');
  const localBridgeTargetModeRef = useRef<'LOCAL_2P' | 'LOCAL_HOTSEAT' | 'SOLO_AI'>('LOCAL_2P');
  const [localRoomCopied, setLocalRoomCopied] = useState<boolean>(false);
  const [localSecretCopied, setLocalSecretCopied] = useState<boolean>(false);
  const [customOnlineLevel, setCustomOnlineLevel] = useState<CampaignLevel | null>(null);
  const customOnlineLevelRef = useRef<CampaignLevel | null>(null);
  customOnlineLevelRef.current = customOnlineLevel;
  const [hasP1, setHasP1] = useState<boolean>(false);
  const [hasP2, setHasP2] = useState<boolean>(false);
  const [spectatorsCount, setSpectatorsCount] = useState<number>(0);

  const [gameState, setGameState] = useState<GameState>(() =>
    initialCampaignState ?? createLobbyState(resolveInitialSettings(initialCampaignSettings))
  );
  const [joinerAcknowledgedMatchStart, setJoinerAcknowledgedMatchStart] = useState(false);
  const joinerAcknowledgedMatchStartRef = useRef(false);
  const [hasAcknowledgedMatchStart, setHasAcknowledgedMatchStart] = useState(false);
  const hasAcknowledgedMatchStartRef = useRef(false);
  const acknowledgedMatchStartRef = useRef<string | null>(null);
  const [gameOverConfirmed, setGameOverConfirmed] = useState(false);
  const [activeHitstop, setActiveHitstop] = useState<HitstopInfo | null>(null);
  const activeHitstopRef = useRef<HitstopInfo | null>(null);
  activeHitstopRef.current = activeHitstop;
  const hitstopUntilRef = useRef<number>(0);
  const hitstopTimerRef = useRef<NodeJS.Timeout | null>(null);
  // Guest-side online playback beat: holds a broadcast turn-step for the
  // visible pause duration before rendering. If a newer step arrives during
  // the hold, the old one is dropped (replace, don't queue).
  const guestBeatTimerRef = useRef<NodeJS.Timeout | null>(null);
  // Guest shadow snapshot: at lock time, store the computed committed path
  // for the guest's own seat. During execute playback, the live buffer is
  // drained as the host acknowledges moves, which would make the shadow
  // "chase" the snake. The snapshot freezes the original plan.
  const guestShadowSnapshotRef = useRef<Record<string, Position[] | undefined>>({});
  const [fatalMoveSnakes, setFatalMoveSnakes] = useState<string[]>([]);
  const fatalMoveSnakesRef = useRef<string[]>([]);
  fatalMoveSnakesRef.current = fatalMoveSnakes;
  const fatalMoveTimerRef = useRef<NodeJS.Timeout | null>(null);
  const realTimeInputBufferRef = useRef<Record<string, Direction[]>>({});
  const [latencyModalOpen, setLatencyModalOpen] = useState<boolean>(false);
  const latencyModalOpenRef = useRef<boolean>(false);
  latencyModalOpenRef.current = latencyModalOpen;
  const [settingsModalOpen, setSettingsModalOpen] = useState<boolean>(false);
  const settingsModalOpenRef = useRef<boolean>(false);
  settingsModalOpenRef.current = settingsModalOpen;
  const [menuOpen, setMenuOpen] = useState<boolean>(false);
  const menuOpenRef = useRef<boolean>(false);
  menuOpenRef.current = menuOpen;
  const [menuControlsOnly, setMenuControlsOnly] = useState<boolean>(false);
  const menuDisarmRef = useRef<(() => void) | null>(null);
  const [latencyReport, setLatencyReport] = useState<LatencyReport>(() => networkManager.getLatencyReport());
  const [gamepadCount, setGamepadCount] = useState<number>(0);
  const [isNintendoController, setIsNintendoController] = useState<boolean>(false);
  const [choosingSkillMap, setChoosingSkillMap] = useState<Record<string, boolean>>({});
  const choosingSkillMapRef = useRef(choosingSkillMap);
  choosingSkillMapRef.current = choosingSkillMap;
  const [pendingPrimesMap, setPendingPrimesMap] = useState<Record<string, number>>({});
  const pendingPrimesMapRef = useRef(pendingPrimesMap);
  pendingPrimesMapRef.current = pendingPrimesMap;

  // Mouse seat binding & desktop mouse controls
  const [mouseSeat, setMouseSeat] = useState<'p1' | 'p2'>('p1');
  const mouseSeatRef = useRef<'p1' | 'p2'>('p1');
  mouseSeatRef.current = mouseSeat;
  const lastMenuDeviceRef = useRef<'mouse' | 'keyboard' | 'gamepad' | null>(null);
  const hasClaimedMouseRef = useRef<boolean>(false);
  const [deniedCells, setDeniedCells] = useState<{ x: number; y: number; id: number }[]>([]);
  const lastClickInfoRef = useRef<{ cell: Position; time: number; targetSeat: string } | null>(null);

  useEffect(() => {
    if (gameState.phase !== 'OVER' || inLobby || inOnlineLobby) {
      setGameOverConfirmed(false);
    }
  }, [gameState.phase, inLobby, inOnlineLobby]);

  // In-game menu only exists inside a live match (and never on the hotseat
  // pass screen or PIN pad). Close it when any of those states occur.
  useEffect(() => {
    if (inLobby || inOnlineLobby || gameState.phase === 'OVER') {
      setMenuOpen(false);
      if (menuControlsOnly) {
        setSettingsModalOpen(false);
        setMenuControlsOnly(false);
      }
    }
  }, [inLobby, inOnlineLobby, gameState.phase, menuControlsOnly]);

  // Optional display name + room seat names + series score
  const [displayName, setDisplayName] = useState<string>(() => {
    try { return localStorage.getItem('snake-royale-name') || ''; } catch { return ''; }
  });
  const [displayNameP2, setDisplayNameP2] = useState<string>(() => {
    try { return localStorage.getItem('snake-royale-name-p2') || ''; } catch { return ''; }
  });
  const [playerNames, setPlayerNames] = useState<{ p1: string; p2: string }>({ p1: 'PLAYER 1', p2: 'PLAYER 2' });
  const playerNamesRef = useRef(playerNames);
  playerNamesRef.current = playerNames;
  const [series, setSeries] = useState<{ p1: number; p2: number; draws: number }>({ p1: 0, p2: 0, draws: 0 });
  const seriesCountedRef = useRef<boolean>(false);

  // MATCH REPLAY: recorded states
  const [matchHistory, setMatchHistory] = useState<GameState[]>(() =>
    initialCampaignState ? [initialCampaignState] : []
  );
  const turnDecisionsRef = useRef<TurnDecision[]>([]);
  const agentDrivenRef = useRef<{ p1: boolean; p2: boolean; [key: string]: boolean }>({ p1: false, p2: false });
  const [replayActive, setReplayActive] = useState<boolean>(false);
  const [replayIdx, setReplayIdx] = useState<number>(0);
  const [replayPlaying, setReplayPlaying] = useState<boolean>(false);
  const [replaySpeed, setReplaySpeed] = useState<number>(5);
  // Mirror of matchHistory for callbacks that need its length (hotseat
  // round snapshots). Synced by effect below, next to the replay driver.
  const matchHistoryRef = useRef<GameState[]>([]);
  useEffect(() => { matchHistoryRef.current = matchHistory; }, [matchHistory]);

  const handleDisplayNameChange = useCallback((value: string) => {
    setDisplayName(value);
    try { localStorage.setItem('snake-royale-name', value); } catch { /* private mode */ }
  }, []);

  const handleDisplayNameP2Change = useCallback((value: string) => {
    setDisplayNameP2(value);
    try { localStorage.setItem('snake-royale-name-p2', value); } catch { /* private mode */ }
  }, []);

  // Replay playback driver
  useEffect(() => {
    if (!replayActive || !replayPlaying) return;
    const id = setInterval(() => {
      setReplayIdx(prev => {
        if (prev >= matchHistory.length - 1) {
          setReplayPlaying(false);
          return prev;
        }
        return prev + 1;
      });
    }, 1000 / replaySpeed);
    return () => clearInterval(id);
  }, [replayActive, replayPlaying, replaySpeed, matchHistory.length]);

  const stateRef = useRef<GameState>(gameState);
  stateRef.current = gameState;
  const initialBuffers = Object.fromEntries(gameState.snakes.map(snake => [snake.id, [] as BufferEntry[]]));
  const [moveBuffers, setMoveBuffers] = useState<Record<string, BufferEntry[]>>(initialBuffers);
  const moveBuffersRef = useRef<Record<string, BufferEntry[]>>(initialBuffers);
  moveBuffersRef.current = moveBuffers;

  const clearMoveBuffers = useCallback(() => {
    const emptyBuffers = Object.fromEntries(stateRef.current.snakes.map(snake => [snake.id, []]));
    moveBuffersRef.current = emptyBuffers;
    setMoveBuffers(emptyBuffers);
    const emptyPrimes = Object.fromEntries(stateRef.current.snakes.map(snake => [snake.id, 0]));
    pendingPrimesMapRef.current = emptyPrimes;
    setPendingPrimesMap(emptyPrimes);
  }, []);

  // TURN-BASED MOVE LOCKS
  const initialSeatRecords = Object.fromEntries(gameState.snakes.map(snake => [snake.id, false]));
  const locksRef = useRef<Record<string, boolean>>(initialSeatRecords);
  const [locks, setLocks] = useState<Record<string, boolean>>(initialSeatRecords);

  // BOT-BALANCE SPEC (Changes 2 + 4): per-AI-snake plan projections
  // (opponent bodies the locked plan expects after each executed
  // entry — the divergence check compares the live board against
  // these) and HARD chain intent carried across locks.
  const planProjectionsRef = useRef<Record<string, { bodiesByPly: Record<string, Position[]>[]; lockedCount: number }>>({});
  const chainIntentRef = useRef<Record<string, ChainIntent | null>>({});

  // LOCAL 2P HOTSEAT (simultaneous-resolution): one phone, one shared control set,
  // players pass the phone. Active seat = whose turn it is (unlock + plan).
  const [hotseatActiveSeat, setHotseatActiveSeat] = useState<'p1' | 'p2'>('p1');
  const hotseatActiveSeatRef = useRef<'p1' | 'p2'>('p1');
  hotseatActiveSeatRef.current = hotseatActiveSeat;
  // Pass screen: which player the phone should pass TO (null = no pass screen).
  const [hotseatPassTo, setHotseatPassTo] = useState<'p1' | 'p2' | null>(null);
  const hotseatPassToRef = useRef<'p1' | 'p2' | null>(null);
  hotseatPassToRef.current = hotseatPassTo;
  // PIN pad: 'set' = first lock (choose a PIN or skip), 'unlock' = enter PIN to execute.
  const [hotseatPinPad, setHotseatPinPad] = useState<null | { mode: 'set' | 'unlock'; seat: 'p1' | 'p2' }>(null);
  const hotseatPinPadRef = useRef<null | { mode: 'set' | 'unlock'; seat: 'p1' | 'p2' }>(null);
  hotseatPinPadRef.current = hotseatPinPad;
  const [hotseatPinInput, setHotseatPinInput] = useState<string>('');
  const [hotseatPinError, setHotseatPinError] = useState<string | null>(null);
  // Per-match PINs: undefined = first lock not done yet; '' = no PIN; '12' = PIN set.
  const [hotseatPins, setHotseatPins] = useState<Record<string, string | undefined>>({});
  const hotseatPinsRef = useRef<Record<string, string | undefined>>({});
  hotseatPinsRef.current = hotseatPins;
  // True while a hotseat execution chain (move playback) is in progress.
  const [hotseatExecuting, setHotseatExecuting] = useState<boolean>(false);
  const hotseatExecutingRef = useRef<boolean>(false);
  hotseatExecutingRef.current = hotseatExecuting;
  const hotseatChainRef = useRef<boolean>(false);
  const hotseatStepTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Timer for the hotseat round playback chain (P2's viewing). Separate
  // from the live chain's step timer; quit clears both.
  const hotseatReplayTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Hotseat simultaneous-resolution: a round replay owed to one seat.
  // Set when a live round resolves (the seat that did not trigger it still
  // has to watch it); preserved across consecutive short turns while that seat
  // stays locked, and consumed at unlock via playHotseatRoundReplay.
  const hotseatReplayRef = useRef<HotseatReplayBacklog | null>(null);
  // Set when the active human hotseat seat has an unviewed replay backlog
  // waiting behind an Unlock (and optional PIN) gate.
  const [hotseatAwaitingUnlock, setHotseatAwaitingUnlock] = useState<HotseatSeat | null>(null);
  const hotseatAwaitingUnlockRef = useRef<HotseatSeat | null>(null);
  hotseatAwaitingUnlockRef.current = hotseatAwaitingUnlock;
  // Set after a live Hotseat round resolves and needs a handoff, keeping final
  // board positions visible until the player confirms Turn Done.
  const [hotseatTurnDoneTo, setHotseatTurnDoneTo] = useState<HotseatSeat | null>(null);
  const hotseatTurnDoneToRef = useRef<HotseatSeat | null>(null);
  hotseatTurnDoneToRef.current = hotseatTurnDoneTo;
  const executeHotseatRoundRef = useRef<(triggerSeat: HotseatSeat) => void>(() => {});

  const handleHotseatConfirmTurnDone = useCallback(() => {
    const next = hotseatTurnDoneToRef.current;
    if (!next) return;
    soundEngine.playMenuSelect();
    hotseatTurnDoneToRef.current = null;
    setHotseatTurnDoneTo(null);
    setHotseatPassTo(next);
  }, []);

  const finishHotseatLock = useCallback((
    seat: HotseatSeat,
    pinsOverride?: Record<string, string | undefined>,
  ) => {
    const aliveSeats = stateRef.current.snakes
      .filter(s => s.isAlive)
      .map(s => s.id as HotseatSeat);
    const decision = resolveHotseatPostLock({
      seat,
      pins: pinsOverride ?? hotseatPinsRef.current,
      locks: locksRef.current,
      aliveSeats,
      aiBridgeActive: localBridgeArmedRef.current,
    });
    if (decision.action === 'PROMPT_PIN_SET') {
      setHotseatPinInput('');
      setHotseatPinError(null);
      setHotseatPinPad({ mode: 'set', seat: decision.seat });
    } else if (decision.action === 'EXECUTE_ROUND') {
      executeHotseatRoundRef.current(decision.triggerSeat);
    } else if (decision.action === 'PASS_TO') {
      setHotseatPassTo(decision.nextSeat);
    }
  }, []);

  // After a hotseat lock lands: PIN setup (first lock in human hotseat), then
  // immediately resolve if both seats are locked or pass to the unlocked seat.
  const hotseatAfterLock = useCallback((seat: HotseatSeat) => {
    finishHotseatLock(seat);
  }, [finishHotseatLock]);

  // Close the in-game menu (and controls-only modal) if the hotseat pass screen
  // or PIN pad opens (e.g. when the think timer auto-locks behind the menu).
  useEffect(() => {
    if (hotseatPassTo !== null || hotseatPinPad !== null) {
      setMenuOpen(false);
      if (menuControlsOnly) {
        setSettingsModalOpen(false);
        setMenuControlsOnly(false);
      }
    }
  }, [hotseatPassTo, hotseatPinPad, menuControlsOnly]);

  // Hotseat input gate: only the active player's inputs count, and none
  // count while the pass screen, PIN pad, unlock replay gate, or playback is up.
  // RTDB bridge commands for P2 in Hotseat vs AI bypass the human seat gate.
  const hotseatBlocksInput = (targetKey: string, isBridgeCommand = false): boolean => {
    if (playModeRef.current === 'SOLO_AI' && localBridgeArmedRef.current && targetKey === 'p1' && !isBridgeCommand) return true;
    if (playModeRef.current !== 'LOCAL_HOTSEAT') return false;
    if (isBridgeCommand && localBridgeArmedRef.current && targetKey === 'p2') return false;
    if (targetKey !== hotseatActiveSeatRef.current) return true;
    if (hotseatPassToRef.current !== null) return true;
    if (hotseatExecutingRef.current) return true;
    if (hotseatPinPadRef.current !== null) return true;
    if (hotseatAwaitingUnlockRef.current !== null) return true;
    if (hotseatTurnDoneToRef.current !== null) return true;
    return false;
  };

  // Pending score/SP increments waiting for their fly effect to land.
  // The HUD displays actual − pending, so the card number ticks up
  // exactly when the +N lands, not when the token is eaten.
  const [pendingScore, setPendingScore] = useState<Record<string, number>>({});
  const [pendingSp, setPendingSp] = useState<Record<string, number>>({});
  const [thinkTimeRemaining, setThinkTimeRemaining] = useState<Record<string, number | null>>(
    Object.fromEntries(gameState.snakes.map(snake => [snake.id, null])),
  );
  const thinkTimeRemainingRef = useRef(thinkTimeRemaining);
  thinkTimeRemainingRef.current = thinkTimeRemaining;
  const thinkTimeEndsRef = useRef<Record<string, number | null>>(
    Object.fromEntries(gameState.snakes.map(snake => [snake.id, null])),
  );
  const lastThinkTimeTickRef = useRef<Record<string, number | null>>(
    Object.fromEntries(gameState.snakes.map(snake => [snake.id, null])),
  );
  const notifiedPlanningWindowRef = useRef<Record<string, boolean>>(
    Object.fromEntries(gameState.snakes.map(snake => [snake.id, false])),
  );
  const sentTickRef = useRef<number>(-1);
  const activeMatchRef = useRef<MatchIdentity | null>(null);
  const lastStateRevisionRef = useRef<number>(-1);
  const lastInputSequenceRef = useRef<{ p1: number; p2: number }>({ p1: 0, p2: 0 });
  const lastBridgeCommandSequencesRef = useRef<Record<string, { matchId: string; seq: number }>>({});
  const localMatchNumberRef = useRef<number>(0);
  const localStateRevisionRef = useRef<number>(0);
  const startNewMatchRef = useRef<() => void>(() => {});
  // BUGFIX 7: tracks the last STATE_SYNC tick processed on the guest so the
  // buffer drain runs exactly once per completed step. Duplicate, stale, or
  // re-delivered states must never consume buffered moves.
  const lastStateTickRef = useRef<number>(-1);

  const viewerSeat: 'p1' | 'p2' | null = useMemo(() => {
    if (playMode === 'SOLO_AI') return 'p1';
    if (playMode === 'ONLINE_HOST') return 'p1';
    if (playMode === 'ONLINE_JOIN') return onlineRole === 'p1' ? 'p1' : onlineRole === 'p2' ? 'p2' : null;
    if (playMode === 'ONLINE_SERVER' || playMode === 'ONLINE_SPECTATOR') return null;
    if (playMode === 'LOCAL_2P') return null; // Both local on shared keyboard
    // Hotseat: the active player is the one holding the phone, so they
    // see their own queue/paths and the inactive player's stay hidden.
    if (playMode === 'LOCAL_HOTSEAT') return hotseatActiveSeat;
    return 'p1';
  }, [playMode, onlineRole, hotseatActiveSeat]);

  const replayDecisionQueues = useMemo(() => {
    if (!replayActive) return null;
    const baseState = matchHistory[replayIdx] ?? gameState;
    const currentTick = baseState.tick;
    const decisions = turnDecisionsRef.current;
    const queues: Record<string, BufferEntry[]> = Object.fromEntries(
      baseState.snakes.map(snake => [snake.id, [] as BufferEntry[]]),
    );
    for (const snake of baseState.snakes) {
      if (!snake.isAlive) continue;
      const seat = snake.id;
      const exactDecision = decisions.find(d => d.seat === seat && d.tick === currentTick);
      if (exactDecision) {
        queues[seat] = exactDecision.queue;
        continue;
      }
      // If a multi-move buffer was locked on an earlier tick and is still draining on currentTick,
      // slice the remaining uncommitted moves so the replay HUD shows the active buffer.
      const priorDecisions = decisions.filter(d => d.seat === seat && d.tick < currentTick);
      const latestPrior = priorDecisions[priorDecisions.length - 1];
      if (latestPrior) {
        const elapsedTicks = currentTick - latestPrior.tick;
        if (elapsedTicks > 0 && elapsedTicks < latestPrior.queue.length) {
          queues[seat] = latestPrior.queue.slice(elapsedTicks);
        }
      }
    }
    return queues;
  }, [replayActive, matchHistory, replayIdx, gameState]);

  const displayState = useMemo(() => {
    const baseState = replayActive ? (matchHistory[replayIdx] ?? gameState) : gameState;
    const stateCopy: GameState = {
      ...baseState,
      snakes: baseState.snakes.map(snake => ({ ...snake, body: [...snake.body] })),
      ...(baseState.walls ? { walls: [...baseState.walls] } : {}),
      ...(baseState.rattleWalls ? { rattleWalls: [...baseState.rattleWalls] } : {}),
    };
    // Hold back pending score/SP until their fly effects land.
    if (!replayActive) {
      for (const snake of stateCopy.snakes) {
        snake.score = Math.max(0, snake.score - (pendingScore[snake.id] ?? 0));
        snake.skillPoints = Math.max(0, (snake.skillPoints ?? 0) - (pendingSp[snake.id] ?? 0));
      }
    }
    if (settings.turnBased && !replayActive) {
      const showP1 = playMode === 'LOCAL_2P' || viewerSeat === 'p1';
      const showP2 = playMode === 'LOCAL_2P' || viewerSeat === 'p2';
      const previewRattleWalls: RattleWall[] = [];

      if (showP1 && !locks.p1 && (moveBuffers.p1.length > 0 || (pendingPrimesMap.p1 ?? 0) > 0)) {
        const snake = stateCopy.snakes.find(candidate => candidate.id === 'p1');
        if (snake) {
          const preview = computePreviewPlan(snake, moveBuffers.p1, pendingPrimesMap.p1 ?? 0);
          snake.body = preview.body;
          previewRattleWalls.push(...preview.rattleWalls);
        }
      }
      if (showP2 && !locks.p2 && (moveBuffers.p2.length > 0 || (pendingPrimesMap.p2 ?? 0) > 0)) {
        const snake = stateCopy.snakes.find(candidate => candidate.id === 'p2');
        if (snake) {
          const preview = computePreviewPlan(snake, moveBuffers.p2, pendingPrimesMap.p2 ?? 0);
          snake.body = preview.body;
          previewRattleWalls.push(...preview.rattleWalls);
        }
      }
      if (previewRattleWalls.length > 0) {
        stateCopy.walls = [...(stateCopy.walls ?? []), ...previewRattleWalls];
        stateCopy.rattleWalls = [...(stateCopy.rattleWalls ?? []), ...previewRattleWalls];
      }
    }
    return stateCopy;
  }, [replayActive, matchHistory, replayIdx, gameState, moveBuffers, locks, settings.turnBased, playMode, viewerSeat, pendingScore, pendingSp, pendingPrimesMap]);

  const lockedPaths = useMemo(() => {
    if (!settings.turnBased || replayActive) return undefined;

    const showP1 = playMode === 'LOCAL_2P' || viewerSeat === 'p1';
    const showP2 = playMode === 'LOCAL_2P' || viewerSeat === 'p2';

    // Guest shadow snapshot: in ONLINE_JOIN, the guest's live buffer drains
    // as the host acknowledges moves during execute. Use the frozen path
    // from lock time for the guest's own seat so the shadow doesn't chase.
    const isGuest = playMode === 'ONLINE_JOIN';
    const guestSeat = onlineRole === 'p1' ? 'p1' : onlineRole === 'p2' ? 'p2' : null;

    const getPath = (seatId: 'p1' | 'p2', show: boolean): Position[] | undefined => {
      if (!show || !locks[seatId]) return undefined;
      if (isGuest && guestSeat === seatId) {
        const snap = guestShadowSnapshotRef.current[seatId];
        if (snap && snap.length > 0) return snap;
      }
      const buf = moveBuffers[seatId];
      if (!buf || buf.length === 0) return undefined;
      const snake = gameState.snakes.find(s => s.id === seatId);
      if (!snake) return undefined;
      return computeCommittedPath(snake, buf);
    };

    return {
      p1: getPath('p1', showP1),
      p2: getPath('p2', showP2),
    };
  }, [settings.turnBased, replayActive, locks, moveBuffers, gameState, playMode, viewerSeat, onlineRole]);

  const plannedPaths = useMemo(() => {
    if (!settings.turnBased || replayActive || gameState.phase === 'OVER') return undefined;

    const showP1 = playMode === 'LOCAL_2P' || viewerSeat === 'p1';
    const showP2 = playMode === 'LOCAL_2P' || viewerSeat === 'p2';

    const getPlanned = (seatId: 'p1' | 'p2', show: boolean): Position[] | undefined => {
      if (!show || locks[seatId]) return undefined;
      const buf = moveBuffers[seatId];
      if (!buf || buf.length === 0) return undefined;
      const snake = gameState.snakes.find(s => s.id === seatId);
      if (!snake || !snake.isAlive) return undefined;
      return computeCommittedPath(snake, buf);
    };

    return {
      p1: getPlanned('p1', showP1),
      p2: getPlanned('p2', showP2),
    };
  }, [settings.turnBased, replayActive, gameState.phase, gameState.snakes, playMode, viewerSeat, locks, moveBuffers]);

  const bridgeSeatRef = useRef<'p1' | 'p2'>('p1');
  const soloAiP2OverriddenRef = useRef(false);

  const publishLocalBridgeState = useCallback((state: GameState, currentLocks: Record<string, boolean>) => {
    const roomId = localBridgeRoomIdRef.current;
    const match = activeMatchRef.current;
    if (!localBridgeArmedRef.current || !roomId || !match) return;

    const stateRevision = ++localStateRevisionRef.current;
    const updatedAt = Date.now();
    // Buffers stay hidden; only locks go out (identical to NetworkManager.broadcastState).
    const stateRefPath = ref(rtdb, `rooms/${roomId}/state/current`);
    set(stateRefPath, {
      matchId: match.matchId,
      matchNumber: match.matchNumber,
      stateRevision,
      state,
      locks: currentLocks,
      tick: state.tick,
      updatedAt,
    }).catch(error => {
      console.warn(`Writing local bridge state to RTDB: ${error instanceof Error ? error.message : String(error)}`);
    });
  }, []);

  const teardownLocalBridge = useCallback(() => {
    const roomId = localBridgeRoomIdRef.current;
    const wasArmed = localBridgeArmedRef.current || Boolean(roomId);
    localBridgeArmedRef.current = false;
    setLocalBridgeArmed(false);
    setLocalBridgeReadyPending(false);
    localBridgeRoomIdRef.current = '';
    setLocalBridgeRoomId('');
    setLocalBridgeSecret(null);
    localMatchNumberRef.current = 0;
    localStateRevisionRef.current = 0;
    if (wasArmed) {
      activeMatchRef.current = null;
      bridgeSeatRef.current = 'p1';
    }
    if (roomId) {
      remove(ref(rtdb, `bridgeSecrets/${roomId}`)).catch(() => {});
      remove(ref(rtdb, `rooms/${roomId}`)).catch(() => {});
    }
  }, []);

  const dispatchAiState = useCallback((state: GameState = stateRef.current) => {
    window.dispatchEvent(new CustomEvent<GameState>('snake-ai-state', {
      detail: cloneGameState(state, state.gridSize ?? settingsRef.current.gridSize),
    }));
  }, []);

  const settingsRef = useRef<GameSettings>(settings);
  settingsRef.current = settings;

  const playModeRef = useRef<PlayMode>(playMode);
  playModeRef.current = playMode;

  const onlineRoleRef = useRef<'p1' | 'p2' | 'spectator' | 'server' | null>(onlineRole);
  onlineRoleRef.current = onlineRole;

  const isBuiltInAiActive = useCallback(
    () => playModeRef.current === 'SOLO_AI' && !soloAiP2OverriddenRef.current,
    [],
  );

  useEffect(() => {
    document.documentElement.classList.toggle('snake-ai-mode', aiMode);
    return () => document.documentElement.classList.remove('snake-ai-mode');
  }, [aiMode]);

  // Clean up any in-flight fly effects when the game ends or the
  // component unmounts — no stuck graphics after VICTORY/DEFEAT.
  useEffect(() => {
    if (gameState.phase === 'OVER') {
      cleanupFlyEffects();
    }
  }, [gameState.phase]);
  useEffect(() => {
    return () => cleanupFlyEffects();
  }, []);

  // Active menu handler ref for zero-re-render gamepad/keyboard dispatch
  const activeHandlerRef = useRef<((action: GamepadMenuAction) => void) | null>(null);

  // The think-time model is the sole source of last-turn and cumulative times.
  const thinkRef = useRef(createThinkTimeModel(gameState.snakes.map(snake => snake.id)));
  const applyThinkTransition = useCallback((event: ThinkTimeEvent) => {
    const nextModel = transitionThinkTime(thinkRef.current, event);
    if (nextModel === thinkRef.current) return;
    thinkRef.current = nextModel;
    const nextState = applyThinkTimeModel(stateRef.current, nextModel);
    stateRef.current = nextState;
    setGameState(prev => applyThinkTimeModel(prev, nextModel));
  }, []);
  const thinkSessions = Object.fromEntries(Object.entries(thinkRef.current.sessions).map(([id, session]) =>
    [id, { startTime: session.planningStartedAt }],
  ));

  const maybeOpenPlanningSessions = useCallback(() => {
    const mode = playModeRef.current;
    const events = getPlanningEnteredEvents(
      stateRef.current,
      locksRef.current,
      mode,
      Date.now(),
      isBuiltInAiActive(),
    );
    // Hotseat: only the active player gets a planning session (think
    // timer), and only once pass/PIN/replay gates are clear.
    const filtered = mode === 'LOCAL_HOTSEAT'
      ? events.filter(event =>
          event.player === hotseatActiveSeatRef.current &&
          hotseatPassToRef.current === null &&
          hotseatPinPadRef.current === null &&
          hotseatAwaitingUnlockRef.current !== event.player &&
          hotseatTurnDoneToRef.current === null &&
          !hotseatExecutingRef.current
        )
      : events;
    for (const event of filtered) applyThinkTransition(event);
  }, [applyThinkTransition, isBuiltInAiActive]);

  const commitLocks = useCallback((
    nextLocks: Record<string, boolean>,
    emitState = true,
  ) => {
    const previousLocks = locksRef.current;
    locksRef.current = nextLocks;
    setLocks(nextLocks);

    const state = stateRef.current;
    if (state && state.snakes) {
      for (const snake of state.snakes) {
        if (!previousLocks[snake.id] && nextLocks[snake.id]) {
          snake.tokensSinceLock = 0;
        }
      }
    }

    const mode = playModeRef.current;
    const events = getThinkTimeLockEvents(previousLocks, nextLocks, Date.now());
    if (mode === 'ONLINE_JOIN') {
      const ownSeat = onlineRoleRef.current;
      if (ownSeat === 'p1' || ownSeat === 'p2') {
        for (const event of events) {
          if (event.player !== ownSeat) continue;
          applyThinkTransition(
            event.type === 'PLANNING_ENTERED'
              ? event
              : { type: 'CANCEL', player: ownSeat },
          );
        }
      }
    } else if (mode !== 'ONLINE_SPECTATOR') {
      for (const event of events) {
        if (event.player !== 'p1' && isBuiltInAiActive()) continue;
        if (event.type === 'PLANNING_ENTERED') {
          const state = stateRef.current;
          if (state.phase === 'OVER' || !state.snakes.find(snake => snake.id === event.player)?.isAlive) continue;
          if (
            mode === 'LOCAL_HOTSEAT' &&
            (
              event.player !== hotseatActiveSeatRef.current ||
              hotseatPassToRef.current !== null ||
              hotseatPinPadRef.current !== null ||
              hotseatAwaitingUnlockRef.current === event.player ||
              hotseatTurnDoneToRef.current !== null ||
              hotseatExecutingRef.current
            )
          ) continue;
        }
        applyThinkTransition(event);
      }
      maybeOpenPlanningSessions();
    }
    if (emitState) dispatchAiState();
  }, [applyThinkTransition, dispatchAiState, isBuiltInAiActive, maybeOpenPlanningSessions]);

  const getTargetKey = useCallback((
    playerSlot: 1 | 2,
    bridgeSeat?: 'p1' | 'p2',
  ): 'p1' | 'p2' => {
    if (
      bridgeSeat &&
      (playModeRef.current === 'SOLO_AI' || playModeRef.current === 'LOCAL_2P' || playModeRef.current === 'LOCAL_HOTSEAT')
    ) return bridgeSeat;
    if (playModeRef.current === 'SOLO_AI') return 'p1';
    if (playModeRef.current === 'ONLINE_HOST' || playModeRef.current === 'ONLINE_SERVER') return 'p1';
    if (playModeRef.current === 'ONLINE_JOIN') return onlineRoleRef.current === 'p1' ? 'p1' : 'p2';
    if (playModeRef.current === 'LOCAL_2P') return playerSlot === 2 ? 'p2' : 'p1';
    // Hotseat: shared keyboard, touch, and gamepad controls always target
    // whichever player is currently active on the device.
    if (playModeRef.current === 'LOCAL_HOTSEAT') return hotseatActiveSeatRef.current;
    return 'p1';
  }, []);

  const handleSkillButton = useCallback((playerSlot: 1 | 2) => {
    const current = stateRef.current;
    if (menuOpenRef.current || settingsModalOpenRef.current || latencyModalOpenRef.current) return;
    if (current.phase === 'OVER' || inLobby || inOnlineLobby) return;
    const targetKey = getTargetKey(playerSlot);
    if (hotseatBlocksInput(targetKey)) return;
    const snake = current.snakes.find(s => s.id === targetKey);
    if (!snake || !snake.isAlive) return;

    if (settingsRef.current.turnBased && snake.equippedSkill === 'rattle') {
      if (locksRef.current[targetKey]) return;
      const skillsAvail = current.skillsAvailable ?? settingsRef.current.skillsAvailable;
      if (!canActivateSkill(snake, current, skillsAvail)) {
        soundEngine.playDenied();
        return;
      }
      const buf = moveBuffersRef.current[targetKey] ?? [];
      if (buf.length >= getBufferCapacity(snake)) {
        soundEngine.playDenied();
        return;
      }
      const bufferedPrimes = buf.reduce((acc, entry) => {
        if (typeof entry !== 'string' && entry.type === 'rattle') {
          return acc + (entry.primes ?? 1);
        }
        return acc;
      }, 0);
      const currentPending = pendingPrimesMapRef.current[targetKey] ?? 0;
      const totalPrimes = bufferedPrimes + currentPending;

      if (!canAffordQueuedRattle(snake.skillPoints, totalPrimes)) {
        soundEngine.playDenied();
        return;
      }
      if (!canQueueRattleWithLength(snake.body.length, totalPrimes)) {
        soundEngine.playDenied();
        return;
      }

      soundEngine.playTick();
      setPendingPrimesMap(prev => {
        const updated = { ...prev, [targetKey]: (prev[targetKey] ?? 0) + 1 };
        pendingPrimesMapRef.current = updated;
        return updated;
      });
      return;
    }

    if (choosingSkillMapRef.current[targetKey]) {
      soundEngine.playTick();
      setChoosingSkillMap(prev => {
        const updated = { ...prev, [targetKey]: false };
        choosingSkillMapRef.current = updated;
        return updated;
      });
      return;
    }

    const skillsAvail = current.skillsAvailable ?? settingsRef.current.skillsAvailable;
    if (!canActivateSkill(snake, current, skillsAvail)) {
      soundEngine.playDenied();
      return;
    }
    if (settingsRef.current.turnBased) {
      if (locksRef.current[targetKey]) return;
      const buf = moveBuffersRef.current[targetKey] ?? [];
      if (buf.length >= getBufferCapacity(snake)) {
        soundEngine.playDenied();
        return;
      }
      const skillId = snake.equippedSkill;
      if (!skillId) {
        soundEngine.playDenied();
        return;
      }
      const queuedSkills = buf.filter(entry => typeof entry !== 'string' && entry.type === skillId).length;
      if (!canAffordQueuedSkill(snake.skillPoints, skillId, queuedSkills)) {
        soundEngine.playDenied();
        return;
      }
    }

    soundEngine.playTick();
    setChoosingSkillMap(prev => {
      const nextVal = !prev[targetKey];
      const updated = { ...prev, [targetKey]: nextVal };
      choosingSkillMapRef.current = updated;
      return updated;
    });
  }, [getTargetKey, inLobby, inOnlineLobby]);

  const canUseSkillForSeat = useCallback((seat: string): boolean => {
    if (!settings.turnBased) return false;
    if (gameState.phase === 'OVER' || inLobby || inOnlineLobby || replayActive) return false;
    if (playMode === 'SOLO_AI' && seat !== 'p1') return false;
    if ((playMode === 'ONLINE_HOST' || playMode === 'ONLINE_SERVER') && seat !== 'p1') return false;
    if (playMode === 'ONLINE_JOIN' && seat !== (onlineRole ?? 'p2')) return false;
    if (playMode === 'ONLINE_SPECTATOR') return false;
    if (locks[seat]) return false;
    const snake = gameState.snakes.find(s => s.id === seat);
    if (!snake || !snake.isAlive || !snake.equippedSkill) return false;
    if (!canActivateSkill(snake, gameState, gameState.skillsAvailable ?? settings.skillsAvailable)) {
      return false;
    }
    const buf = moveBuffers[seat] ?? [];
    if (buf.length >= getBufferCapacity(snake)) return false;
    const skillId = snake.equippedSkill;
    if (!skillId) return false;

    if (skillId === 'rattle') {
      const bufferedPrimes = buf.reduce((acc, e) => {
        if (typeof e !== 'string' && e.type === 'rattle') {
          return acc + (e.primes ?? 1);
        }
        return acc;
      }, 0);
      const totalPrimes = bufferedPrimes + (pendingPrimesMap[seat] ?? 0);
      if (!canAffordQueuedRattle(snake.skillPoints, totalPrimes)) return false;
      if (!canQueueRattleWithLength(snake.body.length, totalPrimes)) return false;
      return true;
    }

    if (choosingSkillMap[seat]) return false;
    const queued = buf.filter(e => typeof e !== 'string' && e.type === skillId).length;
    if (!canAffordQueuedSkill(snake.skillPoints, skillId, queued)) return false;
    return true;
  }, [settings.turnBased, settings.skillsAvailable, gameState, inLobby, inOnlineLobby, replayActive, playMode, onlineRole, locks, choosingSkillMap, moveBuffers, pendingPrimesMap]);

  const setLock = useCallback((who: string, isAuto = false) => {
    const mode = playModeRef.current;
    const isOnline = mode === 'ONLINE_HOST' || mode === 'ONLINE_JOIN' || mode === 'ONLINE_SERVER';
    const isAuthority = mode === 'ONLINE_HOST' || mode === 'ONLINE_SERVER';
    if (
      isOnline &&
      !canLockOnlineMatch(
        stateRef.current.readyConfirmed,
        isAuthority,
        joinerAcknowledgedMatchStartRef.current,
      )
    ) return false;

    pendingPrimesMapRef.current = { ...pendingPrimesMapRef.current, [who]: 0 };
    setPendingPrimesMap(prev => ({ ...prev, [who]: 0 }));
    thinkTimeEndsRef.current = { ...thinkTimeEndsRef.current, [who]: null };
    lastThinkTimeTickRef.current = { ...lastThinkTimeTickRef.current, [who]: null };
    notifiedPlanningWindowRef.current = { ...notifiedPlanningWindowRef.current, [who]: false };
    setThinkTimeRemaining(prev => ({ ...prev, [who]: null }));
    commitLocks({ ...locksRef.current, [who]: true });
    // Guest shadow snapshot: freeze the committed path at lock time so the
    // own-player shadow doesn't chase the snake during execute playback
    // (the live buffer drains as the host acknowledges moves).
    if (mode === 'ONLINE_JOIN') {
      const myRole = onlineRoleRef.current;
      if (myRole === 'p1' || myRole === 'p2') {
        const snake = stateRef.current.snakes.find(s => s.id === myRole);
        const buf = moveBuffersRef.current[myRole] ?? [];
        if (snake && buf.length > 0) {
          guestShadowSnapshotRef.current[myRole] = computeCommittedPath(snake, buf);
        }
      }
    }
    if (playModeRef.current === 'ONLINE_HOST' || playModeRef.current === 'ONLINE_SERVER') {
      networkManager.broadcastState(stateRef.current, locksRef.current);
    } else if ((playModeRef.current === 'LOCAL_2P' || playModeRef.current === 'LOCAL_HOTSEAT' || playModeRef.current === 'SOLO_AI') && localBridgeArmedRef.current) {
      publishLocalBridgeState(stateRef.current, locksRef.current);
    }
    turnDecisionsRef.current.push({
      tick: stateRef.current.tick,
      seat: who,
      queue: [...moveBuffersRef.current[who]],
      lockedAt: Date.now(),
      autoLock: isAuto,
    });
    return true;
  }, [commitLocks, publishLocalBridgeState]);

  const clearLocks = useCallback(() => {
    const playerIds = stateRef.current.snakes.map(snake => snake.id);
    thinkTimeEndsRef.current = Object.fromEntries(playerIds.map(id => [id, null]));
    lastThinkTimeTickRef.current = Object.fromEntries(playerIds.map(id => [id, null]));
    notifiedPlanningWindowRef.current = Object.fromEntries(playerIds.map(id => [id, false]));
    thinkTimeRemainingRef.current = Object.fromEntries(playerIds.map(id => [id, null]));
    setThinkTimeRemaining(thinkTimeRemainingRef.current);
    locksRef.current = Object.fromEntries(playerIds.map(id => [id, false]));
    setLocks(locksRef.current);
    // Clear guest shadow snapshot when planning reopens — the frozen plan
    // is no longer relevant.
    guestShadowSnapshotRef.current = {};
    applyThinkTransition({ type: 'RESET' });
    clearMoveBuffers();
  }, [applyThinkTransition, clearMoveBuffers]);

  const playTickEvents = useCallback((events: {
    tokenEaten: Record<string, number>;
    shrinkTelegraphStarted: boolean;
    ringShrunk: boolean;
    deathOccurred: boolean;
    matchEnded: boolean;
  }) => {
    if (Object.values(events.tokenEaten).some(v => v > 0)) soundEngine.playTokenEat();
    if (events.shrinkTelegraphStarted) soundEngine.playShrinkWarning();
    if (events.ringShrunk) soundEngine.playRingShrunk();
    if (events.deathOccurred) soundEngine.playCrash();
    if (events.matchEnded) soundEngine.playVictory();
  }, []);

  const turnTimeoutRef = useRef<NodeJS.Timeout | null>(null);

  // True while an execution beat is scheduled; the tick-change effect must
  // not re-enter maybeAdvanceTurn mid-chain.
  const chainPendingRef = useRef<boolean>(false);

  const clearHitstop = useCallback(() => {
    if (hitstopTimerRef.current) {
      clearTimeout(hitstopTimerRef.current);
      hitstopTimerRef.current = null;
    }
    if (fatalMoveTimerRef.current) {
      clearTimeout(fatalMoveTimerRef.current);
      fatalMoveTimerRef.current = null;
    }
    // No timers pending means no chain pending — otherwise a quit
    // mid-execution would leave the guard set forever and block the
    // next match's tick-change kickoff.
    chainPendingRef.current = false;
    // Hotseat execution chain (separate from maybeAdvanceTurn's chain).
    hotseatChainRef.current = false;
    if (hotseatStepTimerRef.current) {
      clearTimeout(hotseatStepTimerRef.current);
      hotseatStepTimerRef.current = null;
    }
    hitstopUntilRef.current = 0;
    activeHitstopRef.current = null;
    setActiveHitstop(null);
    fatalMoveSnakesRef.current = [];
    setFatalMoveSnakes([]);
  }, []);

  const triggerHitstop = useCallback((
    prevState: GameState | null | undefined,
    nextState: GameState,
    onResume?: () => void,
  ): number => {
    if (aiMode || inLobby || inOnlineLobby || replayActive) {
      onResume?.();
      return 0;
    }
    const isCampaign = Boolean(
      campaignPlaytestLevel ||
      settingsRef.current.levelId ||
      nextState.campaignObjectives ||
      nextState.campaignTokenRules,
    );
    const info = getHitstopForTransition(prevState, nextState, isCampaign);
    if (!info) {
      onResume?.();
      return 0;
    }

    const newlyDeadIds = prevState
      ? nextState.snakes
          .filter(snake => {
            const prevSnake = prevState.snakes.find(candidate => candidate.id === snake.id);
            return prevSnake?.isAlive && !snake.isAlive;
          })
          .map(snake => snake.id)
      : [];

    if (hitstopTimerRef.current) {
      clearTimeout(hitstopTimerRef.current);
    }
    if (fatalMoveTimerRef.current) {
      clearTimeout(fatalMoveTimerRef.current);
      fatalMoveTimerRef.current = null;
    }
    fatalMoveSnakesRef.current = [];
    setFatalMoveSnakes([]);
    hitstopUntilRef.current = Date.now() + info.durationMs;
    activeHitstopRef.current = info;
    setActiveHitstop(info);
    hitstopTimerRef.current = setTimeout(() => {
      hitstopTimerRef.current = null;
      hitstopUntilRef.current = 0;
      activeHitstopRef.current = null;
      setActiveHitstop(null);

      if ((info.kind === 'DEATH' || info.kind === 'BOSS_DEATH') && newlyDeadIds.length > 0) {
        fatalMoveSnakesRef.current = newlyDeadIds;
        setFatalMoveSnakes(newlyDeadIds);
        fatalMoveTimerRef.current = setTimeout(() => {
          fatalMoveTimerRef.current = null;
          fatalMoveSnakesRef.current = [];
          setFatalMoveSnakes([]);
          onResume?.();
        }, 220);
      } else {
        onResume?.();
      }
    }, info.durationMs);
    return info.durationMs;
  }, [aiMode, campaignPlaytestLevel, inLobby, inOnlineLobby, replayActive]);

  useEffect(() => {
    return () => {
      if (turnTimeoutRef.current) {
        clearTimeout(turnTimeoutRef.current);
        turnTimeoutRef.current = null;
      }
      if (hitstopTimerRef.current) {
        clearTimeout(hitstopTimerRef.current);
        hitstopTimerRef.current = null;
      }
      if (fatalMoveTimerRef.current) {
        clearTimeout(fatalMoveTimerRef.current);
        fatalMoveTimerRef.current = null;
      }
      if (guestBeatTimerRef.current) {
        clearTimeout(guestBeatTimerRef.current);
        guestBeatTimerRef.current = null;
      }
    };
  }, []);

  const maybeAdvanceTurn = useCallback(() => {
    if (turnTimeoutRef.current) {
      clearTimeout(turnTimeoutRef.current);
      turnTimeoutRef.current = null;
    }

    const current = stateRef.current;
    const s = settingsRef.current;
    if (!s.turnBased || current.phase === 'OVER') return;
    // Do not re-enter mid-execution: the scheduled chain's own beat
    // advances the next step. Without this, a network input arriving
    // during the beat — the guest sends its next input on every tick
    // receipt — executes a step immediately, and a locked plan plays
    // out at network speed instead of the 550ms beat. Mid-beat inputs
    // just sit in the buffer until the beat lands.
    if (chainPendingRef.current) return;
    const isOnline = playModeRef.current === 'ONLINE_HOST' || playModeRef.current === 'ONLINE_JOIN' || playModeRef.current === 'ONLINE_SERVER';
    const isAuthority = playModeRef.current === 'ONLINE_HOST' || playModeRef.current === 'ONLINE_SERVER';
    if (
      isOnline &&
      !canLockOnlineMatch(
        current.readyConfirmed,
        isAuthority,
        joinerAcknowledgedMatchStartRef.current,
      )
    ) return;

    // Force the AI to replan every tick: clear its queued buffer and lock so
    // the planning below always runs from the live board. (The human player's
    // lock persists — their queued moves are their own commitment.)
    // Only for actual AI snakes: in LOCAL_2P, P2 is human and their buffer
    // must persist like P1's.
    // Once the AI's plan is in the visible buffer and locked, it cannot be
    // changed until all moves are executed and the buffer is empty. Only
    // replan when there's nothing left to execute.
    if (isBuiltInAiActive()) {
      for (const snake of current.snakes) {
        if (snake.isAlive && snake.id !== 'p1') {
          const buf = moveBuffersRef.current[snake.id];
          const isLocked = locksRef.current[snake.id];
          if (isLocked && buf && buf.length > 0) {
            // Change 2 (bot-balance spec): the locked plan executes
            // open-loop ONLY while the world matches its projections.
            // If an opponent has diverged from the body projected for
            // the plies already executed, drop the plan and replan
            // from the live board below.
            const proj = planProjectionsRef.current[snake.id];
            const diverged = !!proj && planDiverged(proj.bodiesByPly, proj.lockedCount - buf.length, current.snakes);
            // Change 9 §7.3 (Changes 6–9 spec): execution-time guard.
            // A brain whose profile carries executionGuardLoss also
            // drops its locked plan when the imminent buffered step
            // lands on a cell an opponent can now reach with a losing
            // tiebreak — a post-lock deviation planDiverged cannot see,
            // because the opponent is still ON its projected body (it
            // deviates on the same tick the step executes). Inert for
            // every other brain. Move entries only: a dart's landing
            // is a 3-step outcome, not a one-ply fact.
            const nextEntry = buf[0];
            const guardFires = nextEntry?.type === 'move' &&
              imminentStepLosingReachable(
                current,
                s.gridSize,
                snake.id,
                nextEntry.direction,
                s.campaignAiStyles?.[snake.id] ?? s.aiStyle,
                s.campaignAiDifficulties?.[snake.id] ?? s.botDifficulty,
              );
            if (!diverged && !guardFires) {
              continue; // Locked plan still executing — don't wipe it.
            }
            delete planProjectionsRef.current[snake.id];
          }
          moveBuffersRef.current[snake.id] = [];
          locksRef.current[snake.id] = false;
        }
      }
    }
    const aiSnakes = current.snakes.filter(snake =>
      snake.isAlive &&
      snake.id !== 'p1' &&
      !locksRef.current[snake.id],
    );
    if (isBuiltInAiActive()) {
      for (const aiSnake of aiSnakes) {
        // Replan from the live board EVERY tick into a HIDDEN plan (her brain).
        // The visible queue only ever shows LOCKED moves — the plan is never
        // displayed mid-thought. Lock length is dynamic by confidence: 1 careful
        // move when tight, up to 3 when wide open. Like a person: think, then
        // buffer, then lock.
        // Bot-balance spec (Changes 1/2/4/5): the planning itself lives in
        // buildAIPlan (src/game/ai.ts) — the sim advances every snake, routes
        // are scored as routes, HARD holds chain setups across locks, and the
        // plan carries the opponent projections the Change 2 divergence
        // check above compares the live board against.
        const botStyle = s.campaignAiStyles?.[aiSnake.id] ?? s.aiStyle;
        const botDifficulty = s.campaignAiDifficulties?.[aiSnake.id] ?? s.botDifficulty;
        const planResult = buildAIPlan({
          gameState: current,
          gridSize: s.gridSize,
          botRole: aiSnake.id,
          difficulty: botDifficulty,
          aiStyle: botStyle,
          skillsAvailable: current.skillsAvailable,
          raceTurns: s.raceTurns,
          intent: chainIntentRef.current[aiSnake.id] ?? null,
        });
        chainIntentRef.current[aiSnake.id] = planResult.intent;
        const hiddenPlan = planResult.plan;
        const lockCount = Math.min(planResult.lockCount, hiddenPlan.length);
        // Only the locked slice goes into the visible buffer. The rest of
        // hiddenPlan stays in her head — replanned fresh next tick.
        const aiBuffer = hiddenPlan.slice(0, lockCount);
        planProjectionsRef.current[aiSnake.id] = {
          bodiesByPly: planResult.projections.slice(0, lockCount),
          lockedCount: aiBuffer.length,
        };
        moveBuffersRef.current = { ...moveBuffersRef.current, [aiSnake.id]: aiBuffer };
        agentDrivenRef.current[aiSnake.id] = true;
        commitLocks({ ...locksRef.current, [aiSnake.id]: true });
        turnDecisionsRef.current.push({
          tick: current.tick,
          seat: aiSnake.id,
          queue: [...aiBuffer],
          lockedAt: Date.now(),
          autoLock: false,
        });
        applyThinkTransition({ type: 'CANCEL', player: aiSnake.id });
      }
      setMoveBuffers({ ...moveBuffersRef.current });
    }

    for (const snake of current.snakes) {
      if (!snake.isAlive) continue;
      if (!locksRef.current[snake.id]) return;
    }
    for (const snake of current.snakes) {
      if (!snake.isAlive) continue;
      const buffer = moveBuffersRef.current[snake.id] ?? [];
      const entry = buffer.shift();
      if (entry) {
        // Defensive: handle legacy raw direction strings
        if (typeof entry === 'string') {
          queueSnakeDirection(snake, entry as Direction);
        } else if (entry.type === 'dart') {
          if (entry.direction) {
            queueSnakeSkill(snake, { skillId: 'dart', direction: entry.direction });
          } else {
            queueSnakeDirection(snake, snake.direction);
          }
        } else if (entry.type === 'rattle') {
          if (entry.direction) {
            queueSnakeSkill(snake, { skillId: 'rattle', direction: entry.direction, primes: entry.primes ?? 1 });
          } else {
            queueSnakeDirection(snake, snake.direction);
          }
        } else {
          queueSnakeDirection(snake, entry.direction);
        }
      } else {
        queueSnakeDirection(snake, snake.direction);
      }
    }

    const prevState = stateRef.current;
    const { nextState, events } = processGameTick(prevState, s, 0);
    playTickEvents(events);

    if (!aiMode && events.tokenEaten) {
      for (const [snakeId, spAwarded] of Object.entries(events.tokenEaten)) {
        if (spAwarded && spAwarded > 0) {
          setPendingScore(prev => ({ ...prev, [snakeId]: (prev[snakeId] ?? 0) + 1 }));
          spawnTokenFlyEffect(snakeId, nextState, s.gridSize, () => {
            setPendingScore(prev => ({ ...prev, [snakeId]: Math.max(0, (prev[snakeId] ?? 0) - 1) }));
          });
          setPendingSp(prev => ({ ...prev, [snakeId]: (prev[snakeId] ?? 0) + spAwarded }));
          spawnSpFlyEffect(snakeId, nextState, s.gridSize, spAwarded, () => {
            setPendingSp(prev => ({ ...prev, [snakeId]: Math.max(0, (prev[snakeId] ?? 0) - spAwarded) }));
          });
        }
      }
    }

    const nextBuffers = Object.fromEntries(nextState.snakes.map(snake => [
      snake.id,
      snake.isAlive ? [...(moveBuffersRef.current[snake.id] ?? [])] : [],
    ]));
    moveBuffersRef.current = nextBuffers;
    setMoveBuffers(nextBuffers);

    const nextLocks = Object.fromEntries(nextState.snakes.map(snake => [
      snake.id,
      snake.isAlive && nextBuffers[snake.id].length > 0 && locksRef.current[snake.id],
    ]));
    stateRef.current = nextState;

    setGameState(nextState);
    setMatchHistory(prev => [...prev, nextState]);
    dispatchAiState(nextState);

    if (playModeRef.current === 'ONLINE_HOST' || playModeRef.current === 'ONLINE_SERVER') {
      networkManager.broadcastState(nextState, nextLocks);
    } else if ((playModeRef.current === 'LOCAL_2P' || playModeRef.current === 'SOLO_AI') && localBridgeArmedRef.current) {
      publishLocalBridgeState(nextState, nextLocks);
    }

    const openNextLockPhase = () => {
      // The chain's decision point — beat arrived, chain over.
      chainPendingRef.current = false;
      const mergedLocks = Object.fromEntries(stateRef.current.snakes.map(snake => [
        snake.id,
        snake.isAlive && (moveBuffersRef.current[snake.id]?.length ?? 0) > 0 && Boolean(nextLocks[snake.id] || locksRef.current[snake.id]),
      ]));
      commitLocks(mergedLocks, false);

      const canProgress =
        nextState.phase !== 'OVER' &&
        nextState.snakes
          .filter(snake => snake.isAlive)
          .every(snake =>
            (moveBuffersRef.current[snake.id]?.length ?? 0) > 0 ||
            (isBuiltInAiActive() && snake.id !== 'p1')
          );

      if (canProgress) {
        queueMicrotask(() => {
          turnTimeoutRef.current = null;
          maybeAdvanceTurn();
        });
      }
    };

    const freezeMs = (() => {
      let hitstopMs = 0;
      const openNextLockPhaseWithBeat = () => {
        if (aiMode) {
          openNextLockPhase();
        } else {
          setTimeout(() => openNextLockPhase(), 550);
        }
      };
      // Set BEFORE triggerHitstop — onResume may fire synchronously.
      chainPendingRef.current = true;
      hitstopMs = triggerHitstop(prevState, nextState, openNextLockPhaseWithBeat);
      return hitstopMs;
    })();
    // Dart resolution effects: zing sound + haptics
    if (nextState.dartTrail && nextState.dartTrail.length > 0) {
      soundEngine.playDart();
      for (const trail of nextState.dartTrail) {
        const who = trail.snakeId;
        // Controller rumble for the darting player's gamepad
        const slot = who === 'p2' ? 2 : 1;
        gamepadController.rumble(slot);
        // Phone vibration
        if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
          navigator.vibrate(50);
        }
      }
    }
    if (freezeMs > 0) {
      // During hitstop between board resolution and next lock phase, release
      // human seat locks so inputs pressed during the freeze buffer cleanly,
      // while deferring planning session opening until hitstop finishes.
      locksRef.current = nextLocks;
      setLocks(nextLocks);
    }
  }, [aiMode, applyThinkTransition, campaignPlaytestLevel, commitLocks, dispatchAiState, isBuiltInAiActive, playTickEvents, publishLocalBridgeState, triggerHitstop]);

  // Kick off AI planning at the start of turn-based solo/playtest matches so
  // bot cards immediately lock their initial plan and only active thinkers
  // remain highlighted.
  useEffect(() => {
    if (inLobby || inOnlineLobby || replayActive) return;
    if (!settings.turnBased || gameState.phase === 'OVER') return;
    if (!isBuiltInAiActive()) return;
    // Do not re-enter mid-execution: the scheduled chain's own beat
    // advances the next step.
    if (chainPendingRef.current) return;
    const hasUnlockedBot = gameState.snakes.some(
      snake => snake.isAlive && snake.id !== 'p1' && !locksRef.current[snake.id],
    );
    if (hasUnlockedBot) {
      maybeAdvanceTurn();
    }
  }, [gameState.phase, gameState.tick, inLobby, inOnlineLobby, isBuiltInAiActive, maybeAdvanceTurn, replayActive, settings.turnBased]);

  const autoLockPlayer = useCallback((who: string) => {
    if (locksRef.current[who]) return;
    const current = stateRef.current;

    if (playModeRef.current === 'LOCAL_HOTSEAT') {
      if (choosingSkillMapRef.current[who]) {
        setChoosingSkillMap(prev => {
          const updated = { ...prev, [who]: false };
          choosingSkillMapRef.current = updated;
          return updated;
        });
      }
      const locked = lockPlan(moveBuffersRef.current[who] ?? [], pendingPrimesMapRef.current[who] ?? 0);
      pendingPrimesMapRef.current = { ...pendingPrimesMapRef.current, [who]: locked.pendingPrimes };
      setPendingPrimesMap({ ...pendingPrimesMapRef.current });

      const snake = current.snakes.find(s => s.id === who);
      const nextBuffer = snake && snake.isAlive
        ? ensureNonEmptyHotseatTimeoutBuffer(locked.buffer, snake.direction)
        : locked.buffer;
      if (nextBuffer !== moveBuffersRef.current[who]) {
        moveBuffersRef.current = { ...moveBuffersRef.current, [who]: nextBuffer };
        setMoveBuffers({ ...moveBuffersRef.current });
      }
    }

    const buffer = moveBuffersRef.current[who];

    if (!setLock(who, true)) return;
    if (playModeRef.current === 'ONLINE_JOIN') {
      // Send the whole locked plan up front. The host's UI hides the
      // remote queue (Hud "Hidden" + no board path), so this no longer
      // leaks the plan — and the host can then step at beat pace instead
      // of waiting one network round trip per move.
      if (buffer.length > 0 && sentTickRef.current !== current.tick) {
        sentTickRef.current = current.tick;
        for (const entry of buffer) {
          networkManager.sendInput(entry, current.tick);
        }
      }
      return;
    }

    // Hotseat: first lock sets PIN (if needed), then resolves immediately if
    // both seats are locked or passes to the opponent.
    if (playModeRef.current === 'LOCAL_HOTSEAT') {
      hotseatAfterLock(who as HotseatSeat);
      return;
    }

    maybeAdvanceTurn();
  }, [hotseatAfterLock, maybeAdvanceTurn, setLock]);

  useEffect(() => {
    if (!settings.turnBased) {
      thinkTimeEndsRef.current = { p1: null, p2: null };
      lastThinkTimeTickRef.current = { p1: null, p2: null };
      thinkTimeRemainingRef.current = { p1: null, p2: null };
      notifiedPlanningWindowRef.current = { p1: false, p2: false };
      setThinkTimeRemaining({ p1: null, p2: null });
      return;
    }

    if (settings.thinkTimeSeconds === null) {
      thinkTimeEndsRef.current = { p1: null, p2: null };
      lastThinkTimeTickRef.current = { p1: null, p2: null };
      thinkTimeRemainingRef.current = { p1: null, p2: null };
      setThinkTimeRemaining({ p1: null, p2: null });
    }

    const clearCountdown = (who: 'p1' | 'p2') => {
      if (thinkTimeEndsRef.current[who] === null && thinkTimeRemainingRef.current[who] === null) return;
      thinkTimeEndsRef.current = { ...thinkTimeEndsRef.current, [who]: null };
      lastThinkTimeTickRef.current = { ...lastThinkTimeTickRef.current, [who]: null };
      thinkTimeRemainingRef.current = { ...thinkTimeRemainingRef.current, [who]: null };
      setThinkTimeRemaining({ ...thinkTimeRemainingRef.current });
    };

    const interval = setInterval(() => {
      const current = stateRef.current;
      const mode = playModeRef.current;
      const ready = current.readyConfirmed;
      const isOnline = mode === 'ONLINE_HOST' || mode === 'ONLINE_JOIN' || mode === 'ONLINE_SERVER';
      // The think timer keeps ticking while the in-game menu or controls modal is open;
      // if it expires, the plan auto-locks as if the player were idle.
      const matchActive =
        !inLobby &&
        !inOnlineLobby &&
        !localBridgeReadyPending &&
        !replayActive &&
        Date.now() >= hitstopUntilRef.current &&
        current.phase !== 'OVER' &&
        (!isOnline || (ready?.p1 && ready?.p2));

      (['p1', 'p2'] as const).forEach(who => {
        const isOwnSeat =
          mode === 'LOCAL_2P' ||
          (mode === 'LOCAL_HOTSEAT' && who === hotseatActiveSeatRef.current) ||
          (mode === 'SOLO_AI' && (who === 'p1' || !isBuiltInAiActive())) ||
          (mode === 'ONLINE_HOST' && who === 'p1') ||
          (mode === 'ONLINE_JOIN' && onlineRoleRef.current === who);
        const isAuthority =
          mode !== 'ONLINE_JOIN' &&
          mode !== 'ONLINE_SPECTATOR' &&
          !(mode === 'SOLO_AI' && who === 'p2' && isBuiltInAiActive());
        const snake = current.snakes.find(candidate => candidate.id === who);

        // Hotseat: only the active player's think timer runs, and never during
        // pass screen, PIN pad, round playback, or awaiting-unlock replay gate.
        if (
          mode === 'LOCAL_HOTSEAT' &&
          (
            who !== hotseatActiveSeatRef.current ||
            hotseatPassToRef.current !== null ||
            hotseatPinPadRef.current !== null ||
            hotseatExecutingRef.current ||
            hotseatAwaitingUnlockRef.current !== null ||
            hotseatTurnDoneToRef.current !== null
          )
        ) {
          clearCountdown(who);
          return;
        }

        if (
          !matchActive ||
          !isOwnSeat && !isAuthority ||
          !snake?.isAlive ||
          locksRef.current[who]
        ) {
          clearCountdown(who);
          if (notifiedPlanningWindowRef.current[who]) {
            notifiedPlanningWindowRef.current = { ...notifiedPlanningWindowRef.current, [who]: false };
          }
          return;
        }

        if (thinkTimeEndsRef.current[who] === null) {
          if (moveBuffersRef.current[who].length > 0) return;

          if (settings.thinkTimeSeconds !== null) {
            const endsAt = Date.now() + settings.thinkTimeSeconds * 1000;
            thinkTimeEndsRef.current = { ...thinkTimeEndsRef.current, [who]: endsAt };
            const initialCount = settings.thinkTimeSeconds;
            lastThinkTimeTickRef.current = { ...lastThinkTimeTickRef.current, [who]: initialCount };
            thinkTimeRemainingRef.current = { ...thinkTimeRemainingRef.current, [who]: initialCount };
            setThinkTimeRemaining({ ...thinkTimeRemainingRef.current });
          }
          if (!notifiedPlanningWindowRef.current[who]) {
            notifiedPlanningWindowRef.current = { ...notifiedPlanningWindowRef.current, [who]: true };
            soundEngine.playThinkTimeTick();
            if (isOwnSeat) {
              const slot = mode === 'LOCAL_2P' && who === 'p2' ? 2 : 1;
              gamepadController.rumble(slot);
            }
          }
          return;
        }

        const secondsLeft = Math.max(0, Math.ceil((thinkTimeEndsRef.current[who]! - Date.now()) / 1000));
        if (secondsLeft === 0) {
          clearCountdown(who);
          autoLockPlayer(who);
          return;
        }

        if (lastThinkTimeTickRef.current[who] !== secondsLeft) {
          lastThinkTimeTickRef.current = { ...lastThinkTimeTickRef.current, [who]: secondsLeft };
          soundEngine.playThinkTimeTick(secondsLeft === 1);
        }
        if (thinkTimeRemainingRef.current[who] !== secondsLeft) {
          thinkTimeRemainingRef.current = { ...thinkTimeRemainingRef.current, [who]: secondsLeft };
          setThinkTimeRemaining({ ...thinkTimeRemainingRef.current });
        }
      });
    }, 50);

    return () => clearInterval(interval);
  }, [
    autoLockPlayer,
    inLobby,
    inOnlineLobby,
    localBridgeReadyPending,
    onlineRole,
    replayActive,
    settings.thinkTimeSeconds,
    settings.turnBased,
    isBuiltInAiActive,
  ]);

  const handleBufferUndo = useCallback((playerSlot: 1 | 2) => {
    const current = stateRef.current;
    if (menuOpenRef.current || settingsModalOpenRef.current || latencyModalOpenRef.current) return;
    if (current.phase === 'OVER' || inLobby || inOnlineLobby) return;
    const targetKey = getTargetKey(playerSlot);
    if (hotseatBlocksInput(targetKey)) return;
    if (choosingSkillMapRef.current[targetKey]) {
      setChoosingSkillMap(prev => {
        const updated = { ...prev, [targetKey]: false };
        choosingSkillMapRef.current = updated;
        return updated;
      });
      soundEngine.playTick();
      return;
    }
    if (!settingsRef.current.turnBased) return;
    if (locksRef.current[targetKey]) return;

    const curBuf = moveBuffersRef.current[targetKey] ?? [];
    const curPending = pendingPrimesMapRef.current[targetKey] ?? 0;
    if (curBuf.length === 0 && curPending === 0) return;
    const { buffer: nextBuf, pendingPrimes: nextPending } = undoPlan(curBuf, curPending);
    pendingPrimesMapRef.current = { ...pendingPrimesMapRef.current, [targetKey]: nextPending };
    setPendingPrimesMap({ ...pendingPrimesMapRef.current });
    moveBuffersRef.current = { ...moveBuffersRef.current, [targetKey]: nextBuf };
    setMoveBuffers({ ...moveBuffersRef.current });
    soundEngine.playTick();
  }, [inLobby, inOnlineLobby, getTargetKey]);

  const handleBufferClear = useCallback((playerSlot: 1 | 2) => {
    const current = stateRef.current;
    if (menuOpenRef.current || settingsModalOpenRef.current || latencyModalOpenRef.current) return;
    if (current.phase === 'OVER' || inLobby || inOnlineLobby || !settingsRef.current.turnBased) return;
    const targetKey = getTargetKey(playerSlot);
    if (hotseatBlocksInput(targetKey)) return;
    if (locksRef.current[targetKey]) return;

    if (choosingSkillMapRef.current[targetKey]) {
      setChoosingSkillMap(prev => {
        const updated = { ...prev, [targetKey]: false };
        choosingSkillMapRef.current = updated;
        return updated;
      });
    }
    const cleared = clearPlan();
    pendingPrimesMapRef.current = { ...pendingPrimesMapRef.current, [targetKey]: cleared.pendingPrimes };
    setPendingPrimesMap({ ...pendingPrimesMapRef.current });
    moveBuffersRef.current = { ...moveBuffersRef.current, [targetKey]: cleared.buffer };
    setMoveBuffers({ ...moveBuffersRef.current });
    soundEngine.playTick();
  }, [inLobby, inOnlineLobby, getTargetKey]);

  const handleBufferLock = useCallback((
    playerSlot: 1 | 2,
    bridgeSeat?: 'p1' | 'p2',
  ) => {
    const current = stateRef.current;
    if (menuOpenRef.current || settingsModalOpenRef.current || latencyModalOpenRef.current) return;
    if (current.phase === 'OVER' || inLobby || inOnlineLobby || !settingsRef.current.turnBased) return;
    const targetKey = getTargetKey(playerSlot, bridgeSeat);
    if (hotseatBlocksInput(targetKey, Boolean(bridgeSeat))) return;
    // If [RATTLE] or [DART] was pressed without a following direction, fizzle cleanly
    if (choosingSkillMapRef.current[targetKey]) {
      setChoosingSkillMap(prev => {
        const updated = { ...prev, [targetKey]: false };
        choosingSkillMapRef.current = updated;
        return updated;
      });
    }
    const locked = lockPlan(moveBuffersRef.current[targetKey] ?? [], pendingPrimesMapRef.current[targetKey] ?? 0);
    pendingPrimesMapRef.current = { ...pendingPrimesMapRef.current, [targetKey]: locked.pendingPrimes };
    setPendingPrimesMap({ ...pendingPrimesMapRef.current });
    const buf = moveBuffersRef.current[targetKey];
    if (buf.length === 0 || locksRef.current[targetKey]) return;

    soundEngine.playTick();
    if (!setLock(targetKey)) return;

    if (playModeRef.current === 'ONLINE_JOIN') {
      // Send the whole locked plan up front (see autoLockPlayer).
      if (sentTickRef.current !== current.tick) {
        sentTickRef.current = current.tick;
        for (const entry of buf) {
          networkManager.sendInput(entry, current.tick);
        }
      }
      return;
    }

    // Hotseat: the lock does NOT advance the turn (simultaneous model).
    // It opens PIN setup (first lock) or the pass screen.
    if (playModeRef.current === 'LOCAL_HOTSEAT') {
      hotseatAfterLock(targetKey as 'p1' | 'p2');
      return;
    }

    maybeAdvanceTurn();
  }, [hotseatAfterLock, inLobby, inOnlineLobby, maybeAdvanceTurn, setLock, getTargetKey]);

  const handleDirectionInput = useCallback((
    playerSlot: 1 | 2,
    dir: Direction,
    bridgeSeat?: 'p1' | 'p2',
  ): boolean => {
    const current = stateRef.current;
    if (menuOpenRef.current || settingsModalOpenRef.current || latencyModalOpenRef.current) return false;
    if (current.phase === 'OVER' || inLobby || inOnlineLobby) return false;
    if (playModeRef.current === 'ONLINE_SERVER' || playModeRef.current === 'ONLINE_SPECTATOR') return false;
    if (playModeRef.current === 'ONLINE_HOST' && !joinerAcknowledgedMatchStartRef.current) return false;

    const targetKey = getTargetKey(playerSlot, bridgeSeat);

    if (hotseatBlocksInput(targetKey, Boolean(bridgeSeat))) return false;

    const currentSnake = current.snakes.find(snake => snake.id === targetKey);
    if (!currentSnake || !currentSnake.isAlive) return false;

    if (choosingSkillMapRef.current[targetKey]) {
      setChoosingSkillMap(prev => {
        const updated = { ...prev, [targetKey]: false };
        choosingSkillMapRef.current = updated;
        return updated;
      });
      const skillId = currentSnake.equippedSkill;
      const skillsAvail = current.skillsAvailable ?? settingsRef.current.skillsAvailable;
      if (!skillId || !canActivateSkill(currentSnake, current, skillsAvail)) {
        soundEngine.playDenied();
        return false;
      }
      // Queue skill (dart or rattle) as a buffer entry — no auto-lock, player continues planning
      if (settingsRef.current.turnBased) {
        if (locksRef.current[targetKey]) return false;
        const buf = [...moveBuffersRef.current[targetKey]];
        if (buf.length >= getBufferCapacity(currentSnake)) return false;
        // Item 1: validate against the last queued entry's direction — the same
        // ruler regular moves use — not the snake's current heading.
        const lastEntry = buf.length > 0 ? buf[buf.length - 1] : null;
        const lastDir = lastEntry && typeof lastEntry !== 'string' ? lastEntry.direction : currentSnake.direction;
        if (!isValidDartDirection(lastDir, dir)) {
          soundEngine.playDenied();
          return false;
        }
        // Item 3d: escrow — direction first, then affordability. A skill rejected
        // for illegal direction consumes no escrow. Reserved count is derived
        // from the buffer, so undo/clear refunds are automatic.
        const queuedSkills = buf.filter(entry => typeof entry !== 'string' && entry.type === skillId).length;
        const canAfford = canAffordQueuedSkill(currentSnake.skillPoints, skillId, queuedSkills);
        if (!canAfford) {
          soundEngine.playDenied();
          return false;
        }
        if (skillId === 'dart') {
          soundEngine.playTick();
          buf.push({ type: 'dart', direction: dir });
          moveBuffersRef.current = { ...moveBuffersRef.current, [targetKey]: buf };
          setMoveBuffers({ ...moveBuffersRef.current });
        } else if (skillId === 'rattle') {
          // Restored from main: a choosing-mode rattle direction still
          // queues a rattle step. Main pushed it with no primes (1 by
          // default); here it carries any pending primes, else 1.
          const pending = pendingPrimesMapRef.current[targetKey] ?? 0;
          const primes = pending > 0 ? pending : 1;
          soundEngine.playTick();
          buf.push({ type: 'rattle', direction: dir, primes });
          if (pending > 0) {
            setPendingPrimesMap(prev => {
              const updated = { ...prev, [targetKey]: 0 };
              pendingPrimesMapRef.current = updated;
              return updated;
            });
          }
          moveBuffersRef.current = { ...moveBuffersRef.current, [targetKey]: buf };
          setMoveBuffers({ ...moveBuffersRef.current });
        }
      } else {
        if (!isValidDartDirection(currentSnake.direction, dir)) {
          soundEngine.playDenied();
          return false;
        }
        if (skillId === 'rattle' && currentSnake.body.length < 3) {
          soundEngine.playDenied();
          return false;
        }
        soundEngine.playTick();
        currentSnake.pendingSkill = { skillId, direction: dir };
        const snakeCopy = { ...currentSnake, pendingSkill: { skillId, direction: dir } };
        setGameState(prev => ({
          ...prev,
          snakes: prev.snakes.map(s => s.id === targetKey ? snakeCopy : s),
        }));
      }
      return true;
    }

    soundEngine.playTick();

    if (settingsRef.current.turnBased) {
      if (locksRef.current[targetKey]) return false;

      const buf = [...moveBuffersRef.current[targetKey]];
      if (buf.length >= getBufferCapacity(currentSnake)) return false;

      const lastEntry = buf.length > 0 ? buf[buf.length - 1] : null;
      const lastDir = lastEntry ? lastEntry.direction : currentSnake.direction;
      if (isOppositeDirection(lastDir, dir)) return false;

      const pendingPrimes = pendingPrimesMapRef.current[targetKey] ?? 0;
      if (pendingPrimes > 0) {
        buf.push({ type: 'rattle', direction: dir, primes: pendingPrimes });
        setPendingPrimesMap(prev => {
          const updated = { ...prev, [targetKey]: 0 };
          pendingPrimesMapRef.current = updated;
          return updated;
        });
      } else {
        buf.push({ type: 'move', direction: dir });
      }

      moveBuffersRef.current = { ...moveBuffersRef.current, [targetKey]: buf };
      setMoveBuffers({ ...moveBuffersRef.current });
      return true;
    }

    if (playModeRef.current === 'ONLINE_JOIN') {
      if (Date.now() < hitstopUntilRef.current) {
        const q = realTimeInputBufferRef.current[targetKey] ?? [];
        const lastDir = q.length > 0 ? q[q.length - 1] : (currentSnake.queuedDirection || currentSnake.direction);
        if (isOppositeDirection(lastDir, dir)) return false;
        realTimeInputBufferRef.current[targetKey] = [...q, dir];
      }
      networkManager.sendInput({ type: 'move', direction: dir }, current.tick);
      const snakeCopy = { ...current.snakes.find(snake => snake.id === targetKey)!, queuedDirection: dir };
      setGameState(prev => ({
        ...prev,
        snakes: prev.snakes.map(snake => snake.id === targetKey ? snakeCopy : snake),
      }));
      return true;
    }

    if (Date.now() < hitstopUntilRef.current) {
      const q = realTimeInputBufferRef.current[targetKey] ?? [];
      const lastDir = q.length > 0 ? q[q.length - 1] : (currentSnake.queuedDirection || currentSnake.direction);
      if (isOppositeDirection(lastDir, dir)) return false;
      realTimeInputBufferRef.current[targetKey] = [...q, dir];
      if (!currentSnake.queuedDirection && !isOppositeDirection(currentSnake.direction, dir)) {
        currentSnake.queuedDirection = dir;
        const snakeCopy = { ...currentSnake, queuedDirection: dir };
        setGameState(prev => ({
          ...prev,
          snakes: prev.snakes.map(snake => snake.id === targetKey ? snakeCopy : snake),
        }));
      }
      return true;
    }

    if (!queueSnakeDirection(currentSnake, dir)) return false;
    const snakeCopy = { ...currentSnake, queuedDirection: dir };
    setGameState(prev => ({
      ...prev,
      snakes: prev.snakes.map(snake => snake.id === targetKey ? snakeCopy : snake),
    }));
    return true;
  }, [getTargetKey, inLobby, inOnlineLobby]);

  const getBridgeSeat = useCallback((): 'p1' | 'p2' | null => {
    const mode = playModeRef.current;
    if (mode === 'LOCAL_2P' || mode === 'SOLO_AI' || (mode === 'LOCAL_HOTSEAT' && localBridgeArmedRef.current)) {
      return bridgeSeatRef.current;
    }
    if (mode === 'ONLINE_HOST') return 'p1';
    if (mode === 'ONLINE_JOIN') {
      return onlineRoleRef.current === 'p1' || onlineRoleRef.current === 'p2'
        ? onlineRoleRef.current
        : null;
    }
    if (mode === 'ONLINE_SERVER' || mode === 'ONLINE_SPECTATOR') return null;
    return 'p1';
  }, []);

  const queueBridgeMoves = useCallback((moves: (Direction | BufferEntry)[]): (Direction | BufferEntry)[] => {
    const seat = getBridgeSeat();
    if (!seat) return [];

    const accepted: (Direction | BufferEntry)[] = [];
    const slot: 1 | 2 = seat === 'p1' ? 1 : 2;
    for (const move of moves) {
      const snake = stateRef.current.snakes.find(candidate => candidate.id === seat);
      if (!snake || !snake.isAlive) return accepted;

      const isString = typeof move === 'string';
      const moveType: 'move' | 'dart' | 'rattle' = isString ? 'move' : move.type;
      const direction: Direction = isString ? move : move.direction;

      if (!['UP', 'DOWN', 'LEFT', 'RIGHT'].includes(direction)) continue;

      if (moveType === 'move') {
        if (
          settingsRef.current.turnBased &&
          moveBuffersRef.current[seat].length >= getBufferCapacity(snake)
        ) break;
        if (handleDirectionInput(slot, direction, seat)) accepted.push(move);
      } else if (moveType === 'dart' || moveType === 'rattle') {
        if (settingsRef.current.turnBased) {
          if (locksRef.current[seat]) break;
          const buf = [...moveBuffersRef.current[seat]];
          if (buf.length >= getBufferCapacity(snake)) break;

          const lastEntry = buf.length > 0 ? buf[buf.length - 1] : null;
          const lastDir = lastEntry && typeof lastEntry !== 'string' ? lastEntry.direction : snake.direction;
          if (!isValidDartDirection(lastDir, direction)) {
            continue;
          }

          if (moveType === 'dart') {
            const queuedSkills = buf.filter(entry => typeof entry !== 'string' && entry.type === 'dart').length;
            if (!canAffordQueuedDart(snake.skillPoints, queuedSkills)) {
              continue;
            }
            soundEngine.playTick();
            buf.push({ type: 'dart', direction });
            moveBuffersRef.current = { ...moveBuffersRef.current, [seat]: buf };
            setMoveBuffers({ ...moveBuffersRef.current });
            accepted.push(move);
          } else {
            const primes = (!isString && typeof move.primes === 'number') ? move.primes : 1;
            const queuedPrimes = buf.reduce((acc, entry) => {
              if (typeof entry !== 'string' && entry.type === 'rattle') {
                return acc + (entry.primes ?? 1);
              }
              return acc;
            }, 0);
            const totalPrimesAfter = queuedPrimes + primes;
            if (!canAffordQueuedRattle(snake.skillPoints, totalPrimesAfter - 1)) {
              continue;
            }
            if (!canQueueRattleWithLength(snake.body.length, totalPrimesAfter - 1)) {
              continue;
            }

            soundEngine.playTick();
            buf.push({ type: 'rattle', direction, primes });
            moveBuffersRef.current = { ...moveBuffersRef.current, [seat]: buf };
            setMoveBuffers({ ...moveBuffersRef.current });
            accepted.push(move);
          }
        } else {
          if (!isValidDartDirection(snake.direction, direction)) continue;
          if (moveType === 'rattle' && snake.body.length < 3) continue;
          const skillsAvail = stateRef.current.skillsAvailable ?? settingsRef.current.skillsAvailable;
          if (!canActivateSkill(snake, stateRef.current, skillsAvail)) continue;
          soundEngine.playTick();
          snake.pendingSkill = { skillId: moveType, direction };
          const snakeCopy = { ...snake, pendingSkill: { skillId: moveType, direction } };
          setGameState(prev => ({
            ...prev,
            snakes: prev.snakes.map(s => s.id === seat ? snakeCopy : s),
          }));
          accepted.push(move);
        }
      }
    }
    return accepted;
  }, [getBridgeSeat, handleDirectionInput]);

  const lockBridgeSeat = useCallback(() => {
    const seat = getBridgeSeat();
    if (!seat) return;
    handleBufferLock(seat === 'p1' ? 1 : 2, seat);
  }, [getBridgeSeat, handleBufferLock]);

  // Track last used input device in menus (pointerdown for mouse)
  useEffect(() => {
    const handleWindowPointerDown = (e: PointerEvent) => {
      const isInMenu =
        inLobby ||
        inOnlineLobby ||
        settingsModalOpen ||
        latencyModalOpen ||
        menuOpen ||
        stateRef.current.phase === 'OVER';
      if (isInMenu && e.pointerType === 'mouse') {
        lastMenuDeviceRef.current = 'mouse';
      }
    };
    window.addEventListener('pointerdown', handleWindowPointerDown, { capture: true });
    return () => window.removeEventListener('pointerdown', handleWindowPointerDown, { capture: true });
  }, [inLobby, inOnlineLobby, settingsModalOpen, latencyModalOpen, menuOpen]);

  // When a match starts, if mouse was last used in menus, assign to P1; otherwise first board click claims P1
  useEffect(() => {
    if (!inLobby && !inOnlineLobby && !localBridgeReadyPending && gameState.phase !== 'OVER') {
      hasClaimedMouseRef.current = false;
      if (lastMenuDeviceRef.current === 'mouse') {
        setMouseSeat('p1');
        hasClaimedMouseRef.current = true;
      }
    }
  }, [inLobby, inOnlineLobby, localBridgeReadyPending, gameState.phase]);

  const getMouseTarget = useCallback((): { slot: 1 | 2; seat: 'p1' | 'p2' } => {
    if (playModeRef.current === 'LOCAL_2P') {
      return {
        slot: mouseSeatRef.current === 'p2' ? 2 : 1,
        seat: mouseSeatRef.current,
      };
    }
    // Hotseat: the mouse/touch tap always targets the active player.
    if (playModeRef.current === 'LOCAL_HOTSEAT') {
      const seat = hotseatActiveSeatRef.current;
      return { slot: seat === 'p2' ? 2 : 1, seat };
    }
    if (playModeRef.current === 'ONLINE_JOIN') {
      const mySeat = onlineRoleRef.current === 'p2' ? 'p2' : 'p1';
      return {
        slot: mySeat === 'p2' ? 2 : 1,
        seat: mySeat,
      };
    }
    return { slot: 1, seat: 'p1' };
  }, []);

  const flashDeniedCell = useCallback((cell: Position) => {
    soundEngine.playDenied();
    const id = Date.now() + Math.random();
    setDeniedCells(prev => [...prev, { x: cell.x, y: cell.y, id }]);
    setTimeout(() => {
      setDeniedCells(prev => prev.filter(c => c.id !== id));
    }, 1000);
  }, []);

  // ---- LOCAL 2P HOTSEAT: simultaneous-resolution execution ----
  // Resolves immediately once both alive players are locked. Stepped ticks stop
  // as soon as either alive snake drains its queue, keeping the other snake's
  // remaining queued moves intact and locked.
  const executeHotseatRound = useCallback((triggerSeat: HotseatSeat) => {
    if (hotseatChainRef.current) return;
    if (stateRef.current.phase === 'OVER') return;
    const alive = stateRef.current.snakes.filter(s => s.isAlive);
    if (!alive.every(s => locksRef.current[s.id] && (moveBuffersRef.current[s.id]?.length ?? 0) > 0)) return;
    hotseatChainRef.current = true;
    setHotseatExecuting(true);

    // Pre-round snapshot index before the first tick of this batch resolves.
    const roundStartIdx = Math.max(0, matchHistoryRef.current.length - 1);

    const finish = () => {
      hotseatChainRef.current = false;
      setHotseatExecuting(false);

      const aliveSeats = stateRef.current.snakes
        .filter(s => s.isAlive)
        .map(s => s.id as HotseatSeat);
      const decision = resolveHotseatAfterRound({
        triggerSeat,
        phase: stateRef.current.phase,
        aliveSeats,
        buffers: moveBuffersRef.current,
        roundStartIdx,
        existingReplay: hotseatReplayRef.current,
        aiBridgeActive: localBridgeArmedRef.current,
      });

      moveBuffersRef.current = decision.nextBuffers;
      setMoveBuffers(decision.nextBuffers);
      hotseatReplayRef.current = decision.nextReplay;
      commitLocks(decision.nextLocks);

      if (localBridgeArmedRef.current) {
        publishLocalBridgeState(stateRef.current, decision.nextLocks);
      }

      if (decision.nextAction === 'GAME_OVER') {
        hotseatAwaitingUnlockRef.current = null;
        setHotseatAwaitingUnlock(null);
        hotseatTurnDoneToRef.current = null;
        setHotseatTurnDoneTo(null);
        setHotseatPassTo(null);
        setHotseatPinPad(null);
      } else if (decision.nextAction === 'PASS_TO' && decision.passTo) {
        if (decision.requiresTurnDoneConfirm) {
          hotseatTurnDoneToRef.current = decision.passTo;
          setHotseatTurnDoneTo(decision.passTo);
        } else {
          setHotseatPassTo(decision.passTo);
        }
      } else if (decision.nextAction === 'CONTINUE_PLANNING') {
        applyThinkTransition({ type: 'PLANNING_ENTERED', player: decision.activeSeat, at: Date.now() });
      } else if (decision.nextAction === 'WAIT_FOR_AI') {
        // Defensively catch an AI bridge command that arrived right as the round finished.
        const stillAlive = stateRef.current.snakes.filter(s => s.isAlive);
        if (
          stillAlive.length > 0 &&
          stillAlive.every(s => locksRef.current[s.id] && (moveBuffersRef.current[s.id]?.length ?? 0) > 0)
        ) {
          queueMicrotask(() => {
            executeHotseatRoundRef.current('p1');
          });
        }
      }
    };

    const step = () => {
      if (!hotseatChainRef.current) return;
      const current = stateRef.current;
      if (current.phase === 'OVER') {
        finish();
        return;
      }
      const canProgress = current.snakes
        .filter(s => s.isAlive)
        .every(s => (moveBuffersRef.current[s.id]?.length ?? 0) > 0);
      if (!canProgress) {
        finish();
        return;
      }

      for (const snake of current.snakes) {
        if (!snake.isAlive) continue;
        const buf = moveBuffersRef.current[snake.id] ?? [];
        const entry = buf.shift();
        if (!entry) continue;
        if (typeof entry === 'string') {
          queueSnakeDirection(snake, entry as Direction);
        } else if (entry.type === 'dart') {
          if (entry.direction) {
            queueSnakeSkill(snake, { skillId: 'dart', direction: entry.direction });
          } else {
            queueSnakeDirection(snake, snake.direction);
          }
        } else if (entry.type === 'rattle') {
          if (entry.direction) {
            queueSnakeSkill(snake, { skillId: 'rattle', direction: entry.direction, primes: entry.primes ?? 1 });
          } else {
            queueSnakeDirection(snake, snake.direction);
          }
        } else {
          queueSnakeDirection(snake, entry.direction);
        }
      }
      setMoveBuffers({ ...moveBuffersRef.current });

      const prevState = stateRef.current;
      const { nextState, events } = processGameTick(prevState, settingsRef.current, 0);
      playTickEvents(events);

      if (!aiMode && events.tokenEaten) {
        for (const [snakeId, spAwarded] of Object.entries(events.tokenEaten)) {
          if (spAwarded && spAwarded > 0) {
            setPendingScore(prev => ({ ...prev, [snakeId]: (prev[snakeId] ?? 0) + 1 }));
            spawnTokenFlyEffect(snakeId, nextState, settingsRef.current.gridSize, () => {
              setPendingScore(prev => ({ ...prev, [snakeId]: Math.max(0, (prev[snakeId] ?? 0) - 1) }));
            });
            setPendingSp(prev => ({ ...prev, [snakeId]: (prev[snakeId] ?? 0) + spAwarded }));
            spawnSpFlyEffect(snakeId, nextState, settingsRef.current.gridSize, spAwarded, () => {
              setPendingSp(prev => ({ ...prev, [snakeId]: Math.max(0, (prev[snakeId] ?? 0) - spAwarded) }));
            });
          }
        }
      }

      stateRef.current = nextState;
      setGameState(nextState);
      setMatchHistory(prev => [...prev, nextState]);
      dispatchAiState(nextState);
      if (localBridgeArmedRef.current) {
        publishLocalBridgeState(nextState, locksRef.current);
      }

      triggerHitstop(prevState, nextState, () => {
        hotseatStepTimerRef.current = setTimeout(() => {
          hotseatStepTimerRef.current = null;
          step();
        }, 550);
      });
    };

    step();
  }, [aiMode, applyThinkTransition, commitLocks, dispatchAiState, playTickEvents, publishLocalBridgeState, triggerHitstop]);
  executeHotseatRoundRef.current = executeHotseatRound;

  // Catch-up playback of missed ticks when the phone passes back to a player.
  const playHotseatRoundReplay = useCallback((seat: HotseatSeat) => {
    const pending = hotseatReplayRef.current;
    if (!pending || pending.seat !== seat) return;
    if (hotseatExecutingRef.current) return;
    const frames = matchHistoryRef.current.slice(pending.startIdx);
    const completePlayback = (settledState?: GameState) => {
      hotseatReplayRef.current = null;
      hotseatAwaitingUnlockRef.current = null;
      setHotseatAwaitingUnlock(null);
      setHotseatExecuting(false);
      if (settledState) {
        stateRef.current = settledState;
        setGameState(settledState);
      }
      commitLocks({ ...locksRef.current, [seat]: false });
      applyThinkTransition({ type: 'PLANNING_ENTERED', player: seat, at: Date.now() });
    };

    if (frames.length <= 1) {
      completePlayback(frames[frames.length - 1]);
      return;
    }
    setHotseatExecuting(true);

    const show = (state: GameState) => {
      stateRef.current = state;
      setGameState(state);
    };

    show(frames[0]);
    let idx = 0;
    const advance = () => {
      if (hotseatReplayRef.current !== pending) return;
      if (idx >= frames.length - 1) {
        completePlayback(frames[frames.length - 1]);
        return;
      }
      const prev = frames[idx];
      const next = frames[idx + 1];
      idx++;
      triggerHitstop(prev, next, () => {
        hotseatReplayTimerRef.current = setTimeout(() => {
          hotseatReplayTimerRef.current = null;
          show(next);
          advance();
        }, 550);
      });
    };
    advance();
  }, [applyThinkTransition, commitLocks, triggerHitstop]);

  // Unlock resolution: play owed replay backlog before opening planning, or
  // execute defensively if both seats are already locked.
  const resolveHotseatUnlock = useCallback((seat: HotseatSeat) => {
    const pending = hotseatReplayRef.current;
    if (pending && pending.seat === seat) {
      playHotseatRoundReplay(seat);
      return;
    }
    executeHotseatRound(seat);
  }, [executeHotseatRound, playHotseatRoundReplay]);

  // Tap head / UNLOCK / Enter / Space while gated behind unlock.
  const handleHotseatUnlock = useCallback((seat: HotseatSeat) => {
    if (playModeRef.current !== 'LOCAL_HOTSEAT') return;
    if (localBridgeArmedRef.current) return;
    if (seat !== hotseatActiveSeatRef.current) return;
    if (!locksRef.current[seat] && hotseatAwaitingUnlockRef.current !== seat) return;
    if (hotseatExecutingRef.current) return;
    if (hotseatPassToRef.current !== null) return;
    if (hotseatPinPadRef.current !== null) return;
    if (hotseatTurnDoneToRef.current !== null) return;
    const pin = hotseatPinsRef.current[seat];
    if (pin) {
      setHotseatPinInput('');
      setHotseatPinError(null);
      setHotseatPinPad({ mode: 'unlock', seat });
      return;
    }
    resolveHotseatUnlock(seat);
  }, [resolveHotseatUnlock]);

  // Pass screen TAP WHEN READY: incoming player takes the phone.
  const handleHotseatPassReady = useCallback(() => {
    const next = hotseatPassToRef.current;
    if (!next) return;
    setHotseatPassTo(null);
    setHotseatActiveSeat(next);
    const pending = hotseatReplayRef.current;
    if (pending && pending.seat === next) {
      hotseatAwaitingUnlockRef.current = next;
      setHotseatAwaitingUnlock(next);
      const startState = matchHistoryRef.current[pending.startIdx];
      if (startState) {
        stateRef.current = startState;
        setGameState(startState);
      }
      return;
    }
    hotseatAwaitingUnlockRef.current = null;
    setHotseatAwaitingUnlock(null);
    applyThinkTransition({ type: 'PLANNING_ENTERED', player: next, at: Date.now() });
  }, [applyThinkTransition]);

  // ---- Hotseat PIN pad actions ----
  const handleHotseatPinDigit = (digit: string) => {
    if (hotseatPinInput.length >= 2) return;
    setHotseatPinInput(prev => (prev + digit).slice(0, 2));
  };
  const handleHotseatPinBackspace = () => {
    setHotseatPinInput(prev => prev.slice(0, -1));
  };
  const handleHotseatPinClear = () => {
    setHotseatPinInput('');
  };
  const handleHotseatPinSet = () => {
    const pad = hotseatPinPadRef.current;
    if (!pad || pad.mode !== 'set') return;
    if (hotseatPinInput.length !== 2) return;
    const nextPins = { ...hotseatPinsRef.current, [pad.seat]: hotseatPinInput };
    hotseatPinsRef.current = nextPins;
    setHotseatPins(nextPins);
    setHotseatPinPad(null);
    setHotseatPinInput('');
    setHotseatPinError(null);
    finishHotseatLock(pad.seat, nextPins);
  };
  const handleHotseatPinSkip = () => {
    const pad = hotseatPinPadRef.current;
    if (!pad || pad.mode !== 'set') return;
    const nextPins = { ...hotseatPinsRef.current, [pad.seat]: '' };
    hotseatPinsRef.current = nextPins;
    setHotseatPins(nextPins);
    setHotseatPinPad(null);
    setHotseatPinInput('');
    setHotseatPinError(null);
    finishHotseatLock(pad.seat, nextPins);
  };
  const handleHotseatPinUnlock = () => {
    const pad = hotseatPinPadRef.current;
    if (!pad || pad.mode !== 'unlock') return;
    if (hotseatPinInput.length !== 2) return;
    if (hotseatPinInput === hotseatPinsRef.current[pad.seat]) {
      setHotseatPinPad(null);
      setHotseatPinInput('');
      setHotseatPinError(null);
      resolveHotseatUnlock(pad.seat);
    } else {
      setHotseatPinError('Wrong PIN — try again.');
      setHotseatPinInput('');
    }
  };
  const handleHotseatPinCancel = () => {
    setHotseatPinPad(null);
    setHotseatPinInput('');
    setHotseatPinError(null);
  };

  const handleBoardCellClick = useCallback((cell: Position, _event?: React.MouseEvent<HTMLCanvasElement>, touchInfo?: { seat?: 'p1' | 'p2'; tapGridPoint?: { gx: number; gy: number } }) => {
    if (!settingsRef.current.turnBased) return;
    if (inLobby || inOnlineLobby || replayActive || stateRef.current.phase === 'OVER') return;
    if (playModeRef.current === 'ONLINE_SERVER' || playModeRef.current === 'ONLINE_SPECTATOR') return;

    // Mouse seat binding: if mouse was never used in menus, the first board click during planning claims it for P1
    if (!hasClaimedMouseRef.current) {
      hasClaimedMouseRef.current = true;
      setMouseSeat('p1');
    }

    // Resolve the target seat. Simultaneous-2P touch: the tapped head
    // wins (tap-head locks whichever head was tapped); otherwise the
    // tapped half. Tiebreak (tap between two adjacent heads): nearest
    // virtual-head centre by tap point; P1 if exactly equidistant.
    let targetSlot: 1 | 2;
    let targetSeat: 'p1' | 'p2';
    if (playModeRef.current === 'LOCAL_2P' && touchInfo) {
      if (touchInfo.seat) {
        targetSeat = touchInfo.seat;
      } else {
        const p1Snake = stateRef.current.snakes.find(s => s.id === 'p1');
        const p2Snake = stateRef.current.snakes.find(s => s.id === 'p2');
        const p1Head = p1Snake && p1Snake.isAlive ? computeVirtualHead(p1Snake, moveBuffersRef.current['p1'] ?? []) : null;
        const p2Head = p2Snake && p2Snake.isAlive ? computeVirtualHead(p2Snake, moveBuffersRef.current['p2'] ?? []) : null;
        const onP1Head = p1Head !== null && cell.x === p1Head.pos.x && cell.y === p1Head.pos.y;
        const onP2Head = p2Head !== null && cell.x === p2Head.pos.x && cell.y === p2Head.pos.y;
        if (onP1Head && onP2Head && touchInfo.tapGridPoint) {
          const d1 = (touchInfo.tapGridPoint.gx - (p1Head.pos.x + 0.5)) ** 2 + (touchInfo.tapGridPoint.gy - (p1Head.pos.y + 0.5)) ** 2;
          const d2 = (touchInfo.tapGridPoint.gx - (p2Head.pos.x + 0.5)) ** 2 + (touchInfo.tapGridPoint.gy - (p2Head.pos.y + 0.5)) ** 2;
          targetSeat = d1 <= d2 ? 'p1' : 'p2';
        } else if (onP1Head) {
          targetSeat = 'p1';
        } else if (onP2Head) {
          targetSeat = 'p2';
        } else if (p1Head && !p2Head) {
          targetSeat = 'p1';
        } else if (p2Head && !p1Head) {
          targetSeat = 'p2';
        } else if (p1Head && p2Head) {
          const tapX = touchInfo.tapGridPoint ? touchInfo.tapGridPoint.gx : cell.x + 0.5;
          const tapY = touchInfo.tapGridPoint ? touchInfo.tapGridPoint.gy : cell.y + 0.5;
          const d1 = (tapX - (p1Head.pos.x + 0.5)) ** 2 + (tapY - (p1Head.pos.y + 0.5)) ** 2;
          const d2 = (tapX - (p2Head.pos.x + 0.5)) ** 2 + (tapY - (p2Head.pos.y + 0.5)) ** 2;
          targetSeat = d1 <= d2 ? 'p1' : 'p2';
        } else {
          targetSeat = 'p1';
        }
      }
      targetSlot = targetSeat === 'p2' ? 2 : 1;
    } else {
      const t = getMouseTarget();
      targetSlot = t.slot;
      targetSeat = t.seat;
    }
    const snake = stateRef.current.snakes.find(s => s.id === targetSeat);
    if (!snake || !snake.isAlive) return;

    // Hotseat: while awaiting unlock/replay (or locked), tap head = UNLOCK (PIN pad if PIN set).
    // Any other board tap while locked/awaiting unlock is silently ignored.
    if (
      playModeRef.current === 'LOCAL_HOTSEAT' &&
      (locksRef.current[targetSeat] || hotseatAwaitingUnlockRef.current === targetSeat)
    ) {
      if (
        targetSeat !== hotseatActiveSeatRef.current ||
        hotseatPassToRef.current !== null ||
        hotseatExecutingRef.current ||
        hotseatPinPadRef.current !== null ||
        hotseatTurnDoneToRef.current !== null
      ) return;
      const head = snake.body[0];
      if (head && cell.x === head.x && cell.y === head.y) {
        if (settingsRef.current.gestureTapHeadLockEnabled === false) return;
        handleHotseatUnlock(targetSeat as HotseatSeat);
      }
      return;
    }

    // Clicking while the buffer is already locked or blocked: denied sound, no X flash
    if (hotseatBlocksInput(targetSeat)) return;
    if (locksRef.current[targetSeat]) {
      soundEngine.playDenied();
      return;
    }

    const buf = moveBuffersRef.current[targetSeat] ?? [];
    const vHead = computeVirtualHead(snake, buf);

    if (choosingSkillMapRef.current[targetSeat]) {
      // Clicking virtual head's own cell while choosing: denied sound, no X flash
      if (cell.x === vHead.pos.x && cell.y === vHead.pos.y) {
        soundEngine.playDenied();
        return;
      }
      // Resolve clicked cell to dominant cardinal direction relative to virtual head
      const dir = resolveDominantDirection(vHead.pos, cell);

      lastClickInfoRef.current = null;
      handleDirectionInput(targetSlot, dir, targetSeat);
      return;
    }

    // Clicking the cell that contains the virtual head locks the buffer, whenever the buffer is non-empty.
    // Empty buffer: do nothing.
    if (cell.x === vHead.pos.x && cell.y === vHead.pos.y) {
      if (settingsRef.current.gestureTapHeadLockEnabled === false) return;
      if (buf.length > 0) {
        lastClickInfoRef.current = null;
        handleBufferLock(targetSlot, targetSeat);
      }
      return;
    }

    const now = Date.now();
    const last = lastClickInfoRef.current;
    const isDoubleClick =
      last !== null &&
      last.targetSeat === targetSeat &&
      last.cell.x === cell.x &&
      last.cell.y === cell.y &&
      now - last.time < 400;

    if (isDoubleClick) {
      lastClickInfoRef.current = null;
      // Discard any entries the second click event added (they belong to same gesture)
      // Then lock if the buffer is non-empty
      const currentBuf = moveBuffersRef.current[targetSeat] ?? [];
      if (currentBuf.length > 0) {
        handleBufferLock(targetSlot, targetSeat);
      }
      return;
    }

    if (settingsRef.current.gestureTapPathEnabled === false) return;

    const remainingRoom = getBufferCapacity(snake) - buf.length;
    if (remainingRoom <= 0) {
      flashDeniedCell(cell);
      return;
    }

    const gridSize = stateRef.current.gridSize ?? settingsRef.current.gridSize;
    const ignoredObstacle = buf.length > 0 ? snake.body[0] : null;
    let path = findBfsPath(vHead, cell, stateRef.current, gridSize, ignoredObstacle);
    if (!path) {
      // Fallback BFS with empty obstacle set (walls and bodies passable)
      path = findFallbackBfsPath(vHead, cell, stateRef.current, gridSize);
    }

    if (!path || path.length === 0 || path.length > remainingRoom) {
      flashDeniedCell(cell);
      return;
    }

    let anyQueued = false;
    for (const dir of path) {
      const ok = handleDirectionInput(targetSlot, dir, targetSeat);
      if (ok) anyQueued = true;
    }

    if (anyQueued) {
      lastClickInfoRef.current = { cell, time: now, targetSeat };
    }
  }, [flashDeniedCell, getMouseTarget, handleBufferLock, handleDirectionInput, handleHotseatUnlock, inLobby, inOnlineLobby, replayActive]);

  const handleBoardLongPress = useCallback((
    cell: Position,
    touchSeat?: 'p1' | 'p2',
    tapGridPoint?: { gx: number; gy: number },
  ) => {
    if (settingsRef.current.gestureLongPressEnabled === false) return;
    if (!settingsRef.current.turnBased || inLobby || inOnlineLobby || replayActive || stateRef.current.phase === 'OVER') return;
    if (playModeRef.current === 'ONLINE_SERVER' || playModeRef.current === 'ONLINE_SPECTATOR') return;

    let targetSeat: 'p1' | 'p2';
    let targetSlot: 1 | 2;

    if (playModeRef.current === 'LOCAL_2P') {
      if (touchSeat) {
        targetSeat = touchSeat;
      } else {
        const p1Snake = stateRef.current.snakes.find(s => s.id === 'p1');
        const p2Snake = stateRef.current.snakes.find(s => s.id === 'p2');
        const p1Head = p1Snake && p1Snake.isAlive ? computeVirtualHead(p1Snake, moveBuffersRef.current['p1'] ?? []) : null;
        const p2Head = p2Snake && p2Snake.isAlive ? computeVirtualHead(p2Snake, moveBuffersRef.current['p2'] ?? []) : null;
        if (p1Head && !p2Head) {
          targetSeat = 'p1';
        } else if (p2Head && !p1Head) {
          targetSeat = 'p2';
        } else if (p1Head && p2Head) {
          const tapX = tapGridPoint ? tapGridPoint.gx : cell.x + 0.5;
          const tapY = tapGridPoint ? tapGridPoint.gy : cell.y + 0.5;
          const d1 = (tapX - (p1Head.pos.x + 0.5)) ** 2 + (tapY - (p1Head.pos.y + 0.5)) ** 2;
          const d2 = (tapX - (p2Head.pos.x + 0.5)) ** 2 + (tapY - (p2Head.pos.y + 0.5)) ** 2;
          targetSeat = d1 <= d2 ? 'p1' : 'p2';
        } else {
          targetSeat = 'p1';
        }
      }
      targetSlot = targetSeat === 'p2' ? 2 : 1;
    } else if (playModeRef.current === 'LOCAL_HOTSEAT') {
      targetSeat = hotseatActiveSeatRef.current;
      targetSlot = targetSeat === 'p2' ? 2 : 1;
    } else {
      const t = getMouseTarget();
      targetSeat = t.seat;
      targetSlot = t.slot;
    }

    if (
      playModeRef.current === 'LOCAL_HOTSEAT' &&
      (locksRef.current[targetSeat] || hotseatAwaitingUnlockRef.current === targetSeat)
    ) {
      handleHotseatUnlock(targetSeat as HotseatSeat);
      return;
    }
    if (hotseatBlocksInput(targetSeat)) return;

    const buf = moveBuffersRef.current[targetSeat] ?? [];
    if (buf.length > 0 && !locksRef.current[targetSeat]) {
      lastClickInfoRef.current = null;
      handleBufferLock(targetSlot, targetSeat);
    }
  }, [getMouseTarget, handleBufferLock, handleHotseatUnlock, inLobby, inOnlineLobby, replayActive]);

  const handleBoardCellDoubleClick = useCallback((_cell: Position) => {
    if (!settingsRef.current.turnBased || inLobby || inOnlineLobby || replayActive || stateRef.current.phase === 'OVER') return;
    if (playModeRef.current === 'ONLINE_SERVER' || playModeRef.current === 'ONLINE_SPECTATOR') return;

    const { slot: targetSlot, seat: targetSeat } = getMouseTarget();
    if (hotseatBlocksInput(targetSeat)) return;
    if (locksRef.current[targetSeat]) return;
    if (choosingSkillMapRef.current[targetSeat]) return;
    const buf = moveBuffersRef.current[targetSeat] ?? [];
    if (buf.length > 0) {
      handleBufferLock(targetSlot, targetSeat);
    }
  }, [getMouseTarget, handleBufferLock, inLobby, inOnlineLobby, replayActive]);

  const handleBoardCellContextMenu = useCallback((event: React.MouseEvent<HTMLCanvasElement>) => {
    event.preventDefault();
    if (!settingsRef.current.turnBased || inLobby || inOnlineLobby || replayActive || stateRef.current.phase === 'OVER') return;
    if (playModeRef.current === 'ONLINE_SERVER' || playModeRef.current === 'ONLINE_SPECTATOR') return;

    const { slot: targetSlot } = getMouseTarget();
    handleBufferUndo(targetSlot);
  }, [getMouseTarget, handleBufferUndo, inLobby, inOnlineLobby, replayActive]);

  const mouseEffectiveSeat: 'p1' | 'p2' = useMemo(() => {
    if (playMode === 'LOCAL_2P') return mouseSeat;
    if (playMode === 'LOCAL_HOTSEAT') return hotseatActiveSeat;
    if (playMode === 'ONLINE_JOIN') return onlineRole === 'p2' ? 'p2' : 'p1';
    return 'p1';
  }, [playMode, mouseSeat, onlineRole, hotseatActiveSeat]);

  useEffect(() => {
    if (
      !onlineRoomId ||
      (playMode !== 'ONLINE_HOST' && playMode !== 'ONLINE_JOIN')
    ) return;

    const seat = getBridgeSeat();
    if (!seat || onlineRole !== seat) return;

    const commandPath = `bridges/${onlineRoomId}/${seat}`;
    const commandRef = ref(rtdb, commandPath);
    const unsubscribe = onValue(
      commandRef,
      snapshot => {
        const command = snapshot.val();
        const lastAppliedEntry = lastBridgeCommandSequencesRef.current[commandPath];
        const lastAppliedSeq = lastAppliedEntry?.matchId === command?.matchId ? lastAppliedEntry.seq : -1;
        if (!shouldApplyRtdbBridgeCommand(command, activeMatchRef.current?.matchId ?? null, lastAppliedSeq)) {
          return;
        }

        agentDrivenRef.current[seat] = true;
        if (command.moves) queueBridgeMoves(command.moves);
        if (command.lock) lockBridgeSeat();
        lastBridgeCommandSequencesRef.current[commandPath] = { matchId: command.matchId, seq: command.seq };
      },
      error => console.error(`AI bridge RTDB listener failed for ${commandPath}:`, error),
    );

    return unsubscribe;
  }, [getBridgeSeat, lockBridgeSeat, onlineRole, onlineRoomId, playMode, queueBridgeMoves]);

  useEffect(() => {
    if (
      (playMode !== 'LOCAL_2P' && playMode !== 'LOCAL_HOTSEAT' && playMode !== 'SOLO_AI') ||
      !localBridgeArmed ||
      !localBridgeRoomId ||
      localBridgeReadyPending
    ) return;

    // Local bridge: single tab holds both seats and is the sole writer of state/current
    // and applier of bridge commands, so there is no reload-rejoin recovery path for local;
    // if local state ever wedges, abandon and restart from the VERSUS screen.
    const bridgeSeat = playMode === 'SOLO_AI' ? 'p1' : 'p2';
    const commandPath = `bridges/${localBridgeRoomId}/${bridgeSeat}`;
    const commandRef = ref(rtdb, commandPath);
    const unsubscribe = onValue(
      commandRef,
      snapshot => {
        const command = snapshot.val();
        const lastAppliedEntry = lastBridgeCommandSequencesRef.current[commandPath];
        const lastAppliedSeq = lastAppliedEntry?.matchId === command?.matchId ? lastAppliedEntry.seq : -1;
        if (!shouldApplyRtdbBridgeCommand(command, activeMatchRef.current?.matchId ?? null, lastAppliedSeq)) {
          return;
        }

        agentDrivenRef.current[bridgeSeat] = true;
        if (command.moves) queueBridgeMoves(command.moves);
        if (command.lock) lockBridgeSeat();
        lastBridgeCommandSequencesRef.current[commandPath] = { matchId: command.matchId, seq: command.seq };
      },
      error => console.error(`AI bridge RTDB listener failed for ${commandPath}:`, error),
    );

    return unsubscribe;
  }, [localBridgeArmed, localBridgeReadyPending, localBridgeRoomId, lockBridgeSeat, playMode, queueBridgeMoves]);

  useEffect(() => {
    return () => {
      const roomId = localBridgeRoomIdRef.current;
      if (roomId) {
        remove(ref(rtdb, `bridgeSecrets/${roomId}`)).catch(() => {});
        remove(ref(rtdb, `rooms/${roomId}`)).catch(() => {});
      }
    };
  }, []);

  const selectBridgeSeat = useCallback((seat: 'p1' | 'p2') => {
    const mode = playModeRef.current;
    if (mode !== 'LOCAL_2P' && mode !== 'SOLO_AI' && mode !== 'LOCAL_HOTSEAT') return;
    bridgeSeatRef.current = seat;
    if (mode === 'SOLO_AI' && seat === 'p2') soloAiP2OverriddenRef.current = true;
  }, []);

  const subscribeAiState = useCallback((
    cb: (state: GameState | CompactGameState) => void,
    opts?: { compact?: boolean },
  ) => {
    const listener = (event: Event) => {
      const state = (event as CustomEvent<GameState>).detail;
      const gSize = state.gridSize ?? settingsRef.current.gridSize;
      cb(opts?.compact ? toCompactGameState(state, locksRef.current, gSize) : state);
    };
    window.addEventListener('snake-ai-state', listener);
    return () => window.removeEventListener('snake-ai-state', listener);
  }, []);

  useEffect(() => {
    const bridge = {
      getSeat: getBridgeSeat,
      getState: (opts?: { compact?: boolean }) => {
        const state = stateRef.current;
        const gSize = state.gridSize ?? settingsRef.current.gridSize;
        return opts?.compact
          ? toCompactGameState(state, locksRef.current, gSize)
          : cloneGameState(state, gSize);
      },
      queueMoves: queueBridgeMoves,
      lock: lockBridgeSeat,
      selectSeat: selectBridgeSeat,
      onState: subscribeAiState,
    };
    window.__SNAKE_AI__ = bridge;
    return () => {
      if (window.__SNAKE_AI__ === bridge) delete window.__SNAKE_AI__;
    };
  }, [getBridgeSeat, lockBridgeSeat, queueBridgeMoves, selectBridgeSeat, subscribeAiState]);

  const handleUpdateSettings = useCallback((newVals: Partial<GameSettings>) => {
    setSettings(prev => {
      const updated = { ...prev, ...newVals };
      if (playModeRef.current === 'ONLINE_HOST' || playModeRef.current === 'ONLINE_SERVER') {
        networkManager.updateRoomSettings(updated);
      }
      return updated;
    });
  }, []);

  // In-game menu control changes are local-only, unlike handleUpdateSettings:
  // a gesture preference is per-device, so it must not be broadcast to an
  // online opponent (who would otherwise adopt the host's gestures).
  // The existing save effect still persists it locally, except in playtests.
  const handleMenuControlSettings = useCallback((newVals: Partial<GameSettings>) => {
    setSettings(prev => ({ ...prev, ...newVals }));
  }, []);

  const handleOpenMenuControls = useCallback(() => {
    setMenuOpen(false);
    setMenuControlsOnly(true);
    setSettingsModalOpen(true);
  }, []);

  const adoptRoomSettings = useCallback((roomSettings: Partial<GameSettings>) => {
    setSettings(prev => ({
      ...prev,
      ...roomSettings,
      thinkTimeSeconds: roomSettings.thinkTimeSeconds ?? null,
      soundEnabled: prev.soundEnabled,
      crtFilterEnabled: prev.crtFilterEnabled,
    }));
  }, []);

  const handleReturnToLobby = useCallback(() => {
    clearHitstop();
    realTimeInputBufferRef.current = {};
    teardownLocalBridge();
    // Hotseat: drop any pass screen / PIN pad / execution on quit.
    hotseatPinsRef.current = {};
    setHotseatPins({});
    setHotseatPinPad(null);
    setHotseatPinInput('');
    setHotseatPinError(null);
    setHotseatPassTo(null);
    setHotseatActiveSeat('p1');
    setHotseatExecuting(false);
    hotseatReplayRef.current = null;
    hotseatAwaitingUnlockRef.current = null;
    setHotseatAwaitingUnlock(null);
    hotseatTurnDoneToRef.current = null;
    setHotseatTurnDoneTo(null);
    hotseatChainRef.current = false;
    if (hotseatStepTimerRef.current) {
      clearTimeout(hotseatStepTimerRef.current);
      hotseatStepTimerRef.current = null;
    }
    if (hotseatReplayTimerRef.current) {
      clearTimeout(hotseatReplayTimerRef.current);
      hotseatReplayTimerRef.current = null;
    }
    if (campaignPlaytestLevel) {
      window.location.hash = '#/level-editor';
      return;
    }
    setGameOverConfirmed(false);
    if (playModeRef.current === 'ONLINE_HOST' || playModeRef.current === 'ONLINE_JOIN' || playModeRef.current === 'ONLINE_SERVER' || playModeRef.current === 'ONLINE_SPECTATOR') {
      networkManager.disconnect();
      setBridgeSecret(null);
      setSeries({ p1: 0, p2: 0, draws: 0 });
      setPlayerNames({ p1: 'PLAYER 1', p2: 'PLAYER 2' });
    }
    const initial = createLobbyState(settingsRef.current);
    stateRef.current = initial;
    setGameState(initial);
    dispatchAiState(initial);
    setInLobby(true);
    setInOnlineLobby(false);
    setReplayActive(false);
    setSettingsModalOpen(false);
    setMenuControlsOnly(false);
    setMenuOpen(false);
    setLatencyModalOpen(false);
    turnDecisionsRef.current = [];
    agentDrivenRef.current = { p1: false, p2: false };
  }, [campaignPlaytestLevel, teardownLocalBridge]);

  const handleMenuAction = useCallback((action: GamepadMenuAction, _slot: 1 | 2) => {
    // While the in-game menu is open, route menu actions to its own handler
    // (D-pad / A / B / Start) instead of anything behind it.
    if (menuOpen) {
      if (activeHandlerRef.current) activeHandlerRef.current(action);
      return;
    }
    lastMenuDeviceRef.current = 'gamepad';
    // START (+ / Menu / Options, gamepad button 9) opens the in-game menu during
    // a match, same as P / Esc on keyboard. Settings/latency modals and hotseat
    // pass/PIN screens block it via isUiActive.
    const isUiActive =
      inLobby ||
      inOnlineLobby ||
      localBridgeReadyPending ||
      replayActive ||
      settingsModalOpen ||
      latencyModalOpen ||
      hotseatPassTo !== null ||
      hotseatPinPad !== null ||
      gameState.phase === 'OVER';

    if (action === 'START' && !isUiActive) {
      setMenuOpen(true);
      return;
    }

    if (isUiActive && activeHandlerRef.current) {
      activeHandlerRef.current(action);
    }
  }, [inLobby, inOnlineLobby, localBridgeReadyPending, replayActive, settingsModalOpen, latencyModalOpen, hotseatPassTo, hotseatPinPad, gameState.phase, menuOpen]);

  // Gamepad controller listener setup (run once)
  useEffect(() => {
    gamepadController.setCallback((slot, dir) => {
      handleDirectionInput(slot, dir);
    });

    gamepadController.setMenuCallback((action, slot) => {
      handleMenuAction(action, slot);
    });

    gamepadController.setButtonCallback((slot, button, pressed) => {
      if (!pressed) return;
      const targetSlot = playModeRef.current === 'LOCAL_2P' && slot === 2 ? 2 : 1;
      if (button === 'A') {
        if (playModeRef.current === 'LOCAL_HOTSEAT') {
          if (hotseatTurnDoneToRef.current !== null) {
            if (!menuOpenRef.current && !settingsModalOpenRef.current && !latencyModalOpenRef.current) {
              handleHotseatConfirmTurnDone();
            }
            return;
          }
          const seat = hotseatActiveSeatRef.current;
          if (locksRef.current[seat] || hotseatAwaitingUnlockRef.current === seat) {
            handleHotseatUnlock(seat);
          } else {
            handleBufferLock(seat === 'p2' ? 2 : 1);
          }
          return;
        }
        const isOnline = playModeRef.current === 'ONLINE_HOST' || playModeRef.current === 'ONLINE_JOIN' || playModeRef.current === 'ONLINE_SERVER';
        const ready = stateRef.current.readyConfirmed;
        const mySeat = onlineRoleRef.current === 'p2' ? 'p2' : 'p1';
        if (isOnline && (!ready || !ready[mySeat])) {
          handleConfirmReady();
        } else {
          handleBufferLock(targetSlot);
        }
      } else if (button === 'B') {
        handleBufferUndo(targetSlot);
      } else if (button === 'NORTH') {
        handleSkillButton(targetSlot);
      }
    });

    setGamepadCount(gamepadController.getConnectedGamepads().length);
    setIsNintendoController(gamepadController.isNintendoSwitchController());

    const checkPads = setInterval(() => {
      const pads = gamepadController.getConnectedGamepads();
      setGamepadCount(pads.length);
      setIsNintendoController(gamepadController.isNintendoSwitchController());
    }, 500);

    return () => {
      clearInterval(checkPads);
      gamepadController.cleanup();
    };
  }, [handleDirectionInput, handleMenuAction, handleBufferLock, handleBufferUndo, handleBufferClear]);

  // Keyboard controls listener
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const activeEl = document.activeElement;
      const isInputFocused = activeEl instanceof HTMLInputElement || activeEl instanceof HTMLTextAreaElement;

      const isInMenuOrModal =
        inLobby ||
        inOnlineLobby ||
        localBridgeReadyPending ||
        settingsModalOpen ||
        latencyModalOpen ||
        menuOpen ||
        hotseatPassTo !== null ||
        hotseatPinPad !== null ||
        (gameState.phase === 'OVER' && !activeHitstopRef.current && fatalMoveSnakesRef.current.length === 0) ||
        replayActive;

      if (isInMenuOrModal) {
        // In-game menu closes outright on P or Escape (never disarms), and
        // never falls through to the in-game opener below.
        if (menuOpen && (e.key === 'Escape' || e.key === 'p' || e.key === 'P')) {
          soundEngine.playMenuBack();
          setMenuOpen(false);
          e.preventDefault();
          return;
        }
        // Keyboard undo keys (Z for P1, Backspace for P2 / solo P1) disarm
        // quit confirmation while the menu is open.
        if (menuOpen && !isInputFocused && (e.key === 'z' || e.key === 'Z' || e.key === 'Backspace')) {
          menuDisarmRef.current?.();
          e.preventDefault();
          return;
        }
        lastMenuDeviceRef.current = 'keyboard';
        if (e.key === 'Escape') {
          handleMenuAction('CANCEL', 1);
          return;
        }

        if (isInputFocused) {
          if (e.key === 'Enter') {
            handleMenuAction('CONFIRM', 1);
          }
          return;
        }

        switch (e.key) {
          case 'ArrowUp':
          case 'KeyW':
          case 'w':
          case 'W':
            handleMenuAction('UP', 1);
            e.preventDefault();
            break;
          case 'ArrowDown':
          case 'KeyS':
          case 's':
          case 'S':
            handleMenuAction('DOWN', 1);
            e.preventDefault();
            break;
          case 'ArrowLeft':
          case 'KeyA':
          case 'a':
          case 'A':
            handleMenuAction('LEFT', 1);
            e.preventDefault();
            break;
          case 'ArrowRight':
          case 'KeyD':
          case 'd':
          case 'D':
            handleMenuAction('RIGHT', 1);
            e.preventDefault();
            break;
          case 'Enter':
          case ' ':
            handleMenuAction('CONFIRM', 1);
            e.preventDefault();
            break;
          case 'Tab':
            handleMenuAction(e.shiftKey ? 'PREV_TAB' : 'NEXT_TAB', 1);
            e.preventDefault();
            break;
        }
        return;
      }

      // In-Game buffer / snake controls
      // P or Escape opens the in-game menu; C clears the buffer.
      if (e.code === 'KeyP' || e.key === 'Escape') {
        setMenuOpen(true);
        e.preventDefault();
        return;
      }
      if (e.code === 'KeyE') {
        handleSkillButton(1);
        e.preventDefault();
        return;
      }
      if (e.code === 'KeyO') {
        handleSkillButton(2);
        e.preventDefault();
        return;
      }
      if (e.key === 'Backspace') {
        handleBufferUndo(1);
        e.preventDefault();
        return;
      }
      if (e.key === 'c' || e.key === 'C') {
        handleBufferClear(1);
        e.preventDefault();
        return;
      }
      if (e.key === 'Enter' || e.key === ' ') {
        const playMode = playModeRef.current;
        // Hotseat: one shared control set — Enter and Space toggle
        // lock/unlock for the active player (whosever turn it is).
        if (playMode === 'LOCAL_HOTSEAT') {
          if (hotseatTurnDoneToRef.current !== null) {
            handleHotseatConfirmTurnDone();
            e.preventDefault();
            return;
          }
          const seat = hotseatActiveSeatRef.current;
          if (locksRef.current[seat] || hotseatAwaitingUnlockRef.current === seat) {
            handleHotseatUnlock(seat);
          } else {
            handleBufferLock(seat === 'p2' ? 2 : 1);
          }
          e.preventDefault();
          return;
        }
        if (playMode === 'LOCAL_2P') {
          // Space = P1 lock (slot 1), Enter = P2 lock (slot 2)
          handleBufferLock(e.key === ' ' ? 1 : 2);
          e.preventDefault();
          return;
        }

        const isOnline = playMode === 'ONLINE_HOST' || playMode === 'ONLINE_JOIN' || playMode === 'ONLINE_SERVER';
        const ready = stateRef.current.readyConfirmed;
        const mySeat = onlineRoleRef.current === 'p2' ? 'p2' : 'p1';
        if (isOnline && (!ready || !ready[mySeat])) {
          handleConfirmReady();
          e.preventDefault();
          return;
        }
        // 1P mode: BOTH Space and Enter lock P1
        handleBufferLock(1);
        e.preventDefault();
        return;
      }

      switch (e.code) {
        case 'KeyW':
          handleDirectionInput(1, 'UP');
          break;
        case 'KeyS':
          handleDirectionInput(1, 'DOWN');
          break;
        case 'KeyA':
          handleDirectionInput(1, 'LEFT');
          break;
        case 'KeyD':
          handleDirectionInput(1, 'RIGHT');
          break;

        case 'ArrowUp':
          if (playModeRef.current === 'LOCAL_2P') handleDirectionInput(2, 'UP');
          else handleDirectionInput(1, 'UP');
          break;
        case 'ArrowDown':
          if (playModeRef.current === 'LOCAL_2P') handleDirectionInput(2, 'DOWN');
          else handleDirectionInput(1, 'DOWN');
          break;
        case 'ArrowLeft':
          if (playModeRef.current === 'LOCAL_2P') handleDirectionInput(2, 'LEFT');
          else handleDirectionInput(1, 'LEFT');
          break;
        case 'ArrowRight':
          if (playModeRef.current === 'LOCAL_2P') handleDirectionInput(2, 'RIGHT');
          else handleDirectionInput(1, 'RIGHT');
          break;
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    handleDirectionInput,
    handleMenuAction,
    inLobby,
    inOnlineLobby,
    localBridgeReadyPending,
    settingsModalOpen,
    latencyModalOpen,
    menuOpen,
    hotseatPassTo,
    hotseatPinPad,
    gameState.phase,
    replayActive,
  ]);

  // Network message handling
  useEffect(() => {
    const unsubscribe = networkManager.addMessageHandler((msg) => {
      switch (msg.type) {
        case 'ROOM_JOINED': {
          setOnlineRole(msg.role);
          setHasP1(msg.hasP1);
          setHasP2(msg.hasP2);
          setSpectatorsCount(msg.spectatorsCount || 0);
          if (typeof msg.matchId === 'string' && Number.isSafeInteger(msg.matchNumber)) {
            activeMatchRef.current = { matchId: msg.matchId, matchNumber: msg.matchNumber };
          } else {
            activeMatchRef.current = null;
          }
          lastStateRevisionRef.current = -1;
          lastStateTickRef.current = -1;
          sentTickRef.current = -1;
          lastInputSequenceRef.current = { p1: 0, p2: 0 };
          clearLocks();
          setMatchHistory([]);
          turnDecisionsRef.current = [];
          agentDrivenRef.current = { p1: false, p2: false };
          setReplayActive(false);
          setReplayIdx(0);
          setReplayPlaying(false);
          if (msg.settings) adoptRoomSettings(msg.settings);
          break;
        }

        case 'MATCH_START': {
          if (typeof msg.matchId !== 'string' || !Number.isSafeInteger(msg.matchNumber)) break;
          const incomingMatch = { matchId: msg.matchId, matchNumber: msg.matchNumber };
          if (!canAdoptMatch(activeMatchRef.current, incomingMatch)) break;
          if (msg.settings) adoptRoomSettings(msg.settings);
          if (!isCurrentMatch(activeMatchRef.current, incomingMatch)) {
            activeMatchRef.current = incomingMatch;
            lastStateRevisionRef.current = -1;
            lastStateTickRef.current = -1;
            sentTickRef.current = -1;
            lastInputSequenceRef.current = { p1: 0, p2: 0 };
            clearLocks();
            setMatchHistory([]);
            turnDecisionsRef.current = [];
            agentDrivenRef.current = { p1: false, p2: false };
            setReplayActive(false);
            setReplayIdx(0);
            setReplayPlaying(false);
          }
          break;
        }

        case 'ROOM_MEMBERS_CHANGED': {
          setHasP1(msg.hasP1);
          setHasP2(msg.hasP2);
          setSpectatorsCount(msg.spectatorsCount || 0);
          if ('p1Name' in msg || 'p2Name' in msg) {
            setPlayerNames({
              p1: msg.p1Name || 'PLAYER 1',
              p2: msg.p2Name || 'PLAYER 2',
            });
          }
          if (msg.settings) adoptRoomSettings(msg.settings);
          if (msg.series) setSeries(msg.series);
          break;
        }

        case 'SETTINGS_SYNC': {
          if (msg.settings) adoptRoomSettings(msg.settings);
          break;
        }

        case 'STATE_SYNC': {
          if ((playModeRef.current === 'ONLINE_JOIN' || playModeRef.current === 'ONLINE_SPECTATOR') && msg.state) {
            const incomingMatch = { matchId: msg.matchId, matchNumber: msg.matchNumber };
            if (
              typeof msg.matchId !== 'string' ||
              !Number.isSafeInteger(msg.matchNumber) ||
              !canAcceptState(activeMatchRef.current, lastStateRevisionRef.current, incomingMatch, msg.stateRevision)
            ) break;

            // Wire states (RTDB / WebRTC) can arrive with array fields
            // dropped or object-shaped; normalize before anything reads them.
            const safeState = normalizeGameState(msg.state);
            if (safeState.tick < lastStateTickRef.current) break;

            if (typeof safeState.gridSize === 'number' && safeState.gridSize !== settingsRef.current.gridSize) {
              adoptRoomSettings({ gridSize: safeState.gridSize });
            }

            const isNewTick = safeState.tick > lastStateTickRef.current;
            lastStateRevisionRef.current = msg.stateRevision;
            lastStateTickRef.current = safeState.tick;

            const prevState = stateRef.current;
            const snapshot = adoptThinkTimeSnapshot(thinkRef.current, safeState);
            thinkRef.current = snapshot.model;
            stateRef.current = snapshot.state;
            // Guest-side playback beat: on a new tick, hold the visual update
            // for the beat duration so both screens show the move-pause rhythm.
            // Logic (stateRef, locks, buffers) updates immediately above; only
            // the render is delayed. If a newer tick arrives during the hold,
            // drop the pending one and start the beat on the latest (replace,
            // don't queue) — the guest never falls more than one beat behind.
            if (isNewTick) {
              if (guestBeatTimerRef.current) {
                clearTimeout(guestBeatTimerRef.current);
                guestBeatTimerRef.current = null;
              }
              const stateToRender = snapshot.state;
              const prevForHitstop = prevState;
              guestBeatTimerRef.current = setTimeout(() => {
                guestBeatTimerRef.current = null;
                setGameState(stateToRender);
                triggerHitstop(prevForHitstop, stateToRender);
              }, 550);
            } else {
              // Not a new tick (e.g., lock update) — apply immediately.
              setGameState(snapshot.state);
            }
            setMatchHistory(prev => {
              if (prev.length === 0 || snapshot.state.tick > prev[prev.length - 1].tick) {
                return [...prev, snapshot.state];
              }
              if (snapshot.state.tick === prev[prev.length - 1].tick) {
                return [...prev.slice(0, -1), snapshot.state];
              }
              return prev;
            });

            if (msg.locks) {
              const myRole = onlineRoleRef.current;
              commitLocks({
                p1: myRole === 'p1' ? (moveBuffersRef.current.p1.length > 0 ? locksRef.current.p1 : msg.locks.p1) : msg.locks.p1,
                p2: myRole === 'p2' ? (moveBuffersRef.current.p2.length > 0 ? locksRef.current.p2 : msg.locks.p2) : msg.locks.p2,
              });
            }

            if (isNewTick && settingsRef.current.turnBased && playModeRef.current === 'ONLINE_JOIN' && onlineRoleRef.current) {
              const myRole = onlineRoleRef.current === 'p1' ? 'p1' : onlineRoleRef.current === 'p2' ? 'p2' : null;
              if (myRole) {
                const buf = [...moveBuffersRef.current[myRole]];
                if (buf.length > 0) {
                  // Consume the executed move locally only. Do NOT re-send
                  // here: the whole plan already went to the host at lock
                  // time, and re-sending the next entry would duplicate it
                  // in the host's buffer.
                  buf.shift();
                  moveBuffersRef.current = { ...moveBuffersRef.current, [myRole]: buf };
                  setMoveBuffers({ ...moveBuffersRef.current });
                }
                if (moveBuffersRef.current[myRole].length === 0) {
                  commitLocks({ ...locksRef.current, [myRole]: false });
                }
              }
            }

            if (
              playModeRef.current === 'ONLINE_JOIN' &&
              (onlineRoleRef.current === 'p1' || onlineRoleRef.current === 'p2') &&
              !locksRef.current[onlineRoleRef.current] &&
              areBothOnlinePlayersReady(snapshot.state.readyConfirmed) &&
              snapshot.state.phase !== 'OVER' &&
              snapshot.state.snakes.find(snake => snake.id === onlineRoleRef.current)?.isAlive
            ) {
              applyThinkTransition({
                type: 'PLANNING_ENTERED',
                player: onlineRoleRef.current,
                at: Date.now(),
              });
            }

            if (inOnlineLobby) {
              setInOnlineLobby(false);
              setInLobby(false);
            }
            dispatchAiState(stateRef.current);
          }
          break;
        }

        case 'INPUT_SYNC': {
          if (msg.role !== 'p1' && msg.role !== 'p2') break;
          const inputRole: 'p1' | 'p2' = msg.role;
          if (
            typeof msg.matchId !== 'string' ||
            !Number.isSafeInteger(msg.matchNumber) ||
            !isCurrentMatch(activeMatchRef.current, { matchId: msg.matchId, matchNumber: msg.matchNumber }) ||
            !isNewerSequence(msg.inputSequence, lastInputSequenceRef.current[inputRole])
          ) break;
          lastInputSequenceRef.current = { ...lastInputSequenceRef.current, [inputRole]: msg.inputSequence };

          const isAuthority =
            (playModeRef.current === 'ONLINE_HOST' && msg.role === 'p2') ||
            (playModeRef.current === 'ONLINE_SERVER' && (msg.role === 'p1' || msg.role === 'p2'));
          if (isAuthority && msg.dir) {
            const current = stateRef.current;
            if (
              !canLockOnlineMatch(
                current.readyConfirmed,
                true,
                joinerAcknowledgedMatchStartRef.current,
              )
            ) break;
            networkManager.recordTickLag(msg.tick, current.tick);
            const key = msg.role === 'p1' ? 'p1' : 'p2';
            const snake = current.snakes.find(candidate => candidate.id === key);
            if (!snake) break;
            const buf = [...moveBuffersRef.current[key]];
            if (buf.length < getBufferCapacity(snake)) {
              const lastEntry = buf.length > 0 ? buf[buf.length - 1] : null;
              const lastDir = lastEntry ? lastEntry.direction : snake.direction;
              if (!isOppositeDirection(lastDir, msg.dir)) {
                const rawType = msg.entryType ?? msg.moveType ?? (msg.entry?.type);
                const entryType: 'move' | 'dart' | 'rattle' =
                  (rawType === 'dart' || rawType === 'rattle' || rawType === 'move') ? rawType : 'move';
                const primes = entryType === 'rattle'
                  ? (msg.primes ?? msg.entry?.primes ?? 1)
                  : undefined;
                buf.push(primes !== undefined ? { type: entryType, direction: msg.dir, primes } : { type: entryType, direction: msg.dir });
                moveBuffersRef.current = { ...moveBuffersRef.current, [key]: buf };
                setMoveBuffers({ ...moveBuffersRef.current });
              }
            }
            if (settingsRef.current.turnBased) {
              if (!setLock(key)) break;
              maybeAdvanceTurn();
            }
          }
          break;
        }

        case 'SPECTATORS_CHANGED': {
          setSpectatorsCount(msg.count || 0);
          break;
        }

        case 'READY_SYNC': {
          if (msg.ready) {
            setGameState(prev => ({
              ...prev,
              readyConfirmed: mergeOnlineReadyFlags(prev.readyConfirmed, msg.ready),
            }));
          }
          break;
        }

        case 'READY_CONFIRM': {
          if (msg.role === 'p1' || msg.role === 'p2') {
            setGameState(prev => {
              const cur = prev.readyConfirmed || Object.fromEntries(prev.snakes.map(snake => [snake.id, false]));
              const updated = { ...cur, [msg.role]: true };
              return { ...prev, readyConfirmed: updated };
            });
          }
          break;
        }

        case 'MATCH_START_ACK_SYNC': {
          if (
            (playModeRef.current === 'ONLINE_HOST' || playModeRef.current === 'ONLINE_SERVER') &&
            msg.role === 'p2' &&
            isMatchStartAcknowledged(activeMatchRef.current, msg.matchId)
          ) {
            joinerAcknowledgedMatchStartRef.current = true;
            setJoinerAcknowledgedMatchStart(true);
          }
          break;
        }

        case 'RESTART_MATCH': {
          const isAuthority =
            playModeRef.current === 'ONLINE_HOST' ||
            playModeRef.current === 'ONLINE_SERVER';
          if (isAuthority && msg.sender !== onlineRoleRef.current) {
            startNewMatchRef.current();
          }
          break;
        }
      }

      setLatencyReport(networkManager.getLatencyReport());
    });

    return () => {
      unsubscribe();
    };
  }, [inOnlineLobby, clearLocks, maybeAdvanceTurn, setLock, adoptRoomSettings, commitLocks, applyThinkTransition, dispatchAiState]);

  useEffect(() => {
    if (playMode !== 'ONLINE_JOIN' || inLobby || inOnlineLobby) return;
    const match = activeMatchRef.current;
    if (!match || acknowledgedMatchStartRef.current === match.matchId) return;

    acknowledgedMatchStartRef.current = match.matchId;
    hasAcknowledgedMatchStartRef.current = false;
    setHasAcknowledgedMatchStart(false);
    void networkManager.acknowledgeMatchStart(match).then(acknowledged => {
      if (acknowledged && activeMatchRef.current?.matchId === match.matchId) {
        hasAcknowledgedMatchStartRef.current = true;
        setHasAcknowledgedMatchStart(true);
      }
    });
  }, [gameState, inLobby, inOnlineLobby, playMode]);

  // Latency Report Polling
  useEffect(() => {
    const interval = setInterval(() => {
      setLatencyReport(networkManager.getLatencyReport());
    }, 500);
    return () => clearInterval(interval);
  }, []);

  // Agent JSON State Blob synchronization (window.__SNAKE_ROYALE_STATE & <script id="snake-state">)
  useEffect(() => {
    const agentState = {
      turn: gameState.tick,
      phase: gameState.phase,
      round: gameState.round,
      gridSize: gameState.gridSize ?? settings.gridSize,
      walls: gameState.walls ?? [],
      snakes: Object.fromEntries(gameState.snakes.map(snake => [snake.id, {
        head: snake.body[0] || { x: 0, y: 0 },
        body: snake.body,
        facing: snake.direction,
        score: snake.score,
        length: snake.body.length,
        locked: locks[snake.id] ?? false,
        isAlive: snake.isAlive,
      }])),
      tokens: gameState.tokens,
      ringInset: gameState.ringInset,
      gameOver: gameState.phase === 'OVER',
      winner: gameState.winner,
      turnLocks: locks,
    };

    (window as any).__SNAKE_ROYALE_STATE = agentState;
    const scriptEl = document.getElementById('snake-state');
    if (scriptEl) {
      scriptEl.textContent = JSON.stringify(agentState, null, 2);
    }
  }, [gameState, locks, settings.gridSize]);

  // Main Simulation Loop for Real-time mode
  useEffect(() => {
    if (inLobby || inOnlineLobby) return;
    if (playMode === 'ONLINE_JOIN' || playMode === 'ONLINE_SPECTATOR') return;
    if (settings.turnBased) return;

    const tickIntervalMs = 1000 / settings.tickRate;

    const intervalId = setInterval(() => {
      if (Date.now() < hitstopUntilRef.current) return;
      const current = stateRef.current;
      if (current.phase === 'OVER') return;
      const isOnlineAuthority =
        playModeRef.current === 'ONLINE_HOST' || playModeRef.current === 'ONLINE_SERVER';
      if (
        isOnlineAuthority &&
        !canLockOnlineMatch(
          current.readyConfirmed,
          true,
          joinerAcknowledgedMatchStartRef.current,
        )
      ) return;

      for (const snake of current.snakes) {
        const buffered = realTimeInputBufferRef.current[snake.id];
        if (buffered && buffered.length > 0 && !snake.queuedDirection) {
          const nextDir = buffered.shift()!;
          queueSnakeDirection(snake, nextDir);
        }
      }

      if (isBuiltInAiActive()) {
        for (const bot of current.snakes.filter(snake =>
          snake.isAlive && snake.id !== 'p1',
        )) {
          const aiDir = calculateAIMove(
            current,
            settingsRef.current.gridSize,
            bot.id,
            settingsRef.current.campaignAiDifficulties?.[bot.id] ?? settingsRef.current.botDifficulty,
            settingsRef.current.campaignAiStyles?.[bot.id] ?? settingsRef.current.aiStyle,
          );
          if (aiDir) queueSnakeDirection(bot, aiDir);
        }
      }

      const { nextState, events } = processGameTick(current, settingsRef.current, tickIntervalMs);
      triggerHitstop(current, nextState);
      if (!aiMode && events.tokenEaten) {
        for (const [snakeId, spAwarded] of Object.entries(events.tokenEaten)) {
          if (spAwarded && spAwarded > 0) {
            setPendingScore(prev => ({ ...prev, [snakeId]: (prev[snakeId] ?? 0) + 1 }));
            spawnTokenFlyEffect(snakeId, nextState, settingsRef.current.gridSize, () => {
              setPendingScore(prev => ({ ...prev, [snakeId]: Math.max(0, (prev[snakeId] ?? 0) - 1) }));
            });
            setPendingSp(prev => ({ ...prev, [snakeId]: (prev[snakeId] ?? 0) + spAwarded }));
            spawnSpFlyEffect(snakeId, nextState, settingsRef.current.gridSize, spAwarded, () => {
              setPendingSp(prev => ({ ...prev, [snakeId]: Math.max(0, (prev[snakeId] ?? 0) - spAwarded) }));
            });
          }
        }
      }
      for (const snake of nextState.snakes) {
        const buffered = realTimeInputBufferRef.current[snake.id];
        if (buffered && buffered.length > 0 && !snake.queuedDirection) {
          const nextDir = buffered.shift()!;
          queueSnakeDirection(snake, nextDir);
        }
      }

      if (Object.values(events.tokenEaten).some(v => v > 0)) soundEngine.playTokenEat();
      if (events.shrinkTelegraphStarted) soundEngine.playShrinkWarning();
      if (events.ringShrunk) soundEngine.playRingShrunk();
      if (events.deathOccurred) soundEngine.playCrash();
      if (events.matchEnded) soundEngine.playVictory();

      stateRef.current = nextState;
      setGameState(nextState);
      setMatchHistory(prev => [...prev, nextState]);
      dispatchAiState(nextState);

      if (playModeRef.current === 'ONLINE_HOST' || playModeRef.current === 'ONLINE_SERVER') {
        networkManager.broadcastState(nextState);
      }
    }, tickIntervalMs);

    return () => clearInterval(intervalId);
  }, [campaignPlaytestLevel, dispatchAiState, inLobby, inOnlineLobby, isBuiltInAiActive, playMode, settings.tickRate, settings.turnBased]);

  // Series scorebook
  useEffect(() => {
    if (gameState.phase !== 'OVER' || seriesCountedRef.current) return;
    if (playMode === 'ONLINE_JOIN' || playMode === 'ONLINE_SPECTATOR') return;
    if (!gameState.winner) return;
    seriesCountedRef.current = true;
    const w = gameState.winner;
    if (playMode === 'ONLINE_HOST' || playMode === 'ONLINE_SERVER') {
      if (w === 'p1' || w === 'p2' || w === 'DRAW') networkManager.recordSeriesResult(w);
    } else {
      setSeries(prev => ({
        p1: prev.p1 + (w === 'p1' ? 1 : 0),
        p2: prev.p2 + (w === 'p2' ? 1 : 0),
        draws: prev.draws + (w === 'DRAW' ? 1 : 0),
      }));
    }
  }, [gameState.phase, gameState.winner, playMode]);

  const handleConfirmReady = useCallback(() => {
    const isOnline = playModeRef.current === 'ONLINE_HOST' || playModeRef.current === 'ONLINE_JOIN' || playModeRef.current === 'ONLINE_SERVER';
    if (!isOnline) return;
    if (
      (playModeRef.current === 'ONLINE_HOST' || playModeRef.current === 'ONLINE_SERVER') &&
      !joinerAcknowledgedMatchStartRef.current
    ) return;
    if (playModeRef.current === 'ONLINE_JOIN' && !hasAcknowledgedMatchStartRef.current) return;
    const mySeat = onlineRoleRef.current === 'p2' ? 'p2' : 'p1';

    setGameState(prev => {
      const cur = prev.readyConfirmed || Object.fromEntries(prev.snakes.map(snake => [snake.id, false]));
      if (cur[mySeat]) return prev;
      const updated = { ...cur, [mySeat]: true };
      return { ...prev, readyConfirmed: updated };
    });

    soundEngine.playMenuSelect();
    networkManager.sendReadyConfirm(mySeat);
  }, []);

  const startNewMatch = () => {
    clearHitstop();
    realTimeInputBufferRef.current = {};
    setGameOverConfirmed(false);
    activeHandlerRef.current = null;
    // Read the mode from the ref (not the state): handleStartHotseat
    // sets the ref synchronously before calling this, so a fresh
    // hotseat start sees LOCAL_HOTSEAT. For every other caller the ref
    // equals the state at call time, so behavior is unchanged.
    const mode = playModeRef.current;
    soloAiP2OverriddenRef.current = mode === 'SOLO_AI' && bridgeSeatRef.current === 'p2';
    const me = displayName.trim();
    const p2Local = displayNameP2.trim();
    let matchNames = { p1: 'PLAYER 1', p2: 'PLAYER 2' };
    if (mode === 'SOLO_AI') {
      matchNames = { p1: me || 'PLAYER 1', p2: 'BOT' };
    } else if (mode === 'LOCAL_2P' || mode === 'LOCAL_HOTSEAT') {
      matchNames = { p1: me || 'PLAYER 1', p2: p2Local || 'PLAYER 2' };
    } else if (mode === 'ONLINE_HOST') {
      matchNames = { p1: me || 'PLAYER 1', p2: playerNamesRef.current.p2 || 'PLAYER 2' };
    } else if (mode === 'ONLINE_SERVER') {
      matchNames = { p1: playerNamesRef.current.p1 || 'PLAYER 1', p2: playerNamesRef.current.p2 || 'PLAYER 2' };
    } else if (mode === 'ONLINE_JOIN') {
      matchNames = onlineRoleRef.current === 'p1'
        ? { p1: me || 'PLAYER 1', p2: playerNamesRef.current.p2 || 'PLAYER 2' }
        : { p1: playerNamesRef.current.p1 || 'PLAYER 1', p2: me || 'PLAYER 2' };
    }
    const isOnline = mode === 'ONLINE_HOST' || mode === 'ONLINE_JOIN' || mode === 'ONLINE_SERVER';
    const isOnlineAuthority = mode === 'ONLINE_HOST' || mode === 'ONLINE_SERVER';
    if (isOnlineAuthority) {
      joinerAcknowledgedMatchStartRef.current = false;
      setJoinerAcknowledgedMatchStart(false);
    }
    if (mode === 'ONLINE_JOIN') {
      hasAcknowledgedMatchStartRef.current = false;
      setHasAcknowledgedMatchStart(false);
    }
    const hostCustomLevel = (mode === 'ONLINE_HOST' || mode === 'ONLINE_SERVER')
      ? customOnlineLevelRef.current
      : null;
    const matchSettings = hostCustomLevel
      ? getMultiplayerCustomLevelSettings(hostCustomLevel, settingsRef.current)
      : settingsRef.current;
    if (hostCustomLevel && matchSettings !== settingsRef.current) {
      settingsRef.current = matchSettings;
      setSettings(matchSettings);
    }
    const initial = campaignPlaytestLevel
      ? createCampaignPlaytestState(campaignPlaytestLevel, matchSettings, matchNames)
      : hostCustomLevel
        ? createMultiplayerCustomLevelState(hostCustomLevel, matchSettings, matchNames)
        : createInitialState(matchSettings, matchNames);
    if (isOnline) {
      initial.readyConfirmed = Object.fromEntries(initial.snakes.map(snake => [snake.id, false]));
    } else {
      initial.readyConfirmed = Object.fromEntries(initial.snakes.map(snake => [snake.id, true]));
    }
    seriesCountedRef.current = false;
    setMatchHistory([initial]);
    turnDecisionsRef.current = [];
    agentDrivenRef.current = { p1: false, p2: false };
    setReplayActive(false);
    setReplayIdx(0);
    setReplayPlaying(false);
    stateRef.current = initial;
    setGameState(initial);
    clearLocks();
    // Hotseat: fresh per-match state — P1 starts, no pass screen, no
    // PINs (set at first lock), no execution in flight.
    if (mode === 'LOCAL_HOTSEAT') {
      hotseatPinsRef.current = {};
      setHotseatPins({});
      setHotseatPinPad(null);
      setHotseatPinInput('');
      setHotseatPinError(null);
      setHotseatPassTo(null);
      setHotseatActiveSeat('p1');
      setHotseatExecuting(false);
      hotseatReplayRef.current = null;
      hotseatAwaitingUnlockRef.current = null;
      setHotseatAwaitingUnlock(null);
      hotseatTurnDoneToRef.current = null;
      setHotseatTurnDoneTo(null);
    }
    maybeOpenPlanningSessions();
    dispatchAiState(initial);
    sentTickRef.current = -1;
    lastStateTickRef.current = -1;
    lastStateRevisionRef.current = -1;
    lastInputSequenceRef.current = { p1: 0, p2: 0 };
    setInLobby(false);
    setInOnlineLobby(false);

    soundEngine.playCountdown(true);

    if (mode === 'ONLINE_HOST' || mode === 'ONLINE_SERVER') {
      activeMatchRef.current = networkManager.broadcastMatchStart(initial, settingsRef.current);
    } else if ((mode === 'LOCAL_2P' || mode === 'LOCAL_HOTSEAT' || mode === 'SOLO_AI') && localBridgeArmedRef.current && localBridgeRoomIdRef.current) {
      localMatchNumberRef.current += 1;
      activeMatchRef.current = {
        matchId: crypto.randomUUID(),
        matchNumber: localMatchNumberRef.current,
      };
      localStateRevisionRef.current = 0;
      selectBridgeSeat(mode === 'SOLO_AI' ? 'p1' : 'p2');
      publishLocalBridgeState(
        initial,
        Object.fromEntries(initial.snakes.map(snake => [snake.id, false])),
      );
    } else {
      activeMatchRef.current = null;
    }
  };
  startNewMatchRef.current = startNewMatch;

  const handleStartSolo = (diff: 'EASY' | 'MEDIUM' | 'HARD') => {
    bridgeSeatRef.current = 'p1';
    setSettings(prev => ({ ...prev, botDifficulty: diff }));
    setPlayMode('SOLO_AI');
    startNewMatch();
  };

  const handleStartLocal2P = () => {
    bridgeSeatRef.current = 'p1';
    playModeRef.current = 'LOCAL_2P';
    setPlayMode('LOCAL_2P');
    startNewMatch();
  };

  const armLocalBridge = async (targetMode: 'LOCAL_2P' | 'LOCAL_HOTSEAT' | 'SOLO_AI') => {
    const currentUser = auth.currentUser;
    if (
      !isAdmin ||
      !currentUser ||
      currentUser.isAnonymous ||
      !ADMIN_UIDS.includes(currentUser.uid)
    ) {
      soundEngine.playDenied();
      return;
    }
    if (localBridgeArming) return;

    teardownLocalBridge();
    setJoinError(null);
    setLocalBridgeArming(true);
    localBridgeTargetModeRef.current = targetMode;
    setLocalBridgeTargetMode(targetMode);
    const roomId = `LOCAL-${Math.random().toString(36).substring(2, 6).toUpperCase()}`;
    const secret = generateBridgeSecret();
    let roomCreated = false;
    try {
      await set(ref(rtdb, `rooms/${roomId}`), {
        p1Uid: currentUser.uid,
        p2Uid: currentUser.uid,
        createdAt: Date.now(),
      });
      roomCreated = true;
      await set(ref(rtdb, `bridgeSecrets/${roomId}`), secret);
    } catch (error) {
      if (roomCreated) {
        remove(ref(rtdb, `rooms/${roomId}`)).catch(() => {});
      }
      setLocalBridgeArming(false);
      setJoinError(`Couldn't create local bridge room: ${error instanceof Error ? error.message : String(error)}`);
      soundEngine.playDenied();
      return;
    }

    localBridgeRoomIdRef.current = roomId;
    setLocalBridgeRoomId(roomId);
    setLocalBridgeSecret(secret);
    localBridgeArmedRef.current = true;
    setLocalBridgeArmed(true);
    localMatchNumberRef.current = 0;
    localStateRevisionRef.current = 0;
    setLocalRoomCopied(false);
    setLocalSecretCopied(false);
    setLocalBridgeArming(false);
    setLocalBridgeReadyPending(true);
    setInLobby(false);
    setInOnlineLobby(false);
  };

  const handleStartLocal2PBridge = () => armLocalBridge('LOCAL_2P');
  const handleStartHotseatBridge = () => armLocalBridge('LOCAL_HOTSEAT');

  const handleStartSoloBridge = (diff: 'EASY' | 'MEDIUM' | 'HARD') => {
    setSettings(prev => ({ ...prev, botDifficulty: diff }));
    armLocalBridge('SOLO_AI');
  };

  const handleStartSoloBridgeMatch = () => {
    bridgeSeatRef.current = 'p1';
    playModeRef.current = 'SOLO_AI';
    setPlayMode('SOLO_AI');
    startNewMatch();
  };

  const handleConfirmLocalBridgeReady = useCallback(() => {
    if (!localBridgeReadyPending || !localBridgeArmedRef.current || !localBridgeRoomIdRef.current) return;
    soundEngine.playMenuSelect();
    setLocalBridgeReadyPending(false);
    if (localBridgeTargetModeRef.current === 'LOCAL_HOTSEAT') {
      handleStartHotseat();
    } else if (localBridgeTargetModeRef.current === 'SOLO_AI') {
      handleStartSoloBridgeMatch();
    } else {
      handleStartLocal2P();
    }
  }, [localBridgeReadyPending]);

  const handleCancelLocalBridgeReady = useCallback(() => {
    soundEngine.playMenuBack();
    teardownLocalBridge();
    setInLobby(true);
  }, [teardownLocalBridge]);

  useEffect(() => {
    if (!localBridgeReadyPending) return;
    const handleAction = (action: GamepadMenuAction) => {
      if (action === 'CANCEL') {
        handleCancelLocalBridgeReady();
        return;
      }
      if (action === 'CONFIRM' || action === 'START') {
        handleConfirmLocalBridgeReady();
      }
    };
    activeHandlerRef.current = handleAction;
    return () => {
      if (activeHandlerRef.current === handleAction) {
        activeHandlerRef.current = null;
      }
    };
  }, [handleCancelLocalBridgeReady, handleConfirmLocalBridgeReady, localBridgeReadyPending]);

  const handleStartHotseat = () => {
    bridgeSeatRef.current = 'p1';
    // Set the ref synchronously — startNewMatch reads the ref, so a
    // fresh hotseat start (from SOLO_AI lobby) sees LOCAL_HOTSEAT.
    playModeRef.current = 'LOCAL_HOTSEAT';
    setPlayMode('LOCAL_HOTSEAT');
    startNewMatch();
  };

  const handleCreateOnlineRoom = async (levelOverride?: CampaignLevel | null) => {
    setJoinError(null);
    setBridgeSecret(null);
    const chosenLevel = levelOverride !== undefined ? levelOverride : customOnlineLevelRef.current;
    customOnlineLevelRef.current = chosenLevel;
    setCustomOnlineLevel(chosenLevel);
    const hostSettings: GameSettings = chosenLevel
      ? getMultiplayerCustomLevelSettings(chosenLevel, settingsRef.current)
      : {
          ...settingsRef.current,
          levelId: undefined,
          levelName: undefined,
        };
    settingsRef.current = hostSettings;
    setSettings(hostSettings);
    const code = Math.random().toString(36).substring(2, 6).toUpperCase();
    setOnlineRoomId(code);
    setPlayMode('ONLINE_HOST');
    setInOnlineLobby(true);
    setInLobby(false);

    const ok = await networkManager.connect(code, 'p1', displayName.trim() || undefined, hostSettings);
    if (!ok) {
      const error = networkManager.getLastConnectionError();
      networkManager.disconnect();
      setJoinError(error ? `Online room connection failed: ${error}` : "Couldn't create online room.");
      setInOnlineLobby(false);
      setInLobby(true);
      return;
    }
    setBridgeSecret(networkManager.getBridgeSecret());
    setOnlineRole('p1');
  };

  const handleCreateServerRoom = async (levelOverride?: CampaignLevel | null) => {
    setJoinError(null);
    setBridgeSecret(null);
    const chosenLevel = levelOverride !== undefined ? levelOverride : customOnlineLevelRef.current;
    customOnlineLevelRef.current = chosenLevel;
    setCustomOnlineLevel(chosenLevel);
    const hostSettings: GameSettings = chosenLevel
      ? getMultiplayerCustomLevelSettings(chosenLevel, settingsRef.current)
      : {
          ...settingsRef.current,
          levelId: undefined,
          levelName: undefined,
        };
    settingsRef.current = hostSettings;
    setSettings(hostSettings);
    const code = Math.random().toString(36).substring(2, 6).toUpperCase();
    setOnlineRoomId(code);
    setPlayMode('ONLINE_SERVER');
    setInOnlineLobby(true);
    setInLobby(false);

    const ok = await networkManager.connect(code, 'server', displayName.trim() || undefined, hostSettings);
    if (!ok) {
      const error = networkManager.getLastConnectionError();
      networkManager.disconnect();
      setJoinError(error ? `Server room connection failed: ${error}` : "Couldn't create server room.");
      setInOnlineLobby(false);
      setInLobby(true);
      return;
    }
    setBridgeSecret(networkManager.getBridgeSecret());
    setOnlineRole('server');
  };

  const handleJoinOnlineRoom = async (code: string) => {
    const roomCode = code.toUpperCase().trim();
    setJoinError(null);
    setBridgeSecret(null);
    setOnlineRoomId(roomCode);
    setPlayMode('ONLINE_JOIN');
    setInOnlineLobby(true);
    setInLobby(false);
    activeMatchRef.current = null;
    lastStateRevisionRef.current = -1;
    lastStateTickRef.current = -1;
    lastInputSequenceRef.current = { p1: 0, p2: 0 };

    // BUGFIX 8: honor connect()'s result. A failed connect must not leave a
    // silent stuck lobby — show an error and return to the join form.
    const ok = await networkManager.connect(roomCode, undefined, displayName.trim() || undefined);
    const assigned = networkManager.getRole();
    if (!ok || !assigned) {
      const error = networkManager.getLastConnectionError();
      networkManager.disconnect();
      setJoinError(error ? `Room connection failed: ${error}` : "Couldn't join room — check the code");
      setInOnlineLobby(false);
      setInLobby(true);
      return;
    }
    setBridgeSecret(networkManager.getBridgeSecret());
    setOnlineRole(assigned);

    // BUGFIX 8: one explicit member-state sync after connect, so the lobby
    // is correct even if the first ROOM_MEMBERS_CHANGED was missed (handler
    // re-registration race / onValue only fires on changes).
    const members = await networkManager.getRoomMembers();
    if (members) {
      setHasP1(members.hasP1);
      setHasP2(members.hasP2);
      setPlayerNames({
        p1: members.p1Name || 'PLAYER 1',
        p2: members.p2Name || 'PLAYER 2',
      });
      setSeries(members.series);
    }
  };

  const handleSpectateRoom = async (code: string) => {
    const roomCode = code.toUpperCase().trim();
    if (!roomCode) return;
    setBridgeSecret(null);
    setOnlineRoomId(roomCode);
    setPlayMode('ONLINE_SPECTATOR');
    setInOnlineLobby(true);
    setInLobby(false);

    const ok = await networkManager.connect(roomCode, 'spectator', displayName.trim() || undefined);
    if (ok) {
      setBridgeSecret(networkManager.getBridgeSecret());
      setOnlineRole('spectator');
    } else {
      const error = networkManager.getLastConnectionError();
      networkManager.disconnect();
      setJoinError(error ? `Spectator connection failed: ${error}` : "Couldn't watch that room — check the code");
      setInOnlineLobby(false);
      setInLobby(true);
    }
  };

  const handleLeaveRoom = () => {
    setGameOverConfirmed(false);
    networkManager.disconnect();
    setBridgeSecret(null);
    setInOnlineLobby(false);
    setInLobby(true);
  };

  const handleRematch = () => {
    if (playMode === 'ONLINE_SPECTATOR') return;
    if (playMode === 'ONLINE_JOIN') {
      networkManager.requestRematch();
      return;
    }
    startNewMatch();
  };

  const [importError, setImportError] = useState<string | null>(null);

  // BUGFIX 8: join failure message shown in the lobby join form.
  const [joinError, setJoinError] = useState<string | null>(null);

  const handleExportReplay = () => {
    exportReplayToFile(matchHistory, settings, turnDecisionsRef.current, agentDrivenRef.current);
  };

  const handleImportReplay = async (file: File) => {
    setImportError(null);
    try {
      const text = await file.text();
      const parsed = parseAndValidateReplayData(text);
      if (parsed.settings) {
        setSettings(s => ({
          ...s,
          gridSize: parsed.settings!.gridSize ?? s.gridSize,
          turnBased: parsed.settings!.turnBased ?? s.turnBased,
          raceTurns: parsed.settings!.raceTurns ?? s.raceTurns,
          tickRate: parsed.settings!.tickRate ?? s.tickRate,
          thinkTimeSeconds: parsed.settings!.thinkTimeSeconds === undefined
            ? s.thinkTimeSeconds
            : parsed.settings!.thinkTimeSeconds,
        }));
      }
      const uniqueStates: GameState[] = [];
      const seenTicks = new Set<number>();
      for (const st of parsed.states) {
        if (!seenTicks.has(st.tick)) {
          seenTicks.add(st.tick);
          uniqueStates.push(st);
        } else {
          const idx = uniqueStates.findIndex(s => s.tick === st.tick);
          if (idx !== -1) uniqueStates[idx] = st;
        }
      }
      setMatchHistory(uniqueStates);
      turnDecisionsRef.current = parsed.decisions;
      agentDrivenRef.current = parsed.agentDriven;
      const snapshot = adoptThinkTimeSnapshot(thinkRef.current, parsed.states[0]);
      thinkRef.current = snapshot.model;
      stateRef.current = snapshot.state;
      setGameState(snapshot.state);
      setReplayActive(true);
      setReplayIdx(0);
      setReplayPlaying(false);
      setInLobby(false);
      setInOnlineLobby(false);
      soundEngine.playMenuSelect();
    } catch (err: any) {
      setImportError(err.message || "That file isn't a Snake Royale replay");
      soundEngine.playCrash();
    }
  };

  // Single-screen match layout: when a match (or replay) is on screen, the
  // root <main> becomes a locked viewport (100dvh, no scroll).
  const isMatchView = !inLobby && !inOnlineLobby && !localBridgeReadyPending;
  const canOpenInGameMenu = isMatchView && gameState.phase !== 'OVER' && !replayActive && hotseatPassTo === null && hotseatPinPad === null;
  // Hotseat: the single shared control set follows the active player.
  const controlsSlot: 1 | 2 = playMode === 'LOCAL_HOTSEAT' ? (hotseatActiveSeat === 'p2' ? 2 : 1) : 1;
  const controlsSnake = gameState.snakes.find(snake => snake.id === getTargetKey(controlsSlot))!;

  return (
    <main style={getHudStyle(theme)} className={`h-[100dvh] overflow-hidden flex flex-col items-center justify-between p-1.5 sm:p-3 [@media(max-height:500px)]:p-1 ${settings.crtFilterEnabled ? 'crt-overlay' : ''}`}>
      <div className="mobile-rotate-overlay hidden" role="status" aria-live="polite">
        <div className="flex flex-col items-center gap-3 border-4 border-hud-border bg-hud-card p-6 text-center shadow-[6px_6px_0px_var(--hud-ink)]">
          <span className="text-4xl" aria-hidden="true">↻</span>
          <span className="text-xl font-black tracking-wider">PLEASE ROTATE YOUR PHONE</span>
          <span className="text-sm font-bold">SNAKE ROYALE IS DESIGNED FOR PORTRAIT PLAY</span>
        </div>
      </div>
      {/* Top Header Navbar */}
      <header className={`${isMatchView ? 'match-header' : ''} w-full max-w-[560px] shrink-0 flex items-center justify-between py-0.5 sm:py-1 px-2 border-b-2 border-hud-border text-xs font-mono font-bold [@media(max-height:500px)]:py-0.5`}>
        <div className="flex items-center gap-2">
          {!inLobby && (
            <button
              onClick={handleReturnToLobby}
              className="flex items-center gap-1 bg-hud-card hover:bg-hud-ink hover:text-hud-card px-1.5 py-0.5 border border-hud-border cursor-pointer"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>{campaignPlaytestLevel ? 'EDITOR' : 'LOBBY'}</span>
            </button>
          )}
          <span className="tracking-wider">SNAKE ROYALE v1.0</span>
        </div>

        <div className="flex items-center gap-2">
          {canOpenInGameMenu && (
            <button
              onClick={() => setMenuOpen(true)}
              className="px-1.5 py-0.5 bg-hud-card hover:bg-hud-ink hover:text-hud-card border border-hud-border cursor-pointer"
              title="Menu (P)"
            >
              MENU
            </button>
          )}
          <button
            onClick={() => {
              const next = !settings.soundEnabled;
              soundEngine.setEnabled(next);
              setSettings(s => ({ ...s, soundEnabled: next }));
            }}
            className="p-1 bg-hud-card hover:bg-hud-ink hover:text-hud-card border border-hud-border cursor-pointer"
            title="Toggle Sound"
          >
            {settings.soundEnabled ? <Volume2 className="w-3.5 h-3.5" /> : <VolumeX className="w-3.5 h-3.5" />}
          </button>
        </div>
      </header>

      {/* Main Container */}
      <div className="flex-1 min-h-0 min-w-0 my-1 [@media(max-height:500px)]:my-0.5 flex flex-col items-center justify-center w-full">
        <div className="w-full flex flex-col items-center justify-center flex-1 min-h-0">
          {inLobby ? (
            <LobbyView
              onStartSolo={handleStartSolo}
              onStartSoloBridge={handleStartSoloBridge}
              onStartLocal2P={handleStartLocal2P}
              onStartHotseat={handleStartHotseat}
              onStartLocal2PBridge={handleStartLocal2PBridge}
              onStartHotseatBridge={handleStartHotseatBridge}
              isAdmin={isAdmin}
              onCreateOnlineRoom={handleCreateOnlineRoom}
              onCreateServerRoom={handleCreateServerRoom}
              onSpectateRoom={handleSpectateRoom}
              onJoinOnlineRoom={handleJoinOnlineRoom}
              onOpenSettings={() => {
                setMenuControlsOnly(false);
                setSettingsModalOpen(true);
              }}
              onOpenLatencyHarness={() => setLatencyModalOpen(true)}
              gamepadCount={gamepadCount}
              settings={settings}
              onUpdateSettings={handleUpdateSettings}
              displayName={displayName}
              onDisplayNameChange={handleDisplayNameChange}
              displayNameP2={displayNameP2}
              onDisplayNameP2Change={handleDisplayNameP2Change}
              onRegisterHandler={(h) => { activeHandlerRef.current = h; }}
              isNintendoController={isNintendoController}
              onImportReplay={handleImportReplay}
              importError={importError}
              joinError={joinError}
              initialRoom={initialRoomParam}
              customOnlineLevel={customOnlineLevel}
              onSelectCustomOnlineLevel={setCustomOnlineLevel}
            />
          ) : inOnlineLobby ? (
            <OnlineRoomLobby
              roomId={onlineRoomId}
              bridgeSecret={bridgeSecret}
              role={onlineRole}
              hasP1={hasP1}
              hasP2={hasP2}
              spectatorsCount={spectatorsCount}
              playerNames={playerNames}
              series={series}
              settings={settings}
              onStartMatch={startNewMatch}
              onLeaveRoom={handleLeaveRoom}
              onOpenLatencyHarness={() => setLatencyModalOpen(true)}
              onOpenSettings={() => {
                setMenuControlsOnly(false);
                setSettingsModalOpen(true);
              }}
              onRegisterHandler={(h) => { activeHandlerRef.current = h; }}
            />
          ) : localBridgeReadyPending ? (
            <div className="mobile-scroll-panel w-full max-w-[440px] max-h-full bg-hud-card border-4 border-hud-border shadow-[8px_8px_0px_var(--hud-ink)] text-hud-ink p-3 sm:p-4 font-mono select-none flex flex-col justify-between gap-3 overflow-hidden">
              <div className="flex items-center justify-between border-b-2 border-hud-border pb-2">
                <button
                  type="button"
                  onClick={handleCancelLocalBridgeReady}
                  className="flex items-center gap-1 px-2 py-1 border border-hud-border text-xs font-bold cursor-pointer bg-hud-slot hover:bg-hud-ink hover:text-hud-card transition-colors"
                >
                  <ArrowLeft className="w-3.5 h-3.5" />
                  <span>BACK</span>
                </button>
                <div className="text-xs font-black uppercase tracking-wider">
                  {localBridgeTargetMode === 'LOCAL_HOTSEAT' ? 'HOTSEAT vs AI BRIDGE' : 'LOCAL 2P vs AI BRIDGE'}
                </div>
              </div>

              <div className="p-2.5 border-2 border-hud-border bg-hud-slot text-center flex flex-col items-center gap-1.5">
                <div className="text-[11px] font-bold uppercase tracking-wider">
                  LOCAL ROOM ID (P2 AI AGENT):
                </div>
                <div className="flex items-center justify-center gap-2">
                  <span className="text-2xl font-black tracking-widest bg-hud-card px-3 py-1 border-2 border-hud-border">
                    {localBridgeRoomId}
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      soundEngine.playMenuSelect();
                      navigator.clipboard.writeText(localBridgeRoomId);
                      setLocalRoomCopied(true);
                      setTimeout(() => setLocalRoomCopied(false), 2000);
                    }}
                    className="bg-hud-ink hover:bg-hud-secondary text-hud-card p-2 border-2 border-hud-border cursor-pointer shadow-[2px_2px_0px_var(--hud-ink)]"
                    title="Copy Room ID"
                  >
                    {localRoomCopied ? <Check className="w-5 h-5" /> : <Copy className="w-5 h-5" />}
                  </button>
                </div>
                {localRoomCopied && <span className="text-[10px] font-bold">COPIED TO CLIPBOARD!</span>}
              </div>

              {localBridgeSecret && (
                <div className="p-2.5 border-2 border-hud-border bg-hud-slot text-center flex flex-col items-center gap-1.5">
                  <div className="text-[11px] font-bold uppercase tracking-wider">
                    BRIDGE SECRET (SHARE WITH AI AGENT):
                  </div>
                  <div className="flex items-center justify-center gap-2">
                    <span className="text-xl font-black tracking-widest bg-hud-card px-3 py-1 border-2 border-hud-border">
                      {localBridgeSecret}
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        soundEngine.playMenuSelect();
                        navigator.clipboard.writeText(localBridgeSecret);
                        setLocalSecretCopied(true);
                        setTimeout(() => setLocalSecretCopied(false), 2000);
                      }}
                      className="bg-hud-ink hover:bg-hud-secondary text-hud-card p-2 border-2 border-hud-border cursor-pointer shadow-[2px_2px_0px_var(--hud-ink)]"
                      title="Copy Bridge Secret"
                    >
                      {localSecretCopied ? <Check className="w-5 h-5" /> : <Copy className="w-5 h-5" />}
                    </button>
                  </div>
                  {localSecretCopied && <span className="text-[10px] font-bold">COPIED TO CLIPBOARD!</span>}
                </div>
              )}

              <div className="bg-hud-slot p-2 border-2 border-hud-border text-[10px] font-bold text-center leading-snug">
                SHARE ROOM ID &amp; SECRET WITH THE P2 AI AGENT, THEN CONFIRM READY TO START THE MATCH.
              </div>

              <button
                type="button"
                onClick={handleConfirmLocalBridgeReady}
                className="w-full py-3 border-2 border-hud-border bg-hud-ink hover:bg-hud-secondary text-hud-card font-black text-sm flex items-center justify-center gap-2 cursor-pointer shadow-[3px_3px_0px_var(--hud-ink)]"
              >
                <Play className="w-4 h-4 fill-current" />
                <span>CONFIRM READY</span>
                <span className="text-[10px] bg-hud-card text-hud-ink px-1.5 py-0.5 ml-1 font-bold">[A / ENTER]</span>
              </button>
            </div>
          ) : (
            <div className="match-grid-container gap-2">
              <Hud
                theme={theme}
                gameState={displayState}
                playMode={playMode}
                isPlaytest={Boolean(campaignPlaytestLevel)}
                latencyReport={latencyReport}
                onOpenLatencyHarness={() => setLatencyModalOpen(true)}
                onOpenSettings={() => {
                  setMenuControlsOnly(false);
                  setSettingsModalOpen(true);
                }}
                gamepadCount={gamepadCount}
                locks={replayActive ? undefined : locks}
                thinkSessions={replayActive ? undefined : thinkSessions}
                thinkTimeRemaining={replayActive ? undefined : thinkTimeRemaining}
                moveBuffers={replayActive && replayDecisionQueues ? replayDecisionQueues : moveBuffers}
                viewerSeat={viewerSeat}
                replayActive={replayActive}
                onP2Undo={() => handleBufferUndo(2)}
                onP2Lock={() => handleBufferLock(2)}
                mouseSeat={!inLobby && !inOnlineLobby && settings.turnBased ? (hasClaimedMouseRef.current ? mouseEffectiveSeat : undefined) : undefined}
                onToggleMouseSeat={playMode === 'LOCAL_2P' ? () => setMouseSeat(prev => prev === 'p1' ? 'p2' : 'p1') : undefined}
                onSkill={(seat) => {
                  if (playMode === 'LOCAL_2P' || playMode === 'LOCAL_HOTSEAT') {
                    handleSkillButton(seat === 'p2' ? 2 : 1);
                  } else {
                    handleSkillButton(1);
                  }
                }}
                choosingSkillMap={choosingSkillMap}
                pendingPrimesMap={pendingPrimesMap}
                canUseSkill={canUseSkillForSeat}
                settings={settings}
                onCardSwipe={(seat, dir) => handleDirectionInput(seat === 'p2' ? 2 : 1, dir, seat)}
                onOpenMenu={canOpenInGameMenu ? () => {
                  if (
                    !settingsModalOpenRef.current &&
                    !latencyModalOpenRef.current &&
                    hotseatPassToRef.current === null &&
                    hotseatPinPadRef.current === null
                  ) {
                    setMenuOpen(true);
                  }
                } : undefined}
              />
              <div className="gameboard-area relative">
                <GameBoard
                  theme={theme}
                  gameState={displayState}
                  settings={settings}
                  lockedPaths={lockedPaths}
                  plannedPaths={plannedPaths}
                  controlSeat={playMode === 'LOCAL_HOTSEAT' ? hotseatActiveSeat : (playMode === 'ONLINE_JOIN' && onlineRole === 'p2' ? 'p2' : 'p1')}
                  localTwoPlayer={playMode === 'LOCAL_2P'}
                  onDirection={(dir, touchSeat) => {
                    // Hotseat: the shared control set always drives the active player.
                    if (playMode === 'LOCAL_HOTSEAT') {
                      handleDirectionInput(hotseatActiveSeat === 'p2' ? 2 : 1, dir);
                    } else {
                      handleDirectionInput(touchSeat === 'p2' ? 2 : 1, dir);
                    }
                  }}
                  interactionEnabled={!replayActive}
                  tapToPathfind={playMode === 'SOLO_AI' || playMode === 'LOCAL_2P' || playMode === 'LOCAL_HOTSEAT'}
                  onCellTap={(cell, touchSeat, tapGridPoint) => handleBoardCellClick(cell, undefined, { seat: touchSeat, tapGridPoint })}
                  onLongPress={handleBoardLongPress}
                  animationsDisabled={aiMode}
                  hitstop={activeHitstop}
                  fatalMoveAnimating={fatalMoveSnakes}
                  deniedCells={deniedCells}
                  onCellClick={handleBoardCellClick}
                  onCellDoubleClick={handleBoardCellDoubleClick}
                  onCellContextMenu={handleBoardCellContextMenu}
                />
                {!replayActive &&
                  (playMode === 'ONLINE_HOST' || playMode === 'ONLINE_SERVER') &&
                  !joinerAcknowledgedMatchStart && (
                    <div role="status" className="absolute inset-0 bg-hud-ink/90 backdrop-blur-xs flex items-center justify-center p-3 z-20 font-mono text-hud-card">
                      <div className="bg-hud-card border-4 border-hud-border shadow-[6px_6px_0px_var(--hud-ink)] p-4 max-w-[340px] w-full text-center text-sm font-black text-hud-ink">
                        WAITING FOR PLAYER 2 TO LOAD THE MATCH...
                      </div>
                    </div>
                  )}
                {showTurnHint && displayState.turnBased && displayState.phase !== 'OVER' && !replayActive && (
                  <div role="status" className="absolute top-1 left-1/2 z-30 flex w-[min(20rem,calc(100%-1rem))] -translate-x-1/2 items-center justify-between gap-2 border-2 border-hud-border bg-hud-card px-2 py-1 font-mono text-[10px] font-bold text-hud-ink shadow-[2px_2px_0px_var(--hud-ink)]">
                    <span>{playMode === 'LOCAL_HOTSEAT' ? (localBridgeArmed ? 'PLAN → LOCK → WATCH' : 'MOVE → LOCK → PASS') : 'BOTH LOCK → BOARD STEPS'}</span>
                    <button
                      type="button"
                      onClick={() => {
                        setShowTurnHint(false);
                        try { localStorage.setItem('snake-royale-turn-hint-dismissed', 'true'); } catch { /* private mode */ }
                      }}
                      aria-label="Dismiss move planning hint"
                      className="shrink-0 border border-hud-border px-1 leading-none"
                    >
                      ×
                    </button>
                  </div>
                )}
                {!replayActive &&
                  (playMode === 'ONLINE_HOST' || playMode === 'ONLINE_JOIN' || playMode === 'ONLINE_SERVER') &&
                  !((playMode === 'ONLINE_HOST' || playMode === 'ONLINE_SERVER') && !joinerAcknowledgedMatchStart) &&
                  !areBothOnlinePlayersReady(displayState.readyConfirmed) && (
                  <div className="absolute inset-0 bg-hud-ink/90 backdrop-blur-xs flex flex-col items-center justify-center p-3 z-20 font-mono text-hud-card">
                    <div className="bg-hud-card border-4 border-hud-border shadow-[6px_6px_0px_var(--hud-ink)] p-3 sm:p-4 max-w-[340px] w-full text-center flex flex-col gap-2.5">
                      <div className="text-xs font-black uppercase tracking-wider text-hud-ink">
                        🎮 MATCH READY CHECK
                      </div>
                      <div className="text-[10px] font-bold text-hud-ink bg-hud-slot p-2 border-2 border-hud-border">
                        BOTH PLAYERS MUST CONFIRM TO START
                      </div>

                      <div className="flex flex-col gap-1.5 my-1">
                        <div className={`p-2 border-2 border-hud-border flex items-center justify-between text-xs font-black ${displayState.readyConfirmed?.p1 ? 'bg-hud-secondary text-hud-card' : 'bg-hud-slot text-hud-ink'}`}>
                          <span>{playerNames.p1} (P1):</span>
                          <span>{displayState.readyConfirmed?.p1 ? '✅ READY' : '⏳ WAITING...'}</span>
                        </div>
                        <div className={`p-2 border-2 border-hud-border flex items-center justify-between text-xs font-black ${displayState.readyConfirmed?.p2 ? 'bg-hud-secondary text-hud-card' : 'bg-hud-slot text-hud-ink'}`}>
                          <span>{playerNames.p2} (P2):</span>
                          <span>{displayState.readyConfirmed?.p2 ? '✅ READY' : '⏳ WAITING...'}</span>
                        </div>
                      </div>

                      {!(displayState.readyConfirmed?.[onlineRole === 'p2' ? 'p2' : 'p1']) ? (
                        playMode === 'ONLINE_JOIN' && !hasAcknowledgedMatchStart ? (
                          <div className="bg-hud-slot text-hud-ink p-2.5 border-2 border-hud-border text-xs font-black">
                            SYNCING MATCH START...
                          </div>
                        ) : (
                          <button
                            onClick={handleConfirmReady}
                            className="w-full py-2.5 bg-hud-ink hover:bg-hud-secondary text-hud-card border-2 border-hud-border font-black text-sm cursor-pointer shadow-[3px_3px_0px_var(--hud-ink)] flex items-center justify-center gap-2 animate-pulse"
                          >
                            <span>PRESS A TO START</span>
                            <span className="text-[10px] bg-hud-card text-hud-ink px-1.5 py-0.5 font-bold">[A / ENTER]</span>
                          </button>
                        )
                      ) : (
                        <div className="bg-hud-secondary text-hud-card p-2.5 border-2 border-hud-border text-xs font-black">
                          ✅ YOU ARE READY! WAITING FOR OPPONENT...
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
              <div className="controls-area">
                {!replayActive && playMode === 'LOCAL_HOTSEAT' && !localBridgeArmed && hotseatTurnDoneTo !== null ? (
                  <div
                    role="status"
                    className="w-full max-w-[540px] min-h-9 [@media(max-height:540px)]:min-h-7 flex items-center justify-between gap-2 border-2 border-hud-border bg-hud-slot px-2.5 py-1 font-mono text-hud-ink shadow-[2px_2px_0px_var(--hud-ink)]"
                  >
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className="text-xs font-black uppercase tracking-wider shrink-0">TURN DONE</span>
                      <span className="text-[10px] font-bold opacity-85 truncate">
                        Next: {gameState.snakes.find(s => s.id === hotseatTurnDoneTo)?.name ?? 'PLAYER'}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={handleHotseatConfirmTurnDone}
                      className="shrink-0 h-8 [@media(max-height:540px)]:h-6 px-3 bg-hud-ink hover:bg-hud-secondary text-hud-card border-2 border-hud-border font-black text-xs uppercase cursor-pointer shadow-[2px_2px_0px_var(--hud-secondary)] active:translate-x-[1px] active:translate-y-[1px] active:shadow-none"
                    >
                      PASS PHONE
                    </button>
                  </div>
                ) : !replayActive && (
                  <ControlsOverlay
                    onDirection={(dir) => handleDirectionInput(controlsSlot, dir)}
                    onLock={() => handleBufferLock(controlsSlot)}
                    onUndo={() => handleBufferUndo(controlsSlot)}
                    onSkill={() => handleSkillButton(controlsSlot)}
                    choosingSkill={Boolean(choosingSkillMap[getTargetKey(controlsSlot)])}
                    pendingPrimes={pendingPrimesMap[getTargetKey(controlsSlot)] ?? 0}
                    equippedSkill={controlsSnake?.equippedSkill ?? null}
                    canUseSkill={(() => {
                      const seat = getTargetKey(controlsSlot);
                      const snake = gameState.snakes.find(s => s.id === seat);
                      if (!canActivateSkill(snake, gameState, gameState.skillsAvailable ?? settings.skillsAvailable)) {
                        return false;
                      }
                      if (settings.turnBased && snake) {
                        return canUseSkillForSeat(seat);
                      }
                      return true;
                    })()}
                    queue={settings.turnBased
                      ? moveBuffers[getTargetKey(controlsSlot)]
                      : [controlsSnake.queuedDirection]
                        .filter((direction): direction is Direction => direction !== null)
                        .map((direction): BufferEntry => ({ type: 'move', direction }))}
                    queueLimit={getBufferCapacity(controlsSnake)}
                    locked={locks[getTargetKey(controlsSlot)] || (playMode === 'LOCAL_HOTSEAT' && hotseatAwaitingUnlock === hotseatActiveSeat)}
                    turnBased={settings.turnBased}
                    localTwoPlayer={playMode === 'LOCAL_2P'}
                    isHotseat={playMode === 'LOCAL_HOTSEAT' && !localBridgeArmed}
                    onUnlock={() => handleHotseatUnlock(hotseatActiveSeat)}
                  />
                )}
                {replayActive && (
                  <ReplayControls
                    theme={theme}
                    index={replayIdx}
                    total={matchHistory.length}
                    playing={replayPlaying}
                    speed={replaySpeed}
                    onTogglePlay={() => setReplayPlaying(p => !p)}
                    onSeek={(i) => setReplayIdx(i)}
                    onSpeedChange={setReplaySpeed}
                    onExit={() => { setReplayActive(false); setReplayPlaying(false); }}
                    onExportReplay={handleExportReplay}
                    onRegisterHandler={(h) => { activeHandlerRef.current = h; }}
                    matchHistory={matchHistory}
                    turnDecisions={turnDecisionsRef.current}
                  />
                )}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Footer info — hidden in match view and short landscape screens to give full vertical budget */}
      {!isMatchView && (
        <footer className="text-center text-[10px] font-mono opacity-80 py-0.5 shrink-0 [@media(max-height:500px)]:hidden">
          4-shade palette • {settings.gridSize}×{settings.gridSize} grid • {playMode === 'LOCAL_HOTSEAT' ? (localBridgeArmed ? 'Hotseat vs AI: plan → lock → board steps' : 'Turn-based hotseat: move → lock → pass') : settings.turnBased ? 'Turn-based simultaneous moves' : `Host-authoritative ${settings.tickRate} TPS`} • Gamepad API ready
        </footer>
      )}

      {/* ---- LOCAL 2P HOTSEAT: pass screen + PIN pad ---- */}
      {playMode === 'LOCAL_HOTSEAT' && hotseatPassTo !== null && (
        <div role="dialog" aria-modal="true" aria-label="Pass the phone" className="fixed inset-0 z-50 flex flex-col items-center justify-center gap-4 bg-hud-ink p-6 font-mono text-hud-card">
          <div className="text-center">
            <div className="text-xs font-black uppercase tracking-widest opacity-80">Hotseat • Pass the phone</div>
            <div className="mt-2 text-2xl font-black">Pass to {gameState.snakes.find(s => s.id === hotseatPassTo)?.name ?? 'PLAYER'}</div>
            <div className="mt-1 text-xs opacity-80">Hand the phone over — your turn is locked.</div>
          </div>
          <button
            type="button"
            onClick={handleHotseatPassReady}
            className="w-full max-w-[320px] cursor-pointer py-4 bg-hud-card text-hud-ink border-4 border-hud-card font-black text-lg shadow-[4px_4px_0px_var(--hud-secondary)] active:translate-x-[2px] active:translate-y-[2px] active:shadow-none"
          >
            TAP WHEN READY
          </button>
        </div>
      )}
      {playMode === 'LOCAL_HOTSEAT' && hotseatPinPad !== null && (
        <div role="dialog" aria-modal="true" aria-label="PIN pad" className="fixed inset-0 z-50 flex flex-col items-center justify-center gap-3 bg-hud-ink p-6 font-mono text-hud-card">
          <div className="w-full max-w-[300px] flex flex-col gap-3 bg-hud-card border-4 border-hud-border shadow-[6px_6px_0px_var(--hud-secondary)] p-4 text-center text-hud-ink">
            <div className="text-xs font-black uppercase tracking-wider">
              {hotseatPinPad.mode === 'set'
                ? `Set a 2-digit PIN (${gameState.snakes.find(s => s.id === hotseatPinPad.seat)?.name ?? 'PLAYER'})`
                : `Enter PIN (${gameState.snakes.find(s => s.id === hotseatPinPad.seat)?.name ?? 'PLAYER'})`}
            </div>
            <div className="text-[10px] font-bold opacity-80">
              {hotseatPinPad.mode === 'set'
                ? 'Optional — skip for no PIN. The PIN keeps the other player from viewing your queue.'
                : 'Unlock to watch the round & plan.'}
            </div>
            <div aria-live="polite" className="h-7 text-lg font-black tracking-[0.5em]">
              {hotseatPinInput.padEnd(2, '·')}
            </div>
            {hotseatPinError && <div role="alert" className="text-[11px] font-black text-red-700">{hotseatPinError}</div>}
            <div className="grid grid-cols-3 gap-2">
              {['1', '2', '3', '4', '5', '6', '7', '8', '9', 'C', '0', '←'].map(key => (
                <button
                  key={key}
                  type="button"
                  onClick={() => key === '←' ? handleHotseatPinBackspace() : key === 'C' ? handleHotseatPinClear() : handleHotseatPinDigit(key)}
                  className="cursor-pointer py-3 bg-hud-ink text-hud-card font-black text-lg border-2 border-hud-border active:bg-hud-secondary"
                >
                  {key}
                </button>
              ))}
            </div>
            {hotseatPinPad.mode === 'set' ? (
              <div className="flex gap-2">
                <button type="button" onClick={handleHotseatPinSet} disabled={hotseatPinInput.length !== 2} className="flex-1 cursor-pointer py-2 bg-hud-ink text-hud-card font-black text-sm border-2 border-hud-border disabled:opacity-40">
                  SET PIN
                </button>
                <button type="button" onClick={handleHotseatPinSkip} className="flex-1 cursor-pointer py-2 bg-hud-slot text-hud-ink font-black text-sm border-2 border-hud-border">
                  SKIP — NO PIN
                </button>
              </div>
            ) : (
              <div className="flex gap-2">
                <button type="button" onClick={handleHotseatPinUnlock} disabled={hotseatPinInput.length !== 2} className="flex-1 cursor-pointer py-2 bg-hud-ink text-hud-card font-black text-sm border-2 border-hud-border disabled:opacity-40">
                  UNLOCK
                </button>
                <button type="button" onClick={handleHotseatPinCancel} className="flex-1 cursor-pointer py-2 bg-hud-slot text-hud-ink font-black text-sm border-2 border-hud-border">
                  CANCEL
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Modals */}
      <LatencyHarnessModal
        isOpen={latencyModalOpen}
        onClose={() => setLatencyModalOpen(false)}
        report={latencyReport}
        isConnected={networkManager.getIsConnected()}
        roomId={onlineRoomId}
        role={onlineRole}
        onRegisterHandler={(h) => { activeHandlerRef.current = h; }}
      />

      <SettingsModal
        theme={theme}
        onThemeChange={onThemeChange}
        isOpen={settingsModalOpen}
        onClose={() => {
          setSettingsModalOpen(false);
          setMenuControlsOnly(false);
        }}
        settings={settings}
        onUpdateSettings={menuControlsOnly ? handleMenuControlSettings : handleUpdateSettings}
        isOnlineGuest={!inLobby && (playMode === 'ONLINE_JOIN' || playMode === 'ONLINE_SPECTATOR')}
        onRegisterHandler={(h) => { activeHandlerRef.current = h; }}
        controlsOnly={menuControlsOnly}
        initialRow={menuControlsOnly ? 'CONTROLS' : undefined}
      />

      <InGameMenu
        isOpen={menuOpen && !inLobby && !inOnlineLobby && !localBridgeReadyPending && gameState.phase !== 'OVER' && !replayActive && hotseatPassTo === null && hotseatPinPad === null}
        onClose={() => setMenuOpen(false)}
        onOpenControls={handleOpenMenuControls}
        onQuit={handleReturnToLobby}
        quitLabel={campaignPlaytestLevel ? 'QUIT TO EDITOR' : 'QUIT GAME'}
        onRegisterHandler={(h) => { activeHandlerRef.current = h; }}
        onRegisterDisarm={(d) => { menuDisarmRef.current = d; }}
      />

      {!inLobby && !inOnlineLobby && !localBridgeReadyPending && !replayActive && !activeHitstop && fatalMoveSnakes.length === 0 && (
        <MatchEndModal
          theme={theme}
          gameState={gameState}
          playMode={playMode}
          confirmed={gameOverConfirmed}
          onConfirm={() => setGameOverConfirmed(true)}
          series={series}
          canReplay={matchHistory.length > 1}
          isSpectator={playMode === 'ONLINE_SPECTATOR'}
          onWatchReplay={() => {
            setReplayActive(true);
            setReplayIdx(0);
            setReplayPlaying(false);
          }}
          onRematch={handleRematch}
          onReturnToLobby={handleReturnToLobby}
          onReturnToEditor={campaignPlaytestLevel ? handleReturnToLobby : undefined}
          onExportReplay={handleExportReplay}
          onRegisterHandler={(h) => { activeHandlerRef.current = h; }}
          matchHistory={matchHistory}
          turnDecisions={turnDecisionsRef.current}
        />
      )}
    </main>
  );
};

export default App;
