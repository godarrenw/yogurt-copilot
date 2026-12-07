import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { reasoningEfforts, type CopilotConfig } from '../shared/copilot'

export const copilotConfigPath = () => join(homedir(), '.config', 'meeting-copilot', 'config.json')

const flash = 'google/models/gemini-flash-latest'
const defaults: CopilotConfig = {
  llm: {
    baseURL: 'http://127.0.0.1:3425/v1', apiKeyEnv: 'MEETING_COPILOT_API_KEY',
    asrModel: flash, summaryModel: flash, qaModel: flash, fallbackModel: '',
    summaryReasoningEffort: 'low', qaReasoningEffort: 'medium',
  },
  docSync: { mode: 'localMarkdown', feishuCliPath: 'lark-cli' },
  knowledge: { enabled: false, endpointURL: 'http://127.0.0.1:8460/search' },
  agent: { enabled: true, cliPath: 'pi' },
  proactive: { enabled: false, provider: 'magpie' },
  roomMode: false,
  contentProtection: true,
}
type Fields = Record<string, unknown>
const fields = (value: unknown): Fields => typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Fields : {}
const invalid = () => new Error('会议助手设置有误，请检查地址、命令路径和所选选项。')
function string(value: unknown, max = 2048) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\x00-\x1f]/.test(value)) throw invalid()
  return value.trim()
}
function url(value: unknown, allowQuery = false) {
  const raw = string(value)
  const u = URL.canParse(raw) ? new URL(raw) : null
  if (!u || !['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.hash || (!allowQuery && u.search)) throw invalid()
  if (allowQuery) return raw
  return raw.replace(/\/+$/, '')
}
function choice<T extends string | boolean>(value: unknown, choices: readonly T[]): T {
  if (!choices.includes(value as T)) throw invalid()
  return value as T
}
const bool = (value: unknown) => choice(value, [true, false])

export function validateLlm(value: unknown): CopilotConfig['llm'] {
  const c = fields(value)
  if (typeof c.apiKeyEnv !== 'string' || !/^(?:[A-Za-z_][A-Za-z0-9_]{0,127})?$/.test(c.apiKeyEnv)) throw invalid()
  return {
    baseURL: url(c.baseURL), apiKeyEnv: c.apiKeyEnv,
    apiKey: c.apiKey === undefined || c.apiKey === '' ? undefined : string(c.apiKey),
    asrModel: string(c.asrModel, 300),
    summaryModel: string(c.summaryModel, 300), qaModel: string(c.qaModel, 300), fallbackModel: c.fallbackModel ? string(c.fallbackModel, 300) : '',
    summaryReasoningEffort: choice(c.summaryReasoningEffort, reasoningEfforts), qaReasoningEffort: choice(c.qaReasoningEffort, reasoningEfforts),
  }
}

function validate(value: unknown): CopilotConfig {
  const c = fields(value)
  const doc = fields(c.docSync), kb = fields(c.knowledge), agent = fields(c.agent), proactive = fields(c.proactive)
  return {
    llm: validateLlm(c.llm),
    docSync: { mode: choice(doc.mode, ['feishuCli', 'localMarkdown']), feishuCliPath: string(doc.feishuCliPath) },
    knowledge: { enabled: bool(kb.enabled), endpointURL: url(kb.endpointURL, true) },
    agent: { enabled: bool(agent.enabled), cliPath: string(agent.cliPath) },
    proactive: { enabled: bool(proactive.enabled), provider: choice(proactive.provider, ['magpie', 'pi']) },
    roomMode: bool(c.roomMode),
    contentProtection: bool(c.contentProtection),
  }
}

function read(file: string): Fields {
  try {
    const obj: unknown = JSON.parse(readFileSync(file, 'utf8'))
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw invalid()
    return obj as Fields
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw new Error('无法读取会议助手配置，请检查 config.json 的格式和权限。')
  }
}

function merge(base: Fields, config: CopilotConfig) {
  const merged: Fields = { ...base, ...config }
  for (const [key, value] of Object.entries(config)) {
    if (typeof value === 'object') merged[key] = { ...fields(base[key]), ...value }
  }
  return merged
}

export function loadCopilotConfig(file: string): CopilotConfig {
  const raw = read(file), llm = fields(raw.llm)
  const section = (k: 'llm' | 'docSync' | 'knowledge' | 'agent' | 'proactive') => ({ ...defaults[k], ...fields(raw[k]) })
  return validate({
    roomMode: raw.roomMode === undefined ? defaults.roomMode : raw.roomMode,
    contentProtection: raw.contentProtection === undefined ? defaults.contentProtection : raw.contentProtection,
    llm: {
      ...section('llm'), qaModel: llm.qaModel || llm.summaryModel || defaults.llm.qaModel,
      summaryReasoningEffort: llm.summaryReasoningEffort ?? defaults.llm.summaryReasoningEffort,
      qaReasoningEffort: llm.qaReasoningEffort ?? defaults.llm.qaReasoningEffort,
    },
    docSync: section('docSync'), agent: section('agent'), knowledge: section('knowledge'), proactive: section('proactive'),
  })
}

export function saveCopilotConfig(file: string, value: unknown): CopilotConfig {
  const config = validate(value)
  const existing = read(file)
  // The shared config also belongs to Meeting Copilot. Preserve its other fields, and
  // supply its required sections when Yogurt is the first app to create the file.
  const base = {
    glossary: { path: '~/.config/meeting-copilot/lexicon.json' },
    audio: { targetProcesses: ['zoom.us', 'Lark', 'Feishu', 'TencentMeeting', 'Google Chrome'], chunkSeconds: 12, roomModeAutoThresholdSeconds: 10 },
    ...existing,
    docSync: { localOutputDir: '~/Documents/MeetingCopilot', ...fields(existing.docSync) },
  }
  const tmp = `${file}.${randomUUID()}.tmp`
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(tmp, JSON.stringify(merge(base, config), null, 2) + '\n', { mode: 0o600 })
    renameSync(tmp, file)
  } catch {
    throw new Error('无法保存会议助手配置，请检查目录的写入权限。')
  } finally { rmSync(tmp, { force: true }) }
  return config
}
