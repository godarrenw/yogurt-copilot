import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { chatCompletion, discoverModels, readProviderConfig, searchKnowledge, type ProviderConfig } from '../src/main/openaiProvider'
import { withGeminiTranscription } from '../src/main/asr/transcribe'
import { modelForRole } from '../src/main/notes/model'

let dir: string, config: ProviderConfig
const fetchMock = vi.fn<typeof fetch>()
const reply = (content: string) => Response.json({ choices: [{ message: { content } }] })
const requestBody = (call: number) => JSON.parse(String(fetchMock.mock.calls[call][1]?.body))

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'yogurt-provider-'))
  const configFile = join(dir, 'config.json')
  writeFileSync(configFile, JSON.stringify({
    llm: { baseURL: 'http://localhost:3425/v1/', summaryModel: 'notes', qaModel: 'questions', fallbackModel: 'backup', apiKeyEnv: 'YOGURT_TEST_KEY' },
    knowledge: { enabled: true, endpointURL: 'http://localhost:8460/search' },
    glossary: { path: join(dir, 'lexicon.json') },
  }))
  config = readProviderConfig(configFile)!
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
})

it('keeps local engines with a missing or malformed configuration', () => {
  const path = join(dir, 'other.json')
  expect(readProviderConfig(path)).toBeUndefined()
  writeFileSync(path, '{')
  expect(readProviderConfig(path)).toBeUndefined()
  writeFileSync(path, '{}')
  expect(readProviderConfig(path)).toMatchObject({ baseURL: 'http://127.0.0.1:3425/v1', knowledgeEnabled: false })
})

it('discovers model IDs and keeps the model credential off the knowledge request', async () => {
  vi.stubEnv('YOGURT_TEST_KEY', 'test-only')
  fetchMock.mockResolvedValueOnce(Response.json({ data: [{ id: 'notes' }, { id: 'notes' }, { id: 'questions' }] }))
  expect(await discoverModels({ config })).toEqual(['notes', 'questions'])
  expect(fetchMock).toHaveBeenCalledWith('http://localhost:3425/v1/models', expect.objectContaining({
    method: 'GET', headers: { Authorization: 'Bearer test-only' },
  }))
  expect(await searchKnowledge('question', { config: { ...config, knowledgeEnabled: false } })).toEqual([])
  fetchMock.mockResolvedValueOnce(Response.json({ hits: [{ title: 'Minutes', text: 'An excerpt' }] }))
  expect(await searchKnowledge('question', { config })).toEqual(['Minutes: An excerpt'])
  expect(fetchMock.mock.calls[1][0]).toBe(config.knowledgeURL)
  expect(fetchMock.mock.calls[1][1]?.headers).not.toHaveProperty('Authorization')
  expect(requestBody(1)).toEqual({ query: 'question', top_k: 5 })
})

it.each(['none', 'low', 'medium', 'high'] as const)('sends %s effort and retries an empty answer once with the backup', async effort => {
  fetchMock.mockResolvedValueOnce(reply('')).mockResolvedValueOnce(reply('answer'))
  const result = await chatCompletion('follow up', 'qa', { config: { ...config, qaReasoningEffort: effort }, before: ['question', 'first answer'] })
  expect(result).toBe('answer')
  const messages = [{ role: 'user', content: 'question' }, { role: 'assistant', content: 'first answer' }, { role: 'user', content: 'follow up' }]
  expect(requestBody(0)).toMatchObject({ model: 'questions', reasoning_effort: effort, messages })
  expect(requestBody(1)).toMatchObject({ model: 'backup', messages })
  expect(fetchMock).toHaveBeenCalledTimes(2)
})

it('tries both endpoint models before loading the local notes model and emits the answer once', async () => {
  fetchMock.mockImplementation(async () => new Response(null, { status: 503 }))
  const localChat = vi.fn(async (_: string, emit: (s: string) => void) => { emit('local'); return 'local' })
  const local = { llm: vi.fn(async () => ({ contextSize: 8192, count: async () => [0], chat: localChat })), needsLoad: () => true }
  const model = await modelForRole(local, config, 'summary').llm()
  expect(local.llm).not.toHaveBeenCalled()
  const emit = vi.fn()
  expect(await model.chat('take notes', emit)).toBe('local')
  expect(requestBody(0)).toMatchObject({ model: 'notes', reasoning_effort: 'low' })
  expect(requestBody(1).model).toBe('backup')
  expect(emit.mock.calls).toEqual([['local']])
  expect(local.llm).toHaveBeenCalledTimes(1)
})

it('preserves track and timing, sends WAV, and applies enabled, longest literal glossary matches once', async () => {
  writeFileSync(config.glossaryPath, JSON.stringify({ entries: [
    { right: '演示', wrong: ['研'], enabled: true }, { right: '研发组', wrong: ['研法'], enabled: true },
    { right: 'C++', wrong: ['C.+'], enabled: true }, { right: '忽略', wrong: ['禁用'], enabled: false },
  ] }))
  const localLine = { track: 'me' as const, startMs: 250, endMs: 1250, text: '研法' }
  const local = vi.fn(async () => [localLine])
  const chunk = { track: 'me' as const, samples: new Float32Array(16_000), startMs: 250 }
  const read = withGeminiTranscription(config, local, { roomMode: () => true })
  fetchMock.mockResolvedValueOnce(reply('研法，研发组，C.+，禁用。'))
  expect(await read(chunk)).toEqual([{ track: 'me', startMs: 250, endMs: 1250, text: '研发组，研发组，C++，禁用。' }])
  const [instruction, audio] = requestBody(0).messages[0].content
  expect(instruction.text).toContain('meeting room')
  expect(instruction.text).toContain('研发组')
  expect(instruction.text).not.toContain('忽略')
  expect(audio).toMatchObject({ type: 'input_audio', input_audio: { format: 'wav' } })
  const wav = Buffer.from(audio.input_audio.data, 'base64')
  expect(wav.toString('ascii', 8, 12)).toBe('WAVE')
  expect(wav.readUInt32LE(40)).toBe(32_000)
  fetchMock.mockResolvedValueOnce(reply(''))
  expect(await read(chunk)).toEqual([])
  expect(local).not.toHaveBeenCalled()
  fetchMock.mockRejectedValueOnce(new Error('offline'))
  expect(await read(chunk)).toEqual([{ ...localLine, text: '研发组' }])
  expect(local).toHaveBeenCalledTimes(1)
})

it('propagates cancellation without starting a fallback', async () => {
  const stop = new AbortController()
  fetchMock.mockImplementation(async () => { stop.abort(); throw stop.signal.reason })
  const local = { llm: vi.fn(), needsLoad: () => false }
  const model = await modelForRole(local, config, 'qa').llm(stop.signal)
  await expect(model.chat('question', vi.fn())).rejects.toMatchObject({ name: 'AbortError' })
  expect(fetchMock).toHaveBeenCalledTimes(1)
  expect(local.llm).not.toHaveBeenCalled()
})
