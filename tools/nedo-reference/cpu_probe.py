"""Use Warp CPU launches and the Triton interpreter for reference diagnostics."""

from importlib.metadata import version


def prepare_cpu_probe(torch):
    import warp as wp

    numpy, triton, warp = (version(package) for package in ("numpy", "triton", "warp-lang"))
    if (numpy, triton, warp) != ("2.2.6", "3.4.0", "1.20.0"):
        raise ValueError("CPU probe requires numpy==2.2.6, triton==3.4.0 and warp-lang==1.20.0")
    torch.set_num_threads(1)
    gpu_stream = wp.get_stream

    def stream_or_none(device):
        return gpu_stream(device) if wp.get_device(device).is_cuda else None

    # The pinned launch cache asks for a stream even though Warp launches CPU kernels
    # synchronously with stream=None. The kernels and the checkpoint are unchanged.
    wp.get_stream = stream_or_none
