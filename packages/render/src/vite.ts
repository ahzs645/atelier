import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Plugin } from 'vite';

const moduleId = (path: string) => fileURLToPath(new URL(path, import.meta.url)).replaceAll('\\', '/');
const factory = moduleId('./worker-factory.ts');
const worker = moduleId('./render.worker.ts');

/**
 * Build the studio worker as an additional ES entry. Both contexts can load
 * the same hashed Three, path tracer, denoiser and codec chunks. The normal
 * new Worker(new URL(...)) entry remains available to other bundlers and dev.
 */
export function atelierStudio() {
  const workerChunks = new Set<string>();
  return {
    name: 'atelier:studio',
    apply: 'build',
    enforce: 'pre',
    config(config) {
      const preload = config.build?.modulePreload;
      if (preload === false) return;
      const resolve = typeof preload === 'object' && preload.resolveDependencies;
      return {
        build: {
          modulePreload: {
            // Worker chunks have no document for Vite's preload links.
            resolveDependencies(url, deps, ctx) {
              if (workerChunks.has(ctx.hostId)) return [];
              return resolve ? resolve(url, deps, ctx) : deps;
            },
          },
        },
      };
    },
    load(id) {
      if (id !== factory) return;
      const ref = this.emitFile({ type: 'chunk', id: worker, name: 'render.worker' });
      return `export function createStudioWorker() {
        return new Worker(import.meta.ROLLUP_FILE_URL_${ref}, { type: "module", name: "Atelier studio" })
      }`;
    },
    generateBundle(_, bundle) {
      workerChunks.clear();
      const visit = (file: string) => {
        const chunk = bundle[file];
        if (workerChunks.has(file) || chunk?.type !== 'chunk') return;
        workerChunks.add(file);
        chunk.imports.forEach(visit);
        chunk.dynamicImports.forEach(visit);
      };
      for (const chunk of Object.values(bundle)) {
        if (chunk.type === 'chunk' && chunk.facadeModuleId === worker) visit(chunk.fileName);
      }
      // Vite's dependency licenses cover the JS packages. The two local
      // denoiser weights have their own license, separate from the library.
      if (workerChunks.size) {
        this.emitFile({
          type: 'asset',
          fileName: 'ATELIER-NOTICE.txt',
          source: readFileSync(moduleId('./assets/NOTICE.txt'), 'utf8'),
        });
      }
    },
  } satisfies Plugin;
}
