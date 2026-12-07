// SPDX-License-Identifier: Apache-2.0
// Adapts the released NeDO surface, bending and stitching energies (see ../NOTICE).
import { validatePreparedDeformableSurface, type PreparedDeformableSurface, type SurfaceAttachment } from "@atelier/sim/surface";
import { add, addTo, cross, dot, length, norm2, read, scale, sub, type Vec3 } from "./vector";

export type Edge = [number, number];
export type Triangle = [number, number, number];
type Hinge = [number, number, number, number];
interface Face {
  vertices: Triangle;
  area: number;
  inverse: [number, number, number];
}

export function meshTopology(triangles: readonly number[]) {
  const faces: Triangle[] = [];
  const incidence = new Map<string, { edge: Edge; opposite: number[] }>();
  for (let i = 0; i < triangles.length; i += 3) {
    const [a, b, c] = triangles.slice(i, i + 3);
    faces.push([a, b, c]);
    for (const [x, y, opposite] of [[a, b, c], [b, c, a], [c, a, b]]) {
      const edge: Edge = [Math.min(x, y), Math.max(x, y)];
      const key = edge.join(",");
      const pair = incidence.get(key) ?? { edge, opposite: [] };
      pair.opposite.push(opposite);
      incidence.set(key, pair);
    }
  }
  const edges: Edge[] = [], hinges: Hinge[] = [];
  for (const { edge, opposite } of incidence.values()) {
    if (opposite.length > 2) throw new Error("NeDO needs manifold edges.");
    edges.push(edge);
    if (opposite.length === 2) hinges.push([opposite[0], opposite[1], ...edge]);
  }
  edges.sort(([a, b], [c, d]) => a - c || b - d);
  return { faces, edges, hinges };
}

const attached = (positions: ArrayLike<number>, anchor: SurfaceAttachment): Vec3 =>
  anchor.vertices.reduce<Vec3>((sum, vertex, index) => add(sum, scale(read(positions, vertex), anchor.weights[index])), [0, 0, 0]);

export interface PhysicalPotential {
  energyJ: { inertia: number; gravity: number; stretching: number; bending: number; stitch: number };
  gradientN: Float64Array;
}

export function prepareSurfacePotential(surface: PreparedDeformableSurface) {
  validatePreparedDeformableSurface(surface);
  const [material] = surface.materials;
  const leather = material.model === "leather-trial-v1";
  if (surface.materials.length !== 1 || (!leather && (material.model !== "nedo-isotropic-v1" ||
      surface.hinges?.length || surface.creaseTargets?.length || surface.localThicknessM))) {
    throw new Error("The NeDO prototype supports the stock cloth and nominal leather trial laws.");
  }
  if (leather && (!surface.localThicknessM || !material.thicknessM ||
      (surface.creaseTargets?.length && !surface.hinges?.length))) {
    throw new Error("A leather trial needs spatial thickness and the crease hinge targets.");
  }
  const { stretchNPerM: mu, areaNPerM, bendN, friction } = material.parameters;
  if (![mu, areaNPerM, bendN, friction].every(value => Number.isFinite(value) && value >= 0)) {
    throw new Error("Invalid NeDO stock physical parameters.");
  }
  const topology = meshTopology(surface.triangles);
  const rest = surface.restPositionsM;
  const thicknessFactor = (vertices: readonly number[]) => surface.localThicknessM ?
    vertices.reduce((sum, i) => sum + surface.localThicknessM![i], 0) / (vertices.length * material.thicknessM!) : 1;
  const faces: Face[] = topology.faces.map(vertices => {
    const [a, b, c] = vertices.map(vertex => read(rest, vertex));
    const u = sub(b, a), v = sub(c, a);
    const base = length(u);
    const projection = dot(u, v) / base;
    const area = length(cross(u, v)) * 0.5;
    const height = 2 * area / base;
    return { vertices, area: area * thicknessFactor(vertices), inverse: [1 / base, -projection / (base * height), 1 / height] };
  });
  const declaredHinges = new Map(surface.hinges?.map(hinge => [hinge.vertices.slice(0, 2).sort((a, b) => a - b).join(","), hinge]));
  const hinges = topology.hinges.map(meshHinge => {
    const declared = declaredHinges.get(meshHinge.slice(2).join(","));
    const vertices: Hinge = declared ?
      [declared.vertices[2], declared.vertices[3], declared.vertices[0], declared.vertices[1]] : meshHinge;
    return {
      vertices,
      angle: declared?.restAngleRad ?? 0,
      weight: bendN * thicknessFactor(vertices.slice(2)) ** 3 * length(sub(read(rest, vertices[3]), read(rest, vertices[2]))),
    };
  });
  const seams = surface.seams.filter(seam => seam.active);
  const bulk = mu + areaNPerM;
  const slope = (bulk * (1e-10 - 1) - mu) / 2e-10;

  function evaluate(positions: ArrayLike<number>, inertial: ArrayLike<number>, timestepS: number, gravityMPerS2: number): PhysicalPotential {
    if (positions.length !== rest.length || inertial.length !== rest.length ||
        !Number.isFinite(timestepS) || timestepS <= 0 || !Number.isFinite(gravityMPerS2) || gravityMPerS2 < 0) {
      throw new Error("Invalid NeDO incremental potential input.");
    }
    const energyJ = { inertia: 0, gravity: 0, stretching: 0, bending: 0, stitch: 0 };
    const gradientN = new Float64Array(rest.length);
    for (const [vertex, mass] of surface.vertexMassKg.entries()) {
      const x = read(positions, vertex);
      const dx = sub(x, read(inertial, vertex));
      const factor = mass / (timestepS * timestepS);
      energyJ.inertia += 0.5 * factor * norm2(dx);
      energyJ.gravity += mass * gravityMPerS2 * x[1];
      addTo(gradientN, vertex, scale(dx, factor));
      gradientN[vertex * 3 + 1] += mass * gravityMPerS2;
    }
    for (const { vertices: [i, j, k], area, inverse: [d00, d01, d11] } of faces) {
      const a = sub(read(positions, j), read(positions, i));
      const b = sub(read(positions, k), read(positions, i));
      const f0 = scale(a, d00), f1 = add(scale(a, d01), scale(b, d11));
      const normal = cross(f0, f1);
      const determinant = norm2(normal);
      const ratio = Math.sqrt(Math.max(determinant, 1e-20));
      const stretch = ratio - 1;
      energyJ.stretching += area * (
        0.5 * mu * (norm2(f0) + norm2(f1) - 2 * ratio) + 0.5 * bulk * stretch * stretch +
        slope * Math.min(0, determinant - 1e-20));
      const derivative = determinant < 1e-20 ? slope : (bulk * stretch - mu) / (2 * ratio);
      const p0 = scale(add(scale(f0, mu), scale(cross(f1, normal), 2 * derivative)), area);
      const p1 = scale(add(scale(f1, mu), scale(cross(normal, f0), 2 * derivative)), area);
      const gj = add(scale(p0, d00), scale(p1, d01)), gk = scale(p1, d11);
      addTo(gradientN, i, add(gj, gk), -1);
      addTo(gradientN, j, gj);
      addTo(gradientN, k, gk);
    }
    for (const { vertices, weight, angle } of hinges) {
      energyJ.bending += bend(positions, vertices, weight, angle, gradientN);
    }
    for (const seam of seams) {
      const delta = sub(attached(positions, seam.a), attached(positions, seam.b));
      const gap = length(delta);
      const stretch = gap - seam.restGapM;
      if (gap === 0 && seam.restGapM > 0) throw new Error(`Collapsed offset seam ${seam.id}.`);
      const force = scale(delta, seam.stiffnessNPerM * (seam.restGapM === 0 ? 1 : stretch / gap));
      energyJ.stitch += 0.5 * seam.stiffnessNPerM * stretch * stretch;
      seam.a.vertices.forEach((vertex, index) => addTo(gradientN, vertex, force, seam.a.weights[index]));
      seam.b.vertices.forEach((vertex, index) => addTo(gradientN, vertex, force, -seam.b.weights[index]));
    }
    return { energyJ, gradientN };
  }
  return { ...topology, evaluate, friction };
}

function derivativeNormal(normal: Vec3, magnitude: number, gradient: Vec3): Vec3 {
  return scale(sub(gradient, scale(normal, dot(normal, gradient))), 1 / magnitude);
}

function bend(positions: ArrayLike<number>, vertices: Hinge, weight: number, restAngle: number, gradient: Float64Array) {
  if (weight === 0) return 0;
  const [x0, x1, x2, x3] = vertices.map(vertex => read(positions, vertex));
  const a = sub(x2, x0), b = sub(x3, x0), c = sub(x3, x1), d = sub(x2, x1);
  const first = cross(a, b), second = cross(c, d), edge = sub(x3, x2);
  const al = length(first), bl = length(second), el = length(edge);
  if (Math.min(al, bl, el) < 1e-6) return 0;
  const n1 = scale(first, 1 / al), n2 = scale(second, 1 / bl), tangent = scale(edge, 1 / el);
  const normalsCross = cross(n1, n2);
  const cosine = dot(n1, n2), sine = dot(tangent, normalsCross);
  const difference = Math.atan2(sine, cosine) - restAngle;
  const angleError = restAngle === 0 ? difference : Math.atan2(Math.sin(difference), Math.cos(difference));
  const coefficient = weight * angleError / (cosine * cosine + sine * sine);
  const dc = -sine * coefficient, ds = cosine * coefficient;
  const g1 = derivativeNormal(n1, al, add(scale(n2, dc), scale(cross(n2, tangent), ds)));
  const g2 = derivativeNormal(n2, bl, add(scale(n1, dc), scale(cross(tangent, n1), ds)));
  const ge = derivativeNormal(tangent, el, scale(normalsCross, ds));
  const ga = cross(b, g1), gb = cross(g1, a), gc = cross(d, g2), gd = cross(g2, c);
  addTo(gradient, vertices[0], add(ga, gb), -1);
  addTo(gradient, vertices[1], add(gc, gd), -1);
  addTo(gradient, vertices[2], sub(add(ga, gd), ge));
  addTo(gradient, vertices[3], add(add(gb, gc), ge));
  return 0.5 * weight * angleError * angleError;
}
