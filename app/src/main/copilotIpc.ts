import { ipcMain, type BrowserWindow } from 'electron'
import { join } from 'node:path'
import type { CopilotConfig, CopilotMeetingState } from '../shared/copilot'
import { copilotConfigPath, loadCopilotConfig, saveCopilotConfig, validateLlm } from './copilotConfig'
import { createFeishuDocSync } from './feishuDocSync'
import { isId } from './ipcArgs'
import { activeMeeting, onMeetingStart, onMeetingStop } from './meeting'
import { discoverModels } from './openaiProvider'
import { createProactiveCopilot, providerSettings } from './proactiveCopilot'
import type { Segment, Store } from './store'

export function hookCopilot(d: { store: Store; window(): BrowserWindow | undefined; dataDir: string; configFile?: string }) {
  const file = d.configFile ?? copilotConfigPath()
  let config: CopilotConfig | undefined
  const settings = () => config ??= loadCopilotConfig(file)
  const documentErrors = new Map<string, string>()
  const meeting = (id: unknown) => {
    const row = isId(id) && d.store.meeting(id)
    if (!row || row.trashedAt != null) throw new Error('找不到这场会议。')
    return row
  }
  const transcript = (id: string, last: number) => d.store.segments(id, { last })
    .map(s => `${s.track === 'me' ? '我' : s.speaker || '对方'}：${s.text}`).join('\n')
  const docs = createFeishuDocSync({
    cliPath: () => settings().docSync.feishuCliPath,
    indexFile: join(d.dataDir, 'feishu-docs.json'),
    snapshot(id) {
      const { title } = meeting(id)
      const notes = d.store.notes(id).enhanced
      const live = (!notes || activeMeeting()?.id === id) ? transcript(id, 15) : ''
      const ai = [notes, live && `最近转写\n${live}`].filter(Boolean).join('\n\n')
      return { title, ai }
    },
    changed,
  })
  const proactive = createProactiveCopilot({
    config: settings, changed,
    context(id) {
      const { title } = meeting(id)
      const notes = d.store.notes(id)
      const human = docs.get(id)?.humanNotes
      return [title, human && `飞书人工笔记\n${human.slice(-3000)}`, notes.mine.slice(-2000), notes.enhanced?.slice(-2000), transcript(id, 24).slice(-6000)].filter(Boolean).join('\n')
    },
  })
  function state(id: string): CopilotMeetingState {
    return { meetingId: id, document: docs.get(id), documentError: documentErrors.get(id), cards: proactive.cards(id) }
  }
  function changed(id: string) {
    const web = d.window()?.webContents
    if (web && !web.isDestroyed()) web.send('copilot:state', state(id))
  }
  async function create(id: string) {
    documentErrors.delete(id)
    try { const doc = await docs.create(id); docs.schedule(id); return doc }
    catch (e) {
      documentErrors.set(id, e instanceof Error ? e.message : '创建飞书文档失败。')
      changed(id)
      throw e
    }
  }
  const stopStart = onMeetingStart(({ id }) => {
    proactive.start()
    try {
      config = loadCopilotConfig(file)
      if (config.docSync.mode === 'feishuCli') void create(id).catch(() => {})
      else docs.schedule(id)
    } catch (e) {
      config = undefined
      documentErrors.set(id, e instanceof Error ? e.message : '会议助手配置读取失败。')
      changed(id)
    }
  })
  const stopEnd = onMeetingStop(({ id }) => { proactive.stop(); docs.schedule(id) })
  // Collaborators can edit notes during a silence, when no new segment triggers a sync.
  const poll = setInterval(() => { const id = activeMeeting()?.id; if (id) docs.schedule(id) }, 30_000)
  poll.unref()

  const channels: string[] = []
  function handle(name: string, action: (...args: unknown[]) => unknown) {
    const channel = 'copilot:' + name
    channels.push(channel)
    ipcMain.handle(channel, (event, ...args: unknown[]) => {
      const web = d.window()?.webContents
      if (!web || event.sender !== web || event.senderFrame !== web.mainFrame) throw new Error('仅可从会议主窗口使用助手。')
      return action(...args)
    })
  }
  handle('getConfig', () => config = loadCopilotConfig(file))
  handle('saveConfig', value => {
    config = saveCopilotConfig(file, value)
    if (!config.proactive.enabled || (!config.agent.enabled && config.proactive.provider === 'pi')) proactive.stop()
    return config
  })
  handle('discoverModels', async llm => {
    const next = { ...settings(), llm: validateLlm(llm ?? settings().llm) }
    try { return await discoverModels({ config: providerSettings(next) }) }
    catch { throw new Error('未能读取模型列表，请检查 Magpie 接口地址和密钥环境变量。') }
  })
  handle('createFeishuDoc', id => create(meeting(id).id))
  handle('syncFeishuDoc', id => docs.sync(meeting(id).id))
  handle('getState', id => state(meeting(id).id))
  handle('dismissProactive', (id, card) => {
    if (!isId(card)) throw new Error('提词卡片无效。')
    proactive.dismiss(meeting(id).id, card)
  })
  handle('askPi', (id, question) => {
    if (typeof question !== 'string' || !question.trim() || question.length > 4000) throw new Error('请输入不超过 4000 字的问题。')
    return proactive.askPi(id === null ? null : meeting(id).id, question.trim())
  })
  return {
    segment(seg: Omit<Segment, 'id'>) {
      docs.schedule(seg.meetingId)
      if (seg.meetingId === activeMeeting()?.id && config) proactive.segment(seg)
    },
    notesChanged: docs.schedule,
    dispose() {
      stopStart(); stopEnd(); clearInterval(poll)
      for (const channel of channels) ipcMain.removeHandler(channel)
      proactive.dispose(); docs.dispose()
    },
  }
}
