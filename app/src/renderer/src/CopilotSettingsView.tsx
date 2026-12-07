import { useEffect, useId, useState, type FormEvent } from 'react'
import { reasoningEfforts, type CopilotConfig, type ReasoningEffort } from '../../shared/copilot'

const presets = [
  { label: '本机 Magpie', url: 'http://127.0.0.1:3425/v1', env: 'MEETING_COPILOT_API_KEY' },
  { label: 'OpenAI', url: 'https://api.openai.com/v1', env: 'OPENAI_API_KEY' },
  { label: 'DeepSeek', url: 'https://api.deepseek.com/v1', env: 'DEEPSEEK_API_KEY' },
  { label: '自定义', url: '', env: '' },
] as const

type Settings = CopilotConfig & { glossary?: { path: string } }
type Llm = CopilotConfig['llm']
type Notice = { text: string; error?: boolean }
const effortNames: Record<ReasoningEffort, string> = { none: '关闭', low: '低', medium: '中', high: '高' }

function NoticeLine({ notice }: { notice?: Notice }) {
  return notice ? <p className={notice.error ? 'cs-error' : 'cs-hint'} role={notice.error ? 'alert' : 'status'}>{notice.text}</p> : null
}

function ModelField({ label, value, models, onChange, optional }: {
  label: string; value: string; models: string[]; onChange: (value: string) => void; optional?: boolean
}) {
  const id = useId()
  const [manual, setManual] = useState(false)
  const choices = [...new Set([value, ...models].filter(Boolean))]
  // Model identifiers from the backend cannot contain tabs.
  const custom = '\tmanual'
  const editing = manual || (!value && !optional)
  return <div className="cs-field">
    <label htmlFor={id}>{label}</label>
    <select id={id} value={editing ? custom : value} onChange={event => {
      const choice = event.target.value
      setManual(choice === custom)
      if (choice !== custom) onChange(choice)
    }}>
      {optional && <option value="">不使用</option>}
      {choices.map(model => <option key={model} value={model}>{model}</option>)}
      <option value={custom}>手动输入</option>
    </select>
    {editing && <input aria-label={`手动输入${label}`} placeholder="输入模型名称" value={value}
      maxLength={300} spellCheck={false} onChange={e => onChange(e.target.value)} />}
  </div>
}

function EffortField({ label, value, onChange }: {
  label: string; value: ReasoningEffort; onChange: (value: ReasoningEffort) => void
}) {
  return <label className="cs-field">{label}
    <select value={value} onChange={e => onChange(e.target.value as ReasoningEffort)}>
      {reasoningEfforts.map(effort => <option key={effort} value={effort}>{effortNames[effort]}</option>)}
    </select>
  </label>
}

function Toggle({ label, checked, onChange }: { label: string; checked: boolean; onChange: (checked: boolean) => void }) {
  return <label className="cs-toggle"><span>{label}</span>
    <input type="checkbox" role="switch" checked={checked} onChange={event => onChange(event.target.checked)} />
  </label>
}

function presetFor(url: string) {
  return presets.find(preset => preset.url === url.trim().replace(/\/+$/, '')) ?? presets[3]
}

function originOf(url: string) {
  try { return new URL(url).origin } catch { return '' }
}

export function CopilotSettingsView() {
  const [config, setConfig] = useState<Settings>()
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let active = true
    void window.yogurt.copilot.getConfig().then(
      value => { if (active) setConfig(value) },
      () => { if (active) setFailed(true) },
    )
    return () => { active = false }
  }, [attempt])
  return <section className="cs-settings" lang="zh-CN" aria-label="模型与设置">
    <h1>模型与设置</h1>
    {config ? <SettingsForm initial={config} /> : failed ? <>
      <p className="cs-error" role="alert">读取设置失败，请检查配置文件后重试。</p>
      <button type="button" onClick={() => { setFailed(false); setAttempt(n => n + 1) }}>重新读取</button>
    </> : <p className="cs-hint" role="status">正在读取设置…</p>}
  </section>
}

function SettingsForm({ initial }: { initial: Settings }) {
  const [draft, setDraft] = useState(initial)
  const [models, setModels] = useState<string[]>([])
  const [showKey, setShowKey] = useState(false)
  const [busy, setBusy] = useState<'save' | 'discover' | 'test'>()
  const [connection, setConnection] = useState<Notice>()
  const [saved, setSaved] = useState<Notice>()
  const llm = draft.llm
  const preset = presetFor(llm.baseURL)
  const api = window.yogurt.copilot
  function update(patch: Partial<Settings>) {
    setDraft(current => ({ ...current, ...patch }))
    setSaved(undefined)
  }
  function updateLlm(patch: Partial<Llm>) {
    setConnection(undefined)
    if ('baseURL' in patch || 'apiKeyEnv' in patch || 'apiKey' in patch) setModels([])
    update({ llm: { ...llm, ...patch } })
  }
  function changeEndpoint(baseURL: string, env?: string) {
    const changedOrigin = originOf(llm.baseURL) !== originOf(baseURL)
    if (changedOrigin) setShowKey(false)
    updateLlm({ baseURL, ...(changedOrigin && { apiKey: undefined, apiKeyEnv: '' }), ...(env !== undefined && { apiKeyEnv: env }) })
  }
  async function check(kind: 'discover' | 'test') {
    if (busy) return
    setBusy(kind)
    setConnection(undefined)
    try {
      if (kind === 'discover') {
        const ids = [...new Set(await api.discoverModels(llm))]
        setModels(ids)
        setConnection({ text: ids.length ? `检测到 ${ids.length} 个模型。` : '服务未返回模型，可手动输入模型名称。' })
      } else {
        const result = await api.testConnection(llm)
        setConnection(result.ok ? { text: `连接成功，耗时 ${result.latencyMs} 毫秒。` }
          : { text: /[\u3400-\u9fff]/.test(result.message) ? result.message : '连接失败，请检查接口地址、密钥和问答模型。', error: true })
      }
    } catch {
      if (kind === 'discover') setModels([])
      setConnection({ text: kind === 'discover' ? '未能读取模型列表，请检查接口地址和密钥。' : '连接失败，请检查接口地址和密钥。', error: true })
    } finally { setBusy(undefined) }
  }
  async function save(event: FormEvent) {
    event.preventDefault()
    if (busy) return
    setSaved(undefined)
    setBusy('save')
    try {
      const next: Settings = await api.saveConfig(draft)
      setDraft(next)
      setShowKey(false)
      setSaved({ text: '设置已保存。' })
    } catch { setSaved({ text: '保存失败，请检查接口地址、模型名称、环境变量名和文件路径。', error: true }) }
    finally { setBusy(undefined) }
  }
  return <form className="cs-settings-form" autoComplete="off" onSubmit={save} noValidate>
    <fieldset className="cs-settings-fields" disabled={!!busy}>
      <section className="cs-settings-section" aria-labelledby="cs-presets-title">
        <h2 id="cs-presets-title">服务预设</h2>
        <div className="cs-presets">
          {presets.map(choice => <button type="button" key={choice.label} aria-pressed={choice === preset}
            onClick={() => { if (choice !== preset) changeEndpoint(choice.url, choice.env) }}>{choice.label}</button>)}
        </div>
      </section>
      <section className="cs-settings-section" aria-labelledby="cs-connection-title">
        <h2 id="cs-connection-title">接口与密钥</h2>
        <div className="cs-settings-grid">
          <label className="cs-field cs-wide">接口地址
            <input type="url" spellCheck={false} value={llm.baseURL} onChange={e => changeEndpoint(e.target.value)} />
          </label>
          <div className="cs-field">
            <label htmlFor="cs-api-key">接口密钥</label>
            <div className="cs-secret">
              <input id="cs-api-key" type={showKey ? 'text' : 'password'} value={llm.apiKey ?? ''} spellCheck={false}
                autoComplete="off" onChange={e => updateLlm({ apiKey: e.target.value || undefined })} />
              <button type="button" aria-label={showKey ? '隐藏密钥' : '显示密钥'} aria-pressed={showKey}
                onClick={() => setShowKey(v => !v)}>{showKey ? '隐藏' : '显示'}</button>
            </div>
          </div>
          <label className="cs-field">密钥环境变量
            <input value={llm.apiKeyEnv} spellCheck={false} onChange={e => updateLlm({ apiKeyEnv: e.target.value })} />
          </label>
        </div>
        <div className="cs-settings-actions">
          <button type="button" onClick={() => void check('discover')}>{busy === 'discover' ? '正在检测…' : '检测可用模型'}</button>
          <button type="button" onClick={() => void check('test')}>{busy === 'test' ? '正在测试…' : '测试连通性'}</button>
        </div>
        <NoticeLine notice={connection} />
      </section>
      <section className="cs-settings-section" aria-labelledby="cs-models-title">
        <h2 id="cs-models-title">模型与思维强度</h2>
        <div className="cs-settings-grid">
          <ModelField label="问答模型" value={llm.qaModel} models={models} onChange={qaModel => updateLlm({ qaModel })} />
          <EffortField label="问答思维强度" value={llm.qaReasoningEffort} onChange={qaReasoningEffort => updateLlm({ qaReasoningEffort })} />
          <ModelField label="纪要模型" value={llm.summaryModel} models={models} onChange={summaryModel => updateLlm({ summaryModel })} />
          <EffortField label="纪要思维强度" value={llm.summaryReasoningEffort} onChange={summaryReasoningEffort => updateLlm({ summaryReasoningEffort })} />
          <ModelField label="转写模型" value={llm.asrModel} models={models} onChange={asrModel => updateLlm({ asrModel })} />
          <ModelField label="备用模型" value={llm.fallbackModel} models={models} optional onChange={fallbackModel => updateLlm({ fallbackModel })} />
        </div>
      </section>
      <section className="cs-settings-section" aria-labelledby="cs-privacy-title">
        <h2 id="cs-privacy-title">协作与隐私</h2>
        <div className="cs-settings-toggles">
          <Toggle label="自动新建飞书文档" checked={draft.docSync.mode === 'feishuCli'}
            onChange={on => update({ docSync: { ...draft.docSync, mode: on ? 'feishuCli' : 'localMarkdown' } })} />
          <Toggle label="主动提词" checked={draft.proactive.enabled}
            onChange={enabled => update({ proactive: { ...draft.proactive, enabled } })} />
          <Toggle label="检索 lark-brain 知识库" checked={draft.knowledge.enabled}
            onChange={enabled => update({ knowledge: { ...draft.knowledge, enabled } })} />
          <Toggle label="启用 pi 助手" checked={draft.agent.enabled}
            onChange={enabled => update({ agent: { ...draft.agent, enabled },
              ...(!enabled && draft.proactive.provider === 'pi' && { proactive: { ...draft.proactive, provider: 'magpie' } }) })} />
          <Toggle label="共享屏幕时隐藏悬浮窗" checked={draft.contentProtection}
            onChange={contentProtection => update({ contentProtection })} />
          <Toggle label="默认开启线下房间模式" checked={draft.roomMode} onChange={roomMode => update({ roomMode })} />
        </div>
        <div className="cs-settings-grid">
          <label className="cs-field">lark-cli 路径
            <input value={draft.docSync.feishuCliPath} spellCheck={false}
              onChange={e => update({ docSync: { ...draft.docSync, feishuCliPath: e.target.value } })} />
          </label>
          <label className="cs-field">词表路径（lexicon.json）
            <input value={draft.glossary?.path ?? ''} readOnly={!draft.glossary} spellCheck={false}
              placeholder="在配置文件中查看或修改" aria-describedby={draft.glossary ? undefined : 'cs-lexicon-help'}
              onChange={e => { if (draft.glossary) update({ glossary: { ...draft.glossary, path: e.target.value } }) }} />
          </label>
        </div>
        {!draft.glossary && <p className="cs-hint" id="cs-lexicon-help">词表路径可在 ~/.config/meeting-copilot/config.json 的 glossary.path 中设置。</p>}
      </section>
      <div className="cs-settings-footer">
        <button className="cs-primary" type="submit">{busy === 'save' ? '正在保存…' : '保存设置'}</button>
        <NoticeLine notice={saved} />
      </div>
    </fieldset>
  </form>
}
