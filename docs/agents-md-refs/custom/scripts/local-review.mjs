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
          '  --skip-semgrep    Skip Semgrep static security scan',
          '  --skip-codex      Skip local Codex CLI review',
          '  --out <file>      Write Markdown summary report to a file'
        ].join('\n')
      )
      process.exit(0)
    }
  }
  return opts
}

function run(cmd, args, options = {}) {
  const result = spawnSync(cmd, args, {
    encoding: 'utf8',
    stdio: options.inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'],
    shell: false,
    ...options
  })
  return result
}

function commandExists(name) {
  const probe = process.platform === 'win32' ? run('where', [name]) : run('which', [name])
  return probe.status === 0
}

function isCustomPath(filePath) {
  const normalized = filePath.replace(/\\/g, '/')
  return (
    CUSTOM_PREFIXES.some((prefix) => normalized.startsWith(prefix)) ||
    CUSTOM_EXACT_PATTERNS.some((re) => re.test(normalized))
  )
}

function collectDiffFiles(opts) {
  const numstatArgs = opts.uncommitted
    ? ['diff', '--numstat', 'HEAD']
    : ['diff', '--numstat', `${opts.base}...HEAD`]
  const numstat = run('git', numstatArgs)
  if (numstat.status !== 0) {
    throw new Error(`git ${numstatArgs.join(' ')} failed: ${numstat.stderr?.trim() || 'unknown error'}`)
  }

  const files = []
  for (const line of (numstat.stdout || '').split(/\r?\n/)) {
    if (!line.trim()) continue
    const [addedRaw, deletedRaw, ...pathParts] = line.split('\t')
    const filePath = pathParts.join('\t').trim()
    if (!filePath) continue
    files.push({
      path: filePath,
      added: addedRaw === '-' ? 0 : Number(addedRaw) || 0,
      deleted: deletedRaw === '-' ? 0 : Number(deletedRaw) || 0,
      binary: addedRaw === '-' || deletedRaw === '-',
      custom: isCustomPath(filePath)
    })
  }

  if (opts.uncommitted) {
    const untracked = run('git', ['ls-files', '--others', '--exclude-standard'])
    for (const line of (untracked.stdout || '').split(/\r?\n/)) {
      const filePath = line.trim()
      if (!filePath || files.some((f) => f.path === filePath)) continue
      files.push({
        path: filePath,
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
      const stat = f.untracked ? '(untracked)' : f.binary ? '(binary)' : `(+${f.added} / -${f.deleted})`
      lines.push(`- \`${f.path}\` ${stat}`)
    }
    lines.push('')
  }

  if (customFiles.length > 0) {
    lines.push('### Isolated Custom Files')
    for (const f of customFiles) {
      const stat = f.untracked ? '(untracked)' : f.binary ? '(binary)' : `(+${f.added} / -${f.deleted})`
      lines.push(`- \`${f.path}\` ${stat}`)
    }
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
  if (!commandExists('semgrep')) {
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
  const res = run('semgrep', ['scan', '--config', 'auto', '--error', ...existing])
  const output = [res.stdout, res.stderr].filter(Boolean).join('\n').trim()
  const ok = res.status === 0
  return {
    status: ok ? 'pass' : 'fail',
    text: [
      '## 2. Semgrep Static Scan',
      '',
      `- Status: **${ok ? 'PASS' : 'FAIL'}** (exit ${res.status})`,
      output ? `\n\`\`\`text\n${output.slice(0, 6000)}\n\`\`\`` : '',
      ''
    ].join('\n')
  }
}

function runCodexReview(opts) {
  if (opts.skipCodex) {
    return { status: 'skipped', text: '## 3. Local Codex CLI Review\n\n- Skipped via `--skip-codex`.\n' }
  }
  if (!commandExists('codex')) {
    return {
      status: 'not-installed',
      text: '## 3. Local Codex CLI Review\n\n- Status: **SKIPPED** (`codex` CLI not found in PATH).\n'
    }
  }

  // `codex review --base` and positional `[PROMPT]` are separate modes in some CLI builds, so keep `--base` clean.
  const args = opts.uncommitted ? ['review', '--uncommitted'] : ['review', '--base', opts.base]
  console.log(`\n[local-review] Running: codex ${args.join(' ')}`)
  const res = run('codex', args)
  const output = [res.stdout, res.stderr].filter(Boolean).join('\n').trim()
  const ok = res.status === 0
  return {
    status: ok ? 'pass' : 'fail',
    text: [
      '## 3. Local Codex CLI Review',
      '',
      `- Command: \`codex ${args.join(' ')}\``,
      `- Status: **${ok ? 'COMPLETED' : `FAILED (exit ${res.status})`}**`,
      '',
      output ? output : '(no output)',
      ''
    ].join('\n')
  }
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  const files = collectDiffFiles(opts)
  const scope = formatScopeSection(files, opts)
  const semgrep = runSemgrep(files, opts)
  const codex = runCodexReview(opts)

  const report = [
    '# Local Review Report',
    '',
    scope.text,
    semgrep.text,
    codex.text
  ].join('\n')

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
