/**
 * Runtime dual-path checks through the real entry module:
 * - request event subscription follows host declarations and delegates next()
 * - tool registration tolerates legacy add/define registries
 * - AggregateError thrown during export is flattened and still aborts the turn
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

const exportState = vi.hoisted(() => ({
  implementation: undefined as undefined | (() => Promise<{ traceId: string; spanId: string }>),
}))

vi.mock('../src/telemetry/otelExporter.js', () => ({
  OTelEvidenceExporter: class {
    async emitEvidenceSpan(): Promise<{ traceId: string; spanId: string }> {
      const impl = exportState.implementation
      if (impl) return impl()
      return { traceId: 'trace-mock-0001', spanId: 'span-mock-0001' }
    }
  },
}))
vi.mock('../src/telemetry/verifierProbe.js', () => ({ printProbe: () => {}, probeVerifiers: () => ({ lines: [], active: [] }) }))

const ENTRY_SPECIFIER = ['..', 'entry', 'index.js'].join('/')

async function loadEntry(): Promise<{ apply: (ctx: unknown) => void }> {
  return import(/* @vite-ignore */ ENTRY_SPECIFIER) as Promise<{ apply: (ctx: unknown) => void }>
}

function claimEvent(status: string, evidenceIds: string[] = []): Record<string, unknown> {
  return {
    type: 'assistant/message',
    message: {
      content: [{
        type: 'text',
        text: JSON.stringify({
          claims: [{
            text: 'task done',
            status,
            evidence_ids: evidenceIds,
            verification: {},
            open_questions: ['q'],
            unverified_assumptions: [],
          }],
        }),
      }],
    },
  }
}

interface ToolRecorder {
  name?: string
  execute?: (args: unknown, exec: unknown) => Promise<{ markdown: string }>
}

interface AgentRecord {
  agent: unknown
  listeners: Record<string, Array<(...args: unknown[]) => unknown>>
  steered: unknown[]
  cancelled: unknown[]
  setEvents: (next: Array<Record<string, unknown>>) => void
}

interface Harness {
  ctx: unknown
  createdHandlers: Array<(payload: { agent: unknown }) => unknown>
  getTool: () => ToolRecorder | undefined
  makeAgent: () => AgentRecord
}

function makeHarness(options: { toolApi?: 'register' | 'add' | 'none' } = {}): Harness {
  const createdHandlers: Harness['createdHandlers'] = []
  let registeredTool: ToolRecorder | undefined
  const toolApi = options.toolApi ?? 'register'
  const tools: Record<string, unknown> = {}
  const register = (tool: unknown) => {
    registeredTool = tool as ToolRecorder
    return () => {}
  }
  if (toolApi === 'register') tools.register = register
  else if (toolApi === 'add') tools.add = register
  const ctx = {
    get: () => undefined,
    effect: (fn: () => unknown) => {
      const dispose = fn()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    tools,
    on: (event: string, handler: (payload: { agent: unknown }) => unknown) => {
      if (event === 'agent/created') createdHandlers.push(handler)
      return () => {}
    },
  }
  const makeAgent = (): AgentRecord => {
    let events: Array<Record<string, unknown>> = []
    const listeners: AgentRecord['listeners'] = {}
    const steered: unknown[] = []
    const cancelled: unknown[] = []
    const agent = {
      session: { id: 'session-compat-1', snapshotEvents: () => events },
      ctx: {
        effect: (fn: () => unknown) => {
          const dispose = fn()
          return typeof dispose === 'function' ? dispose : () => {}
        },
        on: (event: string, listener: (...args: unknown[]) => unknown) => {
          ;(listeners[event] ??= []).push(listener)
          return () => {}
        },
      },
      steer: (message: unknown) => { steered.push(message) },
      cancel: (cause: unknown) => { cancelled.push(cause) },
    }
    return {
      agent,
      listeners,
      steered,
      cancelled,
      setEvents: (next: Array<Record<string, unknown>>) => { events = next },
    }
  }
  return { ctx, createdHandlers, getTool: () => registeredTool, makeAgent }
}

afterEach(() => {
  exportState.implementation = undefined
  vi.restoreAllMocks()
})

describe('entry compat: tool registration paths', () => {
  it('registers get_gate_status through register() and executes read-only', async () => {
    const { apply } = await loadEntry()
    const harness = makeHarness({ toolApi: 'register' })
    apply(harness.ctx)
    expect(harness.getTool()?.name).toBe('get_gate_status')
    const result = await harness.getTool()!.execute!({}, {})
    expect(result.markdown).toContain('## Completion gate status')
    expect(result.markdown).toContain('host DSH:')
  })

  it('falls back to add() on hosts without register()', async () => {
    const { apply } = await loadEntry()
    const harness = makeHarness({ toolApi: 'add' })
    apply(harness.ctx)
    expect(harness.getTool()?.name).toBe('get_gate_status')
  })
})

describe('entry compat: request events and turn stopping', () => {
  it('subscribes the detected request event and delegates next()', async () => {
    const { apply } = await loadEntry()
    const harness = makeHarness()
    apply(harness.ctx)
    const agentRecord = harness.makeAgent()
    harness.createdHandlers[0]!({ agent: agentRecord.agent })
    const requestNames = Object.keys(agentRecord.listeners).filter((name) => name.startsWith('agent/request'))
    expect(requestNames.length).toBeGreaterThan(0)
    const listener = agentRecord.listeners[requestNames[0]!]![0]!
    let nextCalls = 0
    const result = listener({ turn: 1, step: 1 }, () => {
      nextCalls += 1
      return { kind: 'retry' }
    })
    expect(nextCalls).toBe(1)
    expect(result).toEqual({ kind: 'retry' })
    expect(Object.keys(agentRecord.listeners)).toContain('agent/turn-stopping')
  })

  it('blocks a done claim with no evidence after retries and records the abort reason', async () => {
    const { apply } = await loadEntry()
    const harness = makeHarness()
    apply(harness.ctx)
    const agentRecord = harness.makeAgent()
    agentRecord.setEvents([claimEvent('done', [])])
    harness.createdHandlers[0]!({ agent: agentRecord.agent })
    const turnListener = agentRecord.listeners['agent/turn-stopping']![0]!
    await turnListener({ turn: 1 })
    await turnListener({ turn: 2 })
    expect(agentRecord.steered.length + agentRecord.cancelled.length).toBeGreaterThan(0)
    expect(agentRecord.cancelled.length).toBeGreaterThan(0)
    const cause = agentRecord.cancelled.at(-1) as { reason?: string }
    expect(String(cause.reason)).toMatch(/claim_invalid|evidence_missing|Completion gate/)
  })

  it('flattens an AggregateError from export and still aborts instead of swallowing', async () => {
    const { apply } = await loadEntry()
    const harness = makeHarness()
    apply(harness.ctx)
    const agentRecord = harness.makeAgent()
    agentRecord.setEvents([claimEvent('done', [])])
    harness.createdHandlers[0]!({ agent: agentRecord.agent })
    exportState.implementation = async () => {
      throw new AggregateError([new Error('first child'), new Error('second child')], 'one or more listeners failed')
    }
    const errors: string[] = []
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(' '))
    })
    const turnListener = agentRecord.listeners['agent/turn-stopping']![0]!
    await expect(turnListener({ turn: 1 })).resolves.toBeUndefined()
    spy.mockRestore()
    expect(agentRecord.cancelled.length).toBe(1)
    const logged = errors.join('\n')
    expect(logged).toContain('AggregateError')
    expect(logged).toContain('first child')
    expect(logged).toContain('second child')
  })
})
