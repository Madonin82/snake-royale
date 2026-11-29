import { GameSettings } from '../types/game';
import { DEFAULT_SETTINGS } from './engine';
import { getTheme, type ThemeId } from './themes';

export const SETTINGS_STORAGE_KEY = 'snake-royale-settings';

type StoredPreferences = Partial<GameSettings> & { theme?: unknown };

function readPreferences(storage?: Storage): StoredPreferences {
  try {
    const raw = (storage ?? globalThis.localStorage)?.getItem(SETTINGS_STORAGE_KEY);
    const parsed = raw && JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch {
    // Unavailable storage or a damaged record loads fresh-install defaults.
  }
  return {};
}

function writePreferences(preferences: StoredPreferences, storage?: Storage): void {
  try {
    (storage ?? globalThis.localStorage)?.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(preferences));
  } catch {
    // Private mode / quota errors
  }
}

export function getStoredTheme(storage?: Storage): ThemeId {
  return getTheme(readPreferences(storage).theme).id;
}

export function saveStoredTheme(theme: ThemeId, storage?: Storage): void {
  writePreferences({ ...readPreferences(storage), theme }, storage);
}

/**
 * Detects whether the current environment has a coarse pointer (touch device).
 * Safely handles SSR/testing environments where window or matchMedia is undefined.
 */
export function isTouchDevice(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  try {
    return window.matchMedia('(pointer: coarse)').matches;
  } catch {
    return false;
  }
}

/**
 * Returns gesture defaults based on the device type:
 * - Touch device: Swipe ON, Tap-to-path OFF, Tap-head lock ON, Drag ON, Long-press ON, Card-swipe ON
 * - Non-touch: Swipe ON, Tap-to-path ON, Tap-head lock ON, Drag ON, Long-press ON, Card-swipe ON
 */
export function getDeviceGestureDefaults(isTouch: boolean): Pick<
  GameSettings,
  | 'gestureSwipeEnabled'
  | 'gestureTapPathEnabled'
  | 'gestureTapHeadLockEnabled'
  | 'gestureDragEnabled'
  | 'gestureLongPressEnabled'
  | 'gestureCardSwipeEnabled'
> {
  return {
    gestureSwipeEnabled: true,
    gestureTapPathEnabled: !isTouch,
    gestureTapHeadLockEnabled: true,
    gestureDragEnabled: true,
    gestureLongPressEnabled: true,
    gestureCardSwipeEnabled: true,
  };
}

/**
 * Reads stored user settings from localStorage (if any), merged over DEFAULT_SETTINGS
 * and initial per-device gesture defaults for fresh installs.
 */
export function getStoredUserSettings(storage?: Storage): GameSettings {
  // Keep client colors out of match settings (including room and replay payloads).
  // Strip playtest overrides left by older editor mounts, while retaining settings
  // such as gridSize and aiStyle that are also legitimate solo preferences.
  const {
    theme: _theme,
    levelId: _levelId,
    levelName: _levelName,
    campaignAiStyles: _campaignAiStyles,
    campaignAiDifficulties: _campaignAiDifficulties,
    ...userSettings
  } = readPreferences(storage);
  return {
    ...DEFAULT_SETTINGS,
    ...getDeviceGestureDefaults(isTouchDevice()),
    ...userSettings,
  };
}

/**
 * Resolves active settings honoring the precedence:
 * campaign/level settings > stored user settings > DEFAULT_SETTINGS (with device defaults).
 */
export function resolveInitialSettings(
  initialCampaignSettings: GameSettings | null | undefined,
  storage?: Storage
): GameSettings {
  const userSettings = getStoredUserSettings(storage);
  if (!initialCampaignSettings) {
    return userSettings;
  }
  return {
    ...userSettings,
    ...initialCampaignSettings,
  };
}

/**
 * Saves current settings to localStorage.
 */
export function saveStoredUserSettings(
  settings: GameSettings,
  storage?: Storage,
): void {
  writePreferences({ ...settings, theme: getStoredTheme(storage) }, storage);
}

/**
 * Builds a full factory reset: exactly what a fresh install loads
 * (DEFAULT_SETTINGS overlaid with per-device gesture defaults), plus
 * explicit clears for the optional fields DEFAULT_SETTINGS does not
 * carry. Those fields (bot AI style, campaign AI maps, level id/name)
 * can only have arrived from a level-editor playtest or campaign
 * mount, so a merge-based reset must clear them — otherwise spreading
 * this over current settings would silently keep a leaked bot style
 * or level behind. Callers apply it with onUpdateSettings, which
 * merges it over current settings and persists it via the save
 * effect; JSON drops the undefined-valued keys on save.
 */
export function buildResetSettings(): GameSettings {
  return {
    ...DEFAULT_SETTINGS,
    ...getDeviceGestureDefaults(isTouchDevice()),
    aiStyle: undefined,
    campaignAiStyles: undefined,
    campaignAiDifficulties: undefined,
    levelId: undefined,
    levelName: undefined,
  };
}
