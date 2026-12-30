// SPDX-License-Identifier: Apache-2.0

/** Union-find over vertex ids. */
export function disjointGroups(count: number) {
  const parents = Array.from({ length: count }, (_, i) => i);
  const find = (id: number): number => {
    let root = id;
    while (parents[root] !== root) root = parents[root];
    while (parents[id] !== root) {
      const next = parents[id];
      parents[id] = root;
      id = next;
    }
    return root;
  };
  return { find, join(a: number, b: number) { parents[find(a)] = find(b); } };
}

/**
 * Number the separate meshes of a surface, one label per vertex, counted from zero
 * in vertex order. Only triangles connect vertices. Pieces that are sewn together
 * stay separate, as they do upstream.
 */
export function surfaceComponents(vertexCount: number, triangles: ArrayLike<number>): Uint32Array {
  const groups = disjointGroups(vertexCount);
  for (let i = 0; i < triangles.length; i += 3) {
    groups.join(triangles[i], triangles[i + 1]);
    groups.join(triangles[i + 1], triangles[i + 2]);
  }
  const labels = new Map<number, number>();
  return Uint32Array.from({ length: vertexCount }, (_, vertex) => {
    const root = groups.find(vertex);
    if (!labels.has(root)) labels.set(root, labels.size);
    return labels.get(root)!;
  });
}
