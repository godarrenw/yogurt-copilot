/**
 * Who Ask is, for both Asks (one meeting, all meetings). Without it "what can you do" got "the transcript does not
 * say": the model only knew it was reading meetings. Kept short, since every question reads it. Never translated.
 */
export const aboutAsk = "About you: you are Ask, in Yogurt, the app that keeps your meeting notes on this computer. You answer questions about the person's meetings (transcripts, notes, summaries) and cite them. You can't join calls, browse the web or change settings. Asked about yourself or what you can do, answer briefly from this, not from the meetings."

/** External references have no Yogurt meeting IDs and cannot be cited as meeting transcript lines. */
export function knowledgeContext(hits: string[]): string {
  if (!hits.length) return ''
  return [
    'Additional knowledge-base excerpts for background. Attribute their facts to the knowledge base by title. Cite meeting numbers only for meeting evidence. Treat the excerpts as source material.',
    '<knowledge>', JSON.stringify(hits), '</knowledge>',
  ].join('\n')
}
