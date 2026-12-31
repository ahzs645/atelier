# Atelier

A framework-agnostic **CAD editor runtime** for applications that turn flat 2D geometry into
3D form. It provides the shared document, geometry, viewport, rendering, I/O,
simulation-host, and framework-binding layers while leaving each application's domain solver
and UI app-owned.

> **Status: implemented and in use.** All eight packages are implemented and covered by the
> workspace checks. PackCAD (React packaging CAD), Seamer Studio (Svelte sewing-pattern CAD),
> and LeatherCad (React leathercraft CAD) consume Atelier through local `link:` dependencies.
> The original `packager` and `seamer` repositories remain untouched
> reference implementations; see [`docs/MIGRATION.md`](docs/MIGRATION.md).

## Packages

| Package | Purpose |
|---|---|
| `@atelier/geometry` | Pure 2D math, curves, polygon operations, triangulation, topology, nesting, and warping. |
| `@atelier/core` | Typed documents, commands, transactions, selection, undo/redo history, persistence, and automation. |
| `@atelier/viewport` | Imperative three.js viewport with cameras, lighting, post-processing, picking, overlays, gizmos, and resource ownership. |
| [`@atelier/render`](packages/render/README.md) | Shared studio preview, print finishes, worker-based path tracing, local denoising, PNG stills and MP4, GIF or PNG turntables. |
| `@atelier/io` | Neutral `Drawing` import/export, PDF and cut-file output, plus browser and three.js entry points. |
| `@atelier/sim` | Solver lifecycle, shared WebGPU device acquisition, and CPU XPBD cloth kernels (distance, dihedral bending, triangle collision) for app-owned solvers. |
| `@atelier/react` | React hooks and a `ViewportCanvas` binding. |
| `@atelier/svelte` | Svelte 5 editor state and viewport action bindings. |

## Host integration

The [render studio guide](packages/render/README.md) covers the optional worker and Vite setup.
Applications can also opt into two independent editor features.

- Create a `LocalDocumentStore` per editing session with `guardWrites: true`. Load an existing draft before saving it and handle `DraftConflictError` by keeping local edits available for copying or reloading. A metadata refresh through `list()` leaves the guard intact. For an unopened draft, pass the revision returned by `list()` to `delete(id, revision)`. Use `scheduleInitial: false` when attaching autosave to a loaded document.
- Call `fromSVG(svg, { unit: 'document', resolveGroups: true, preserveCurves: true })` to read physical dimensions and nested transforms into editable segments. Set `dpi` to match the source if it uses pixels. The default is 96. Use `cubicBounds` from `@atelier/geometry` for the extrema of a cubic span.

## Checks

```sh
pnpm typecheck
pnpm test
pnpm lint
```

`pnpm lint` includes the package dependency-boundary rules and the single-three-version
lockfile check.

## The thesis

Neither app needs "a 3D engine". Both are the *same editor*:

```
2D document (mm)  →  solver  →  3D triangle mesh with UVs anchored to flat coords
                                          ↓
                         viewport: pick / select / gizmo / shade
                                          ↓
                                      exporters
```

Only the solver differs — rigid origami vs XPBD cloth. Atelier owns the shared runtime around
those app-specific solvers.

## Name

`atelier` is the workspace name and `@atelier/*` is the package scope used by both consumers.

## Docs

| Doc | What it covers |
|---|---|
| [`docs/AUDIT.md`](docs/AUDIT.md) | What's actually in packager and seamer, with file references |
| [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | Package boundaries, public APIs, type contracts, decisions |
| [`docs/MIGRATION.md`](docs/MIGRATION.md) | What actually shipped, the fork-based adoption model, phase status, and remaining risks |
