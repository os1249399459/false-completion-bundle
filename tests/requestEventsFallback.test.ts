/**
 * Fallback branch for request lifecycle events: when the host declares neither
 * `agent/request-finish` nor `agent/request-error` (or its declaration cannot be
 * read), the entry must subscribe to BOTH names so a future host rename cannot
 * silently drop request observation.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

const control = vi.hoisted(() => ({ hideAgentPackageJson: false }))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    readFileSync: ((...args: unknown[]) => {
      const first = args[0]
      const file = typeof first === 'string'
        ? first
        : first instanceof URL
          ? first.pathname
          : String(first)
      if (file.includes('@deepseek-ai/dsh-agent')) {
        if (file.endsWith('runtime-types.d.ts') || control.hideAgentPackageJson) {
          throw Object.assign(new Error(`ENOENT: simulated missing host declaration ${file}`), { code: 'ENOENT' })
        }
      }
      return (actual.readFileSync as (...inner: unknown[]) => unknown)(...args)
    }) as unknown as typeof actual.readFileSync,
  }
})

vi.mock('../src/telemetry/otelExporter.js', () => ({
  OTelEvidenceExporter: class {
    async emitEvidenceSpan(): Promise<{ traceId: string; spanId: string }> {
      return { traceId: 'trace-mock-0001', spanId: 'span-mock-0001' }
    }
  },
}))
vi.mock('../src/telemetry/verifierProbe.js', () => ({ printProbe: () => {}, probeVerifiers: () => ({ lines: [], active: [] }) }))

const ENTRY_SPECIFIER = ['..', 'entry', 'index.js'].join('/')

async function bootAgent(): Promise<Record<string, Array<(...args: unknown[]) => unknown>>> {
  const { apply } = await import(/* @vite-ignore */ ENTRY_SPECIFIER) as { apply: (ctx: unknown) => void }
  const createdHandlers: Array<(payload: { agent: unknown }) => unknown> = []
  const ctx = {
    get: () => undefined,
    effect: (fn: () => unknown) => {
      const dispose = fn()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    tools: { register: () => () => {} },
    on: (event: string, handler: (payload: { agent: unknown }) => unknown) => {
      if (event === 'agent/created') createdHandlers.push(handler)
      return () => {}
    },
  }
  apply(ctx)

  const listeners: Record<string, Array<(...args: unknown[]) => unknown>> = {}
  const agent = {
    session: { id: 'session-request-events-fallback', snapshotEvents: () => [] },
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
    steer: () => {},
    cancel: () => {},
  }
  createdHandlers[0]!({ agent })
  return listeners
}

afterEach(() => {
  control.hideAgentPackageJson = false
})

describe('entry compat: undeclared request events fallback', () => {
  it('subscribes both events when the declaration is unreadable on a 0.3 host', async () => {
    const listeners = await bootAgent()
    expect(listeners['agent/request-finish']?.length).toBe(1)
    expect(listeners['agent/request-error']?.length).toBe(1)

    for (const name of ['agent/request-finish', 'agent/request-error']) {
      let nextCalls = 0
      const result = listeners[name]![0]!({ turn: 1, step: 1 }, () => {
        nextCalls += 1
        return { kind: 'retry' }
      })
      expect(nextCalls).toBe(1)
      expect(result).toEqual({ kind: 'retry' })
    }
  })

  it('subscribes both events when neither the declaration nor the version is readable', async () => {
    control.hideAgentPackageJson = true
    const listeners = await bootAgent()
    expect(listeners['agent/request-finish']?.length).toBe(1)
    expect(listeners['agent/request-error']?.length).toBe(1)
    expect(Object.keys(listeners)).toContain('agent/turn-stopping')
  })
})
