export const reasoningEfforts = ['none', 'low', 'medium', 'high'] as const
export type ReasoningEffort = (typeof reasoningEfforts)[number]

export interface CopilotConfig {
  llm: {
    baseURL: string; apiKeyEnv: string; apiKey?: string
    asrModel: string; summaryModel: string; qaModel: string; fallbackModel: string
    summaryReasoningEffort: ReasoningEffort; qaReasoningEffort: ReasoningEffort
  }
  docSync: { mode: 'feishuCli' | 'localMarkdown'; feishuCliPath: string }
  knowledge: { enabled: boolean; endpointURL: string }
  agent: { enabled: boolean; cliPath: string }
  proactive: { enabled: boolean; provider: 'magpie' | 'pi' }
  roomMode: boolean
  contentProtection: boolean
}

export type CopilotQuickAction = 'catchUp' | 'helpAnswer' | 'refreshBoard'
export type CopilotTestResult = { ok: boolean; latencyMs: number; message: string }

export interface CopilotDocument {
  url: string
  humanNotes: string
  error?: string
}

export interface ProactiveCard {
  id: string
  question: string
  status: 'pending' | 'ready' | 'failed'
  text: string
}

export interface CopilotMeetingState {
  meetingId: string
  document: CopilotDocument | null
  documentError?: string
  cards: ProactiveCard[]
}

export interface CopilotApi {
  createFeishuDoc(id: string): Promise<CopilotDocument>
  syncFeishuDoc(id: string): Promise<CopilotDocument>
  discoverModels(connection: CopilotConfig['llm']): Promise<string[]>
  testConnection(llm: CopilotConfig['llm']): Promise<CopilotTestResult>
  quickAction(meetingId: string, action: CopilotQuickAction): Promise<string>
  getConfig(): Promise<CopilotConfig>
  saveConfig(config: CopilotConfig): Promise<CopilotConfig>
  askPi(meetingId: string | null, question: string): Promise<string>
  dismissProactive(meetingId: string, cardId: string): Promise<void>
  getState(meetingId: string): Promise<CopilotMeetingState>
  onState(cb: (state: CopilotMeetingState) => void): () => void
}
