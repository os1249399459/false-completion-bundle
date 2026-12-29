/**
 * Dual-version compatibility shim: DSH 0.2.x and 0.3.x must both work from the
 * same artifact. These tests pin detection, every registration branch, and
 * AggregateError flattening (Cordis 0.3 ctx.emit behaviour).
 */
import { describe, expect, it } from 'vitest'
import {
  detectDshCompat,
  detectEmitAggregates,
  detectSessionAccess,
  detectToolRegistry,
  errorMessages,
  formatCompatError,
  observeWaterfallEvent,
  parseDshMajor,
  registerToolCompat,
  resolveRequestEvents,
  sessionEventsOf,
} from '../src/compat/dshCompat.js'
import { buildGateStatus, formatGateStatus } from '../src/gate/gateStatus.js'

describe('compat: version and feature detection', () => {
  it('parses DSH major versions and rejects unknowns', () => {
    expect(parseDshMajor('0.2.1-rc.5')).toBe(2)
    expect(parseDshMajor('0.2.2-rc.5')).toBe(2)
    expect(parseDshMajor('0.3.0-rc.5')).toBe(3)
    expect(parseDshMajor('1.0.0')).toBe('unknown')
    expect(parseDshMajor(undefined)).toBe('unknown')
  })

  it('prefers agent/request-finish when the host declares it (0.3)', () => {
    const selected = resolveRequestEvents(['agent/request-finish'], 'unknown')
    expect(selected.primary).toBe('agent/request-finish')
    expect(selected.all).toEqual(['agent/request-finish'])
  })

  it('uses agent/request-error when that is what the host declares (0.2 / 0.3.0-rc.5)', () => {
    const selected = resolveRequestEvents(['agent/request-error'], 'unknown')
    expect(selected.primary).toBe('agent/request-error')
    expect(selected.all).toEqual(['agent/request-error'])
  })

  it('probes both event names when declarations cannot be read', () => {
    expect(resolveRequestEvents([], 2)).toEqual({
      primary: 'agent/request-error',
      all: ['agent/request-error', 'agent/request-finish'],
    })
    expect(resolveRequestEvents([], 3)).toEqual({
      primary: 'agent/request-finish',
      all: ['agent/request-finish', 'agent/request-error'],
    })
    expect(resolveRequestEvents([], 'unknown')).toEqual({
      primary: 'agent/request-error',
      all: ['agent/request-error', 'agent/request-finish'],
    })
  })

  it('detects Native/PTC versus legacy tool registries', () => {
    expect(detectToolRegistry({ register: () => () => {} })).toBe('legacy')
    expect(detectToolRegistry({ register: () => () => {}, include: () => () => {} })).toBe('native-ptc')
    expect(detectToolRegistry(undefined)).toBe('unknown')
    expect(detectToolRegistry({} as never)).toBe('unknown')
  })

  it('detects Cordis emit aggregation by version', () => {
    expect(detectEmitAggregates('4.0.5')).toBe(false)
    expect(detectEmitAggregates('4.1.0')).toBe(false)
    expect(detectEmitAggregates('4.2.1')).toBe(true)
    expect(detectEmitAggregates('4.3.0')).toBe(true)
    expect(detectEmitAggregates('')).toBe(true)
    expect(typeof detectEmitAggregates()).toBe('boolean')
  })

  it('detects Session event accessors across the Session split', () => {
    expect(detectSessionAccess({ snapshotEvents: () => [] })).toBe('snapshotEvents')
    expect(detectSessionAccess({ events: [] })).toBe('legacy')
    expect(detectSessionAccess(undefined)).toBe('unknown')
  })

  it('reports a concrete compat snapshot in this environment', () => {
    const compat = detectDshCompat({ register: () => () => {}, include: () => () => {} }, { snapshotEvents: () => [] })
    expect([2, 3]).toContain(compat.major)
    expect(compat.version).toBeTruthy()
    expect(compat.toolRegistry).toBe('native-ptc')
    expect(compat.sessionAccess).toBe('snapshotEvents')
    expect(compat.requestEvents.length).toBeGreaterThan(0)
  })
})

describe('compat: dual-path tool registration', () => {
  it('uses 0.3/0.2 register() first', () => {
    let seen: unknown
    const result = registerToolCompat({ register: (def) => { seen = def; return () => {} } }, { name: 'get_gate_status' })
    expect(result?.path).toBe('register')
    expect(seen).toEqual({ name: 'get_gate_status' })
    expect(typeof result?.dispose).toBe('function')
  })

  it('falls back to add() then define() when register() is absent', () => {
    expect(registerToolCompat({ add: () => () => {} }, {})?.path).toBe('add')
    expect(registerToolCompat({ define: () => () => {} }, {})?.path).toBe('define')
  })

  it('returns undefined when no registry API exists', () => {
    expect(registerToolCompat({}, {})).toBeUndefined()
    expect(registerToolCompat(undefined, {})).toBeUndefined()
  })
})

describe('compat: AggregateError and waterfall safety', () => {
  it('flattens AggregateError into every child message (Cordis 0.3 ctx.emit)', () => {
    const first = new Error('listener A failed')
    const second = new TypeError('listener B failed')
    const aggregate = new AggregateError([first, second], 'one or more listeners failed')
    expect(errorMessages(aggregate)).toEqual([
      'AggregateError',
      'listener A failed',
      'listener B failed',
    ])
    const rendered = formatCompatError(aggregate)
    expect(rendered).toContain('AggregateError')
    expect(rendered).toContain('listener A failed')
    expect(rendered).toContain('listener B failed')
  })

  it('handles nested AggregateError and plain errors', () => {
    const nested = new AggregateError([new AggregateError([new Error('deep')], 'inner')], 'outer')
    expect(errorMessages(nested).join('|')).toContain('deep')
    expect(formatCompatError(new Error('plain'))).toBe('plain')
    expect(formatCompatError('raw')).toBe('raw')
  })

  it('observer never vetoes a waterfall: next() runs even if observation throws', () => {
    let nextCalls = 0
    const observer = observeWaterfallEvent(() => { throw new Error('observer boom') })
    const value = observer({ turn: 1 }, () => {
      nextCalls += 1
      return { kind: 'retry' }
    })
    expect(nextCalls).toBe(1)
    expect(value).toEqual({ kind: 'retry' })
  })

  it('observer passes through when a host event has no next()', () => {
    const observer = observeWaterfallEvent(() => {})
    expect(observer({})).toBeUndefined()
  })
})

describe('compat: session event access', () => {
  it('reads 0.3 snapshotEvents, legacy events and getEvents', () => {
    expect(sessionEventsOf({ snapshotEvents: () => [{ type: 'a' }] })).toEqual([{ type: 'a' }])
    expect(sessionEventsOf({ events: [{ type: 'b' }] })).toEqual([{ type: 'b' }])
    expect(sessionEventsOf({ getEvents: () => [{ type: 'c' }] })).toEqual([{ type: 'c' }])
  })

  it('returns an empty list for missing or throwing sessions', () => {
    expect(sessionEventsOf(undefined)).toEqual([])
    expect(sessionEventsOf({ snapshotEvents: () => { throw new Error('gone') } })).toEqual([])
  })
})

describe('compat: read-only status reports host compatibility', () => {
  it('includes the detected host version and event path without writing', () => {
    const status = buildGateStatus({ env: {} })
    expect([2, 3]).toContain(status.host.dshMajor)
    expect(status.host.dshVersion).toBeTruthy()
    expect(['agent/request-finish', 'agent/request-error']).toContain(status.host.requestEvent)
    expect(formatGateStatus(status)).toContain('host DSH:')
  })
})
