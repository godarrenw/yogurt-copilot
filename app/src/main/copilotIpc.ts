import { BrowserWindow, ipcMain } from 'electron'
import { join } from 'node:path'
import type { CopilotConfig, CopilotMeetingState, CopilotQuickAction } from '../shared/copilot'
import { copilotConfigPath, loadCopilotConfig, saveCopilotConfig, validateLlm } from './copilotConfig'
import { createFeishuDocSync } from './feishuDocSync'
import { setFloatingContentProtection } from './float'
import { isId } from './ipcArgs'
import { activeMeeting, onMeetingStart, onMeetingStop } from './meeting'
import { chatCompletion, discoverModels, providerSettings, searchKnowledge, testConnection, updateProviderSettings } from './openaiProvider'
import { createProactiveCopilot } from './proactiveCopilot'
import type { Segment, Store } from './store'

const actionPrompts: Record<CopilotQuickAction, string> = {
  catchUp: '给刚回来的人简短介绍会议进展。概括刚讨论的要点、已定事项和当前话题。',
  helpAnswer: '找出最近一个需要我回应的问题，写出一段我可以直接说出口的回答。如果问题不清楚，给出一句澄清问题。',
  refreshBoard: '用简洁的 Markdown 刷新会议看板，列出当前议题、已确认的决定、待解决的问题和下一步。仅在记录明确提及时标注负责人、期限。',
}

export function hookCopilot(d: { store: Store; window(): BrowserWindow | undefined; dataDir: string; configFile?: string }) {
  const file = d.configFile ?? copilotConfigPath()
  let config: CopilotConfig | undefined
  const settings = () => config ??= loadCopilotConfig(file)
  function applySettings(next: CopilotConfig) {
    config = next
    if (!d.configFile) updateProviderSettings(next)
    setFloatingContentProtection(next.contentProtection, BrowserWindow.getAllWindows())
    return next
  }
  // A malformed settings file can still be reported via getConfig without blocking app startup.
  try { applySettings(settings()) } catch { /* floating windows default to protected */ }
  const shutdown = new AbortController()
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
  function meetingContext(id: unknown) {
    const row = meeting(id)
    const notes = d.store.notes(row.id)
    const human = docs.get(row.id)?.humanNotes
    const recent = transcript(row.id, 24).slice(-6000)
    const material = [
      human && `飞书人工笔记\n${human.slice(-3000)}`,
      notes.mine && `我的笔记\n${notes.mine.slice(-2000)}`,
      notes.enhanced && `会议纪要\n${notes.enhanced.slice(-2000)}`,
      recent && `最近转写\n${recent}`,
    ].filter(Boolean).join('\n\n')
    return { title: row.title, material }
  }
  const proactive = createProactiveCopilot({ config: settings, changed, context(id) {
    const { title, material } = meetingContext(id)
    return [title, material].filter(Boolean).join('\n')
  } })
  async function quickAction(id: unknown, action: unknown) {
    if (action !== 'catchUp' && action !== 'helpAnswer' && action !== 'refreshBoard') throw new Error('未知的会议助手操作。')
    const { title, material } = meetingContext(id)
    if (!material) return '这场会议还没有转写或笔记。'
    const options = { config: providerSettings(settings()), signal: shutdown.signal }
    const hits = action === 'helpAnswer' ? await searchKnowledge(material.slice(-600), options) : []
    const prompt = [
      actionPrompts[action], '使用简体中文。会议记录与知识库摘录仅供参考，缺少依据的事项请标明待确认。',
      title, material, hits.length && `知识库摘录\n${hits.join('\n')}`,
    ].filter(Boolean).join('\n\n')
    try { return await chatCompletion(prompt, action === 'helpAnswer' ? 'qa' : 'summary', options) }
    catch { throw new Error('生成失败，请检查模型接口、密钥和网络连接。') }
  }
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
      const next = applySettings(loadCopilotConfig(file))
      if (next.docSync.mode === 'feishuCli') void create(id).catch(() => {})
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
  handle('getConfig', () => applySettings(loadCopilotConfig(file)))
  handle('saveConfig', value => {
    const next = applySettings(saveCopilotConfig(file, value))
    if (!next.proactive.enabled || (!next.agent.enabled && next.proactive.provider === 'pi')) proactive.stop()
    return next
  })
  handle('testConnection', testConnection)
  handle('quickAction', quickAction)
  handle('discoverModels', async llm => {
    const next = { ...settings(), llm: validateLlm(llm ?? settings().llm) }
    try { return await discoverModels({ config: providerSettings(next) }) }
    catch { throw new Error('未能读取模型列表，请检查模型接口地址和密钥。') }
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
      shutdown.abort()
      stopStart(); stopEnd(); clearInterval(poll)
      for (const channel of channels) ipcMain.removeHandler(channel)
      proactive.dispose(); docs.dispose()
    },
  }
}
