#!/usr/bin/env python3
"""Run an Atelier surface job with the pinned NeDO CUDA implementation."""

import argparse
import hashlib
import json
import math
import os
import subprocess
import sys
import tempfile
from pathlib import Path

COMMIT = "b857e4536ba1306a8d610349a8e7eb1da46634e9"
# Kept in step with NEDO_CHECKPOINTS in packages/sim/src/nedoReference.ts.
CHECKPOINTS = {
    "2026-12-05": "2be06733c735120e89ad008b1a79e216290a3026db9b83d5cb6389e06b3c498f",
    "2026-12-08": "5df65e05d5b5f9247aa3b35abc78bd22505d395375afcaa14f8263476f85762a",
}
DEFAULT_CHECKPOINT = "2026-12-05"
SCENE_FORMAT = "atelier.deformable-surface"


def require(condition, message):
    if not condition:
        raise ValueError(message)


def finite(value):
    return type(value) in (int, float) and math.isfinite(value)


def positive(value):
    return finite(value) and value > 0


def numeric_array(values, count):
    return isinstance(values, list) and len(values) == count and all(map(finite, values))


def check_mesh(positions, triangles, description):
    n = len(positions) // 3
    require(n >= 3 and numeric_array(positions, 3 * n), f"Invalid {description} positions")
    require(len(triangles) >= 3 and len(triangles) % 3 == 0 and
            all(type(i) is int and 0 <= i < n for i in triangles), f"Invalid {description} triangles")
    for at in range(0, len(triangles), 3):
        a, b, c = (vertex * 3 for vertex in triangles[at:at + 3])
        ux, uy, uz = (positions[b + axis] - positions[a + axis] for axis in range(3))
        vx, vy, vz = (positions[c + axis] - positions[a + axis] for axis in range(3))
        area2 = math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx)
        require(finite(area2) and area2 > 2e-12, f"Degenerate {description} triangle at face {at // 3}")
    return n


def stitch_parameters(surface):
    rows, ratios, stiffness, active = [], [], None, []
    for seam in surface["seams"]:
        if not seam["active"]:
            continue
        require(seam["restGapM"] == 0, "The stock law supports zero-rest-gap seams")
        value = seam["stiffnessNPerM"]
        require(positive(value) and stiffness in (None, value),
                "The stock law requires one positive stitch stiffness")
        stiffness = value
        a, b = seam["a"], seam["b"]
        if len(b["vertices"]) == 1:
            a, b = b, a
        av, bv, bw = a["vertices"], b["vertices"], b["weights"]
        require(len(av) == 1 and len(bv) in (1, 2) and a["weights"] == [1] and
                numeric_array(bw, len(bv)) and all(0 < w <= 1 for w in bw) and
                abs(sum(bw) - 1) < 1e-6 and
                all(type(i) is int and 0 <= i < len(surface["pinMask"]) for i in av + bv) and
                av[0] not in bv, "The stock law supports vertex-to-vertex or vertex-to-edge stitches")
        rows.append([av[0], bv[0], bv[-1]])
        ratios.append(bw[-1] if len(bv) == 2 else 0)
        active.append(seam["id"])
    return rows, ratios, stiffness, active


def read_job(data):
    job = json.loads(data)
    require(job["format"] == "atelier.nedo-reference-job" and job["version"] == 1, "Unknown job format")
    scene = job["surface"]
    require(scene["format"] == SCENE_FORMAT and scene["version"] == 1 and scene["units"] == "m-kg-s",
            "Unknown surface format or units")
    require(all(type(job[key]) is int and job[key] > 0 for key in ("steps", "iterations")),
            "Steps and optimizer iterations must be positive integers")
    require(positive(job["timestepS"]) and all(finite(job[key]) and job[key] >= 0
            for key in ("gravityMPerS2", "dampingPerS")), "Invalid physical step settings")
    n = check_mesh(scene["positionsM"], scene["triangles"], "current cloth")
    require(check_mesh(scene["restPositionsM"], scene["triangles"], "rest cloth") == n,
            "Rest mesh has a different vertex count")
    require(numeric_array(scene["velocitiesMPerS"], n * 3) and
            numeric_array(scene["vertexMassKg"], n) and all(map(positive, scene["vertexMassKg"])) and
            numeric_array(scene["pinMask"], n) and all(value in (0, 1) for value in scene["pinMask"]),
            "Invalid cloth velocities, physical mass or pin mask")
    require(len(scene["materials"]) == 1 and scene["materials"][0]["model"] == "nedo-isotropic-v1" and
            scene["faceMaterials"] == [0] * (len(scene["triangles"]) // 3) and
            not scene.get("hinges") and not scene.get("creaseTargets") and not scene.get("localThicknessM"),
            "The pinned NeDO solver requires the single-material stock law and flat rest hinges")
    material = scene["materials"][0]
    require(positive(material["arealDensityKgPerM2"]) and
            all(finite(material["parameters"].get(key)) and material["parameters"][key] >= 0
                for key in ("stretchNPerM", "areaNPerM", "bendN", "friction")),
            "Invalid NeDO material parameters")
    collision = scene["collision"]
    require(collision["initialPolicy"] == "require-separated" and
            all(positive(collision[key]) for key in ("selfRadiusM", "bodyRadiusM", "selfStiffnessNPerM",
                "bodyStiffnessNPerM", "queryRadiusM")) and
            collision["queryRadiusM"] > max(collision["selfRadiusM"], collision["bodyRadiusM"]) and
            type(collision["filterRings"]) is int and collision["filterRings"] >= 1,
            "Invalid contact settings")
    collider = collision.get("collider")
    if collider:
        require(not collider.get("nextPosesM"), "This reference route supports a static collider")
        check_mesh(collider["positionsM"], collider["triangles"], "collider")
    stitch_parameters(scene)
    return job


def pinned_checkout(upstream, name=DEFAULT_CHECKPOINT):
    def git(*args):
        return subprocess.check_output(["git", "-C", str(upstream), *args], text=True).strip()

    path = f"checkpoints/{name}.pt"
    require(git("rev-parse", "HEAD") == COMMIT, f"Expected upstream NeDO revision {COMMIT}")
    require(not git("status", "--porcelain", "--", "nedo", "config.yaml", path),
            "Use an unmodified NeDO checkout")
    checkpoint = upstream / path
    require(hashlib.sha256(checkpoint.read_bytes()).hexdigest() == CHECKPOINTS[name], "NeDO checkpoint hash differs")
    return checkpoint


def solve(job, upstream, trace, *, checkpoint_name=DEFAULT_CHECKPOINT, cpu_probe=False):
    checkpoint = pinned_checkout(upstream, checkpoint_name)
    if cpu_probe:
        os.environ["TRITON_INTERPRET"] = "1"
    try:
        import torch
    except ModuleNotFoundError as error:
        raise RuntimeError("Install the pinned checkout's Python and CUDA dependencies first") from error

    require(cpu_probe or torch.cuda.is_available(),
            "NeDO reference requires an NVIDIA CUDA GPU visible to PyTorch")
    sys.path.insert(0, str(upstream))
    from dataclasses import replace

    from nedo import Control, LearnedOptimizer, Material, ModelBuilder, Solver, State
    from nedo.config import inference_weights, load_checkpoint, load_config, resolve_device
    from nedo.energy import StitchEnergy, scalar_terms

    class EagerReferenceSolver(Solver):
        def inference_network(self):
            # Use the released FP32 model so intermediate browser results can be compared directly.
            return self.network

    if cpu_probe:
        from cpu_probe import prepare_cpu_probe

        prepare_cpu_probe(torch)
    device = torch.device("cpu") if cpu_probe else resolve_device()

    def tensor(data, dtype=torch.float32):
        return torch.tensor(data, dtype=dtype, device=device)

    def flat(values):
        return values.detach().flatten().tolist()

    surface = job["surface"]
    material = surface["materials"][0]
    p = material["parameters"]
    coll = surface["collision"]
    geometry = coll.get("collider")
    rows, ratios, stiffness, active_seams = stitch_parameters(surface)
    stitch_ids = tensor(rows, torch.long).reshape(-1, 3)
    stitch_ratios = tensor(ratios)
    pins = tensor(surface["pinMask"], torch.bool)
    upstream_config = load_config(upstream / "config.yaml")
    physics = replace(upstream_config.physics, dt=job["timestepS"], gravity=job["gravityMPerS2"],
                      damping_rate=job["dampingPerS"], body_contact_radius=coll["bodyRadiusM"],
                      cloth_contact_radius=coll["selfRadiusM"], body_contact_stiffness=coll["bodyStiffnessNPerM"],
                      cloth_contact_stiffness=coll["selfStiffnessNPerM"])
    config = replace(upstream_config.solver, iterations=job["iterations"], dat=True, cuda_graph=False,
                     query_radius=coll["queryRadiusM"], filter_rings=coll["filterRings"],
                     vt_buffer_size=None, ee_buffer_size=None)
    rest = tensor(surface["restPositionsM"]).reshape(-1, 3)
    faces = tensor(surface["triangles"], torch.long).reshape(-1, 3)
    weight = Material(density=material["arealDensityKgPerM2"], tri_ke=p["stretchNPerM"], tri_ka=p["areaNPerM"],
                      edge_ke=p["bendN"], friction=p["friction"])
    model = ModelBuilder(rest, faces, pinned=pins, stitches=(stitch_ids, stitch_ratios)).build(
        weight, physics, filter_rings=config.filter_rings)
    require(torch.allclose(model.vertex_mass, tensor(surface["vertexMassKg"]), rtol=2e-5, atol=0),
            "Prepared mass differs from NeDO's rest-area mass")

    weights = inference_weights(load_checkpoint(checkpoint))
    network = LearnedOptimizer(**weights["config"]["network"]).to(device).eval()
    network.load_state_dict(weights["network"])
    body = tensor(geometry["positionsM"] if geometry else []).reshape(-1, 3)
    body_faces = tensor(geometry["triangles"] if geometry else [], torch.long).reshape(-1, 3)
    solver = EagerReferenceSolver(model, network, body_faces, config=config, prescribe_pins=True)
    if rows:
        solver.energy = StitchEnergy(solver.energy, stitch_ids, stitch_ratios, stiffness,
                                     tensor([], torch.long), 0)
    positions = tensor(surface["positionsM"]).reshape(-1, 3)
    velocity = tensor(surface["velocitiesMPerS"]).reshape(-1, 3)
    control = Control(body, body, positions[pins])
    state = State(positions, velocity)

    def body_clearance(positions):
        return float(solver.body_query.query(positions, body).clearance.min()) if solver.body_query else None

    clearance = body_clearance(positions)
    require(clearance is None or clearance >= -1e-6, "The seed contains a cloth vertex inside the body")
    # Classification here complements the application's independent triangle/trajectory checks.
    # Use mesh incidence only during the initial check, before seams can exclude eventual neighbors.
    from nedo.collision import Detector

    initial_model = ModelBuilder(rest, faces, pinned=pins).build(weight, physics, filter_rings=1)
    initial_pairs = Detector(initial_model, config).detect(positions, 1e-6, capture=False)
    require(not len(initial_pairs.vertex_ids) and not len(initial_pairs.edge_a),
            "The initial cloth has coincident or intersecting non-incident primitives")

    steps = []
    with torch.no_grad():
        for frame in range(1, job["steps"] + 1):
            solver.prepare(state, control)
            samples = [flat(state.candidate)] if trace else None
            for iteration in range(config.iterations):
                update = solver.iterate(state, control, compute_energy=iteration == config.iterations - 1)
                solver.accept(state, update)
                if trace:
                    samples.append(flat(state.candidate))
            gradient = solver.network_inputs(state, state.candidate)["gradient"][0, ~pins]
            residual = float(gradient.double().square().mean().sqrt()) if gradient.numel() else 0
            candidate = state.candidate
            require(bool(torch.isfinite(candidate).all()) and math.isfinite(residual),
                    f"Non-finite NeDO result at step {frame}")
            require(torch.equal(candidate[pins], control.pin_targets), f"NeDO pin targets were truncated at step {frame}")
            if rows:
                i, j, k = stitch_ids.unbind(dim=1)
                target = torch.lerp(candidate[j], candidate[k], stitch_ratios[:, None])
                gap = float((candidate[i] - target).norm(dim=1).max())
            else:
                gap = 0
            pairs = state.collision_snapshot.contacts
            terms = scalar_terms(update.terms)
            steps.append({
                "frame": frame, "positionsM": flat(candidate), "energyJ": {**terms, "total": sum(terms.values())},
                "freeVertexGradientRmsN": residual, "maxActiveSeamGapM": gap,
                "candidatePairs": {"vertexTriangle": len(pairs.vertex_ids), "edgeEdge": len(pairs.edge_a)},
                "minBodyClearanceM": body_clearance(candidate),
            })
            if trace:
                steps[-1]["iteratesM"] = samples
            solver.finish(state)
    return {
        "format": "atelier.nedo-reference-result", "version": 1,
        "backend": "nedo-cpu-probe" if cpu_probe else "nedo-cuda",
        "upstreamCommit": COMMIT, "checkpointSha256": CHECKPOINTS[checkpoint_name], "trace": trace,
        "configuration": {"network": "pytorch-float32", "dat": True, "cudaGraph": False,
                          "initialization": config.initialization, "scaleScope": config.scale_scope,
                          "timestepS": job["timestepS"], "iterations": config.iterations,
                          "automaticPairCapacity": True, "activeSeams": active_seams},
        "steps": steps,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("job", type=Path)
    parser.add_argument("result", type=Path, nargs="?")
    parser.add_argument("--upstream", type=Path)
    parser.add_argument("--checkpoint", choices=CHECKPOINTS, default=DEFAULT_CHECKPOINT)
    parser.add_argument("--check", action="store_true", help="Validate the file and stock solver capabilities on any host")
    parser.add_argument("--trace", action="store_true", help="Record the predictor and every accepted optimizer iterate")
    parser.add_argument("--cpu-probe", action="store_true", help="Interpret pinned kernels on a CPU for small development fixtures")
    args = parser.parse_args()
    try:
        data = args.job.read_bytes()
        job = read_job(data)
        if args.check:
            if args.upstream:
                pinned_checkout(args.upstream.resolve(), args.checkpoint)
            surface = job["surface"]
            print(f"{len(surface['positionsM']) // 3} vertices, {len(surface['triangles']) // 3} faces, "
                  f"{len(stitch_parameters(surface)[0])} active stitches, {sum(surface['vertexMassKg']):.9g} kg")
            return
        if not args.upstream or not args.result:
            parser.error("a CUDA run requires RESULT and --upstream")
        if args.result.exists():
            raise ValueError(f"Output already exists: {args.result}")
        result = solve(job, args.upstream.resolve(), args.trace,
                       checkpoint_name=args.checkpoint, cpu_probe=args.cpu_probe)
        result["jobSha256"] = hashlib.sha256(data).hexdigest()
        args.result.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(mode="w", dir=args.result.parent, delete=False) as output:
            temporary = Path(output.name)
            try:
                json.dump(result, output, allow_nan=False, separators=(",", ":"))
                output.flush()
                # Create the final name atomically and refuse to replace another run's result.
                args.result.hardlink_to(temporary)
            finally:
                temporary.unlink()
        last = result["steps"][-1]
        print(f"{args.result}: {last['frame']} steps, residual {last['freeVertexGradientRmsN']:.6g} N RMS, "
              f"max active seam gap {last['maxActiveSeamGapM']:.6g} m")
    except (KeyError, TypeError, ValueError, RuntimeError, OSError, subprocess.CalledProcessError) as error:
        parser.exit(1, f"NeDO reference: {error}\n")


if __name__ == "__main__":
    main()
