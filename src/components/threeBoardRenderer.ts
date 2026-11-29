import {
  BufferGeometry, CircleGeometry, Color, DynamicDrawUsage, ExtrudeGeometry, Float32BufferAttribute,
  InstancedMesh, Matrix4, MeshBasicMaterial, OrthographicCamera, PlaneGeometry, Scene,
  Shape, ShapeGeometry, WebGLRenderer, type ColorRepresentation,
} from 'three';
import { resolveSnakeShades } from '../game/themes';
import type { Direction, Position } from '../types/game';
import type { BoardRenderProps } from './GameBoard';

// The camera looks from positive Z toward the origin. One world unit is one board cell.
export function cellToWorld(cell: Position, gridSize: number): Position {
  return { x: cell.x + 0.5 - gridSize / 2, y: gridSize / 2 - cell.y - 0.5 };
}

export function boardAnimation(now: number, animationsDisabled: boolean) {
  return {
    telegraphVisible: animationsDisabled || Math.floor(now / 200) % 2 === 0,
    tokenPulse: animationsDisabled ? 1 : 0.94 + 0.06 * Math.sin(now / 240),
    endpointAlpha: animationsDisabled ? 0.25 : 0.18 + 0.12 * Math.sin(now / 200),
  };
}

function rgbColor([r, g, b]: readonly number[]): number {
  return (r << 16) | (g << 8) | b;
}

function sameCell(a: Position, b: Position | undefined) {
  return !!b && a.x === b.x && a.y === b.y;
}

interface PathDescriptor {
  cells: Position[];
  color: number;
  firstPlayer: boolean;
}

export function describeBoard(props: BoardRenderProps) {
  const { gameState, settings, theme, plannedPaths, lockedPaths, hitstop } = props;
  const { snakes, ringInset, telegraphRingInset } = gameState;
  const gridSize = gameState.gridSize ?? settings.gridSize;
  const shrinkWalls: Position[] = [];
  const telegraph: Position[] = [];
  for (let y = 0; y < gridSize; y++) {
    for (let x = 0; x < gridSize; x++) {
      const edgeDistance = Math.min(x, y, gridSize - 1 - x, gridSize - 1 - y);
      if (edgeDistance < ringInset) {
        shrinkWalls.push({ x, y });
      } else if (gameState.isTelegraphingShrink && (
        x === telegraphRingInset - 1 || x === gridSize - telegraphRingInset ||
        y === telegraphRingInset - 1 || y === gridSize - telegraphRingInset
      )) {
        telegraph.push({ x, y });
      }
    }
  }

  const shades = snakes.map((snake, seat) => resolveSnakeShades(theme, snake, seat));
  const ownerShades = new Map(snakes.map((snake, seat) => [snake.id, shades[seat]]));
  const rattleWalls = (gameState.rattleWalls ?? []).map(cell => ({
    cell, color: ownerShades.get(cell.ownerId ?? '')?.rattleWall ?? theme.board.rattleFallback,
  }));
  const rattleCells = new Set(rattleWalls.map(({ cell }) => `${cell.x},${cell.y}`));
  const campaignWalls = (gameState.walls ?? []).filter(cell => !rattleCells.has(`${cell.x},${cell.y}`));

  const planned: PathDescriptor[] = [];
  const locked: PathDescriptor[] = [];
  const deathCells = hitstop?.kind === 'DEATH' || hitstop?.kind === 'BOSS_DEATH' ? hitstop.flashCells : [];
  const deathMarkers: { cell: Position; direction: Direction }[] = [];
  const bodies = snakes.map((snake, seat) => {
    const palette = shades[seat];
    const committed = lockedPaths?.[snake.id];
    const cells = committed ?? plannedPaths?.[snake.id];
    if (cells?.length) {
      (committed ? locked : planned).push({ cells, color: rgbColor(palette.pathRgb), firstPlayer: snake.id === 'p1' });
    }
    const fatal = !snake.isAlive && !!props.fatalMoveAnimating?.includes(snake.id);
    const flashing = deathCells.some(cell => sameCell(cell, snake.body[0]) || sameCell(cell, snake.deathPosition));
    const alive = snake.isAlive || fatal || flashing;
    const head = snake.body[0] ?? snake.deathPosition;
    if (!alive && head) deathMarkers.push({ cell: head, direction: snake.direction });
    return {
      snake, seat, fatal, opacity: alive ? 1 : 0.72, seatPip: alive ? palette.seatPip : undefined,
      body: alive ? palette.body : theme.board.deadSnake,
      head: alive ? palette.head : theme.board.deadSnake,
      accent: alive ? palette.accent : theme.board.deadSnake,
    };
  });

  const clampCell = ({ x, y }: Position) => ({
    x: Math.max(0, Math.min(gridSize - 1, x)), y: Math.max(0, Math.min(gridSize - 1, y)),
  });
  const dartTrail = hitstop?.kind === 'DART' ? (gameState.dartTrail ?? []).flatMap(trail => {
    const color = ownerShades.get(trail.snakeId)?.dartTrail ?? theme.board.dartFallback;
    return trail.cells.map((cell, index) => ({
      cell: clampCell(cell), color, opacity: 0.25 + index / Math.max(1, trail.cells.length) * 0.35,
    }));
  }) : [];
  return {
    gridSize, shrinkWalls, telegraph, campaignWalls, rattleWalls, tokens: gameState.tokens,
    planned, locked, bodies, deathMarkers, deathFlash: deathCells.map(clampCell), dartTrail,
    deniedCells: props.deniedCells ?? [],
  };
}

type Board = ReturnType<typeof describeBoard>;

function roundedSquare(half: number, radius: number) {
  const shape = new Shape();
  const inset = half - radius;
  shape.moveTo(-inset, -half);
  shape.lineTo(inset, -half);
  shape.quadraticCurveTo(half, -half, half, -inset);
  shape.lineTo(half, inset);
  shape.quadraticCurveTo(half, half, inset, half);
  shape.lineTo(-inset, half);
  shape.quadraticCurveTo(-half, half, -half, inset);
  shape.lineTo(-half, -inset);
  shape.quadraticCurveTo(-half, -half, -inset, -half);
  return shape;
}

function raisedBlock() {
  const geometry = new ExtrudeGeometry(roundedSquare(0.465, 0.095), {
    depth: 0.055, bevelEnabled: true, bevelSegments: 2, bevelSize: 0.035, bevelThickness: 0.035,
    curveSegments: 5,
  });
  // A fixed upper-left light on the bevel keeps the top face in the exact theme color.
  const normals = geometry.getAttribute('normal');
  const colors: number[] = [];
  for (let i = 0; i < normals.count; i++) {
    const light = 0.68 + 0.32 * normals.getZ(i) + 0.22 * (normals.getY(i) - normals.getX(i));
    colors.push(light, light, light);
  }
  geometry.setAttribute('color', new Float32BufferAttribute(colors, 3));
  return geometry;
}

function softShadow() {
  // An opaque center and a feathered outer ring, both made of triangles.
  const rim = roundedSquare(0.5, 0.22).getPoints(6).slice(0, -1);
  const positions = [0, 0, 0];
  const colors = [1, 1, 1, 1];
  const indices: number[] = [];
  for (const scale of [0.80, 1]) {
    for (const p of rim) {
      positions.push(p.x * scale, p.y * scale, 0);
      colors.push(1, 1, 1, scale === 1 ? 0 : 1);
    }
  }
  for (let i = 0; i < rim.length; i++) {
    const a = 1 + i, b = 1 + (i + 1) % rim.length;
    indices.push(0, a, b, a, a + rim.length, b + rim.length, a, b + rim.length, b);
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new Float32BufferAttribute(positions, 3));
  geometry.setAttribute('color', new Float32BufferAttribute(colors, 4));
  geometry.setIndex(indices);
  return geometry;
}

function triangles(vertices: number[]) {
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new Float32BufferAttribute(vertices, 3));
  return geometry;
}

function outline(thickness: number, reticle = false) {
  const vertices: number[] = [];
  const rect = (l: number, b: number, r: number, t: number) =>
    vertices.push(l, b, 0, r, b, 0, r, t, 0, l, b, 0, r, t, 0, l, t, 0);
  const inset = 0.5 - thickness;
  rect(-0.5, -0.5, 0.5, -inset);
  rect(-0.5, inset, 0.5, 0.5);
  rect(-0.5, -inset, -inset, inset);
  rect(inset, -inset, 0.5, inset);
  if (reticle) {
    for (const x of [-inset, inset]) {
      for (const y of [-inset, inset]) {
        const endX = x - Math.sign(x) * 0.11;
        const endY = y - Math.sign(y) * 0.11;
        rect(Math.min(x, endX), y - 0.012, Math.max(x, endX), y + 0.012);
        rect(x - 0.012, Math.min(y, endY), x + 0.012, Math.max(y, endY));
      }
    }
    rect(-0.045, -0.045, 0.045, 0.045);
  }
  return triangles(vertices);
}

function hatching() {
  const vertices: number[] = [];
  // Clip each diagonal strip to the unit square before instancing it across the path.
  for (let low = -1; low < 1; low += 0.09 / 0.84) {
    const high = Math.min(1, low + 0.032);
    const lowLeft = Math.max(-0.5, low - 0.5), lowRight = Math.min(0.5, low + 0.5);
    const highLeft = Math.max(-0.5, high - 0.5), highRight = Math.min(0.5, high + 0.5);
    vertices.push(lowLeft, low - lowLeft, 0, lowRight, low - lowRight, 0, highRight, high - highRight, 0,
      lowLeft, low - lowLeft, 0, highRight, high - highRight, 0, highLeft, high - highLeft, 0);
  }
  return triangles(vertices);
}

function createGeometries() {
  return {
    square: new PlaneGeometry(1, 1), round: new ShapeGeometry(roundedSquare(0.5, 0.13), 6),
    block: raisedBlock(), disc: new CircleGeometry(0.5, 32), shadow: softShadow(),
    outline: outline(0.033), thinOutline: outline(0.018), reticle: outline(0.035, true), hatch: hatching(),
    facet: triangles([0, 0, 0, 0, 0.5, 0, -0.5, 0, 0]),
    arrow: triangles([
      -0.4, -0.025, 0, 0.15, -0.025, 0, 0.15, 0.025, 0,
      -0.4, -0.025, 0, 0.15, 0.025, 0, -0.4, 0.025, 0,
      0.41, 0, 0, 0.15, 0.25, 0, 0.15, -0.25, 0,
    ]),
  };
}

type Geometry = keyof ReturnType<typeof createGeometries>;
type Motion = 'static' | 'token' | 'telegraph' | 'endpoint';
type Brush = (
  shape: Geometry, color: ColorRepresentation, width?: number, height?: number,
  options?: { dx?: number; dy?: number; angle?: number; opacity?: number; level?: number },
) => void;
type PaintCell = (cell: Position, order: number, motion?: Motion) => Brush;

interface Instance {
  center: Position;
  dx: number;
  dy: number;
  width: number;
  height: number;
  angle: number;
  color: ColorRepresentation;
}

interface Batch {
  geometry: BufferGeometry;
  material: MeshBasicMaterial;
  motion: Motion;
  order: number;
  instances: Instance[];
  mesh?: InstancedMesh<BufferGeometry, MeshBasicMaterial>;
}

class BoardMeshes {
  private readonly geometries = createGeometries();
  private readonly materials = new Map<string, MeshBasicMaterial>();
  private readonly batches = new Map<string, Batch>();
  private readonly animated: Batch[] = [];
  private readonly matrix = new Matrix4();
  private readonly tint = new Color();

  constructor(private readonly scene: Scene) {}

  begin() {
    for (const batch of this.batches.values()) batch.instances.length = 0;
    this.animated.length = 0;
  }

  // Batch by paint order as well as geometry so translucent overlays blend like the board layers.
  at(center: Position, order: number, motion: Motion = 'static'): Brush {
    return (shape, color, width = 1, height = width, options = {}) => {
      const { dx = 0, dy = 0, angle = 0, opacity = 1, level = 0 } = options;
      const layer = order + level;
      const key = `${shape}/${layer}/${opacity}/${motion}`;
      let batch = this.batches.get(key);
      if (!batch) {
        const geometry = this.geometries[shape];
        const vertexColors = geometry.hasAttribute('color');
        const materialKey = `${vertexColors}/${motion === 'endpoint' ? 'endpoint' : opacity}`;
        let material = this.materials.get(materialKey);
        if (!material) {
          material = new MeshBasicMaterial({ vertexColors, transparent: true, depthTest: false, depthWrite: false, opacity });
          this.materials.set(materialKey, material);
        }
        batch = { geometry, material, motion, order: layer, instances: [] };
        this.batches.set(key, batch);
      }
      batch.instances.push({ center, dx, dy, width, height, angle, color });
    };
  }

  private transforms(batch: Batch, mesh: InstancedMesh, pulse: number) {
    batch.instances.forEach(({ center, dx, dy, width, height, angle }, index) => {
      const cos = Math.cos(angle), sin = Math.sin(angle);
      this.matrix.set(
        cos * width * pulse, -sin * height * pulse, 0, center.x + dx * pulse,
        sin * width * pulse,  cos * height * pulse, 0, center.y + dy * pulse,
        0, 0, 1, batch.order * 0.01,
        0, 0, 0, 1,
      );
      mesh.setMatrixAt(index, this.matrix);
    });
    mesh.instanceMatrix.needsUpdate = true;
  }

  commit() {
    for (const batch of this.batches.values()) {
      const count = batch.instances.length;
      if (!count) {
        if (batch.mesh) batch.mesh.visible = false;
        continue;
      }
      let mesh = batch.mesh;
      if (!mesh || mesh.instanceMatrix.count < count) {
        if (mesh) {
          this.scene.remove(mesh);
          mesh.dispose();
        }
        mesh = new InstancedMesh(batch.geometry, batch.material, 2 ** Math.ceil(Math.log2(count)));
        mesh.instanceMatrix.setUsage(DynamicDrawUsage);
        mesh.frustumCulled = false;
        mesh.renderOrder = batch.order;
        this.scene.add(mesh);
        batch.mesh = mesh;
      }
      mesh.count = count;
      mesh.visible = true;
      for (let i = 0; i < count; i++) mesh.setColorAt(i, this.tint.set(batch.instances[i].color));
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      this.transforms(batch, mesh, 1);
      if (batch.motion !== 'static') this.animated.push(batch);
    }
  }

  animate(frame: ReturnType<typeof boardAnimation>) {
    for (const batch of this.animated) {
      const mesh = batch.mesh!;
      switch (batch.motion) {
        case 'token': this.transforms(batch, mesh, frame.tokenPulse); break;
        case 'telegraph': mesh.visible = frame.telegraphVisible; break;
        case 'endpoint': batch.material.opacity = frame.endpointAlpha; break;
      }
    }
  }

  dispose() {
    for (const { mesh } of this.batches.values()) mesh?.dispose();
    for (const material of this.materials.values()) material.dispose();
    for (const geometry of Object.values(this.geometries)) geometry.dispose();
    this.scene.clear();
  }
}

type Palette = BoardRenderProps['theme']['board'];

function drawFloor(meshes: BoardMeshes, at: PaintCell, size: number, board: Palette, hd: boolean) {
  const shadow = rgbColor(board.insetShadowRgb);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const paint = at({ x, y }, 0);
      paint('square', (x + y) % 2 === 0 ? board.background : board.alternateBackground);
      if (hd) {
        paint('square', 'white', 0.97, 0.023, { dy: 0.47, opacity: 0.28, level: 1 });
        paint('square', 'white', 0.023, 0.95, { dx: -0.47, opacity: 0.28, level: 1 });
        paint('square', shadow, 0.97, 0.023, { dy: -0.47, opacity: 0.06, level: 1 });
      }
    }
  }
  // Three's Color reads CSS RGB but leaves CSS alpha to the material.
  const rgba = /^rgba\(([^)]+),\s*([\d.]+)\)$/.exec(board.grid);
  const ink = rgba ? `rgb(${rgba[1]})` : board.grid;
  const opacity = rgba ? Number(rgba[2]) : 1;
  for (let i = 0; i <= size; i++) {
    const offset = i - size / 2;
    meshes.at({ x: offset, y: 0 }, 2)('square', ink, 1 / 64, size, { opacity });
    meshes.at({ x: 0, y: offset }, 2)('square', ink, size, 1 / 64, { opacity });
  }
}

function drawWall(paint: Brush, board: Palette, hd: boolean) {
  paint('square', board.wallOuter);
  paint(hd ? 'shadow' : 'square', rgbColor(board.insetShadowRgb), 0.91, 0.91,
    { dx: hd ? 0 : 0.025, dy: -0.025, level: 1, opacity: 0.4 });
  paint(hd ? 'block' : 'square', board.wallInset, 0.88, 0.88, { level: 2 });
  if (!hd) paint('square', board.shrinkCore, 0.62, 0.62, { level: 3 });
}

const SEAT_PIPS = [
  [[0, 0]], [[-3, -3], [3, 3]], [[-4, -4], [0, 0], [4, 4]], [[-3, -3], [3, -3], [-3, 3], [3, 3]],
] as const;

const FACING: Record<Direction, Position> = {
  UP: { x: 0, y: 1 }, DOWN: { x: 0, y: -1 }, LEFT: { x: -1, y: 0 }, RIGHT: { x: 1, y: 0 },
};

function drawSnake(at: PaintCell, order: number, body: Board['bodies'][number], hd: boolean, shadow: number) {
  const { snake, seat, seatPip, fatal, opacity, accent } = body;
  if (!snake.body.length) return;
  const solid = hd ? 'block' : 'square';
  const flat = hd ? 'round' : 'square';
  const shade = hd ? 'shadow' : 'square';
  const tail = snake.body.length - 1;
  for (let i = tail; i >= 1; i--) {
    const cell = snake.body[i], previous = snake.body[i - 1];
    const paint = at(cell, order);
    if (cell.x !== previous.x) {
      paint('square', body.body, 0.125, 0.52, { dx: Math.min(cell.x, previous.x) + 0.5 - cell.x, opacity });
    } else if (cell.y !== previous.y) {
      paint('square', body.body, 0.52, 0.125, { dy: cell.y - Math.min(cell.y, previous.y) - 0.5, opacity });
    }
    const tip = i === tail && tail > 1;
    const width = tip ? 0.56 : hd ? 0.9 : 0.94;
    const inner = tip ? width * (hd ? 0.38 : 0.42) : hd ? 0.32 : 0.62;
    paint(shade, shadow, width, width, { dx: hd ? 0 : 0.025, dy: -0.04, opacity: opacity * 0.3, level: 1 });
    paint(solid, body.body, width, width, { opacity, level: 2 });
    paint(flat, accent, inner, inner, { opacity: hd && !tip ? opacity * 0.65 : opacity, level: 3 });
    if (hd && !tip) paint('round', 'white', 0.84, 0.28, { dy: 0.27, opacity: opacity * 0.18, level: 4 });
  }
  const facing = FACING[snake.direction] ?? FACING.RIGHT;
  const head = snake.body[0];
  const lunge = fatal ? 27 / 64 : 0;
  if (fatal) at(head, order)('square', body.body, 0.88);
  const paint = at({ x: head.x + facing.x * lunge, y: head.y - facing.y * lunge }, order + 5);
  const width = hd ? 0.94 : 0.96;
  paint(shade, shadow, width, width, { dx: hd ? 0 : 0.025, dy: -0.04, opacity: opacity * 0.32 });
  paint(solid, body.head, width, width, { opacity, level: 1 });
  if (hd) paint('round', 'white', 0.84, 0.28, { dy: 0.29, opacity: opacity * 0.22, level: 2 });
  if (seatPip) {
    for (const [x, y] of SEAT_PIPS[seat] ?? []) {
      paint(hd ? 'disc' : 'square', seatPip, 0.07, 0.07, { dx: x / 32, dy: -y / 32, level: 3 });
    }
  }
  const edge = hd ? 0.35 : 0.38;
  for (const spread of [-0.15, 0.15]) {
    const dx = facing.x * edge + facing.y * spread, dy = facing.y * edge - facing.x * spread;
    const eye = hd ? 0.168 : 0.14;
    paint(hd ? 'disc' : 'square', accent, eye, eye, { dx, dy, opacity, level: 3 });
    if (hd) paint('disc', '#1C1411', 0.0784, 0.0784, { dx, dy, opacity, level: 4 });
  }
}

function drawBoard(meshes: BoardMeshes, model: Board, theme: BoardRenderProps['theme']) {
  const board = theme.board;
  const hd = theme.renderStyle === '2dhd';
  const shadow = rgbColor(board.insetShadowRgb);
  const at: PaintCell = (cell, order, motion) => meshes.at(cellToWorld(cell, model.gridSize), order, motion);
  meshes.begin();
  drawFloor(meshes, at, model.gridSize, board, hd);
  for (const cell of model.shrinkWalls) drawWall(at(cell, 3), board, hd);
  for (const cell of model.telegraph) {
    const paint = at(cell, 7, 'telegraph');
    paint('square', board.telegraphOuter, 0.94, 0.94, { opacity: hd ? 0.38 : 0.85 });
    paint('outline', board.telegraphOuter, 0.88, 0.88, { level: 1 });
  }
  for (const cell of model.campaignWalls) drawWall(at(cell, 9), board, hd);
  for (const { cell, color } of model.rattleWalls) {
    const paint = at(cell, 13);
    paint(hd ? 'shadow' : 'square', shadow, 0.57, 0.57, { dx: hd ? 0 : 0.03, dy: -0.04, opacity: 0.28 });
    paint(hd ? 'block' : 'square', color, 0.55, 0.55, { level: 1 });
  }
  for (const cell of model.tokens) {
    const paint = at(cell, 15, 'token');
    const side = 0.8 / Math.SQRT2;
    const angle = Math.PI / 4;
    if (hd) paint('shadow', shadow, 0.62, 0.23, { dy: -0.34, opacity: 0.26 });
    else paint('square', shadow, side, side, { dx: 0.032, dy: -0.04, angle, opacity: 0.38 });
    paint('square', board.tokenOutline, side + (hd ? 0.04 : 0.03), side + (hd ? 0.04 : 0.03), { angle, level: 1 });
    paint(hd ? 'block' : 'square', board.token, side, side, { angle, level: 2 });
    if (hd) paint('facet', board.tokenBlink, 0.73, 0.73, { opacity: 0.78, level: 3 });
  }
  for (const { cells, color, firstPlayer } of model.planned) {
    for (const cell of cells) {
      const paint = at(cell, 19);
      paint('square', color, 0.84, 0.84, { opacity: firstPlayer ? 0.08 : 0.10 });
      paint('hatch', color, 0.84, 0.84, { opacity: firstPlayer ? 0.40 : 0.45, level: 1 });
      paint('thinOutline', color, 0.84, 0.84, { opacity: firstPlayer ? 0.45 : 0.50, level: 2 });
    }
    const endpoint = cells[cells.length - 1];
    at(endpoint, 22, 'endpoint')('square', color, 0.88);
    at(endpoint, 23)('reticle', color, 0.88);
  }
  for (const { cells, color, firstPlayer } of model.locked) {
    for (const cell of cells) at(cell, 24)('square', color, 0.8, 0.8, { opacity: firstPlayer ? 0.22 : 0.28 });
  }
  const snakeLayer = 25;
  for (const body of model.bodies) drawSnake(at, snakeLayer + body.seat * 10, body, hd, shadow);
  const overlay = snakeLayer + model.bodies.length * 10;
  for (const { cell, direction } of model.deathMarkers) {
    const paint = at(cell, overlay);
    const { x, y } = FACING[direction] ?? FACING.RIGHT;
    paint('outline', board.deathArrow, 0.96);
    paint('arrow', board.deathArrow, 1, 1, { angle: Math.atan2(y, x) });
  }
  for (const cell of model.deathFlash) at(cell, overlay + 1)('square', board.deathFlash);
  for (const { cell, color, opacity } of model.dartTrail) {
    at(cell, overlay + 2)(hd ? 'round' : 'square', color, 0.7, 0.7, { opacity });
  }
  for (const cell of model.deniedCells) {
    const paint = at(cell, overlay + 3);
    for (const angle of [-Math.PI / 4, Math.PI / 4]) {
      paint('square', board.deniedCell, Math.SQRT2 * 0.5625, 3 / 64, { angle });
    }
  }
  meshes.commit();
}

export function createThreeBoardRenderer(canvas: HTMLCanvasElement) {
  const observer = new ResizeObserver(resize);
  // Three requests an alpha channel when it creates its own context. Request the opaque framebuffer here.
  const options: WebGLContextAttributes = { antialias: true, alpha: false, powerPreference: 'high-performance' };
  const context = canvas.getContext('webgl2', options);
  if (!context) throw new Error('WebGL 2 is unavailable for the board');
  const renderer = new WebGLRenderer({ canvas, context, ...options });
  const scene = new Scene();
  const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 20);
  camera.position.z = 10;
  const meshes = new BoardMeshes(scene);
  let pending: BoardRenderProps | null = null;
  let animate = false;
  let disabled = false;
  let width = 0;
  let height = 0;
  let frame: number | null = null;
  let resolution: MediaQueryList;

  function requestFrame() {
    if (frame === null && !document.hidden && width > 0 && height > 0) frame = requestAnimationFrame(render);
  }

  function render() {
    frame = null;
    if (document.hidden || !width || !height) return;
    const pixelRatio = Math.min(window.devicePixelRatio || 1, 2);
    if (renderer.getPixelRatio() !== pixelRatio) renderer.setPixelRatio(pixelRatio);
    if (pending) {
      const model = describeBoard(pending);
      const half = model.gridSize / 2;
      camera.left = camera.bottom = -half;
      camera.right = camera.top = half;
      camera.updateProjectionMatrix();
      renderer.setClearColor(pending.theme.board.background);
      drawBoard(meshes, model, pending.theme);
      disabled = !!pending.animationsDisabled;
      animate = !disabled && (model.tokens.length > 0 || model.telegraph.length > 0 || model.planned.length > 0);
      pending = null;
    }
    meshes.animate(boardAnimation(Date.now(), disabled));
    renderer.render(scene, camera);
    if (animate) requestFrame();
  }

  function resize() {
    const sizeChanged = width !== canvas.clientWidth || height !== canvas.clientHeight;
    width = canvas.clientWidth;
    height = canvas.clientHeight;
    if (!width || !height) return;
    if (sizeChanged) renderer.setSize(width, height, false);
    requestFrame();
  }

  function watchResolution() {
    resolution = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
    resolution.addEventListener('change', watchResolution, { once: true });
    resize();
  }

  function visibilityChanged() {
    if (document.hidden) {
      if (frame !== null) cancelAnimationFrame(frame);
      frame = null;
    } else {
      resize();
    }
  }

  observer.observe(canvas);
  window.addEventListener('resize', resize);
  document.addEventListener('visibilitychange', visibilityChanged);
  canvas.addEventListener('webglcontextrestored', requestFrame);
  watchResolution();

  return {
    update(props: BoardRenderProps) {
      pending = props;
      requestFrame();
    },
    dispose() {
      observer.disconnect();
      resolution.removeEventListener('change', watchResolution);
      window.removeEventListener('resize', resize);
      document.removeEventListener('visibilitychange', visibilityChanged);
      canvas.removeEventListener('webglcontextrestored', requestFrame);
      if (frame !== null) cancelAnimationFrame(frame);
      pending = null;
      meshes.dispose();
      renderer.dispose();
    },
  };
}
