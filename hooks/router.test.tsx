import { expect, test } from 'claude-code/testing'

import { parseVerdict } from './register'

const composer = { kind: 'composer' } as const

/** The engine beneath the mod, as each test needs it. */
const engine = (
  on: any,
  opts: { current: string; verdict: string; tokens?: number; isWarm?: boolean; hasSwitchTool?: boolean },
) => {
  const switched: unknown[] = []
  const entered: { text: string; context?: readonly string[] }[] = []
  on('model.complete', () => ({
    value: {
      isAnswered: true,
      text: opts.verdict,
      usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      model: 'claude-haiku',
    },
  }))
  on('session.model', () => ({ value: opts.current }))
  on('session.usage', () => ({
    value: {
      startedAt: 0,
      context: { tokens: opts.tokens ?? 0, window: 200000 },
      rateLimits: [],
      promptCache: { isWarm: opts.isWarm ?? false, ttl: '5m' },
    },
  }))
  on('tool.list', () => ({ value: opts.hasSwitchTool === false ? [] : [{ name: 'SwitchModel' }] }))
  on('tool.call', (_: unknown, e: { tool: string }) => {
    switched.push(e)
    return { result: { isSwitched: true, message: 'ok' } }
  })
  on('command.list', () => ({ value: [] }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('prompt.submit', (_: unknown, e: { text: string; context?: readonly string[] }) => {
    entered.push({ text: e.text, context: e.context })
    return { text: e.text, context: e.context }
  })
  return { switched, entered }
}

test('the verdict parser reads JSON and refuses anything else', () => {
  expect(parseVerdict('{"tier":"medio","plan":false,"reason":"bug"}')?.tier).toBe('medio')
  expect(parseVerdict('ecco: {"tier":"complesso","plan":true,"reason":"x"}')?.isPlan).toBe(true)
  expect(parseVerdict('{"tier":"semplice","plan":true}')?.isPlan).toBe(false)
  expect(parseVerdict('{"tier":"enorme"}')).toBe(undefined)
  expect(parseVerdict('niente json')).toBe(undefined)
})

test('a simple task on Opus moves to Haiku', async ($, on) => {
  const { switched, entered } = engine(on, {
    current: 'claude-opus-5-5',
    verdict: '{"tier":"semplice","plan":false,"reason":"rinomina variabile"}',
  })
  await $.prompt.submit({ text: 'rinomina la variabile foo in bar nel file utils.ts', origin: composer, wait: false })

  expect(switched[0]).toEqual(expect.objectContaining({ tool: 'SwitchModel', model: 'haiku' }))
  expect(entered[0]?.text).toBe('rinomina la variabile foo in bar nel file utils.ts')
})

test('a complex task goes to Opus and asks for plan mode first', async ($, on) => {
  const { switched, entered } = engine(on, {
    current: 'claude-sonnet-5-5',
    verdict: '{"tier":"complesso","plan":true,"reason":"nuova architettura"}',
  })
  await $.prompt.submit({ text: 'riprogetta il sistema di autenticazione con OAuth e ruoli', origin: composer, wait: false })

  expect(switched[0]).toEqual(expect.objectContaining({ tool: 'SwitchModel', model: 'opus' }))
  expect(entered[0]?.context?.some(c => c.includes('EnterPlanMode'))).toBe(true)
})

test('a short follow-up costs nothing and switches nothing', async ($, on) => {
  const { switched, entered } = engine(on, { current: 'claude-opus-5-5', verdict: '{"tier":"semplice"}' })
  await $.prompt.submit({ text: 'ok vai', origin: composer, wait: false })

  expect(switched.length).toBe(0)
  expect(entered[0]?.text).toBe('ok vai')
})

test('a downgrade is held while a long conversation sits in a warm cache', async ($, on) => {
  const { switched, entered } = engine(on, {
    current: 'claude-opus-5-5',
    verdict: '{"tier":"semplice","plan":false,"reason":"domanda"}',
    tokens: 80000,
    isWarm: true,
  })
  await $.prompt.submit({ text: 'che cosa fa la funzione parseVerdict?', origin: composer, wait: false })

  expect(switched.length).toBe(0)
  expect(entered.length).toBe(1)
})

test('already on the right model: nothing changes', async ($, on) => {
  const { switched } = engine(on, {
    current: 'claude-sonnet-5-5',
    verdict: '{"tier":"medio","plan":false,"reason":"bug"}',
  })
  await $.prompt.submit({ text: 'correggi il bug nel parser delle date', origin: composer, wait: false })

  expect(switched.length).toBe(0)
})
