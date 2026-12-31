export interface SurfaceVisibility {
  active: boolean
  pageHidden: boolean
  onScreen: boolean
}

/** Observe both signals. A worker may suspend for a hidden tab but finish
 * a computation for a visible page with a scrolled-off preview. */
export function watchVisibility({
  target, onChange, doc = target?.ownerDocument ?? globalThis.document,
  IntersectionObserverImpl = globalThis.IntersectionObserver,
}: {
  target?: Element | null
  doc?: Document
  onChange: (state: SurfaceVisibility) => void
  IntersectionObserverImpl?: typeof IntersectionObserver
}) {
  let disposed = false
  let onScreen = true
  let pageHidden = !!doc?.hidden
  function update(hidden: boolean, visible: boolean) {
    if (disposed || (hidden === pageHidden && visible === onScreen)) return
    onScreen = visible
    pageHidden = hidden
    onChange({ active: onScreen && !pageHidden, onScreen, pageHidden })
  }
  const sync = () => update(!!doc.hidden, onScreen)
  doc?.addEventListener?.('visibilitychange', sync)
  const observer = target && IntersectionObserverImpl
    ? new IntersectionObserverImpl(entries => {
        const entry = entries[entries.length - 1]
        if (entry) update(pageHidden, entry.isIntersecting)
      })
    : undefined
  if (target) observer?.observe(target)
  return {
    get active() { return onScreen && !pageHidden },
    get pageHidden() { return pageHidden },
    get onScreen() { return onScreen },
    dispose() {
      if (disposed) return
      disposed = true
      observer?.disconnect()
      doc?.removeEventListener?.('visibilitychange', sync)
    },
  }
}

export interface SurfaceFrame {
  invalidate(): void
  setActive(active: boolean): void
  dispose(): void
}

/**
 * Coalesce changes until the next paint. A hidden surface keeps one dirty
 * bit, never a queue of missed frames. A paint may invalidate itself.
 */
export function watchSurface(
  elements: readonly Element[],
  paint: (time: number, resized: boolean) => void,
): SurfaceFrame {
  const doc = elements[0]?.ownerDocument ?? document
  const win = doc.defaultView ?? window
  let handle: number | null = null
  let active = true
  let disposed = false
  let resized = false
  let dirty = false
  function sync() {
    if (disposed || !active || doc.hidden) {
      if (handle !== null) win.cancelAnimationFrame(handle)
      handle = null
    } else if (dirty && handle === null) {
      handle = win.requestAnimationFrame(time => {
        handle = null
        if (disposed || !active || doc.hidden) return
        const changed = resized
        resized = dirty = false
        paint(time, changed)
      })
    }
  }
  function invalidate() {
    dirty = true
    sync()
  }
  function resize() {
    resized = true
    invalidate()
  }
  const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(resize) : null
  for (const element of elements) observer?.observe(element)
  // CSS size can stay fixed when a window moves to another monitor.
  let density: MediaQueryList | undefined
  function trackDensity() {
    if (disposed) return
    density?.removeEventListener?.('change', trackDensity)
    density = win.matchMedia?.(`(resolution: ${win.devicePixelRatio || 1}dppx)`)
    density?.addEventListener?.('change', trackDensity)
    resize()
  }
  doc.addEventListener('visibilitychange', sync)
  if (!observer) win.addEventListener('resize', resize)
  trackDensity()
  return {
    invalidate,
    setActive(value) {
      active = value
      sync()
    },
    dispose() {
      disposed = true
      sync()
      observer?.disconnect()
      density?.removeEventListener?.('change', trackDensity)
      doc.removeEventListener('visibilitychange', sync)
      if (!observer) win.removeEventListener('resize', resize)
    },
  }
}

/** Each assignment clears the canvas and resets its drawing state. */
export function sizeCanvas(canvas: HTMLCanvasElement, width: number, height: number) {
  if (canvas.width !== width) canvas.width = width
  if (canvas.height !== height) canvas.height = height
}
