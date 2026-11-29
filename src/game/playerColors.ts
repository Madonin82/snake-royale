import type { CSSProperties } from 'react';
import type { PlayMode } from '../types/game';
import { getTheme, resolveSnakeShades, type GraphicsTheme } from './themes';
export { PLAYER_HEX_COLORS } from './themes';
export type PlayerColorPalette = ReturnType<typeof getPlayerColorPalette>;

export function getHudStyle(theme: GraphicsTheme): CSSProperties {
  const { hud } = theme;
  return {
    backgroundColor: theme.backdrop,
    '--hud-backdrop': theme.backdrop,
    '--hud-card': hud.card,
    '--hud-slot': hud.slot,
    '--hud-ink': hud.ink,
    '--hud-border': hud.border,
    '--hud-secondary': hud.secondary,
    '--hud-highlight': hud.highlight,
    '--hud-highlight-glow': hud.highlightGlow,
    '--hud-danger': hud.danger,
  } as CSSProperties;
}

const playerClasses = {
  chipBg: 'bg-player',
  borderColor: 'border-player',
  badgeBg: 'bg-player text-hud-card',
  defaultShadow: 'shadow-[3px_3px_0px_var(--player-color)]',
  lockedShadow: 'shadow-[1px_1px_0px_var(--player-color)]',
  activeHighlight: 'ring-2 ring-hud-highlight shadow-[0_0_14px_var(--hud-highlight-glow),3px_3px_0px_var(--player-color)]',
};

/** seatIndex is the snake's position in gameState.snakes, before layout or ranking. */
export function getPlayerColorPalette(
  snakeOrSeat: { id: string; color?: string } | string,
  seatIndex = 0,
  theme: GraphicsTheme = getTheme(),
) {
  const snake = typeof snakeOrSeat === 'string' ? { id: snakeOrSeat } : snakeOrSeat;
  const { indicator } = resolveSnakeShades(theme, snake, seatIndex);
  return {
    ...playerClasses,
    hex: indicator,
    style: { '--player-color': indicator } as CSSProperties,
  };
}

/**
 * Splits players into left and right side groups:
 * - For 2 players: Left = [P1], Right = [P2]
 * - For 3-4 players: Left = [P1, P2], Right = [P3, P4] (2 per side, never 1 on one side and 3 on the other)
 */
export function splitPlayersTwoPerSide<T>(items: T[]): { left: T[]; right: T[] } {
  if (items.length <= 2) {
    return {
      left: items.slice(0, 1),
      right: items.slice(1, 2),
    };
  }
  return {
    left: items.slice(0, 2),
    right: items.slice(2, 4),
  };
}

/**
 * Returns the seat tag to append after a player's name, avoiding any
 * redundant "(BOT 3)" suffix on bots that are named or already default to "BOT N".
 */
export function getSeatDisplayTag(
  seat: string,
  playMode: PlayMode,
  viewerSeat?: 'p1' | 'p2' | null,
): string {
  const seatNumber = Number(seat.slice(1));
  if (playMode === 'ONLINE_SERVER' || playMode === 'ONLINE_SPECTATOR') return `(P${seatNumber})`;
  if (playMode === 'SOLO_AI') return seat === 'p1' ? '(YOU)' : '';
  if (playMode === 'LOCAL_2P') return `(P${seatNumber})`;
  // Hotseat: both players are local, sitting next to each other — never "(REMOTE)".
  if (playMode === 'LOCAL_HOTSEAT') return `(P${seatNumber})`;
  if (viewerSeat) return viewerSeat === seat ? '(YOU)' : '(REMOTE)';
  return seat === 'p1' ? '(YOU)' : '';
}
