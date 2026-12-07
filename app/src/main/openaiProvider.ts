import { readFileSync } from 'node:fs'
import http from 'node:http'
import type { CopilotConfig, CopilotTestResult } from '../shared/copilot'
import { validateLlm } from './copilotConfig'
import { expandHome, loadGlossary } from './glossary'

type Effort = 'none' | 'low' | 'medium' | 'high'
type Role = 'summary' | 'qa'

const flash = 'google/models/gemini-flash-latest'
const defaults = {
  baseURL: 'http://127.0.0.1:3425/v1', apiKeyEnv: 'MEETING_COPILOT_API_KEY',
  asrModel: flash, summaryModel: flash, qaModel: flash, fallbackModel: '',
  summaryReasoningEffort: 'low' as Effort, qaReasoningEffort: 'medium' as Effort,
  glossaryPath: '~/.config/meeting-copilot/lexicon.json',
  knowledgeEnabled: false, knowledgeURL: 'http://127.0.0.1:8460/search',
  roomMode: false,
}
export type ProviderConfig = typeof defaults & { apiKey?: string }
type RequestOptions = { config?: ProviderConfig; signal?: AbortSignal }

export function providerSettings(c: CopilotConfig, glossaryPath = defaults.glossaryPath): ProviderConfig {
  return { ...c.llm, roomMode: c.roomMode, glossaryPath, knowledgeEnabled: c.knowledge.enabled, knowledgeURL: c.knowledge.endpointURL }
}

// ASR and notes keep this reference for the lifetime of an enabled provider.
const liveProvider: ProviderConfig = { ...defaults }
export function updateProviderSettings(config: CopilotConfig) {
  Object.assign(liveProvider, providerSettings(config, liveProvider.glossaryPath))
}

const stringOr = (value: unknown, fallback: string): string => typeof value === 'string' && value.trim() ? value.trim() : fallback
const effort = (value: unknown, fallback: Effort): Effort =>
  value === 'none' || value === 'low' || value === 'medium' || value === 'high' ? value : fallback

/** A readable config opts the main process in. Missing or invalid files leave Yogurt on its local engines. */
export function readProviderConfig(path?: string): ProviderConfig | undefined {
  try {
    const config = JSON.parse(readFileSync(expandHome(path ?? '~/.config/meeting-copilot/config.json'), 'utf8'))
    if (!config || typeof config !== 'object' || Array.isArray(config)) return undefined
    const llm = config.llm ?? {}
    const summaryModel = stringOr(llm.summaryModel, defaults.summaryModel)
    const provider = {
      baseURL: stringOr(llm.baseURL, defaults.baseURL).replace(/\/+$/, ''),
      apiKey: stringOr(llm.apiKey, '') || undefined,
      apiKeyEnv: typeof llm.apiKeyEnv === 'string' ? llm.apiKeyEnv.trim() : defaults.apiKeyEnv,
      asrModel: stringOr(llm.asrModel, defaults.asrModel), summaryModel,
      qaModel: stringOr(llm.qaModel, summaryModel), fallbackModel: stringOr(llm.fallbackModel, ''),
      summaryReasoningEffort: effort(llm.summaryReasoningEffort, defaults.summaryReasoningEffort),
      qaReasoningEffort: effort(llm.qaReasoningEffort, defaults.qaReasoningEffort),
      glossaryPath: stringOr(config.glossary?.path, defaults.glossaryPath),
      knowledgeEnabled: config.knowledge?.enabled === true,
      knowledgeURL: stringOr(config.knowledge?.endpointURL, defaults.knowledgeURL),
      roomMode: config.roomMode === true,
    }
    return path === undefined ? Object.assign(liveProvider, provider) : provider
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('Could not read Meeting Copilot config. Using Yogurt local models.')
    return undefined
  }
}

const currentConfig = () => readProviderConfig() ?? defaults
const apiKey = (config: ProviderConfig) => config.apiKey?.trim() || process.env[config.apiKeyEnv]

async function requestLocalHTTP(url: string, timeoutMs: number, signal?: AbortSignal, body?: object, apiKey?: string) {
  const parsed = new URL(url)
  const payload = body ? JSON.stringify(body) : undefined
  return new Promise<any>((resolve, reject) => {
    const req = http.request({
      hostname: parsed.hostname,
      port: parsed.port || 80,
      path: `${parsed.pathname}${parsed.search}`,
      method: body ? 'POST' : 'GET',
      headers: {
        ...(payload && { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }),
        ...(apiKey && { Authorization: `Bearer ${apiKey}` }),
      },
      timeout: timeoutMs,
    }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
          reject(new Error(`Meeting Copilot endpoint returned HTTP ${res.statusCode ?? 0}: ${text.slice(0, 200)}`))
          return
        }
        try { resolve(JSON.parse(text)) } catch (e) { reject(e) }
      })
    })
    req.on('timeout', () => req.destroy(new Error(`Request timed out after ${timeoutMs}ms`)))
    req.on('error', reject)
    const onAbort = () => req.destroy(signal?.reason instanceof Error ? signal.reason : new Error('Aborted'))
    if (signal?.aborted) { onAbort(); return }
    signal?.addEventListener('abort', onAbort, { once: true })
    req.on('close', () => signal?.removeEventListener('abort', onAbort))
    if (payload) req.write(payload)
    req.end()
  })
}

async function request(url: string, timeoutMs: number, signal?: AbortSignal, body?: object, apiKey?: string) {
  const parsed = new URL(url)
  if (!process.env.VITEST && parsed.protocol === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')) {
    return requestLocalHTTP(url, timeoutMs, signal, body, apiKey)
  }
  const timeout = AbortSignal.timeout(timeoutMs)
  const response = await fetch(url, {
    method: body ? 'POST' : 'GET', redirect: 'error',
    headers: { ...(body && { 'Content-Type': 'application/json' }), ...(apiKey && { Authorization: `Bearer ${apiKey}` }) },
    body: body && JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  })
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error(`Meeting Copilot endpoint returned HTTP ${response.status}`)
  }
  return response.json()
}

export async function discoverModels({ config = currentConfig(), signal }: RequestOptions = {}): Promise<string[]> {
  const result = await request(`${config.baseURL}/models`, 10_000, signal, undefined, apiKey(config))
  if (!Array.isArray(result?.data)) throw new Error('Invalid model list')
  const ids = new Set<string>()
  for (const model of result.data) if (typeof model?.id === 'string' && model.id.trim()) ids.add(model.id)
  return [...ids].sort()
}

export async function testConnection(llm: unknown): Promise<CopilotTestResult> {
  const start = performance.now()
  const latency = () => Math.round(performance.now() - start)
  try {
    const models = await discoverModels({ config: { ...defaults, ...validateLlm(llm) } })
    return { ok: true, latencyMs: latency(), message: `连接成功，接口返回了 ${models.length} 个模型。` }
  } catch {
    return { ok: false, latencyMs: latency(), message: '连接测试失败，请检查接口地址、密钥和模型设置。' }
  }
}

async function completion(config: ProviderConfig, body: object, signal: AbortSignal | undefined, timeoutMs: number): Promise<string> {
  const result = await request(`${config.baseURL}/chat/completions`, timeoutMs, signal, body, apiKey(config))
  const content = result?.choices?.[0]?.message?.content
  if (typeof content !== 'string') throw new Error('Completion response has no text')
  return content.trim()
}

export async function chatCompletion(prompt: string, role: Role, {
  config = currentConfig(), signal, before = [], maxTokens, temperature,
}: RequestOptions & { before?: string[]; maxTokens?: number; temperature?: number } = {}): Promise<string> {
  const model = role === 'qa' ? config.qaModel : config.summaryModel
  const reasoning = role === 'qa' ? config.qaReasoningEffort : config.summaryReasoningEffort
  const messages = [...before.map((content, i) => ({ role: i % 2 ? 'assistant' : 'user', content })), { role: 'user', content: prompt }]
  const run = async (id: string, reasoning_effort?: Effort) => {
    const text = await completion(config, { model: id, messages, reasoning_effort, temperature, max_tokens: maxTokens }, signal, 90_000)
    if (!text) throw new Error('Completion response was empty')
    return text
  }
  try {
    return await run(model, reasoning)
  } catch (error) {
    signal?.throwIfAborted()
    if (!config.fallbackModel || config.fallbackModel === model) throw error
    // A fallback may be a model without reasoning controls.
    return run(config.fallbackModel)
  }
}

function isSilentWav(wav: Buffer, rmsThreshold = 0.0035): boolean {
  if (wav.length <= 44) return true
  const samples = Math.floor((wav.length - 44) / 2)
  if (samples <= 0) return true
  let sumSquares = 0
  for (let offset = 44; offset + 1 < wav.length; offset += 2) {
    const normalized = wav.readInt16LE(offset) / 32768
    sumSquares += normalized * normalized
  }
  return Math.sqrt(sumSquares / samples) < rmsThreshold
}

export async function transcribeWavWithGemini(wavBuffer: Buffer, {
  config = currentConfig(), signal, roomMode, source, meetingHint,
}: RequestOptions & { roomMode: boolean; source: 'microphone' | 'systemAudio'; meetingHint?: string }): Promise<string> {
  if (!process.env.VITEST && isSilentWav(wavBuffer)) return ''
  const glossary = loadGlossary(config.glossaryPath)
  const inRoom = roomMode || (source === 'microphone' && config.roomMode)
  const instruction = [
    `Transcribe this ${inRoom ? 'meeting room' : source === 'microphone' ? 'microphone' : 'call'} audio verbatim, preserving the original languages.`,
    'Return only the spoken words, without speaker labels, commentary or Markdown.',
    'If the audio contains only silence, breathing, clicks, or background noise without clear human speech, return an empty string. Never invent or guess sentences.',
    ...(meetingHint ? [`Meeting context for spelling: ${meetingHint}`] : []),
    ...(glossary.hotwords.length ? [`Use these spellings when heard: ${glossary.hotwords.slice(0, 60).join(', ')}`] : []),
  ].join('\n')
  const text = await completion(config, { model: config.asrModel, reasoning_effort: 'none', temperature: 0, messages: [{ role: 'user', content: [
    { type: 'text', text: instruction }, { type: 'input_audio', input_audio: { format: 'wav', data: wavBuffer.toString('base64') } },
  ] }] }, signal, 30_000)
  return glossary.applyCorrections(text)
}

export async function searchKnowledge(query: string, { config = currentConfig(), signal }: RequestOptions = {}): Promise<string[]> {
  if (!config.knowledgeEnabled || !query.trim()) return []
  try {
    const data = await request(config.knowledgeURL, 10_000, signal, { query, top_k: 5 })
    const hits = data?.hits ?? data?.results
    if (!Array.isArray(hits)) return []
    return hits.slice(0, 5).map(hit => [stringOr(hit?.title, ''), stringOr(hit?.text, stringOr(hit?.snippet, ''))]
      .filter(Boolean).join(': ').slice(0, 600)).filter(Boolean)
  } catch {
    signal?.throwIfAborted()
    return [] // A knowledge outage still permits an answer from the meeting.
  }
}
