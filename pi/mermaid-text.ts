// Unicode drawing of a Mermaid fence, for the diagrams arπ-render does not
// draw as an image. It calls lovely-mermaid the way Pi's own Mermaid
// transformer does (components/mermaid.js), so the output matches: a row per
// code span, themed like the transcript, hyperlinks only where the terminal
// has them.

import { render, toAnsi } from 'lovely-mermaid'

type Art = NonNullable<ReturnType<typeof render>>

export interface Theme {
  getFgAnsi(color: string): string
  fg(color: string, text: string): string
}

export interface TextOptions {
  width: number
  streaming: boolean
  theme: Theme | undefined
  hyperlinks: boolean
}

// One diagram row as inline code, so Markdown keeps its spacing. The
// delimiter is longer than any backtick run in the row, and a row that
// starts or ends with a backtick is padded. A blank row gets a no-break
// space, because an empty code span has no height.
function codeSpan(line: string): string {
  const content = line || '\u00a0'
  const longest = Math.max(0, ...Array.from(content.matchAll(/`+/g), (m) => m[0].length))
  const fence = '`'.repeat(longest + 1)
  const pad = content.startsWith('`') || content.endsWith('`') ? ' ' : ''
  return `${fence}${pad}${content}${pad}${fence}`
}

function themedLines(art: Art, theme: Theme, hyperlinks: boolean): string[] {
  const fg = (color: string): string => theme.getFgAnsi(color).slice(2, -1)
  // Only the text is a link, not the whole box.
  const styled = art.styled.map((row) =>
    row.map((span) => {
      if (span.href === undefined || (hyperlinks && span.role === 'text')) return span
      const { href: _href, ...unlinked } = span
      return unlinked
    }),
  )
  return toAnsi(
    { ...art, styled },
    { border: fg('borderMuted'), text: fg('text'), edge: fg('accent'), edgeLabel: fg('text'), title: `1;${fg('accent')}` },
  )
}

// The fence replaced by its drawing. Null when the source is not a diagram
// lovely-mermaid knows or the drawing is wider than `width`, which leaves the
// fence as written. A finished message whose diagram carries warnings keeps
// the fence and gets the first warning under it.
export function mermaidText(source: string, o: TextOptions): string | null {
  const art = render(source)
  if (!art || art.width > o.width) return null
  if (!o.streaming && art.warnings.length > 0) {
    const more = art.warnings.length > 1 ? ` (+${art.warnings.length - 1} more)` : ''
    const warning = `Mermaid diagram not rendered: ${art.warnings[0]}${more}`
    return `\`\`\`mermaid\n${source}\n\`\`\`\n${codeSpan(o.theme ? o.theme.fg('warning', warning) : warning)}  `
  }
  const lines = o.theme ? themedLines(art, o.theme, o.hyperlinks) : art.plain
  return lines.map(codeSpan).join('  \n')
}
