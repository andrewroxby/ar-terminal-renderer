// arπ-render, the Pi adapter for ar-term-render: draws SVG, PNG, Mermaid and
// display math in assistant messages through registerMarkdownTransformer.
// adapter.ts holds the wiring; this entry point only supplies Pi's cell-size
// fallback.

import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { getCapabilities, getCellDimensions } from '@earendil-works/pi-tui'
import { install } from './adapter.ts'

export default function render(pi: ExtensionAPI): void {
  install(pi, {
    cellFallback: () => {
      try {
        const c = getCellDimensions()
        return { w: c.widthPx, h: c.heightPx }
      } catch {
        return undefined
      }
    },
    hyperlinks: () => {
      try {
        return getCapabilities().hyperlinks
      } catch {
        return false
      }
    },
  })
}
