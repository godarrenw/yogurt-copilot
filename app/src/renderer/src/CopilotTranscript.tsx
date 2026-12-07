import { useEffect, useMemo, useRef, useState } from 'react'
import { AUDIO_SPEAKER } from '../../shared/audioUpload'
import { micVoice } from '../../shared/micVoice'
import { clock } from '../../shared/transcript'
import type { MeetingView, NoteView, Segment } from '../../shared/types'
import { ArrowDown, AudioLines, Pencil } from './components/Icons'
import { NoteAutosave, registerAutosave } from './noteAutosave'
import { mergeNoteView } from './noteMerge'
import { useFollowLatest } from './useFollowLatest'

type Line = Omit<Segment, 'id'>
const lineKey = (line: Line) => `${line.track}:${line.startMs}`
function speaker(line: Line) {
  if (line.speaker === AUDIO_SPEAKER) return '导入音频'
  const raw = line.track === 'me' ? micVoice(line) || '我' : line.speaker || '对方'
  const normalized = ['Them', 'Other', '别的', '其他'].includes(raw) ? '对方' : raw === 'Me' ? '我' : raw
  return normalized.replace(/^Speaker (\d+)$/i, '发言人 $1')
}

function Scratchpad({ id }: { id: string }) {
  const note = useRef<NoteView | undefined>(undefined)
  const [text, setText] = useState('')
  const [ready, setReady] = useState(false)
  const [error, setError] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [, redraw] = useState(0)
  const saver = useMemo(() => new NoteAutosave(
    edit => window.yogurt.notes.setMine(id, edit.text, edit.revision),
    edit => window.yogurt.notes.flushSync(id, 'mine', edit.text, edit.revision),
  ), [id])
  useEffect(() => {
    saver.changed = () => redraw(n => n + 1)
    return registerAutosave(saver)
  }, [saver])
  useEffect(() => {
    let active = true, received = false
    function apply(incoming: NoteView) {
      const merged = mergeNoteView(note.current, incoming)
      note.current = merged.view
      saver.seed(merged.view.mine, incoming.saves?.mine)
      if (merged.resaveMine) saver.change(merged.view.mine)
      setText(merged.view.mine); setError(false); setReady(true)
    }
    const off = window.yogurt.notes.onChange(v => { if (v.meetingId === id) { received = true; apply(v) } })
    void window.yogurt.notes.get(id).then(v => { if (active && !received) apply(v) },
      () => { if (active && !received) setError(true) })
    return () => { active = false; off() }
  }, [id, saver, attempt])
  function edit(value: string) {
    if (!note.current) return
    note.current = { ...note.current, mine: value }
    setText(value); saver.change(value)
  }
  return <section className="cs-scratch">
    <div className="cs-heading"><h2><Pencil /><label htmlFor="cs-note">随手批注</label></h2>
      <span className="cs-hint" role="status">{ready && (saver.status === 'saving' ? '正在保存…' : saver.status === 'saved' ? '已保存' : '')}</span></div>
    <textarea id="cs-note" value={text} disabled={!ready} rows={3} placeholder="记下想法、疑问或待办…"
      onChange={e => edit(e.target.value)} onBlur={() => void saver.flush()} />
    {error && <p className="cs-error" role="alert">批注读取失败。 <button onClick={() => setAttempt(n => n + 1)}>重试</button></p>}
    {saver.status === 'failed' && <p className="cs-error" role="alert">{saver.reason === 'too-long' ? '批注过长，请分段精简。' : '批注未保存。'}
      <button onClick={() => void saver.flush()}>重新保存</button></p>}
  </section>
}

export function CopilotTranscript({ meeting }: { meeting: MeetingView }) {
  const id = meeting.id
  const [lines, setLines] = useState<Line[]>([])
  const [loaded, setLoaded] = useState(false)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const scroll = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const follow = useFollowLatest(scroll, content, meeting.state === 'recording')
  useEffect(() => {
    let version = 0
    let arriving: Map<string, Line> | undefined
    const api = window.yogurt.transcript
    const read = async () => {
      const request = ++version
      const buffer = new Map<string, Line>()
      arriving = buffer
      try {
        const saved = await api.get(id)
        if (request !== version) return
        // Replace the snapshot wholesale, retaining only events that arrived during this read.
        const latest = new Map<string, Line>(saved.map(l => [lineKey(l), l]))
        for (const [key, line] of buffer) if (!latest.has(key)) latest.set(key, line)
        setLines([...latest.values()].filter(l => !l.hidden).sort((a, b) => a.startMs - b.startMs))
        setLoaded(true); setFailed(false)
      } catch { if (request === version) setFailed(true) }
      finally { if (request === version) arriving = undefined }
    }
    const changed = (meetingId: string) => { if (meetingId === id) void read() }
    const off = api.onSegment(l => {
      if (l.meetingId !== id || l.hidden) return
      const key = lineKey(l)
      arriving?.set(key, l)
      setLines(previous => {
        if (!previous.length || l.startMs > previous[previous.length - 1].startMs) return [...previous, l]
        return [...previous.filter(row => lineKey(row) !== key), l].sort((a, b) => a.startMs - b.startMs)
      })
    })
    const replaced = api.onReplaced(changed)
    const renamed = api.onSpeakers(changed)
    void read()
    return () => { version++; off(); replaced(); renamed() }
  }, [id, attempt])

  const blank = meeting.transcriptionDeferred ? '这场会议将在录制结束后转写。'
    : meeting.state === 'recording' ? '正在等待第一段发言…' : '这场会议暂无转写。'
  return <div className="cs-left">
    <section className="cs-transcript" aria-labelledby="cs-transcript-title">
      <div className="cs-heading"><h2 id="cs-transcript-title"><AudioLines />实时转写</h2>
        {follow.behind && <button className="cs-link" onClick={follow.latest}><ArrowDown size={13} />回到最新</button>}</div>
      <div className="cs-lines" ref={scroll} tabIndex={0} aria-label="转写内容"><div ref={content}>
        {failed && <p className="cs-error" role="alert">读取转写失败。 <button onClick={() => setAttempt(n => n + 1)}>重试</button></p>}
        {!failed && !lines.length && <p className="cs-hint">{loaded ? blank : '正在读取转写…'}</p>}
        {lines.map(line => <article className="cs-utterance" key={lineKey(line)}>
          <header><strong>{speaker(line)}</strong><span>{clock(line.startMs)}</span></header><p>{line.text}</p>
        </article>)}
      </div></div>
    </section>
    <Scratchpad id={id} />
  </div>
}
