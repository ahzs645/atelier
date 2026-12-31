# NeDO surface trials

The shared SI scene carries independent rest and current positions, lumped physical
mass, pins, piece ranges, weighted stitch anchors, and the collision configuration.
Seamer and Knitterer export jobs using the released isotropic cloth law and a
100 N/m trial stitch stiffness. LeatherCad exports the coupled surface and offers a
nominal leather trial with thickness-scaled mass, elastic and hinge terms, skiving,
and offset seam anchors.

## Application entry points

The CPU and WebGPU trials run locally. The optional Python/CUDA benchmark
requires Linux and an NVIDIA GPU. Both browser paths use the same checkpoint
weights, which the authors designate for non-commercial or research use.
See [NOTICE](../../packages/sim-nedo/NOTICE) before distributing a product.

- **Seamer Studio** — open the 3D view and **Simulation controls → NeDO**. Run
  the WebGPU trial from the arranged panels. An accepted trial is displayed in
  the viewport after Seamer checks the predictor and every optimizer interval.
  Export and import are available for offline comparisons.
- **Knitterer** — open **Garment studio → Reference templates**, load a template,
  and choose **Cloth simulation → Experimental (NeDO)**. Choose **Run CPU trial**
  or **Run WebGPU trial**. The template starts in its original pose. Choosing
  **Arrange on wearer** changes the starting pose for both backends, supported
  vertices, reset, export and import. A second run starts from that same pose.
  The worker reports
  the reference-cloth strain and contact audit, plus NeDO energy and residual.
- **LeatherCad** — open **3D Preview → Assembled**. **Export coupled surface**
  downloads the common assembly mesh. Choose **Run coupled CPU trial** or **Run coupled
  WebGPU trial** to solve the visible panels together. Moving a panel or changing sewing progress invalidates
  the assembly solve. Panel coordinates and local thickness map back to the preview
  meshes.

`runNedoTrial(job, { execution, signal, onProgress })` is shared by Knitterer and
Leather CAD. Run it in a dedicated worker. Each completed physical step reports
its index and total. It returns the final state and preceding positions for an
application-specific audit, then disposes solver resources. Terminating the
worker interrupts a busy CPU trial even between asynchronous task boundaries.
`execution` is `cpu`, `webgpu` or `auto`. An explicit choice stays strict. Automatic
selection defaults to CPU if a WebGPU device is unavailable. The lower-level
`createNedoBrowserSolver` keeps its original WebGPU default for existing callers.

Both browser solvers report `candidatePairsBySurface.cloth` and
`candidatePairsBySurface.body`. For each group, `vertexTriangle` and `edgeEdge`
count proximity candidates in the collision search. The browser’s existing
`candidatePairs` is their total. The Python runner reports only cloth pairs
in `candidatePairs` and handles the body separately. An imported result has
no count for body candidates. Use minimum clearance and the application’s
geometry checks when judging fit. Treat any rejected initial pose as an
input problem and inspect the panels before attempting a longer run.

The FP32 optimizer can run on WebGPU or the CPU. The CPU implementation
uses WebAssembly SIMD for the dense layers where available and a scalar
JavaScript fallback under a strict content security policy or without SIMD.
Regenerate the embedded kernel with `wat2wasm` (WABT 1.0.39) on the path and
`node tools/nedo-reference/pack-dense.mjs`. The physical
forces, body queries, collision candidate search and division-plane truncation
run on the CPU. Closed colliders use mesh containment for signed clearance, and
open colliders use their oriented faces. Tests use a 1/300 s physical timestep
and 30 optimizer iterations per step. Trace export is intended for small scenes.
It records every optimizer iterate and can be large.

## What follows upstream and what does not

`packages/sim-nedo` follows upstream `b857e45` (the pin in `run.py`).

- **Weights.** `2026-12-05` is the default, as in the upstream README. Pass
  `checkpoint: "2026-12-08"` for the other packed set. It settled stiff folding
  strips closer in our trials, but it moved a sewn pair less far than a converged
  solve does. It can also leave a hard impact unsolved. With 100 iterations, the
  upstream solver itself threw the collider patch off the body. `2026-12-28` is not
  shipped. It moved the sewn pairs less far than `2026-12-05`, and its folding
  results varied: closer on one stiff strip, much further off on two others.
- **Step scale.** The remembered log scale is capped at the contact motion budget.
- **Start of a step.** `initialization` is `adaptive` by default. A vertex starts
  lower by the fall it gained over the last step, and never by more than one step
  of gravity. The start is projected up to eight times with fresh contacts.
- **Scale for each mesh.** `scaleScope` is `global` by default, as upstream.
  `component` gives each mesh its own step scale. Seams do not join meshes. This
  cut the residual on a three-piece wallet by a third to a half, and it made light
  sewn cloth fall less far.
- **End of a step (not upstream).** Upstream always keeps the last iterate. The port
  goes back to the lowest potential it saw when the last iterate is worse than not
  moving at all. That keeps a stiff strip at rest exactly still. It is off for jobs
  whose seams start closed, where it would freeze the surface (see below).

Known limit: when a seam has no rest gap, the dividing planes beside it stand
still in space and hold the sewn vertices. A sewn pair under gravity then does not
converge: gaps of up to about 1 mm remained after 40 steps, and it fell less far
than it should. This was already so before the update. `referenceSeamExclusions: true` avoids this, but gives up
the planes next to the seam.

## Optional Python/CUDA benchmark

For an offline comparison, use the upstream CUDA environment and the pinned
checkout below.

```sh
git clone https://github.com/zhojyu/nedo.git /path/to/nedo
git -C /path/to/nedo checkout --detach b857e4536ba1306a8d610349a8e7eb1da46634e9
python -B tools/nedo-reference/run.py garment.nedo-job.json garment.nedo-result.json \
  --upstream /path/to/nedo --trace
```

The runner checks the checkout and checkpoint digests. Its trace uses the
released FP32 graph network and explicitly enables DAT, automatic contact pair
capacity and fixed pins. It preserves the exported vertex order. Import uses a
SHA-256 match against the exact job bytes. Leave the exported JSON formatting
intact. The report includes per-step energy, free-vertex gradient RMS, seam gap,
candidate pair counts and sampled body clearance.

Add `--checkpoint 2026-12-08` to run the other packed weights.

Run with `--check` to check the job and stock capabilities without CUDA.
On a host without CUDA, `--cpu-probe` uses Warp CPU launches and the Triton
interpreter on small fixtures. The tested CPU environment used Python 3.12,
PyTorch 2.8.0 CPU, NumPy 2.2.6, Triton 3.4.0, Warp 1.20.0, SciPy, PyYAML and
trimesh. CPU probe results carry a different backend identifier than CUDA
results and are suitable for correctness comparisons.

## Validate the browser implementation

Compile the packages and run the focused tests from Atelier.

```sh
pnpm typecheck
pnpm exec vitest run packages/sim packages/sim-nedo
node examples/minimal/node_modules/vite/bin/vite.js --host 127.0.0.1
```

Open `/tools/nedo-reference/browser-validation.html` on that Vite server in a
WebGPU browser. The check compares the published checkpoint's PyTorch FP32
updates and log scales, then compares a hanging patch, sewn pair and static
collider against 30-step CPU probe trajectories with the released seam exclusions.
Application trials retain divider planes near sewn seams for independent geometry
checking. Both packed
checkpoints are checked. The `2026-12-08` collider reference uses 256 iterations:
with 30 iterations, moving the start by 0.0001 mm moves the upstream result by up to
2.1 mm, so that run cannot serve as a reference. The parity tolerances are
0.5 mm maximum coordinate error and 0.05 mm maximum seam-gap error on these
small fixtures.

The Seamer fixture test can produce its hanging-patch and sewn-pair jobs in a
scratch directory. Set `NEDO_FIXTURE_DIR` to that directory and run
`src/lib/scene/nedoReference.test.ts`. Run the reference with `--trace`, naming
the outputs `authored-hanging-patch.result.json` and
`authored-sewn-pair.result.json`. Set `NEDO_CHECK_RESULTS=1` to exercise the
application's replay gate on those files.

Run `pnpm exec vitest run packages/sim-nedo/src/cpu-network.test.ts` to check
the browser CPU optimizer against both PyTorch checkpoint fixtures and all
six 30-step trajectories. The test also checks scalar fallback, cancellation,
reset and offline import compatibility. Knitterer explicitly permits legacy
results from upstream `d858433` with its original checkpoint. Current job,
trajectory and finite-value checks still apply.

The application browser tests run the actual trial controls and check that the
apps publish a result. From Seamer Studio, run
`pnpm run test:e2e:webgpu e2e/nedo-webgpu.spec.ts`. For Knitterer, start the app
with `npm run dev`, then run `npm run test:reference-templates:webgpu` in a second
terminal. Both tests use WebGPU. Their browser launchers select Metal on macOS
and SwiftShader in Linux headless tests. Knitterer's CPU trial is covered by
`node test/browser/reference-templates-cpu.test.mjs` and Leather CAD's by
`pnpm exec playwright test e2e/coupled-cpu.spec.ts`.

The CUDA benchmark still needs a run on NVIDIA hardware. Moving avatars and live
manipulation, staged assembly, calibrated leather and knit properties, native knit
topology and yarn mechanics, and desktop/mobile performance need separate validation.

## NeDO Web Sim 0.7.0 and this port

[NeDO Web Sim](https://github.com/scottstts/NeDO-Web-Sim) 0.7.0 (`c212dd2`) was
read against `packages/sim-nedo` on 2026-12-24. The port stays: the apps depend
on these, and Web Sim does not offer them.

1. `verifyStep(boundaries, frame)`, which shows the caller every projected
   iterate. Web Sim runs a whole step on the GPU and exposes only its end.
2. Separating planes between cloth and a static body. Its mesh collider only
   pushes corners. A body added with `addAnimatedBody` and fully pinned does get
   them; that held in one small trial and cost four times as much on a hat.
3. Seams with a rest gap and weighted anchors on both sides. Its stitches join a
   corner to a point on an edge, with no gap.
4. The `leather-trial-v1` law: thickness for each corner, and hinge rest angles.
5. Refusing a start that is crossed, touching or inside the body.
6. Mass for each corner; it takes area and density.
7. The state the apps check: energy by term, free-corner gradient, widest seam
   gap and least body clearance.
8. Stopping when contact capacity is exceeded; it grows its buffers and reports it.

Web Sim has what the port lacks: moving bodies, and energies and contact on the
GPU. The port has since gained the log-scale cap and the adaptive start of a step.
Web Sim fits as a second solver for quick previews, checked against this one, not
as a replacement.
