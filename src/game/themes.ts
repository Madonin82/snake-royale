export const THEME_IDS = ['warm-cream', 'sepia', 'pocket-gray', 'classic'] as const;
export const PLAYER_HEX_COLORS = ['#0F380F', '#306230', '#8B1E0F', '#5B2C83'] as const;
export type ThemeId = typeof THEME_IDS[number];
type Rgb = readonly [number, number, number];

export function rgba(rgb: Rgb, alpha: number): string {
  return `rgba(${rgb.join(', ')}, ${alpha})`;
}

// Only called with six-digit hex literals from the palettes below.
function rgb(hex: string): Rgb {
  return [
    parseInt(hex.slice(1, 3), 16),
    parseInt(hex.slice(3, 5), 16),
    parseInt(hex.slice(5, 7), 16),
  ];
}

interface SnakeShades {
  body: string;
  head: string;
  accent: string;
  seatPip?: string; // The recorded Classic palette leaves heads unmarked.
  rattleWall: string;
  dartTrail: string;
  pathRgb: Rgb;
  indicator: string;
}

function player(body: string, head: string, accent: string): SnakeShades {
  return { body, head, accent, seatPip: accent, rattleWall: body, dartTrail: head, pathRgb: rgb(body), indicator: body };
}

function hud(card: string, slot: string, ink: string, secondary: string, highlight: string, danger: string) {
  return { card, slot, ink, border: ink, secondary, highlight, danger, highlightGlow: rgba(rgb(highlight), 0.95) };
}

export interface GraphicsTheme {
  id: ThemeId;
  label: string;
  subtitle: string;
  renderStyle: '2dhd' | 'retro';
  backdrop: string;
  board: {
    background: string;
    alternateBackground: string;
    grid: string;
    frame: string;
    innerStroke: string;
    insetShadowRgb: Rgb;
    shrinkOuter: string;
    shrinkInset: string;
    shrinkCore: string;
    wallOuter: string;
    wallInset: string;
    rattleFallback: string;
    telegraphOuter: string;
    telegraphInset: string;
    token: string;
    tokenBlink: string;
    tokenOutline: string;
    deadSnake: string;
    deathArrow: string;
    deathFlash: string;
    deniedCell: string;
    dartFallback: string;
  };
  hud: ReturnType<typeof hud>;
  players: readonly [SnakeShades, SnakeShades, SnakeShades, SnakeShades];
}

export const THEMES: Record<ThemeId, GraphicsTheme> = {
  'warm-cream': {
    id: 'warm-cream',
    label: 'Warm Cream (2D-HD)',
    subtitle: 'Tactile parchment board with depth shading',
    renderStyle: '2dhd',
    backdrop: '#FAF5EB',
    board: {
      background: '#F7EFE0', alternateBackground: '#EADCC3', grid: 'rgba(44, 34, 30, 0.11)',
      frame: '#3D312B', innerStroke: '#5E4D44', insetShadowRgb: [44, 34, 30],
      shrinkOuter: '#3D312B', shrinkInset: '#5E4D44', shrinkCore: '#EADCC3',
      wallOuter: '#3D312B', wallInset: '#5E4D44', rattleFallback: '#3D312B',
      telegraphOuter: '#B45309', telegraphInset: '#FDE68A',
      token: '#D99B26', tokenBlink: '#FEF3C7', tokenOutline: '#78480C',
      deadSnake: '#8A7A6D', deathArrow: '#B91C1C', deathFlash: '#FFFFFF',
      deniedCell: '#B91C1C', dartFallback: '#1F6E58',
    },
    hud: hud('#FFFDF8', '#F3EAD8', '#2C221E', '#6E5D4F', '#D99B26', '#B91C1C'),
    players: [
      player('#1F6E58', '#1F6E58', '#A7F3D0'),
      player('#A84A22', '#A84A22', '#FFE7C2'),
      player('#6D4C7D', '#6D4C7D', '#E9D5FF'),
      player('#2F5D8A', '#2F5D8A', '#BFDBFE'),
    ],
  },
  sepia: {
    id: 'sepia',
    label: 'Sepia Parchment',
    subtitle: 'Antique ink & warm ochre tabletop',
    renderStyle: '2dhd',
    backdrop: '#EFE3CE',
    board: {
      background: '#EFE0C6', alternateBackground: '#DFCAA7', grid: 'rgba(58, 38, 24, 0.12)',
      frame: '#4A3120', innerStroke: '#5B3E2A', insetShadowRgb: [58, 38, 24],
      shrinkOuter: '#3A2618', shrinkInset: '#5B3E2A', shrinkCore: '#DFCAA7',
      wallOuter: '#3A2618', wallInset: '#5B3E2A', rattleFallback: '#3A2618',
      telegraphOuter: '#9A4822', telegraphInset: '#F5CBA7',
      token: '#C27D1A', tokenBlink: '#FCE7B2', tokenOutline: '#5E3806',
      deadSnake: '#807366', deathArrow: '#991B1B', deathFlash: '#FFFEF6',
      deniedCell: '#991B1B', dartFallback: '#4E3422',
    },
    hud: hud('#F8EFE0', '#E4D2B4', '#3A2618', '#6D4F38', '#C27D1A', '#991B1B'),
    players: [
      player('#4E3422', '#4E3422', '#E7C89E'),
      player('#9A4822', '#9A4822', '#FFE3B3'),
      player('#216456', '#216456', '#B7E4C7'),
      player('#374875', '#374875', '#9EBCE5'),
    ],
  },
  'pocket-gray': {
    id: 'pocket-gray',
    label: 'Game Boy Pocket',
    subtitle: 'Crisp 4-shade monochrome slate',
    renderStyle: 'retro',
    backdrop: '#E4E7E1',
    board: {
      background: '#E8EAE6', alternateBackground: '#D2D6CE', grid: 'rgba(28, 33, 27, 0.14)',
      frame: '#1C211B', innerStroke: '#555C52', insetShadowRgb: [28, 33, 27],
      shrinkOuter: '#1C211B', shrinkInset: '#555C52', shrinkCore: '#E8EAE6',
      wallOuter: '#1C211B', wallInset: '#555C52', rattleFallback: '#1C211B',
      telegraphOuter: '#555C52', telegraphInset: '#E8EAE6',
      token: '#1C211B', tokenBlink: '#E8EAE6', tokenOutline: '#1C211B',
      deadSnake: '#7A828B', deathArrow: '#991B1B', deathFlash: '#FFFFFF',
      deniedCell: '#991B1B', dartFallback: '#1C211B',
    },
    hud: hud('#EEF0EC', '#CFD4CB', '#1C211B', '#4B5248', '#4B5248', '#991B1B'),
    players: [
      player('#1C211B', '#1C211B', '#C5C9C0'),
      player('#555C52', '#555C52', '#E8EAE6'),
      player('#3A4038', '#3A4038', '#D2D6CE'),
      player('#5C635A', '#5C635A', '#EEF0EC'),
    ],
  },
  classic: {
    id: 'classic',
    label: 'Classic Game Boy',
    subtitle: 'Original 4-shade olive LCD',
    renderStyle: 'retro',
    backdrop: '#8BAC0F',
    board: {
      background: '#9BBC0F', alternateBackground: '#9BBC0F', grid: 'rgba(139, 172, 15, 0.85)',
      frame: '#0F380F', innerStroke: '#306230', insetShadowRgb: [15, 56, 15],
      shrinkOuter: '#0F380F', shrinkInset: '#306230', shrinkCore: '#9BBC0F',
      wallOuter: '#0F380F', wallInset: '#306230', rattleFallback: '#0F380F',
      telegraphOuter: '#306230', telegraphInset: '#9BBC0F',
      token: '#0F380F', tokenBlink: '#9BBC0F', tokenOutline: '#0F380F',
      deadSnake: '#0F380F', deathArrow: '#FF0000', deathFlash: '#FFFFFF',
      deniedCell: '#5A6E5A', dartFallback: '#306230',
    },
    hud: hud('#9BBC0F', '#8BAC0F', '#0F380F', '#306230', '#E0F8CF', '#8B1E0F'),
    players: [
      player(PLAYER_HEX_COLORS[0], PLAYER_HEX_COLORS[0], '#8BAC0F'),
      player(PLAYER_HEX_COLORS[1], PLAYER_HEX_COLORS[1], '#9BBC0F'),
      player(PLAYER_HEX_COLORS[2], PLAYER_HEX_COLORS[2], '#9BBC0F'),
      player(PLAYER_HEX_COLORS[3], PLAYER_HEX_COLORS[3], '#9BBC0F'),
    ],
  },
};

export function getTheme(value?: unknown): GraphicsTheme {
  return typeof value === 'string' && Object.hasOwn(THEMES, value)
    ? THEMES[value as ThemeId]
    : THEMES['warm-cream'];
}

/** seatIndex is the snake's position in gameState.snakes, including during replay. */
export function resolveSnakeShades(
  theme: GraphicsTheme,
  snake: { id: string; color?: string },
  seatIndex: number,
): SnakeShades {
  const seat = theme.players[seatIndex] ?? theme.players[0];
  if (theme.id !== 'classic') return seat;

  // The original board used seat order for scales, snake ID for trails, and
  // the recorded color for bodies. Keep those distinctions for older replays.
  const first = theme.players[0];
  const second = theme.players[1];
  const pattern = seatIndex === 0 ? first : second;
  const path = snake.id === 'p1' ? first : second;
  const body = snake.color || pattern.body;
  const recorded = theme.players.find(shades => shades.body === snake.color?.toUpperCase());
  const seatIds = ['p1', 'p2', 'p3', 'p4'];
  const indicator = recorded ?? theme.players[seatIds.indexOf(snake.id)] ?? seat;
  return {
    body, head: body, accent: pattern.accent,
    rattleWall: snake.color ?? theme.board.rattleFallback,
    dartTrail: path.dartTrail, pathRgb: path.pathRgb, indicator: indicator.body,
  };
}
