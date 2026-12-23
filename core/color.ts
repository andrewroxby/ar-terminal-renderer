// Card color from a theme background escape such as "\x1b[48;2;40;44;52m".
// A light card would wash out the light strokes the model is told to draw,
// so anything bright falls back to the dark default.

export const DEFAULT_CARD = '#1e1e2e'

export function cardColor(bgAnsi: string | undefined): string {
  const m = bgAnsi ? /48;2;(\d+);(\d+);(\d+)/.exec(bgAnsi) : null
  if (!m) return DEFAULT_CARD
  const [r, g, b] = [Number(m[1]), Number(m[2]), Number(m[3])]
  if (r > 255 || g > 255 || b > 255) return DEFAULT_CARD
  const luma = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255
  if (luma > 0.35) return DEFAULT_CARD
  return '#' + [r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')
}

export const DEFAULT_MATH = '#d4d4d4'

// A theme color given as a palette number ("\x1b[38;5;117m") is whatever each
// terminal says it is, and one image cannot follow two terminals. Math then
// gets a card of its own, with ink to suit it.
export const MATH_CARD = '#1f1f28'
export const MATH_CARD_INK = '#dedede'

const indexed = (fgAnsi: string | undefined): boolean => /38;5;\d+/.test(fgAnsi ?? '')

export const mathCard = (fgAnsi: string | undefined): string | null => (indexed(fgAnsi) ? MATH_CARD : null)

// Otherwise math is drawn straight on the terminal background, so it takes the
// theme's text color as is, dark or light. Only an unparseable color falls back.
export function mathColor(fgAnsi: string | undefined): string {
  if (indexed(fgAnsi)) return MATH_CARD_INK
  const m = fgAnsi ? /38;2;(\d+);(\d+);(\d+)/.exec(fgAnsi) : null
  if (!m) return DEFAULT_MATH
  const [r, g, b] = [Number(m[1]), Number(m[2]), Number(m[3])]
  if (r > 255 || g > 255 || b > 255) return DEFAULT_MATH
  return '#' + [r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')
}
