import React, { useState, useEffect, useCallback, useRef } from 'react';
import { GameSettings } from '../types/game';
import { buildResetSettings } from '../game/settingsStorage';
import { THEMES, THEME_IDS, type GraphicsTheme, type ThemeId } from '../game/themes';
import { soundEngine } from '../audio/soundEngine';
import { GamepadMenuAction } from '../game/gamepad';
import { validateEmailAuthForm } from '../game/authValidation';
import { ADMIN_UIDS, auth, signOutToAnonymous, rtdb } from '../firebase';
import {
  createUserWithEmailAndPassword,
  EmailAuthProvider,
  GoogleAuthProvider,
  linkWithCredential,
  onAuthStateChanged,
  signInWithEmailAndPassword,
  signInWithPopup,
  User,
} from 'firebase/auth';
import { Settings, Volume2, VolumeX, X, Grid, Gauge, Tv, Trash2, Mail } from 'lucide-react';
import { onValue, ref, remove } from 'firebase/database';

export type SettingsRow =
  | 'STYLE'
  | 'TURNS'
  | 'SHRINK'
  | 'SHRINK_EVERY'
  | 'GRID'
  | 'TICKS'
  | 'THINK_TIME'
  | 'SOUND'
  | 'CRT'
  | 'THEME'
  | 'RESET'
  | 'CONTROLS'
  | 'ACCOUNT'
  | 'ADMIN'
  | 'CLOSE';

const CONTROL_GESTURE_TOGGLES = [
  { key: 'gestureSwipeEnabled', label: 'Swipe' },
  { key: 'gestureCardSwipeEnabled', label: 'Card-Swipe' },
  { key: 'gestureTapPathEnabled', label: 'Tap-to-Path' },
  { key: 'gestureTapHeadLockEnabled', label: 'Tap-Head Lock' },
  { key: 'gestureDragEnabled', label: 'Drag' },
  { key: 'gestureLongPressEnabled', label: 'Long-Press' },
] as const;

interface SettingsModalProps {
  isOpen: boolean;
  onClose: () => void;
  settings: GameSettings;
  theme: GraphicsTheme;
  onThemeChange: (id: ThemeId) => void;
  onUpdateSettings: (newSettings: Partial<GameSettings>) => void;
  isOnlineGuest?: boolean;
  onRegisterHandler?: (handler: ((action: GamepadMenuAction) => void) | null) => void;
  initialRow?: SettingsRow;
  controlsOnly?: boolean;
}

export const SettingsModal: React.FC<SettingsModalProps> = ({
  isOpen,
  onClose,
  settings,
  theme,
  onThemeChange,
  onUpdateSettings,
  isOnlineGuest = false,
  onRegisterHandler,
  initialRow,
  controlsOnly = false,
}) => {
  const [focusIndex, setFocusIndex] = useState<number>(0);
  const [controlSubFocus, setControlSubFocus] = useState<number>(0);
  const prevIsOpenRef = useRef<boolean>(false);
  const [signedInUser, setSignedInUser] = useState<User | null>(auth.currentUser);
  const isGoogleSignedIn = Boolean(signedInUser && !signedInUser.isAnonymous);
  const [adminRooms, setAdminRooms] = useState<Array<{
    id: string;
    status: string;
    playerCount: number;
    createdAt: number;
    lastActive: number;
  }>>([]);
  const [confirmDeleteRoomId, setConfirmDeleteRoomId] = useState<string | null>(null);
  const [authBusy, setAuthBusy] = useState<boolean>(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [showEmailAuth, setShowEmailAuth] = useState<boolean>(false);
  const [emailAuthMode, setEmailAuthMode] = useState<'SIGN_IN' | 'SIGN_UP'>('SIGN_IN');
  const [emailInput, setEmailInput] = useState<string>('');
  const [passwordInput, setPasswordInput] = useState<string>('');
  const [confirmPasswordInput, setConfirmPasswordInput] = useState<string>('');

  useEffect(() => {
    if (!signedInUser || !ADMIN_UIDS.includes(signedInUser.uid)) return;
    const roomsRef = ref(rtdb, 'rooms');
    const unsubscribe = onValue(roomsRef, (snapshot) => {
      const val = snapshot.val() || {};
      const list = Object.entries(val).map(([id, rData]: [string, any]) => {
        const hasP1 = !!rData?.hasP1;
        const hasP2 = !!rData?.hasP2;
        const specs = rData?.spectators ? Object.keys(rData.spectators).length : 0;
        const playerCount = (hasP1 ? 1 : 0) + (hasP2 ? 1 : 0) + specs;
        const status = rData?.status || 'lobby';
        const createdAt = Number(rData?.createdAt) || 0;
        const lastActive = Number(rData?.lastActive) || createdAt || Date.now();
        return { id, status, playerCount, createdAt, lastActive };
      });
      list.sort((a, b) => (a.createdAt || a.lastActive) - (b.createdAt || b.lastActive));
      setAdminRooms(list);
    }, (err) => {
      console.error('Failed to load admin rooms:', err);
    });
    return () => unsubscribe();
  }, [signedInUser]);

  const handleDeleteRoom = async (roomId: string) => {
    try {
      soundEngine.playMenuSelect();
      await remove(ref(rtdb, `rooms/${roomId}`));
      await remove(ref(rtdb, `bridgeSecrets/${roomId}`)).catch(() => {});
      setConfirmDeleteRoomId(null);
    } catch (err) {
      console.error('Failed to delete room:', err);
    }
  };

  const baseRows: SettingsRow[] = controlsOnly
    ? ['CONTROLS', 'CLOSE']
    : isOnlineGuest
    ? ['SOUND', 'CRT', 'THEME', 'CONTROLS', 'ACCOUNT', 'CLOSE']
    : settings.turnBased
    ? ['STYLE', 'TURNS', 'SHRINK', 'SHRINK_EVERY', 'GRID', 'THINK_TIME', 'SOUND', 'CRT', 'THEME', 'RESET', 'CONTROLS', 'ACCOUNT', 'CLOSE']
    : ['STYLE', 'GRID', 'TICKS', 'SOUND', 'CRT', 'THEME', 'RESET', 'CONTROLS', 'ACCOUNT', 'CLOSE'];

  const rows: SettingsRow[] = controlsOnly
    ? baseRows
    : (signedInUser && ADMIN_UIDS.includes(signedInUser.uid))
    ? [...baseRows.slice(0, -1), 'ADMIN', 'CLOSE']
    : baseRows;

  const currentRow = rows[focusIndex] || rows[0];

  useEffect(() => {
    if (isOpen && !prevIsOpenRef.current) {
      const targetIndex = initialRow ? rows.indexOf(initialRow) : 0;
      setFocusIndex(targetIndex >= 0 ? targetIndex : 0);
      setControlSubFocus(0);
    }
    prevIsOpenRef.current = isOpen;
  }, [isOpen, initialRow, rows]);

  useEffect(() => {
    if (!isOpen) return;
    return onAuthStateChanged(auth, setSignedInUser, (error) => {
      setAuthError(`Authentication state failed: ${error.message}`);
    });
  }, [isOpen]);

  const handleGoogleSignIn = useCallback(async () => {
    setAuthBusy(true);
    setAuthError(null);
    try {
      await signInWithPopup(auth, new GoogleAuthProvider());
      setShowEmailAuth(false);
    } catch (error) {
      const code = typeof error === 'object' && error !== null && 'code' in error
        ? String(error.code)
        : '';
      if (code !== 'auth/popup-closed-by-user' && code !== 'auth/cancelled-popup-request') {
        const message = error instanceof Error ? error.message : String(error);
        setAuthError(`Google sign-in failed: ${message}`);
      }
    } finally {
      setAuthBusy(false);
    }
  }, []);

  const handleEmailAuthSubmit = useCallback(async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    setAuthError(null);

    const validation = validateEmailAuthForm({
      mode: emailAuthMode,
      email: emailInput,
      password: passwordInput,
      confirmPassword: confirmPasswordInput,
    });
    if (!validation.valid) {
      setAuthError(validation.error);
      soundEngine.playDenied();
      return;
    }

    setAuthBusy(true);
    try {
      if (emailAuthMode === 'SIGN_IN') {
        await signInWithEmailAndPassword(auth, validation.trimmedEmail, passwordInput);
      } else {
        if (auth.currentUser && auth.currentUser.isAnonymous) {
          try {
            const credential = EmailAuthProvider.credential(validation.trimmedEmail, passwordInput);
            await linkWithCredential(auth.currentUser, credential);
          } catch (linkError) {
            const linkCode = typeof linkError === 'object' && linkError !== null && 'code' in linkError
              ? String(linkError.code)
              : '';
            if (linkCode === 'auth/credential-already-in-use' || linkCode === 'auth/email-already-in-use') {
              throw linkError;
            }
            await createUserWithEmailAndPassword(auth, validation.trimmedEmail, passwordInput);
          }
        } else {
          await createUserWithEmailAndPassword(auth, validation.trimmedEmail, passwordInput);
        }
      }
      soundEngine.playMenuSelect();
      setEmailInput('');
      setPasswordInput('');
      setConfirmPasswordInput('');
      setShowEmailAuth(false);
    } catch (error) {
      const code = typeof error === 'object' && error !== null && 'code' in error
        ? String(error.code)
        : '';
      let friendlyMessage = error instanceof Error ? error.message : String(error);
      if (code === 'auth/invalid-credential' || code === 'auth/wrong-password' || code === 'auth/user-not-found') {
        friendlyMessage = 'Invalid email or password.';
      } else if (code === 'auth/email-already-in-use' || code === 'auth/credential-already-in-use') {
        friendlyMessage = 'An account with this email already exists. Try signing in instead.';
      } else if (code === 'auth/weak-password') {
        friendlyMessage = 'Password is too weak (must be at least 6 characters).';
      } else if (code === 'auth/invalid-email') {
        friendlyMessage = 'Invalid email address format.';
      } else if (code === 'auth/operation-not-allowed') {
        friendlyMessage = 'Email/Password sign-in is not enabled in the Firebase Console yet.';
      }
      setAuthError(
        `${emailAuthMode === 'SIGN_UP' ? 'Sign-up' : 'Sign-in'} failed: ${friendlyMessage}`,
      );
      soundEngine.playDenied();
    } finally {
      setAuthBusy(false);
    }
  }, [emailAuthMode, emailInput, passwordInput, confirmPasswordInput]);

  const handleSignOut = useCallback(async () => {
    setAuthBusy(true);
    setAuthError(null);
    try {
      await signOutToAnonymous();
      setShowEmailAuth(false);
      setPasswordInput('');
      setConfirmPasswordInput('');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setAuthError(`Sign out failed: ${message}`);
    } finally {
      setAuthBusy(false);
    }
  }, []);

  // Two-step factory reset: first activation arms, second confirms.
  // Armed state clears if the modal closes or focus moves elsewhere,
  // so a stray confirm press cannot wipe settings by accident.
  const [resetArmed, setResetArmed] = useState(false);

  const handleResetDefaults = useCallback(() => {
    const next = buildResetSettings();
    soundEngine.setEnabled(next.soundEnabled);
    onUpdateSettings(next);
    onThemeChange('warm-cream');
    setResetArmed(false);
  }, [onUpdateSettings, onThemeChange]);

  useEffect(() => {
    if (!isOpen) setResetArmed(false);
  }, [isOpen]);

  useEffect(() => {
    if (currentRow !== 'RESET') setResetArmed(false);
  }, [currentRow]);

  useEffect(() => {
    if (!isOpen) return;

    const handleAction = (action: GamepadMenuAction) => {
      if (action === 'CANCEL' || action === 'START') {
        soundEngine.playMenuBack();
        onClose();
        return;
      }

      if (action === 'UP') {
        soundEngine.playMenuMove();
        setFocusIndex((prev) => (prev > 0 ? prev - 1 : rows.length - 1));
        return;
      }

      if (action === 'DOWN') {
        soundEngine.playMenuMove();
        setFocusIndex((prev) => (prev < rows.length - 1 ? prev + 1 : 0));
        return;
      }

      if (currentRow === 'THEME' && (action === 'LEFT' || action === 'RIGHT' || action === 'CONFIRM')) {
        const step = action === 'LEFT' ? -1 : 1;
        const index = (THEME_IDS.indexOf(theme.id) + step + THEME_IDS.length) % THEME_IDS.length;
        soundEngine.playMenuSelect();
        onThemeChange(THEME_IDS[index]);
        return;
      }

      if (action === 'CONFIRM') {
        soundEngine.playMenuSelect();
        switch (currentRow) {
          case 'STYLE':
            if (!isOnlineGuest) onUpdateSettings({ turnBased: !settings.turnBased });
            break;
          case 'TURNS': {
            if (!isOnlineGuest) {
              const turnOpts = [60, 90, 120];
              const next = turnOpts[(turnOpts.indexOf(settings.raceTurns) + 1) % turnOpts.length];
              onUpdateSettings({ raceTurns: next });
            }
            break;
          }
          case 'SHRINK': {
            if (!isOnlineGuest) {
              onUpdateSettings({ shrinkEnabled: !(settings.shrinkEnabled ?? true) });
            }
            break;
          }
          case 'SHRINK_EVERY': {
            if (!isOnlineGuest) {
              const shrinkOpts = [1, 2, 4, 6, 8, 12];
              const next = shrinkOpts[(shrinkOpts.indexOf(settings.shrinkEveryTurns) + 1) % shrinkOpts.length];
              onUpdateSettings({ shrinkEveryTurns: next });
            }
            break;
          }
          case 'GRID': {
            if (!isOnlineGuest) {
              const gridOpts = [8, 12, 16];
              const next = gridOpts[(gridOpts.indexOf(settings.gridSize) + 1) % gridOpts.length];
              onUpdateSettings({ gridSize: next });
            }
            break;
          }
          case 'TICKS': {
            if (!isOnlineGuest) {
              const tickOpts = [4, 5, 6, 8];
              const next = tickOpts[(tickOpts.indexOf(settings.tickRate) + 1) % tickOpts.length];
              onUpdateSettings({ tickRate: next });
            }
            break;
          }
          case 'THINK_TIME': {
            if (!isOnlineGuest) {
              const thinkTimeOpts = [null, 5, 10, 15] as const;
              const index = thinkTimeOpts.findIndex(value => value === settings.thinkTimeSeconds);
              onUpdateSettings({ thinkTimeSeconds: thinkTimeOpts[(index + 1) % thinkTimeOpts.length] });
            }
            break;
          }
          case 'SOUND': {
            const next = !settings.soundEnabled;
            soundEngine.setEnabled(next);
            onUpdateSettings({ soundEnabled: next });
            break;
          }
          case 'CRT':
            onUpdateSettings({ crtFilterEnabled: !settings.crtFilterEnabled });
            break;
          case 'RESET':
            if (!isOnlineGuest) {
              if (resetArmed) handleResetDefaults();
              else setResetArmed(true);
            }
            break;
          case 'CONTROLS': {
            const toggle = CONTROL_GESTURE_TOGGLES[controlSubFocus];
            if (toggle) {
              const enabled = (settings as any)[toggle.key] !== false;
              onUpdateSettings({ [toggle.key]: !enabled });
            }
            break;
          }
          case 'ACCOUNT':
            if (!authBusy) {
              if (isGoogleSignedIn) void handleSignOut();
              else void handleGoogleSignIn();
            }
            break;
          case 'CLOSE':
            onClose();
            break;
        }
        return;
      }

      if (action === 'LEFT' || action === 'RIGHT') {
        if (currentRow === 'CONTROLS') {
          soundEngine.playMenuMove();
          const dir = action === 'RIGHT' ? 1 : -1;
          setControlSubFocus((prev) => {
            const next = prev + dir;
            if (next < 0) return CONTROL_GESTURE_TOGGLES.length - 1;
            if (next >= CONTROL_GESTURE_TOGGLES.length) return 0;
            return next;
          });
          return;
        }
        soundEngine.playMenuSelect();
        const dir = action === 'RIGHT' ? 1 : -1;
        switch (currentRow) {
          case 'STYLE':
            if (!isOnlineGuest) onUpdateSettings({ turnBased: !settings.turnBased });
            break;
          case 'TURNS': {
            if (!isOnlineGuest) {
              const turnOpts = [60, 90, 120];
              let idx = turnOpts.indexOf(settings.raceTurns) + dir;
              if (idx < 0) idx = turnOpts.length - 1;
              if (idx >= turnOpts.length) idx = 0;
              onUpdateSettings({ raceTurns: turnOpts[idx] });
            }
            break;
          }
          case 'SHRINK': {
            if (!isOnlineGuest) {
              onUpdateSettings({ shrinkEnabled: !(settings.shrinkEnabled ?? true) });
            }
            break;
          }
          case 'SHRINK_EVERY': {
            if (!isOnlineGuest) {
              const shrinkOpts = [1, 2, 4, 6, 8, 12];
              let idx = shrinkOpts.indexOf(settings.shrinkEveryTurns) + dir;
              if (idx < 0) idx = shrinkOpts.length - 1;
              if (idx >= shrinkOpts.length) idx = 0;
              onUpdateSettings({ shrinkEveryTurns: shrinkOpts[idx] });
            }
            break;
          }
          case 'GRID': {
            if (!isOnlineGuest) {
              const gridOpts = [8, 12, 16];
              let idx = gridOpts.indexOf(settings.gridSize) + dir;
              if (idx < 0) idx = gridOpts.length - 1;
              if (idx >= gridOpts.length) idx = 0;
              onUpdateSettings({ gridSize: gridOpts[idx] });
            }
            break;
          }
          case 'TICKS': {
            if (!isOnlineGuest) {
              const tickOpts = [4, 5, 6, 8];
              let idx = tickOpts.indexOf(settings.tickRate) + dir;
              if (idx < 0) idx = tickOpts.length - 1;
              if (idx >= tickOpts.length) idx = 0;
              onUpdateSettings({ tickRate: tickOpts[idx] });
            }
            break;
          }
          case 'THINK_TIME': {
            if (!isOnlineGuest) {
              const thinkTimeOpts = [null, 5, 10, 15] as const;
              let idx = thinkTimeOpts.findIndex(value => value === settings.thinkTimeSeconds) + dir;
              if (idx < 0) idx = thinkTimeOpts.length - 1;
              if (idx >= thinkTimeOpts.length) idx = 0;
              onUpdateSettings({ thinkTimeSeconds: thinkTimeOpts[idx] });
            }
            break;
          }
          case 'SOUND': {
            const next = !settings.soundEnabled;
            soundEngine.setEnabled(next);
            onUpdateSettings({ soundEnabled: next });
            break;
          }
          case 'CRT':
            onUpdateSettings({ crtFilterEnabled: !settings.crtFilterEnabled });
            break;
          case 'RESET':
            if (!isOnlineGuest && !resetArmed) setResetArmed(true);
            break;
          case 'CLOSE':
            break;
        }
      }
    };

    onRegisterHandler?.(handleAction);
    return () => {
      onRegisterHandler?.(null);
    };
  }, [
    isOpen,
    currentRow,
    settings,
    rows.length,
    onUpdateSettings,
    theme.id,
    onThemeChange,
    onClose,
    onRegisterHandler,
    isOnlineGuest,
    authBusy,
    isGoogleSignedIn,
    handleSignOut,
    handleGoogleSignIn,
    resetArmed,
    handleResetDefaults,
    controlSubFocus,
  ]);

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-2 sm:p-4 bg-black/75 backdrop-blur-xs font-mono select-none">
      <div className="mobile-scroll-panel w-full max-w-sm max-h-[96dvh] bg-hud-card border-4 border-hud-border shadow-[6px_6px_0px_var(--hud-ink)] text-hud-ink p-3 flex flex-col justify-between gap-2 overflow-hidden">
        {/* Header */}
        <div className="flex items-center justify-between border-b-2 border-hud-border pb-1.5 shrink-0">
          <div className="flex items-center gap-2 font-black text-sm uppercase">
            <Settings className="w-4 h-4" />
            <span>GAME SETTINGS</span>
          </div>
          <button
            onClick={() => {
              soundEngine.playMenuBack();
              onClose();
            }}
            className="p-1 hover:bg-hud-ink hover:text-hud-card border border-hud-border cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Guest Adopted Rules Info Banner */}
        {!controlsOnly && isOnlineGuest && (
          <div className="bg-hud-ink text-hud-card p-1.5 border border-hud-border text-[10px] font-bold text-center flex flex-col gap-0.5 shrink-0">
            <div className="font-black">👑 ADOPTED HOST MATCH RULES:</div>
            <div>
              {settings.gridSize}×{settings.gridSize} Arena • {settings.turnBased ? `Turn-Based (${settings.raceTurns} Turns, Think Time: ${settings.thinkTimeSeconds === null ? 'Infinite' : `${settings.thinkTimeSeconds}s`})` : `Real-Time (${settings.tickRate} TPS)`}
            </div>
            <div className="text-[9px] opacity-80 italic">
              Sound, CRT and theme are personal settings.
            </div>
          </div>
        )}

        {/* Options */}
        <div className="flex flex-col gap-1.5 text-xs font-bold flex-1 justify-between min-h-0 overflow-y-auto pr-0.5">
          {/* Play Style */}
          {!controlsOnly && !isOnlineGuest && (
            <div
              className={`flex flex-col gap-1 p-1.5 border transition-all ${
                currentRow === 'STYLE'
                  ? 'bg-hud-slot border-hud-border ring-2 ring-hud-ink'
                  : 'border-transparent'
              }`}
              onClick={() => setFocusIndex(rows.indexOf('STYLE'))}
            >
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-1 opacity-90">
                  {currentRow === 'STYLE' && <span className="animate-pulse">►</span>}
                  <Gauge className="w-3.5 h-3.5" />
                  <span>PLAY STYLE:</span>
                </div>
                {currentRow === 'STYLE' && (
                  <span className="text-[9px] bg-hud-ink text-hud-card px-1 font-bold">[◄ ►] TOGGLE</span>
                )}
              </div>
              <div className="grid grid-cols-2 gap-1">
                <button
                  onClick={() => onUpdateSettings({ turnBased: true })}
                  className={`py-1.5 border border-hud-border font-black cursor-pointer ${
                    settings.turnBased
                      ? 'bg-hud-ink text-hud-card'
                      : 'bg-hud-slot hover:bg-hud-card'
                  }`}
                >
                  TURN-BASED ★
                </button>
                <button
                  onClick={() => onUpdateSettings({ turnBased: false })}
                  className={`py-1.5 border border-hud-border font-black cursor-pointer ${
                    !settings.turnBased
                      ? 'bg-hud-ink text-hud-card'
                      : 'bg-hud-slot hover:bg-hud-card'
                  }`}
                >
                  REAL-TIME
                </button>
              </div>
            </div>
          )}

          {/* Race length in turns (turn-based only) */}
          {!controlsOnly && !isOnlineGuest && settings.turnBased && (
            <div
              className={`flex flex-col gap-1 p-1.5 border transition-all ${
                currentRow === 'TURNS'
                  ? 'bg-hud-slot border-hud-border ring-2 ring-hud-ink'
                  : 'border-transparent'
              }`}
              onClick={() => setFocusIndex(rows.indexOf('TURNS'))}
            >
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-1 opacity-90">
                  {currentRow === 'TURNS' && <span className="animate-pulse">►</span>}
                  <Grid className="w-3.5 h-3.5" />
                  <span>RACE LENGTH (TURNS):</span>
                </div>
                {currentRow === 'TURNS' && (
                  <span className="text-[9px] bg-hud-ink text-hud-card px-1 font-bold">[◄ ►] CYCLE</span>
                )}
              </div>
              <div className="grid grid-cols-3 gap-1">
                {[60, 90, 120].map((turns) => (
                  <button
                    key={turns}
                    onClick={() => onUpdateSettings({ raceTurns: turns })}
                    className={`py-1 border border-hud-border font-black cursor-pointer ${
                      settings.raceTurns === turns
                        ? 'bg-hud-ink text-hud-card'
                        : 'bg-hud-slot hover:bg-hud-card'
                    }`}
                  >
                    {turns} {turns === 90 ? '★' : ''}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Shrink phase on/off (turn-based only) */}
          {!controlsOnly && !isOnlineGuest && settings.turnBased && (
            <div
              className={`flex flex-col gap-1 p-1.5 border transition-all ${
                currentRow === 'SHRINK'
                  ? 'bg-hud-slot border-hud-border ring-2 ring-hud-ink'
                  : 'border-transparent'
              }`}
              onClick={() => setFocusIndex(rows.indexOf('SHRINK'))}
            >
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-1 opacity-90">
                  {currentRow === 'SHRINK' && <span className="animate-pulse">►</span>}
                  <Grid className="w-3.5 h-3.5" />
                  <span>SHRINK PHASE:</span>
                </div>
                {currentRow === 'SHRINK' && (
                  <span className="text-[9px] bg-hud-ink text-hud-card px-1 font-bold">[◄ ►] TOGGLE</span>
                )}
              </div>
              <div className="grid grid-cols-2 gap-1">
                <button
                  onClick={() => onUpdateSettings({ shrinkEnabled: true })}
                  className={`py-1 border border-hud-border font-black cursor-pointer ${
                    (settings.shrinkEnabled ?? true)
                      ? 'bg-hud-ink text-hud-card'
                      : 'bg-hud-slot hover:bg-hud-card'
                  }`}
                >
                  ON ★
                </button>
                <button
                  onClick={() => onUpdateSettings({ shrinkEnabled: false })}
                  className={`py-1 border border-hud-border font-black cursor-pointer ${
                    !(settings.shrinkEnabled ?? true)
                      ? 'bg-hud-ink text-hud-card'
                      : 'bg-hud-slot hover:bg-hud-card'
                  }`}
                >
                  OFF
                </button>
              </div>
            </div>
          )}

          {/* Ring closes every N turns (turn-based only) */}
          {!controlsOnly && !isOnlineGuest && settings.turnBased && (
            <div
              className={`flex flex-col gap-1 p-1.5 border transition-all ${
                currentRow === 'SHRINK_EVERY'
                  ? 'bg-hud-slot border-hud-border ring-2 ring-hud-ink'
                  : 'border-transparent'
              }`}
              onClick={() => setFocusIndex(rows.indexOf('SHRINK_EVERY'))}
            >
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-1 opacity-90">
                  {currentRow === 'SHRINK_EVERY' && <span className="animate-pulse">►</span>}
                  <Grid className="w-3.5 h-3.5" />
                  <span>RING CLOSES EVERY (TURNS):</span>
                </div>
                {currentRow === 'SHRINK_EVERY' && (
                  <span className="text-[9px] bg-hud-ink text-hud-card px-1 font-bold">[◄ ►] CYCLE</span>
                )}
              </div>
              <div className="grid grid-cols-6 gap-1">
                {[1, 2, 4, 6, 8, 12].map((turns) => (
                  <button
                    key={turns}
                    onClick={() => onUpdateSettings({ shrinkEveryTurns: turns })}
                    className={`py-1 border border-hud-border font-black cursor-pointer ${
                      settings.shrinkEveryTurns === turns
                        ? 'bg-hud-ink text-hud-card'
                        : 'bg-hud-slot hover:bg-hud-card'
                    }`}
                  >
                    {turns} {turns === 8 ? '★' : ''}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Grid Size */}
          {!controlsOnly && !isOnlineGuest && (
            <div
              className={`flex flex-col gap-1 p-1.5 border transition-all ${
                currentRow === 'GRID'
                  ? 'bg-hud-slot border-hud-border ring-2 ring-hud-ink'
                  : 'border-transparent'
              }`}
              onClick={() => setFocusIndex(rows.indexOf('GRID'))}
            >
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-1 opacity-90">
                  {currentRow === 'GRID' && <span className="animate-pulse">►</span>}
                  <Grid className="w-3.5 h-3.5" />
                  <span>ARENA GRID SIZE:</span>
                </div>
                {currentRow === 'GRID' && (
                  <span className="text-[9px] bg-hud-ink text-hud-card px-1 font-bold">[◄ ►] CYCLE</span>
                )}
              </div>
              <div className="grid grid-cols-3 gap-1">
                {[8, 12, 16].map((size) => (
                  <button
                    key={size}
                    onClick={() => onUpdateSettings({ gridSize: size })}
                    className={`py-1 border border-hud-border font-black cursor-pointer ${
                      settings.gridSize === size
                        ? 'bg-hud-ink text-hud-card'
                        : 'bg-hud-slot hover:bg-hud-card'
                    }`}
                  >
                    {size}×{size} {size === 8 ? '(v1)' : ''}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Tick Rate Speed (real-time only) */}
          {!controlsOnly && !isOnlineGuest && !settings.turnBased && (
            <div
              className={`flex flex-col gap-1 p-1.5 border transition-all ${
                currentRow === 'TICKS'
                  ? 'bg-hud-slot border-hud-border ring-2 ring-hud-ink'
                  : 'border-transparent'
              }`}
              onClick={() => setFocusIndex(rows.indexOf('TICKS'))}
            >
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-1 opacity-90">
                  {currentRow === 'TICKS' && <span className="animate-pulse">►</span>}
                  <Gauge className="w-3.5 h-3.5" />
                  <span>GAME SPEED (TPS):</span>
                </div>
                {currentRow === 'TICKS' && (
                  <span className="text-[9px] bg-hud-ink text-hud-card px-1 font-bold">[◄ ►] CYCLE</span>
                )}
              </div>
              <div className="grid grid-cols-4 gap-1">
                {[4, 5, 6, 8].map((tps) => (
                  <button
                    key={tps}
                    onClick={() => onUpdateSettings({ tickRate: tps })}
                    className={`py-1 border border-hud-border font-black cursor-pointer ${
                      settings.tickRate === tps
                        ? 'bg-hud-ink text-hud-card'
                        : 'bg-hud-slot hover:bg-hud-card'
                    }`}
                  >
                    {tps} tps
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Per-turn planning limit */}
          {!controlsOnly && !isOnlineGuest && settings.turnBased && (
            <div
              className={`flex flex-col gap-1 p-1.5 border transition-all ${
                currentRow === 'THINK_TIME'
                  ? 'bg-hud-slot border-hud-border ring-2 ring-hud-ink'
                  : 'border-transparent'
              }`}
              onClick={() => setFocusIndex(rows.indexOf('THINK_TIME'))}
            >
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-1 opacity-90">
                  {currentRow === 'THINK_TIME' && <span className="animate-pulse">►</span>}
                  <Gauge className="w-3.5 h-3.5" />
                  <span>THINK TIME:</span>
                </div>
                {currentRow === 'THINK_TIME' && (
                  <span className="text-[9px] bg-hud-ink text-hud-card px-1 font-bold">[◄ ►] CYCLE</span>
                )}
              </div>
              <div className="grid grid-cols-4 gap-1">
                {([
                  { value: null, label: 'Infinite' },
                  { value: 5, label: '5s' },
                  { value: 10, label: '10s' },
                  { value: 15, label: '15s' },
                ] as const).map((option) => (
                  <button
                    key={option.label}
                    onClick={() => onUpdateSettings({ thinkTimeSeconds: option.value })}
                    className={`py-1 border border-hud-border font-black cursor-pointer ${
                      settings.thinkTimeSeconds === option.value
                        ? 'bg-hud-ink text-hud-card'
                        : 'bg-hud-slot hover:bg-hud-card'
                    }`}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Sound Toggle */}
          {!controlsOnly && (
          <div
            className={`flex items-center justify-between p-2 border transition-all ${
              currentRow === 'SOUND'
                ? 'bg-hud-slot border-hud-border ring-2 ring-hud-ink'
                : 'bg-hud-slot border-hud-border'
            }`}
            onClick={() => setFocusIndex(rows.indexOf('SOUND'))}
          >
            <div className="flex items-center gap-2">
              {currentRow === 'SOUND' && <span className="animate-pulse">►</span>}
              {settings.soundEnabled ? <Volume2 className="w-4 h-4" /> : <VolumeX className="w-4 h-4" />}
              <span>8-BIT SOUND EFFECTS</span>
            </div>
            <button
              onClick={() => {
                const next = !settings.soundEnabled;
                soundEngine.setEnabled(next);
                onUpdateSettings({ soundEnabled: next });
              }}
              className={`px-3 py-1 border border-hud-border font-black cursor-pointer ${
                settings.soundEnabled ? 'bg-hud-ink text-hud-card' : 'bg-hud-card'
              }`}
            >
              {settings.soundEnabled ? 'ON' : 'OFF'}
            </button>
          </div>
          )}

          {/* CRT Scanline Filter Toggle */}
          {!controlsOnly && (
          <div
            className={`flex items-center justify-between p-2 border transition-all ${
              currentRow === 'CRT'
                ? 'bg-hud-slot border-hud-border ring-2 ring-hud-ink'
                : 'bg-hud-slot border-hud-border'
            }`}
            onClick={() => setFocusIndex(rows.indexOf('CRT'))}
          >
            <div className="flex items-center gap-2">
              {currentRow === 'CRT' && <span className="animate-pulse">►</span>}
              <Tv className="w-4 h-4" />
              <span>CRT SCANLINES</span>
            </div>
            <button
              onClick={() => onUpdateSettings({ crtFilterEnabled: !settings.crtFilterEnabled })}
              className={`px-3 py-1 border border-hud-border font-black cursor-pointer ${
                settings.crtFilterEnabled ? 'bg-hud-ink text-hud-card' : 'bg-hud-card'
              }`}
            >
              {settings.crtFilterEnabled ? 'ON' : 'OFF'}
            </button>
          </div>
          )}

          {!controlsOnly && (
            <fieldset
              className={`min-w-0 p-2 border border-hud-border bg-hud-slot ${currentRow === 'THEME' ? 'ring-2 ring-hud-ink' : ''}`}
              onFocus={() => setFocusIndex(rows.indexOf('THEME'))}
              onClick={() => setFocusIndex(rows.indexOf('THEME'))}
            >
              <legend className="px-1 font-black">THEME</legend>
              <div className="grid grid-cols-2 gap-1">
                {THEME_IDS.map(id => {
                  const option = THEMES[id];
                  const selected = theme.id === id;
                  return (
                    <button
                      key={id}
                      type="button"
                      aria-pressed={selected}
                      onClick={() => onThemeChange(id)}
                      className="min-h-[44px] min-w-[44px] cursor-pointer border-2 px-2 flex items-center gap-2 font-bold focus-visible:outline-2 focus-visible:outline-offset-1"
                      style={{
                        backgroundColor: option.board.background,
                        color: option.hud.ink,
                        borderColor: option.board.frame,
                        boxShadow: selected ? `inset 0 0 0 2px ${option.board.frame}` : undefined,
                      }}
                    >
                      <span aria-hidden="true" className="grid grid-cols-2 shrink-0">
                        {option.players.map(player => (
                          <span key={player.body} className="size-2" style={{ backgroundColor: player.body }} />
                        ))}
                      </span>
                      <span className="min-w-0 text-left leading-tight">
                        <span className="block truncate">{option.label}</span>
                        <span className="block truncate text-[9px] font-normal opacity-75">{option.subtitle}</span>
                      </span>
                      {selected && <span aria-hidden="true" className="ml-auto">✓</span>}
                    </button>
                  );
                })}
              </div>
            </fieldset>
          )}

          {/* Restore all settings to defaults (two-step: arm, then confirm) */}
          {!controlsOnly && !isOnlineGuest && (
            <div
              className={`flex flex-col gap-1 p-2 border transition-all ${
                currentRow === 'RESET'
                  ? 'bg-hud-slot border-hud-border ring-2 ring-hud-ink'
                  : 'bg-hud-slot border-hud-border'
              }`}
              onClick={() => setFocusIndex(rows.indexOf('RESET'))}
            >
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  {currentRow === 'RESET' && <span className="animate-pulse">►</span>}
                  <span>RESTORE DEFAULTS</span>
                </div>
                {currentRow === 'RESET' && (
                  <span className="text-[9px] bg-hud-ink text-hud-card px-1 font-bold">
                    {resetArmed ? '[A] CONFIRM RESET' : '[A] ARM'}
                  </span>
                )}
              </div>
              {resetArmed && (
                <div className="text-[10px] font-bold text-hud-ink">
                  Resets EVERY setting (match rules, bot, sound, display) to defaults. Press again to confirm.
                </div>
              )}
              <button
                onClick={() => {
                  if (resetArmed) handleResetDefaults();
                  else setResetArmed(true);
                }}
                className={`py-1.5 border border-hud-border font-black cursor-pointer ${
                  resetArmed ? 'bg-hud-ink text-hud-card' : 'bg-hud-card hover:bg-hud-slot'
                }`}
              >
                {resetArmed ? 'YES, RESET ALL' : 'RESTORE DEFAULTS'}
              </button>
            </div>
          )}

          {/* Controls Gestures Section */}
          <div
            className={`flex flex-col gap-1.5 p-2 border transition-all ${
              currentRow === 'CONTROLS'
                ? 'bg-hud-slot border-hud-border ring-2 ring-hud-ink'
                : 'bg-hud-slot border-hud-border'
            }`}
            onClick={() => setFocusIndex(rows.indexOf('CONTROLS'))}
          >
            <div className="flex items-center justify-between text-xs font-black uppercase">
              <span className="flex items-center gap-1.5">
                {currentRow === 'CONTROLS' && <span className="animate-pulse">►</span>}
                <span>CONTROLS GESTURES</span>
              </span>
              {currentRow === 'CONTROLS' ? (
                <span className="text-[9px] bg-hud-ink text-hud-card px-1 font-bold">[◄ ►] PICK • [A] FLIP</span>
              ) : (
                <span className="text-[9px] opacity-75">DEVICE DEFAULTS</span>
              )}
            </div>
            <div className="grid grid-cols-2 gap-1 text-[10px]">
              {CONTROL_GESTURE_TOGGLES.map(({ key, label }, idx) => {
                const enabled = (settings as any)[key] !== false;
                const isSubFocused = currentRow === 'CONTROLS' && controlSubFocus === idx;
                return (
                  <button
                    key={key}
                    type="button"
                    onClick={() => {
                      setControlSubFocus(idx);
                      onUpdateSettings({ [key]: !enabled });
                    }}
                    className={`min-h-[44px] py-2 px-2 border border-hud-border font-black flex items-center justify-between cursor-pointer ${
                      enabled ? 'bg-hud-ink text-hud-card' : 'bg-hud-card text-hud-ink'
                    }${isSubFocused ? ' ring-2 ring-[#ffffff] shadow-[2px_2px_0px_var(--hud-ink)] scale-[1.02]' : ''}`}
                  >
                    <span>{isSubFocused ? `► ${label}` : label}</span>
                    <span>{enabled ? 'ON' : 'OFF'}</span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Optional account sign-in */}
          {!controlsOnly && (
          <div
            className={`flex flex-col gap-1.5 p-2 border transition-all ${
              currentRow === 'ACCOUNT'
                ? 'bg-hud-slot border-hud-border ring-2 ring-hud-ink'
                : 'bg-hud-slot border-hud-border'
            }`}
            onClick={() => setFocusIndex(rows.indexOf('ACCOUNT'))}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-1">
                {currentRow === 'ACCOUNT' && <span className="animate-pulse">►</span>}
                <span>ACCOUNT:</span>
                {isGoogleSignedIn && signedInUser && (
                  <span className="truncate">
                    {signedInUser.displayName || signedInUser.email || 'Signed In'}
                  </span>
                )}
                {isGoogleSignedIn && signedInUser && ADMIN_UIDS.includes(signedInUser.uid) && (
                  <span className="shrink-0 bg-hud-ink text-hud-card px-1 text-[9px]">ADMIN ✓</span>
                )}
              </div>
              {isGoogleSignedIn ? (
                <button
                  type="button"
                  disabled={authBusy}
                  onClick={() => {
                    void handleSignOut();
                  }}
                  className="shrink-0 px-2 py-1 border border-hud-border bg-hud-card hover:bg-hud-ink hover:text-hud-card font-black cursor-pointer disabled:cursor-wait disabled:opacity-60"
                >
                  {authBusy ? 'PLEASE WAIT…' : 'SIGN OUT'}
                </button>
              ) : (
                <span className="text-[10px] opacity-80">NOT SIGNED IN</span>
              )}
            </div>

            {!isGoogleSignedIn && (
              <div className="grid grid-cols-2 gap-1">
                <button
                  type="button"
                  disabled={authBusy}
                  onClick={() => {
                    void handleGoogleSignIn();
                  }}
                  className="px-2 py-1.5 border border-hud-border bg-hud-card hover:bg-hud-ink hover:text-hud-card font-black text-[10px] cursor-pointer disabled:cursor-wait disabled:opacity-60"
                >
                  {authBusy && !showEmailAuth ? 'PLEASE WAIT…' : 'SIGN IN WITH GOOGLE'}
                </button>
                <button
                  type="button"
                  disabled={authBusy}
                  data-testid="toggle-email-auth-btn"
                  onClick={() => {
                    soundEngine.playMenuSelect();
                    setAuthError(null);
                    setShowEmailAuth((prev) => !prev);
                  }}
                  className={`px-2 py-1.5 border border-hud-border font-black text-[10px] cursor-pointer flex items-center justify-center gap-1 disabled:cursor-wait disabled:opacity-60 ${
                    showEmailAuth
                      ? 'bg-hud-ink text-hud-card'
                      : 'bg-hud-card hover:bg-hud-ink hover:text-hud-card'
                  }`}
                >
                  <Mail className="w-3 h-3 shrink-0" />
                  <span>EMAIL & PASSWORD</span>
                </button>
              </div>
            )}

            {!isGoogleSignedIn && showEmailAuth && (
              <form
                onSubmit={(e) => {
                  void handleEmailAuthSubmit(e);
                }}
                onKeyDown={(e) => e.stopPropagation()}
                className="flex flex-col gap-1.5 mt-0.5 pt-1.5 border-t border-hud-border"
              >
                {/* Mode switcher: Sign In vs Sign Up */}
                <div className="grid grid-cols-2 gap-1">
                  <button
                    type="button"
                    data-testid="email-mode-signin"
                    onClick={() => {
                      soundEngine.playMenuSelect();
                      setEmailAuthMode('SIGN_IN');
                      setAuthError(null);
                    }}
                    className={`py-1 border border-hud-border font-black text-[10px] cursor-pointer ${
                      emailAuthMode === 'SIGN_IN'
                        ? 'bg-hud-ink text-hud-card'
                        : 'bg-hud-card text-hud-ink hover:opacity-90'
                    }`}
                  >
                    SIGN IN
                  </button>
                  <button
                    type="button"
                    data-testid="email-mode-signup"
                    onClick={() => {
                      soundEngine.playMenuSelect();
                      setEmailAuthMode('SIGN_UP');
                      setAuthError(null);
                    }}
                    className={`py-1 border border-hud-border font-black text-[10px] cursor-pointer ${
                      emailAuthMode === 'SIGN_UP'
                        ? 'bg-hud-ink text-hud-card'
                        : 'bg-hud-card text-hud-ink hover:opacity-90'
                    }`}
                  >
                    SIGN UP (NEW ACCOUNT)
                  </button>
                </div>

                <label className="flex flex-col gap-0.5 text-[10px]">
                  <span>EMAIL:</span>
                  <input
                    type="email"
                    autoComplete="email"
                    value={emailInput}
                    onChange={(e) => {
                      setEmailInput(e.target.value);
                      if (authError) setAuthError(null);
                    }}
                    placeholder="you@example.com"
                    disabled={authBusy}
                    className="w-full px-2 py-1 bg-hud-card border border-hud-border text-hud-ink placeholder-hud-secondary/70 font-mono text-xs font-bold focus:outline-none focus:ring-2 focus:ring-hud-ink"
                  />
                </label>

                <label className="flex flex-col gap-0.5 text-[10px]">
                  <span>PASSWORD:</span>
                  <input
                    type="password"
                    autoComplete={emailAuthMode === 'SIGN_UP' ? 'new-password' : 'current-password'}
                    value={passwordInput}
                    onChange={(e) => {
                      setPasswordInput(e.target.value);
                      if (authError) setAuthError(null);
                    }}
                    placeholder={emailAuthMode === 'SIGN_UP' ? 'Min 6 characters' : 'Enter password'}
                    disabled={authBusy}
                    className="w-full px-2 py-1 bg-hud-card border border-hud-border text-hud-ink placeholder-hud-secondary/70 font-mono text-xs font-bold focus:outline-none focus:ring-2 focus:ring-hud-ink"
                  />
                </label>

                {emailAuthMode === 'SIGN_UP' && (
                  <label className="flex flex-col gap-0.5 text-[10px]">
                    <span className="flex items-center justify-between">
                      <span>VERIFY PASSWORD (TYPE TWICE):</span>
                      {confirmPasswordInput.length > 0 && (
                        <span className="text-[9px] font-black">
                          {passwordInput === confirmPasswordInput ? 'MATCH ✓' : 'NO MATCH ✗'}
                        </span>
                      )}
                    </span>
                    <input
                      type="password"
                      autoComplete="new-password"
                      value={confirmPasswordInput}
                      onChange={(e) => {
                        setConfirmPasswordInput(e.target.value);
                        if (authError) setAuthError(null);
                      }}
                      placeholder="Re-type password"
                      disabled={authBusy}
                      className="w-full px-2 py-1 bg-hud-card border border-hud-border text-hud-ink placeholder-hud-secondary/70 font-mono text-xs font-bold focus:outline-none focus:ring-2 focus:ring-hud-ink"
                    />
                  </label>
                )}

                <button
                  type="submit"
                  disabled={authBusy}
                  className="w-full py-1.5 mt-0.5 border border-hud-border bg-hud-ink text-hud-card hover:bg-hud-secondary font-black text-[11px] uppercase cursor-pointer disabled:cursor-wait disabled:opacity-60"
                >
                  {authBusy
                    ? 'PLEASE WAIT…'
                    : emailAuthMode === 'SIGN_UP'
                    ? 'CREATE ACCOUNT'
                    : 'SIGN IN WITH EMAIL'}
                </button>
              </form>
            )}

            {authError && <div role="status" className="text-[9px] font-bold">{authError}</div>}
          </div>
          )}

          {/* Admin Room Management */}
          {!controlsOnly && signedInUser && ADMIN_UIDS.includes(signedInUser.uid) && (
            <div
              className={`flex flex-col gap-2 p-2 border transition-all ${
                currentRow === 'ADMIN'
                  ? 'bg-hud-slot border-hud-border ring-2 ring-hud-ink'
                  : 'bg-hud-slot border-hud-border'
              }`}
              onClick={() => setFocusIndex(rows.indexOf('ADMIN'))}
            >
              <div className="text-[11px] font-bold uppercase tracking-wider flex items-center justify-between">
                <span>{currentRow === 'ADMIN' && <span className="animate-pulse mr-1">►</span>} ADMIN ROOM MANAGEMENT ({adminRooms.length})</span>
                <span className="text-[9px] opacity-75">OLDEST FIRST</span>
              </div>
              {adminRooms.length === 0 ? (
                <div className="text-[10px] text-center opacity-75 py-1">No active rooms in RTDB.</div>
              ) : (
                <div className="max-h-48 overflow-y-auto flex flex-col gap-1.5 pr-1">
                  {adminRooms.map((room) => {
                    const timeStr = new Date(room.createdAt || room.lastActive).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
                    const isConfirming = confirmDeleteRoomId === room.id;
                    return (
                      <div key={room.id} className="bg-hud-card border border-hud-border p-1.5 flex items-center justify-between gap-2 text-[10px]">
                        <div className="flex flex-col min-w-0">
                          <div className="font-black flex items-center gap-1.5">
                            <span className="bg-hud-ink text-hud-card px-1">{room.id}</span>
                            <span className="uppercase text-[9px]">[{room.status}]</span>
                          </div>
                          <div className="text-[9px] opacity-80">
                            {room.playerCount} player(s) · Created {timeStr}
                          </div>
                        </div>
                        <div className="shrink-0 flex items-center gap-1">
                          {isConfirming ? (
                            <>
                              <button
                                onClick={() => handleDeleteRoom(room.id)}
                                className="bg-red-700 hover:bg-red-800 text-white px-2 py-0.5 border border-hud-border font-black text-[9px] cursor-pointer"
                              >
                                CONFIRM
                              </button>
                              <button
                                onClick={() => setConfirmDeleteRoomId(null)}
                                className="bg-hud-ink text-hud-card px-1.5 py-0.5 border border-hud-border font-bold text-[9px] cursor-pointer"
                              >
                                X
                              </button>
                            </>
                          ) : (
                            <button
                              onClick={() => setConfirmDeleteRoomId(room.id)}
                              className="bg-hud-ink hover:bg-red-800 text-hud-card px-2 py-0.5 border border-hud-border font-black text-[9px] cursor-pointer flex items-center gap-1"
                            >
                              <Trash2 className="w-3 h-3" />
                              <span>DELETE</span>
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer Save & Close */}
        <button
          onClick={() => {
            soundEngine.playMenuSelect();
            onClose();
          }}
          onMouseEnter={() => setFocusIndex(rows.indexOf('CLOSE'))}
          className={`w-full py-2 border-2 border-hud-border font-black text-xs uppercase cursor-pointer flex items-center justify-center gap-2 transition-all ${
            currentRow === 'CLOSE'
              ? 'bg-hud-ink text-hud-card ring-3 ring-hud-ink scale-[1.02]'
              : 'bg-hud-ink text-hud-card'
          }`}
        >
          {currentRow === 'CLOSE' && <span className="animate-pulse">►</span>}
          <span>SAVE & CLOSE</span>
          {currentRow === 'CLOSE' && (
            <span className="text-[9px] bg-hud-card text-hud-ink px-1 font-bold">[A / B]</span>
          )}
        </button>

        {/* Gamepad Helper Bar */}
        <div className="text-center text-[9px] font-bold bg-hud-slot border border-hud-border py-0.5 px-1 flex items-center justify-around">
          <span>🎮 [D-PAD] NAVIGATE</span>
          <span>[◄ ► / A] CHANGE</span>
          <span>[B / START] SAVE</span>
        </div>
      </div>
    </div>
  );
};
