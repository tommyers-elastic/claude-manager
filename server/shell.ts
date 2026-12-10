// Helpers for text that ends up typed into a terminal. Kept dependency-free so
// providers, the launcher and the store can all use them without import cycles.

export function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`
}

// No control characters at all: the command is typed into a terminal, where
// the line editor acts on them even inside quotes (^U kills the line, ^O
// accepts it, Tab completes).
export const SAFE_PATH = /^\/[^\x00-\x1f\x7f]*$/
