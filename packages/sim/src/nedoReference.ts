import { validatePreparedDeformableSurface, type PreparedDeformableSurface } from "./surface";

export interface NedoReferenceJob {
  readonly format: "atelier.nedo-reference-job";
  readonly version: 1;
  readonly surface: PreparedDeformableSurface;
  readonly steps: number;
  readonly iterations: number;
  readonly timestepS: number;
  readonly gravityMPerS2: number;
  readonly dampingPerS: number;
}

export interface NedoReferenceStep {
  readonly frame: number;
  readonly positionsM: readonly number[];
  /** Predictor boundary followed by each accepted optimizer iterate. */
  readonly iteratesM?: readonly (readonly number[])[];
  readonly energyJ: Readonly<Record<string, number>>;
  readonly freeVertexGradientRmsN: number;
  readonly maxActiveSeamGapM: number;
  readonly candidatePairs: { readonly vertexTriangle: number; readonly edgeEdge: number };
  readonly minBodyClearanceM: number | null;
}

export interface NedoReferenceResult {
  readonly format: "atelier.nedo-reference-result";
  readonly version: 1;
  readonly jobSha256: string;
  readonly backend: "nedo-cuda" | "nedo-cpu-probe";
  readonly upstreamCommit: string;
  readonly checkpointSha256: string;
  readonly trace: boolean;
  readonly steps: readonly NedoReferenceStep[];
}

export const NEDO_REFERENCE_COMMIT = "b857e4536ba1306a8d610349a8e7eb1da46634e9";
/** SHA-256 of the released checkpoints whose weights ship with the browser solver. */
export const NEDO_CHECKPOINTS = {
  "2026-12-05": "2be06733c735120e89ad008b1a79e216290a3026db9b83d5cb6389e06b3c498f",
  "2026-12-08": "5df65e05d5b5f9247aa3b35abc78bd22505d395375afcaa14f8263476f85762a",
} as const;
/** The default checkpoint. */
export const NEDO_REFERENCE_CHECKPOINT = NEDO_CHECKPOINTS["2026-12-05"];

/** Serialize with JSON.stringify and pass the exact downloaded bytes to the runner. */
export function createNedoReferenceJob(
  surface: PreparedDeformableSurface,
  options: Partial<Pick<NedoReferenceJob, "steps" | "iterations" | "timestepS" | "gravityMPerS2" | "dampingPerS">> = {},
): NedoReferenceJob {
  validatePreparedDeformableSurface(surface);
  const job: NedoReferenceJob = {
    format: "atelier.nedo-reference-job",
    version: 1,
    surface,
    steps: options.steps ?? 30,
    iterations: options.iterations ?? 30,
    timestepS: options.timestepS ?? 1 / 300,
    gravityMPerS2: options.gravityMPerS2 ?? 9.81,
    dampingPerS: options.dampingPerS ?? 0,
  };
  validateOptions(job);
  return job;
}

function validateOptions(job: NedoReferenceJob): void {
  if (!Number.isSafeInteger(job.steps) || job.steps <= 0 ||
      !Number.isSafeInteger(job.iterations) || job.iterations <= 0 ||
      !Number.isFinite(job.timestepS) || job.timestepS <= 0 ||
      !Number.isFinite(job.gravityMPerS2) || job.gravityMPerS2 < 0 ||
      !Number.isFinite(job.dampingPerS) || job.dampingPerS < 0) {
    throw new Error("Invalid NeDO reference step settings.");
  }
}

export async function readNedoReferenceResult(
  json: string, exportedJob: string, requireTrace = true,
  options: { acceptPreviousRelease?: boolean } = {},
): Promise<NedoReferenceResult> {
  const job: NedoReferenceJob = JSON.parse(exportedJob);
  const result: NedoReferenceResult = JSON.parse(json);
  validateOptions(job);
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(exportedJob));
  const sha = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
  // Opt in only for applications that accepted files from this earlier
  // release. It shipped a single checkpoint. Enforce all other checks below.
  const previous = options.acceptPreviousRelease && result?.upstreamCommit === "d8584335350e9171096d852378e55f47f60b82b8"
    && result.checkpointSha256 === NEDO_CHECKPOINTS["2026-12-05"];
  if (result?.format !== "atelier.nedo-reference-result" || result.version !== 1 ||
      (result.backend !== "nedo-cuda" && result.backend !== "nedo-cpu-probe") ||
      (!previous && result.upstreamCommit !== NEDO_REFERENCE_COMMIT) ||
      !Object.values<string>(NEDO_CHECKPOINTS).includes(result.checkpointSha256)) {
    throw new Error("Unrecognized NeDO reference result or checkpoint.");
  }
  if (result.jobSha256 !== sha) throw new Error("The result belongs to a different NeDO job.");
  if (typeof result.trace !== "boolean" || (requireTrace && !result.trace)) {
    throw new Error("This result needs the predictor and accepted optimizer trajectory. Run the reference with --trace.");
  }
  if (!Array.isArray(result.steps) || result.steps.length !== job.steps) {
    throw new Error("Incomplete NeDO reference result.");
  }
  const length = job.surface.positionsM.length;
  const validPositions = (positions: readonly number[]) =>
    Array.isArray(positions) && positions.length === length && positions.every(Number.isFinite);
  (result.steps as readonly NedoReferenceStep[]).forEach((step, index) => {
    const iterates = step?.iteratesM;
    if (step?.frame !== index + 1 || !validPositions(step.positionsM) ||
      (result.trace && (!Array.isArray(iterates) || iterates.length !== job.iterations + 1 ||
        !iterates.every(validPositions) ||
        !step.positionsM.every((value, coordinate) => value === iterates.at(-1)?.[coordinate]))) ||
      !step.energyJ || typeof step.energyJ !== "object" || Array.isArray(step.energyJ) ||
      Object.keys(step.energyJ).length === 0 || !Object.values(step.energyJ).every(Number.isFinite) ||
      !finiteNonnegative(step.freeVertexGradientRmsN) || !finiteNonnegative(step.maxActiveSeamGapM) ||
      !Number.isSafeInteger(step.candidatePairs?.vertexTriangle) || step.candidatePairs.vertexTriangle < 0 ||
      !Number.isSafeInteger(step.candidatePairs?.edgeEdge) || step.candidatePairs.edgeEdge < 0 ||
      (job.surface.collision.collider ? !Number.isFinite(step.minBodyClearanceM) : step.minBodyClearanceM !== null)) {
      throw new Error(`Invalid NeDO result at physical step ${index + 1}.`);
    }
  });
  return result;
}

function finiteNonnegative(value: number): boolean {
  return Number.isFinite(value) && value >= 0;
}
