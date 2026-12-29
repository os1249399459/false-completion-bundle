#!/usr/bin/env node
/**
 * Dual-version compatibility matrix for false-completion-bundle 0.3.0.
 *
 * For each DSH host line (0.2.1-rc.5, 0.2.2-rc.5, 0.3.0-rc.5):
 *   1. copy the source tree, pin host devDependencies to that line
 *   2. pnpm install / build:bundle / typecheck / test
 *   3. install the packed tarball into an isolated profile with that line's
 *      host peers, then run scripts/compat-host-check.mjs against the installed
 *      copy (status tool read-only, blocking, abort log, request event, AggregateError)
 *
 * Usage: node scripts/compat-matrix.mjs [tarball] [host-label]
 *   host-label filters MATRIX to one entry (e.g. 0.3.0-rc.5) for CI matrix jobs.
 * Requires pnpm on PATH and network/cache access for pnpm install.
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const tarball = resolve(process.argv[2] ?? join(repo, 'false-completion-bundle-0.3.0.tgz'))
if (!existsSync(tarball)) {
  console.error(`tarball not found: ${tarball} (run pnpm pack first)`)
  process.exit(2)
}
const only = process.argv[3]

const pkgBase = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'))
const baseDevDeps = Object.fromEntries(
  Object.entries(pkgBase.devDependencies).filter(([name]) => !name.startsWith('@deepseek-ai/')),
)

const MATRIX = [
  {
    label: '0.2.1-rc.5',
    cordis: '~4.0.5',
    dsh: '0.2.1-rc.5',
    packages: [
      'dsh-agent', 'dsh-llm', 'dsh-ptc-runtime', 'dsh-sandbox', 'dsh-sandbox-policy',
      'dsh-scope', 'dsh-session', 'dsh-system-prompt', 'dsh-tools', 'dsh-user-approval',
      'dsh-working-directory',
    ],
  },
  {
    label: '0.2.2-rc.5',
    cordis: '~4.1.0',
    dsh: '0.2.2-rc.5',
    packages: [
      'dsh-agent', 'dsh-error', 'dsh-llm', 'dsh-scope', 'dsh-session', 'dsh-system-prompt',
      'dsh-tools', 'dsh-user-approval',
    ],
  },
  {
    label: '0.3.0-rc.5',
    cordis: '~4.2.1',
    dsh: '0.3.0-rc.5',
    packages: [
      'dsh-agent', 'dsh-error', 'dsh-llm', 'dsh-scope', 'dsh-session', 'dsh-system-prompt',
      'dsh-tools', 'dsh-user-approval',
    ],
  },
]

const SKIP = new Set(['node_modules', '.git', 'dist', 'dist-pack', '.venv', '.promptfoo', '.promptfoo-build', '.deepseek-harness', 'coverage'])

function run(cmd, args, cwd, extraEnv = {}) {
  const output = execFileSync(cmd, args, {
    cwd,
    env: { ...process.env, ...extraEnv },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  })
  return output
}

function hostDeps(entry) {
  const deps = {}
  for (const name of entry.packages) deps[`@deepseek-ai/${name}`] = entry.dsh
  deps['@deepseek-ai/cordis'] = entry.cordis
  return deps
}

const selected = only ? MATRIX.filter((entry) => entry.label === only) : MATRIX
if (selected.length === 0) {
  console.error(`unknown host label: ${only}; expected one of ${MATRIX.map((entry) => entry.label).join(', ')}`)
  process.exit(2)
}

const workRoot = mkdtempSync(join(dirname(repo), '.fcb-matrix-'))
const localStore = '/home/hex636869/dsh/.pnpm-store'
if (!process.env.npm_config_store_dir && existsSync(localStore)) {
  process.env.npm_config_store_dir = localStore
}
const results = []
let failed = false

try {
  for (const entry of selected) {
    const started = Date.now()
    const work = join(workRoot, entry.label)
    const bundleCopy = join(work, 'bundle')
    const profile = join(work, 'profile')
    mkdirSync(work, { recursive: true })

    // 1. Source copy for typecheck/test with that host line.
    cpSync(repo, bundleCopy, {
      recursive: true,
      filter: (src) => {
        const name = src.split('/').pop() ?? ''
        return !SKIP.has(name) && !name.startsWith('.compat-matrix-') && name !== '.npmrc' && !src.endsWith('.tgz')
      },
    })
    const pkgPath = join(bundleCopy, 'package.json')
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
    pkg.devDependencies = { ...baseDevDeps, ...hostDeps(entry) }
    // promptfoo pulls test fixtures with .env files that sandboxed temp dirs reject.
    delete pkg.devDependencies.promptfoo
    writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n')

    const log = []
    log.push(`## ${entry.label} install`)
    log.push(run('pnpm', ['install', '--no-frozen-lockfile'], bundleCopy))
    log.push(`## ${entry.label} build:bundle`)
    log.push(run('pnpm', ['run', 'build:bundle'], bundleCopy))
    log.push(`## ${entry.label} typecheck`)
    log.push(run('pnpm', ['run', 'typecheck'], bundleCopy))
    log.push(`## ${entry.label} test`)
    log.push(run('pnpm', ['exec', 'vitest', 'run'], bundleCopy))

    // 2. Isolated profile install of the actual tarball + host peers.
    mkdirSync(profile, { recursive: true })
    writeFileSync(join(profile, 'pnpm-workspace.yaml'), 'allowBuilds:\n  esbuild: true\n  protobufjs: true\n')
    writeFileSync(join(profile, 'package.json'), JSON.stringify({
      name: `profile-${entry.label}`,
      private: true,
      dependencies: {
        'false-completion-bundle': `file:${tarball}`,
        ...hostDeps(entry),
      },
    }, null, 2) + '\n')
    log.push(`## ${entry.label} profile install`)
    log.push(run('pnpm', ['install', '--no-frozen-lockfile'], profile))

    // 3. Behaviour check against the installed tarball copy.
    const hostCheck = join(repo, 'scripts', 'compat-host-check.mjs')
    const installed = join(profile, 'node_modules', 'false-completion-bundle')
    const checkOutput = run(process.execPath, [hostCheck, installed, entry.label], work)
    const report = JSON.parse(checkOutput.slice(checkOutput.indexOf('{')))

    writeFileSync(join(workRoot, `${entry.label}.log`), log.join('\n'))
    results.push({
      version: entry.label,
      install: 'ok',
      build: 'ok',
      typecheck: 'ok',
      tests: 'ok',
      tarballInstalled: existsSync(join(installed, 'dist/entry/index.js')),
      hostCheck: report,
      seconds: Math.round((Date.now() - started) / 1000),
    })
    console.log(`PASS ${entry.label} (${results.at(-1).seconds}s)`)
  }
} catch (error) {
  failed = true
  console.error('MATRIX FAILED')
  if (error?.stdout) console.error(String(error.stdout).slice(-3000))
  if (error?.stderr) console.error(String(error.stderr).slice(-3000))
  if (error?.message) console.error(error.message)
} finally {
  if (failed) {
    console.error(`logs kept in ${workRoot}`)
  } else {
    rmSync(workRoot, { recursive: true, force: true })
  }
}

if (failed) process.exit(1)
console.log(JSON.stringify({ tarball, matrix: results }, null, 2))
