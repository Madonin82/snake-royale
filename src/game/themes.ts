export const THEME_IDS = ['classic', 'warm-cream', 'sepia', 'pocket-gray'] as const;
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
  rattleWall: string;
  dartTrail: string;
  pathRgb: Rgb;
  indicator: string;
}

function player(body: string, head: string, accent: string): SnakeShades {
  return { body, head, accent, rattleWall: body, dartTrail: head, pathRgb: rgb(body), indicator: body };
}

function hud(card: string, slot: string, ink: string, secondary: string, highlight: string, danger: string) {
  return { card, slot, ink, border: ink, secondary, highlight, danger, highlightGlow: rgba(rgb(highlight), 0.95) };
}

export interface GraphicsTheme {
  id: ThemeId;
  label: string;
  backdrop: string;
  board: {
    background: string;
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
  classic: {
    id: 'classic',
    label: 'Classic',
    backdrop: '#7B8860',
    board: {
      background: '#9BBC0F', grid: '#8BAC0F',
      frame: '#0F380F', innerStroke: '#306230', insetShadowRgb: [15, 56, 15],
      shrinkOuter: '#0F380F', shrinkInset: '#306230', shrinkCore: '#9BBC0F',
      wallOuter: '#0F380F', wallInset: '#306230', rattleFallback: '#0F380F',
      telegraphOuter: '#306230', telegraphInset: '#9BBC0F',
      token: '#306230', tokenBlink: '#0F380F', tokenOutline: '#9BBC0F',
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
  'warm-cream': {
    id: 'warm-cream',
    label: 'Warm Cream',
    backdrop: '#D8BFA3',
    board: {
      background: '#FFF0CE', grid: '#DDC5A6',
      frame: '#493846', innerStroke: '#856A70', insetShadowRgb: [73, 56, 70],
      shrinkOuter: '#5D4652', shrinkInset: '#A67E76', shrinkCore: '#F1BD91',
      wallOuter: '#756471', wallInset: '#B8A0A4', rattleFallback: '#493846',
      telegraphOuter: '#AB573D', telegraphInset: '#F7D7B0',
      token: '#B52254', tokenBlink: '#E64C78', tokenOutline: '#6E173E',
      deadSnake: '#837477', deathArrow: '#A20E28', deathFlash: '#FFFFFF',
      deniedCell: '#826B72', dartFallback: '#604F62',
    },
    hud: hud('#FFF0CE', '#EBCFAB', '#493846', '#6E5061', '#FFF9EB', '#8F2943'),
    players: [
      player('#146652', '#0A483C', '#89D8AD'),
      player('#295CA0', '#233E78', '#8FC9F2'),
      player('#945709', '#6B3E09', '#FFC86A'),
      player('#683984', '#4B2A67', '#DBA7EB'),
    ],
  },
  sepia: {
    id: 'sepia',
    label: 'Sepia',
    backdrop: '#B99B78',
    board: {
      background: '#ECD9B4', grid: '#CEB894',
      frame: '#44332D', innerStroke: '#816452', insetShadowRgb: [68, 51, 45],
      shrinkOuter: '#554033', shrinkInset: '#947559', shrinkCore: '#D2AE78',
      wallOuter: '#6D574A', wallInset: '#AB927A', rattleFallback: '#44332D',
      telegraphOuter: '#9E601F', telegraphInset: '#E4C495',
      token: '#863568', tokenBlink: '#BF568D', tokenOutline: '#56213F',
      deadSnake: '#807366', deathArrow: '#A00F20', deathFlash: '#FFFEF6',
      deniedCell: '#785C51', dartFallback: '#605049',
    },
    hud: hud('#ECD9B4', '#D2B892', '#44332D', '#6E5345', '#FFF2CF', '#852E29'),
    players: [
      player('#513C31', '#382A26', '#C7A982'),
      player('#374875', '#283354', '#9EBCE5'),
      player('#994413', '#73310E', '#F1B568'),
      player('#216456', '#14463E', '#87C9A0'),
    ],
  },
  'pocket-gray': {
    id: 'pocket-gray',
    label: 'Pocket Gray',
    backdrop: '#8E9396',
    board: {
      background: '#E4E8EB', grid: '#C5CCD3',
      frame: '#303745', innerStroke: '#687281', insetShadowRgb: [48, 55, 69],
      shrinkOuter: '#48515E', shrinkInset: '#84909D', shrinkCore: '#C7CED6',
      wallOuter: '#646D7A', wallInset: '#A8B1BB', rattleFallback: '#303745',
      telegraphOuter: '#946331', telegraphInset: '#DAD5C9',
      token: '#C58B21', tokenBlink: '#F5C65A', tokenOutline: '#61451A',
      deadSnake: '#7A828B', deathArrow: '#AC1432', deathFlash: '#FFFFFF',
      deniedCell: '#606976', dartFallback: '#505A6B',
    },
    hud: hud('#E4E8EB', '#C7CFD6', '#303745', '#525F70', '#F7FFFF', '#8D2945'),
    players: [
      player('#354565', '#23304A', '#9BB2DE'),
      player('#146774', '#104953', '#85CDCB'),
      player('#953B47', '#702B37', '#EEA7A5'),
      player('#634886', '#46335F', '#C5AADF'),
    ],
  },
};

export function getTheme(value?: unknown): GraphicsTheme {
  return typeof value === 'string' && Object.hasOwn(THEMES, value)
    ? THEMES[value as ThemeId]
    : THEMES.classic;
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
