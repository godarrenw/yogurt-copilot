import { useEffect, useState, type FormEvent } from 'react'
import { reasoningEfforts, type CopilotConfig, type CopilotMeetingState, type ReasoningEffort } from '../../../shared/copilot'
import { Modal, ModalClose } from './Modal'
import { X } from './Icons'
import './copilot.css'

const api = () => window.yogurt.copilot
const effortNames: Record<ReasoningEffort, string> = { none: '无', low: '低', medium: '中', high: '高' }

function message(error: unknown) {
  // Electron prefixes rejected invokes with the channel name.
  return error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '') : '操作失败，请重试。'
}

export function CopilotPanel({ meetingId }: { meetingId: string | null }) {
  const [open, setOpen] = useState(false)
  const [state, setState] = useState<CopilotMeetingState>()
  const [readError, setReadError] = useState('')
  useEffect(() => {
    if (!meetingId) return
    let active = true, received = false
    const off = api().onState(next => {
      if (next.meetingId === meetingId) { received = true; setState(next); setReadError('') }
    })
    void api().getState(meetingId).then(next => { if (active && !received) { setState(next); setReadError('') } },
      err => { if (active && !received) setReadError(message(err)) })
    return () => { active = false; off() }
  }, [meetingId, open])
  const count = state?.cards.length ?? 0
  return <>
    <button className="copilot-launch no-drag" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}>
      会议助手{count > 0 && <span aria-live="polite" aria-label={`${count} 张提词卡`}>{count}</span>}
    </button>
    {open && <Modal title="会议助手" testId="copilot-panel" onCancel={() => setOpen(false)}>
      <ModalClose className="ghost-btn workspace-icon shortcuts-close" aria-label="关闭会议助手" data-dialog-focus><X size={17} /></ModalClose>
      <PanelBody meetingId={meetingId} state={state} readError={readError} />
    </Modal>}
  </>
}

function PanelBody({ meetingId, state, readError }: { meetingId: string | null; state?: CopilotMeetingState; readError: string }) {
  const [config, setConfig] = useState<CopilotConfig>()
  const [configError, setConfigError] = useState('')
  const [retry, setRetry] = useState(0)
  const [docBusy, setDocBusy] = useState(false)
  const [docMessage, setDocMessage] = useState('')
  const [askBusy, setAskBusy] = useState(false)
  const [question, setQuestion] = useState('')
  const [answer, setAnswer] = useState('')
  const [cardError, setCardError] = useState('')
  useEffect(() => {
    let active = true
    void api().getConfig().then(c => { if (active) { setConfig(c); setConfigError('') } }, e => { if (active) setConfigError(message(e)) })
    return () => { active = false }
  }, [retry])
  async function sync() {
    if (!meetingId || docBusy) return
    setDocBusy(true); setDocMessage('')
    try {
      if (state?.document) { await api().syncFeishuDoc(meetingId); setDocMessage('已同步') }
      else { await api().createFeishuDoc(meetingId); setDocMessage('已创建') }
    } catch (error) { setDocMessage(message(error)) }
    finally { setDocBusy(false) }
  }
  async function ask(e: FormEvent) {
    e.preventDefault()
    if (!question.trim() || askBusy) return
    setAskBusy(true); setAnswer('')
    try { setAnswer(await api().askPi(meetingId, question.trim())) }
    catch (error) { setAnswer(message(error)) }
    finally { setAskBusy(false) }
  }
  const doc = state?.document
  return <div className="copilot-body">
    {readError && <p role="alert">{readError}</p>}
    {meetingId ? <>
      <section>
        <div className="copilot-heading"><h3>飞书协作文档</h3>
          {doc && <a className="copilot-link" href={doc.url} target="_blank" rel="noreferrer">打开文档 ↗</a>}
        </div>
        <button className="copilot-button" disabled={!state || docBusy} onClick={() => void sync()}>
          {docBusy ? (doc ? '正在同步…' : '正在创建…') : (doc ? '立即同步' : '新建飞书文档')}
        </button>
        <span className="copilot-status" role="status">{state?.documentError || doc?.error || docMessage}</span>
        {doc?.humanNotes && <details className="copilot-notes"><summary>人工笔记</summary><p>{doc.humanNotes}</p></details>}
      </section>
      <section aria-live="polite">
        <h3>主动提词</h3>
        {state?.cards.length ? state.cards.map(card => <article className="copilot-card" key={card.id}>
          <div className="copilot-heading"><strong>{card.question}</strong><button className="copilot-link" onClick={() => {
            setCardError(''); void api().dismissProactive(meetingId, card.id).catch(e => setCardError(message(e)))
          }}>忽略</button></div>
          <p>{card.status === 'pending' ? '正在整理回答要点…' : card.text}</p>
        </article>) : <p className="copilot-hint">{config?.proactive.enabled ? '对方提出问题时，回答要点会显示在这里。' : '可在助手设置中开启主动提词。'}</p>}
        {cardError && <p role="alert">{cardError}</p>}
      </section>
    </> : <p className="copilot-hint">打开一场会议，即可使用飞书文档和主动提词。</p>}
    <section>
      <h3><label htmlFor="copilot-question">向 pi 提问</label></h3>
      <form onSubmit={ask}>
        <textarea id="copilot-question" rows={2} maxLength={4000} placeholder={meetingId ? '关于这场会议，你想问什么？' : '输入你的问题'} value={question} onChange={e => setQuestion(e.target.value)} />
        <button className="copilot-button" disabled={!config?.agent.enabled || askBusy || !question.trim()}>{askBusy ? '正在回答…' : '提问'}</button>
        {config && !config.agent.enabled && <span className="copilot-status">请在助手设置中启用 pi。</span>}
      </form>
      {answer && <p role="status" className="copilot-answer">{answer}</p>}
    </section>
    {config ? <Settings config={config} onSaved={setConfig} /> : configError
      ? <p role="alert">{configError} <button className="copilot-link" onClick={() => setRetry(n => n + 1)}>重新读取</button></p>
      : <p className="copilot-hint">正在读取设置…</p>}
  </div>
}

function Settings({ config, onSaved }: { config: CopilotConfig; onSaved: (config: CopilotConfig) => void }) {
  const [draft, setDraft] = useState(config)
  const [models, setModels] = useState<string[]>([])
  const [busy, setBusy] = useState<'save' | 'discover'>()
  const [status, setStatus] = useState('')
  function change<K extends 'llm' | 'docSync' | 'knowledge' | 'agent' | 'proactive'>(key: K, values: Partial<CopilotConfig[K]>) {
    setDraft(c => ({ ...c, [key]: { ...c[key], ...values } })); setStatus('')
  }
  async function discover() {
    setBusy('discover'); setStatus('')
    try {
      const ids = await api().discoverModels(draft.llm)
      setModels(ids); setStatus(ids.length ? `检测到 ${ids.length} 个模型，可在模型输入框中选择。` : '接口未返回可用模型。')
    } catch (e) { setModels([]); setStatus(message(e)) }
    finally { setBusy(undefined) }
  }
  async function save(e: FormEvent) {
    e.preventDefault()
    setBusy('save'); setStatus('')
    try { const saved = await api().saveConfig(draft); onSaved(saved); setDraft(saved); setStatus('设置已保存。转写和纪要模型在重启 Yogurt 后生效。') }
    catch (error) { setStatus(message(error)) }
    finally { setBusy(undefined) }
  }
  const modelInput = (label: string, key: 'qaModel' | 'summaryModel' | 'asrModel' | 'fallbackModel') => <label>{label}
    <input value={draft.llm[key]} list="copilot-models" required={key !== 'fallbackModel'} onChange={e => change('llm', { [key]: e.target.value })} />
  </label>
  const effortInput = (label: string, key: 'qaReasoningEffort' | 'summaryReasoningEffort') => <label>{label}
    <select value={draft.llm[key]} onChange={e => change('llm', { [key]: e.target.value as ReasoningEffort })}>
      {reasoningEfforts.map(x => <option key={x} value={x}>{effortNames[x]}</option>)}
    </select>
  </label>
  return <details className="copilot-settings"><summary>助手设置</summary>
    <form onSubmit={save}><fieldset disabled={!!busy}>
      <label className="copilot-check"><input type="checkbox" checked={draft.docSync.mode === 'feishuCli'} onChange={e => change('docSync', { mode: e.target.checked ? 'feishuCli' : 'localMarkdown' })} />开会时自动新建飞书文档</label>
      <label>飞书命令路径<input required value={draft.docSync.feishuCliPath} onChange={e => change('docSync', { feishuCliPath: e.target.value })} /></label>
      <label className="copilot-check"><input type="checkbox" checked={draft.proactive.enabled} onChange={e => change('proactive', { enabled: e.target.checked })} />识别对方问题并生成提词</label>
      <label>提词工具<select value={draft.proactive.provider} onChange={e => change('proactive', { provider: e.target.value as 'magpie' | 'pi' })}><option value="magpie">Magpie 模型</option><option value="pi" disabled={!draft.agent.enabled}>pi 助手</option></select></label>
      <label className="copilot-check"><input type="checkbox" checked={draft.agent.enabled} onChange={e => {
        change('agent', { enabled: e.target.checked })
        if (!e.target.checked && draft.proactive.provider === 'pi') change('proactive', { provider: 'magpie' })
      }} />启用 pi 助手</label>
      <label>pi 命令路径<input required value={draft.agent.cliPath} onChange={e => change('agent', { cliPath: e.target.value })} /></label>
      <label className="copilot-check"><input type="checkbox" checked={draft.knowledge.enabled} onChange={e => change('knowledge', { enabled: e.target.checked })} />回答前检索知识库</label>
      {draft.knowledge.enabled && <label>知识库检索地址<input type="url" required value={draft.knowledge.endpointURL} onChange={e => change('knowledge', { endpointURL: e.target.value })} /></label>}
      <h3>Magpie 模型</h3>
      <label>接口地址<input type="url" required value={draft.llm.baseURL} onChange={e => { setModels([]); change('llm', { baseURL: e.target.value }) }} /></label>
      <label>密钥环境变量名<input value={draft.llm.apiKeyEnv} onChange={e => change('llm', { apiKeyEnv: e.target.value })} /></label>
      <button type="button" className="copilot-button" onClick={() => void discover()}>{busy === 'discover' ? '正在检测…' : '检测可用模型'}</button>
      <datalist id="copilot-models">{models.map(id => <option value={id} key={id} />)}</datalist>
      <div className="copilot-model-row">{modelInput('问答模型', 'qaModel')}{effortInput('问答思维强度', 'qaReasoningEffort')}</div>
      <div className="copilot-model-row">{modelInput('纪要模型', 'summaryModel')}{effortInput('纪要思维强度', 'summaryReasoningEffort')}</div>
      {modelInput('转写模型', 'asrModel')}{modelInput('备用模型（选填）', 'fallbackModel')}
      <button type="submit" className="copilot-button primary">{busy === 'save' ? '正在保存…' : '保存设置'}</button>
    </fieldset><p role="status" className="copilot-hint">{status}</p></form>
  </details>
}
