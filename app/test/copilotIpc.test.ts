import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserWindow } from 'electron'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import type { CopilotConfig } from '../src/shared/copilot'
import { hookCopilot } from '../src/main/copilotIpc'
import { floatOverFullScreen } from '../src/main/float'
import type { Store } from '../src/main/store'

const handlers = new Map<string, (...args: unknown[]) => unknown>()
const getAllWindows = vi.fn()
vi.mock('electron', () => ({
  ipcMain: {
    handle: (name: string, fn: (...args: unknown[]) => unknown) => handlers.set(name, fn),
    removeHandler: (name: string) => handlers.delete(name),
  },
  BrowserWindow: { getAllWindows: () => getAllWindows() },
}))

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'yogurt-copilot-'))
  const webContents = { mainFrame: {} }
  const main = { webContents, isDestroyed: () => false, setContentProtection: vi.fn() }
  const floating = { isDestroyed: () => false, setContentProtection: vi.fn(), setAlwaysOnTop: vi.fn(), setVisibleOnAllWorkspaces: vi.fn() }
  getAllWindows.mockReturnValue([main, floating])
  const store = {
    meeting: (id: string) => id === 'meeting' && { id, title: '发布讨论' },
    segments: () => [{ track: 'them', text: '什么时候发布？' }],
    notes: () => ({ mine: '周一交付', enhanced: '已通过审核' }),
  }
  const copilot = hookCopilot({
    store: store as unknown as Store, window: () => main as unknown as BrowserWindow,
    dataDir: dir, configFile: join(dir, 'config.json'),
  })
  onTestFinished(() => { copilot.dispose(); rmSync(dir, { recursive: true, force: true }) })
  floatOverFullScreen(floating, 'darwin')
  const invoke = (name: string, ...args: unknown[]) => handlers.get('copilot:' + name)!({ sender: webContents, senderFrame: webContents.mainFrame }, ...args)
  return { invoke, config: invoke('getConfig') as CopilotConfig, main, floating }
}
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals() })

it('tests draft credentials without saving and uses the environment again when a saved key is cleared', async () => {
  const { invoke, config, floating, main } = setup()
  expect(config).toMatchObject({ roomMode: false, contentProtection: true })
  const llm = { ...config.llm, baseURL: 'https://model.invalid/v1', apiKeyEnv: 'YOGURT_TEST_KEY', apiKey: 'draft' }
  vi.stubEnv(llm.apiKeyEnv, 'environment')
  const fetch = vi.fn(async () => Response.json({ data: [{ id: 'one' }] }))
  vi.stubGlobal('fetch', fetch)
  expect(await invoke('testConnection', llm)).toMatchObject({ ok: true, latencyMs: expect.any(Number), message: expect.stringContaining('成功') })
  expect(fetch).toHaveBeenLastCalledWith(llm.baseURL + '/models', expect.objectContaining({ headers: { Authorization: 'Bearer draft' } }))
  expect(invoke('getConfig')).toEqual(config)
  invoke('saveConfig', { ...config, llm, roomMode: true, contentProtection: false })
  expect(floating.setContentProtection).toHaveBeenLastCalledWith(false)
  expect(main.setContentProtection).not.toHaveBeenCalled()
  const next = { ...floating, setContentProtection: vi.fn() }
  floatOverFullScreen(next, 'darwin')
  expect(next.setContentProtection).toHaveBeenCalledWith(false)
  expect(invoke('getConfig')).toMatchObject({ llm: { apiKey: 'draft' }, roomMode: true, contentProtection: false })
  invoke('saveConfig', { ...config, llm: { ...llm, apiKey: '' } })
  await invoke('discoverModels')
  expect(fetch).toHaveBeenLastCalledWith(llm.baseURL + '/models', expect.objectContaining({ headers: { Authorization: 'Bearer environment' } }))
  expect((invoke('getConfig') as CopilotConfig).llm.apiKey).toBeUndefined()
  fetch.mockResolvedValueOnce(new Response(null, { status: 401 }))
  expect(await invoke('testConnection', llm)).toMatchObject({ ok: false, latencyMs: expect.any(Number), message: expect.stringContaining('失败') })
})

it('uses the saved models and meeting context for all actions, searching for supporting material for an answer', async () => {
  const { invoke, config } = setup()
  const llm = { ...config.llm, baseURL: 'https://model.invalid/v1', summaryModel: 'summary', qaModel: 'qa', apiKey: 'direct' }
  const knowledge = { enabled: true, endpointURL: 'https://knowledge.invalid/search' }
  invoke('saveConfig', { ...config, llm, knowledge })
  const fetch = vi.fn(async (url: string, options: RequestInit) => {
    if (url === knowledge.endpointURL) {
      expect(options.headers).not.toHaveProperty('Authorization')
      expect(JSON.parse(String(options.body)).query).toContain('什么时候发布')
      return Response.json({ hits: [{ text: '交付手册' }] })
    }
    expect(options.headers).toHaveProperty('Authorization', 'Bearer direct')
    const body = JSON.parse(String(options.body))
    const prompt = body.messages[0].content
    for (const fact of ['周一交付', '已通过审核', '什么时候发布']) expect(prompt).toContain(fact)
    if (body.model === 'qa') expect(prompt).toContain('交付手册')
    return Response.json({ choices: [{ message: { content: body.model } }] })
  })
  vi.stubGlobal('fetch', fetch)
  expect(await invoke('quickAction', 'meeting', 'catchUp')).toBe('summary')
  expect(await invoke('quickAction', 'meeting', 'helpAnswer')).toBe('qa')
  expect(await invoke('quickAction', 'meeting', 'refreshBoard')).toBe('summary')
  await expect(invoke('quickAction', 'missing', 'catchUp')).rejects.toThrow('找不到')
  await expect(invoke('quickAction', 'meeting', 'toString')).rejects.toThrow('未知')
  expect(fetch).toHaveBeenCalledTimes(4)
})
