export interface FoldStackLayer {
  thickness: number;
  /** Where the length stays constant through the bend: 0 inner face, 1 outer face. Default 0.5. */
  neutral?: number;
}

export interface FoldStackArc {
  /** Radius at which this layer keeps its flat length. */
  radius: number;
  /** Flat length this layer spends in the bend. */
  arc: number;
  /** How much longer than the innermost layer it must be cut for the free edges to meet. */
  extra: number;
}

/**
 * Flat length that each layer of a stack needs to go round one bend.
 *
 * Layers are listed from the inside of the bend outwards and lie tight on each
 * other. `innerRadius` is the radius of the innermost face, `angle` the bend in
 * radians. Any length unit, as long as it is the same one throughout.
 */
export function foldStack(
  layers: readonly FoldStackLayer[],
  innerRadius: number,
  angle: number,
): FoldStackArc[] {
  const turn = Math.abs(angle);
  let inside = Math.max(0, innerRadius);
  const arcs = layers.map(({ thickness, neutral = 0.5 }) => {
    const radius = inside + thickness * neutral;
    inside += thickness;
    return { radius, arc: radius * turn, extra: 0 };
  });
  for (const layer of arcs) layer.extra = layer.arc - arcs[0].arc;
  return arcs;
}
