import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mermaidText } from './mermaid-text.ts'

const FLOW = 'flowchart TD\n  A[Start] --> B[End]'
const theme = { getFgAnsi: (c: string) => `\x1b[38;5;${c.length}m`, fg: (c: string, t: string) => `<${c}>${t}</${c}>` }
const call = (source: string, o: Partial<Parameters<typeof mermaidText>[1]> = {}) =>
  mermaidText(source, { width: 100, streaming: false, theme, hyperlinks: false, ...o })

test('a flowchart becomes one code span per row, joined by hard breaks', () => {
  const out = call(FLOW, { theme: undefined })!
  const rows = out.split('  \n')
  assert.ok(rows.length >= 5)
  assert.ok(rows.every((r) => r.startsWith('`') && r.endsWith('`')))
  assert.match(out, /Start/)
  assert.match(out, /┌/)
})

test('theme colours reach the output', () => {
  assert.match(call(FLOW)!, /\x1b\[/)
  assert.doesNotMatch(call(FLOW, { theme: undefined })!, /\x1b\[/)
})

test('a pie chart draws, which the image path refuses', () => {
  const out = call('pie title Pets\n  "Dogs" : 5\n  "Cats" : 3')
  assert.ok(out && out.includes('Dogs'))
})

test('a diagram wider than the column is left as the fence', () => {
  assert.equal(call(FLOW, { width: 4 }), null)
})

test('an unrecognised source is left as the fence', () => {
  assert.equal(call('this is not a diagram'), null)
})

test('a diagram with warnings keeps the fence and adds the warning, unless streaming', () => {
  const broken = 'flowchart TD\n  A["Start --> B'
  const done = call(broken)!
  assert.match(done, /^```mermaid\nflowchart TD\n {2}A\["Start --> B\n```\n/)
  assert.match(done, /<warning>Mermaid diagram not rendered: /)
  const live = call(broken, { streaming: true })
  assert.ok(live === null || !live.includes('not rendered'))
})
