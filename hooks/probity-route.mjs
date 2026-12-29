// agent-skills Probity router (PreToolUse)
//
// Probity's own hook lives in each repository's .claude/settings.json, and
// Claude Code reads that file only from the folder a session was opened on.
// A session opened on a parent folder (a workspace that clones its code
// repositories inside it, or a cloud thread opened above several repos)
// therefore loaded no repository's rules (#325). Plugin hooks load
// wherever the session is opened, so this one finds the repository that
// owns each call and runs that repository's own probity-claude there.
//
// - The project's own config wins: when $CLAUDE_PROJECT_DIR has a live
//   probity.config.* at its root, its own hook judges, and this exits
//   (unless it was run with --own, below).
// - A Write, Edit or NotebookEdit goes to the nearest live config above
//   the file, inside the project. A command goes to the repository of its
//   `git -C <dir>` or leading `cd <dir> &&`, else of the session's cwd;
//   when that is none, to each repository whose path the command names.
//   The first deny stands.
// - A repository with a config but no node_modules/.bin/probity-claude is
//   denied with the install command, except that command itself.
// - With --own it is a project's own hook, for the time before the first
//   install creates that bin (this repository's .claude/settings.json,
//   #358): the project owns every call, wherever the call points.
// - A live config has .git or .claude beside it; anything else is a
//   template (the same test as probity-notice.sh).
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

const CONFIG_NAMES = ['ts', 'mts', 'js', 'mjs'].map((ext) => `probity.config.${ext}`)
// An install, alone or after a `cd`, with flags (`--prefix <dir>` may take
// its value after a space, #346). A bare `cd <dir>` is allowed too, so the
// install can run in a later call from there.
// Every value (a cd target, a --prefix, an =value) is a plain path word, so
// no `;`, `$`, backtick, redirect or quote can smuggle another command in.
const WORD = String.raw`[\w./~@+:,=-]+`
// The install's output may be cut short, by a filter that names no file (#328).
const SHORTENED = String.raw`(?: +2>&1)?(?: *\| *(?:tail|head)(?: +-(?:n *)?\d+)?)?`
// Only spaces separate words: a line break would start another command.
// A flag is never read as `--prefix`, so each word matches in one way.
const INSTALL = new RegExp(
  String.raw`^\s*(?:cd +${WORD}\s*$|(?:cd +${WORD} *(?:&&|;)\s*)?(?:npm +(?:ci|install|i)|pnpm +(?:install|i)|yarn(?: +install)?|bun +install)(?: +(?:--prefix +${WORD}|-(?!-prefix )[\w-]+(?:=${WORD})?))*${SHORTENED}\s*$)`,
)

const isLive = (dir) =>
  CONFIG_NAMES.some((name) => existsSync(join(dir, name))) &&
  (existsSync(join(dir, '.git')) || existsSync(join(dir, '.claude')))

const within = (parent, child) => {
  const path = relative(parent, child)
  return path !== '' && !path.startsWith(`..${sep}`) && path !== '..' && !isAbsolute(path)
}

/** The nearest live repository at or above `start`, strictly inside `project`. */
function ownerOf(start, project) {
  for (let dir = start; within(project, dir); dir = dirname(dir)) {
    if (isLive(dir)) return dir
  }
  return null
}

/** `git -C <dir>`, else a leading `cd <dir> &&`; null when the command names neither. */
function commandDirectory(command) {
  const unquote = (value) => value.replace(/^(['"])(.*)\1$/, '$2')
  const gitDashC = command.match(/\bgit\s+-C\s+("[^"]+"|'[^']+'|\S+)/)
  const cd = command.match(/^\s*cd\s+("[^"]+"|'[^']+'|[^\s;&|]+)\s*(?:&&|;)/)
  const target = gitDashC?.[1] ?? cd?.[1]
  return target ? unquote(target) : null
}

const SKIP = new Set(['node_modules', '.git', 'build', 'dist', '.gradle'])

/** Live repositories below `project`, at most `depth` levels down. */
function reposBelow(project, depth = 4) {
  const found = []
  const walk = (dir, level) => {
    if (level > depth) return
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || SKIP.has(entry.name)) continue
      const child = join(dir, entry.name)
      if (isLive(child)) found.push(child)
      walk(child, level + 1)
    }
  }
  walk(project, 1)
  return found
}

/** The repositories a payload belongs to, nearest first. */
function owners(payload, project) {
  const input = payload.tool_input ?? {}
  const cwd = typeof payload.cwd === 'string' ? payload.cwd : project
  const file = [input.file_path, input.notebook_path].find((value) => typeof value === 'string')
  if (file) {
    const owner = ownerOf(dirname(resolve(cwd, file)), project)
    return owner ? [owner] : []
  }
  if (typeof input.command !== 'string') return []
  const owner = ownerOf(resolve(cwd, commandDirectory(input.command) ?? '.'), project)
  if (owner) return [owner]
  // A command run from outside every repository may still name one's files.
  return reposBelow(project)
    .filter((repo) => input.command.includes(repo) || input.command.includes(relative(cwd, repo) + '/'))
    .sort((a, b) => b.length - a.length)
}

const deny = (reason) =>
  JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } })

function main() {
  const raw = readFileSync(0, 'utf8')
  const project = resolve(process.env.CLAUDE_PROJECT_DIR || process.cwd())
  // Run as the project's own hook, not the plugin's: every call is the project's.
  const own = process.argv.includes('--own')
  if (!own && isLive(project)) return
  let payload
  try {
    payload = JSON.parse(raw)
  } catch {
    if (own) process.exit(2)
    return
  }
  if (own && !payload) process.exit(2)
  let passed = ''
  for (const repo of own ? [project] : owners(payload, project)) {
    const bin = join(repo, 'node_modules', '.bin', 'probity-claude')
    if (!existsSync(bin)) {
      if (payload.tool_name === 'Bash' && INSTALL.test(payload.tool_input?.command ?? '')) return
      process.stdout.write(
        deny(
          `Probity: ${repo} has a Probity config, but its packages aren't installed, so its rules can't judge this call. ` +
            `Install them first, in a call of its own: ${own ? '`npm ci` from its root, ' : ''}\`npm ci --prefix ${repo}\` or \`cd ${repo} && npm ci\` ` +
            '(with nothing else chained after it, except `2>&1` and a pipe into `tail` or `head`) is allowed.',
        ),
      )
      return
    }
    const run = spawnSync(bin, [], { cwd: repo, input: raw, encoding: 'utf8' })
    if (run.stderr) process.stderr.write(run.stderr)
    if (run.status === 2 || (own && run.status !== 0)) process.exit(2)
    if (run.stdout.includes('"permissionDecision":"deny"') || run.stdout.includes('"permissionDecision": "deny"')) {
      process.stdout.write(run.stdout)
      return
    }
    if (!passed && run.stdout.trim()) passed = run.stdout
  }
  // One response only: the first repository's, when none denied.
  if (passed) process.stdout.write(passed)
}

main()
