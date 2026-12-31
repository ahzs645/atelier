import type { Id } from './doc';

interface Node {
  inputs: Id[];
  compute: ((...inputs: never[]) => unknown) | null;
  value: unknown;
  /** Bumped when the value changes, so dependents can tell a rerun from a change. */
  version: number;
  /** Input versions the value was computed from. */
  seen: number[];
  stale: boolean;
  dependents: Set<Id>;
}

/**
 * Values computed from other values, rerun only when something they read changed.
 *
 * It holds derived geometry beside a document, not inside it: put the document's
 * own values in with {@link set} and read results with {@link get}. Nothing runs
 * until it is read. A step whose result is the same value as before (`Object.is`)
 * stops the change there, so return the previous object where nothing moved.
 */
export class DerivationGraph {
  readonly #nodes = new Map<Id, Node>();

  /** An optional equality check lets a view supply a fresh list of the
   * same immutable entries without invalidating its derived geometry.
   * As with get<T>, each input id must keep the same type. */
  set<T>(id: Id, value: T, equal?: (previous: T, next: T) => boolean): void {
    const node = this.#nodes.get(id);
    if (!node) {
      this.#nodes.set(id, {
        inputs: [], compute: null, value, version: 1, seen: [], stale: false, dependents: new Set(),
      });
      return;
    }
    if (node.compute) throw new Error(`"${id}" is computed; delete it before setting it`);
    if (Object.is(node.value, value) || equal?.(node.value as T, value)) return;
    node.value = value;
    node.version += 1;
    this.#invalidate(node);
  }

  /** Define or redefine a computed value. Its inputs must exist already. */
  define<TInputs extends unknown[]>(
    id: Id,
    inputs: { [K in keyof TInputs]: Id },
    compute: (...inputs: TInputs) => unknown,
  ): void {
    for (const input of inputs) {
      this.#node(input);
      if (input === id || this.#dependsOn(input, id)) {
        throw new Error(`"${id}" cannot depend on itself through "${input}"`);
      }
    }
    const previous = this.#nodes.get(id);
    for (const input of previous?.inputs ?? []) this.#nodes.get(input)?.dependents.delete(id);
    const node: Node = {
      inputs: [...inputs],
      compute: compute as Node['compute'],
      value: previous?.value,
      version: previous?.version ?? 0,
      seen: [],
      stale: true,
      dependents: previous?.dependents ?? new Set(),
    };
    this.#nodes.set(id, node);
    for (const input of inputs) this.#node(input).dependents.add(id);
    this.#invalidate(node);
  }

  get<T>(id: Id): T {
    return this.#refresh(id).value as T;
  }

  has(id: Id): boolean {
    return this.#nodes.has(id);
  }

  /** Remove a value nothing else reads. */
  delete(id: Id): void {
    const node = this.#nodes.get(id);
    if (!node) return;
    const [dependent] = node.dependents;
    if (dependent !== undefined) throw new Error(`"${id}" is still read by "${dependent}"`);
    for (const input of node.inputs) this.#nodes.get(input)?.dependents.delete(id);
    this.#nodes.delete(id);
  }

  #refresh(id: Id): Node {
    const node = this.#node(id);
    if (!node.stale || !node.compute) return node;
    const inputs = node.inputs.map((input) => this.#refresh(input));
    const changed = node.seen.length !== inputs.length
      || inputs.some((input, index) => input.version !== node.seen[index])
      || node.version === 0;
    if (changed) {
      // A throw leaves the node stale, so the next read tries again.
      const value = node.compute(...(inputs.map((input) => input.value) as never[]));
      if (node.version === 0 || !Object.is(value, node.value)) {
        node.value = value;
        node.version += 1;
      }
      node.seen = inputs.map((input) => input.version);
    }
    node.stale = false;
    return node;
  }

  #invalidate(node: Node): void {
    for (const id of node.dependents) {
      const dependent = this.#node(id);
      if (dependent.stale) continue;
      dependent.stale = true;
      this.#invalidate(dependent);
    }
  }

  #dependsOn(id: Id, target: Id): boolean {
    return this.#node(id).inputs.some((input) => input === target || this.#dependsOn(input, target));
  }

  #node(id: Id): Node {
    const node = this.#nodes.get(id);
    if (!node) throw new Error(`Nothing is defined as "${id}"`);
    return node;
  }
}
