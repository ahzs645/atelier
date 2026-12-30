export {
  add,
  cross,
  dist,
  dot,
  len,
  lerp,
  normalize,
  rotate,
  scale,
  sub,
} from "./vec2";
export type {
  Bounds2,
  Polygon,
  Polyline,
  Transform2,
  Vec2,
} from "./vec2";

export {
  cubicAt,
  cubicLength,
  cubicTangentAt,
  flattenCubic,
} from "./curves";
export type { CubicSegment } from "./curves";

export { arcToPolyline, threePointArc } from "./arcs";
export type { Arc } from "./arcs";

export {
  applyCornerJoins,
  bounds,
  boundsUnion,
  convexHull,
  interiorPoint,
  offsetPolygon,
  offsetPolygonVariable,
  pointInPolygon,
  polygonArea,
  polygonCentroid,
  polylineLength,
  reflectAcrossLine,
  resamplePolyline,
  simplifyPolyline,
} from "./polygon";
export type { CornerJoin } from "./polygon";

export { planarRegions } from "./planarRegions";
export type {
  PlanarLine,
  PlanarRegion,
  PlanarRegionOptions,
} from "./planarRegions";

export {
  meshDiagonals,
  triangulate,
  triangulateFace,
} from "./triangulate";
export type { TriangulateInput, TriMesh } from "./triangulate";

export {
  buildEdgeTopology,
  faceVertexLoop,
  orientFacesConsistently,
} from "./topology";
export type { EdgeTopology } from "./topology";

export { nest } from "./nest";
export type { NestOptions, NestPlacement } from "./nest";
export { nestSearch } from "./nestSearch";
export type {
  NestSearchBin,
  NestSearchGravity,
  NestSearchItem,
  NestSearchOptions,
  NestSearchPlacement,
  NestSearchProgress,
  NestSearchResult,
  NestSearchStrategy,
} from "./nestSearch";

export { buildWarp } from "./thinPlateSpline";
export type { MatchPair } from "./thinPlateSpline";

export { principalStretches, SurfaceMap } from "./surfaceMap";
export type {
  DrapedLine,
  SurfaceAddress,
  SurfaceFrame,
  SurfaceMapInput,
  SurfaceSideOptions,
  Vec3,
} from "./surfaceMap";
export { foldStack } from "./foldStack";
export type { FoldStackArc, FoldStackLayer } from "./foldStack";
export { cutAlong, flattenSurface } from "./flatten";
export type { CutMesh, FlattenInput, FlattenResult } from "./flatten";
export { BendCurve, bentSheet, meshBentSheet } from "./sheetBend";
export type { BendSpan, BentPoint, BentSheetMesh, SheetBend } from "./sheetBend";
export { meshSheet } from "./sheetMesh";
export type { SheetMesh, SheetMeshInput } from "./sheetMesh";
export { addTo, bandwidthOrder, emptyRows, SkylineCholesky } from "./sparse";
export type { SparseRow } from "./sparse";
export {
  applyHomography,
  homographyFromQuads,
  invertHomography,
  isConvexQuad,
  multiplyHomographies,
  rectangleAspect,
  solveDense,
} from "./homography";
export type { Homography } from "./homography";
export { fitPath, pathPiecePoints } from "./fitPath";
export type { FitPathOptions, FittedPath, PathPiece } from "./fitPath";
export {
  blurImage,
  brightnessOf,
  contourLoops,
  separateObject,
  separateStrokes,
  settleOnEdge,
  warpImage,
} from "./raster";
export type {
  ContourLoop,
  ImageSignal,
  RgbaImage,
  ScalarImage,
  SeparatedImage,
  SeparateOptions,
} from "./raster";
export { centreLines, thinMask } from "./centreLines";
export type { CentreLine, CentreLines } from "./centreLines";
export { traceOutlines, traceStrokes } from "./tracePicture";
export type { TracedPath, TracedPicture, TraceOptions } from "./tracePicture";
export { snapQuad } from "./snapQuad";
export type { SnappedQuad } from "./snapQuad";
