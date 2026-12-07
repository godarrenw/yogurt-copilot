import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export function expandHome(path: string): string {
  if (path === '~') return homedir()
  return path.startsWith('~/') ? join(homedir(), path.slice(2)) : path
}

export function loadGlossary(path = '~/.config/meeting-copilot/lexicon.json') {
  const hotwords = new Set<string>()
  const replacements = new Map<string, string>()
  try {
    const file = JSON.parse(readFileSync(expandHome(path), 'utf8'))
    for (const entry of Array.isArray(file?.entries) ? file.entries : []) {
      if (!entry || entry.enabled === false || typeof entry.right !== 'string') continue
      const right = entry.right.trim()
      if (!right) continue
      hotwords.add(right)
      for (const value of Array.isArray(entry.wrong) ? entry.wrong : [entry.wrong]) {
        const wrong = typeof value === 'string' ? value.trim() : ''
        if (wrong && !replacements.has(wrong)) replacements.set(wrong, right)
      }
    }
  } catch {
    // The glossary is optional. Transcription also works without a readable lexicon.
  }
  // Protect existing canonical spellings. Match the longest literal once, so corrections never cascade.
  for (const right of hotwords) replacements.set(right, right)
  const terms = [...replacements.keys()].sort((a, b) => b.length - a.length)
  const pattern = terms.length ? new RegExp(terms.map(s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'gu') : undefined
  return {
    hotwords: [...hotwords],
    applyCorrections: (text: string) => pattern ? text.replace(pattern, match => replacements.get(match)!) : text,
  }
}
