import assert from 'node:assert/strict';
import test from 'node:test';
import { getTheme, resolveSnakeShades, rgba, THEMES } from './themes';

test('Warm Cream is the default theme and invalid stored themes fall back to it', () => {
  assert.equal(getTheme().id, 'warm-cream');
  assert.equal(getTheme('not-a-theme').id, 'warm-cream');
});

test('Classic retains the original body, scales, HUD fallback and path colors for recorded snakes', () => {
  const custom = { id: 'p3', color: '#112233' };
  const shades = resolveSnakeShades(getTheme('classic'), custom, 0);
  assert.equal(shades.body, custom.color);
  assert.equal(shades.head, custom.color);
  assert.equal(shades.rattleWall, custom.color);
  assert.equal(shades.accent, '#8BAC0F');
  assert.equal(shades.indicator, '#8B1E0F');
  assert.equal(shades.dartTrail, '#306230');
  assert.equal(rgba(shades.pathRgb, 0.1), 'rgba(48, 98, 48, 0.1)');

  const missingColor = resolveSnakeShades(getTheme('classic'), { id: 'p1' }, 1);
  assert.equal(missingColor.body, '#306230');
  assert.equal(missingColor.accent, '#9BBC0F');
  assert.equal(missingColor.dartTrail, '#0F380F');
  assert.equal(missingColor.rattleWall, '#0F380F');
});

test('the same recorded snake renders by its array position in each alternate theme', () => {
  const recordedSnake = Object.freeze({ id: 'p1', color: '#8b1e0f' });
  for (const theme of Object.values(THEMES)) {
    if (theme.id === 'classic') continue;
    const shades = resolveSnakeShades(theme, recordedSnake, 1);
    assert.equal(shades.body, theme.players[1].body);
    assert.equal(shades.indicator, shades.body);
    assert.equal(shades.rattleWall, shades.body);
    assert.equal(shades.dartTrail, shades.head);
    assert.equal(shades.pathRgb.length, 3);
    assert.equal(new Set(theme.players.map(player => player.body)).size, 4);
  }
});

function luminance(hex: string) {
  const [r, g, b] = [1, 3, 5].map(start => {
    const s = parseInt(hex.slice(start, start + 2), 16) / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string) {
  const first = luminance(a);
  const second = luminance(b);
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

test('alternate palettes keep seat badges, eyes and token outlines legible', () => {
  for (const theme of Object.values(THEMES)) {
    if (theme.id === 'classic') continue;
    for (const player of theme.players) {
      assert.ok(contrast(player.indicator, theme.hud.card) >= 4.5, theme.label);
      assert.ok(contrast(player.accent, player.head) >= 4.5, theme.label);
    }
    assert.ok(contrast(theme.board.tokenOutline, theme.board.background) >= 3, theme.label);
  }
});
