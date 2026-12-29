# Changelog

## [0.3.0] — 2026-12-29

### Compatibility

- One artifact supports DSH `0.2.1-rc.5`, `0.2.2-rc.5` and `0.3.0-rc.5`
  (`engines.dsh: "^0.2.1-rc.5 || ^0.2.2-rc.5 || ^0.3.0-rc.5"`,
  `engines.node: ">=24.22.3"`).
- Request lifecycle events are resolved from the installed
  `@deepseek-ai/dsh-agent` declaration: `agent/request-finish` when declared,
  otherwise `agent/request-error`; when neither can be read, both are probed
  and observed without vetoing `next()`.
- `get_gate_status` registers through `ctx.tools.register()` (with `add()` /
  `define()` fallbacks) and detects the DSH 0.3 Native/PTC registry shape.
- Session events use `snapshotEvents()` with legacy `events` / `getEvents()`
  fallbacks.
- Cordis 0.3 `ctx.emit()` AggregateError is flattened so listener failures
  cannot hide the gate decision or abort lines.
- `MessageId` imports from the `@deepseek-ai/dsh-llm` root (the `/brand`
  subpath is gone in 0.3).
- 0.3-only peers (`dsh-scope`, `dsh-error`, `dsh-session`,
  `dsh-system-prompt`, `dsh-user-approval`) stay in `devDependencies` and are
  never runtime dependencies.

### Verification

- `pnpm run build:bundle` clean; `pnpm run typecheck` 0 errors.
- `pnpm test`: 25 files / 181 tests passed.
- CI compatibility matrix wired for `0.2.1-rc.5`, `0.2.2-rc.5`, `0.3.0-rc.5`
  (install, build, typecheck, test, packed-tarball profile host check —
  all three passed locally).
- Real headless session smoke on DSH `0.3.0-rc.5`: `host compat dsh=0.3.0-rc.5
  major=3 requestEvent=agent/request-error tools=native-ptc
  emitAggregates=true session=snapshotEvents`; a no-evidence `done` claim was
  steered once and then cancelled (`turn_end` `kind:'aborted'`, `reason.kind:
  'hook'`), and `DSH_ABORT_LOG` received
  `abort category=claim_invalid ... counts=2/1`.

### Packaging

- `pnpm pack --dry-run` / `npm publish --dry-run`: 53 files, 92.5 kB tarball,
  including `dist/entry/index.js`, `dist/src/compat/dshCompat.js`,
  `profiles/*.yml`, `entry/index.ts`, `python/mcp_verifier/requirements.txt`,
  `python/mcp_verifier/server.py`, `locale/en.json`, `README.md`,
  `ASSUMPTIONS.md`, `LICENSE`, `package.json`.
- `prepack` remains `pnpm run build:bundle && pnpm run typecheck && pnpm test`.

### Known limitations / deferred

- **AOCI drift** (`.gitignore`, `start_dsh.sh`, `package.json`): workspace-level
  index maintenance deferred to a separate task; does not affect the npm
  artifact.
- **Headless profile credentials**: a standalone `dsh --profile headless` (or
  `smoke3`) session does not automatically read `~/.dsh/.credentials.yaml`; the
  smoke run exported `DEEPSEEK_API_KEY` in the launch environment. This is host
  behavior, not a bundle defect.
- **Indirect peer warnings**: `pnpm peers check` may report `chokidar` (via
  `nunjucks`) and `gcp-metadata` (via `mongodb`) from the dev-only `promptfoo`
  tree; neither is part of the runtime dependency graph.
- **tarball manifest normalization**: pnpm strips `prepack` and
  `packageManager` from the packed `package.json` as packager behavior; the
  source `package.json` retains both.

### DSH 0.4 preview (not claimed)

- `@deepseek-ai/dsh-agent-tool-presentation` is deprecated in 0.3.0-rc.5 and
  expected to be removed; the bundle does not depend on it, but profiles using
  that patch row should migrate to `dsh-tool-registry-native` or
  `dsh-tool-registry-ptc`.
- `agent/request-finish` may become the primary request lifecycle event; the
  declaration probe and dual-event fallback already cover the switch, while a
  brand-new event name will need a matching update to `RequestEventName`.

[0.3.0]: https://github.com/os1249399459/false-completion-bundle/releases/tag/v0.3.0
