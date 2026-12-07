import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, isAbsolute, join } from 'node:path'

type DocState = { url: string; humanNotes: string; error?: string }
type CliResponse = {
  ok?: boolean
  error?: { message?: string }
  data?: { document?: { url?: string; document_id?: string; revision_id?: number; content?: string }; result?: string }
}

const AI_LABEL = '智能纪要（自动更新）'
const NOTES_LABEL = '人工笔记'
const escapeXml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const aiText = (s: string) => s.trim().replace(/\r\n?/g, '\n') || '等待会议内容'
const aiBlock = (s: string) => `<p><b>${AI_LABEL}</b><br/>${escapeXml(s).replace(/\n/g, '<br/>')}</p>`

function plainText(xml: string) {
  return xml.replace(/<br\b[^>]*>|<\/(?:p|li|h[1-9]|tr|checkbox)>/gi, '\n').replace(/<[^>]*>/g, '')
    .replace(/&(amp|lt|gt|quot|apos|#\d+|#x[\da-f]+);/gi, (original, entity: string) => {
      const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
      if (entity in named) return named[entity]
      const n = entity.startsWith('#x') ? parseInt(entity.slice(2), 16) : Number(entity.slice(1))
      return Number.isInteger(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : original
    }).trim()
}

/** One individually addressable, marked paragraph belongs to Yogurt. New paragraphs anywhere else are people's notes. */
function readBody(xml: string) {
  const paragraphs = [...xml.matchAll(/<p\b([^>]*?)(?<!\/)>([\s\S]*?)<\/p>/gi)]
  const marked = paragraphs.filter(match => plainText(match[2]).split('\n', 1)[0] === AI_LABEL)
  const target = marked[0]
  const blockId = target && /\s(?:block-id|block_id|id)=["']([\w-]+)["']/i.exec(target[1])?.[1]
  if (marked.length !== 1 || !blockId) throw new Error('无法定位唯一的智能纪要段落，请在飞书中检查该段落。')
  const rest = xml.slice(0, target.index) + xml.slice(target.index! + target[0].length)
  const humanNotes = plainText(rest.replace(/<title\b[^>]*>[\s\S]*?<\/title>/i, '')
    .replace(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi, (heading, body: string) => plainText(body) === NOTES_LABEL ? '' : heading))
  return { blockId, humanNotes, ai: plainText(target[2]).slice(AI_LABEL.length).trim() }
}

async function runCli(configured: string, args: string[], signal: AbortSignal, content?: string): Promise<NonNullable<CliResponse['data']>> {
  const file = configured.startsWith('~/') ? join(homedir(), configured.slice(2)) : configured || 'lark-cli'
  // npm installs an env-node launcher next to node. A desktop launcher can have a much shorter PATH than the terminal.
  const env = isAbsolute(file) ? { ...process.env, PATH: [dirname(file), process.env.PATH].filter(Boolean).join(delimiter) } : process.env
  return new Promise((resolve, reject) => {
    const group = process.platform !== 'win32'
    const child = spawn(file, ['docs', ...args, '--as', 'user'], { env, windowsHide: true, detached: group })
    const chunks: Buffer[] = []
    let size = 0
    const stop = (message: string) => {
      if (group && child.pid) {
        try { process.kill(-child.pid, 'SIGKILL') } catch { /* already stopped */ }
      } else child.kill('SIGKILL')
      reject(new Error(message))
    }
    const timer = setTimeout(() => stop('飞书命令执行超过 15 秒，请检查网络或登录状态。'), 15_000)
    const abort = () => stop('飞书同步已停止。')
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size <= 8 * 1024 * 1024) chunks.push(chunk)
      else stop('飞书文档过大，无法读取。')
    })
    child.stderr.resume()
    child.stdin.on('error', () => { /* early CLI exit is reported on close */ })
    child.stdin.end(content)
    child.on('error', () => reject(new Error('无法启动飞书命令，请检查命令行工具路径。')))
    child.on('close', (code) => {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      let response: CliResponse | undefined
      try { response = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { /* handled below */ }
      if (code !== 0 || !response?.ok || !response.data) {
        reject(new Error(response?.error?.message ? `飞书操作失败：${response.error.message}` : '飞书操作失败，请检查工具路径、登录状态和文档权限。'))
      } else resolve(response.data)
    })
  })
}

const isDocUrl = (url: unknown): url is string => typeof url === 'string' && /^https:\/\/[\w.-]+\/(?:docx|wiki)\/[\w-]+(?:[/?#].*)?$/.test(url)

export function createFeishuDocSync(d: {
  cliPath: () => string
  indexFile: string
  snapshot: (id: string) => { title: string; ai: string }
  changed: (id: string) => void
}) {
  const docs = new Map<string, DocState>()
  const controller = new AbortController()
  const timers = new Map<string, { first: number; timer: NodeJS.Timeout }>()
  const queued = new Map<string, Promise<DocState>>()
  let running: Promise<unknown> = Promise.resolve()
  let indexError = false
  let unsaved = false
  try {
    const index = JSON.parse(readFileSync(d.indexFile, 'utf8'))
    if (!index || typeof index !== 'object' || Array.isArray(index)) throw new Error()
    for (const [id, url] of Object.entries(index)) {
      if (!isDocUrl(url)) throw new Error()
      docs.set(id, { url, humanNotes: '' })
    }
  } catch (err) { indexError = (err as NodeJS.ErrnoException).code !== 'ENOENT' }

  function persist() {
    if (!unsaved) return
    const tmp = `${d.indexFile}.${randomUUID()}.tmp`
    try {
      writeFileSync(tmp, JSON.stringify(Object.fromEntries([...docs].map(([id, doc]) => [id, doc.url]))), { mode: 0o600 })
      renameSync(tmp, d.indexFile)
      unsaved = false
    } finally { rmSync(tmp, { force: true }) }
  }

  const cli = (args: string[], content?: string) => runCli(d.cliPath(), args, controller.signal, content)
  function serial(id: string, work: () => Promise<DocState>) {
    const result = running.then(async () => {
      if (controller.signal.aborted) throw new Error('飞书同步已停止。')
      if (indexError) throw new Error('无法读取本地飞书文档关联记录。')
      try { persist(); return await work() } catch (err) {
        const doc = docs.get(id)
        if (doc) docs.set(id, { ...doc, error: (err as Error).message })
        if (!controller.signal.aborted) d.changed(id)
        throw err
      }
    })
    running = result.catch(() => {})
    return result
  }

  const create = (id: string) => serial(id, async () => {
    const existing = docs.get(id)
    if (existing) return existing
    const { title, ai } = d.snapshot(id)
    mkdirSync(dirname(d.indexFile), { recursive: true })
    const xml = `<title>${escapeXml(title || '会议记录')}</title><h1>${NOTES_LABEL}</h1><p></p>${aiBlock(aiText(ai))}`
    const { document } = await cli(['+create', '--doc-format', 'xml', '--content', '-'], xml)
    const url = document?.url ?? (document?.document_id ? `https://feishu.cn/docx/${document.document_id}` : undefined)
    if (!isDocUrl(url)) throw new Error('飞书未返回有效的文档链接。')
    const doc = { url, humanNotes: '' }
    docs.set(id, doc)
    unsaved = true
    persist()
    d.changed(id)
    return doc
  })

  function clearTimer(id: string) {
    clearTimeout(timers.get(id)?.timer)
    timers.delete(id)
  }
  function sync(id: string): Promise<DocState> {
    clearTimer(id)
    const pending = queued.get(id)
    if (pending) return pending
    const result = serial(id, async () => {
      queued.delete(id) // at most one further sync can wait while this CLI is in flight
      const previous = docs.get(id)
      if (!previous) throw new Error('请先创建飞书文档。')
      const { document } = await cli(['+fetch', '--doc', previous.url, '--doc-format', 'xml', '--detail', 'with-ids'])
      if (typeof document?.content !== 'string') throw new Error('无法读取飞书文档内容。')
      const fetched = readBody(document.content)
      const doc = { url: previous.url, humanNotes: fetched.humanNotes }
      docs.set(id, doc)
      const ai = aiText(d.snapshot(id).ai)
      if (ai !== fetched.ai) {
        if (!Number.isInteger(document.revision_id)) throw new Error('无法确认飞书文档版本，请重新同步。')
        const update = await cli(['+update', '--doc', doc.url, '--command', 'block_replace', '--block-id', fetched.blockId,
          '--revision-id', String(document.revision_id), '--doc-format', 'xml', '--content', '-'], aiBlock(ai))
        if (update.result !== 'success') throw new Error('飞书未完成智能纪要更新，请重新同步。')
      }
      if (previous.error || previous.humanNotes !== doc.humanNotes) d.changed(id)
      return doc
    })
    queued.set(id, result)
    const cleanup = () => { if (queued.get(id) === result) queued.delete(id) }
    void result.then(cleanup, cleanup)
    return result
  }

  return {
    get: (id: string) => docs.get(id) ?? null,
    create, sync,
    schedule(id: string) {
      if (!docs.has(id) || controller.signal.aborted) return
      const first = timers.get(id)?.first ?? Date.now()
      clearTimer(id)
      const delay = Math.max(0, Math.min(1500, first + 8000 - Date.now()))
      const timer = setTimeout(() => { void sync(id).catch(() => {}) }, delay)
      timer.unref()
      timers.set(id, { first, timer })
    },
    dispose() {
      controller.abort()
      for (const id of timers.keys()) clearTimer(id)
    },
  }
}
