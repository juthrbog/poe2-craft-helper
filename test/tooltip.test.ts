import { test } from 'node:test'
import assert from 'node:assert/strict'
import { GAP, MAX_WIDTH, paragraphs, placeTooltip, type Box, type Placement } from '../app/tooltip.ts'

// A panel like the real one: 520 px wide, at the window origin.
const panel = (height: number): Box => ({ left: 0, top: 0, width: 520, height })
const word = (left: number, top: number, width = 120, height = 16): Box => ({ left, top, width, height })

/** The tooltip box (with the given content height) is fully inside the bounds. */
function assertInside(p: Placement, contentHeight: number, b: Box): void {
  const h = Math.min(contentHeight, p.maxHeight)
  assert.ok(p.left >= b.left + GAP, `left ${p.left}`)
  assert.ok(p.top >= b.top + GAP, `top ${p.top}`)
  assert.ok(p.left + p.width <= b.left + b.width - GAP + 1e-9, `right ${p.left + p.width}`)
  assert.ok(p.top + h <= b.top + b.height - GAP + 1e-9, `bottom ${p.top + h}`)
  assert.ok(p.maxHeight >= 0)
}

test('placeTooltip: below the word when it fits', () => {
  const b = panel(600)
  const p = placeTooltip(word(100, 200), { width: 300, height: 120 }, b)
  assert.equal(p.side, 'below')
  assert.equal(p.top, 200 + 16 + GAP)
  assert.equal(p.left, 100)
  assert.equal(p.width, 300)
  assertInside(p, 120, b)
})

test('placeTooltip: above the word when there is no room below', () => {
  const b = panel(600)
  const p = placeTooltip(word(100, 540), { width: 300, height: 120 }, b)
  assert.equal(p.side, 'above')
  assert.equal(p.top + 120, 540 - GAP, 'the bottom edge is just above the word')
  assertInside(p, 120, b)
})

test('placeTooltip: moved left to stay inside the right edge', () => {
  const b = panel(600)
  const p = placeTooltip(word(450, 100, 60), { width: MAX_WIDTH, height: 80 }, b)
  assert.equal(p.left, 520 - GAP - MAX_WIDTH)
  assertInside(p, 80, b)
})

test('placeTooltip: never wider than the panel', () => {
  const b: Box = { left: 10, top: 10, width: 200, height: 400 }
  const p = placeTooltip(word(20, 50), { width: MAX_WIDTH, height: 80 }, b)
  assert.equal(p.width, 200 - 2 * GAP)
  assert.equal(p.left, 10 + GAP)
  assertInside(p, 80, b)
})

test('placeTooltip: too tall for both sides goes on the bigger side and scrolls', () => {
  const b = panel(300)
  // 100 px above the word, about 180 px below it.
  const below = placeTooltip(word(10, 100), { width: 300, height: 500 }, b)
  assert.equal(below.side, 'below')
  assert.ok(below.maxHeight < 500)
  assertInside(below, 500, b)

  const above = placeTooltip(word(10, 200), { width: 300, height: 500 }, b)
  assert.equal(above.side, 'above')
  assert.equal(above.top, GAP)
  assert.equal(above.top + above.maxHeight, 200 - GAP)
  assertInside(above, 500, b)
})

test('placeTooltip: a very short panel covers the word and scrolls', () => {
  const b = panel(90)
  const p = placeTooltip(word(10, 36, 120, 18), { width: 300, height: 200 }, b)
  assert.equal(p.side, 'over')
  assert.equal(p.maxHeight, 90 - 2 * GAP)
  assertInside(p, 200, b)

  // A small card in a short panel is centred on the word but still inside.
  const small = placeTooltip(word(10, 70, 120, 16), { width: 200, height: 70 }, b)
  assertInside(small, 70, b)
})

test('placeTooltip: every word position in a panel gives a box inside the panel', () => {
  for (const height of [60, 120, 250, 640]) {
    const b = panel(height)
    for (let top = 0; top + 16 <= height; top += 7) {
      for (const left of [0, 200, 480]) {
        for (const size of [{ width: 320, height: 40 }, { width: 250, height: 160 }, { width: 320, height: 900 }]) {
          assertInside(placeTooltip(word(left, top, 40), size, b), size.height, b)
        }
      }
    }
  }
})

test('paragraphs splits the card text on blank lines', () => {
  assert.deepEqual(paragraphs('One.\n\nTwo.\n \nThree.'), ['One.', 'Two.', 'Three.'])
  assert.deepEqual(paragraphs(''), [])
  assert.deepEqual(paragraphs('Only one line'), ['Only one line'])
})
