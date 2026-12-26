import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { crc32, deflateSync } from 'node:zlib'
import { Renderer, type Options } from './render.ts'
import { PLACEHOLDER } from './kitty.ts'

const hasRsvg = spawnSync('rsvg-convert', ['--version']).status === 0
const opts = { skip: hasRsvg ? false : 'rsvg-convert missing' }

const SVG = (title: string) =>
  `<svg viewBox="0 0 200 100"><title>${title}</title><rect width="200" height="100" fill="#369"/></svg>`
const fence = (title: string) => '```svg\n' + SVG(title) + '\n```'

function setup(env: NodeJS.ProcessEnv = { AR_TERM_RENDER_IMAGES: '1' }, extra: Partial<Options> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'artr-test-'))
  const writes: string[] = []
  const r = new Renderer({
    write: (d) => writes.push(d),
    env,
    run: () => null,
    cacheDir: join(dir, 'cache'),
    ...extra,
  })
  return { r, writes, dir, done: () => rmSync(dir, { recursive: true, force: true }) }
}

const rowsOf = (s: string) => s.split('\n').filter((l) => l.includes(PLACEHOLDER))
// The file a row's link opens, or null for a row with no link.
const opens = (row: string) => {
  const uri = /\x1b\]8;;(file:[^\x07]*)#picture\x07/.exec(row)?.[1]
  return uri ? fileURLToPath(uri) : null
}

test('svg fence becomes placeholder rows, transmitted once, stable across rebuilds', opts, () => {
  const { r, writes, done } = setup()
  const md = `Before\n${fence('Box')}\nAfter`
  const a = r.transform(md, { width: 80 })
  assert.ok(!a.includes('<svg'))
  const rows = rowsOf(a)
  assert.ok(rows.length >= 2)
  assert.equal(writes.length, 1)
  assert.ok(writes[0]!.startsWith('\x1b_Ga=T,U=1,f=100,q=2,i='))
  assert.equal(r.transform(md, { width: 80 }), a)
  assert.equal(writes.length, 1)
  // Rows stay out of the neighboring paragraphs.
  const lines = a.split('\n')
  assert.equal(lines[0], 'Before')
  assert.equal(lines[1], '')
  assert.equal(lines.at(-2), '')
  assert.equal(lines.at(-1), 'After')
  done()
})

test('a figure links to a drawing of what its cells show', opts, () => {
  for (const indent of ['0', '2']) {
    const { r, writes, done } = setup({ AR_TERM_RENDER_IMAGES: '1', AR_TERM_RENDER_INDENT: indent })
    const rows = rowsOf(r.transform(fence('Box'), { width: 80 }))
    const file = opens(rows[0]!)!
    assert.ok(file.endsWith('.svg'))
    assert.ok(rows.every((row) => opens(row) === file), 'every row is linked')
    const sent = Buffer.from([...writes.join('').matchAll(/_G[^;]*;([^\x1b]*)/g)].map((m) => m[1]).join(''), 'base64')
    const drawn = spawnSync('rsvg-convert', ['-f', 'png'], { input: readFileSync(file) }).stdout as Buffer
    const size = (png: Buffer) => [png.readUInt32BE(16), png.readUInt32BE(20)]
    // With no indent the drawing is the picture itself. An indent is left out.
    if (indent === '0') assert.deepEqual(drawn, sent)
    else assert.ok(size(drawn)[0]! < size(sent)[0]! && size(drawn)[1] === size(sent)[1])
    done()
  }
})

test('under tmux the transmit is wrapped', opts, () => {
  const { r, writes, done } = setup({ AR_TERM_RENDER_IMAGES: '1', TMUX: '/tmp/x,1,0' })
  r.transform(fence('Box'), { width: 80 })
  assert.ok(writes[0]!.startsWith('\x1bPtmux;\x1b\x1b_G'))
  done()
})

test('redraw resends known images', opts, () => {
  const { r, writes, done } = setup()
  r.transform(fence('Box'), { width: 80 })
  assert.equal(r.redraw(), 1)
  assert.equal(writes.length, 2)
  assert.equal(writes[0], writes[1])
  done()
})

test('PNG lines have their own cap (12), and the ones past it are counted and named', opts, () => {
  const { r, writes, dir } = setup(undefined, { budgetMs: 60_000 })
  const lines = Array.from({ length: 14 }, (_, i) => {
    const p = join(dir, `${i}.png`)
    spawnSync('rsvg-convert', ['-o', p], { input: `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="${20 + i}"><rect width="40" height="${20 + i}"/></svg>` })
    return `![shot ${i}](${p})`
  })
  const out = r.transform([...lines, '```svg\n<svg viewBox="0 0 9 9"><rect width="9" height="9"/></svg>\n```'].join('\n\n'), { width: 80 })
  assert.equal(writes.length, 13)
  assert.equal(out.match(/pictures not drawn/g)?.length, 1)
  assert.match(out, /\[2 of 14 pictures not drawn: the limit is 12 per message\]\n\n\[image: shot 12 - .*12\.png\]/)
  assert.match(out, /\[image: shot 13 - .*13\.png\]/)
})

test('a control client gets twice the pixels in the same cells', opts, () => {
  const draw = (control: boolean) => {
    const made = setup({ TMUX: '/tmp/x,1,0' }, { run: (_c, a) => (a[0] === 'list-clients' ? (control ? '1 attached' : '0 attached') : a.includes('@viewer') ? 'graphics=inline' : null), cellFallback: () => ({ w: 9, h: 18 }) })
    const out = made.r.transform(fence('Box'), { width: 55 })
    const png = Buffer.from([...made.writes.join('').matchAll(/_G[^;]*;([^\x1b]*)/g)].map((m) => m[1]).join(''), 'base64')
    return { rows: out.replace(/38;2;[0-9;]+m|\x1b\]8;;[^\x07]*\x07/g, ''), w: png.readUInt32BE(16), h: png.readUInt32BE(20) }
  }
  const terminal = draw(false)
  const phone = draw(true)
  assert.equal(phone.rows, terminal.rows)
  assert.deepEqual([phone.w, phone.h], [terminal.w * 2, terminal.h * 2])
})

test('redraw asks the host to rebuild only if figures were left as text', opts, () => {
  let viewer = 'transport=none'
  let rebuilds = 0
  const { r } = setup({ TMUX: '/tmp/x,1,0' }, { run: (_c, a) => (a.includes('@viewer') ? viewer : null), onReady: () => rebuilds++ })
  r.transform(fence('Box'), { width: 55 })
  r.redraw()
  assert.equal(rebuilds, 0)
  viewer = 'graphics=inline'
  r.redraw()
  r.redraw()
  assert.equal(rebuilds, 1)
})

test('cap: the fourth figure in a message falls back to text', opts, () => {
  const { r, done } = setup()
  const md = ['A', 'B', 'C', 'D'].map((t) => fence(t)).join('\n\n')
  const out = r.transform(md, { width: 80 })
  assert.match(out, /\[figure: D\]/)
  assert.doesNotMatch(out, /\[figure: [ABC]\]/)
  done()
})

test('no graphics: fallback text, nothing transmitted', () => {
  const { r, writes, done } = setup({ AR_TERM_RENDER_IMAGES: '0' })
  const out = r.transform(`x\n${fence('Flow chart')}\ny\n![the plot](/tmp/nope.png)`, { width: 80 })
  assert.equal(out, 'x\n\n[figure: Flow chart]\n\ny\n\n[image: the plot - /tmp/nope.png]')
  assert.equal(writes.length, 0)
  done()
})

test('/render off leaves the markdown untouched', () => {
  const { r, done } = setup()
  r.enabled = false
  const md = fence('Box')
  assert.equal(r.transform(md, { width: 80 }), md)
  done()
})

test('unclosed fence and fence-less text pass through', () => {
  const { r, done } = setup()
  const open = '```svg\n<svg viewBox="0 0 1 1">'
  assert.equal(r.transform(open, { width: 80 }), open)
  assert.equal(r.transform('plain text', { width: 80 }), 'plain text')
  done()
})

test('unrenderable svg falls back even when graphics are on', opts, () => {
  const { r, writes, done } = setup()
  assert.equal(r.transform('```svg\n<html/>\n```', { width: 80 }).trim(), '[figure]')
  assert.equal(writes.length, 0)
  done()
})

test('png line: drawn when the file is valid, text when missing', opts, () => {
  const { r, writes, dir, done } = setup()
  const png = join(dir, 'p.png')
  const made = spawnSync('rsvg-convert', ['-f', 'png', '-w', '60', '-h', '30'], { input: SVG('x') })
  writeFileSync(png, made.stdout)
  const out = r.transform(`![cap](${png})`, { width: 80 })
  assert.ok(rowsOf(out).length >= 1)
  assert.equal(writes.length, 1)
  assert.equal(r.transform('![cap](/nope/missing.png)', { width: 80 }).trim(), '[image: cap - /nope/missing.png]')
  writeFileSync(join(dir, 'bad.png'), 'not a png')
  assert.equal(r.transform(`![](${join(dir, 'bad.png')})`, { width: 80 }).trim(), `[image: ${join(dir, 'bad.png')}]`)
  done()
})

test('rendered PNG is cached on disk and reused by a second renderer', opts, () => {
  const { r, dir, done } = setup()
  r.transform(fence('Box'), { width: 80 })
  const cache = join(dir, 'cache')
  const before = readdirSync(cache).filter((f) => f.endsWith('.png'))
  assert.equal(before.length, 1)
  // A PNG cached before drawings were kept gets one.
  for (const f of readdirSync(cache)) if (f.endsWith('.svg')) unlinkSync(join(cache, f))
  const r2 = new Renderer({ write: () => {}, env: { AR_TERM_RENDER_IMAGES: '1' }, run: () => null, cacheDir: cache })
  const out = r2.transform(fence('Box'), { width: 80 })
  assert.deepEqual(readdirSync(cache).filter((f) => f.endsWith('.png')), before)
  assert.ok(existsSync(opens(rowsOf(out)[0]!)!))
  done()
})

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const viewer = (graphics: string) => (_c: string, args: string[]) =>
  args.includes('@viewer') ? `transport=local device=a client=terminal graphics=${graphics}` : null

test('width changes that keep the layout reuse the id and send nothing', opts, () => {
  const { r, writes, done } = setup()
  const md = fence('Box')
  const a = r.transform(md, { width: 80 })
  const b = r.transform(md, { width: 120 })
  assert.equal(a, b)
  assert.equal(writes.length, 1)
  assert.equal(r.status().images, 1)
  // A width that changes the layout is a different image.
  r.transform(md, { width: 20 })
  assert.equal(writes.length, 2)
  assert.equal(r.status().images, 2)
  done()
})

test('graphics=file transmits one t=f escape with the cached path; inline chunks', opts, () => {
  const file = setup({ TMUX: 'x' }, { run: viewer('file') })
  file.r.transform(fence('Box'), { width: 80 })
  assert.equal(file.writes.length, 1)
  const m = /^\x1bPtmux;\x1b\x1b_Ga=T,U=1,f=100,t=f,q=2,i=\d+,c=\d+,r=\d+;([^\x1b]*)\x1b\x1b\\\x1b\\$/.exec(file.writes[0]!)
  assert.ok(m, 'single wrapped t=f escape')
  const path = Buffer.from(m![1]!, 'base64').toString()
  assert.ok(path.startsWith(join(file.dir, 'cache')) && path.endsWith('.png'))
  file.done()

  const inline = setup({ TMUX: 'x' }, { run: viewer('inline') })
  inline.r.transform(fence('Box'), { width: 80 })
  assert.match(inline.writes[0]!, /a=T,U=1,f=100,q=2,/)
  assert.doesNotMatch(inline.writes[0]!, /t=f/)
  inline.done()

  const forced = setup({ TMUX: 'x', AR_TERM_RENDER_TRANSPORT: 'inline' }, { run: viewer('file') })
  forced.r.transform(fence('Box'), { width: 80 })
  assert.doesNotMatch(forced.writes[0]!, /t=f/)
  forced.done()
})

test('inline transmit defers while another process holds the lock, then sends', opts, async () => {
  const { r, writes, dir, done } = setup({ AR_TERM_RENDER_IMAGES: '1' }, { lockWaitMs: 20, retryMs: 20 })
  const lock = join(dir, 'cache', 'transmit.lock')
  mkdirSync(lock, { recursive: true })
  const out = r.transform(fence('Box'), { width: 80 })
  assert.ok(rowsOf(out).length > 0, 'placeholders are drawn at once')
  assert.equal(writes.length, 0)
  rmSync(lock, { recursive: true })
  await sleep(400)
  assert.equal(writes.length, 1)
  r.forget()
  done()
})

test('a held lock costs one wait per pass, not one per image', opts, async () => {
  const { r, writes, dir, done } = setup({ AR_TERM_RENDER_IMAGES: '1' }, { lockWaitMs: 150, retryMs: 20 })
  r.transform(['A', 'B', 'C'].map((t) => fence(t)).join('\n\n'), { width: 80 })
  assert.equal(writes.length, 3)
  const lock = join(dir, 'cache', 'transmit.lock')
  mkdirSync(lock, { recursive: true })
  const t0 = Date.now()
  assert.equal(r.redraw(), 3)
  assert.ok(Date.now() - t0 < 280, `redraw blocked for ${Date.now() - t0} ms`)
  assert.equal(writes.length, 3)
  rmSync(lock, { recursive: true })
  await sleep(500)
  assert.equal(writes.length, 6, 'the queued images go out once the lock frees')
  r.forget()
  done()
})

test('a stale lock does not hold up a transmit', opts, () => {
  const { r, writes, dir, done } = setup({ AR_TERM_RENDER_IMAGES: '1' })
  const lock = join(dir, 'cache', 'transmit.lock')
  mkdirSync(lock, { recursive: true })
  const old = new Date(Date.now() - 10_000)
  utimesSync(lock, old, old)
  r.transform(fence('Box'), { width: 80 })
  assert.equal(writes.length, 1)
  done()
})

test('past the raster budget a figure shows its fallback, renders in the background, then draws', opts, async () => {
  let ready!: () => void
  const wait = new Promise<void>((res) => (ready = res))
  const { r, writes, done } = setup({ AR_TERM_RENDER_IMAGES: '1' }, { budgetMs: -1, onReady: () => ready() })
  const md = fence('Box')
  assert.equal(r.transform(md, { width: 80 }).trim(), '[figure: Box]')
  assert.equal(writes.length, 0)
  await wait
  assert.ok(rowsOf(r.transform(md, { width: 80 })).length > 0)
  assert.equal(writes.length, 1)
  done()
})

test('an svg rsvg rejects falls back and leaves a .fail marker', opts, () => {
  const { r, dir, done } = setup()
  const out = r.transform('```svg\n<svg viewBox="0 0 9 9"><title>Bad</title><rect></svg>\n```', { width: 80 })
  assert.equal(out.trim(), '[figure: Bad]')
  assert.ok(readdirSync(join(dir, 'cache')).some((f) => f.endsWith('.fail')))
  done()
})

function pngWith(w: number, h: number): Buffer {
  const b = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b)
  b.writeUInt32BE(13, 8)
  b.write('IHDR', 12)
  b.writeUInt32BE(w, 16)
  b.writeUInt32BE(h, 20)
  return b
}

function whitePng(w: number, h: number): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
    const out = Buffer.alloc(body.length + 8)
    out.writeUInt32BE(data.length, 0)
    body.copy(out, 4)
    out.writeUInt32BE(crc32(body), body.length + 4)
    return out
  }
  const head = pngWith(w, h).subarray(16, 24)
  const rows = Buffer.alloc((1 + w) * h, 255)
  for (let y = 0; y < h; y++) rows[y * (1 + w)] = 0
  return Buffer.concat([
    pngWith(w, h).subarray(0, 8),
    chunk('IHDR', Buffer.concat([head, Buffer.from([8, 0, 0, 0, 0])])),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

test('a PNG past 16M pixels is drawn in the background, scaled to fit', opts, async () => {
  const { r, dir, done } = setup()
  const big = join(dir, 'big.png')
  writeFileSync(big, whitePng(10_000, 4000))
  const line = `![big](${big})`
  const t0 = Date.now()
  assert.equal(r.transform(line, { width: 80 }).trim(), `[image: big - ${big}]`)
  assert.ok(Date.now() - t0 < 100, `blocked for ${Date.now() - t0} ms`)
  await r.idle()
  assert.doesNotMatch(r.transform(line, { width: 80 }), /\[image/)
  done()
})

test('a PNG that would decode past 50M pixels, a fifo and a directory are refused', opts, () => {
  const { r, dir, done } = setup()
  const bomb = join(dir, 'bomb.png')
  writeFileSync(bomb, pngWith(10_000, 5001))
  const refused = `[image: ${bomb} (too large to draw: 10000x5001)]`
  assert.equal(r.transform(`![](${bomb})`, { width: 80 }).trim(), refused)
  // The reason survives the remembered refusal, and goes with the file.
  assert.equal(r.transform(`![](${bomb})`, { width: 80 }).trim(), refused)
  unlinkSync(bomb)
  assert.equal(r.transform(`![](${bomb})`, { width: 80 }).trim(), `[image: ${bomb}]`)

  const fifo = join(dir, 'pipe.png')
  assert.equal(spawnSync('mkfifo', [fifo]).status, 0)
  assert.equal(r.transform(`![f](${fifo})`, { width: 80 }).trim(), `[image: f - ${fifo}]`)

  const d = join(dir, 'dir.png')
  mkdirSync(d)
  assert.equal(r.transform(`![d](${d})`, { width: 80 }).trim(), `[image: d - ${d}]`)
  done()
})

// Pi's real Markdown component must keep one placeholder row per line, with
// the id color, and count each cell as one column.
const PI_TUI = process.env.PI_TUI_PATH ?? '/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-tui/dist/index.js'
test('pi-tui Markdown keeps placeholder rows and their links intact', { skip: hasRsvg && existsSync(PI_TUI) ? false : 'rsvg or pi-tui missing' }, async () => {
  const { Markdown, visibleWidth } = await import(PI_TUI)
  const { r, dir, done } = setup()
  // A name Markdown would eat: emphasis, math, a bare link and an address.
  const shot = join(dir, 'a b_1_*x* `c` $z$ ~w~ [v] www.u.example @h &amp; #2.png')
  writeFileSync(shot, spawnSync('rsvg-convert', ['-f', 'png', '-w', '60', '-h', '30'], { input: SVG('x') }).stdout)
  const out = r.transform(`Intro\n${fence('Box')}\n![shot](${shot})\nOutro`, { width: 78 })
  const rows = rowsOf(out)
  assert.equal(opens(rows.at(-1)!), shot, 'a PNG line links to its own file')
  const identity = (x: string) => x
  const theme = new Proxy({}, { get: () => identity })
  const lines: string[] = new Markdown(out.trim(), 1, 0, theme, undefined, {}).render(80)
  const drawn = lines.filter((l) => l.includes(PLACEHOLDER))
  assert.equal(drawn.length, rows.length)
  const cells = (l: string) => [...l.matchAll(new RegExp(PLACEHOLDER, 'g'))].length
  for (const [i, l] of drawn.entries()) {
    assert.match(l, /\x1b\[38;2;\d+;\d+;\d+m/)
    assert.equal(cells(l), cells(rows[i]!))
    assert.equal(visibleWidth(l), 80)
    assert.equal(opens(l), opens(rows[i]!))
  }
  assert.ok(lines.some((l) => l.includes('Intro')) && lines.some((l) => l.includes('Outro')))
  done()
})

const MATH = (tex: string) => `$$\n${tex}\n$$`
const FLOW = '```mermaid\ngraph TD\n A[Start] --> B[End]\n```'

test('display math becomes rows with no card; the $$ text is gone', opts, () => {
  const { r, writes, done } = setup()
  const md = `Before\n${MATH('x = \\frac{-b \\pm \\sqrt{b^2-4ac}}{2a}')}\nAfter`
  const out = r.transform(md, { width: 80 })
  assert.ok(!out.includes('$$'))
  assert.ok(rowsOf(out).length >= 1)
  assert.equal(writes.length, 1)
  assert.equal(r.transform(md, { width: 80 }), out)
  assert.equal(writes.length, 1)
  const lines = out.split('\n')
  assert.equal(lines[0], 'Before')
  assert.equal(lines.at(-1), 'After')
  assert.ok(!out.includes('\x1b]8;'), 'math carries no link')
  done()
})

test('math: inline $..$, code fences and unrenderable TeX are left exactly as written', opts, () => {
  const { r, writes, done } = setup()
  for (const md of [
    'inline $x^2$ stays, and so does $$y$$ inline',
    '```\n$$\nx\n$$\n```',
    MATH('\\frac{1}{'),
    MATH('\\foo{x}'),
    '$$\nunclosed',
  ]) {
    assert.equal(r.transform(md, { width: 80 }), md, md)
  }
  assert.equal(writes.length, 0)
  done()
})

test('math and mermaid are left untouched (not [figure]) when graphics are off', () => {
  const { r, writes, done } = setup({ AR_TERM_RENDER_IMAGES: '0' })
  const md = `${MATH('a=b')}\n\n${FLOW}\n\n\`\`\`svg\n<svg viewBox="0 0 1 1"><title>T</title></svg>\n\`\`\``
  const out = r.transform(md, { width: 80 })
  assert.ok(out.startsWith(`${MATH('a=b')}\n\n${FLOW}\n\n`))
  assert.ok(out.endsWith('[figure: T]'))
  assert.equal(writes.length, 0)
  done()
})

// Mermaid converts in a worker, so the fence stays as written until the
// picture is ready and the host is asked to rebuild.
function when() {
  let ready!: () => void
  const wait = new Promise<void>((res) => (ready = res))
  return { ready, wait }
}

test('mermaid fence stays as written, then is drawn on the card once the worker is done', opts, async () => {
  const w = when()
  const { r, writes, done } = setup({ AR_TERM_RENDER_IMAGES: '1' }, { onReady: w.ready })
  const md = `x\n${FLOW}\ny`
  assert.equal(r.transform(md, { width: 80 }), md)
  assert.equal(writes.length, 0)
  await w.wait
  const out = r.transform(md, { width: 80 })
  assert.ok(!out.includes('mermaid'))
  assert.ok(rowsOf(out).length >= 2)
  assert.equal(writes.length, 1)
  assert.equal(r.transform(md, { width: 80 }), out)
  assert.ok(existsSync(opens(rowsOf(out)[0]!)!), 'its drawing is kept and linked')
  r.forget()
  done()
})

test('unsupported mermaid diagrams are left for Pi', opts, async () => {
  const { r, writes, done } = setup()
  const pie = '```mermaid\npie title Pets\n "Dogs" : 5\n```'
  assert.equal(r.transform(pie, { width: 80 }), pie)
  await sleep(500)
  assert.equal(r.transform(pie, { width: 80 }), pie)
  assert.equal(writes.length, 0)
  r.forget()
  done()
})

test('a dense mermaid graph is refused at once, with no worker and no wait', opts, async () => {
  const { r, writes, done } = setup()
  const layer = (p: string) => Array.from({ length: 20 }, (_v, i) => `${p}${i}`).join(' & ')
  const md = '```mermaid\ngraph TD\n' + [`${layer('a')} --> ${layer('b')}`, `${layer('b')} --> ${layer('c')}`, `${layer('c')} --> ${layer('a')}`].join('\n') + '\n```'
  const t0 = Date.now()
  assert.equal(r.transform(md, { width: 80 }), md)
  assert.ok(Date.now() - t0 < 100)
  await sleep(300)
  assert.equal(r.transform(md, { width: 80 }), md)
  assert.equal(writes.length, 0)
  r.forget()
  done()
})

test('a layout that times out leaves the fence alone and a marker that later sessions respect', opts, async () => {
  const { r, writes, dir, done } = setup({ AR_TERM_RENDER_IMAGES: '1' }, { mermaidTimeoutMs: 1 })
  const md = FLOW
  assert.equal(r.transform(md, { width: 80 }), md)
  await sleep(600)
  assert.equal(r.transform(md, { width: 80 }), md)
  const cache = join(dir, 'cache')
  assert.ok(readdirSync(cache).some((f) => /^m-.*\.fail$/.test(f)))
  r.forget()

  // A new renderer with a generous deadline does not try again.
  const w = when()
  const second = new Renderer({ write: (d) => writes.push(d), env: { AR_TERM_RENDER_IMAGES: '1' }, run: () => null, cacheDir: cache, onReady: w.ready })
  assert.equal(second.transform(md, { width: 80 }), md)
  await sleep(500)
  assert.equal(second.transform(md, { width: 80 }), md)
  assert.equal(writes.length, 0)
  second.forget()
  done()
})

test('math has its own cap (12), separate from the 3 figures', opts, () => {
  // A generous budget keeps the cap, not machine speed, deciding what stays text.
  const { r, done } = setup({ AR_TERM_RENDER_IMAGES: '1' }, { budgetMs: 60_000 })
  const eqs = Array.from({ length: 14 }, (_v, i) => MATH(`x_{${i}} = ${i}`)).join('\n\n')
  const out = r.transform(eqs, { width: 80 })
  assert.equal(out.match(/x_\{\d+\}/g)!.length, 2, 'two blocks past the cap stay as text')
  const mixed = r.transform(`${fence('A')}\n\n${fence('B')}\n\n${fence('C')}\n\n${fence('D')}\n\n${MATH('a=b')}`, { width: 80 })
  assert.match(mixed, /\[figure: D\]/)
  assert.ok(!mixed.includes('$$'))
  done()
})

test('math that would have to shrink below legibility is left as text', opts, () => {
  const { r, writes, done } = setup()
  const wide = MATH(Array.from({ length: 40 }, (_v, i) => `a_{${i}}`).join(' + '))
  assert.equal(r.transform(wide, { width: 30 }), wide)
  assert.equal(writes.length, 0)
  assert.ok(rowsOf(r.transform(wide, { width: 100 })).length >= 1, 'the same formula draws in a wide pane')
  done()
})

test('a conversion does not start on the render path with too little budget left', opts, async () => {
  let ready!: () => void
  const wait = new Promise<void>((res) => (ready = res))
  const { r, done } = setup({ AR_TERM_RENDER_IMAGES: '1' }, { budgetMs: 3, onReady: () => ready() })
  const md = MATH('a = b + d')
  assert.equal(r.transform(md, { width: 80 }), md)
  assert.equal(r.pending(), true)
  // The conversion has not run yet: it writes its cache entry when it does.
  assert.ok(!existsSync(r.cacheDir) || !readdirSync(r.cacheDir).some((f) => f.startsWith('s-')))
  await wait
  assert.ok(rowsOf(r.transform(md, { width: 80 })).length >= 1)
  done()
})

test('past the budget math waits, is left as text, then draws in the background', opts, async () => {
  let ready!: () => void
  const wait = new Promise<void>((res) => (ready = res))
  const { r, writes, done } = setup({ AR_TERM_RENDER_IMAGES: '1' }, { budgetMs: -1, onReady: () => ready() })
  const md = MATH('a = b + c')
  assert.equal(r.transform(md, { width: 80 }), md)
  await wait
  const out = r.transform(md, { width: 80 })
  assert.ok(rowsOf(out).length >= 1 && !out.includes('$$'))
  assert.equal(writes.length, 1)
  done()
})

// Pi's Markdown must see only plain rows where math was, with or without
// cellmath's patch on top.
test('pi-tui Markdown, with and without cellmath, shows just the rows for drawn math', { skip: hasRsvg && existsSync(PI_TUI) ? false : 'rsvg or pi-tui missing' }, async () => {
  const { Markdown } = await import(PI_TUI)
  const { r, done } = setup()
  const out = r.transform(`Intro\n${MATH('\\sum_{i=1}^n i = \\frac{n(n+1)}{2}')}\nOutro`, { width: 78 })
  const theme = new Proxy({}, { get: () => (x: string) => x })
  const render = () => new Markdown(out.trim(), 1, 0, theme, undefined, {}).render(80) as string[]
  const plain = render()
  const rows = rowsOf(out).length
  assert.equal(plain.filter((l) => l.includes(PLACEHOLDER)).length, rows)
  assert.ok(!plain.some((l) => l.includes('$$') || l.includes('∑')))

  const cellmath = join(process.env.HOME ?? '', 'dev/cellmath/pi/patch.ts')
  if (existsSync(cellmath)) {
    const { installCellmath } = await import(cellmath)
    const undo = installCellmath(Markdown.prototype)
    try {
      assert.deepEqual(render(), plain)
    } finally {
      undo?.()
    }
  }
  done()
})

// Indented blocks keep their indentation on every row and on the padding,
// so a list item stays one list item.
const listWidth = 80
async function piRender(md: string): Promise<string[]> {
  const { Markdown } = await import(PI_TUI)
  const theme = new Proxy({}, { get: () => (x: string) => x })
  return new Markdown(md, 1, 0, theme, undefined, {}).render(listWidth) as string[]
}
const piOpts = { skip: hasRsvg && existsSync(PI_TUI) ? false : 'rsvg or pi-tui missing' }
const bullets = (lines: string[]) => lines.filter((l) => /^\s*[-•*] /.test(l.replace(/\x1b\[[0-9;]*m/g, ''))).length

test('math and svg in a list item keep the list in one piece', piOpts, async () => {
  const { r, dir, done } = setup()
  const png = join(dir, 'p.png')
  writeFileSync(png, spawnSync('rsvg-convert', ['-f', 'png', '-w', '60', '-h', '30'], { input: SVG('x') }).stdout)
  for (const [name, item] of [
    ['math', '  $$x^2$$'],
    ['svg', `  \`\`\`svg\n  ${SVG('Box')}\n  \`\`\``],
    ['png', `  ![cap](${png})`],
  ] as const) {
    const md = `- item\n${item}\n- next`
    const out = r.transform(md, { width: listWidth })
    assert.ok(rowsOf(out).length > 0, name)
    for (const row of rowsOf(out)) assert.ok(row.startsWith('  '), name)
    const lines = await piRender(out)
    assert.equal(bullets(lines), 2, `${name}: still two items`)
    const rows = lines.filter((l) => l.includes(PLACEHOLDER))
    assert.equal(rows.length, rowsOf(out).length, name)
    // Inside the item the rows sit under its text; at column 0 they would
    // end the list and start a paragraph.
    const lead = (l: string) => /^ */.exec(l.replace(/\x1b\[[0-9;]*m/g, ''))![0].length
    const itemLine = lines.find((l) => l.includes('item'))!
    for (const row of rows) assert.ok(lead(row) > lead(itemLine) + 1, name)
  }
  done()
})

test('indented fallback text and padding carry the indent', () => {
  const { r, done } = setup({ AR_TERM_RENDER_IMAGES: '0' })
  const out = r.transform(`- item\n  \`\`\`svg\n  ${SVG('Box')}\n  \`\`\`\n- next`, { width: 80 })
  assert.equal(out, '- item\n  \n  [figure: Box]\n  \n- next')
  done()
})

// The left indent: figures sit AR_TERM_RENDER_INDENT cells in from the left
// (default 2) and math AR_TERM_RENDER_MATH_INDENT (default 3), as transparent
// space, unless that would shrink the figure. IMG sets both to one value.
const IMG = (indent?: number): NodeJS.ProcessEnv =>
  indent === undefined
    ? { AR_TERM_RENDER_IMAGES: '1' }
    : { AR_TERM_RENDER_IMAGES: '1', AR_TERM_RENDER_INDENT: String(indent), AR_TERM_RENDER_MATH_INDENT: String(indent) }

const colsOf = (out: string): number => (rowsOf(out)[0]!.match(new RegExp(PLACEHOLDER, 'gu')) ?? []).length

// Placeholder columns of the first drawn block, waiting for a background render if there is one.
async function colsAt(md: string, width: number, indent?: number): Promise<number> {
  const { r, done } = setup(IMG(indent))
  try {
    let out = r.transform(md, { width })
    for (let i = 0; i < 3 && r.pending(); i++) {
      await r.idle()
      out = r.transform(md, { width })
    }
    return colsOf(out)
  } finally {
    r.forget()
    done()
  }
}

const WIDE_SVG = '```svg\n<svg viewBox="0 0 1800 300"><rect width="1800" height="300" fill="#369"/></svg>\n```'
const WIDE_MATH = MATH(Array.from({ length: 14 }, (_, i) => `a_{${i}}`).join(' + '))
const WIDE_FLOW = '```mermaid\nflowchart LR\n  A[Receive request] --> B[Parse payload] --> C[Validate fields] --> D[Transform records] --> E[Store results] --> F[Send notification]\n  C --> G[Reject request]\n```'
const SMALL_MATH = MATH('x^2')
const SMALL_FLOW = '```mermaid\nflowchart LR\n  A --> B\n```'

for (const [kind, small, wide] of [
  ['svg', fence('Box'), WIDE_SVG],
  ['math', SMALL_MATH, WIDE_MATH],
  ['mermaid', SMALL_FLOW, WIDE_FLOW],
] as const) {
  test(`indent, ${kind}: a small figure is indented by the setting, 0 turns it off`, opts, async () => {
    const flush = await colsAt(small, 80, 0)
    assert.equal(await colsAt(small, 80), flush + (kind === 'math' ? 3 : 2))
    assert.equal(await colsAt(small, 80, 2), flush + 2)
    assert.equal(await colsAt(small, 80, 3), flush + 3)
  })

  test(`indent, ${kind}: a wide figure is flush left when the pane would shrink it, indented when it would not`, opts, async () => {
    assert.equal(await colsAt(wide, 40, 0), 38)
    assert.equal(await colsAt(wide, 40, 2), 38)
    assert.equal(await colsAt(wide, 40, 3), 38)
    const flush = await colsAt(wide, 190, 0)
    assert.equal(await colsAt(wide, 190, 2), flush + 2)
    assert.equal(await colsAt(wide, 190, 3), flush + 3)
  })
}

test('indent: a list item keeps its own indent and adds the math indent', opts, () => {
  const { r, done } = setup(IMG())
  const flush = setup(IMG(0))
  const md = `- item\n\n  ${MATH('x^2').replace(/\n/g, '\n  ')}`
  const out = r.transform(md, { width: 80 })
  const row = rowsOf(out)[0]!
  assert.ok(row.startsWith('  '))
  assert.equal(colsOf(out), colsOf(flush.r.transform(md, { width: 80 })) + 3)
  done()
  flush.done()
})

test('a finished message is kept by its text: same rows, no second send, resent after redraw', opts, () => {
  const { r, writes, done } = setup()
  const md = `a\n${fence('Box')}\nb`
  const first = r.transform(md, { width: 80 })
  assert.equal(r.status().messages, 1)
  assert.equal(r.transform(md, { width: 80 }), first)
  assert.equal(writes.length, 1)
  // A memo hit still resends what the terminal lost.
  r.redraw()
  assert.equal(writes.length, 2)
  assert.equal(r.transform(md, { width: 80 }), first)
  assert.equal(writes.length, 2)
  r.forget()
  assert.equal(r.status().messages, 0)
  done()
})

test('a kept message follows what its rows depend on: width, card and text colour', opts, () => {
  let card = '#1e1e2e'
  let text = '#d4d4d4'
  const { r, done } = setup({ AR_TERM_RENDER_IMAGES: '1' }, { card: () => card, mathColor: () => text })
  const md = `${fence('Box')}\n\n$$\nx^2\n$$`
  const a = r.transform(md, { width: 80 })
  assert.equal(r.transform(md, { width: 80 }), a)
  const narrow = r.transform(md, { width: 40 })
  assert.notEqual(narrow, a, 'a narrower width lays out again')
  assert.equal(r.transform(md, { width: 40 }), narrow)
  card = '#223344'
  const recard = r.transform(md, { width: 40 })
  assert.notEqual(recard, narrow)
  text = '#aabbcc'
  assert.notEqual(r.transform(md, { width: 40 }), recard)
  assert.equal(r.status().messages, 1, 'one entry per text')
  done()
})

test('a growing message and one still waiting on a render are not kept', opts, async () => {
  const { r, done } = setup({ AR_TERM_RENDER_IMAGES: '1' }, {})
  const md = fence('Box')
  r.transform(md, { width: 80, streaming: true })
  assert.equal(r.status().messages, 0)
  r.transform(md, { width: 80, streaming: false })
  assert.equal(r.status().messages, 1)
  r.forget()

  const slow = setup({ AR_TERM_RENDER_IMAGES: '1' }, { budgetMs: -1 })
  assert.match(slow.r.transform(fence('Later'), { width: 80 }), /\[figure: Later\]/)
  assert.equal(slow.r.status().messages, 0)
  await slow.r.idle()
  assert.equal(rowsOf(slow.r.transform(fence('Later'), { width: 80 })).length > 0, true)
  assert.equal(slow.r.status().messages, 1)
  slow.r.forget()
  slow.done()
  done()
})

test('a message with a PNG line is not kept, so a rewritten file shows again', opts, () => {
  const { r, dir, done } = setup()
  const png = (w: number) => {
    const b = Buffer.alloc(100)
    b.write('\x89PNG\r\n\x1a\n', 0, 'latin1')
    b.writeUInt32BE(w, 16)
    b.writeUInt32BE(10, 20)
    return b
  }
  const path = join(dir, 'p.png')
  writeFileSync(path, png(30))
  const md = `![p](${path})`
  r.transform(md, { width: 80 })
  assert.equal(r.status().messages, 0)
  done()
})

test('sync work stays in the budget: later figures wait for the background', opts, async () => {
  let t = 0
  // Every clock read costs 120 ms, so each sync step spends exactly that.
  const { r, done } = setup({ AR_TERM_RENDER_IMAGES: '1' }, { budgetMs: 400, now: () => (t += 120) })
  const md = ['A', 'B', 'C'].map(fence).join('\n\n')
  const out = r.transform(md, { width: 80 })
  assert.match(out, /\[figure: B\]/)
  assert.match(out, /\[figure: C\]/)
  assert.doesNotMatch(out, /\[figure: A\]/)
  assert.ok(rowsOf(out).length >= 2)
  await r.idle()
  r.forget()
  done()
})

test('a diagram laid out by an earlier process is drawn at once, without the worker', opts, async () => {
  const w = when()
  const first = setup({ AR_TERM_RENDER_IMAGES: '1' }, { onReady: w.ready })
  const md = `x\n${FLOW}\ny`
  first.r.transform(md, { width: 80 })
  await w.wait
  const drawn = first.r.transform(md, { width: 80 })
  first.r.forget()

  const second = new Renderer({ write: () => {}, env: { AR_TERM_RENDER_IMAGES: '1' }, run: () => null, cacheDir: first.r.cacheDir })
  const again = second.transform(md, { width: 80 })
  assert.ok(!again.includes('mermaid'))
  assert.equal(rowsOf(again).length, rowsOf(drawn).length)
  assert.equal(second.pending(), false)
  second.forget()
  first.done()
})

test('math drawn by an earlier process comes back identical', opts, () => {
  const a = setup()
  const md = '$$\n\\frac{a}{b} + c^2\n$$'
  const out = a.r.transform(md, { width: 80 })
  const b = new Renderer({ write: () => {}, env: { AR_TERM_RENDER_IMAGES: '1' }, run: () => null, cacheDir: a.r.cacheDir })
  assert.equal(b.transform(md, { width: 80 }).split('\n').length, out.split('\n').length)
  assert.ok(readdirSync(a.r.cacheDir).some((f) => f.startsWith('s-') && f.endsWith('.json')))
  a.done()
})

test('graphics detection: first answer is direct, later ones refresh in the background', async () => {
  let clock = 0
  let viewer = 'graphics=file'
  const sync: string[] = []
  const bg: string[] = []
  let ready = 0
  const answer = (args: string[]) => (args.includes('@viewer') ? viewer : args.some((a) => a.includes('cell_width')) ? '9 20' : '')
  const { r, done } = setup(
    { TMUX: '/tmp/x,1,0' },
    {
      now: () => clock,
      onReady: () => ready++,
      run: (_c, a) => (sync.push(a[0]!), answer(a)),
      runAsync: async (_c, a) => (bg.push(a[0]!), answer(a)),
    },
  )
  assert.equal(r.available().ok, true)
  assert.deepEqual(r.cell(), { w: 9, h: 20 })
  const direct = sync.length
  assert.ok(direct > 0 && bg.length === 0)

  // Past the memo: the old answer comes back, nothing blocks, a fresh one lands.
  clock += 3000
  viewer = 'transport=none graphics=no'
  assert.equal(r.available().ok, true)
  assert.equal(sync.length, direct)
  await new Promise((res) => setTimeout(res, 0))
  assert.ok(bg.length > 0)
  assert.equal(r.available().ok, false)
  assert.equal(ready, 1, 'the host is asked to rebuild when the answer changes')

  // An unchanged answer says nothing.
  clock += 3000
  r.available()
  await new Promise((res) => setTimeout(res, 0))
  assert.equal(ready, 1)

  // recheck() is the direct way.
  viewer = 'graphics=inline'
  assert.equal(r.recheck().ok, true)
  done()
})

test('a lookup that started before recheck() cannot overwrite its newer answer', async () => {
  let clock = 0
  let viewer = 'graphics=no'
  let release!: () => void
  const held = new Promise<void>((res) => (release = res))
  const answer = (args: string[]) => (args.includes('@viewer') ? viewer : '9 20')
  const { r, done } = setup(
    { TMUX: '/tmp/x,1,0' },
    {
      now: () => clock,
      run: (_c, a) => answer(a),
      // The first background lookup reads the old state and lands late.
      runAsync: async (_c, a) => {
        const seen = answer(a)
        await held
        return seen
      },
    },
  )
  assert.equal(r.available().ok, false)
  clock += 3000
  r.available()
  viewer = 'graphics=inline'
  assert.equal(r.recheck().ok, true)
  release()
  await new Promise((res) => setTimeout(res, 5))
  assert.equal(r.available().ok, true)
  done()
})

test('prime() looks up graphics and the cell without a blocking command', async () => {
  const sync: string[] = []
  const { r, done } = setup({ TMUX: '/tmp/x,1,0' }, { run: (_c, a) => (sync.push(a[0]!), null), runAsync: async (_c, a) => (a.includes('@viewer') ? 'graphics=file' : '9 20') })
  r.prime()
  await new Promise((res) => setTimeout(res, 5))
  assert.equal(r.available().ok, true)
  assert.deepEqual(r.cell(), { w: 9, h: 20 })
  assert.deepEqual(sync, [])
  done()
})

// A host can supply Unicode text for a Mermaid fence the renderer does not
// draw as an image.
type TextCall = { source: string; width: number; streaming: boolean }
function textHook(calls: TextCall[] = [], text = 'UNICODE') {
  return (c: TextCall) => {
    calls.push(c)
    return text
  }
}

test('mermaid text fallback: graphics off draws the host text, not the fence', () => {
  const calls: TextCall[] = []
  const { r, writes, done } = setup({ AR_TERM_RENDER_IMAGES: '0' }, { mermaidText: textHook(calls) })
  const out = r.transform(`x\n${FLOW}\ny`, { width: 80 })
  assert.equal(out, 'x\n\nUNICODE\n\ny')
  assert.deepEqual(calls, [{ source: 'graph TD\n A[Start] --> B[End]', width: 80, streaming: false }])
  assert.equal(writes.length, 0)
  done()
})

test('mermaid text fallback: a null answer leaves the fence, and svg fences never use it', () => {
  const { r, done } = setup({ AR_TERM_RENDER_IMAGES: '0' }, { mermaidText: () => null })
  assert.equal(r.transform(FLOW, { width: 80 }), FLOW)
  const calls: TextCall[] = []
  const t = setup({ AR_TERM_RENDER_IMAGES: '0' }, { mermaidText: textHook(calls) })
  assert.match(t.r.transform(fence('Box'), { width: 80 }), /\[figure: Box\]/)
  assert.equal(calls.length, 0)
  t.done()
  done()
})

test('mermaid text fallback: the host sees the width inside a list item and the streaming flag', () => {
  const calls: TextCall[] = []
  const { r, done } = setup({ AR_TERM_RENDER_IMAGES: '0' }, { mermaidText: textHook(calls) })
  const md = '- item\n\n  ```mermaid\n  graph TD\n   A-->B\n  ```'
  const out = r.transform(md, { width: 60, streaming: true })
  assert.equal(calls[0]!.width, 58)
  assert.equal(calls[0]!.streaming, true)
  assert.match(out, /^ {2}UNICODE$/m)
  done()
})

test('mermaid text fallback: /render off still draws the text for Mermaid only', () => {
  const calls: TextCall[] = []
  const { r, done } = setup({ AR_TERM_RENDER_IMAGES: '1' }, { mermaidText: textHook(calls) })
  r.enabled = false
  assert.equal(r.transform(`${FLOW}\n\n${fence('Box')}\n\n$$x^2$$`, { width: 80 }), `UNICODE\n\n${fence('Box')}\n\n$$x^2$$`)
  done()
})

test('mermaid text fallback: text shows while the image renders, then the image replaces it', opts, async () => {
  const w = when()
  const { r, writes, done } = setup({ AR_TERM_RENDER_IMAGES: '1' }, { onReady: w.ready, mermaidText: textHook(), mermaidTimeoutMs: 30_000 })
  assert.equal(r.transform(FLOW, { width: 80 }), 'UNICODE')
  await w.wait
  const out = r.transform(FLOW, { width: 80 })
  assert.ok(!out.includes('UNICODE'))
  assert.ok(rowsOf(out).length >= 2)
  assert.equal(writes.length, 1)
  r.forget()
  done()
})

test('mermaid text fallback: unsupported, unparseable, timed-out and refused diagrams get the text', opts, async () => {
  const layer = (p: string) => Array.from({ length: 20 }, (_v, i) => `${p}${i}`).join(' & ')
  const dense = '```mermaid\ngraph TD\n' + [`${layer('a')} --> ${layer('b')}`, `${layer('b')} --> ${layer('c')}`, `${layer('c')} --> ${layer('a')}`].join('\n') + '\n```'
  const cases: [string, string, Partial<Options>][] = [
    ['pie', '```mermaid\npie title Pets\n "Dogs" : 5\n```', {}],
    ['garbage', '```mermaid\nthis is not a diagram\n```', {}],
    ['timeout', FLOW, { mermaidTimeoutMs: 1 }],
    ['refused', dense, {}],
  ]
  for (const [name, md, extra] of cases) {
    const { r, writes, done } = setup({ AR_TERM_RENDER_IMAGES: '1' }, { mermaidText: textHook(), ...extra })
    r.transform(md, { width: 80 })
    await sleep(600)
    assert.equal(r.transform(md, { width: 80 }), 'UNICODE', name)
    assert.equal(writes.length, 0, name)
    r.forget()
    done()
  }
})

test('mermaid text fallback: the fourth figure in a message gets the text', opts, () => {
  const { r, done } = setup({ AR_TERM_RENDER_IMAGES: '1' }, { mermaidText: textHook() })
  const md = [fence('A'), fence('B'), fence('C'), FLOW].join('\n\n')
  assert.match(r.transform(md, { width: 80 }), /UNICODE$/)
  r.forget()
  done()
})
