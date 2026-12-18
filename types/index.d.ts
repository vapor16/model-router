export type Tier = 'semplice' | 'medio' | 'complesso'

export type Decision = {
  tier: Tier
  model: string
  effort: string
  isPlan: boolean
  reason: string
  /** what the router did: switched, kept (already right), held (cache guard), suggested (could not switch) */
  action: 'switched' | 'kept' | 'held' | 'suggested'
}

export type Stats = {
  semplice: number
  medio: number
  complesso: number
  switches: number
  held: number
  skipped: number
}

declare module 'claude-code' {
  interface PluginState {
    'model-router': { isOn: boolean; last: Shaped<Decision | null>; stats: Shaped<Stats> }
  }
}
