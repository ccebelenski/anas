import type { ZodType } from 'zod'
import type { CommandExecutor, ExecResult } from '../executor/types.js'
import { readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { hasControlChars } from '@anas/shared'
import { writeFileAtomic } from './config-writer.js'
import { SYSTEMCTL } from './service-reload.js'

/**
 * The ONE systemd unit-store helper module — the plumbing every ANAS unit-store
 * shares (replication, backup, snapshot schedules, and now the scrub schedule).
 * Each store embeds its canonical schedule JSON in its `.service` file as a
 * marker comment (`X-ANAS-Task=` / `X-ANAS-Schedule=`), zod-validates it on
 * read, and drives systemctl to reload + enable/disable. That shape was four
 * hand-copied implementations; the copies diverge into bugs (single source of
 * truth), so the marker parse, the unit-dir listing and the two little
 * filesystem/exec helpers live ONCE here. Rendering and the per-store store
 * semantics (what a write enables, when a removal happens) stay per-store —
 * those genuinely differ.
 */

/**
 * Regex matching a unit's marker line (with or without the leading `# `),
 * capturing the JSON after the marker. The marker is a plain `X-ANAS-…=`
 * token; every regex metacharacter in it is escaped. Compiled once per marker
 * (the two stores in tree mean exactly two entries) and cached at module scope.
 */
const MARKER_RE_CACHE = new Map<string, RegExp>()
const REGEX_METACHARS = /[.*+?^${}()|[\]\\]/g

export function markerRegex(marker: string): RegExp {
  let re = MARKER_RE_CACHE.get(marker)
  if (!re) {
    const escaped = marker.replace(REGEX_METACHARS, '\\$&')
    re = new RegExp(`^#?\\s*${escaped}(.*)$`)
    MARKER_RE_CACHE.set(marker, re)
  }
  return re
}

/**
 * Parse the canonical JSON out of a unit file's marker line, zod-validated.
 * Returns null when the marker is absent or the JSON does not parse/validate —
 * a unit we did not write (or that we cannot read back) is never adopted.
 */
export function parseMarkedJson<T>(content: string, marker: string, schema: ZodType<T>): T | null {
  const re = markerRegex(marker)
  for (const line of content.split('\n')) {
    const m = line.match(re)
    if (!m)
      continue
    try {
      const parsed = schema.safeParse(JSON.parse(m[1]))
      return parsed.success ? parsed.data : null
    }
    catch {
      return null
    }
  }
  return null
}

// --- Injection guards (cr.51 / review C1) ------------------------------------

/**
 * Refuse a value that would break out of its unit line. A control character in
 * ANY interpolated value (a `Description=`, an `ExecStart=` token) ends that
 * line and forges the next one — systemd merges repeated sections, so a
 * newline in a task/schedule name injects a directive (`ExecStartPre=`) the
 * daemon then runs as root. The shared schemas forbid such values at the
 * boundary; the unit file is a security boundary in its own right, so every
 * writer asks again before rendering. Throws — the caller writes NOTHING.
 */
export function refuseControlChars(value: string, field: string): void {
  if (hasControlChars(value))
    throw new Error(`Unit ${field} must not contain control characters (newline, carriage return, NUL, …)`)
}

// A token carrying one of these needs double quotes: systemd's splitter ends
// an argument on whitespace, `;` starts a SECOND command, and a bare quote
// character opens/closes quoting (systemd.service(5) "Command lines").
const NEEDS_QUOTE_RE = /["';\s]/
const BACKSLASH_RE = /\\/g
const SPECIFIER_RE = /%/g
const DOLLAR_RE = /\$/g
const DQUOTE_RE = /"/g

/**
 * Quote an ExecStart token so systemd's own splitter round-trips it — the
 * token as written parses back to EXACTLY the input string (cr.51r made this
 * true; before it, only whitespace and empty strings were handled and
 * systemd's own syntax passed through raw). Per systemd.service(5) "Command
 * lines": `%` (specifier), `$` (variable) and `\` (escape) are doubled —
 * `%%`, `$$` and `\\` are how systemd spells those literals — and a token
 * carrying a quote or command-separator character (`"`, `'`, `;`) or
 * whitespace is double-quoted, with inner `"` and `\` escaped. Slug tokens —
 * every token our writers emit today — pass through byte-identical, so no
 * existing unit changes. The control-character refusal (cr.51, was
 * replication's private `quoteExecArg`) covers NUL and TAB too — exactly what
 * the shared schemas reject, so the writer and the schema draw the same line.
 */
export function quoteExecArg(a: string): string {
  refuseControlChars(a, 'ExecStart argument')
  // systemd's own metacharacters first; the quoting pass below then escapes
  // the token's `"` without touching the backslashes already doubled. (The
  // `$` pass uses a function: `$$` in a replacement string is itself an
  // escape for a single `$`.)
  let out = a.replace(BACKSLASH_RE, '\\\\').replace(SPECIFIER_RE, '%%').replace(DOLLAR_RE, () => '$$')
  if (a === '' || NEEDS_QUOTE_RE.test(a))
    out = `"${out.replace(DQUOTE_RE, '\\"')}"`
  return out
}

/**
 * One unit file read as utf-8 text, or the raw ERROR — the plumbing keeping the
 * filesystem's answer and leaving the policy to the caller, because the unit
 * stores draw the absent/unreadable line differently (a task read treats
 * ENOENT and ENOTDIR as absent; the scrub read treats only ENOENT so, and
 * a list turns every error into an unreadable row).
 */
export type UnitFileRead
  = | { state: 'text', text: string }
    | { state: 'error', error: unknown }

/** Read one unit file, handing back its text or the error that stopped the read. */
export async function readUnitFileOutcome(path: string): Promise<UnitFileRead> {
  try {
    return { state: 'text', text: await readFile(path, 'utf-8') }
  }
  catch (error) {
    return { state: 'error', error }
  }
}

/** Read one unit file as utf-8 text; null when absent or unreadable. */
export async function readUnitFile(dir: string, name: string): Promise<string | null> {
  const read = await readUnitFileOutcome(join(dir, name))
  return read.state === 'text' ? read.text : null
}

/**
 * A unit file's text before a write — null only when there is no file (ENOENT);
 * any OTHER error THROWS, because a rollback that cannot read what it must
 * restore has to fail rather than overwrite with a guess.
 */
export async function readUnitFilePrior(path: string): Promise<string | null> {
  const read = await readUnitFileOutcome(path)
  if (read.state === 'text')
    return read.text
  if ((read.error as NodeJS.ErrnoException).code === 'ENOENT')
    return null
  throw read.error
}

/**
 * Write a unit file's text in place (utf-8, default mode) — the plain writer
 * the node pairs use, whose file bytes are what they have always been. Throws;
 * the caller owns the rollback.
 */
export async function writeUnitFile(dir: string, name: string, text: string): Promise<void> {
  await writeFile(join(dir, name), text, 'utf-8')
}

/**
 * Write a unit file atomically (temp + rename, mode 0o644) — the task store's
 * writer: a crash or a full disk never leaves a truncated unit, and an edit
 * keeps the file's content all-or-nothing. Throws.
 */
export async function writeUnitFileAtomic(path: string, data: string): Promise<void> {
  await writeFileAtomic(path, data, { mode: 0o644 })
}

/** Remove a unit file, letting a failure THROW (the strict counterpart of {@link unlinkQuiet}). */
export async function removeUnitFile(path: string): Promise<void> {
  await unlink(path)
}

/**
 * The outcome of removing one unit file, as a code: it went, it was already
 * absent (the goal state holds), or it could not be removed and here is the
 * error. The task stores' remover reports the last one to the operator; a
 * boolean cannot tell "already gone" from "still there".
 */
export type UnitFileRemoval
  = | { state: 'removed' }
    | { state: 'absent' }
    | { state: 'failed', error: unknown }

/** Remove one unit file, handing the outcome back as a {@link UnitFileRemoval}. */
export async function removeUnitFileOutcome(path: string): Promise<UnitFileRemoval> {
  try {
    await unlink(path)
    return { state: 'removed' }
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return { state: 'absent' }
    return { state: 'failed', error }
  }
}

/**
 * Every entry NAME in a directory, or the raw ERROR — the plumbing keeps the
 * filesystem's answer; the caller decides what ENOENT means to it (an empty
 * stamp dir, an absent unit dir, or an unlistable one).
 */
export type DirListing
  = | { code: 'ok', names: string[] }
    | { code: 'unreadable', error: unknown }

/** List a directory's entry names, or hand back the error that stopped the read. */
export async function readDirNames(dir: string): Promise<DirListing> {
  try {
    return { code: 'ok', names: await readdir(dir) }
  }
  catch (error) {
    return { code: 'unreadable', error }
  }
}

/** A file's mtime in epoch ms, or null for any stat error (vanished or unreadable). */
export async function unitFileMtimeMs(path: string): Promise<number | null> {
  try {
    return (await stat(path)).mtimeMs
  }
  catch {
    return null
  }
}

/**
 * All `<prefix>*.service` file NAMES in a unit dir, plus whether the dir could
 * be read at all (`complete: false` = readdir failed, `files` is []). A caller
 * that must not mistake "unreadable" for "empty" — a destroy decision that
 * depends on what other units say — checks `complete`.
 */
export async function listServiceUnitsChecked(dir: string, prefix: string): Promise<{ files: string[], complete: boolean }> {
  const listing = await readDirNames(dir)
  if (listing.code === 'unreadable')
    return { files: [], complete: false }
  return { files: listing.names.filter(f => f.startsWith(prefix) && f.endsWith('.service')), complete: true }
}

/**
 * Where systemd records a Persistent timer's last fire — `stamp-<unit>.timer`
 * beside `/etc/systemd/system`, NOT with the unit files. A leftover stamp makes
 * a re-enabled or re-created timer fire at once (the stamp reads as a missed
 * run), so every ANAS store that removes a timer deletes its stamp alongside
 * the units. Read per call, not at import, so a test can point it at a scratch
 * dir by env after the modules are loaded. ONE home for the path — the scrub
 * store knew it first, the task stores now share it.
 */
export function systemdTimersStampDir(): string {
  return process.env.ANAS_TIMERS_STAMP_DIR ?? '/var/lib/systemd/timers'
}

/**
 * Delete a file quietly — a missing file is fine, the goal state already holds.
 * Returns whether the file was actually removed (false on any error), so a
 * sweep that logs what it deleted can tell the difference.
 */
export async function unlinkQuiet(path: string): Promise<boolean> {
  try {
    await unlink(path)
    return true
  }
  catch {
    // Missing file is fine — the goal state (absent) already holds.
    return false
  }
}

/**
 * Run one systemctl call and hand back its result — the plumbing's ONE place
 * that names the binary. It throws only when the executor cannot START the
 * command; a nonzero EXIT is the caller's to read (some ignore it, some branch).
 */
export async function execSystemctl(executor: CommandExecutor, args: string[]): Promise<ExecResult> {
  return executor.exec(SYSTEMCTL, args)
}

/** Run one systemctl call, throwing its stderr on a nonzero exit. */
export async function runSystemctl(executor: CommandExecutor, args: string[]): Promise<void> {
  const r = await execSystemctl(executor, args)
  if (r.exitCode !== 0)
    throw new Error(r.stderr.trim() || `systemctl ${args.join(' ')} exited with code ${r.exitCode}`)
}

/**
 * Run one systemctl call best-effort: a failure to START the command is
 * swallowed and its EXIT CODE is not checked (the goal state holds either way).
 * Returns whether the command ran at all — a reset of nothing must not throw,
 * but a caller that reports success can tell "it ran" from "it could not".
 */
export async function runSystemctlBestEffort(executor: CommandExecutor, args: string[]): Promise<boolean> {
  return execSystemctl(executor, args).then(() => true, () => false)
}

/**
 * Start a unit without blocking — `systemctl start --no-block <unit>` — so the
 * caller owns the run's timeout. A nonzero start throws with the command's
 * stderr, or the exit-code sentence when it said nothing.
 */
export async function startUnitNoBlock(executor: CommandExecutor, unit: string): Promise<void> {
  const r = await execSystemctl(executor, ['start', '--no-block', unit])
  if (r.exitCode !== 0)
    throw new Error(r.stderr.trim() || `systemctl start ${unit} exited with code ${r.exitCode}`)
}
