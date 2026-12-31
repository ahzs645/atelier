import { describe, expect, it, vi } from 'vitest';
import { DerivationGraph } from './index';

describe('DerivationGraph', () => {
  it('respects semantic equality for newly allocated immutable inputs', () => {
    const graph = new DerivationGraph();
    const equal = (a: number[], b: number[]) => a.length === b.length && a.every((v, i) => v === b[i]);
    graph.set('list', [1, 2], equal);
    const project = vi.fn((values: number[]) => values.join());
    graph.define<[number[]]>('labels', ['list'], project);
    expect(graph.get('labels')).toBe('1,2');
    graph.set('list', [1, 2], equal);
    expect(graph.get('labels')).toBe('1,2');
    expect(project).toHaveBeenCalledOnce();
    graph.set('list', [2, 1], equal);
    expect(graph.get('labels')).toBe('2,1');
    expect(project).toHaveBeenCalledTimes(2);
  });

  it('reruns what an edit reaches and nothing else', () => {
    const graph = new DerivationGraph();
    const runs: string[] = [];
    for (const id of ['a', 'b']) {
      graph.set(id, 110);
      graph.define<[number]>(`${id}.line`, [id], (width) => { runs.push(`${id}.line`); return width - 7; });
    }
    graph.define<[number, number]>('count', ['a.line', 'b.line'], (a, b) => {
      runs.push('count');
      return Math.round((a + b) / 8);
    });
    for (const id of ['a', 'b']) {
      graph.define<[number, number]>(`${id}.holes`, [`${id}.line`, 'count'], (length, count) => {
        runs.push(`${id}.holes`);
        return Array.from({ length: count }, (_, i) => (length * i) / (count - 1));
      });
    }
    expect(runs).toEqual([]);
    expect(graph.get<number[]>('a.holes')).toHaveLength(26);
    expect(graph.get<number[]>('b.holes')).toHaveLength(26);
    runs.length = 0;

    graph.set('a', 130);
    expect(graph.get<number[]>('a.holes')).toHaveLength(28);
    expect(graph.get<number[]>('b.holes')).toHaveLength(28);
    expect(runs.sort()).toEqual(['a.holes', 'a.line', 'b.holes', 'count']);
  });

  it('stops at a step whose result did not change', () => {
    const graph = new DerivationGraph();
    const holes = vi.fn((count: number) => ({ count }));
    graph.set('length', 100);
    graph.define<[number]>('count', ['length'], (length) => Math.round(length / 4));
    graph.define<[number]>('holes', ['count'], holes);
    const before = graph.get('holes');
    graph.set('length', 100.5);
    expect(graph.get('holes')).toBe(before);
    graph.set('length', 104);
    expect(graph.get('holes')).toEqual({ count: 26 });
    expect(holes).toHaveBeenCalledTimes(2);
  });

  it('takes a new definition and tells its readers', () => {
    const graph = new DerivationGraph();
    graph.set('x', 2);
    graph.set('y', 5);
    graph.define<[number]>('z', ['x'], (x) => x * 10);
    graph.define<[number]>('label', ['z'], (z) => `z=${z}`);
    expect(graph.get('label')).toBe('z=20');
    graph.define<[number]>('z', ['y'], (y) => y * 10);
    expect(graph.get('label')).toBe('z=50');
    graph.delete('x');
    expect(graph.has('x')).toBe(false);
  });

  it('refuses loops, unknown inputs and removing what is read', () => {
    const graph = new DerivationGraph();
    graph.set('a', 1);
    graph.define<[number]>('b', ['a'], (a) => a);
    graph.define<[number]>('c', ['b'], (b) => b);
    expect(() => graph.define<[number]>('b', ['c'], () => 0)).toThrow('depend on itself');
    expect(() => graph.define<[number]>('b', ['b'], () => 0)).toThrow('depend on itself');
    expect(() => graph.define<[number]>('d', ['nope'], () => 0)).toThrow('nope');
    expect(() => graph.delete('b')).toThrow('still read by "c"');
    expect(() => graph.set('b', 3)).toThrow('is computed');
    expect(graph.get('c')).toBe(1);
  });

  it('tries again after a computation fails', () => {
    const graph = new DerivationGraph();
    graph.set('radius', -1);
    graph.define<[number]>('area', ['radius'], (radius) => {
      if (radius < 0) throw new Error('negative');
      return radius ** 2;
    });
    expect(() => graph.get('area')).toThrow('negative');
    expect(() => graph.get('area')).toThrow('negative');
    graph.set('radius', 3);
    expect(graph.get('area')).toBe(9);
  });
});
