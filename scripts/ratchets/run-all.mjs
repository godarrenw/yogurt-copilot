#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..')
const MAX_LINES = 450
const VAGUE = new Set(['utils.ts', 'utils.tsx', 'helpers.ts', 'helpers.tsx', 'common.ts', 'misc.ts'])
const SECRET_PATTERNS = [
  ['personal-home-path', /\/Users\/[A-Za-z0-9._-]+\//],
  ['api-key-literal', /\b(sk-[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{30,})\b/],
]

function changedFiles() {
  const diff = execFileSync('git', ['diff', '--name-only', 'HEAD'], { cwd: ROOT, encoding: 'utf8' })
  const untracked = execFileSync('git', ['ls-files', '--others', '--exclude-standard'], { cwd: ROOT, encoding: 'utf8' })
  const set = new Set(
    [...diff.split(/\r?\n/), ...untracked.split(/\r?\n/)]
      .map(s => s.trim())
      .filter(Boolean)
      .filter(p => p.startsWith('app/src/') || p.startsWith('scripts/'))
  )
  return [...set].sort()
}

const files = changedFiles()
const failures = []

for (const rel of files) {
  const abs = resolve(ROOT, rel)
  if (!existsSync(abs)) continue
  const name = basename(rel).toLowerCase()
  if (VAGUE.has(name)) {
    failures.push(`vague-filename: ${rel}`)
  }
  const content = readFileSync(abs, 'utf8')
  const lines = content.split(/\r?\n/).length
  if ((rel.endsWith('.ts') || rel.endsWith('.tsx')) && lines > MAX_LINES) {
    // Only enforce ceiling on files created in our fork (not upstream pre-existing large files)
    let isTrackedUpstream = false
    try {
      execFileSync('git', ['cat-file', '-e', `HEAD:${rel}`], { cwd: ROOT, stdio: 'ignore' })
      isTrackedUpstream = true
    } catch {
      isTrackedUpstream = false
    }
    if (!isTrackedUpstream) {
      failures.push(`max-lines: ${rel} has ${lines} lines (limit ${MAX_LINES})`)
    }
  }
  if (rel.endsWith('.ts') || rel.endsWith('.tsx') || rel.endsWith('.mjs')) {
    const split = content.split(/\r?\n/)
    split.forEach((line, idx) => {
      for (const [label, re] of SECRET_PATTERNS) {
        if (re.test(line)) {
          failures.push(`${label}: ${rel}:${idx + 1}`)
        }
      }
    })
  }
}

if (failures.length) {
  console.error('FAIL [ratchets]:\n' + failures.map(f => `  - ${f}`).join('\n'))
  process.exit(1)
}
console.log(`PASS [ratchets] Checked ${files.length} changed/added file(s).`)
