import { rigidFit, movePoint, type RigidMotion } from "./rigidFit";
import type { Vec3 } from "./surfaceMap";

/** A place on a flat strip: how far along it, and how far to the side. */
export interface RibbonPlace {
  s: number;
  v: number;
}

/** A place on the strip that is held somewhere in space. */
export interface RibbonPin extends RibbonPlace {
  to: Vec3;
  /** Which way the front faces there. */
  front?: Vec3;
  /** Which way the strip runs there. */
  along?: Vec3;
  /** Which way the front may be taken to face to begin with, where it is free to turn, as on a hinge. */
  likelyFront?: Vec3;
}

export interface RibbonObstacle {
  /** Corners, xyz each, three to a triangle. */
  triangles: ArrayLike<number>;
  /**
   * Unit normal of each triangle on the side the strip belongs on. A strip found
   * less than `depth` behind a triangle is pushed back out through it.
   */
  outward: ArrayLike<number>;
  /** How near the strip may come. */
  clearance: number;
  /** Default 4 clearances. */
  depth?: number;
}

export interface RibbonInput {
  /** Where the strip begins and ends, along it. */
  from: number;
  to: number;
  /** Its sides, for keeping clear of things. */
  sides: readonly [number, number];
  pins: readonly RibbonPin[];
  /** Which face spare length bulges towards: 1 the front, the default, or -1 the back. */
  bulge?: 1 | -1;
  obstacle?: RibbonObstacle;
  /** Most pieces the length is divided into. Default 60. */
  maxSteps?: number;
}

export interface Ribbon {
  /** Distances along at which the curvature changes. */
  stations: number[];
  /** Where a place on the strip goes, `height` above its middle, with the front's normal. */
  place(at: RibbonPlace, height?: number): { position: Vec3; normal: Vec3 };
  /** How far each pin ends up from where it is held. */
  missed: number[];
  /** How much nearer the obstacle than it may be it still comes, 0 when it keeps clear. */
  intrusion: number;
  /** Radius of the tightest bend, or Infinity where it stays flat. */
  tightest: number;
}

type Frame = [along: Vec3, front: Vec3, across: Vec3];

const add = (a: Vec3, b: Vec3, k = 1): Vec3 => [a[0] + b[0] * k, a[1] + b[1] * k, a[2] + b[2] * k];
const minus = (a: Vec3, b: Vec3): Vec3 => add(a, b, -1);
const times = (a: Vec3, k: number): Vec3 => [a[0] * k, a[1] * k, a[2] * k];
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vec3, b: Vec3): Vec3 =>
  [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const size = (a: Vec3) => Math.hypot(a[0], a[1], a[2]);
const unit = (a: Vec3, fallback: Vec3 = [1, 0, 0]): Vec3 => {
  const length = size(a);
  return length > 1e-9 ? times(a, 1 / length) : fallback;
};
/** What is left of a direction square to another. */
const square = (a: Vec3, to: Vec3, fallback?: Vec3) => unit(add(a, to, -dot(a, to)), fallback);
const anySquare = (to: Vec3) => square(Math.abs(to[0]) < 0.8 ? [1, 0, 0] : [0, 1, 0], to);
const mix = (a: Vec3, b: Vec3, t: number): Vec3 => add(times(a, 1 - t), b, t);
const smooth = (t: number) => t * t * (3 - 2 * t);

function turned(vector: Vec3, axis: Vec3, angle: number): Vec3 {
  const [c, s] = [Math.cos(angle), Math.sin(angle)];
  return add(add(times(vector, c), cross(axis, vector), s), axis, dot(axis, vector) * (1 - c));
}
const turnedFrame = (frame: Frame, axis: Vec3, angle: number) =>
  frame.map((column) => turned(column, axis, angle)) as Frame;

/** Which way about `axis` one direction square to it lies from another. */
const angleAbout = (axis: Vec3, from: Vec3, to: Vec3) => Math.atan2(dot(cross(from, to), axis), dot(from, to));

/** Strips no longer than this over the distance between two holds run straight. */
const SPARE = 1.0005;
/** Pins this near to a rigid set are one hold, and the strip is flat between them. */
const RIGID = 0.35;
/** Pull of a direction, as the arm in length units its error is read at. */
const DIRECTION_ARM = 5;
/** Resistance to bending over the pull of a pin, eased down so that pins win in the end. */
const EASING = [400, 40, 4, 0.5];
const CONTACT_EASING = [4, 1, 0.5];
/** Pull of a place that is too near an obstacle, over that of a pin. */
const CONTACT = 0.5;
const TWIST_RESISTANCE = 1.4;
const ROUNDS = 14;

/**
 * Bend a strip through places it is held at, letting spare length arch.
 *
 * The strip bends across its length and twists along it. It neither stretches nor
 * bends within its own plane, which is what tells leather or sheet from string.
 * Of the forms that reach every pin it settles in one that bends little, from a
 * smooth first guess. Pins that cannot all be reached are missed by as little as
 * can be, and `missed` says by how much.
 */
export function bendRibbon(input: RibbonInput): Ribbon {
  const { from, to, pins, bulge = 1, obstacle } = input;
  if (pins.length === 0) throw new Error("bendRibbon: a strip held nowhere has no form");
  const steps = Math.max(4, Math.min(input.maxSteps ?? 60, Math.ceil((to - from) / 2)));
  const h = (to - from) / steps;
  const guess = firstGuess(input, steps, h, bulge);
  const form = createForm(from, h, guess);

  const facing = obstacle ? createObstacle(obstacle, input) : null;
  const unknowns = 6 + steps * 2;
  const settle = (easing: number, walls: typeof facing, contact = CONTACT) => {
    let damping = 1e-3;
    let system = assemble(form, pins, walls, contact, easing, unknowns);
    for (let round = 0; round < ROUNDS; round += 1) {
      const step = solveDamped(system, damping, unknowns);
      const before = form.save();
      form.move(step);
      const next = assemble(form, pins, walls, contact, easing, unknowns);
      if (next.cost < system.cost) {
        const gained = system.cost - next.cost;
        system = next;
        damping = Math.max(damping / 6, 1e-9);
        if (gained < 1e-7 * (1e-3 + next.cost)) break;
      } else {
        form.restore(before);
        damping *= 8;
        if (damping > 1e6) break;
      }
    }
  };
  const intrusion = () => (facing ? facing(form).reduce((most, { short }) => Math.max(most, short), 0) : 0);
  for (const easing of EASING) settle(easing, null);
  // Only a form that has settled knows which side of a wall it belongs on: while it
  // is still stiff an end can swing through, and be held there.
  if (intrusion() > 0) for (const easing of CONTACT_EASING) settle(easing, facing);
  // Too short to go round, it stays off its pins and not inside the wall.
  if (obstacle && intrusion() > 0.3 * obstacle.clearance) settle(0.5, facing, CONTACT * 60);

  const missed = pins.map((pin) => size(minus(form.place(pin).position, pin.to)));
  const bends = form.turns.map(([, bend]) => Math.abs(bend));
  const sharpest = Math.max(...bends);
  return {
    stations: Array.from({ length: steps + 1 }, (_, index) => from + index * h),
    place: form.place,
    missed,
    intrusion: intrusion(),
    tightest: sharpest < 1e-6 ? Infinity : h / sharpest,
  };
}

/** The strip as a chain of stretches, each of one curvature and one twist. */
function createForm(from: number, h: number, guess: { origin: Vec3; frame: Frame; turns: Array<[number, number]> }) {
  let { origin, frame } = guess;
  let turns = guess.turns;
  let nodes: Array<{ position: Vec3; frame: Frame }> = [];

  /** Partway along a stretch from its start. */
  const partway = (node: { position: Vec3; frame: Frame }, [twist, bend]: [number, number], share: number) => {
    const angle = Math.hypot(twist, bend) * share;
    const [along, , across] = node.frame;
    const length = h * share;
    if (angle < 1e-9) return { position: add(node.position, along, length), frame: node.frame };
    const axis = unit(add(times(along, twist), across, bend));
    const straight = dot(along, axis);
    const swept = square(along, axis, [0, 0, 0]);
    const radius = Math.sqrt(Math.max(0, 1 - straight * straight)) * (length / angle);
    return {
      position: add(
        add(add(node.position, axis, straight * length), swept, radius * Math.sin(angle)),
        cross(axis, swept), radius * (1 - Math.cos(angle)),
      ),
      frame: turnedFrame(node.frame, axis, angle),
    };
  };
  const rebuild = () => {
    nodes = [{ position: origin, frame }];
    for (const turn of turns) nodes.push(partway(nodes[nodes.length - 1], turn, 1));
  };
  rebuild();
  const stretchOf = (s: number) => Math.min(turns.length - 1, Math.max(0, Math.floor((s - from) / h)));
  const at = (s: number) => {
    const index = stretchOf(s);
    const share = (s - from) / h - index;
    // Off either end the strip runs on straight.
    if (share < 0 || share > 1) {
      const node = nodes[share < 0 ? index : index + 1];
      return { position: add(node.position, node.frame[0], (share < 0 ? share : share - 1) * h), frame: node.frame };
    }
    return partway(nodes[index], turns[index], share);
  };
  return {
    get turns() { return turns; },
    get nodes() { return nodes; },
    place({ s, v }: RibbonPlace, height = 0) {
      const { position, frame: [, front, across] } = at(s);
      return { position: add(add(position, across, v), front, height), normal: front };
    },
    frameAt: (s: number) => at(s).frame,
    save: () => ({ origin, frame, turns }),
    restore(saved: { origin: Vec3; frame: Frame; turns: Array<[number, number]> }) {
      ({ origin, frame, turns } = saved);
      rebuild();
    },
    move(step: Float64Array) {
      const spin: Vec3 = [step[0], step[1], step[2]];
      const angle = size(spin);
      if (angle > 1e-12) frame = turnedFrame(frame, times(spin, 1 / angle), angle);
      origin = add(origin, [step[3], step[4], step[5]]);
      turns = turns.map(([twist, bend], index) => [twist + step[6 + index * 2], bend + step[7 + index * 2]]);
      rebuild();
    },
    /** How a point, or a direction, fixed to the strip at `s` answers each unknown. */
    slopes(s: number, target: Vec3, isDirection: boolean, row: Float64Array[]) {
      const set = (unknown: number, axis: Vec3, about: Vec3, share: number) => {
        const moved = times(cross(axis, isDirection ? target : minus(target, about)), share);
        for (let k = 0; k < 3; k += 1) row[k][unknown] = moved[k];
      };
      for (let k = 0; k < 3; k += 1) {
        set(k, [0, 1, 2].map((axis) => (axis === k ? 1 : 0)) as Vec3, origin, 1);
        row[k][3 + k] = isDirection ? 0 : 1;
      }
      const last = stretchOf(s);
      const inLast = Math.min(1, Math.max(0, (s - from) / h - last));
      for (let index = 0; index <= last; index += 1) {
        const share = index === last ? inLast : 1;
        if (share <= 0) continue;
        const middle = partway(nodes[index], turns[index], share / 2);
        set(6 + index * 2, middle.frame[0], middle.position, share);
        set(7 + index * 2, middle.frame[2], middle.position, share);
      }
    },
    h,
  };
}
type Form = ReturnType<typeof createForm>;

interface System {
  matrix: Float64Array;
  right: Float64Array;
  cost: number;
}

function assemble(
  form: Form,
  pins: readonly RibbonPin[],
  facing: ReturnType<typeof createObstacle> | null,
  contact: number,
  easing: number,
  unknowns: number,
): System {
  const matrix = new Float64Array(unknowns * unknowns);
  const right = new Float64Array(unknowns);
  let cost = 0;
  const rows = [0, 1, 2].map(() => new Float64Array(unknowns));
  const take = (row: Float64Array, error: number, weight = 1) => {
    cost += weight * error * error;
    for (let i = 0; i < unknowns; i += 1) {
      const scaled = row[i] * weight;
      if (scaled === 0) continue;
      right[i] -= scaled * error;
      for (let j = i; j < unknowns; j += 1) matrix[i * unknowns + j] += scaled * row[j];
    }
  };
  const pull = (s: number, at: Vec3, error: Vec3, isDirection: boolean, weight: number) => {
    for (const row of rows) row.fill(0);
    form.slopes(s, at, isDirection, rows);
    rows.forEach((row, k) => take(row, error[k], weight));
  };
  for (const pin of pins) {
    const { position } = form.place(pin);
    pull(pin.s, position, minus(position, pin.to), false, 1);
    const [along, front] = form.frameAt(pin.s);
    const arm = DIRECTION_ARM * DIRECTION_ARM;
    if (pin.front) pull(pin.s, front, minus(front, pin.front), true, arm);
    // A likely front holds a hinge while the strip is stiff, and lets go as it gives.
    if (pin.likelyFront) pull(pin.s, front, minus(front, pin.likelyFront), true, (arm * easing) / EASING[0]);
    if (pin.along) pull(pin.s, along, minus(along, pin.along), true, arm);
  }
  if (facing) {
    for (const { s, at, away, short } of facing(form)) {
      for (const row of rows) row.fill(0);
      form.slopes(s, at, false, rows);
      const row = rows[0].map((_, i) => rows[0][i] * away[0] + rows[1][i] * away[1] + rows[2][i] * away[2]);
      take(row, -short, contact);
    }
  }
  form.turns.forEach((turn, index) => {
    turn.forEach((angle, kind) => {
      const stiffness = (easing / form.h) * (kind === 0 ? TWIST_RESISTANCE : 1);
      const at = 6 + index * 2 + kind;
      cost += stiffness * angle * angle;
      right[at] -= stiffness * angle;
      matrix[at * unknowns + at] += stiffness;
    });
  });
  return { matrix, right, cost };
}

/** Levenberg-Marquardt step, by Cholesky on the upper triangle. */
function solveDamped({ matrix, right }: System, damping: number, n: number): Float64Array {
  const a = matrix.slice();
  const x = right.slice();
  let scale = 0;
  for (let i = 0; i < n; i += 1) scale = Math.max(scale, a[i * n + i]);
  for (let i = 0; i < n; i += 1) a[i * n + i] += damping * a[i * n + i] + 1e-12 * scale;
  for (let i = 0; i < n; i += 1) {
    const pivot = Math.sqrt(Math.max(a[i * n + i], 1e-300));
    for (let j = i; j < n; j += 1) a[i * n + j] /= pivot;
    for (let k = i + 1; k < n; k += 1) {
      const factor = a[i * n + k];
      if (factor === 0) continue;
      for (let j = k; j < n; j += 1) a[k * n + j] -= factor * a[i * n + j];
    }
  }
  for (let i = 0; i < n; i += 1) {
    x[i] /= a[i * n + i];
    for (let k = i + 1; k < n; k += 1) x[k] -= a[i * n + k] * x[i];
  }
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let k = i + 1; k < n; k += 1) x[i] -= a[i * n + k] * x[k];
    x[i] /= a[i * n + i];
  }
  return x;
}

/** Places along the strip that are nearer the obstacle than they may be. */
function createObstacle({ triangles, outward, clearance, depth = clearance * 4 }: RibbonObstacle, { from, to, sides }: RibbonInput) {
  const count = triangles.length / 9;
  const corner = (triangle: number, index: number): Vec3 => {
    const at = triangle * 9 + index * 3;
    return [triangles[at], triangles[at + 1], triangles[at + 2]];
  };
  const reach = Math.max(clearance, depth);
  const walls = Array.from({ length: count }, (_, triangle) => {
    const corners = [corner(triangle, 0), corner(triangle, 1), corner(triangle, 2)] as const;
    const low = [0, 1, 2].map((k) => Math.min(...corners.map((c) => c[k])) - reach);
    const high = [0, 1, 2].map((k) => Math.max(...corners.map((c) => c[k])) + reach);
    return { corners, low, high, out: [outward[triangle * 3], outward[triangle * 3 + 1], outward[triangle * 3 + 2]] as Vec3 };
  });
  const across = sides[1] - sides[0] < 1e-6 ? [sides[0]] : [sides[0], (sides[0] + sides[1]) / 2, sides[1]];
  const samples = Array.from({ length: 61 }, (_, index) => from + ((to - from) * index) / 60);
  const rims = rimsOf(walls.map(({ corners }) => corners));
  const touching = (at: Vec3, s: number): Push[] => {
    let nearest = Infinity;
    let found: { away: Vec3; short: number; clear: boolean } | null = null;
    for (const { corners, low, high, out } of walls) {
      if (at.some((value, k) => value < low[k] || value > high[k])) continue;
      const { point, inside } = closestOnTriangle(at, corners);
      const offset = minus(at, point);
      const distance = size(offset);
      const height = inside ? dot(offset, out) : distance;
      const clear = height >= 0;
      // Two walls may lie back to back in one place. Outside either is outside both.
      const tie = found !== null && Math.abs(distance - nearest) < 0.05 * clearance;
      if (tie ? found!.clear || !clear : distance >= nearest) continue;
      nearest = distance;
      found = { away: inside ? out : unit(offset, out), short: height > -depth ? clearance - height : 0, clear };
    }
    // A strip lying where it belongs is not pushed about by rounding.
    return found && found.short > 0.02 * clearance ? [{ s, at, away: found.away, short: found.short }] : [];
  };
  /** A strip that cuts through a wall goes over the nearest rim instead. */
  const cutting = (from: Vec3, to: Vec3, s: number): Push[] => {
    for (const { corners, low, high } of walls) {
      if (from.some((value, k) => Math.max(value, to[k]) < low[k] || Math.min(value, to[k]) > high[k])) continue;
      const share = crossingShare(from, to, corners);
      if (share === null) continue;
      const at = mix(from, to, share);
      let over: Vec3 | null = null;
      for (const [a, b] of rims) {
        const offset = minus(closestOnSegment(at, a, b), at);
        if (!over || size(offset) < size(over)) over = offset;
      }
      if (over) return [{ s: s + share * stride, at, away: unit(over, corners[0]), short: size(over) + clearance }];
    }
    return [];
  };
  const stride = (to - from) / 60;
  return (form: Form) => across.flatMap((v) => {
    const places = samples.map((s) => form.place({ s, v }).position);
    const cuts = places.map((at, index) => (index === 60 ? [] : cutting(at, places[index + 1], samples[index])));
    // Beside a cut the sides of the wall would only push the strip apart, along it.
    return places.flatMap((at, index) => {
      const near = [index - 2, index - 1, index, index + 1].some((other) => (cuts[other]?.length ?? 0) > 0);
      return [...cuts[index], ...(near ? [] : touching(at, samples[index]))];
    });
  });
}

interface Push {
  s: number;
  at: Vec3;
  away: Vec3;
  short: number;
}

/** Edges that only one triangle has. */
function rimsOf(triangles: ReadonlyArray<readonly [Vec3, Vec3, Vec3]>): Array<[Vec3, Vec3]> {
  const key = (point: Vec3) => point.map((value) => Math.round(value * 1e4)).join();
  const edges = new Map<string, { ends: [Vec3, Vec3]; count: number }>();
  const seen = new Set<string>();
  for (const [a, b, c] of triangles) {
    // Walls lying in one place count once, or they would hide each other's rim.
    const whole = [a, b, c].map(key).sort().join("|");
    if (seen.has(whole)) continue;
    seen.add(whole);
    for (const ends of [[a, b], [b, c], [c, a]] as Array<[Vec3, Vec3]>) {
      const name = ends.map(key).sort().join("|");
      const known = edges.get(name);
      if (known) known.count += 1;
      else edges.set(name, { ends, count: 1 });
    }
  }
  return [...edges.values()].flatMap(({ ends, count }) => (count === 1 ? [ends] : []));
}

/** How far along a segment it passes through a triangle, or null. */
function crossingShare(from: Vec3, to: Vec3, [a, b, c]: readonly [Vec3, Vec3, Vec3]): number | null {
  const [along, ab, ac] = [minus(to, from), minus(b, a), minus(c, a)];
  const p = cross(along, ac);
  const determinant = dot(ab, p);
  if (Math.abs(determinant) < 1e-12) return null;
  const start = minus(from, a);
  const u = dot(start, p) / determinant;
  if (u < 0 || u > 1) return null;
  const q = cross(start, ab);
  const v = dot(along, q) / determinant;
  if (v < 0 || u + v > 1) return null;
  const share = dot(ac, q) / determinant;
  return share >= 0 && share <= 1 ? share : null;
}

function closestOnSegment(p: Vec3, from: Vec3, to: Vec3): Vec3 {
  const edge = minus(to, from);
  return add(from, edge, Math.min(1, Math.max(0, dot(minus(p, from), edge) / Math.max(dot(edge, edge), 1e-18))));
}

/** Nearest point of a triangle, and whether it is off the rim. */
function closestOnTriangle(p: Vec3, [a, b, c]: readonly [Vec3, Vec3, Vec3]): { point: Vec3; inside: boolean } {
  const [ab, ac, ap] = [minus(b, a), minus(c, a), minus(p, a)];
  const [d00, d01, d11, d20, d21] = [dot(ab, ab), dot(ab, ac), dot(ac, ac), dot(ap, ab), dot(ap, ac)];
  const area = d00 * d11 - d01 * d01;
  if (area > 1e-18) {
    const v = (d11 * d20 - d01 * d21) / area;
    const w = (d00 * d21 - d01 * d20) / area;
    if (v >= 0 && w >= 0 && v + w <= 1) return { point: add(add(a, ab, v), ac, w), inside: true };
  }
  let best: Vec3 = a;
  let least = Infinity;
  for (const [from, to] of [[a, b], [b, c], [c, a]] as const) {
    const point = closestOnSegment(p, from, to);
    const distance = size(minus(p, point));
    if (distance < least) [best, least] = [point, distance];
  }
  return { point: best, inside: false };
}

/** A run of pins that hold the strip as one flat piece. */
interface Hold {
  from: number;
  to: number;
  /** Where the middle of the strip goes, by distance along it. */
  at(s: number): Vec3;
  frame: Frame;
}

/** The strip through its holds, with a smooth curve of the right length between each two. */
function firstGuess(input: RibbonInput, steps: number, h: number, bulge: 1 | -1) {
  const holds = findHolds(input.pins);
  const curves = holds.slice(1).map((next, index) => {
    const hold = holds[index];
    return bridge(hold, next, bulge);
  });
  const frames = Array.from({ length: steps + 1 }, (_, index): Frame => {
    const s = input.from + index * h;
    const after = holds.findIndex((hold) => hold.to >= s);
    if (after === -1) return holds[holds.length - 1].frame;
    if (after === 0 || holds[after].from <= s) return holds[after].frame;
    return curves[after - 1](s);
  });
  const turns = frames.slice(1).map((next, index): [number, number] => {
    // The turn from one frame to the next, less what would bend the strip in its own plane.
    const frame = frames[index];
    const spin = frame.reduce<Vec3>((sum, column, k) => add(sum, cross(column, next[k]), 0.5), [0, 0, 0]);
    const cosine = (dot(frame[0], next[0]) + dot(frame[1], next[1]) + dot(frame[2], next[2]) - 1) / 2;
    const angle = Math.acos(Math.min(1, Math.max(-1, cosine)));
    const scale = size(spin) > 1e-9 ? angle / size(spin) : 1;
    return [dot(spin, frame[0]) * scale, dot(spin, frame[2]) * scale];
  });
  const first = holds[0];
  // Before the first hold the strip runs straight back from it.
  const origin = add(first.at(first.from), first.frame[0], input.from - first.from);
  return { origin, frame: frames[0], turns };
}

function findHolds(pins: readonly RibbonPin[]): Hold[] {
  const ordered = [...pins].sort((a, b) => a.s - b.s || a.v - b.v);
  const runs: RibbonPin[][] = [];
  for (const pin of ordered) {
    const run = runs[runs.length - 1];
    if (run && rigidRun([...run, pin]).worst <= RIGID) run.push(pin);
    else runs.push([pin]);
  }
  return runs.map((run, index): Hold => {
    const middle = run.reduce<Vec3>((sum, pin) => add(sum, pin.to, 1 / run.length), [0, 0, 0]);
    const mean = run.reduce((sum, pin) => sum + pin.s / run.length, 0);
    const side = run.reduce((sum, pin) => sum + pin.v / run.length, 0);
    let frame: Frame;
    if (spread(run) > 1) {
      const motion = rigidRun(run);
      frame = [0, 1, 2].map((column) => motion.rotation.map((row) => row[column]) as Vec3) as Frame;
    } else {
      // A single place fixes no direction. The strip sets off towards the next one.
      const { along, front = run[0].likelyFront } = run[0];
      const before = runs[index - 1]?.at(-1)?.to;
      const after = runs[index + 1]?.[0]?.to;
      const heading = along ?? unit(add(
        after ? unit(minus(after, middle), [0, 0, 0]) : [0, 0, 0],
        before ? unit(minus(middle, before), [0, 0, 0]) : [0, 0, 0],
      ), [1, 0, 0]);
      const up = front ?? anySquare(heading);
      const forward = square(heading, up, anySquare(up));
      frame = [forward, square(up, forward), cross(forward, square(up, forward))];
    }
    return {
      from: run[0].s, to: run[run.length - 1].s, frame,
      at: (s) => add(add(middle, frame[0], s - mean), frame[2], -side),
    };
  });
}

/** The strip lying flat, and where a run of pins puts it. The front is up, along is x. */
function rigidRun(run: readonly RibbonPin[]): RigidMotion & { worst: number } {
  const arm = 10;
  const pairs = run.flatMap(({ s, v, to, front: held, likelyFront, along }): Array<[Vec3, Vec3]> => {
    const front = held ?? likelyFront;
    return [
      [[s, 0, v], to],
      ...(front ? [[[s, arm, v], add(to, front, arm)] as [Vec3, Vec3]] : []),
      ...(along ? [[[s + arm, 0, v], add(to, along, arm)] as [Vec3, Vec3]] : []),
    ];
  });
  const motion = rigidFit(pairs);
  const worst = Math.max(...pairs.map(([from, to]) => size(minus(movePoint(motion, from), to))));
  return { ...motion, worst };
}

function spread(run: readonly RibbonPin[]) {
  return Math.max(...run.map((pin) => Math.hypot(pin.s - run[0].s, pin.v - run[0].v)));
}

/** Frames along a smooth curve of the strip's own length from one hold to the next. */
function bridge(hold: Hold, next: Hold, bulge: 1 | -1): (s: number) => Frame {
  const length = next.from - hold.to;
  const [start, end] = [hold.at(hold.to), next.at(next.from)];
  const [t0, t1] = [hold.frame[0], next.frame[0]];
  const chord = minus(end, start);
  const reach = size(chord);
  const samples = 96;
  const lift = unit(add(hold.frame[1], next.frame[1]), [0, 0, 0]);
  const trace = (handle: number, height: number) => {
    const [b, c] = [add(start, t0, handle), add(end, t1, -handle)];
    return Array.from({ length: samples + 1 }, (_, index): Vec3 => {
      const t = index / samples;
      const u = 1 - t;
      const point = add(add(times(start, u * u * u), b, 3 * u * u * t), add(times(c, 3 * u * t * t), end, t * t * t));
      return add(point, lift, height * bulge * Math.sin(Math.PI * t) ** 2);
    });
  };
  const lengthOf = (points: Vec3[]) => points.reduce((sum, point, i) => (i === 0 ? 0 : sum + size(minus(point, points[i - 1]))), 0);
  /** The setting at which the curve is as long as the strip. */
  const fitted = (curve: (setting: number) => Vec3[]) => {
    let [low, high] = [0, Math.max(length, reach) * 3];
    for (let round = 0; round < 40; round += 1) {
      const middle = (low + high) / 2;
      if (lengthOf(curve(middle)) < length) low = middle;
      else high = middle;
    }
    return curve((low + high) / 2);
  };
  const ahead = reach > 1e-6 ? (dot(t0, chord) + dot(t1, chord)) / reach : 0;
  // Both ends point the way they are going: spare length can only rise. Otherwise
  // it runs on past, the way both ends of a handle rise before they turn over.
  const points = length <= reach * SPARE
    ? trace(0, 0)
    : ahead > 1 && size(lift) > 0.5
      ? fitted((height) => trace(reach / 3, height))
      : fitted((handle) => trace(handle, 0));

  const along = points.map((_, i) =>
    unit(minus(points[Math.min(samples, i + 1)], points[Math.max(0, i - 1)]), t0));
  // Carry the first hold's side along the curve without twisting, and the turn it
  // ends up short of the next hold's is the twist to share out.
  const carried = [square(hold.frame[2], along[0], hold.frame[2])];
  for (let i = 1; i <= samples; i += 1) {
    const axis = cross(along[i - 1], along[i]);
    const angle = Math.asin(Math.min(1, size(axis)));
    carried.push(square(size(axis) > 1e-9 ? turned(carried[i - 1], unit(axis), angle) : carried[i - 1], along[i], carried[i - 1]));
  }
  const twist = angleAbout(along[samples], carried[samples], square(next.frame[2], along[samples], carried[samples]));
  let sides = carried.map((side, i) => turned(side, along[i], twist * smooth(i / samples)));

  // A strip turns over its face, never over its edge. Where the curve would have it
  // do that, it twists on the way in, turns flat, and twists back.
  let [bend, total] = [[0, 0, 0] as Vec3, 0];
  for (let i = 1; i <= samples; i += 1) {
    const step = cross(along[i - 1], along[i]);
    bend = add(bend, step);
    total += size(step);
  }
  const hinge = unit(bend, [0, 0, 0]);
  if (size(hinge) > 0.5 && total > 0.3 && Math.abs(dot(sides[samples / 2], hinge)) < 0.7) {
    const over = times(hinge, -bulge);
    sides = sides.map((side, i) => {
      const t = i / samples;
      const into = smooth(Math.min(1, Math.min(t, 1 - t) / 0.3));
      return square(mix(side, over, into), along[i], over);
    });
  }
  return (s) => {
    const index = Math.min(samples, Math.max(0, Math.round(((s - hold.to) / Math.max(length, 1e-9)) * samples)));
    const forward = along[index];
    const across = square(sides[index], forward, sides[index]);
    return [forward, cross(across, forward), across];
  };
}
