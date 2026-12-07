import type { SpawnOptions } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { createFeishuDocSync } from '../src/main/feishuDocSync'

// Launch the same fixture through Node on every platform, including Windows without shebang support.
vi.mock('node:child_process', async (load) => {
  const { spawn } = await load<typeof import('node:child_process')>()
  return { spawn: (file: string, args: string[], options: SpawnOptions) => spawn(process.execPath, [file, ...args], options) }
})

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

it('coalesces requests, keeps human edits, and reopens the same document after restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'yogurt-feishu-'))
  dirs.push(dir)
  const executable = join(dir, 'cli.cjs')
  const body = join(dir, 'body')
  const log = join(dir, 'calls')
  writeFileSync(executable, `
    const { appendFileSync, readFileSync, writeFileSync } = require('node:fs')
    const { join } = require('node:path')
    const [service, command, ...args] = process.argv.slice(2)
    const value = flag => args[args.indexOf(flag) + 1]
    const body = join(__dirname, 'body')
    if (service !== 'docs' || value('--as') !== 'user') process.exit(1)
    appendFileSync(join(__dirname, 'calls'), command + '\\n')
    let data
    if (command === '+create') {
      const xml = readFileSync(0, 'utf8').replace('<p><b>', '<p id="managed"><b>')
      writeFileSync(body, xml)
      data = { document: { url: 'https://example.feishu.cn/docx/xyz' } }
    } else if (command === '+fetch') {
      data = { document: { revision_id: 10, content: readFileSync(body, 'utf8') } }
    } else if (command === '+update') {
      if (value('--block-id') !== 'managed' || value('--revision-id') !== '10' || value('--command') !== 'block_replace') process.exit(1)
      const replacement = readFileSync(0, 'utf8').replace('<p>', '<p id="new-block">')
      writeFileSync(body, readFileSync(body, 'utf8').replace(/<p id="managed">[\\s\\S]*?<\\/p>/, () => replacement))
      data = { result: 'success' }
    }
    console.log(JSON.stringify({ ok: true, data }))
  `)
  let ai = '初始纪要'
  const options = { cliPath: () => executable, indexFile: join(dir, 'index.json'), snapshot: () => ({ title: '研发 <评审>', ai }), changed: () => {} }
  const docs = createFeishuDocSync(options)
  const [first, second] = await Promise.all([docs.create('m'), docs.create('m')])
  expect(first.url).toBe(second.url)
  const initial = readFileSync(body, 'utf8')
  expect(initial).toContain('研发 &lt;评审&gt;')
  writeFileSync(body, initial.replace('<p></p>', '<p id="a">张三 &amp; 李四</p><p id="empty"/>') + '<p id="b">会后补充</p>')

  ai = '新纪要\n2 < 3'
  const [synced] = await Promise.all([docs.sync('m'), docs.sync('m')])
  expect(synced.humanNotes).toBe('张三 & 李四\n会后补充')
  expect(readFileSync(body, 'utf8')).toContain('新纪要<br/>2 &lt; 3')
  expect(readFileSync(log, 'utf8').trim().split('\n')).toEqual(['+create', '+fetch', '+update'])
  docs.dispose()

  const reopened = createFeishuDocSync(options)
  expect((await reopened.create('m')).url).toBe(first.url)
  await reopened.sync('m')
  expect(readFileSync(log, 'utf8').trim().split('\n')).toEqual(['+create', '+fetch', '+update', '+fetch'])
  const edited = readFileSync(body, 'utf8').replace('智能纪要（自动更新）', '改为人工记录')
  writeFileSync(body, edited)
  await expect(reopened.sync('m')).rejects.toThrow('无法定位')
  expect(readFileSync(body, 'utf8')).toBe(edited)
  expect(reopened.get('m')?.error).toContain('无法定位')
  reopened.dispose()
})
