import React, { PointerEvent as ReactPointerEvent, useEffect, useRef, useState } from 'react';
import { Direction, GameSettings, GameState, Position } from '../types/game';
import type { HitstopInfo } from '../game/engine';
import { rgba, type GraphicsTheme } from '../game/themes';
import { drawCanvasBoard } from './CanvasBoardFallback';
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

export type BoardRenderProps = Pick<GameBoardProps,
  | 'gameState' | 'settings' | 'theme' | 'lockedPaths' | 'plannedPaths'
  | 'animationsDisabled' | 'hitstop' | 'fatalMoveAnimating' | 'deniedCells'
>;

export const GameBoard: React.FC<GameBoardProps> = ({
  gameState, settings, theme, lockedPaths, plannedPaths, controlSeat, onDirection, interactionEnabled,
  localTwoPlayer = false,
  onLongPress,
  tapToPathfind = false,
  onCellTap,
  animationsDisabled = false,
  hitstop = null,
  fatalMoveAnimating,
  deniedCells,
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

  const [useFallback, setUseFallback] = useState(false);
  const rendererRef = useRef<ReturnType<typeof import('./threeBoardRenderer').createThreeBoardRenderer> | null>(null);
  const latestProps = useRef<BoardRenderProps | null>(null);

  useEffect(() => {
    const props = { gameState, settings, theme, lockedPaths, plannedPaths, animationsDisabled, hitstop, fatalMoveAnimating, deniedCells };
    latestProps.current = props;
    if (useFallback) {
      if (canvasRef.current) drawCanvasBoard(canvasRef.current, props);
    } else {
      rendererRef.current?.update(props);
    }
  }, [gameState, settings, theme, lockedPaths, plannedPaths, animationsDisabled, hitstop, fatalMoveAnimating, deniedCells, useFallback]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || useFallback) return;
    let active = true;
    import('./threeBoardRenderer').then(({ createThreeBoardRenderer }) => {
      if (!active) return;
      const renderer = createThreeBoardRenderer(canvas);
      rendererRef.current = renderer;
      if (latestProps.current) renderer.update(latestProps.current);
    }).catch(() => {
      if (active) setUseFallback(true);
    });
    return () => {
      active = false;
      rendererRef.current?.dispose();
      rendererRef.current = null;
    };
  }, [useFallback]);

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
        key={useFallback ? 'canvas2d' : 'webgl'}
        ref={canvasRef}
        data-board-canvas="true"
        className="w-full h-full max-w-full aspect-square block cursor-pointer"
        style={{
          borderRadius: is2dHd ? '8px' : '2px',
          imageRendering: 'auto',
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
