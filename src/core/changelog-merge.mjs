// #365 Every card adds a line at the top of the same CHANGELOG list, so Git reports a conflict between any two of them
// although neither side contradicts the other. This is the one conflict the kernel settles by itself, and only when
// both sides did nothing but add whole list entries at the same spot. Anything else stays a conflict for a person.
export const CHANGELOG_MARKER_SIZE = 40

export const isChangelogPath = path => /(?:^|\/)CHANGELOG\.md$/.test(String(path || ''))

const marker = ch => new RegExp(`^\\${ch}{${CHANGELOG_MARKER_SIZE}}(?: .*)?\\r?\\n?$`)
const OPEN = marker('<')
const BASE = marker('|')
const SPLIT = marker('=')
const CLOSE = marker('>')

// Whole entries only: "- text" with its indented continuation lines. A heading, a paragraph, a blank line or a
// continuation without its first line means the side did more than add entries.
function readEntries(lines) {
  const entries = []
  for (const line of lines) {
    if (/^[-*] \S/.test(line)) entries.push(line)
    else if (/^[ \t]+\S/.test(line) && entries.length) entries[entries.length - 1] += line
    else return null
  }
  return entries.length ? entries : null
}

const titleOf = entry => entry.match(/^[-*] (\*\*.+?\*\*)/)?.[1] ?? entry.split('\n')[0].trimEnd()

/**
 * Settle the conflicts of one CHANGELOG.md. `text` is the output of
 * `git merge-file -p --diff3 --marker-size=40 <base branch> <merge base> <card branch>`.
 * Returns `{ text, fromBranch, fromBase }` (how many entries each side added), or null when it is a real conflict.
 * The card's entries come first: it lands last, and the list is newest first.
 */
export function mergeChangelogEntries(text) {
  const out = []
  let fromBranch = 0
  let fromBase = 0
  let side = null
  let hunk = null
  for (const line of String(text).split(/(?<=\n)/)) {
    if (OPEN.test(line)) {
      if (hunk) return null
      hunk = { onBase: [], before: [], onBranch: [] }
      side = hunk.onBase
    } else if (!hunk) out.push(line)
    else if (BASE.test(line)) side = hunk.before
    else if (SPLIT.test(line)) side = hunk.onBranch
    else if (!CLOSE.test(line)) side.push(line)
    else {
      const onBase = readEntries(hunk.onBase)
      const onBranch = readEntries(hunk.onBranch)
      if (hunk.before.length || !onBase || !onBranch) return null
      const added = new Map(onBranch.map(entry => [titleOf(entry), entry.trimEnd()]))
      const others = onBase.filter(entry => added.get(titleOf(entry)) !== entry.trimEnd())
      // The same entry worded differently on both sides: somebody has to pick one.
      if (others.some(entry => added.has(titleOf(entry)))) return null
      out.push(...onBranch, ...others)
      fromBranch += onBranch.length
      fromBase += others.length
      hunk = null
    }
  }
  return hunk ? null : { text: out.join(''), fromBranch, fromBase }
}
