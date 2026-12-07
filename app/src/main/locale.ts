import { app } from 'electron'
import { matchLocale } from '../shared/i18n'

/** The computer's language, among Yogurt's. YOGURT_SYSTEM_LANGUAGES stands in for the computer's list (tests) */
export function systemLocale(): string {
  const preferred = process.env.YOGURT_SYSTEM_LANGUAGES?.split(',') ?? app.getPreferredSystemLanguages()
  const languages = preferred.map(tag => tag.trim()).filter(Boolean)
  return matchLocale(languages.length ? languages : [app.getLocale()])
}
