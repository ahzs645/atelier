"""Pack the pinned FP32 weights and generate a PyTorch optimizer parity fixture."""

import argparse
import hashlib
import json
import sys
from pathlib import Path

from run import pinned_checkout, CHECKPOINTS, DEFAULT_CHECKPOINT


# Kept in the same order as PARAMETER_LAYOUT in packages/sim-nedo/src/network-layout.ts.
LAYERS = (
    "input_encoder.0", "input_encoder.2", "blocks.0.norm1", "blocks.0.projection",
    "blocks.0.norm2", "blocks.0.mlp.0", "blocks.0.mlp.2", "output_norm",
    "direction_head.0", "direction_head.2", "scale_head.0", "scale_head.2",
)


def write_network(upstream, output, fixture, name):
    import torch

    checkpoint = torch.load(pinned_checkout(upstream, name), weights_only=True, map_location="cpu")
    state = checkpoint["network"]
    names = [f"{layer}.{kind}" for layer in LAYERS for kind in ("weight", "bias")]
    if set(state) != set(names) or sum(value.numel() for value in state.values()) != 113574:
        raise ValueError("Checkpoint does not have the released width-96/depth-1 parameter layout")
    data = b"".join(state[name].detach().contiguous().numpy().astype("<f4").tobytes() for name in names)
    output.write_bytes(data)
    print(f"{output}: {hashlib.sha256(data).hexdigest()} ({len(data)} bytes)")

    if fixture:
        sys.path.insert(0, str(upstream))
        from nedo.nn.network import LearnedOptimizer, MeshGraph
        from nedo.state import History

        torch.set_num_threads(1)
        network = LearnedOptimizer(**checkpoint["config"]["network"]).eval()
        network.load_state_dict(state)
        triangles = [0, 2, 1, 1, 2, 3, 4, 5, 6]
        ids = [(triangles[i], triangles[i + 1], triangles[i + 2]) for i in range(0, len(triangles), 3)]
        edges = sorted({tuple(sorted(e)) for a, b, c in ids for e in ((a, b), (b, c), (c, a))})
        pairs = edges + [(b, a) for a, b in edges] + [(i, i) for i in range(7)]
        pins = torch.tensor([1, 0, 0, 0, 1, 0, 0], dtype=torch.bool)
        coordinates = torch.arange(21, dtype=torch.float32).reshape(1, 7, 3)
        # The second pass gives each of the two meshes its own gradient and step scale.
        passes = []
        for split in (False, True):
            graph = MeshGraph.build(torch.tensor(pairs, dtype=torch.long).T, 7, split_components=split)
            passes.append({
                "components": [0] * 7 if graph.component_ids is None else graph.component_ids.tolist(),
                "trials": trials_for(torch, network, History, graph, coordinates, pins),
            })
        fixture.write_text(json.dumps({
            "checkpoint": CHECKPOINTS[name], "triangles": triangles, "pinMask": pins.int().tolist(), "passes": passes,
        }, indent=2) + "\n")


def trials_for(torch, network, History, graph, coordinates, pins):
    history = network.initial_history(coordinates, components=graph.num_components)
    trials = []
    for index, factor in enumerate((0.0, .013, 11.0, 1e-23)):
        gradient = factor * torch.cos(coordinates + index)
        # Unequal meshes, so that shared and separate scales give different updates.
        gradient[:, 4:] *= 100
        with torch.no_grad():
            update, proposed_history = network(
                gradient=gradient, history=history, pinned=pins, graph=graph,
            )
        accepted = update * .6
        accepted[:, pins] = 0
        trials.append({
            "gradient": gradient.flatten().tolist(), "lastGradient": history.last_gradient.flatten().tolist(),
            "lastUpdate": history.last_update.flatten().tolist(), "logScale": history.log_scale.flatten().tolist(),
            "expectedUpdate": update.flatten().tolist(),
            "expectedLogScale": proposed_history.log_scale.flatten().tolist(),
        })
        history = History(proposed_history.last_gradient, accepted, proposed_history.log_scale)
    return trials


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("upstream", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--fixture", type=Path)
    parser.add_argument("--checkpoint", choices=CHECKPOINTS, default=DEFAULT_CHECKPOINT)
    args = parser.parse_args()
    write_network(args.upstream.resolve(), args.output, args.fixture, args.checkpoint)


if __name__ == "__main__":
    main()
