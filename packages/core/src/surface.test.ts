import { expect, it, vi } from 'vitest'
import { sizeCanvas, watchSurface } from './surface'

it('combines resizes and edits, suspends and wakes, then releases everything', () => {
  let resize = () => {}
  const observe = vi.fn()
  const disconnect = vi.fn()
  const doc = Object.assign(new EventTarget(), { hidden: false })
  const media = new EventTarget()
  let tick: FrameRequestCallback | undefined
  const win = {
    requestAnimationFrame: vi.fn((cb: FrameRequestCallback) => { tick = cb; return 0 }),
    cancelAnimationFrame: vi.fn(() => { tick = undefined }),
    matchMedia: () => media,
  }
  const ownerDocument = Object.assign(doc, { defaultView: win })
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { resize = callback }
    observe = observe
    disconnect = disconnect
  })
  try {
    const draw = vi.fn()
    const frames = watchSurface([{ ownerDocument }, { ownerDocument }] as unknown as Element[], draw)
    expect(observe).toHaveBeenCalledTimes(2)
    resize()
    frames.invalidate()
    expect(win.requestAnimationFrame).toHaveBeenCalledTimes(1)
    frames.setActive(false)
    expect(tick).toBeUndefined()
    frames.setActive(true)
    tick!(1)
    expect(draw).toHaveBeenCalledWith(1, true)
    frames.invalidate()
    tick!(2)
    expect(draw).toHaveBeenCalledWith(2, false)
    doc.hidden = true
    doc.dispatchEvent(new Event('visibilitychange'))
    media.dispatchEvent(new Event('change'))
    expect(win.requestAnimationFrame).toHaveBeenCalledTimes(3)
    doc.hidden = false
    doc.dispatchEvent(new Event('visibilitychange'))
    expect(win.requestAnimationFrame).toHaveBeenCalledTimes(4)
    frames.dispose()
    expect(tick).toBeUndefined()
    expect(disconnect).toHaveBeenCalledOnce()
    frames.invalidate()
    media.dispatchEvent(new Event('change'))
    expect(win.requestAnimationFrame).toHaveBeenCalledTimes(4)
  } finally {
    vi.unstubAllGlobals()
  }
})

it('does not reset an unchanged canvas dimension', () => {
  const canvas = { width: 100, height: 80 }
  const writes = vi.fn()
  sizeCanvas(new Proxy(canvas, { set(target, key, value) {
    writes(key)
    return Reflect.set(target, key, value)
  } }) as HTMLCanvasElement, 100, 90)
  expect(writes.mock.calls).toEqual([['height']])
})
