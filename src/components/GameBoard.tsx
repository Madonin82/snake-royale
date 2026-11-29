import React, { PointerEvent as ReactPointerEvent, useEffect, useRef } from 'react';
import { Direction, GameSettings, GameState, Position, Snake } from '../types/game';
import type { HitstopInfo } from '../game/engine';
import { rgba, resolveSnakeShades, type GraphicsTheme } from '../game/themes';

interface GameBoardProps {
  gameState: GameState;
  settings: GameSettings;
  theme: GraphicsTheme;
  lockedPaths?: Record<string, Position[] | undefined>;
  plannedPaths?: Record<string, Position[] | undefined>;
  controlSeat: 'p1' | 'p2';
  onDirection: (direction: Direction, touchSeat?: 'p1' | 'p2') => void;
  interactionEnabled: boolean;
  localTwoPlayer?: boolean;
  onLongPress?: (cell: Position, touchSeat?: 'p1' | 'p2', tapGridPoint?: { gx: number; gy: number }) => void;
  // Local modes: touch taps route to onCellTap (pathfind + head-lock,
  // like a PC mouse click) instead of the head-relative one-direction
  // tap. Online modes keep the head-relative tap.
  tapToPathfind?: boolean;
  onCellTap?: (cell: Position, touchSeat?: 'p1' | 'p2', tapGridPoint?: { gx: number; gy: number }) => void;
  animationsDisabled?: boolean;
  hitstop?: HitstopInfo | null;
  fatalMoveAnimating?: string[];
  deniedCells?: { x: number; y: number }[];
  onCellClick?: (cell: Position, event: React.MouseEvent<HTMLCanvasElement>) => void;
  onCellDoubleClick?: (cell: Position, event: React.MouseEvent<HTMLCanvasElement>) => void;
  onCellContextMenu?: (event: React.MouseEvent<HTMLCanvasElement>) => void;
}

export const GameBoard: React.FC<GameBoardProps> = ({
  gameState, settings, theme, lockedPaths, plannedPaths, controlSeat, onDirection, interactionEnabled,
  localTwoPlayer = false,
  onLongPress,
  tapToPathfind = false,
  onCellTap,
  animationsDisabled = false,
  hitstop = null,
  fatalMoveAnimating = [],
  deniedCells = [],
  onCellClick,
  onCellDoubleClick,
  onCellContextMenu,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const pointerStartRef = useRef<{ id: number; x: number; y: number; canvasX: number; canvasY: number; time?: number; startedOnSnake?: string } | null>(null);
  const pointerTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isDraggingRef = useRef<boolean>(false);
  const lastPointerTypeRef = useRef<string>('mouse');
  const board = theme.board;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const gridSize = gameState.gridSize ?? settings.gridSize;
    const cellSize = 64; // Internal cell size; 2D-HD themes use smooth scaling, retro themes stay pixelated.
    const boardPixelSize = gridSize * cellSize;
    const is2dHd = theme.renderStyle === '2dhd';
    // seatIndex is always the snake's position in gameState.snakes, including dead seats.
    const snakeShades = gameState.snakes.map((snake, seatIndex) => resolveSnakeShades(theme, snake, seatIndex));

    if (canvas.width !== boardPixelSize || canvas.height !== boardPixelSize) {
      canvas.width = boardPixelSize;
      canvas.height = boardPixelSize;
    }

    ctx.imageSmoothingEnabled = is2dHd;

    // 1. Arena tiles (checkerboard; Classic keeps a flat LCD field)
    for (let x = 0; x < gridSize; x++) {
      for (let y = 0; y < gridSize; y++) {
        const px = x * cellSize;
        const py = y * cellSize;
        ctx.fillStyle = (x + y) % 2 === 0 ? board.background : board.alternateBackground;
        ctx.fillRect(px, py, cellSize, cellSize);

        if (is2dHd) {
          ctx.fillStyle = 'rgba(255, 255, 255, 0.28)';
          ctx.fillRect(px + 1, py + 1, cellSize - 2, 1.5);
          ctx.fillRect(px + 1, py + 1, 1.5, cellSize - 2);
          ctx.fillStyle = rgba(board.insetShadowRgb, 0.06);
          ctx.fillRect(px + 1, py + cellSize - 2.5, cellSize - 2, 1.5);
        }
      }
    }

    // 2. Grid lines
    ctx.strokeStyle = board.grid;
    ctx.lineWidth = 1;
    for (let i = 0; i <= gridSize; i++) {
      const pos = i * cellSize;
      ctx.beginPath();
      ctx.moveTo(pos, 0);
      ctx.lineTo(pos, boardPixelSize);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(0, pos);
      ctx.lineTo(boardPixelSize, pos);
      ctx.stroke();
    }

    // 3. Render Shrink Ring / Outer Walls (Closed in)
    const ringInset = gameState.ringInset;
    if (ringInset > 0) {
      for (let x = 0; x < gridSize; x++) {
        for (let y = 0; y < gridSize; y++) {
          const isShrunkWall = x < ringInset || x >= gridSize - ringInset || y < ringInset || y >= gridSize - ringInset;
          if (isShrunkWall) {
            renderWallCell(ctx, x * cellSize, y * cellSize, cellSize, board, is2dHd);
          }
        }
      }
    }

    // 4. Render Telegraph Warning for Shrink Phase (Blinking hazard)
    if (gameState.isTelegraphingShrink) {
      const telegraphInset = gameState.telegraphRingInset;
      // Pulse blink every 200ms; steady when animations are disabled.
      const blinkState = animationsDisabled || Math.floor(Date.now() / 200) % 2 === 0;
      if (blinkState) {
        for (let x = 0; x < gridSize; x++) {
          for (let y = 0; y < gridSize; y++) {
            const isWarningWall = (x === telegraphInset - 1 || x === gridSize - telegraphInset ||
                                   y === telegraphInset - 1 || y === gridSize - telegraphInset) &&
                                  (x >= ringInset && x < gridSize - ringInset && y >= ringInset && y < gridSize - ringInset);
            if (isWarningWall) {
              renderTelegraphCell(ctx, x * cellSize, y * cellSize, cellSize, board, is2dHd);
            }
          }
        }
      }
    }

    // Campaign playtest walls are permanent cells within the arena.
    const rattleWallSet = new Set(
      (gameState.rattleWalls ?? []).map(w => `${w.x},${w.y}`),
    );
    for (const wall of gameState.walls ?? []) {
      if (rattleWallSet.has(`${wall.x},${wall.y}`)) continue;
      renderWallCell(ctx, wall.x * cellSize, wall.y * cellSize, cellSize, board, is2dHd);
    }

    // Rattle walls: tail-sized solid square in the owner's snake color,
    // so you can tell who dropped a wall at a glance. Ownerless walls
    // (old states) use the theme's neutral wall shade.
    for (const wall of gameState.rattleWalls ?? []) {
      const seatIndex = gameState.snakes.findIndex(snake => snake.id === wall.ownerId);
      const color = snakeShades[seatIndex]?.rattleWall ?? board.rattleFallback;
      renderRattleWall(ctx, wall.x * cellSize, wall.y * cellSize, cellSize, color, board, is2dHd);
    }

    // 5. Render Tokens (Escalating Round Tokens)
    const tokenPulse = animationsDisabled ? 1 : 0.94 + 0.06 * Math.sin(Date.now() / 240);
    for (const token of gameState.tokens) {
      renderToken(ctx, token.x * cellSize, token.y * cellSize, cellSize, board, is2dHd, tokenPulse);
    }

    // 6. Render Planned Paths (Hatched pattern during planning) and Locked Paths (Solid committed shading)
    if (plannedPaths) {
      for (const [seatIndex, snake] of gameState.snakes.entries()) {
        if (lockedPaths?.[snake.id]) continue;
        const path = plannedPaths[snake.id];
        if (!path || path.length === 0) continue;

        const isP1 = snake.id === 'p1';
        const { pathRgb } = snakeShades[seatIndex];
        const washColor = rgba(pathRgb, isP1 ? 0.08 : 0.10);
        const hatchColor = rgba(pathRgb, isP1 ? 0.40 : 0.45);
        const outlineColor = rgba(pathRgb, isP1 ? 0.45 : 0.50);

        // Draw planned cells (lighter + diagonal hatch lines)
        for (const pos of path) {
          const pathInset = Math.max(3, cellSize * 0.08);
          const rx = pos.x * cellSize + pathInset;
          const ry = pos.y * cellSize + pathInset;
          const rw = cellSize - pathInset * 2;
          const rh = cellSize - pathInset * 2;

          // Lighter background wash
          ctx.fillStyle = washColor;
          ctx.fillRect(rx, ry, rw, rh);

          // Diagonal hatch lines
          ctx.save();
          ctx.beginPath();
          ctx.rect(rx, ry, rw, rh);
          ctx.clip();

          ctx.strokeStyle = hatchColor;
          ctx.lineWidth = 1.5;
          const step = Math.max(5, cellSize * 0.09);
          for (let offset = -rh; offset <= rw + rh; offset += step) {
            ctx.beginPath();
            ctx.moveTo(rx + offset, ry);
            ctx.lineTo(rx + offset + rh, ry + rh);
            ctx.stroke();
          }

          // Subtle light border around the planned path cell
          ctx.strokeStyle = outlineColor;
          ctx.lineWidth = 1;
          ctx.strokeRect(rx + 0.5, ry + 0.5, rw - 1, rh - 1);
          ctx.restore();
        }

        // Distinct marker on the virtual head cell (the endpoint / click-to-lock target)
        const endpoint = path[path.length - 1];
        if (endpoint) {
          const epX = endpoint.x * cellSize;
          const epY = endpoint.y * cellSize;

          ctx.save();
          const targetColor = rgba(pathRgb, 1);

          // Subtle wash inside endpoint cell
          const pulseAlpha = animationsDisabled ? 0.25 : 0.18 + 0.12 * Math.sin(Date.now() / 200);
          const endpointInset = Math.max(3, cellSize * 0.06);
          ctx.fillStyle = rgba(pathRgb, pulseAlpha);
          ctx.fillRect(epX + endpointInset, epY + endpointInset, cellSize - endpointInset * 2, cellSize - endpointInset * 2);

          // Distinct crisp outline around endpoint
          ctx.strokeStyle = targetColor;
          ctx.lineWidth = 2;
          ctx.strokeRect(epX + endpointInset, epY + endpointInset, cellSize - endpointInset * 2, cellSize - endpointInset * 2);

          // Corner bracket reticles
          const cornerLen = Math.max(5, cellSize * 0.1);
          ctx.beginPath();
          // Top-left
          ctx.moveTo(epX + endpointInset, epY + endpointInset + cornerLen);
          ctx.lineTo(epX + endpointInset, epY + endpointInset);
          ctx.lineTo(epX + endpointInset + cornerLen, epY + endpointInset);
          // Top-right
          ctx.moveTo(epX + cellSize - endpointInset - cornerLen, epY + endpointInset);
          ctx.lineTo(epX + cellSize - endpointInset, epY + endpointInset);
          ctx.lineTo(epX + cellSize - endpointInset, epY + endpointInset + cornerLen);
          // Bottom-left
          ctx.moveTo(epX + endpointInset, epY + cellSize - endpointInset - cornerLen);
          ctx.lineTo(epX + endpointInset, epY + cellSize - endpointInset);
          ctx.lineTo(epX + endpointInset + cornerLen, epY + cellSize - endpointInset);
          // Bottom-right
          ctx.moveTo(epX + cellSize - endpointInset - cornerLen, epY + cellSize - endpointInset);
          ctx.lineTo(epX + cellSize - endpointInset, epY + cellSize - endpointInset);
          ctx.lineTo(epX + cellSize - endpointInset, epY + cellSize - endpointInset - cornerLen);
          ctx.stroke();

          // Small center target pip
          ctx.fillStyle = targetColor;
          const pipSize = Math.max(4, cellSize * 0.08);
          ctx.fillRect(epX + cellSize / 2 - pipSize / 2, epY + cellSize / 2 - pipSize / 2, pipSize, pipSize);

          ctx.restore();
        }
      }
    }

    if (lockedPaths) {
      for (const [seatIndex, snake] of gameState.snakes.entries()) {
        const path = lockedPaths[snake.id];
        if (!path) continue;
        ctx.fillStyle = rgba(snakeShades[seatIndex].pathRgb, snake.id === 'p1' ? 0.22 : 0.28);
        const lockedInset = Math.max(4, cellSize * 0.1);
        for (const pos of path) {
          ctx.fillRect(pos.x * cellSize + lockedInset, pos.y * cellSize + lockedInset, cellSize - lockedInset * 2, cellSize - lockedInset * 2);
        }
      }
    }

    // 7. Render Snakes
    for (const [seatIndex, snake] of gameState.snakes.entries()) {
      const isAnimatingFatalMove = !snake.isAlive && fatalMoveAnimating.includes(snake.id);
      const isDuringDeathHitstop = Boolean(
        !snake.isAlive &&
        hitstop &&
        (hitstop.kind === 'DEATH' || hitstop.kind === 'BOSS_DEATH') &&
        hitstop.flashCells.some(cell =>
          (snake.body[0] && cell.x === snake.body[0].x && cell.y === snake.body[0].y) ||
          (snake.deathPosition && cell.x === snake.deathPosition.x && cell.y === snake.deathPosition.y),
        ),
      );
      const renderAsAlive = snake.isAlive || isDuringDeathHitstop || isAnimatingFatalMove;
      const shades = snakeShades[seatIndex];
      renderSnake(
        ctx,
        snake,
        cellSize,
        renderAsAlive ? shades.body : board.deadSnake,
        renderAsAlive ? shades.head : board.deadSnake,
        renderAsAlive ? shades.accent : board.deadSnake,
        renderAsAlive && theme.id !== 'classic' ? seatIndex : undefined,
        isAnimatingFatalMove,
        board,
        is2dHd,
        renderAsAlive,
      );
    }

    // 8. Persistent direction arrow on dead snake head cell for the rest of the match
    for (const snake of gameState.snakes) {
      if (snake.isAlive) continue;
      if (fatalMoveAnimating.includes(snake.id)) continue;
      const headPos = snake.body[0] || snake.deathPosition;
      if (!headPos) continue;
      const isFlashingNow = Boolean(
        hitstop &&
        (hitstop.kind === 'DEATH' || hitstop.kind === 'BOSS_DEATH') &&
        hitstop.flashCells.some(cell =>
          (cell.x === headPos.x && cell.y === headPos.y) ||
          (snake.deathPosition && cell.x === snake.deathPosition.x && cell.y === snake.deathPosition.y),
        ),
      );
      if (!isFlashingNow) {
        renderDeathMarker(ctx, headPos.x * cellSize, headPos.y * cellSize, cellSize, snake.direction, board.deathArrow);
      }
    }

    // 8b. Flash on the death cell during death hitstop
    if (hitstop && (hitstop.kind === 'DEATH' || hitstop.kind === 'BOSS_DEATH') && hitstop.flashCells.length > 0) {
      ctx.save();
      ctx.fillStyle = board.deathFlash;
      for (const cell of hitstop.flashCells) {
        const cx = Math.max(0, Math.min(gridSize - 1, cell.x));
        const cy = Math.max(0, Math.min(gridSize - 1, cell.y));
        ctx.fillRect(cx * cellSize, cy * cellSize, cellSize, cellSize);
      }
      ctx.restore();
    }

    // 8c. Dart afterimage trail — fading ghost heads on intermediate cells
    if (hitstop && hitstop.kind === 'DART' && gameState.dartTrail) {
      ctx.save();
      for (const trail of gameState.dartTrail) {
        const seatIndex = gameState.snakes.findIndex(snake => snake.id === trail.snakeId);
        const baseColor = snakeShades[seatIndex]?.dartTrail ?? board.dartFallback;
        trail.cells.forEach((cell, idx) => {
          // Fade: first cell (earliest) more transparent, later cells more solid
          const opacity = 0.25 + (idx / Math.max(1, trail.cells.length)) * 0.35;
          ctx.globalAlpha = opacity;
          ctx.fillStyle = baseColor;
          const cx = Math.max(0, Math.min(gridSize - 1, cell.x));
          const cy = Math.max(0, Math.min(gridSize - 1, cell.y));
          // Ghost head: slightly inset square (rounded in 2D-HD themes)
          const inset = cellSize * 0.15;
          if (is2dHd) {
            drawRoundedRect(ctx, cx * cellSize + inset, cy * cellSize + inset, cellSize - inset * 2, cellSize - inset * 2, cellSize * 0.1);
            ctx.fill();
          } else {
            ctx.fillRect(
              cx * cellSize + inset,
              cy * cellSize + inset,
              cellSize - inset * 2,
              cellSize - inset * 2
            );
          }
        });
      }
      ctx.restore();
    }

    // 10. Render Denied Cell X Flashes
    if (deniedCells && deniedCells.length > 0) {
      ctx.save();
      ctx.strokeStyle = board.deniedCell;
      ctx.lineWidth = 3;
      ctx.lineCap = 'round';
      for (const cell of deniedCells) {
        const px = cell.x * cellSize;
        const py = cell.y * cellSize;
        const pad = Math.floor(cellSize * 0.22);
        ctx.beginPath();
        ctx.moveTo(px + pad, py + pad);
        ctx.lineTo(px + cellSize - pad, py + cellSize - pad);
        ctx.moveTo(px + cellSize - pad, py + pad);
        ctx.lineTo(px + pad, py + cellSize - pad);
        ctx.stroke();
      }
      ctx.restore();
    }

    // The board frame is the wrapper around the canvas.

  }, [gameState, settings, theme, board, lockedPaths, plannedPaths, animationsDisabled, hitstop, fatalMoveAnimating, deniedCells]);

  const handlePointerDown = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    lastPointerTypeRef.current = event.pointerType;
    if (!interactionEnabled || event.pointerType !== 'touch') return;
    const canvas = canvasRef.current;
    const rect = canvas?.getBoundingClientRect();
    if (!canvas || !rect) return;
    const contentLeft = rect.left + canvas.clientLeft;
    const contentTop = rect.top + canvas.clientTop;
    const x = ((event.clientX - contentLeft) / canvas.clientWidth) * canvas.width;
    const y = ((event.clientY - contentTop) / canvas.clientHeight) * canvas.height;
    const cellSize = canvas.width / (gameState.gridSize ?? settings.gridSize);
    const gridSize = gameState.gridSize ?? settings.gridSize;
    const cellX = Math.floor(x / cellSize);
    const cellY = Math.floor(y / cellSize);

    let startedSnakeId: string | undefined = undefined;
    if (settings.gestureDragEnabled !== false) {
      for (const snake of gameState.snakes) {
        if (!snake.isAlive) continue;
        if (snake.body.some(seg => seg.x === cellX && seg.y === cellY)) {
          startedSnakeId = snake.id;
          break;
        }
      }
    }

    pointerStartRef.current = {
      id: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      canvasX: x,
      canvasY: y,
      time: Date.now(),
      startedOnSnake: startedSnakeId,
    };
    isDraggingRef.current = false;

    if (settings.gestureLongPressEnabled !== false) {
      pointerTimerRef.current = setTimeout(() => {
        if (!isDraggingRef.current && pointerStartRef.current) {
          pointerStartRef.current = null;
          if (cellX >= 0 && cellX < gridSize && cellY >= 0 && cellY < gridSize) {
            if (onLongPress) {
              onLongPress({ x: cellX, y: cellY }, undefined, { gx: x / cellSize, gy: y / cellSize });
            }
          }
        }
        pointerTimerRef.current = null;
      }, 500);
    }

    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    const start = pointerStartRef.current;
    if (!start || start.id !== event.pointerId) return;
    const deltaX = event.clientX - start.x;
    const deltaY = event.clientY - start.y;
    if (Math.hypot(deltaX, deltaY) > 12) {
      if (pointerTimerRef.current) {
        clearTimeout(pointerTimerRef.current);
        pointerTimerRef.current = null;
      }
      isDraggingRef.current = true;
    }
  };

  const handlePointerUp = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    const start = pointerStartRef.current;
    pointerStartRef.current = null;
    if (pointerTimerRef.current) {
      clearTimeout(pointerTimerRef.current);
      pointerTimerRef.current = null;
    }
    if (!interactionEnabled || !start || start.id !== event.pointerId) return;

    const canvas = canvasRef.current;
    const rect = canvas?.getBoundingClientRect();
    if (!canvas || !rect) return;

    const contentLeft = rect.left + canvas.clientLeft;
    const contentTop = rect.top + canvas.clientTop;
    const contentRight = contentLeft + canvas.clientWidth;
    const contentBottom = contentTop + canvas.clientHeight;
    if (event.clientX < contentLeft || event.clientX > contentRight ||
      event.clientY < contentTop || event.clientY > contentBottom) return;

    const cellSize = canvas.width / (gameState.gridSize ?? settings.gridSize);
    const x = ((event.clientX - contentLeft) / canvas.clientWidth) * canvas.width;
    const y = ((event.clientY - contentTop) / canvas.clientHeight) * canvas.height;
    const gridSize = gameState.gridSize ?? settings.gridSize;
    const cellX = Math.floor(x / cellSize);
    const cellY = Math.floor(y / cellSize);

    if (cellX < 0 || cellX >= gridSize || cellY < 0 || cellY >= gridSize) return;

    if (isDraggingRef.current) {
      isDraggingRef.current = false;
      const deltaX = event.clientX - start.x;
      const deltaY = event.clientY - start.y;
      const dir: Direction = Math.abs(deltaX) > Math.abs(deltaY)
        ? (deltaX > 0 ? 'RIGHT' : 'LEFT')
        : (deltaY > 0 ? 'DOWN' : 'UP');

      const startCellX = Math.floor(start.canvasX / cellSize);
      const startCellY = Math.floor(start.canvasY / cellSize);
      const cellDist = Math.abs(cellX - startCellX) + Math.abs(cellY - startCellY);

      if (!localTwoPlayer) {
        // 1P and hotseat: restore one-step swipe (onDirection) for short drags
        if (cellDist <= 1 || !start.startedOnSnake) {
          if (settings.gestureSwipeEnabled !== false) {
            onDirection(dir, controlSeat);
          }
          return;
        }
        // Long drag on snake: full path
        if (start.startedOnSnake && settings.gestureDragEnabled !== false && onCellTap) {
          onCellTap({ x: cellX, y: cellY }, start.startedOnSnake as 'p1' | 'p2', { gx: x / cellSize, gy: y / cellSize });
        }
        return;
      } else {
        // Simultaneous 2P: board-swipe is retired (empty board drag does nothing)
        if (start.startedOnSnake) {
          if (cellDist <= 1) {
            // Short drag on snake in 2P: one direction step
            if (settings.gestureSwipeEnabled !== false) {
              onDirection(dir, start.startedOnSnake as 'p1' | 'p2');
            }
          } else {
            // Long drag on snake in 2P: full path
            if (settings.gestureDragEnabled !== false && onCellTap) {
              onCellTap({ x: cellX, y: cellY }, start.startedOnSnake as 'p1' | 'p2', { gx: x / cellSize, gy: y / cellSize });
            }
          }
        }
        return;
      }
    }

    if (onCellTap) {
      onCellTap({ x: cellX, y: cellY }, undefined, { gx: x / cellSize, gy: y / cellSize });
    }
  };

  const getCellFromMouseEvent = (event: React.MouseEvent<HTMLCanvasElement>): Position | null => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    if (!rect || rect.width === 0 || rect.height === 0) return null;
    const contentLeft = rect.left + canvas.clientLeft;
    const contentTop = rect.top + canvas.clientTop;
    if (
      event.clientX < contentLeft || event.clientX >= contentLeft + canvas.clientWidth ||
      event.clientY < contentTop || event.clientY >= contentTop + canvas.clientHeight
    ) return null;

    const gridSize = gameState.gridSize ?? settings.gridSize;
    const cellX = Math.floor(((event.clientX - contentLeft) / canvas.clientWidth) * gridSize);
    const cellY = Math.floor(((event.clientY - contentTop) / canvas.clientHeight) * gridSize);
    if (cellX < 0 || cellX >= gridSize || cellY < 0 || cellY >= gridSize) return null;
    return { x: cellX, y: cellY };
  };

  const is2dHd = theme.renderStyle === '2dhd';

  return (
    <div
      className="match-board relative flex items-center justify-center p-1.5 sm:p-2 transition-colors"
      style={{
        backgroundColor: board.frame,
        borderRadius: is2dHd ? '12px' : '4px',
        boxShadow: is2dHd
          ? `0 14px 34px ${rgba(board.insetShadowRgb, 0.24)}, inset 0 1px 0 rgba(255, 255, 255, 0.14)`
          : `4px 4px 0px ${rgba(board.insetShadowRgb, 0.35)}`,
      }}
    >
      <canvas
        ref={canvasRef}
        data-board-canvas="true"
        className="w-full h-full max-w-full aspect-square block cursor-pointer"
        style={{
          borderRadius: is2dHd ? '8px' : '2px',
          imageRendering: is2dHd ? 'auto' : 'pixelated',
        }}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={() => { pointerStartRef.current = null; }}
        onClick={(e) => {
          if (lastPointerTypeRef.current === 'touch') return;
          if (e.button !== 0) return;
          const cell = getCellFromMouseEvent(e);
          if (cell && onCellClick) onCellClick(cell, e);
        }}
        onDoubleClick={(e) => {
          if (lastPointerTypeRef.current === 'touch') return;
          if (e.button !== 0) return;
          const cell = getCellFromMouseEvent(e);
          if (cell && onCellDoubleClick) onCellDoubleClick(cell, e);
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          if (lastPointerTypeRef.current === 'touch') return;
          if (onCellContextMenu) onCellContextMenu(e);
        }}
      />
    </div>
  );
};

function isReverseDirection(current: Direction, next: Direction): boolean {
  return (current === 'UP' && next === 'DOWN') ||
    (current === 'DOWN' && next === 'UP') ||
    (current === 'LEFT' && next === 'RIGHT') ||
    (current === 'RIGHT' && next === 'LEFT');
}

// Helper: Render Snake Body & Head
function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

function renderSnake(
  ctx: CanvasRenderingContext2D,
  snake: Snake,
  cellSize: number,
  bodyColor: string,
  headColor: string,
  accentColor: string,
  markedSeatIndex: number | undefined,
  lungeFatalMove: boolean = false,
  board: GraphicsTheme['board'],
  is2dHd: boolean = false,
  renderAsAlive: boolean = true,
) {
  if (snake.body.length === 0) return;

  const tailIdx = snake.body.length - 1;
  const opacity = renderAsAlive ? 1 : 0.72;
  ctx.save();
  ctx.globalAlpha = opacity;

  // Render body segments from tail to neck.
  for (let i = tailIdx; i >= 1; i--) {
    const seg = snake.body[i];
    const prevSeg = snake.body[i - 1];
    const px = seg.x * cellSize;
    const py = seg.y * cellSize;
    const isTailTip = i === tailIdx && tailIdx > 1;

    if (is2dHd) {
      ctx.fillStyle = rgba(board.insetShadowRgb, 0.18);
      if (isTailTip) {
        const tSize = cellSize * 0.56;
        const tOff = (cellSize - tSize) / 2;
        drawRoundedRect(ctx, px + tOff, py + tOff + cellSize * 0.04, tSize, tSize, cellSize * 0.09);
        ctx.fill();
      } else {
        drawRoundedRect(ctx, px + cellSize * 0.05, py + cellSize * 0.08, cellSize * 0.9, cellSize * 0.9, cellSize * 0.11);
        ctx.fill();
      }
    }

    if (isTailTip) {
      const tSize = cellSize * 0.56;
      const tOff = (cellSize - tSize) / 2;
      ctx.fillStyle = bodyColor;
      if (is2dHd) {
        drawRoundedRect(ctx, px + tOff, py + tOff, tSize, tSize, cellSize * 0.09);
        ctx.fill();
        ctx.fillStyle = accentColor;
        const inner = tSize * 0.38;
        const innerOff = (cellSize - inner) / 2;
        drawRoundedRect(ctx, px + innerOff, py + innerOff, inner, inner, cellSize * 0.05);
        ctx.fill();
      } else {
        ctx.fillRect(px + tOff, py + tOff, tSize, tSize);
        ctx.fillStyle = accentColor;
        const inner = tSize * 0.42;
        const innerOff = (cellSize - inner) / 2;
        ctx.fillRect(px + innerOff, py + innerOff, inner, inner);
      }
    } else {
      ctx.fillStyle = bodyColor;
      if (is2dHd) {
        drawRoundedRect(ctx, px + cellSize * 0.05, py + cellSize * 0.05, cellSize * 0.9, cellSize * 0.9, cellSize * 0.11);
        ctx.fill();
        ctx.fillStyle = 'rgba(255, 255, 255, 0.18)';
        drawRoundedRect(ctx, px + cellSize * 0.08, py + cellSize * 0.07, cellSize * 0.84, cellSize * 0.3, cellSize * 0.05);
        ctx.fill();
        ctx.fillStyle = accentColor;
        ctx.globalAlpha = opacity * 0.65;
        drawRoundedRect(ctx, px + cellSize * 0.34, py + cellSize * 0.34, cellSize * 0.32, cellSize * 0.32, cellSize * 0.05);
        ctx.fill();
        ctx.globalAlpha = opacity;
      } else {
        ctx.fillRect(px + cellSize * 0.03, py + cellSize * 0.03, cellSize * 0.94, cellSize * 0.94);
        ctx.fillStyle = accentColor;
        ctx.fillRect(px + cellSize * 0.19, py + cellSize * 0.19, cellSize * 0.62, cellSize * 0.62);
      }
    }

    // Connection seam / bridge to previous segment.
    if (prevSeg) {
      ctx.fillStyle = bodyColor;
      const seam = cellSize * 0.125;
      if (seg.x !== prevSeg.x) {
        const minX = Math.min(seg.x, prevSeg.x);
        ctx.fillRect((minX + 1) * cellSize - seam / 2, py + cellSize * 0.24, seam, cellSize * 0.52);
      } else if (seg.y !== prevSeg.y) {
        const minY = Math.min(seg.y, prevSeg.y);
        ctx.fillRect(px + cellSize * 0.24, (minY + 1) * cellSize - seam / 2, cellSize * 0.52, seam);
      }
    }
  }

  // Render head (with fatal move lunge offset if playing back the fatal move).
  const head = snake.body[0];
  const lungeOffset = lungeFatalMove ? Math.round(cellSize * 0.42) : 0;
  const lungeDx = snake.direction === 'LEFT' ? -lungeOffset : snake.direction === 'RIGHT' ? lungeOffset : 0;
  const lungeDy = snake.direction === 'UP' ? -lungeOffset : snake.direction === 'DOWN' ? lungeOffset : 0;
  const hx = head.x * cellSize + lungeDx;
  const hy = head.y * cellSize + lungeDy;

  if (lungeFatalMove) {
    ctx.fillStyle = bodyColor;
    ctx.fillRect(head.x * cellSize + cellSize * 0.06, head.y * cellSize + cellSize * 0.06, cellSize * 0.88, cellSize * 0.88);
  }

  if (is2dHd) {
    ctx.fillStyle = rgba(board.insetShadowRgb, 0.22);
    drawRoundedRect(ctx, hx + cellSize * 0.03, hy + cellSize * 0.07, cellSize * 0.94, cellSize * 0.94, cellSize * 0.125);
    ctx.fill();
    ctx.fillStyle = headColor;
    drawRoundedRect(ctx, hx + cellSize * 0.03, hy + cellSize * 0.03, cellSize * 0.94, cellSize * 0.94, cellSize * 0.125);
    ctx.fill();
    ctx.fillStyle = 'rgba(255, 255, 255, 0.22)';
    drawRoundedRect(ctx, hx + cellSize * 0.08, hy + cellSize * 0.05, cellSize * 0.84, cellSize * 0.3, cellSize * 0.06);
    ctx.fill();
  } else {
    ctx.fillStyle = headColor;
    ctx.fillRect(hx + cellSize * 0.02, hy + cellSize * 0.02, cellSize * 0.96, cellSize * 0.96);
  }

  const eyeSize = Math.max(3.5, cellSize * 0.14);
  const edge = is2dHd ? cellSize * 0.08 : cellSize * 0.05;
  const spread = cellSize * 0.3;
  const c = cellSize / 2;

  if (markedSeatIndex !== undefined) {
    ctx.fillStyle = accentColor;
    for (const [dx, dy] of SEAT_PIPS[markedSeatIndex] ?? []) {
      const pipX = hx + c + dx * (cellSize / 32);
      const pipY = hy + c + dy * (cellSize / 32);
      if (is2dHd) {
        ctx.beginPath();
        ctx.arc(pipX, pipY, cellSize * 0.035, 0, Math.PI * 2);
        ctx.fill();
      } else {
        const pipSize = cellSize * 0.07;
        ctx.fillRect(pipX - pipSize / 2, pipY - pipSize / 2, pipSize, pipSize);
      }
    }
  }

  const drawEye = (ex: number, ey: number) => {
    ctx.fillStyle = accentColor;
    if (is2dHd) {
      ctx.beginPath();
      ctx.arc(ex + eyeSize / 2, ey + eyeSize / 2, eyeSize * 0.6, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#1C1411';
      ctx.beginPath();
      ctx.arc(ex + eyeSize / 2, ey + eyeSize / 2, eyeSize * 0.28, 0, Math.PI * 2);
      ctx.fill();
    } else {
      ctx.fillRect(ex, ey, eyeSize, eyeSize);
    }
  };

  if (snake.direction === 'UP') {
    drawEye(hx + c - spread / 2 - eyeSize / 2, hy + edge);
    drawEye(hx + c + spread / 2 - eyeSize / 2, hy + edge);
  } else if (snake.direction === 'DOWN') {
    drawEye(hx + c - spread / 2 - eyeSize / 2, hy + cellSize - edge - eyeSize);
    drawEye(hx + c + spread / 2 - eyeSize / 2, hy + cellSize - edge - eyeSize);
  } else if (snake.direction === 'LEFT') {
    drawEye(hx + edge, hy + c - spread / 2 - eyeSize / 2);
    drawEye(hx + edge, hy + c + spread / 2 - eyeSize / 2);
  } else {
    drawEye(hx + cellSize - edge - eyeSize, hy + c - spread / 2 - eyeSize / 2);
    drawEye(hx + cellSize - edge - eyeSize, hy + c + spread / 2 - eyeSize / 2);
  }

  ctx.restore();
}

const SEAT_PIPS = [
  [[0, 0]],
  [[-3, -3], [3, 3]],
  [[-4, -4], [0, 0], [4, 4]],
  [[-3, -3], [3, -3], [-3, 3], [3, 3]],
] as const;

function renderDeathMarker(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  cellSize: number,
  direction: Direction = 'RIGHT',
  color: string,
) {
  ctx.save();
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = 2;
  ctx.strokeRect(x + cellSize * 0.03, y + cellSize * 0.03, cellSize * 0.94, cellSize * 0.94);

  const cx = x + cellSize / 2;
  const cy = y + cellSize / 2;
  const pad = cellSize * 0.09;
  const tipOffset = cellSize / 2 - pad;
  const tailOffset = cellSize / 2 - pad - 1;
  const wingSpan = Math.round(cellSize * 0.25);
  const headLen = Math.round(cellSize * 0.26);

  ctx.lineWidth = 3;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  ctx.beginPath();
  if (direction === 'LEFT') {
    const tipX = cx - tipOffset;
    const endX = cx + tailOffset;
    ctx.moveTo(endX, cy);
    ctx.lineTo(tipX + 2, cy);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(tipX, cy);
    ctx.lineTo(tipX + headLen, cy - wingSpan);
    ctx.lineTo(tipX + headLen, cy + wingSpan);
    ctx.closePath();
    ctx.fill();
  } else if (direction === 'RIGHT') {
    const tipX = cx + tipOffset;
    const endX = cx - tailOffset;
    ctx.moveTo(endX, cy);
    ctx.lineTo(tipX - 2, cy);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(tipX, cy);
    ctx.lineTo(tipX - headLen, cy - wingSpan);
    ctx.lineTo(tipX - headLen, cy + wingSpan);
    ctx.closePath();
    ctx.fill();
  } else if (direction === 'UP') {
    const tipY = cy - tipOffset;
    const endY = cy + tailOffset;
    ctx.moveTo(cx, endY);
    ctx.lineTo(cx, tipY + 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(cx, tipY);
    ctx.lineTo(cx - wingSpan, tipY + headLen);
    ctx.lineTo(cx + wingSpan, tipY + headLen);
    ctx.closePath();
    ctx.fill();
  } else {
    const tipY = cy + tipOffset;
    const endY = cy - tailOffset;
    ctx.moveTo(cx, endY);
    ctx.lineTo(cx, tipY - 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(cx, tipY);
    ctx.lineTo(cx - wingSpan, tipY - headLen);
    ctx.lineTo(cx + wingSpan, tipY - headLen);
    ctx.closePath();
    ctx.fill();
  }
  ctx.restore();
}

function renderToken(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  cellSize: number,
  board: GraphicsTheme['board'],
  is2dHd: boolean,
  pulse: number,
) {
  const cx = x + cellSize / 2;
  const cy = y + cellSize / 2;
  const r = cellSize * 0.4 * pulse;

  if (is2dHd) {
    ctx.save();
    ctx.fillStyle = rgba(board.insetShadowRgb, 0.22);
    ctx.beginPath();
    ctx.ellipse(cx, cy + r * 0.85, r * 0.72, r * 0.28, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  ctx.save();
  ctx.fillStyle = board.token;
  ctx.beginPath();
  ctx.moveTo(cx, cy - r);
  ctx.lineTo(cx + r, cy);
  ctx.lineTo(cx, cy + r);
  ctx.lineTo(cx - r, cy);
  ctx.closePath();
  ctx.fill();

  ctx.strokeStyle = board.tokenOutline;
  ctx.lineWidth = is2dHd ? 2 : 1.5;
  ctx.stroke();

  if (is2dHd) {
    ctx.fillStyle = board.tokenBlink;
    ctx.globalAlpha = 0.78;
    ctx.beginPath();
    ctx.moveTo(cx, cy - r + 2);
    ctx.lineTo(cx, cy);
    ctx.lineTo(cx - r + 2, cy);
    ctx.closePath();
    ctx.fill();
  }
  ctx.restore();
}

function renderWallCell(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  cellSize: number,
  board: GraphicsTheme['board'],
  is2dHd: boolean,
) {
  ctx.fillStyle = board.wallOuter;
  ctx.fillRect(x, y, cellSize, cellSize);
  ctx.fillStyle = board.wallInset;
  if (is2dHd) {
    drawRoundedRect(ctx, x + cellSize * 0.06, y + cellSize * 0.06, cellSize * 0.88, cellSize * 0.88, cellSize * 0.06);
    ctx.fill();
    ctx.fillStyle = 'rgba(255, 255, 255, 0.08)';
    ctx.fillRect(x + cellSize * 0.06, y + cellSize * 0.06, cellSize * 0.88, 2);
  } else {
    ctx.fillRect(x + cellSize * 0.06, y + cellSize * 0.06, cellSize * 0.88, cellSize * 0.88);
    ctx.fillStyle = board.shrinkCore;
    ctx.fillRect(x + cellSize * 0.19, y + cellSize * 0.19, cellSize * 0.62, cellSize * 0.62);
  }
}

function renderRattleWall(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  cellSize: number,
  color: string,
  board: GraphicsTheme['board'],
  is2dHd: boolean,
) {
  const tSize = cellSize * 0.55;
  const tOff = (cellSize - tSize) / 2;
  if (is2dHd) {
    ctx.fillStyle = rgba(board.insetShadowRgb, 0.18);
    drawRoundedRect(ctx, x + tOff, y + tOff + cellSize * 0.04, tSize, tSize, cellSize * 0.08);
    ctx.fill();
    ctx.fillStyle = color;
    drawRoundedRect(ctx, x + tOff, y + tOff, tSize, tSize, cellSize * 0.08);
    ctx.fill();
  } else {
    ctx.fillStyle = color;
    ctx.fillRect(x + tOff, y + tOff, tSize, tSize);
  }
}

function renderTelegraphCell(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  cellSize: number,
  board: GraphicsTheme['board'],
  is2dHd: boolean,
) {
  ctx.save();
  ctx.fillStyle = board.telegraphOuter;
  ctx.globalAlpha = is2dHd ? 0.38 : 0.85;
  ctx.fillRect(x + cellSize * 0.03, y + cellSize * 0.03, cellSize * 0.94, cellSize * 0.94);
  ctx.globalAlpha = 1;
  ctx.strokeStyle = board.telegraphOuter;
  ctx.lineWidth = 2;
  ctx.strokeRect(x + cellSize * 0.06, y + cellSize * 0.06, cellSize * 0.88, cellSize * 0.88);
  ctx.restore();
}
