#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

const CUSTOM_PREFIXES = [
  'docs/agents-md-refs/custom/',
  'extensions/',
  'src/main/custom/',
  'src/renderer/src/custom/',
  'mobile/src/custom/',
  'native/custom-'
]

const CUSTOM_EXACT_PATTERNS = [/^\.github\/workflows\/custom-[^/]+\.ya?ml$/]

function parseArgs(argv) {
  const opts = {
    base: 'custom/main',
    uncommitted: false,
    skipCodex: false,
    skipSemgrep: false,
    allowDirty: false,
    out: null
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--base' && argv[i + 1]) {
      opts.base = argv[++i]
    } else if (arg === '--uncommitted') {
      opts.uncommitted = true
    } else if (arg === '--skip-codex') {
      opts.skipCodex = true
    } else if (arg === '--skip-semgrep') {
      opts.skipSemgrep = true
    } else if (arg === '--allow-dirty') {
      opts.allowDirty = true
    } else if (arg === '--out' && argv[i + 1]) {
      opts.out = argv[++i]
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        [
          'Usage: node docs/agents-md-refs/custom/scripts/local-review.mjs [options]',
          '',
          'Options:',
          '  --base <branch>   Base branch to diff against (default: custom/main)',
          '  --uncommitted     Inspect uncommitted changes instead of branch diff',
          '  --allow-dirty     Allow branch diff review even with uncommitted edits',
          '  --skip-semgrep    Skip Semgrep static security scan',
          '  --skip-codex      Skip required local Codex CLI review',
          '  --out <file>      Write Markdown summary report to a file'
        ].join('\n')
      )
      process.exit(0)
    }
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
    if (exe) return exe
    const cmdShim = candidates.find((p) => /\.(cmd|bat)$/i.test(p))
    if (cmdShim) return cmdShim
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
    if (!filePath) continue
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
    throw new Error(`git ${numstatArgs.join(' ')} failed: ${numstat.stderr?.trim() || 'unknown error'}`)
  }

  const files = parseNulNumstat(numstat.stdout || '')

  if (opts.uncommitted) {
    const untracked = runRaw('git', ['ls-files', '--others', '--exclude-standard', '-z'])
    for (const filePath of (untracked.stdout || '').split('\0')) {
      if (!filePath || files.some((f) => f.path === filePath)) continue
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
    for (const f of upstreamFiles) lines.push(formatFileBullet(f))
    lines.push('')
  }

  if (customFiles.length > 0) {
    lines.push('### Isolated Custom Files')
    for (const f of customFiles) lines.push(formatFileBullet(f))
    lines.push('')
  }

  return { text: lines.join('\n'), upstreamCount: upstreamFiles.length }
}

function runSemgrep(files, opts) {
  if (opts.skipSemgrep) {
    return { status: 'skipped', text: '## 2. Semgrep Static Scan\n\n- Skipped via `--skip-semgrep`.\n' }
  }
  const existing = files.map((f) => f.path).filter((p) => existsSync(resolve(p)))
  if (existing.length === 0) {
    return { status: 'pass', text: '## 2. Semgrep Static Scan\n\n- No existing changed files to scan.\n' }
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
    return { status: 'skipped', text: '## 3. Local Codex CLI Review\n\n- Skipped via `--skip-codex`.\n' }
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

function main() {
  const opts = parseArgs(process.argv.slice(2))
  ensureCleanTreeForBranchReview(opts)
  const files = collectDiffFiles(opts)
  const scope = formatScopeSection(files, opts)
  const semgrep = runSemgrep(files, opts)
  const codex = runCodexReview(opts)

  const report = ['# Local Review Report', '', scope.text, semgrep.text, codex.text].join('\n')

  console.log('\n' + report)

  if (opts.out) {
    const outPath = resolve(opts.out)
    writeFileSync(outPath, report, 'utf8')
    console.log(`[local-review] Report written to ${outPath}`)
  }

  if (semgrep.status === 'fail' || codex.status === 'fail') {
    process.exit(1)
  }
}

main()
