# GTAO pass

`GTAOPass` and its two shaders from three.js 0.187.0 (`examples/jsm`, MIT, see `LICENSE`), with
types from `@types/three` 0.184.1 (MIT). three.js 0.188 removed its `EffectComposer` ambient-occlusion passes; the
viewport still draws with `EffectComposer`, so it carries this one. Only the import paths differ
from the originals, and `_overrideVisibility`, which also leaves out fat lines
(`LineSegments2`, which three tested for by a name it does not have) and any object with
`userData.skipAo`: markings lying on a surface would otherwise shade it. Delete this folder if the viewport moves to three's node-based post-processing,
which has its own GTAO.
