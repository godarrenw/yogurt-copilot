import { useEffect, useRef, useState, type FormEvent } from 'react'
import type { CopilotConfig, CopilotMeetingState, CopilotQuickAction } from '../../shared/copilot'
import type { MeetingView } from '../../shared/types'
import { ArrowUp, Check, Copy, ExternalLink, FileText, Lightbulb, RotateCw, X } from './components/Icons'
import { CopilotTranscript } from './CopilotTranscript'

type Provider = 'magpie' | 'pi'
type AnswerState = {
  title: string
  text: string
  loading?: boolean
  error?: string
}

const quickActions: Array<{ id: CopilotQuickAction; label: string }> = [
  { id: 'catchUp', label: '我刚才走神了' },
  { id: 'helpAnswer', label: '帮我组织回答' },
  { id: 'refreshBoard', label: '刷新实时进展' },
]

function useCopyFlag() {
  const [copiedKey, setCopiedKey] = useState<string>()
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  function copy(key: string, text: string) {
    if (!text) return
    void navigator.clipboard.writeText(text).then(() => {
      setCopiedKey(key)
      clearTimeout(timer.current)
      timer.current = setTimeout(() => setCopiedKey(cur => (cur === key ? undefined : cur)), 1600)
    }, () => {})
  }
  return { copiedKey, copy }
}

function statusLabel(meeting: MeetingView) {
  if (meeting.state === 'recording') return meeting.paused ? '已暂停' : '录制中'
  if (meeting.stopSavePending) return '正在保存'
  return '已结束'
}

export function CopilotMeetingView({ meeting, title }: { meeting: MeetingView; title: string }) {
  const id = meeting.id
  const [state, setState] = useState<CopilotMeetingState>()
  const [config, setConfig] = useState<CopilotConfig>()
  const [docBusy, setDocBusy] = useState(false)
  const [docError, setDocError] = useState('')
  const [roomBusy, setRoomBusy] = useState(false)
  const [provider, setProvider] = useState<Provider>('magpie')
  const [question, setQuestion] = useState('')
  const [answer, setAnswer] = useState<AnswerState>()
  const { copiedKey, copy } = useCopyFlag()
  const activeModeRef = useRef<'magpie' | 'other' | null>(null)
  const askSeqRef = useRef(0)

  useEffect(() => {
    let active = true
    const api = window.yogurt.copilot
    const off = api.onState(next => {
      if (active && next.meetingId === id) setState(next)
    })
    void api.getState(id).then(next => { if (active) setState(next) }, () => {})
    void api.getConfig().then(cfg => {
      if (!active) return
      setConfig(cfg)
      if (!cfg.agent.enabled) setProvider('magpie')
    }, () => {})
    return () => { active = false; off() }
  }, [id])

  useEffect(() => {
    const off = window.yogurt.chat.onChange(view => {
      if (view.meetingId !== id || activeModeRef.current !== 'magpie') return
      if (view.waitsForMeeting) {
        setAnswer(cur => ({ title: cur?.title ?? 'Magpie 回答', text: '', error: '当前设备需等待录制结束后才能使用本地问答。' }))
        return
      }
      if (view.waitsForModel) {
        setAnswer(cur => ({ title: cur?.title ?? 'Magpie 回答', text: '', error: '模型仍在准备中，请稍后再试。' }))
        return
      }
      const turn = view.turns[view.turns.length - 1]
      if (!turn) return
      if (turn.status === 'failed') {
        setAnswer({ title: turn.question, text: turn.answer, error: 'Magpie 回答失败，请检查模型设置。' })
      } else {
        setAnswer({
          title: turn.question,
          text: turn.answer,
          loading: turn.status === 'waiting' || turn.status === 'answering',
        })
      }
    })
    return off
  }, [id])

  async function handleDoc(action: 'create' | 'sync') {
    if (docBusy) return
    setDocBusy(true)
    setDocError('')
    try {
      const doc = action === 'create'
        ? await window.yogurt.copilot.createFeishuDoc(id)
        : await window.yogurt.copilot.syncFeishuDoc(id)
      setState(cur => cur ? { ...cur, document: doc, documentError: doc.error } : { meetingId: id, document: doc, documentError: doc.error, cards: [] })
      if (doc.error) setDocError(doc.error)
    } catch (e) {
      setDocError(e instanceof Error ? e.message : (action === 'create' ? '新建飞书文档失败。' : '同步飞书文档失败。'))
    } finally {
      setDocBusy(false)
    }
  }

  async function toggleRoomMode() {
    if (!config || roomBusy) return
    setRoomBusy(true)
    try {
      const next = await window.yogurt.copilot.saveConfig({ ...config, roomMode: !config.roomMode })
      setConfig(next)
    } catch {
      setDocError('切换线下房间模式失败。')
    } finally {
      setRoomBusy(false)
    }
  }

  async function runQuickAction(action: CopilotQuickAction, label: string) {
    const seq = ++askSeqRef.current
    activeModeRef.current = 'other'
    setAnswer({ title: label, text: '', loading: true })
    try {
      const text = await window.yogurt.copilot.quickAction(id, action)
      if (askSeqRef.current === seq) setAnswer({ title: label, text })
    } catch (e) {
      if (askSeqRef.current === seq) {
        setAnswer({ title: label, text: '', error: e instanceof Error ? e.message : '生成失败，请重试。' })
      }
    }
  }

  async function submitQuestion(event: FormEvent) {
    event.preventDefault()
    const q = question.trim()
    if (!q || answer?.loading) return
    const seq = ++askSeqRef.current
    setQuestion('')
    if (provider === 'magpie') {
      activeModeRef.current = 'magpie'
      setAnswer({ title: q, text: '', loading: true })
      try {
        await window.yogurt.chat.ask(id, q)
      } catch (e) {
        if (askSeqRef.current === seq) {
          setAnswer({ title: q, text: '', error: e instanceof Error ? e.message : '发送提问失败。' })
        }
      }
      return
    }
    activeModeRef.current = 'other'
    setAnswer({ title: `pi 助手 · ${q}`, text: '', loading: true })
    try {
      const text = await window.yogurt.copilot.askPi(id, q)
      if (askSeqRef.current === seq) setAnswer({ title: `pi 助手 · ${q}`, text })
    } catch (e) {
      if (askSeqRef.current === seq) {
        setAnswer({ title: `pi 助手 · ${q}`, text: '', error: e instanceof Error ? e.message : 'pi 助手调用失败。' })
      }
    }
  }

  async function dismissCard(cardId: string) {
    try {
      await window.yogurt.copilot.dismissProactive(id, cardId)
    } catch { /* state listener will reconcile */ }
  }

  const docUrl = state?.document?.url
  const shownDocError = docError || state?.documentError
  const cards = state?.cards ?? []
  const piEnabled = config?.agent.enabled !== false

  return (
    <main className="cs-main" lang="zh-CN">
      <header className="cs-topbar">
        <div className="cs-topbar-title">
          <h1 title={title}>{title}</h1>
          <span className="cs-status-pill" data-recording={meeting.state === 'recording' && !meeting.paused}>
            {meeting.state === 'recording' && !meeting.paused && <i className="cs-live-dot" aria-hidden="true" />}
            {statusLabel(meeting)}
          </span>
        </div>
        <div className="cs-topbar-actions">
          {docUrl ? (
            <>
              <button type="button" className="cs-btn" disabled={docBusy} onClick={() => void handleDoc('sync')}>
                <RotateCw size={14} />{docBusy ? '同步中…' : '同步飞书文档'}
              </button>
              <a className="cs-btn cs-btn-link" href={docUrl} target="_blank" rel="noreferrer">
                <ExternalLink size={14} />打开飞书文档
              </a>
            </>
          ) : (
            <button type="button" className="cs-btn" disabled={docBusy} onClick={() => void handleDoc('create')}>
              <FileText size={14} />{docBusy ? '新建中…' : '新建飞书文档'}
            </button>
          )}
          <label className="cs-room-toggle" title="多人同室发言时开启，优化本地麦克风收音与说话人区分">
            <input type="checkbox" role="switch" checked={!!config?.roomMode} disabled={!config || roomBusy}
              onChange={() => void toggleRoomMode()} />
            <span>线下房间模式</span>
          </label>
        </div>
      </header>
      {shownDocError && <p className="cs-topbar-error cs-error" role="alert">{shownDocError}</p>}

      <div className="cs-workspace">
        <CopilotTranscript meeting={meeting} />

        <aside className="cs-right" aria-label="实时助手">
          <section className="cs-proactive" aria-label="主动提词卡片">
            <div className="cs-heading">
              <h2><Lightbulb size={15} />主动提词</h2>
              {cards.length > 0 && <span className="cs-hint">{cards.length} 条建议</span>}
            </div>
            {cards.length === 0 ? (
              <p className="cs-hint cs-proactive-empty">
                {config?.proactive.enabled ? '正在监听对话，检测到关键问题或可补充信息时会自动提词。' : '主动提词未开启，可在「模型与设置」中启用。'}
              </p>
            ) : (
              <div className="cs-cards">
                {cards.map(card => (
                  <article key={card.id} className="cs-card" data-status={card.status}>
                    <header className="cs-card-head">
                      <strong>{card.question || '实时建议'}</strong>
                      <div className="cs-card-actions">
                        {card.text && (
                          <button type="button" className="cs-icon" title="复制建议" aria-label="复制建议"
                            onClick={() => copy(`card:${card.id}`, card.text)}>
                            {copiedKey === `card:${card.id}` ? <Check size={13} /> : <Copy size={13} />}
                          </button>
                        )}
                        <button type="button" className="cs-icon" title="关闭卡片" aria-label="关闭卡片"
                          onClick={() => void dismissCard(card.id)}>
                          <X size={13} />
                        </button>
                      </div>
                    </header>
                    <p className="cs-card-body">
                      {card.status === 'pending' && !card.text ? '正在组织建议…'
                        : card.status === 'failed' && !card.text ? '建议生成失败。'
                        : card.text}
                    </p>
                  </article>
                ))}
              </div>
            )}
          </section>

          <section className="cs-quick-actions" aria-label="快捷操作">
            {quickActions.map(item => (
              <button key={item.id} type="button" className="cs-quick-btn" disabled={answer?.loading}
                onClick={() => void runQuickAction(item.id, item.label)}>
                {item.label}
              </button>
            ))}
          </section>

          <form className="cs-ask" onSubmit={e => void submitQuestion(e)}>
            <div className="cs-ask-providers" role="group" aria-label="选择问答引擎">
              <button type="button" aria-pressed={provider === 'magpie'} onClick={() => setProvider('magpie')}>Magpie</button>
              <button type="button" aria-pressed={provider === 'pi'} disabled={!piEnabled}
                title={piEnabled ? '调用本地 pi 助手' : '未启用 pi 助手'}
                onClick={() => setProvider('pi')}>pi 助手</button>
            </div>
            <div className="cs-ask-row">
              <input value={question} onChange={e => setQuestion(e.target.value)}
                placeholder={provider === 'pi' ? '向 pi 助手提问…' : '向 Magpie 提问当前会议…'}
                maxLength={4000} />
              <button type="submit" className="cs-primary cs-ask-submit" disabled={!question.trim() || !!answer?.loading}>
                <ArrowUp size={14} />{answer?.loading ? '思考中' : '发送'}
              </button>
            </div>
          </form>

          <section className="cs-answer" aria-label="助手回答">
            <div className="cs-heading">
              <h2>{answer?.title || '助手回答'}</h2>
              {answer?.text && (
                <button type="button" className="cs-link" onClick={() => copy('answer', answer.text)}>
                  {copiedKey === 'answer' ? <><Check size={13} />已复制</> : <><Copy size={13} />复制</>}
                </button>
              )}
            </div>
            <div className="cs-answer-body" tabIndex={0}>
              {!answer && <p className="cs-hint">点击上方快捷按钮，或直接输入问题获取实时辅助。</p>}
              {answer?.error && <p className="cs-error" role="alert">{answer.error}</p>}
              {answer?.loading && !answer.text && <p className="cs-hint" role="status">正在生成回答…</p>}
              {answer?.text && <div className="cs-answer-text">{answer.text}</div>}
            </div>
          </section>
        </aside>
      </div>
    </main>
  )
}
