import { readFileSync } from 'node:fs'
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
}
export type ProviderConfig = typeof defaults
type RequestOptions = { config?: ProviderConfig; signal?: AbortSignal }

const stringOr = (value: unknown, fallback: string): string => typeof value === 'string' && value.trim() ? value.trim() : fallback
const effort = (value: unknown, fallback: Effort): Effort =>
  value === 'none' || value === 'low' || value === 'medium' || value === 'high' ? value : fallback

/** A readable config opts the main process in. Missing or invalid files leave Yogurt on its local engines. */
export function readProviderConfig(path = '~/.config/meeting-copilot/config.json'): ProviderConfig | undefined {
  try {
    const config = JSON.parse(readFileSync(expandHome(path), 'utf8'))
    if (!config || typeof config !== 'object' || Array.isArray(config)) return undefined
    const llm = config.llm ?? {}
    const summaryModel = stringOr(llm.summaryModel, defaults.summaryModel)
    return {
      baseURL: stringOr(llm.baseURL, defaults.baseURL).replace(/\/+$/, ''),
      apiKeyEnv: typeof llm.apiKeyEnv === 'string' ? llm.apiKeyEnv.trim() : defaults.apiKeyEnv,
      asrModel: stringOr(llm.asrModel, defaults.asrModel), summaryModel,
      qaModel: stringOr(llm.qaModel, summaryModel), fallbackModel: stringOr(llm.fallbackModel, ''),
      summaryReasoningEffort: effort(llm.summaryReasoningEffort, defaults.summaryReasoningEffort),
      qaReasoningEffort: effort(llm.qaReasoningEffort, defaults.qaReasoningEffort),
      glossaryPath: stringOr(config.glossary?.path, defaults.glossaryPath),
      knowledgeEnabled: config.knowledge?.enabled === true,
      knowledgeURL: stringOr(config.knowledge?.endpointURL, defaults.knowledgeURL),
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('Could not read Meeting Copilot config. Using Yogurt local models.')
    return undefined
  }
}

const currentConfig = () => readProviderConfig() ?? defaults

async function request(url: string, timeoutMs: number, signal?: AbortSignal, body?: object, apiKey?: string) {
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
  const result = await request(`${config.baseURL}/models`, 10_000, signal, undefined, process.env[config.apiKeyEnv])
  if (!Array.isArray(result?.data)) throw new Error('Invalid model list')
  const ids = new Set<string>()
  for (const model of result.data) if (typeof model?.id === 'string' && model.id.trim()) ids.add(model.id)
  return [...ids].sort()
}

async function completion(config: ProviderConfig, body: object, signal: AbortSignal | undefined, timeoutMs: number): Promise<string> {
  const result = await request(`${config.baseURL}/chat/completions`, timeoutMs, signal, body, process.env[config.apiKeyEnv])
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

export async function transcribeWavWithGemini(wavBuffer: Buffer, {
  config = currentConfig(), signal, roomMode, source, meetingHint,
}: RequestOptions & { roomMode: boolean; source: 'microphone' | 'systemAudio'; meetingHint?: string }): Promise<string> {
  const glossary = loadGlossary(config.glossaryPath)
  const instruction = [
    `Transcribe this ${roomMode ? 'meeting room' : source === 'microphone' ? 'microphone' : 'call'} audio verbatim, preserving the original languages.`,
    'Return only the spoken words, without speaker labels, commentary or Markdown. For silence or unintelligible audio return an empty string.',
    ...(meetingHint ? [`Meeting context for spelling: ${meetingHint}`] : []),
    ...(glossary.hotwords.length ? [`Use these spellings when heard: ${glossary.hotwords.slice(0, 60).join(', ')}`] : []),
  ].join('\n')
  const text = await completion(config, { model: config.asrModel, temperature: 0, messages: [{ role: 'user', content: [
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
