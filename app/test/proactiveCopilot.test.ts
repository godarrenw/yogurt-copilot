import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { loadCopilotConfig, saveCopilotConfig } from '../src/main/copilotConfig'
import { createProactiveCopilot, substantiveQuestion } from '../src/main/proactiveCopilot'

const dirs: string[] = []
function configFile() {
  const dir = mkdtempSync(join(tmpdir(), 'yogurt-config-'))
  dirs.push(dir)
  return join(dir, 'config.json')
}
afterEach(() => { vi.unstubAllGlobals(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

it('preserves shared config fields, supports older files and refuses an invalid save', () => {
  const path = configFile()
  const original = { llm: { summaryModel: 'existing', extension: 1 }, glossary: { path: '~/terms.json' }, audio: { chunkSeconds: 15 }, docSync: { localOutputDir: 'notes' } }
  writeFileSync(path, JSON.stringify(original))
  const config = loadCopilotConfig(path)
  expect(config.llm.qaModel).toBe('existing')
  config.llm.qaReasoningEffort = 'none'
  saveCopilotConfig(path, config)
  expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject(original)
  expect(loadCopilotConfig(path)).toEqual(config)
  expect(() => saveCopilotConfig(path, { ...config, llm: { ...config.llm, baseURL: 'file:///etc' } })).toThrow()
  expect(loadCopilotConfig(path)).toEqual(config)
})

it('ignores sound checks, mic lines and duplicates, then answers with meeting and knowledge context', async () => {
  expect(substantiveQuestion('Can you hear me?')).toBeUndefined()
  expect(substantiveQuestion('能听到我说话吗？上线时怎么回滚？')).toBe('上线时怎么回滚？')
  const config = loadCopilotConfig(configFile())
  config.knowledge.enabled = true
  config.proactive.enabled = true
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ hits: [{ text: '已验证备用版本' }] }))
    .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: '先切回备用版本。' } }] }))
  vi.stubGlobal('fetch', fetch)
  const copilot = createProactiveCopilot({ config: () => config, context: () => '人工笔记：周五上线', changed: vi.fn() })
  const line = { meetingId: 'meeting', text: '上线时怎么回滚？', startMs: 0, endMs: 1000, speaker: null }
  copilot.segment({ ...line, track: 'me' })
  copilot.segment({ ...line, track: 'them', text: '大家能听到我吗？' })
  expect(copilot.cards('meeting')).toEqual([])
  copilot.segment({ ...line, track: 'them' })
  copilot.segment({ ...line, track: 'them' })
  await vi.waitFor(() => expect(copilot.cards('meeting')).toMatchObject([{ status: 'ready', text: '先切回备用版本。' }]))
  expect(fetch).toHaveBeenCalledTimes(2)
  const request = JSON.parse(fetch.mock.calls[1][1].body)
  expect(request.model).toBe(config.llm.qaModel)
  expect(request.messages[0].content).toContain('周五上线')
  expect(request.messages[0].content).toContain('已验证备用版本')
  copilot.dismiss('meeting', copilot.cards('meeting')[0].id)
  expect(copilot.cards('meeting')).toEqual([])
  copilot.dispose()
})

it('never repopulates a dismissed or stopped in-flight card', async () => {
  const config = loadCopilotConfig(configFile())
  config.proactive.enabled = true
  let finish!: (response: Response) => void
  vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(resolve => { finish = resolve })))
  const changed = vi.fn()
  const copilot = createProactiveCopilot({ config: () => config, context: () => '', changed })
  copilot.segment({ meetingId: 'm', track: 'them', text: '谁来负责交付？', startMs: 0, endMs: 500, speaker: null })
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  copilot.stop()
  changed.mockClear()
  finish(Response.json({ choices: [{ message: { content: '晚到的结果' } }] }))
  await new Promise(resolve => setImmediate(resolve))
  expect(copilot.cards('m')).toEqual([])
  expect(changed).not.toHaveBeenCalled()
  copilot.dispose()
})
