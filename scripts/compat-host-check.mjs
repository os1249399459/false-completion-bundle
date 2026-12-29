#!/usr/bin/env node
/**
 * Host-behaviour verification for one installed false-completion-bundle copy.
 *
 * Usage: node scripts/compat-host-check.mjs <installed-package-dir> <label>
 *
 * Boots the real built entry with a local OTLP sink (no network), drives the
 * undocumented read-only status tool, a no-evidence "done" claim turn pair, the
 * request lifecycle observer, and an AggregateError failure path. Exit 0 only
 * when every assertion holds. Prints a compact JSON report line at the end.
 */
import http from 'node:http'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const packageDir = resolve(process.argv[2] ?? '')
const label = process.argv[3] ?? 'unknown'
if (!packageDir || !existsSync(join(packageDir, 'dist/entry/index.js'))) {
  console.error('usage: compat-host-check.mjs <installed-package-dir> <label>')
  process.exit(2)
}

const tmp = mkdtempSync(join(tmpdir(), 'fcb-host-check-'))
const abortLog = join(tmp, 'aborts.log')

const sink = http.createServer((req, res) => {
  req.resume()
  req.on('end', () => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{}')
  })
})
await new Promise((resolveListen) => sink.listen(0, '127.0.0.1', resolveListen))
const port = sink.address().port

process.env.OTEL_EXPORTER_OTLP_ENDPOINT = `http://127.0.0.1:${port}`
process.env.DSH_ABORT_LOG = abortLog
process.env.FALSE_COMPLETION_DEBUG = '1'
delete process.env.FALSE_COMPLETION_MAX_RETRIES

function claimEvent(status, evidenceIds = []) {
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

let agentCounter = 0
function makeAgent(options = {}) {
  let events = []
  const listeners = {}
  const steered = []
  const cancelled = []
  const sessionId = `session-${label}-${++agentCounter}`
  const agent = {
    session: { id: sessionId, snapshotEvents: () => events },
    ctx: {
      effect: (fn) => {
        const dispose = fn()
        return typeof dispose === 'function' ? dispose : () => {}
      },
      on: (event, listener) => {
        ;(listeners[event] ??= []).push(listener)
        return () => {}
      },
    },
    steer: (message) => {
      if (options.throwOnSteer) throw options.throwOnSteer()
      steered.push(message)
    },
    cancel: (cause) => { cancelled.push(cause) },
  }
  return {
    agent,
    listeners,
    steered,
    cancelled,
    setEvents: (next) => { events = next },
  }
}

function makeCtx(nativePtc = false) {
  let registeredTool
  const createdHandlers = []
  const tools = { register: (tool) => { registeredTool = tool; return () => {} } }
  if (nativePtc) {
    tools.include = () => () => {}
    tools.setRoot = () => () => {}
  }
  const ctx = {
    get: () => undefined,
    effect: (fn) => {
      const dispose = fn()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    tools,
    on: (event, handler) => {
      if (event === 'agent/created') createdHandlers.push(handler)
      return () => {}
    },
  }
  return { ctx, createdHandlers, getTool: () => registeredTool }
}

function installedAgentVersion() {
  const candidates = [
    join(packageDir, 'node_modules/@deepseek-ai/dsh-agent/package.json'),
    resolve(packageDir, '..', '@deepseek-ai/dsh-agent/package.json'),
  ]
  try {
    candidates.push(createRequire(join(packageDir, 'package.json')).resolve('@deepseek-ai/dsh-agent/package.json'))
  } catch {
    // not resolvable from the installed copy
  }
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue
    try {
      const version = JSON.parse(readFileSync(candidate, 'utf8')).version
      if (typeof version === 'string') return version
    } catch {
      // try next candidate
    }
  }
  return undefined
}

const agentVersion = installedAgentVersion()
const hostMajor = agentVersion ? Number(String(agentVersion).split('.')[1]) : 0

const errors = []
const realError = console.error
console.error = (...args) => { errors.push(args.map(String).join(' ')) }

const entryPath = join(packageDir, 'dist/entry/index.js')
const { apply } = await import(pathToFileURL(entryPath).href)

let ctx = makeCtx(hostMajor === 3)
apply(ctx.ctx)

const tool = ctx.getTool()
if (!tool || tool.name !== 'get_gate_status') throw new Error(`get_gate_status not registered (got ${String(tool?.name)})`)
const statusResult = await tool.execute({}, {})
const statusMarkdown = String(statusResult?.markdown ?? '')
if (!statusMarkdown.includes('## Completion gate status')) throw new Error('status markdown missing header')
if (!statusMarkdown.includes('host DSH:')) throw new Error('status markdown missing host compatibility line')
if (agentVersion && !statusMarkdown.includes(`host DSH: ${agentVersion}`)) {
  throw new Error(`status did not resolve installed host ${agentVersion}`)
}
if (existsSync(abortLog)) throw new Error('get_gate_status must be read-only but created the abort log')

// Scenario A: no-evidence done claim blocks and records abort reason.
const runA = makeAgent()
runA.setEvents([claimEvent('done', [])])
ctx.createdHandlers[0]({ agent: runA.agent })
const requestEvents = Object.keys(runA.listeners).filter((name) => name.startsWith('agent/request'))
if (requestEvents.length === 0) throw new Error('no request lifecycle listener subscribed')
let nextCalls = 0
const requestListener = runA.listeners[requestEvents[0]][0]
const nextResult = requestListener({ turn: 1, step: 1, failure: { message: 'boom' } }, () => {
  nextCalls += 1
  return { kind: 'retry' }
})
if (nextCalls !== 1 || nextResult?.kind !== 'retry') throw new Error('request observer vetoed next()')
const turnA = runA.listeners['agent/turn-stopping'][0]
await turnA({ turn: 1 })
await turnA({ turn: 2 })
if (runA.steered.length === 0) throw new Error('first invalid turn did not steer feedback')
if (runA.cancelled.length === 0) throw new Error('no-evidence done claim was not cancelled after retries')
if (!existsSync(abortLog)) throw new Error('abort log file was not created')
const abortText = readFileSync(abortLog, 'utf8')
if (!/category=claim_invalid/.test(abortText)) throw new Error(`abort reason missing claim_invalid: ${abortText}`)
if (!/counts=2\/1/.test(abortText)) throw new Error(`abort counts missing 2/1: ${abortText}`)
if (!errors.some((line) => line.includes('request event agent/request-'))) {
  throw new Error('request lifecycle observer did not log a hit')
}

// Scenario B: AggregateError thrown inside a listener is flattened, and the
// turn is still cancelled instead of being lost. Fresh apply resets gate state.
ctx = makeCtx(hostMajor === 3)
apply(ctx.ctx)
const runB = makeAgent({ throwOnSteer: () => new AggregateError([new Error('child one'), new Error('child two')], 'listeners failed') })
runB.setEvents([claimEvent('done', [])])
ctx.createdHandlers[0]({ agent: runB.agent })
const turnB = runB.listeners['agent/turn-stopping'][0]
await turnB({ turn: 1 })
if (runB.cancelled.length !== 1) throw new Error('AggregateError path did not cancel the turn')
const aggLog = errors.filter((line) => line.includes('AggregateError')).join('\n')
if (!aggLog.includes('child one') || !aggLog.includes('child two')) {
  throw new Error(`AggregateError children were not flattened into the log; errors=${JSON.stringify(errors)}`)
}

console.error = realError
await new Promise((resolveClose) => sink.close(resolveClose))
rmSync(tmp, { recursive: true, force: true })

console.log(JSON.stringify({
  label,
  packageDir,
  entry: entryPath,
  hostVersion: agentVersion ?? 'unknown',
  statusReadOnly: true,
  blockedDone: true,
  abortRecorded: true,
  requestedEvents: requestEvents,
  aggregateHandled: true,
}, null, 2))
