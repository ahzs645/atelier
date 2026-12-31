import type { CubicSegment, Vec2 } from "@atelier/geometry";

/** SVG endpoint arc to cubic spans of at most 90°. Compute the centre in
 * ellipse-local coordinates per SVG 2, then map the tangents back to user space.
 * The caller handles zero radii (straight line) and coincident endpoints. */
export function svgArc(
  from: Vec2, to: Vec2, radiusX: number, radiusY: number, rotation: number, large: boolean, sweep: boolean,
): CubicSegment[] {
  const angle = (rotation % 360) * Math.PI / 180;
  const c = Math.cos(angle), s = Math.sin(angle);
  const dx = (from.x - to.x) / 2, dy = (from.y - to.y) / 2;
  const x = c * dx + s * dy, y = -s * dx + c * dy;
  // Expand undersized radii uniformly until the endpoints fit.
  const scale = Math.max(1, Math.hypot(x / radiusX, y / radiusY));
  const rx = Math.abs(radiusX) * scale, ry = Math.abs(radiusY) * scale;
  const u = x / rx, v = y / ry;
  const k = (large === sweep ? -1 : 1) * Math.sqrt(Math.max(0, 1 / (u * u + v * v) - 1));
  const cx = k * v, cy = -k * u;
  const mx = (from.x + to.x) / 2 + c * rx * cx - s * ry * cy;
  const my = (from.y + to.y) / 2 + s * rx * cx + c * ry * cy;
  const map = (a: number, b: number): Vec2 => ({ x: mx + c * rx * a - s * ry * b, y: my + s * rx * a + c * ry * b });
  const start = Math.atan2(v - cy, u - cx);
  let range = Math.atan2(-v - cy, -u - cx) - start;
  if (sweep && range < 0) range += 2 * Math.PI;
  if (!sweep && range > 0) range -= 2 * Math.PI;
  if (!Number.isFinite(range + mx + my)) throw new Error("Invalid SVG ellipse.");
  const count = Math.max(1, Math.ceil(Math.abs(range) / (Math.PI / 2) - 1e-12));
  const step = range / count, tangent = 4 / 3 * Math.tan(step / 4);
  const result: CubicSegment[] = [];
  let p0 = from;
  for (let i = 0; i < count; ++i) {
    const a = start + i * step, b = a + step;
    const p1 = i + 1 === count ? to : map(Math.cos(b), Math.sin(b));
    result.push({
      p0, p1,
      c0: map(Math.cos(a) - tangent * Math.sin(a), Math.sin(a) + tangent * Math.cos(a)),
      c1: map(Math.cos(b) + tangent * Math.sin(b), Math.sin(b) - tangent * Math.cos(b)),
    });
    p0 = p1;
  }
  return result;
}
