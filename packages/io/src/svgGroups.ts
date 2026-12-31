import type { Vec2 } from "@atelier/geometry";

type Matrix = [number, number, number, number, number, number];
const identity: Matrix = [1, 0, 0, 1, 0, 0];

function multiply([a, b, c, d, e, f]: Matrix, [g, h, i, j, x, y]: Matrix): Matrix {
  return [a * g + c * h, b * g + d * h, a * i + c * j, b * i + d * j, a * x + c * y + e, b * x + d * y + f];
}

function transform(value: string): Matrix {
  let result = identity;
  const match = /([a-zA-Z]+)\s*\(([^)]*)\)/g;
  if (value.replace(match, "").replace(/[\s,]/g, "")) throw new Error("Unsupported SVG transform.");
  for (const [, name, argumentsText] of value.matchAll(match)) {
    const args = argumentsText.trim().split(/[\s,]+/).map(Number);
    const [a, b, c] = args;
    const angle = a * Math.PI / 180;
    if (!args.every(Number.isFinite)) throw new Error("Invalid SVG transform.");
    let next: Matrix;
    if (name === "matrix" && args.length === 6) next = args as Matrix;
    else if (name === "translate" && args.length <= 2) next = [1, 0, 0, 1, a, b ?? 0];
    else if (name === "scale" && args.length <= 2) next = [a, 0, 0, b ?? a, 0, 0];
    else if (name === "rotate" && (args.length === 1 || args.length === 3)) {
      const u = Math.cos(angle), v = Math.sin(angle);
      const x = b ?? 0, y = c ?? 0;
      next = [u, v, -v, u, x * (1 - u) + y * v, y * (1 - u) - x * v];
    } else if (name === "skewX") next = [1, 0, Math.tan(angle), 1, 0, 0];
    else if (name === "skewY") next = [1, Math.tan(angle), 0, 1, 0, 0];
    else throw new Error("Unsupported SVG transform.");
    result = multiply(result, next);
  }
  return result;
}

type Attributes = Map<string, string>;
type Frame = { matrix: Matrix; skip: boolean; style: Attributes };

function applyStyle(style: Attributes, declaration: string) {
  for (const item of declaration.split(";")) {
    const split = item.indexOf(":");
    if (split > 0) style.set(item.slice(0, split).trim().toLowerCase(), item.slice(split + 1).trim());
  }
}

/** Resolve linework only, without executing or inserting any uploaded markup.
 * Support the nested groups and simple class styles common in CAD exports. */
export function* svgShapes(source: string, attributes: (input: string) => Attributes) {
  const clean = source.replace(/<!--[\s\S]*?-->|<script\b[^>]*>[\s\S]*?<\/script>/gi, "");
  const classes = new Map<string, string>();
  for (const [, css] of clean.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) {
    for (const [, selectors, declaration] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      for (const selector of selectors.split(",")) {
        const key = /^\.([\w-]+)$/.exec(selector.trim())?.[1];
        if (key) classes.set(key, (classes.get(key) ?? "") + ";" + declaration);
      }
    }
  }
  const frames: Frame[] = [{ matrix: identity, skip: false, style: new Map() }];
  const tags = /<(\/?)(svg|g|defs|clipPath|mask|symbol|pattern|marker|path|polygon|polyline|line|rect|circle|ellipse)\b([^>]*)>/gi;
  for (const [, closing, name, raw] of clean.matchAll(tags)) {
    const tag = name.toLowerCase();
    const container = /^(svg|g|defs|clippath|mask|symbol|pattern|marker)$/.test(tag);
    if (closing) {
      if (container && frames.length > 1) frames.pop();
      continue;
    }
    const parent = frames[frames.length - 1];
    const attrs = attributes(raw);
    const style = new Map(parent.style);
    for (const key of ["stroke", "stroke-width", "stroke-dasharray", "display", "visibility", "opacity"]) {
      const value = attrs.get(key);
      if (value !== undefined) style.set(key, value);
    }
    for (const key of (attrs.get("class") ?? "").split(/\s+/)) applyStyle(style, classes.get(key) ?? "");
    applyStyle(style, attrs.get("style") ?? "");
    const skip = parent.skip || (container && tag !== "g" && tag !== "svg") || style.get("display") === "none"
      || style.get("visibility") === "hidden" || Number(style.get("opacity")) === 0;
    const matrix = skip ? identity : multiply(parent.matrix, transform(attrs.get("transform") ?? ""));
    if (container) {
      if (!raw.trimEnd().endsWith("/")) frames.push({ matrix, style, skip });
    } else if (!skip) {
      for (const [key, value] of style) attrs.set(key, value);
      const [a, b, c, d, e, f] = matrix;
      yield { tag, attrs, apply: ({ x, y }: Vec2) => ({ x: a * x + c * y + e, y: b * x + d * y + f }) };
    }
  }
}
