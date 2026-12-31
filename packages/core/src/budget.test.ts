import { expect, it } from 'vitest'
import { interactiveBudget, previewScale } from './budget'

it('reserves capacity for input even with missing or tiny device hints', () => {
  expect(interactiveBudget().maxWorkers).toBe(3)
  expect(interactiveBudget({ cores: 1 }).maxWorkers).toBe(1)
  expect(interactiveBudget({ cores: 4 }).maxWorkers).toBe(3)
  expect(interactiveBudget({ cores: 16, deviceMemory: 3 }).maxWorkers).toBe(2)
  expect(interactiveBudget({ cores: 64 }).maxWorkers).toBe(8)
  expect(interactiveBudget({ cores: Number.NaN }).maxWorkers).toBe(3)
})

it('bounds transient software frames without enlarging smaller previews', () => {
  expect(interactiveBudget().software).toBe(false)
  expect(interactiveBudget({ renderer: 'ANGLE (SwiftShader Device)' }).software).toBe(true)
  const { previewPixels } = interactiveBudget({ renderer: 'ANGLE (SwiftShader Device)' })
  expect(previewScale(1200, 600, previewPixels)).toBe(0.5)
  expect(previewScale(320, 240, previewPixels)).toBe(1)
  expect(previewScale(0, 0, previewPixels)).toBe(1)
  expect(previewScale(1200, 600, interactiveBudget().previewPixels)).toBe(1)
})
