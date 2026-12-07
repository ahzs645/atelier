/** A triangle surface in SI units. Arrays retain application vertex and face order. */
export interface PreparedDeformableSurface {
  readonly format: "atelier.deformable-surface";
  readonly version: 1;
  readonly units: "m-kg-s";
  readonly positionsM: readonly number[];
  readonly restPositionsM: readonly number[];
  readonly velocitiesMPerS: readonly number[];
  readonly triangles: readonly number[];
  readonly vertexMassKg: readonly number[];
  readonly pinMask: readonly number[];
  readonly materials: readonly SurfaceMaterial[];
  readonly faceMaterials: readonly number[];
  /** Optional unit-length primary directions in the rest tangent plane, xyz per face. */
  readonly faceAxes?: readonly number[];
  /** Optional spatial thickness at the vertices, including skived regions. */
  readonly localThicknessM?: readonly number[];
  readonly hinges?: readonly SurfaceHinge[];
  readonly creaseTargets?: readonly SurfaceCreaseTarget[];
  readonly seams: readonly SurfaceSeam[];
  readonly collision: SurfaceCollision;
  readonly provenance: SurfaceProvenance;
}

export interface SurfaceMaterial {
  readonly id: string;
  /** Versioned constitutive law. A backend must explicitly support this law. */
  readonly model: string;
  readonly arealDensityKgPerM2: number;
  readonly thicknessM?: number;
  readonly parameters: Readonly<Record<string, number>>;
}

export interface SurfaceHinge {
  /** Shared edge followed by the opposite vertex of each triangle. */
  readonly vertices: readonly [number, number, number, number];
  readonly restAngleRad: number;
}

export interface SurfaceCreaseTarget {
  readonly id: string;
  readonly pieceId: string;
  readonly startRestM: readonly [number, number, number];
  readonly endRestM: readonly [number, number, number];
  readonly targetAngleRad: number;
  readonly bendRadiusM: number;
  readonly neutralAxisRatio: number;
}

export interface SurfaceAttachment {
  readonly vertices: readonly number[];
  readonly weights: readonly number[];
  /** Authored point and measured distance to its interpolated mesh anchor. */
  readonly sourceRestM?: readonly [number, number, number];
  readonly restMappingErrorM?: number;
}

export interface SurfaceSeam {
  readonly id: string;
  readonly sourceId: string;
  readonly order: number;
  readonly active: boolean;
  readonly a: SurfaceAttachment;
  readonly b: SurfaceAttachment;
  readonly restGapM: number;
  readonly stiffnessNPerM: number;
}

export interface SurfaceCollision {
  readonly initialPolicy: "require-separated";
  readonly selfRadiusM: number;
  readonly bodyRadiusM: number;
  readonly selfStiffnessNPerM: number;
  readonly bodyStiffnessNPerM: number;
  readonly queryRadiusM: number;
  readonly filterRings: number;
  readonly collider?: SurfaceCollider;
}

export interface SurfaceCollider {
  readonly positionsM: readonly number[];
  readonly triangles: readonly number[];
  /** Successive prescribed poses in the same vertex order; the first pose is positionsM. */
  readonly nextPosesM?: readonly (readonly number[])[];
}

export interface SurfaceProvenance {
  readonly application: string;
  readonly documentRevision: string;
  /** Contiguous ranges in simulation and display order. */
  readonly pieces: readonly SurfacePiece[];
}

export interface SurfacePiece {
  readonly id: string;
  readonly start: number;
  readonly count: number;
  readonly sourceVertexIds?: readonly string[];
}

type NumericArray = ArrayLike<number> & Iterable<number>;

export interface PrepareDeformableSurfaceInput
  extends Omit<PreparedDeformableSurface, "format" | "version" | "units" | "vertexMassKg" |
    "positionsM" | "restPositionsM" | "triangles" | "velocitiesMPerS" | "pinMask" | "faceMaterials"> {
  readonly positionsM: NumericArray;
  readonly restPositionsM: NumericArray;
  readonly triangles: NumericArray;
  readonly velocitiesMPerS?: NumericArray;
  readonly pinMask?: NumericArray;
  readonly faceMaterials?: NumericArray;
}

export function surfaceLengthScale(unit: "m" | "cm" | "mm"): number {
  return { m: 1, cm: 0.01, mm: 0.001 }[unit];
}

/** Released reference cloth law. Callers can supply measured physical parameters separately. */
export function nedoReferenceMaterial(id: string): SurfaceMaterial {
  return {
    id,
    model: "nedo-isotropic-v1",
    arealDensityKgPerM2: 0.2,
    parameters: { stretchNPerM: 10, areaNPerM: 20, bendN: 0.001, friction: 0.6 },
  };
}

export function vertexSurfaceAttachment(vertex: number): SurfaceAttachment {
  return { vertices: [vertex], weights: [1] };
}

export function nedoReferenceContact(): SurfaceCollision {
  return {
    initialPolicy: "require-separated",
    selfRadiusM: 0.002,
    bodyRadiusM: 0.002,
    selfStiffnessNPerM: 1000,
    bodyStiffnessNPerM: 1000,
    queryRadiusM: 0.02,
    filterRings: 2,
  };
}

export function prepareDeformableSurface(input: PrepareDeformableSurfaceInput): PreparedDeformableSurface {
  const positionsM = Array.from(input.positionsM);
  const restPositionsM = Array.from(input.restPositionsM);
  const triangles = Array.from(input.triangles);
  const vertexCount = positionsM.length / 3;
  const faceCount = triangles.length / 3;
  validateMesh("rest", restPositionsM, triangles);
  const faceMaterials = input.faceMaterials ? Array.from(input.faceMaterials) : new Array<number>(faceCount).fill(0);
  const vertexMassKg = computeLumpedMass(restPositionsM, triangles, input.materials, faceMaterials, input.localThicknessM);
  const surface: PreparedDeformableSurface = {
    ...input,
    format: "atelier.deformable-surface",
    version: 1,
    units: "m-kg-s",
    positionsM,
    restPositionsM,
    triangles,
    velocitiesMPerS: input.velocitiesMPerS ? Array.from(input.velocitiesMPerS) : new Array<number>(positionsM.length).fill(0),
    pinMask: input.pinMask ? Array.from(input.pinMask) : new Array<number>(vertexCount).fill(0),
    vertexMassKg,
    faceMaterials,
  };
  validatePreparedDeformableSurface(surface);
  return surface;
}

export function validatePreparedDeformableSurface(surface: PreparedDeformableSurface): void {
  requireSurface(surface?.format === "atelier.deformable-surface" && surface.version === 1 &&
    surface.units === "m-kg-s", "Unsupported surface format, version or units.");
  const { positionsM, restPositionsM, triangles, velocitiesMPerS, pinMask, vertexMassKg } = surface;
  const count = validateMesh("current", positionsM, triangles);
  requireSurface(validateMesh("rest", restPositionsM, triangles) === count, "Rest and current vertex counts differ.");
  requireSurface(finiteArray(velocitiesMPerS, count * 3), "Velocity must contain finite xyz values for every vertex.");
  requireSurface(finiteArray(pinMask, count) && pinMask.every(value => value === 0 || value === 1), "Pin mask must contain one zero or one per vertex.");
  requireSurface(finiteArray(vertexMassKg, count) && vertexMassKg.every(value => value > 0), "Every vertex needs positive physical mass, including pinned vertices.");
  const expectedMass = computeLumpedMass(restPositionsM, triangles, surface.materials, surface.faceMaterials, surface.localThicknessM);
  requireSurface(vertexMassKg.every((mass, index) => Math.abs(mass - expectedMass[index]) <= expectedMass[index] * 1e-6),
    "Vertex mass differs from the rest area and material density.");
  if (surface.faceAxes !== undefined) {
    requireSurface(finiteArray(surface.faceAxes, triangles.length), "Material axes must contain one finite xyz direction per face.");
    for (let at = 0; at < triangles.length; at += 3) {
      const axis = surface.faceAxes.slice(at, at + 3);
      const normal = faceNormal(restPositionsM, triangles, at);
      requireSurface(Math.abs(Math.hypot(...axis) - 1) < 1e-4
        && Math.abs(axis[0] * normal[0] + axis[1] * normal[1] + axis[2] * normal[2]) < 1e-4 * Math.hypot(...normal),
      `Invalid rest tangent direction for face ${at / 3}.`);
    }
  }
  validateAttachments(surface, count);
  validateCollision(surface.collision);
  validateProvenance(surface.provenance, count);
  validateCreases(surface);
}

function requireSurface(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function finiteArray(values: readonly number[], length: number): boolean {
  return Array.isArray(values) && values.length === length && values.every(Number.isFinite);
}

function validIndex(index: number, count: number): boolean {
  return Number.isInteger(index) && index >= 0 && index < count;
}

function faceNormal(positions: readonly number[], triangles: readonly number[], at: number): [number, number, number] {
  const a = triangles[at] * 3;
  const b = triangles[at + 1] * 3;
  const c = triangles[at + 2] * 3;
  const ux = positions[b] - positions[a], uy = positions[b + 1] - positions[a + 1], uz = positions[b + 2] - positions[a + 2];
  const vx = positions[c] - positions[a], vy = positions[c + 1] - positions[a + 1], vz = positions[c + 2] - positions[a + 2];
  return [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
}

function validateMesh(label: string, positions: readonly number[], triangles: readonly number[]): number {
  requireSurface(Array.isArray(positions) && positions.length >= 9 && positions.length % 3 === 0 &&
    positions.every(Number.isFinite), `Invalid ${label} xyz positions.`);
  const count = positions.length / 3;
  requireSurface(Array.isArray(triangles) && triangles.length >= 3 && triangles.length % 3 === 0 &&
    triangles.every(index => validIndex(index, count)), `Invalid ${label} triangle indices.`);
  for (let at = 0; at < triangles.length; at += 3) {
    const doubleArea = Math.hypot(...faceNormal(positions, triangles, at));
    requireSurface(Number.isFinite(doubleArea) && doubleArea > 2e-12, `Degenerate ${label} triangle at face ${at / 3}.`);
  }
  return count;
}

function computeLumpedMass(
  rest: readonly number[], triangles: readonly number[],
  materials: readonly SurfaceMaterial[], faceMaterials: readonly number[],
  localThicknessM?: readonly number[],
): number[] {
  requireSurface(Array.isArray(materials) && materials.length > 0, "A surface needs at least one physical material.");
  const ids = new Set<string>();
  for (const material of materials) {
    requireSurface(typeof material?.id === "string" && material.id.length > 0 && !ids.has(material.id) &&
      typeof material.model === "string" && /-v[1-9]\d*$/.test(material.model) &&
      Number.isFinite(material.arealDensityKgPerM2) && material.arealDensityKgPerM2 > 0 &&
      (material.thicknessM === undefined || (Number.isFinite(material.thicknessM) && material.thicknessM > 0)) &&
      material.parameters && !Array.isArray(material.parameters) && typeof material.parameters === "object" &&
      Object.values(material.parameters).every(Number.isFinite), "Invalid or duplicate physical material.");
    ids.add(material.id);
  }
  requireSurface(Array.isArray(faceMaterials) && faceMaterials.length === triangles.length / 3 &&
    faceMaterials.every(index => validIndex(index, materials.length)), "Invalid per-face material assignment.");
  if (localThicknessM !== undefined) {
    requireSurface(finiteArray(localThicknessM, rest.length / 3) &&
      localThicknessM.every(value => value > 0) && materials.every(material => material.thicknessM !== undefined),
    "Local thickness needs positive vertex thickness and a nominal thickness for each material.");
  }
  const mass = new Array<number>(rest.length / 3).fill(0);
  for (let at = 0; at < triangles.length; at += 3) {
    const material = materials[faceMaterials[at / 3]];
    const a = triangles[at], b = triangles[at + 1], c = triangles[at + 2];
    const thicknessScale = localThicknessM ?
      (localThicknessM[a] + localThicknessM[b] + localThicknessM[c]) / (3 * material.thicknessM!) : 1;
    const contribution = Math.hypot(...faceNormal(rest, triangles, at)) * material.arealDensityKgPerM2 * thicknessScale / 6;
    for (let corner = 0; corner < 3; corner++) mass[triangles[at + corner]] += contribution;
  }
  return mass;
}

function primitiveKey(vertices: readonly number[]): string {
  return [...vertices].sort((a, b) => a - b).join(",");
}

function validateAttachments(surface: PreparedDeformableSurface, count: number): void {
  const edges = new Set<string>();
  const faces = new Set<string>();
  const { triangles, seams, hinges } = surface;
  requireSurface(Array.isArray(seams) && (hinges === undefined || Array.isArray(hinges)), "Invalid seams or hinges.");
  if (seams.length === 0 && !hinges?.length) return;
  for (let at = 0; at < triangles.length; at += 3) {
    const a = triangles[at], b = triangles[at + 1], c = triangles[at + 2];
    edges.add(primitiveKey([a, b]));
    edges.add(primitiveKey([b, c]));
    edges.add(primitiveKey([c, a]));
    faces.add(primitiveKey([a, b, c]));
  }
  const validateAttachment = (attachment: SurfaceAttachment, id: string) => {
    const { vertices, weights } = attachment;
    requireSurface(Array.isArray(vertices) && vertices.length >= 1 && vertices.length <= 3 &&
      vertices.every(index => validIndex(index, count)) && new Set(vertices).size === vertices.length &&
      finiteArray(weights, vertices.length) && weights.every(weight => weight > 0 && weight <= 1) &&
      Math.abs(weights.reduce((sum, weight) => sum + weight, 0) - 1) <= 1e-6 &&
      (attachment.sourceRestM === undefined || finiteArray(attachment.sourceRestM, 3)) &&
      (attachment.restMappingErrorM === undefined ||
        (Number.isFinite(attachment.restMappingErrorM) && attachment.restMappingErrorM >= 0)) &&
      (vertices.length === 1 || (vertices.length === 2 && edges.has(primitiveKey(vertices))) ||
        (vertices.length === 3 && faces.has(primitiveKey(vertices)))), `Invalid attachment in seam ${id}.`);
  };
  const ids = new Set<string>();
  for (const seam of seams as readonly SurfaceSeam[]) {
    requireSurface(typeof seam?.id === "string" && seam.id.length > 0 && !ids.has(seam.id) &&
      typeof seam.sourceId === "string" && seam.sourceId.length > 0 && Number.isSafeInteger(seam.order) &&
      seam.order >= 0 && typeof seam.active === "boolean" && Number.isFinite(seam.restGapM) && seam.restGapM >= 0 &&
      Number.isFinite(seam.stiffnessNPerM) && seam.stiffnessNPerM > 0, "Invalid or duplicate seam.");
    ids.add(seam.id);
    validateAttachment(seam.a, seam.id);
    validateAttachment(seam.b, seam.id);
    requireSurface(seam.a.vertices.every(vertex => !seam.b.vertices.includes(vertex)), `Overlapping attachments in seam ${seam.id}.`);
  }
  const hingeEdges = new Set<string>();
  for (const hinge of hinges ?? []) {
    const [a, b, left, right] = hinge.vertices;
    const edge = primitiveKey([a, b]);
    requireSurface(hinge.vertices.length === 4 && new Set(hinge.vertices).size === 4 &&
      faces.has(primitiveKey([a, b, left])) && faces.has(primitiveKey([a, b, right])) &&
      !hingeEdges.has(edge) && Number.isFinite(hinge.restAngleRad), "Invalid or duplicate bend hinge.");
    hingeEdges.add(edge);
  }
}

function validateCollision(collision: SurfaceCollision): void {
  requireSurface(collision?.initialPolicy === "require-separated" && Number.isSafeInteger(collision.filterRings) &&
    collision.filterRings >= 1 && [collision.selfRadiusM, collision.bodyRadiusM, collision.selfStiffnessNPerM,
      collision.bodyStiffnessNPerM, collision.queryRadiusM].every(value => Number.isFinite(value) && value > 0) &&
    collision.queryRadiusM > Math.max(collision.selfRadiusM, collision.bodyRadiusM), "Invalid surface collision settings.");
  const collider = collision.collider;
  if (!collider) return;
  const count = validateMesh("collider", collider.positionsM, collider.triangles);
  for (const pose of collider.nextPosesM ?? []) {
    requireSurface(validateMesh("collider pose", pose, collider.triangles) === count, "Collider pose changes vertex count.");
  }
}

function validateProvenance(provenance: SurfaceProvenance, count: number): void {
  requireSurface(typeof provenance?.application === "string" && provenance.application.length > 0 &&
    typeof provenance.documentRevision === "string" && provenance.documentRevision.length > 0 &&
    Array.isArray(provenance.pieces), "Invalid surface provenance.");
  const ids = new Set<string>();
  let start = 0;
  for (const piece of provenance.pieces as readonly SurfacePiece[]) {
    requireSurface(typeof piece?.id === "string" && piece.id.length > 0 && !ids.has(piece.id) &&
      piece.start === start && Number.isSafeInteger(piece.count) && piece.count > 0 &&
      (piece.sourceVertexIds === undefined || (Array.isArray(piece.sourceVertexIds) &&
        piece.sourceVertexIds.length === piece.count && piece.sourceVertexIds.every((id: string) => typeof id === "string" && id.length > 0))),
    "Invalid or duplicate surface piece range.");
    ids.add(piece.id);
    start += piece.count;
  }
  requireSurface(start === count, "Surface piece ranges must cover every vertex.");
}

function validateCreases(surface: PreparedDeformableSurface): void {
  if (surface.creaseTargets === undefined) return;
  requireSurface(Array.isArray(surface.creaseTargets), "Invalid crease targets.");
  const pieces = new Set(surface.provenance.pieces.map(piece => piece.id));
  const ids = new Set<string>();
  for (const target of surface.creaseTargets as readonly SurfaceCreaseTarget[]) {
    requireSurface(typeof target?.id === "string" && target.id.length > 0 && !ids.has(target.id) &&
      pieces.has(target.pieceId) && finiteArray(target.startRestM, 3) && finiteArray(target.endRestM, 3) &&
      target.startRestM.some((value, axis) => value !== target.endRestM[axis]) &&
      Number.isFinite(target.targetAngleRad) && Number.isFinite(target.bendRadiusM) && target.bendRadiusM >= 0 &&
      Number.isFinite(target.neutralAxisRatio) && target.neutralAxisRatio >= 0 && target.neutralAxisRatio <= 1,
    "Invalid or duplicate crease target.");
    ids.add(target.id);
  }
}
