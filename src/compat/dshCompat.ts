/**
 * Dual-version compatibility shim for DSH 0.2.x and 0.3.x.
 *
 * The bundle supports 0.2.1-rc.5, 0.2.2-rc.5 and 0.3.0-rc.5 from one artifact.
 * These versions differ in event vocabulary, tool-registry surface, Session
 * accessors, and Cordis error aggregation. Everything here is detection plus
 * defensive adaptation; it never changes gate semantics.
 */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export type DshMajor = 2 | 3 | 'unknown'

/** Request lifecycle event names seen across DSH versions. */
export type RequestEventName = 'agent/request-finish' | 'agent/request-error'

export interface DshCompat {
  /** Installed `@deepseek-ai/dsh-agent` version, when resolvable. */
  readonly version?: string
  readonly major: DshMajor
  /** Primary request lifecycle event declared by the host. */
  readonly requestEvent: RequestEventName
  /** Every request event this host may emit, primary first. */
  readonly requestEvents: readonly RequestEventName[]
  /** Tool registry shape visible on `ctx.tools`. */
  readonly toolRegistry: 'native-ptc' | 'legacy' | 'unknown'
  /** Whether `ctx.emit()` collects synchronous listener errors as AggregateError. */
  readonly emitAggregates: boolean
  /** Session event accessor shape. */
  readonly sessionAccess: 'snapshotEvents' | 'legacy' | 'unknown'
}

export interface ToolServiceLike {
  register?: (definition: unknown) => () => void
  add?: (definition: unknown) => () => void
  define?: (definition: unknown) => () => void
  include?: unknown
  setRoot?: unknown
}

export interface SessionLike {
  snapshotEvents?: () => readonly unknown[]
  events?: readonly unknown[]
  getEvents?: () => readonly unknown[]
}

function resolveInstalledPath(specifier: string): string | undefined {
  try {
    const resolved = (import.meta as { resolve?: (s: string) => string }).resolve?.(specifier)
    if (resolved) {
      try {
        return fileURLToPath(resolved)
      } catch {
        return resolved
      }
    }
  } catch {
    // fall through to createRequire probes
  }
  const anchors = [import.meta.url, join(process.cwd(), 'package.json')]
  for (const anchor of anchors) {
    try {
      return createRequire(anchor).resolve(specifier)
    } catch {
      // try next anchor
    }
  }
  return undefined
}

function readInstalledVersion(packageName: string): string | undefined {
  try {
    const pkgPath = resolveInstalledPath(`${packageName}/package.json`)
    if (!pkgPath) return undefined
    const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: unknown }
    return typeof parsed.version === 'string' ? parsed.version : undefined
  } catch {
    return undefined
  }
}

function readDeclaredAgentEvents(): RequestEventName[] {
  try {
    const pkgPath = resolveInstalledPath('@deepseek-ai/dsh-agent/package.json')
    if (!pkgPath) return []
    const dtsPath = pkgPath.replace(/package\.json$/, 'lib/types/runtime-types.d.ts')
    const text = readFileSync(dtsPath, 'utf8')
    const found: RequestEventName[] = []
    if (text.includes("'agent/request-finish'")) found.push('agent/request-finish')
    if (text.includes("'agent/request-error'")) found.push('agent/request-error')
    return found
  } catch {
    return []
  }
}

export function parseDshMajor(version: string | undefined): DshMajor {
  if (!version) return 'unknown'
  const match = /^(\d+)\.(\d+)/.exec(version.trim())
  if (!match) return 'unknown'
  const releaseLine = Number(match[1])
  const featureLine = Number(match[2])
  // DSH ships as 0.2.x / 0.3.x; the compatibility line is the minor number.
  if (releaseLine !== 0) return 'unknown'
  return featureLine === 2 || featureLine === 3 ? featureLine : 'unknown'
}

/**
 * Pick the request lifecycle event(s) the host declares. 0.3 names the event
 * `agent/request-finish`; 0.2 and 0.3.0-rc.5 declare `agent/request-error`.
 * When the declaration cannot be read, probe both names in a safe order so a
 * listener never misses the host event (unknown names simply never fire).
 */
export function resolveRequestEvents(
  declared: readonly RequestEventName[] = readDeclaredAgentEvents(),
  major: DshMajor = parseDshMajor(readInstalledVersion('@deepseek-ai/dsh-agent')),
): { primary: RequestEventName; all: readonly RequestEventName[] } {
  if (declared.includes('agent/request-finish')) {
    return { primary: 'agent/request-finish', all: ['agent/request-finish'] }
  }
  if (declared.includes('agent/request-error')) {
    return { primary: 'agent/request-error', all: ['agent/request-error'] }
  }
  if (major === 3) {
    return { primary: 'agent/request-finish', all: ['agent/request-finish', 'agent/request-error'] }
  }
  return { primary: 'agent/request-error', all: ['agent/request-error', 'agent/request-finish'] }
}

export function detectToolRegistry(tools: ToolServiceLike | undefined): DshCompat['toolRegistry'] {
  if (!tools) return 'unknown'
  if (typeof tools.register !== 'function' && typeof tools.add !== 'function' && typeof tools.define !== 'function') {
    return 'unknown'
  }
  if ('include' in tools || 'setRoot' in tools) return 'native-ptc'
  return 'legacy'
}

export function detectEmitAggregates(cordisVersion: string | undefined = readInstalledVersion('@deepseek-ai/cordis')): boolean {
  if (!cordisVersion) return true
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(cordisVersion)
  if (!match) return true
  const major = Number(match[1])
  const minor = Number(match[2])
  if (major !== 4) return major > 4
  return minor >= 2
}

export function detectSessionAccess(session: SessionLike | undefined): DshCompat['sessionAccess'] {
  if (!session) return 'unknown'
  if (typeof session.snapshotEvents === 'function') return 'snapshotEvents'
  if (Array.isArray(session.events) || typeof session.getEvents === 'function') return 'legacy'
  return 'unknown'
}

export function detectDshCompat(
  tools?: ToolServiceLike,
  session?: SessionLike,
): DshCompat {
  const version = readInstalledVersion('@deepseek-ai/dsh-agent')
  const major = parseDshMajor(version)
  const events = resolveRequestEvents(undefined, major)
  return {
    ...(version ? { version } : {}),
    major,
    requestEvent: events.primary,
    requestEvents: events.all,
    toolRegistry: detectToolRegistry(tools),
    emitAggregates: detectEmitAggregates(),
    sessionAccess: detectSessionAccess(session),
  }
}

/**
 * Register a tool through whichever registry API the host exposes.
 * DSH 0.3's `ToolsService.register()` routes into the selected Native/PTC root
 * registry; DSH 0.2 exposes the flat ToolRegistry `register()`. Older hosts
 * that only carry `add`/`define` are handled by the fallbacks.
 */
export function registerToolCompat(
  tools: ToolServiceLike | undefined,
  definition: unknown,
): { path: 'register' | 'add' | 'define'; dispose: () => void } | undefined {
  if (!tools) return undefined
  for (const method of ['register', 'add', 'define'] as const) {
    const fn = tools[method]
    if (typeof fn === 'function') {
      const dispose = fn.call(tools, definition)
      return { path: method, dispose: typeof dispose === 'function' ? dispose : () => {} }
    }
  }
  return undefined
}

/** Flatten AggregateError (Cordis 0.3 `ctx.emit()`) and nested causes into readable lines. */
export function errorMessages(error: unknown, depth = 0): string[] {
  if (depth > 4) return ['[nested error]']
  if (error === null || error === undefined) return [String(error)]
  if (typeof error === 'object') {
    const record = error as { name?: unknown; message?: unknown; errors?: unknown; cause?: unknown }
    if (Array.isArray(record.errors) && record.errors.length > 0) {
      const nested = record.errors.flatMap((inner) => errorMessages(inner, depth + 1))
      const prefix = record.name === 'AggregateError' ? 'AggregateError' : String(record.name ?? 'Error')
      return [prefix, ...nested]
    }
    if (record.cause !== undefined && record.cause !== null && record.message !== undefined) {
      return [...errorMessages(new Error(String(record.message)), depth), ...errorMessages(record.cause, depth + 1)]
    }
    if (record.message !== undefined) return [String(record.message)]
  }
  return [String(error)]
}

/** Single-line rendering safe for logs: AggregateError never loses its children. */
export function formatCompatError(error: unknown): string {
  const lines = errorMessages(error)
  const [head, ...children] = lines
  return children.length > 0 ? `${head}: ${children.join('; ')}` : head
}

/** Read session events through the 0.3 snapshot accessor or 0.2 legacy shapes. */
export function sessionEventsOf(session: SessionLike | undefined): readonly unknown[] {
  if (!session) return []
  try {
    if (typeof session.snapshotEvents === 'function') {
      const events = session.snapshotEvents()
      return Array.isArray(events) ? events : []
    }
    if (Array.isArray(session.events)) return session.events
    if (typeof session.getEvents === 'function') {
      const events = session.getEvents()
      return Array.isArray(events) ? events : []
    }
  } catch {
    return []
  }
  return []
}

/**
 * Observe a waterfall-style request event without vetoing host behavior:
 * the compatibility wrapper always delegates to `next()` when present.
 */
export function observeWaterfallEvent<TPayload>(
  listener: (payload: TPayload) => void,
): (payload: TPayload, next?: () => unknown) => unknown {
  return (payload, next) => {
    try {
      listener(payload)
    } catch {
      // observation must never break host request handling
    }
    return typeof next === 'function' ? next() : undefined
  }
}
