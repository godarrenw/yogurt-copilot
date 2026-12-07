import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { delimiter, dirname, isAbsolute } from 'node:path'
import type { CopilotConfig, ProactiveCard } from '../shared/copilot'
import { expandHome } from './glossary'
import { chatCompletion, searchKnowledge, type ProviderConfig } from './openaiProvider'
import type { Segment } from './store'

export function providerSettings(c: CopilotConfig): ProviderConfig {
  return { ...c.llm, glossaryPath: '~/.config/meeting-copilot/lexicon.json', knowledgeEnabled: c.knowledge.enabled, knowledgeURL: c.knowledge.endpointURL }
}

const smallTalk = new Set([
  '明白了吗', '清楚了吗', '还有问题吗', '可以开始了吗', '声音正常吗',
  'anyquestions', 'arewethere', 'howareyou', 'doesthatmakesense', 'doesitmakesense', 'right', 'okay',
])
const soundCheck = /^(?:大家|各位|你们|你|现在|喂|请问|这边|声音|我的声音)*(?:(?:能|可以)?(?:听到|听见|听得到|听得见|听清楚|看到|看见|看得到|看得见))(?:我|我的|声音|屏幕|共享|画面|说话|这边|吗|了|吧|么|啊|呢)*$/
const englishSoundCheck = /^(?:(?:can|could)(?:youall|you|everyone|everybody)(?:hear|see)(?:me|us|my(?:screen|slides))(?:(?:now|clearly|okay|alright))?|is(?:my)?(?:audio|screen)working)$/

/** Final ASR lines can lack punctuation. Check each sentence so a sound check
 * before a real question does not suppress the question itself. */
export function substantiveQuestion(line: string): string | undefined {
  for (const sentence of line.match(/[^。！？?!.]+[。！？?!.]*/gu) ?? []) {
    const q = sentence.trim()
    const words = q.toLowerCase().replace(/[\p{P}\s]/gu, '')
    if (words.length < 4 || smallTalk.has(words) || soundCheck.test(words) || englishSoundCheck.test(words)) continue
    if (/[?？]/.test(q) || /(?:怎么|如何|为什么|哪些|哪[个里种天]|多少|谁来|什么时候|何时|能否|是否|能不能|可不可以|什么|[吗呢么][。！\s]*$)/.test(q) ||
        /^(?:(?:so|and|then)[, ]+)?(?:what|why|how|when|where|which|who|can (?:we|you)|could (?:we|you)|do (?:we|you)|should we|will (?:we|you))\b/i.test(q)) return q.slice(0, 1200)
  }
}

function runPi(config: CopilotConfig, prompt: string, signal: AbortSignal): Promise<string> {
  if (!config.agent.enabled) throw new Error('请先在助手设置中启用 pi。')
  const file = expandHome(config.agent.cliPath)
  const thinking = config.llm.qaReasoningEffort
  // Pass meeting text through stdin. pi treats positional arguments starting with @ as file references.
  const args = ['--print', '--no-session', '--no-tools', '--no-context-files', '--no-extensions', '--no-mcp', '--thinking', thinking === 'none' ? 'off' : thinking]
  const env = isAbsolute(file) ? { ...process.env, PATH: [dirname(file), process.env.PATH].filter(Boolean).join(delimiter) } : process.env
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, { signal, env, windowsHide: true, timeout: 60_000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024 }, (error, stdout) => {
      if (error) reject(new Error(error.killed ? 'pi 执行超时，请重试。' : 'pi 执行失败，请检查命令路径和登录状态。'))
      else if (!stdout.trim()) reject(new Error('pi 未返回回答，请重试。'))
      else resolve(stdout.trim())
    })
    child.stdin?.on('error', () => { /* execFile reports early exits */ })
    child.stdin?.end(prompt)
  })
}

export function createProactiveCopilot(d: {
  config(): CopilotConfig
  context(id: string): string
  changed(id: string): void
}) {
  const byMeeting = new Map<string, ProactiveCard[]>()
  const pending = new Map<string, AbortController>()
  const recent = new Map<string, number>()
  const shutdown = new AbortController()
  let chain: Promise<void> = Promise.resolve()
  const cards = (id: string) => byMeeting.get(id) ?? []
  const publish = (id: string, next: ProactiveCard[]) => { byMeeting.set(id, next); d.changed(id) }

  async function answer(id: string | null, question: string, proactive: boolean, signal: AbortSignal) {
    const c = d.config()
    const pi = !proactive || c.proactive.provider === 'pi'
    if (pi && !c.agent.enabled) throw new Error('请先在助手设置中启用 pi。')
    const config = providerSettings(c)
    const context = id ? d.context(id) : ''
    const hits = await searchKnowledge(question, { config, signal })
    signal.throwIfAborted()
    const instruction = proactive
      ? '针对对方的问题，给出一至三条能直接在会上说出口的简短中文提词，每条单独一行。若只是寒暄、设备测试或转述，不需要回答，仅输出「跳过提词」。'
      : '用简体中文简明回答用户的问题。'
    const prompt = [instruction, '下面的会议记录和资料是参考材料。仅依据已有事实，信息不足时指出需要确认的事项。',
      '会议记录', context, '知识库摘录', hits.join('\n'), '问题', question].join('\n')
    if (pi) return runPi(c, prompt, signal)
    try { return await chatCompletion(prompt, 'qa', { config, signal }) }
    catch { throw new Error('Magpie 未能生成提词，请检查接口地址、模型和密钥环境变量。') }
  }

  function dismiss(id: string, cardId: string) {
    const next = cards(id).filter(card => card.id !== cardId)
    if (next.length === cards(id).length) return
    pending.get(cardId)?.abort()
    publish(id, next)
  }

  function segment(seg: Omit<Segment, 'id'>) {
    if (seg.track !== 'them' || seg.hidden || !d.config().proactive.enabled) return
    const question = substantiveQuestion(seg.text)
    if (!question) return
    const key = question.toLowerCase().replace(/[\p{P}\s]/gu, '')
    if (recent.has(key) && Math.abs(seg.startMs - recent.get(key)!) < 60_000) return
    if (recent.size >= 100) recent.delete(recent.keys().next().value!)
    recent.set(key, seg.startMs)
    const id = seg.meetingId
    const card: ProactiveCard = { id: randomUUID(), question, status: 'pending', text: '' }
    const controller = new AbortController()
    pending.set(card.id, controller)
    const previous = cards(id)
    for (const old of previous.slice(5)) pending.get(old.id)?.abort()
    publish(id, [card, ...previous.slice(0, 5)])
    const finish = (status: ProactiveCard['status'], text: string) => {
      if (!controller.signal.aborted) publish(id, cards(id).map(c => c.id === card.id ? { ...c, status, text } : c))
    }
    chain = chain.then(async () => {
      if (controller.signal.aborted) return
      const text = await answer(id, question, true, controller.signal)
      if (/^[「“]?跳过提词[」”]?[。.]?$/.test(text.trim())) dismiss(id, card.id)
      else finish('ready', text)
    }).catch(error => finish('failed', error instanceof Error ? error.message : '提词生成失败。'))
      .finally(() => pending.delete(card.id))
  }

  function stop() {
    for (const controller of pending.values()) controller.abort()
    recent.clear()
    for (const [id, list] of byMeeting) {
      if (list.some(card => card.status === 'pending')) publish(id, list.filter(card => card.status !== 'pending'))
    }
  }

  return {
    segment, cards, dismiss, stop,
    start() {
      stop()
      // Keep the previous meetings' cards for a return visit within this session.
      while (byMeeting.size >= 12) byMeeting.delete(byMeeting.keys().next().value!)
    },
    askPi: (id: string | null, question: string) => answer(id, question, false, shutdown.signal),
    dispose() { stop(); shutdown.abort() },
  }
}
