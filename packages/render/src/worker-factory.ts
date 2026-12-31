/** Default module worker for standalone consumers and development. Builds
 * that share output chunks across entries can substitute their own factory. */
export function createStudioWorker(): Worker {
  return new Worker(new URL('./render.worker.ts', import.meta.url), { type: 'module', name: 'Atelier studio' });
}
