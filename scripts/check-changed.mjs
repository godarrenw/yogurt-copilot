#!/usr/bin/env node
import { createHash } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..')
const CACHE_PATH = resolve(ROOT, '.cache/check-changed.json')

function computeDigest() {
  const h = createHash('sha256')
  const list = execFileSync('git', ['status', '--porcelain'], { cwd: ROOT, encoding: 'utf8' })
  h.update(list)
  for (const line of list.split(/\r?\n/)) {
    const file = line.slice(3).trim()
    if (!file) continue
    const abs = resolve(ROOT, file)
    if (existsSync(abs)) {
      try {
        h.update(readFileSync(abs))
      } catch {
        // skip directories
      }
    }
  }
  return h.digest('hex')
}

function run(cmd, args) {
  console.log(`==> ${cmd} ${args.join(' ')}`)
  const res = spawnSync(cmd, args, { cwd: ROOT, stdio: 'inherit' })
  if (res.status !== 0) process.exit(res.status ?? 1)
}

const digest = computeDigest()
if (!process.argv.includes('--no-cache') && existsSync(CACHE_PATH)) {
  try {
    const cached = JSON.parse(readFileSync(CACHE_PATH, 'utf8'))
    if (cached.hash === digest && cached.passed) {
      console.log('PASS [cached] No changes since last passing preflight.')
      process.exit(0)
    }
  } catch {
    // ignore corrupt cache
  }
}

run('node', ['scripts/ratchets/run-all.mjs'])
run('pnpm', ['--filter', '@yogurt/app', 'typecheck'])

mkdirSync(resolve(ROOT, '.cache'), { recursive: true })
writeFileSync(CACHE_PATH, JSON.stringify({ hash: digest, passed: true }, null, 2))
console.log('PASS [check-changed]')
