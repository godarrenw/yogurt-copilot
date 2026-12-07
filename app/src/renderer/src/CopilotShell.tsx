import { useCallback, useEffect, useState } from 'react'
import type { Access, MeetingView, PermissionStatus } from '../../shared/types'
import { viaSystemSettings } from '../../shared/onboarding'
import { AudioLines, Plus, Settings, Square, Trash2 } from './components/Icons'
import { CopilotMeetingView } from './CopilotMeetingView'
import { CopilotSettingsView } from './CopilotSettingsView'
import { loadUpTo } from './paging'
import './copilot-shell.css'

const date = new Intl.DateTimeFormat('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })
const pageSize = 40
const titleOf = (m: MeetingView) => m.titleSource === 'generic' || !m.title.trim() ? (m.app ? `${m.app} 会议` : '未命名会议') : m.title
const permissionNames = { mic: '麦克风', systemAudio: '系统录音', accessibility: '辅助功能' } as const
const accessNames: Record<Access, string> = { granted: '已允许', denied: '未允许', asked: '已申请', restricted: '受系统限制', unknown: '待授权' }
type Permission = keyof typeof permissionNames

function Permissions() {
  const [status, setStatus] = useState<PermissionStatus>()
  const [pending, setPending] = useState<Permission>()
  const [error, setError] = useState('')
  useEffect(() => {
    let generation = 0
    const read = async () => {
      const version = ++generation
      try {
        const next = await window.yogurt.permissions.status()
        if (generation === version) { setStatus(next); setError('') }
      } catch { if (generation === version) setError('权限读取失败，可点击权限重试。') }
    }
    void read()
    window.addEventListener('focus', read)
    return () => { generation++; window.removeEventListener('focus', read) }
  }, [])
  async function change(kind: Permission) {
    setPending(kind); setError('')
    try {
      const api = window.yogurt.permissions
      const current = (await api.status())[kind]
      if (current === 'granted' || viaSystemSettings(kind, current)) await api.open(kind)
      else await api.request(kind)
      setStatus(await api.status())
    } catch { setError('无法更改权限，请检查系统设置。') }
    finally { setPending(undefined) }
  }
  return <div className="cs-access">
    {error && <p className="cs-error" role="alert">{error}</p>}
    <div className="cs-pills" aria-label="系统权限">{(Object.keys(permissionNames) as Permission[]).map(kind => {
      const label = permissionNames[kind] + ' · ' + (status ? accessNames[status[kind]] : '读取中')
      return <button key={kind} title={label} aria-label={label} data-access={status?.[kind]}
        disabled={!!pending} onClick={() => void change(kind)}><i aria-hidden="true" />{permissionNames[kind]}</button>
    })}</div>
  </div>
}

type History = { rows: MeetingView[]; activeId?: string; more: boolean }

export function CopilotShell() {
  const [history, setHistory] = useState<History>()
  const [historyError, setHistoryError] = useState('')
  const [page, setPage] = useState(pageSize)
  const [reload, setReload] = useState(0)
  const [selected, select] = useState<string>()
  const [settings, setSettings] = useState(false)
  const [busy, setBusy] = useState(false)
  const [loading, setLoading] = useState(false)
  const [message, setMessage] = useState('')
  const refresh = useCallback(() => setReload(n => n + 1), [])
  useEffect(() => {
    let version = 0
    const read = async () => {
      const request = ++version
      setLoading(true)
      const api = window.yogurt
      try {
        const [list, widget] = await Promise.all([
          loadUpTo(api.meetings.cards, page, pageSize), api.widget.state(),
        ])
        const rows: MeetingView[] = list.cards
        const activeId = widget?.kind === 'recording' ? widget.meetingId : rows.find(m => m.state === 'recording')?.id
        // A resumed recording or a note opened from the system menu may predate the visible page.
        for (const id of new Set([activeId, selected])) {
          if (!id || rows.some(m => m.id === id)) continue
          const m = await api.meetings.get(id)
          if (m && m.trashedAt == null) rows.push(m)
        }
        if (version === request) { setHistory({ rows, activeId, more: list.more }); setHistoryError('') }
      } catch { if (version === request) setHistoryError('读取会议列表失败。') }
      finally { if (version === request) setLoading(false) }
    }
    const off = window.yogurt.meetings.onChange(read)
    void read()
    return () => { version++; off() }
  }, [page, selected, reload])

  useEffect(() => {
    let current = true
    function route(path: string) {
      if (path.startsWith('/note/')) { select(path.slice(6)); setSettings(false) }
      else if (path.startsWith('/settings')) setSettings(true)
    }
    const off = window.yogurt.nav.onGo(path => { current = false; route(path) })
    void window.yogurt.nav.current().then(path => { if (current) route(path) }, () => {})
    return () => { current = false; off() }
  }, [])

  const activeId = history?.activeId
  const meeting = history?.rows.find(m => m.id === selected) ?? history?.rows.find(m => m.id === activeId) ?? history?.rows[0]
  async function record() {
    if (busy) return
    setBusy(true); setMessage('')
    try {
      if (activeId) window.yogurt.meetings.stop(activeId)
      else {
        const result = await window.yogurt.meetings.start(null)
        if ('error' in result) { setMessage('会议未能开始，请重试。'); return }
        select(result.id); setSettings(false)
      }
      refresh()
    } catch { setMessage(activeId ? '结束录制失败，请重试。' : '开始会议失败，请重试。') }
    finally { setBusy(false) }
  }
  async function trash(id: string) {
    setBusy(true); setMessage('')
    try {
      const result = await window.yogurt.meetings.trash(id)
      if (result === 'trashed' || result === 'missing') {
        if (id === selected) select(undefined)
        refresh()
      } else {
        setMessage(result === 'recording' ? '请先结束这场会议的录制。' : result === 'save-pending' ? '会议仍在保存，请稍后再试。' : '移入回收站失败，请重试。')
      }
    } catch { setMessage('移入回收站失败，请重试。') }
    finally { setBusy(false) }
  }

  return <div className="cs-shell" lang="zh-CN" dir="ltr">
    <aside className="cs-sidebar" aria-label="会议导航">
      <div className="cs-brand"><AudioLines size={22} /><strong>会议手记</strong></div>
      <button className="cs-record" data-recording={!!activeId} disabled={busy || !history}
        onClick={() => void record()}>{activeId ? <Square size={13} fill="currentColor" /> : <Plus size={17} />}{activeId ? '结束录制' : '开始会议'}</button>
      {message && <p className="cs-side-message cs-error" role="alert">{message}</p>}
      <h2 className="cs-history-heading">会议历史</h2>
      <nav className="cs-history" aria-label="会议历史">
        {historyError && <p className="cs-error" role="alert">{historyError} <button onClick={refresh}>重试</button></p>}
        {!history && !historyError && <p className="cs-hint">正在读取…</p>}
        {history?.rows.length === 0 && <p className="cs-hint">暂无会议</p>}
        {history?.rows.map(m => <div key={m.id} className="cs-row" data-current={!settings && meeting?.id === m.id}>
          <button className="cs-meeting-link" title={titleOf(m)} aria-current={!settings && meeting?.id === m.id ? 'page' : undefined}
            onClick={() => { select(m.id); setSettings(false); setMessage('') }}>
            <strong>{titleOf(m)}</strong>
            <span>{m.id === activeId && <i className="cs-live-dot" aria-label="录制中" />}{date.format(m.startedAt)}</span>
          </button>
          <button className="cs-trash cs-icon" disabled={busy || m.id === activeId} title="移入回收站" aria-label={`将「${titleOf(m)}」移入回收站`}
            onClick={() => void trash(m.id)}><Trash2 size={14} /></button>
        </div>)}
        {history?.more && <button className="cs-more" disabled={loading} onClick={() => setPage(n => n + pageSize)}>显示更早的会议</button>}
      </nav>
      <footer className="cs-side-footer">
        <button className="cs-settings-link" aria-current={settings ? 'page' : undefined}
          onClick={() => setSettings(v => !v)}><Settings size={17} />模型与设置</button>
        <Permissions />
      </footer>
    </aside>
    {settings ? <CopilotSettingsView /> : meeting
      ? <CopilotMeetingView key={meeting.id} meeting={meeting} title={titleOf(meeting)} />
      : <main className="cs-empty"><AudioLines size={30} /><h1>{history ? '开始第一场会议' : '会议手记'}</h1>
        <p>{historyError || (history ? '点击左侧「开始会议」，即可录制并查看实时转写。' : '正在读取会议…')}</p></main>}
  </div>
}
