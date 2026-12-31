import { svgArc } from "./svgArc";
import { svgShapes } from "./svgGroups";
import { flattenCubic } from "@atelier/geometry";
import type { CubicSegment, Polyline, Vec2 } from "@atelier/geometry";
import {
  decodeXml,
  escapeXml,
  layerStyle,
  makeDrawing,
} from "./drawing";
import type {
  Drawing,
  DrawingPoly,
  DrawingSegment,
  DrawingText,
  LineStyle,
  SvgOptions,
} from "./types";

function number(value: number, precision: number): string {
  return value.toFixed(precision);
}

export function toSVG(drawing: Drawing, opts: SvgOptions = {}): string {
  const padding = opts.paddingMm ?? 20;
  const precision = opts.precision ?? 2;
  const bounds = drawing.boundsMm;
  const width = Math.max(0, bounds.maxX - bounds.minX) + padding * 2;
  const height = Math.max(0, bounds.maxY - bounds.minY) + padding * 2;
  const x = (value: number): string =>
    number(value - bounds.minX + padding, precision);
  const y = (value: number): string =>
    number(bounds.maxY - value + padding, precision);

  const paths = drawing.polys
    .filter((poly) => poly.pts.length >= 2)
    .map((poly) => {
      const style = layerStyle(drawing, poly.layer);
      const path = poly.pts
        .map((point, index) =>
          `${index === 0 ? "M" : "L"}${x(point.x)},${y(point.y)}`)
        .join(" ") + (poly.closed ? " Z" : "");
      const dash = style.dashed ? ' stroke-dasharray="3,2"' : "";
      const opacity = style.opacity === undefined
        ? ""
        : ` opacity="${number(style.opacity, 3)}"`;
      return `  <path d="${path}" fill="none" stroke="${escapeXml(style.color)}" stroke-width="${number(style.width, 3)}"${dash}${opacity} data-layer="${escapeXml(poly.layer)}"/>`;
    });

  const texts = drawing.texts
    .filter((item) => item.text.length > 0)
    .map((item) => {
      const style = layerStyle(drawing, item.layer);
      const rotation = item.rotationDeg
        ? ` transform="rotate(${number(-item.rotationDeg, precision)} ${x(item.at.x)} ${y(item.at.y)})"`
        : "";
      const opacity = style.opacity === undefined
        ? ""
        : ` opacity="${number(style.opacity, 3)}"`;
      return `  <text x="${x(item.at.x)}" y="${y(item.at.y)}" font-size="${number(item.sizeMm, 1)}" fill="${escapeXml(style.color)}" text-anchor="middle" dominant-baseline="middle"${rotation}${opacity} data-layer="${escapeXml(item.layer)}">${escapeXml(item.text)}</text>`;
    });
  const declaration = opts.xmlDeclaration === false
    ? ""
    : '<?xml version="1.0" encoding="UTF-8"?>\n';
  const body = [...paths, ...texts].join("\n");
  return `${declaration}<svg xmlns="http://www.w3.org/2000/svg" width="${width.toFixed(1)}mm" height="${height.toFixed(1)}mm" viewBox="0 0 ${width.toFixed(1)} ${height.toFixed(1)}">
${body}
</svg>`;
}

interface PathVertex {
  point: Vec2;
  incoming?: Vec2;
  outgoing?: Vec2;
}

interface ParsedPath {
  vertices: PathVertex[];
  closed: boolean;
}

const PATH_TOKEN = /[a-zA-Z]|[-+]?(?:\d*\.)?\d+(?:e[-+]?\d+)?/gi;

function parsePathData(data: string, documentMode: boolean): ParsedPath[] {
  const tokens = data.match(PATH_TOKEN) ?? [];
  const paths: ParsedPath[] = [];
  let vertices: PathVertex[] = [];
  let command = "";
  let index = 0;
  let current = { x: 0, y: 0 };
  let start = { x: 0, y: 0 };
  let previousCubic: Vec2 | null = null;
  let previousQuadratic: Vec2 | null = null;
  const isCommand = (token: string): boolean => /^[a-z]$/i.test(token);
  const read = (): number => {
    const result = Number.parseFloat(tokens[index++] ?? "NaN");
    if (documentMode && !Number.isFinite(result)) throw new Error("Invalid SVG path coordinates.");
    return result;
  };
  // The two arc flags and the following X value may be adjacent, e.g. 0110.
  const flag = (): boolean => {
    const token = tokens[index];
    if (!token || !/^[01]/.test(token)) throw new Error("Invalid SVG arc flag.");
    if (token.length === 1) ++index;
    else tokens[index] = token.slice(1);
    return token[0] === "1";
  };
  const hasNumbers = (): boolean =>
    index < tokens.length && !isCommand(tokens[index]);
  const point = (relative: boolean): Vec2 => {
    const x = read();
    const y = read();
    return relative
      ? { x: current.x + x, y: current.y + y }
      : { x, y };
  };
  const flush = (closed: boolean): void => {
    if (vertices.length > 0) paths.push({ vertices, closed });
    vertices = [];
  };
  const addLine = (next: Vec2): void => {
    vertices.push({ point: next });
    current = next;
    previousCubic = previousQuadratic = null;
  };
  const addCubic = (control1: Vec2, control2: Vec2, end: Vec2): void => {
    const last = vertices[vertices.length - 1];
    if (last) last.outgoing = control1;
    vertices.push({ point: end, incoming: control2 });
    current = end;
    previousCubic = control2;
    previousQuadratic = null;
  };
  const reflected = (control: Vec2 | null): Vec2 => control
    ? {
        x: current.x * 2 - control.x,
        y: current.y * 2 - control.y,
      }
    : { ...current };

  while (index < tokens.length) {
    if (isCommand(tokens[index])) command = tokens[index++];
    if (!command) break;
    const relative = command === command.toLowerCase();
    const upper = command.toUpperCase();
    if (upper === "Z") {
      current = start;
      flush(true);
      previousCubic = previousQuadratic = null;
      command = "";
      continue;
    }
    if (!hasNumbers()) {
      index += 1;
      continue;
    }
    if (upper === "M") {
      const next = point(relative);
      if (vertices.length > 0) flush(false);
      vertices.push({ point: next });
      current = start = next;
      command = relative ? "l" : "L";
      previousCubic = previousQuadratic = null;
    } else if (upper === "L") {
      addLine(point(relative));
    } else if (upper === "H") {
      const value = read();
      addLine({ x: relative ? current.x + value : value, y: current.y });
    } else if (upper === "V") {
      const value = read();
      addLine({ x: current.x, y: relative ? current.y + value : value });
    } else if (upper === "C") {
      const c1 = point(relative);
      const c2 = point(relative);
      const end = point(relative);
      addCubic(c1, c2, end);
    } else if (upper === "S") {
      const c1 = reflected(previousCubic);
      const c2 = point(relative);
      const end = point(relative);
      addCubic(c1, c2, end);
    } else if (upper === "Q" || upper === "T") {
      const control: Vec2 = upper === "Q"
        ? point(relative)
        : reflected(previousQuadratic);
      const end = point(relative);
      const c1 = {
        x: current.x + (control.x - current.x) * 2 / 3,
        y: current.y + (control.y - current.y) * 2 / 3,
      };
      const c2 = {
        x: end.x + (control.x - end.x) * 2 / 3,
        y: end.y + (control.y - end.y) * 2 / 3,
      };
      addCubic(c1, c2, end);
      previousQuadratic = control;
      previousCubic = null;
    } else if (upper === "A") {
      const rx = read(), ry = read(), rotation = read();
      if (!documentMode) {
        // Legacy polyline imports retain their original chord topology.
        read();
        read();
        addLine(point(relative));
        continue;
      }
      const large = flag(), sweep = flag(), end = point(relative);
      if (!rx || !ry) addLine(end);
      else if (end.x !== current.x || end.y !== current.y) {
        for (const arc of svgArc(current, end, rx, ry, rotation, large, sweep)) addCubic(arc.c0, arc.c1, arc.p1);
      }
      previousCubic = previousQuadratic = null;
    } else {
      index += 1;
    }
  }
  flush(false);
  return paths;
}

function flattenPath(path: ParsedPath, tolerance: number): Polyline {
  if (path.vertices.length === 0) return [];
  const points: Polyline = [{ ...path.vertices[0].point }];
  const segmentCount = path.closed
    ? path.vertices.length
    : path.vertices.length - 1;
  for (let index = 0; index < segmentCount; index += 1) {
    const from = path.vertices[index];
    const to = path.vertices[(index + 1) % path.vertices.length];
    if (from.outgoing || to.incoming) {
      const segment: CubicSegment = {
        p0: from.point,
        c0: from.outgoing ?? from.point,
        c1: to.incoming ?? to.point,
        p1: to.point,
      };
      points.push(...flattenCubic(segment, tolerance).slice(1));
    } else if (!path.closed || index < path.vertices.length - 1) {
      points.push({ ...to.point });
    }
  }
  return points;
}

/** The authored spans of a path, un-flattened, mirroring `flattenPath`'s walk. */
function pathSegments(path: ParsedPath): DrawingSegment[] {
  if (path.vertices.length === 0) return [];
  const segments: DrawingSegment[] = [];
  const segmentCount = path.closed
    ? path.vertices.length
    : path.vertices.length - 1;
  for (let index = 0; index < segmentCount; index += 1) {
    const from = path.vertices[index];
    const to = path.vertices[(index + 1) % path.vertices.length];
    if (from.outgoing || to.incoming) {
      segments.push({
        kind: "cubic",
        c0: from.outgoing ?? from.point,
        c1: to.incoming ?? to.point,
        to: to.point,
      });
    } else {
      segments.push({ kind: "line", to: to.point });
    }
  }
  return segments;
}

/** Straight geometry described as segments, so `segments` is always populated. */
function lineSegments(points: Polyline, closed: boolean): DrawingSegment[] {
  const segments: DrawingSegment[] = points.slice(1).map((to): DrawingSegment => ({ kind: "line", to }));
  if (closed && points.length > 2) segments.push({ kind: "line", to: points[0] });
  return segments;
}

function attributes(source: string): Map<string, string> {
  const result = new Map<string, string>();
  const expression = /([:\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  for (const match of source.matchAll(expression)) {
    result.set(match[1].toLowerCase(), decodeXml(match[2] ?? match[3] ?? ""));
  }
  return result;
}

function lengthToMm(value: string | undefined, dpi: number): number | null {
  if (!value) return null;
  const match = /^\s*([-+]?(?:\d*\.)?\d+)\s*(mm|cm|in|px|pt)?\s*$/i.exec(value);
  if (!match) return null;
  const amount = Number.parseFloat(match[1]);
  const unit = (match[2] ?? "").toLowerCase();
  if (unit === "cm") return amount * 10;
  if (unit === "in") return amount * 25.4;
  if (unit === "px") return amount * 25.4 / dpi;
  if (unit === "pt") return amount * 25.4 / 72;
  return amount;
}

function parsePoints(value: string): Polyline {
  const values = value
    .trim()
    .split(/[\s,]+/)
    .map(Number)
    .filter(Number.isFinite);
  const points: Polyline = [];
  for (let index = 0; index + 1 < values.length; index += 2) {
    points.push({ x: values[index], y: values[index + 1] });
  }
  return points;
}

function styleFromAttributes(attrs: ReadonlyMap<string, string>): LineStyle | null {
  const inline = attrs.get("style") ?? "";
  const properties = new Map<string, string>();
  for (const part of inline.split(";")) {
    const colon = part.indexOf(":");
    if (colon > 0) {
      properties.set(
        part.slice(0, colon).trim().toLowerCase(),
        part.slice(colon + 1).trim(),
      );
    }
  }
  const color = attrs.get("stroke") ?? properties.get("stroke");
  const width = attrs.get("stroke-width") ?? properties.get("stroke-width");
  const dash = attrs.get("stroke-dasharray")
    ?? properties.get("stroke-dasharray");
  const opacity = attrs.get("opacity") ?? properties.get("opacity");
  if (!color && !width && !dash && !opacity) return null;
  return {
    color: color && color !== "none" ? color : "#000000",
    width: Number.parseFloat(width ?? "0.5") || 0.5,
    ...(dash && dash !== "none" ? { dashed: true } : {}),
    ...(opacity ? { opacity: Number.parseFloat(opacity) } : {}),
  };
}

export function fromSVG(
  svg: string,
  opts: {
    /** document reads physical viewport lengths and treats bare sizes as pixels. */
    unit?: "mm" | "px" | "document";
    /** Apply nested group transforms, visibility and common CAD stroke styles to geometry. */
    resolveGroups?: boolean;
    dpi?: number;
    /**
     * Also report each poly's authored spans on `DrawingPoly.segments`, keeping
     * the Bezier control points instead of only the flattened `pts`. Off by
     * default: callers that just want polylines are unaffected.
     */
    preserveCurves?: boolean;
    /** Max chord deviation when flattening curves into `pts`, in mm. Default 0.25. */
    curveToleranceMm?: number;
  } = {},
): Drawing {
  const dpi = opts.dpi ?? 96;
  const root = /<svg\b([^>]*)>/i.exec(svg);
  const rootAttrs = attributes(root?.[1] ?? "");
  const viewBox = (rootAttrs.get("viewbox") ?? "")
    .trim()
    .split(/[\s,]+/)
    .map(Number);
  let scaleX = opts.unit === "px" || opts.unit === "document" ? 25.4 / dpi : 1;
  let scaleY = scaleX;
  if (opts.unit === "document" && viewBox.length === 4) {
    const size = (key: string) => {
      const value = rootAttrs.get(key)?.trim();
      return lengthToMm(value && /^[+\d.]+$/.test(value) ? value + "px" : value, dpi);
    };
    const width = size("width");
    const height = size("height");
    if (!viewBox.every(Number.isFinite) || viewBox[2] <= 0 || viewBox[3] <= 0
        || (width !== null && width <= 0) || (height !== null && height <= 0)) {
      throw new Error("Invalid SVG viewport dimensions.");
    }
    if (width !== null || height !== null) {
      scaleX = width !== null ? width / viewBox[2] : height! / viewBox[3];
      scaleY = height !== null ? height / viewBox[3] : scaleX;
      const aspect = rootAttrs.get("preserveaspectratio") ?? "";
      if (aspect !== "none") {
        scaleX = scaleY = /\bslice\b/.test(aspect) ? Math.max(scaleX, scaleY) : Math.min(scaleX, scaleY);
      }
    }
  }
  if (opts.unit === undefined && viewBox.length === 4) {
    const width = lengthToMm(rootAttrs.get("width"), dpi);
    const height = lengthToMm(rootAttrs.get("height"), dpi);
    if (width !== null && viewBox[2] !== 0) scaleX = width / viewBox[2];
    if (height !== null && viewBox[3] !== 0) scaleY = height / viewBox[3];
  }
  const originX = viewBox.length === 4 ? viewBox[0] : 0;
  const originY = viewBox.length === 4 ? viewBox[1] : 0;
  const identity = (point: Vec2) => point;
  let apply = identity;
  const convert = (point: Vec2): Vec2 => {
    const { x, y } = apply(point);
    return { x: (x - originX) * scaleX, y: -(y - originY) * scaleY };
  };
  const polys: DrawingPoly[] = [];
  const texts: DrawingText[] = [];
  const styles = new Map<string, LineStyle>();
  const names = new Map<string, string>();
  let automaticLayer = 0;
  const convertSegment = (segment: DrawingSegment): DrawingSegment =>
    segment.kind === "cubic"
      ? { kind: "cubic", c0: convert(segment.c0), c1: convert(segment.c1), to: convert(segment.to) }
      : { kind: "line", to: convert(segment.to) };
  const add = (
    points: Polyline,
    closed: boolean,
    attrs: ReadonlyMap<string, string>,
    segments?: DrawingSegment[],
  ): void => {
    if (points.length < 2) return;
    const layer = attrs.get("data-layer")
      ?? attrs.get("id")
      ?? `svg-${automaticLayer++}`;
    const poly: DrawingPoly = { pts: points.map(convert), closed, layer };
    if (opts.preserveCurves) {
      poly.segments = (segments ?? lineSegments(points, closed)).map(convertSegment);
    }
    polys.push(poly);
    const style = styleFromAttributes(attrs);
    if (style && !styles.has(layer)) styles.set(layer, style);
    names.set(layer, layer);
  };

  const documentMode = opts.unit === "document" || Boolean(opts.resolveGroups);
  const addPath = (data: string, attrs: ReadonlyMap<string, string>) => {
    const tolerance = (opts.curveToleranceMm ?? 0.25) / Math.max(scaleX, scaleY);
    for (const path of parsePathData(data, documentMode)) {
      add(flattenPath(path, tolerance), path.closed, attrs, pathSegments(path));
    }
  };
  const elementExpression = /<(path|polygon|polyline|line|rect)\b([^>]*)\/?>/gi;
  function* flatShapes() {
    for (const match of svg.matchAll(elementExpression)) {
      yield { tag: match[1].toLowerCase(), attrs: attributes(match[2]), apply: identity };
    }
  }
  for (const shape of opts.resolveGroups ? svgShapes(svg, attributes) : flatShapes()) {
    const { tag, attrs } = shape;
    apply = shape.apply;
    const length = (key: string) => {
      const value = attrs.get(key) ?? "0";
      if (!documentMode || !/[a-z]$/i.test(value.trim())) return Number.parseFloat(value);
      const mm = lengthToMm(value, dpi);
      if (mm === null) throw new Error("Unsupported SVG length " + value);
      return mm * dpi / 25.4;
    };
    if (tag === "path") {
      addPath(attrs.get("d") ?? "", attrs);
    } else if (tag === "circle" || tag === "ellipse") {
      const x = length("cx"), y = length("cy");
      const rx = length(tag === "circle" ? "r" : "rx");
      const ry = length(tag === "circle" ? "r" : "ry");
      if (rx > 0 && ry > 0) {
        const arc = "A " + rx + " " + ry + " 0 0 1 ";
        addPath(`M ${x + rx} ${y} ${arc}${x - rx} ${y} ${arc}${x + rx} ${y} Z`, attrs);
      }
    } else if (tag === "polygon" || tag === "polyline") {
      add(parsePoints(attrs.get("points") ?? ""), tag === "polygon", attrs);
    } else if (tag === "line") {
      add([
        {
          x: length("x1"),
          y: length("y1"),
        },
        {
          x: length("x2"),
          y: length("y2"),
        },
      ], false, attrs);
    } else {
      const x = length("x");
      const y = length("y");
      const width = length("width");
      const height = length("height");
      if (width > 0 && height > 0) {
        const rx = Math.min(width / 2, length(attrs.has("rx") ? "rx" : "ry"));
        const ry = Math.min(height / 2, length(attrs.has("ry") ? "ry" : "rx"));
        if (documentMode && rx > 0 && ry > 0) {
          const arc = "A " + rx + " " + ry + " 0 0 1 ";
          const right = x + width, bottom = y + height;
          addPath(`M ${x + rx} ${y} H ${right - rx} ${arc}${right} ${y + ry}
            V ${bottom - ry} ${arc}${right - rx} ${bottom}
            H ${x + rx} ${arc}${x} ${bottom - ry}
            V ${y + ry} ${arc}${x + rx} ${y} Z`, attrs);
          continue;
        }
        add([
          { x, y },
          { x: x + width, y },
          { x: x + width, y: y + height },
          { x, y: y + height },
        ], true, attrs);
      }
    }
  }

  apply = identity;
  const textExpression = /<text\b([^>]*)>([\s\S]*?)<\/text>/gi;
  for (const match of svg.matchAll(textExpression)) {
    const attrs = attributes(match[1]);
    const layer = attrs.get("data-layer") ?? `svg-${automaticLayer++}`;
    const at = convert({
      x: Number.parseFloat(attrs.get("x") ?? "0"),
      y: Number.parseFloat(attrs.get("y") ?? "0"),
    });
    const transform = /rotate\(\s*([-+]?(?:\d*\.)?\d+)/i.exec(
      attrs.get("transform") ?? "",
    );
    texts.push({
      text: decodeXml(match[2].replace(/<[^>]+>/g, "")).trim(),
      at,
      sizeMm: (Number.parseFloat(attrs.get("font-size") ?? "5") || 5)
        * Math.abs(scaleY),
      ...(transform ? { rotationDeg: -Number.parseFloat(transform[1]) } : {}),
      layer,
    });
    const style = styleFromAttributes(attrs);
    if (style && !styles.has(layer)) styles.set(layer, style);
  }
  return makeDrawing(polys, texts, styles, names);
}
