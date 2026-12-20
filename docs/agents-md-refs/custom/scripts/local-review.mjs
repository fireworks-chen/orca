#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

const CUSTOM_PREFIXES = [
  'docs/agents-md-refs/custom/',
  'extensions/',
  'src/main/custom/',
  'src/renderer/src/custom/',
  'mobile/src/custom/',
  'native/custom-'
]

const CUSTOM_EXACT_PATTERNS = [/^\.github\/workflows\/custom-[^/]+\.ya?ml$/]
const FEATURE_BRANCH_RE = /^(feat|fix|chore)\/.+/
const FULL_SHA_RE = /^[0-9a-f]{40}$/
const ROUND_RE = /^[1-9]\d*$/
const MAX_AUTO_ROUND = 2

function parseArgs(argv) {
  const opts = {
    base: 'custom/main',
    uncommitted: false,
    skipCodex: false,
    skipSemgrep: false,
    allowDirty: false,
    verifyHandoff: false,
    verifyOnly: false,
    expectedSha: '',
    handoffDir: null,
    out: null
  }
  const requireValue = (flag, index) => {
    const val = argv[index + 1]
    if (!val || val.startsWith('--')) {
      throw new Error(`Missing value for ${flag}`)
    }
    return val
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--base') {
      opts.base = requireValue(arg, i)
      i += 1
    } else if (arg === '--uncommitted') {
      opts.uncommitted = true
    } else if (arg === '--skip-codex') {
      opts.skipCodex = true
    } else if (arg === '--skip-semgrep') {
      opts.skipSemgrep = true
    } else if (arg === '--allow-dirty') {
      opts.allowDirty = true
    } else if (arg === '--verify-handoff') {
      opts.verifyHandoff = true
    } else if (arg === '--verify-only') {
      opts.verifyOnly = true
      opts.verifyHandoff = true
    } else if (arg === '--expected-sha') {
      opts.expectedSha = requireValue(arg, i)
      opts.verifyHandoff = true
      i += 1
    } else if (arg === '--handoff-dir') {
      opts.handoffDir = requireValue(arg, i)
      opts.verifyHandoff = true
      i += 1
    } else if (arg === '--out') {
      opts.out = requireValue(arg, i)
      i += 1
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        [
          'Usage: node docs/agents-md-refs/custom/scripts/local-review.mjs [options]',
          '',
          'Options:',
          '  --base <branch>       Base branch to diff against (default: custom/main)',
          '  --uncommitted         Inspect uncommitted changes instead of branch diff',
          '  --allow-dirty         Allow branch diff review even with uncommitted edits',
          '  --verify-handoff      Verify DEV_HANDOFF.md and QA_REPORT.md top metadata against HEAD',
          '  --verify-only         Run clean-tree and handoff verification only, then exit',
          '  --expected-sha <sha>  Require HEAD and handoff packets to match exact full SHA',
          '  --handoff-dir <dir>   Override handoff directory (implies --verify-handoff)',
          '  --skip-semgrep        Skip Semgrep static security scan',
          '  --skip-codex          Skip required local Codex CLI review',
          '  --out <file>          Write Markdown summary report to a file'
        ].join('\n')
      )
      process.exit(0)
    } else {
      throw new Error(`Unknown option: ${arg}`)
    }
  }
  if (opts.verifyHandoff && (opts.uncommitted || opts.allowDirty)) {
    throw new Error(
      '--verify-handoff requires a clean committed HEAD (cannot combine with --uncommitted or --allow-dirty).'
    )
  }
  if (opts.expectedSha && !FULL_SHA_RE.test(opts.expectedSha)) {
    throw new Error(
      `--expected-sha must be a 40-character lowercase hex SHA (got "${opts.expectedSha}").`
    )
  }
  return opts
}

function runRaw(cmd, args, options = {}) {
  return spawnSync(cmd, args, {
    encoding: 'utf8',
    stdio: options.inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'],
    shell: false,
    ...options
  })
}

function resolveExecutable(name) {
  const probe = process.platform === 'win32' ? runRaw('where', [name]) : runRaw('which', [name])
  if (probe.status !== 0 || !probe.stdout) {
    return null
  }
  const candidates = probe.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  if (candidates.length === 0) {
    return null
  }
  if (process.platform === 'win32') {
    const exe = candidates.find((p) => /\.(exe|com)$/i.test(p))
    if (exe) {
      return exe
    }
    const cmdShim = candidates.find((p) => /\.(cmd|bat)$/i.test(p))
    if (cmdShim) {
      return cmdShim
    }
  }
  return candidates[0]
}

function runResolved(executable, args, options = {}) {
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(executable)) {
    return runRaw('cmd.exe', ['/d', '/s', '/c', executable, ...args], options)
  }
  return runRaw(executable, args, options)
}

function isCustomPath(filePath) {
  const normalized = filePath.replace(/\\/g, '/')
  return (
    CUSTOM_PREFIXES.some((prefix) => normalized.startsWith(prefix)) ||
    CUSTOM_EXACT_PATTERNS.some((re) => re.test(normalized))
  )
}

function parseNulNumstat(stdout) {
  const tokens = stdout.split('\0')
  const files = []
  let i = 0
  while (i < tokens.length) {
    const token = tokens[i]
    if (!token) {
      i += 1
      continue
    }
    const parts = token.split('\t')
    if (parts.length < 3) {
      i += 1
      continue
    }
    const [addedRaw, deletedRaw, inlinePath] = parts
    let oldPath = null
    let filePath = inlinePath
    if (inlinePath === '') {
      // Git `-z` rename format: `<added>\t<deleted>\t\0<oldPath>\0<newPath>\0`
      oldPath = tokens[i + 1] ?? null
      filePath = tokens[i + 2] ?? ''
      i += 3
    } else {
      i += 1
    }
    if (!filePath) {
      continue
    }
    const touchesUpstream = !isCustomPath(filePath) || (oldPath !== null && !isCustomPath(oldPath))
    files.push({
      path: filePath,
      oldPath,
      added: addedRaw === '-' ? 0 : Number(addedRaw) || 0,
      deleted: deletedRaw === '-' ? 0 : Number(deletedRaw) || 0,
      binary: addedRaw === '-' || deletedRaw === '-',
      custom: !touchesUpstream
    })
  }
  return files
}

function ensureCleanTreeForBranchReview(opts) {
  if (opts.uncommitted || opts.allowDirty) {
    return
  }
  const status = runRaw('git', ['status', '--porcelain', '-z'])
  if (status.status !== 0) {
    throw new Error(`git status failed: ${status.stderr?.trim() || 'unknown error'}`)
  }
  if ((status.stdout || '').length > 0) {
    throw new Error(
      'Working tree has uncommitted changes. Commit/stash them before branch review so Semgrep scans the exact HEAD snapshot, or run with --uncommitted (or --allow-dirty).'
    )
  }
}

function collectDiffFiles(opts) {
  const numstatArgs = opts.uncommitted
    ? ['diff', '--numstat', '-z', 'HEAD']
    : ['diff', '--numstat', '-z', `${opts.base}...HEAD`]
  const numstat = runRaw('git', numstatArgs)
  if (numstat.status !== 0) {
    throw new Error(
      `git ${numstatArgs.join(' ')} failed: ${numstat.stderr?.trim() || 'unknown error'}`
    )
  }

  const files = parseNulNumstat(numstat.stdout || '')

  if (opts.uncommitted) {
    const untracked = runRaw('git', ['ls-files', '--others', '--exclude-standard', '-z'])
    for (const filePath of (untracked.stdout || '').split('\0')) {
      if (!filePath || files.some((f) => f.path === filePath)) {
        continue
      }
      files.push({
        path: filePath,
        oldPath: null,
        added: 0,
        deleted: 0,
        binary: false,
        untracked: true,
        custom: isCustomPath(filePath)
      })
    }
  }

  return files
}

function formatFileBullet(f) {
  const label = f.oldPath ? `\`${f.oldPath}\` -> \`${f.path}\`` : `\`${f.path}\``
  const stat = f.untracked ? '(untracked)' : f.binary ? '(binary)' : `(+${f.added} / -${f.deleted})`
  return `- ${label} ${stat}`
}

function formatScopeSection(files, opts) {
  const customFiles = files.filter((f) => f.custom)
  const upstreamFiles = files.filter((f) => !f.custom)
  const lines = [
    `## 1. Fork Scope Audit (${opts.uncommitted ? 'uncommitted' : `${opts.base}...HEAD`})`,
    '',
    `- Total changed files: **${files.length}**`,
    `- Isolated custom files (zero upstream conflict): **${customFiles.length}**`,
    `- Touched upstream files (review for minimal intrusion): **${upstreamFiles.length}**`,
    ''
  ]

  if (upstreamFiles.length > 0) {
    lines.push('### Touched Upstream Files')
    for (const f of upstreamFiles) {
      lines.push(formatFileBullet(f))
    }
    lines.push('')
  }

  if (customFiles.length > 0) {
    lines.push('### Isolated Custom Files')
    for (const f of customFiles) {
      lines.push(formatFileBullet(f))
    }
    lines.push('')
  }

  return { text: lines.join('\n'), upstreamCount: upstreamFiles.length }
}

function runSemgrep(files, opts) {
  if (opts.skipSemgrep) {
    return {
      status: 'skipped',
      text: '## 2. Semgrep Static Scan\n\n- Skipped via `--skip-semgrep`.\n'
    }
  }
  const existing = files.map((f) => f.path).filter((p) => existsSync(resolve(p)))
  if (existing.length === 0) {
    return {
      status: 'pass',
      text: '## 2. Semgrep Static Scan\n\n- No existing changed files to scan.\n'
    }
  }
  const semgrepBin = resolveExecutable('semgrep')
  if (!semgrepBin) {
    return {
      status: 'not-installed',
      text: [
        '## 2. Semgrep Static Scan',
        '',
        '- Status: **SKIPPED** (`semgrep` not found in PATH).',
        '- Install when ready: `pip install semgrep` or `pipx install semgrep`.',
        ''
      ].join('\n')
    }
  }

  console.log('\n[local-review] Running Semgrep over changed files...')
  const res = runResolved(semgrepBin, ['scan', '--config', 'auto', '--error', ...existing])
  const errDetail = res.error ? `Spawn error: ${res.error.message}` : ''
  const output = [errDetail, res.stdout, res.stderr].filter(Boolean).join('\n').trim()
  const ok = !res.error && res.status === 0
  return {
    status: ok ? 'pass' : 'fail',
    text: [
      '## 2. Semgrep Static Scan',
      '',
      `- Status: **${ok ? 'PASS' : 'FAIL'}** (exit ${res.status ?? 'null'})`,
      output ? `\n\`\`\`text\n${output.slice(0, 6000)}\n\`\`\`` : '',
      ''
    ].join('\n')
  }
}

function runCodexReview(opts) {
  if (opts.skipCodex) {
    return {
      status: 'skipped',
      text: '## 3. Local Codex CLI Review\n\n- Skipped via `--skip-codex`.\n'
    }
  }
  const codexBin = resolveExecutable('codex')
  if (!codexBin) {
    return {
      status: 'fail',
      text: [
        '## 3. Local Codex CLI Review',
        '',
        '- Status: **FAILED** (`codex` CLI is required for Stage 3 independent review, but was not found in PATH).',
        '- Install Codex CLI or explicitly pass `--skip-codex` for pre-check only.',
        ''
      ].join('\n')
    }
  }

  const args = opts.uncommitted ? ['review', '--uncommitted'] : ['review', '--base', opts.base]
  console.log(`\n[local-review] Running: ${codexBin} ${args.join(' ')}`)
  const res = runResolved(codexBin, args)
  const errDetail = res.error ? `Spawn error: ${res.error.message}` : ''
  const output = [errDetail, res.stdout, res.stderr].filter(Boolean).join('\n').trim()
  const ok = !res.error && res.status === 0
  return {
    status: ok ? 'pass' : 'fail',
    text: [
      '## 3. Local Codex CLI Review',
      '',
      `- Command: \`codex ${args.join(' ')}\``,
      `- Status: **${ok ? 'COMPLETED' : `FAILED (exit ${res.status ?? 'null'})`}**`,
      '',
      output || '(no output)',
      ''
    ].join('\n')
  }
}

function unwrapCodeSpan(raw) {
  if (raw.startsWith('`') && raw.endsWith('`') && raw.length >= 2) {
    const inner = raw.slice(1, -1)
    if (!inner.includes('`')) {
      return inner
    }
  }
  return raw
}

function parseTopMetadata(content, fileLabel) {
  const lines = content.replace(/^\uFEFF/, '').split(/\r?\n/)
  const fields = new Map()
  let sawTitle = false
  let inList = false

  for (const line of lines) {
    const trimmed = line.trim()
    if (!inList) {
      if (trimmed === '') {
        continue
      }
      if (!sawTitle && /^#\s+\S/.test(trimmed)) {
        sawTitle = true
        continue
      }
      if (!/^[ \t]*[-*+][ \t]+/.test(line)) {
        break
      }
      inList = true
    } else if (!/^[ \t]*[-*+][ \t]+/.test(line)) {
      // Stop immediately at the end of the initial metadata list block.
      break
    }

    const match = line.match(/^[ \t]*[-*+][ \t]+([^:]+?)[ \t]*:[ \t]*(.*?)[ \t]*$/)
    if (!match) {
      throw new Error(`${fileLabel}: malformed metadata item "${trimmed}"`)
    }
    const normalizedKey = match[1].trim().replace(/\s+/g, ' ').toLowerCase()
    const value = match[2]
    if (fields.has(normalizedKey)) {
      throw new Error(`${fileLabel}: duplicate header field "${match[1].trim()}"`)
    }
    fields.set(normalizedKey, value)
  }
  return fields
}

function verifyHandoffPackets(opts) {
  if (!opts.verifyHandoff) {
    return null
  }
  const branchRes = runRaw('git', ['branch', '--show-current'])
  const branch = (branchRes.stdout || '').trim()
  if (branchRes.status !== 0 || !FEATURE_BRANCH_RE.test(branch)) {
    throw new Error(
      `--verify-handoff requires a feat/fix/chore branch (got "${branch || 'detached HEAD'}").`
    )
  }
  const shaRes = runRaw('git', ['rev-parse', '--verify', 'HEAD'])
  const headSha = (shaRes.stdout || '').trim()
  if (shaRes.status !== 0 || !FULL_SHA_RE.test(headSha)) {
    throw new Error(`Failed to resolve full HEAD SHA (got "${headSha}").`)
  }
  if (opts.expectedSha && headSha !== opts.expectedSha) {
    throw new Error(`HEAD SHA mismatch: expected "${opts.expectedSha}", got "${headSha}".`)
  }

  const dirRel = opts.handoffDir || `pr-evidence/${branch.replace(/\//g, '-')}`
  const dirAbs = resolve(dirRel)
  const devPath = resolve(dirAbs, 'DEV_HANDOFF.md')
  const qaPath = resolve(dirAbs, 'QA_REPORT.md')

  if (!existsSync(devPath)) {
    throw new Error(`Missing handoff file: ${devPath}`)
  }
  if (!existsSync(qaPath)) {
    throw new Error(`Missing QA report: ${qaPath}`)
  }

  const devMeta = parseTopMetadata(readFileSync(devPath, 'utf8'), 'DEV_HANDOFF.md')
  const qaMeta = parseTopMetadata(readFileSync(qaPath, 'utf8'), 'QA_REPORT.md')

  const devBranch = unwrapCodeSpan(devMeta.get('branch') || '')
  const devCommit = unwrapCodeSpan(devMeta.get('commit') || '')
  const devRound = (devMeta.get('round') || '').trim()

  const qaBranch = unwrapCodeSpan(qaMeta.get('branch') || '')
  const qaCommit = unwrapCodeSpan(qaMeta.get('commit') || '')
  const qaRound = (qaMeta.get('round') || '').trim()
  const qaVerdict = (qaMeta.get('verdict') || '').trim()

  if (devBranch !== branch) {
    throw new Error(
      `DEV_HANDOFF.md Branch mismatch: expected "${branch}", got "${devBranch || '(missing)'}"`
    )
  }
  if (devCommit !== headSha) {
    throw new Error(
      `DEV_HANDOFF.md Commit mismatch: expected "${headSha}", got "${devCommit || '(missing)'}"`
    )
  }
  if (!ROUND_RE.test(devRound)) {
    throw new Error(
      `DEV_HANDOFF.md Round must be a positive integer (got "${devRound || '(missing)'}")`
    )
  }
  if (qaBranch !== branch) {
    throw new Error(
      `QA_REPORT.md Branch mismatch: expected "${branch}", got "${qaBranch || '(missing)'}"`
    )
  }
  if (qaCommit !== headSha) {
    throw new Error(
      `QA_REPORT.md Commit mismatch: expected "${headSha}", got "${qaCommit || '(missing)'}"`
    )
  }
  if (qaRound !== devRound) {
    throw new Error(
      `Round mismatch between DEV_HANDOFF.md (${devRound}) and QA_REPORT.md (${qaRound || '(missing)'})`
    )
  }
  if (Number(devRound) > MAX_AUTO_ROUND) {
    throw new Error(
      `Round ${devRound} reached the escalation limit (>= ${MAX_AUTO_ROUND + 1}). Escalate directly to the owner without automated review or publication.`
    )
  }
  if (qaVerdict !== 'PASS') {
    throw new Error(
      `QA_REPORT.md top metadata VERDICT must be exactly "PASS" (got "${qaVerdict || '(missing)'}")`
    )
  }

  return [
    '## 0. Handoff & QA Verification',
    '',
    `- Status: **PASS**`,
    `- Directory: \`${dirRel.replace(/\\/g, '/')}\``,
    `- Branch: \`${branch}\``,
    `- Commit: \`${headSha}\``,
    `- Round: ${devRound}`,
    `- QA Verdict: \`${qaVerdict}\``,
    ''
  ].join('\n')
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  ensureCleanTreeForBranchReview(opts)
  const handoffSection = verifyHandoffPackets(opts)
  if (opts.verifyOnly) {
    console.log(handoffSection)
    return
  }
  const files = collectDiffFiles(opts)
  const scope = formatScopeSection(files, opts)
  const semgrep = runSemgrep(files, opts)
  const codex = runCodexReview(opts)

  const report = ['# Local Review Report', '', handoffSection, scope.text, semgrep.text, codex.text]
    .filter((section) => section !== null)
    .join('\n')

  console.log(`\n${report}`)

  if (opts.out) {
    const outPath = resolve(opts.out)
    mkdirSync(dirname(outPath), { recursive: true })
    writeFileSync(outPath, report, 'utf8')
    console.log(`[local-review] Report written to ${outPath}`)
  }

  if (semgrep.status === 'fail' || codex.status === 'fail') {
    process.exit(1)
  }
}

try {
  main()
} catch (err) {
  console.error(`[local-review] ERROR: ${err instanceof Error ? err.message : String(err)}`)
  process.exit(1)
}
