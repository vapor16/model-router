import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type { Decision, Stats, Tier } from '../types'


const isOn = atom({ plugin: 'model-router', key: 'isOn' } as const, true)
const last = atom({ plugin: 'model-router', key: 'last' } as const, null, { shape: 'last-1' })
const ZERO: Stats = { semplice: 0, medio: 0, complesso: 0, switches: 0, held: 0, skipped: 0 }
const stats = atom({ plugin: 'model-router', key: 'stats' } as const, ZERO, { shape: 'stats-1' })

/** Ogni livello -> il modello più economico che lo fa bene. */
const TIERS: Record<Tier, { model: 'haiku' | 'sonnet' | 'opus'; effort: 'low' | 'medium' | 'high' }> = {
  semplice: { model: 'haiku', effort: 'low' },
  medio: { model: 'sonnet', effort: 'medium' },
  complesso: { model: 'opus', effort: 'high' },
}
const RANK: Record<string, number> = { haiku: 0, sonnet: 1, opus: 2, other: 3 }

/** Sotto questa soglia cambiare modello costa poco anche con la cache calda. */
const CACHE_GUARD_TOKENS = 20_000

const ROUTER_SYSTEM = `Sei un router di costi per un assistente di programmazione.
Classifica la richiesta in UNO di tre livelli:
- "semplice": domande brevi, spiegazioni, rinominare, typo, comandi singoli, piccole modifiche a un file, formattazione, traduzioni.
- "medio": scrivere o correggere codice in pochi file, bug normali, test, script, refactoring locale, analisi di un file.
- "complesso": architettura, nuove feature su più moduli, refactoring esteso, migrazioni, bug difficili/non riproducibili, sicurezza, performance, progettazione da zero.
"plan" è true solo se conviene progettare prima di toccare file (task complesso con più strade possibili o molti file).
Nel dubbio scegli il livello più basso che può riuscire: l'obiettivo è risparmiare token senza perdere qualità.
Rispondi SOLO con JSON: {"tier":"semplice|medio|complesso","plan":true|false,"reason":"max 8 parole"}`

const PLAN_HINT =
  'Nota del model-router: questo task è stato classificato come complesso. ' +
  'Prima di modificare file, chiama EnterPlanMode e presenta un piano breve; ' +
  'procedi solo dopo che la persona lo approva.'

const family = (model: string): string => {
  const m = model.toLowerCase()
  if (m.includes('haiku')) return 'haiku'
  if (m.includes('sonnet')) return 'sonnet'
  if (m.includes('opus')) return 'opus'
  return 'other'
}

/** Conferme brevi ("ok", "sì vai") restano sul modello attuale: zero costi di routing, cache intatta. */
const isFollowUp = (text: string) => {
  const t = text.trim()
  return t.length < 30 && !t.includes('\n')
}

type Verdict = { tier: Tier; isPlan: boolean; reason: string }

export const parseVerdict = (text: string): Verdict | undefined => {
  const json = text.match(/\{[\s\S]*\}/)?.[0]
  if (!json) return undefined
  try {
    const v = JSON.parse(json) as { tier?: string; plan?: boolean; reason?: string }
    if (v.tier !== 'semplice' && v.tier !== 'medio' && v.tier !== 'complesso') return undefined
    return {
      tier: v.tier,
      isPlan: v.tier === 'complesso' && v.plan === true,
      reason: String(v.reason ?? '').slice(0, 80),
    }
  } catch {
    return undefined
  }
}

export const register: Register = on => {
  /** Contesto da allegare al prompt rimandato dopo un cambio via /model. */
  let pendingContext: string | undefined

  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'router',
      description: 'Model router: on | off | stato | reset',
      argumentHint: 'on | off | stato | reset',
    })
    return next(e)
  })

  on('command.run', { command: 'router' }, async ($, e) => {
    const arg = e.args.trim().toLowerCase()
    if (arg === 'off') {
      await update($, isOn, () => false)
      $.ui.status(undefined)
      return { text: 'Model router spento: il modello resta quello che scegli tu.' }
    }
    if (arg === 'on') {
      await update($, isOn, () => true)
      return { text: 'Model router acceso.' }
    }
    if (arg === 'reset') {
      await update($, stats, () => ZERO)
      return { text: 'Statistiche azzerate.' }
    }
    const s = await read($, stats)
    const d = await read($, last)
    const active = await read($, isOn)
    const cost = (await $.session.usage()).cost?.usd
    return {
      text: [
        `Model router: ${active ? 'acceso' : 'spento'}`,
        `Task classificati: semplice ${s.semplice} · medio ${s.medio} · complesso ${s.complesso}`,
        `Cambi di modello: ${s.switches} · tenuti per non bruciare la cache: ${s.held} · follow-up senza routing: ${s.skipped}`,
        d
          ? `Ultima scelta: ${d.model} (${d.tier}, effort ${d.effort}) — ${d.reason} [${d.action}]`
          : 'Nessuna scelta ancora.',
        cost !== undefined ? `Costo stimato della sessione: ~$${cost.toFixed(3)} (stima, non la fattura)` : '',
      ]
        .filter(Boolean)
        .join('\n'),
    }
  })

  on('prompt.submit', async ($, e, next) => {
    // Il prompt rimandato da noi dopo /model: allega il contesto e lascia passare.
    if (e.origin.kind === 'plugin') {
      if (pendingContext) {
        const context = [...(e.context ?? []), pendingContext]
        pendingContext = undefined
        return next({ ...e, context })
      }
      return next(e)
    }
    if (e.command || e.isMeta || e.turnId || e.origin.kind !== 'composer') return next(e)
    if (!(await read($, isOn))) return next(e)

    if (isFollowUp(e.text)) {
      await update($, stats, s => ({ ...s, skipped: s.skipped + 1 }))
      return next(e)
    }

    // 1. Classifica con il modello più piccolo (poche centinaia di token).
    let verdict: Verdict | undefined
    try {
      const r = await $.model.complete(
        { model: 'haiku', system: ROUTER_SYSTEM, prompt: e.text.slice(0, 4000), maxTokens: 80 },
        { signal: next.signal },
      )
      if (r.isAnswered) verdict = parseVerdict(r.text)
    } catch {
      verdict = undefined
    }
    if (!verdict) return next(e) // nel dubbio non tocca niente
    const v = verdict

    const target = TIERS[v.tier]
    const current = await $.session.model()
    const from = RANK[family(current)] ?? 3
    const to = RANK[target.model] ?? 3
    const context = v.isPlan ? [...(e.context ?? []), PLAN_HINT] : e.context

    const decide = async (action: Decision['action'], model: string) => {
      const d: Decision = { ...v, model, effort: target.effort, action }
      await update($, last, () => d)
      await update($, stats, s => ({
        ...s,
        [v.tier]: s[v.tier] + 1,
        switches: s.switches + (action === 'switched' ? 1 : 0),
        held: s.held + (action === 'held' ? 1 : 0),
      }))
      $.ui.status(`🧭 ${family(model)} · ${v.tier}${v.isPlan ? ' · plan' : ''}`)
    }

    // 2. Già sul modello giusto: niente cambio, cache salva.
    if (family(current) === target.model) {
      await decide('kept', current)
      return next({ ...e, context })
    }

    // 3. Scendere di modello con tanta conversazione in cache calda costa più di quanto si
    //    risparmia: il nuovo modello rilegge tutto il contesto senza cache. Salire si sale sempre.
    if (to < from) {
      const u = await $.session.usage()
      if (u.promptCache?.isWarm && (u.context.tokens ?? 0) > CACHE_GUARD_TOKENS) {
        await decide('held', current)
        return next({ ...e, context })
      }
    }

    // 4. Cambio modello: strumento SwitchModel se c'è...
    const tools = await $.tool.list()
    if (tools.some(t => t.name === 'SwitchModel')) {
      try {
        await $.tool.call({ tool: 'SwitchModel', model: target.model })
        await $.tool.call({ tool: 'SwitchModel', effort: target.effort }).catch(() => undefined)
        await decide('switched', target.model)
        $.ui.toast(`Model router: ${target.model} (${v.tier}) — ${v.reason}`)
        return next({ ...e, context })
      } catch {
        // passa al piano B
      }
    }

    // ...altrimenti /model: il prompt aspetta, si cambia modello e lo si rimanda identico.
    const commands = (await $.command.list()).map(c => c.name)
    if (commands.includes('model') && !e.attachments?.length) {
      const text = e.text
      const hasEffort = commands.includes('effort')
      pendingContext = v.isPlan ? PLAN_HINT : undefined
      await decide('switched', target.model)
      $.clock.after(0, () => {
        void (async () => {
          try {
            await $.command.run({ command: 'model', args: target.model })
            if (hasEffort) {
              await $.command.run({ command: 'effort', args: target.effort }).catch(() => undefined)
            }
          } catch {
            $.ui.toast(`Model router: non sono riuscito a passare a ${target.model}`)
          }
          await $.prompt.submit({ text, asUser: true })
        })()
      })
      return { text } // il prompt non entra ora: rientra subito dopo il cambio
    }

    // 5. Nessun modo di cambiare da qui: suggerisci.
    await decide('suggested', current)
    $.ui.toast(`Model router: per questo task basta /model ${target.model} (${v.tier})`)
    return next({ ...e, context })
  }).catch(($, e, next) => next(e)) // un errore del router non blocca mai il tuo prompt

  // Sottoagenti di sola ricerca: il modello piccolo basta.
  on('agent.spawn', async ($, e, next) => {
    if (!(await read($, isOn)) || e.fork || e.model !== undefined) return next(e)
    if (e.subagentType === 'Explore' || e.subagentType === 'web-fetch') {
      return next({ ...e, model: 'haiku' })
    }
    return next(e)
  }).catch(($, e, next) => next(e))
}
