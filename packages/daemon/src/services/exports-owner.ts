import type { NfsClient, NfsExport } from '@anas/shared'
import type { CommandExecutor } from '../executor/types.js'
import type { ExportOnLine } from '../parsers/exports.js'
import { sameConfigPath } from '@anas/shared'
import { addExport, exportsOnLines, parseExports, parseExportsByPath, removeExport, replaceExport, serializeClients } from '../parsers/exports.js'
import { ConfigBackupError, ConfigConflictError, editConfig, sha256 } from './config-writer.js'
import { exportsFile } from './exports-file.js'

/**
 * The /etc/exports OWNER's operations (own.8 pilot: the owner contract applied
 * to one file before the other config files follow). It answers the questions
 * and performs the acts every caller used to do by hand:
 *
 *  - ONE finder for an export's entries in the text (`exportsOnLines`, keyed by
 *    the shared package's `sameConfigPath`): the revision, "is it there" and
 *    "is it on more than one line" all come from it, so `/srv/a` and `/srv/a/`
 *    are one export at every door;
 *  - a read, list and get that answer a precise code (`absent` is a state);
 *  - the whole change sequence: the `exportfs -ra` baseline, the surgical write
 *    through the config writer, the reload, and — when `exportfs` rejects the
 *    change — the restore of the previous bytes, the read-back that proves it,
 *    and the reload of the restored file.
 *
 * Every operation answers a discriminated union on `code` and returns FACTS:
 * never an operator sentence (the route keeps those), never an exception for
 * an expected outcome. The writer's failures keep their own codes rather than
 * being renamed into a generic one: a conflict, a backup that could not be
 * written, and a write that failed for any other reason (the file turned into
 * a directory, the parent went away) each answer themselves.
 */

/** `exportfs -ra` re-reads /etc/exports and syncs the kernel export table. */
const EXPORTFS = '/usr/sbin/exportfs'

/** The file `exportfs -ra` itself re-reads; it is not an export it can name. */
const EXPORTS_FILE = '/etc/exports'

/** What ends a path token in an exportfs error line: blanks, a colon, a quote. */
const EXPORT_ERROR_BOUNDS = /[\s:,"']/

/** One line an export is on: its 1-based line in the file and that line's clients. */
export interface ExportEntry {
  line: number
  clients: NfsClient[]
}

/** One export as the file holds it, with the revision a change is bound to. */
export interface ExportItem {
  /** The export as the API shapes it: one per path, every line's clients in file order. */
  export: NfsExport
  /**
   * sha256 of every line the export is on, in file order, joined by `\n`.
   * A path on one line is its own text — the value it always had; a path on
   * several lines covers all of them, so the confirm sheet's every line is
   * bound.
   */
  revision: string
  /** Every entry that exports this path, in file order; more than one means the path is duplicated. */
  entries: ExportEntry[]
}

/** Every export in the file. An absent file is `ok` with no items. */
export type ExportsList
  = | { code: 'ok', items: ExportItem[] }
    | { code: 'unreadable', path: string, reason: string }

/** One export, by path. */
export type ExportGet
  = | { code: 'ok', item: ExportItem }
    | { code: 'absent' }
    | { code: 'unreadable', path: string, reason: string }

/** The paths a file's text exports, one per LINE (a path on several lines appears once per line), in file order. */
function pathsIn(text: string): string[] {
  return parseExports(text).map(exp => exp.path)
}

/**
 * Every path the file exports, one per LINE, from ONE read of the file: the
 * three answers a caller branches on itself. A path named on several lines
 * appears once per line — the folder views and the dashboard count read the
 * file's own lines today (unlike {@link list}, which is one item per path).
 */
export type ExportPathsRead
  = | { code: 'ok', paths: string[] }
    | { code: 'absent' }
    | { code: 'unreadable', path: string, reason: string }

async function pathsOf(path: string): Promise<ExportPathsRead> {
  const read = await exportsFile.read(path)
  if (read.code === 'unreadable')
    return read
  if (read.code === 'absent')
    return { code: 'absent' }
  return { code: 'ok', paths: pathsIn(read.text) }
}

/** What a reload of the kernel's export table said. */
export interface ReloadReport {
  /** False when the command could not run at all; `message` carries why. */
  ran: boolean
  /** The command's exit code was 0. */
  ok: boolean
  /** Its stderr, one trimmed non-blank line each. */
  errors: string[]
  /**
   * The error lines that do NOT predate the change being reloaded (main's
   * waiver, cr4.conf D-3a): a line predates it only when the baseline printed
   * it verbatim, it names an export, and it does not name the changed path.
   * Empty for the baseline itself.
   */
  against: string[]
  /** stderr trimmed, or the exit code's own note when stderr was blank. */
  message: string
}

/** What happened to the file after `exportfs` refused the change. */
export type RestoreReport
  = | { code: 'restored', reload: ReloadReport }
    | {
      code: 'not-restored'
      /** 1-based line of every entry for the path NOW. */
      lines: number[]
      /** Whether this job's change wrote a line for the path (a remove wrote none). */
      wrote: boolean
      /** Where the line this job wrote sits now, or null when it is not in the file. */
      wroteLine: number | null
    }
    | { code: 'restore-failed', reason: string }

/** What a change answered: one precise code, and the export as the file holds it. */
export type ExportChange
  = | {
    code: 'written'
    /**
     * The export RE-READ from the file after the write and reload — never the
     * bytes this job sent. `unreadable` says the read-back could not see the
     * file; the read never stands in what it did not read.
     */
    after: ExportGet
    reload: ReloadReport
    /** How many lines for the path the change took out: a remove's count, 0 for a create or a replace. */
    removedLines: number
  }
  | { code: 'unchanged', item: ExportItem }
  | { code: 'exists', item: ExportItem }
  | { code: 'absent' }
  | { code: 'duplicated', lines: number[] }
  | { code: 'changed', item: ExportItem }
  /** The baseline reload could not run at all: nothing was written. */
  | { code: 'reload-unavailable', reload: ReloadReport }
  | { code: 'rejected', reload: ReloadReport, against: string[], restore: RestoreReport }
  | { code: 'conflict' }
  | { code: 'backup-failed', backup: string, reason: string }
  /** The writer failed for a reason of its own: nothing was written; `reason` is the error's message. */
  | { code: 'write-failed', reason: string }
  | { code: 'unreadable', path: string, reason: string }

/** The sequence's steps, told as NAMES — a caller says its own sentences. */
export type ChangeStep = 'baseline' | 'writing' | 'reloading' | 'restoring'

export interface ChangeOptions {
  /** The revision the change was computed from; a different one in the file answers `changed`. Omitted: not checked. */
  ifRevision?: string
  /** Told as the sequence advances: the baseline, the write, the reload, the restore. */
  onStep?: (step: ChangeStep) => void
}

/** A message from an error value, the way the sequence always reported one. */
function why(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/**
 * The paths an `exportfs -ra` error line NAMES, read as whole tokens. An
 * exportfs error quotes the export it choked on as a path (`exportfs: Failed
 * to stat /testpool/share1: No such file or directory` — node pass capture),
 * so a path begins at a `/` that starts the line or follows a blank, a colon
 * or a quote, and ends at the next one. `/etc/exports` is the file being
 * reloaded, never an export (`exportfs: /etc/exports:3: unknown keyword`). A
 * line with no path in it (`exportfs: duplicated export entries`) names no
 * export (cr4.conf D-3a).
 */
function pathsInExportError(line: string): string[] {
  const out: string[] = []
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '"') {
      // A quoted path is one token, blanks inside it included.
      const end = line.indexOf('"', i + 1)
      const text = end === -1 ? line.slice(i + 1) : line.slice(i + 1, end)
      if (text.startsWith('/'))
        out.push(text)
      i = end === -1 ? line.length : end
      continue
    }
    if (line[i] !== '/')
      continue
    const before = i === 0 ? '' : line[i - 1]
    if (before !== '' && !EXPORT_ERROR_BOUNDS.test(before))
      continue // a slash inside a word does not begin a path
    let end = i + 1
    while (end < line.length && !EXPORT_ERROR_BOUNDS.test(line[end]))
      end++
    out.push(line.slice(i, end))
    i = end - 1
  }
  return out.filter(path => !sameConfigPath(path, EXPORTS_FILE))
}

/** One `exportfs -ra`: what it said. A command that cannot run is answered, never raised. */
async function reload(executor: CommandExecutor): Promise<ReloadReport> {
  try {
    const r = await executor.exec(EXPORTFS, ['-ra'])
    const errors = r.stderr.split('\n').map(line => line.trim()).filter(line => line !== '')
    return { ran: true, ok: r.exitCode === 0, errors, against: [], message: r.stderr.trim() || `exportfs -ra exited with code ${r.exitCode}` }
  }
  catch (err) {
    return { ran: false, ok: false, errors: [], against: [], message: why(err) }
  }
}

/** One reload's report with the error lines that do not predate the change. */
function withAgainst(report: ReloadReport, baseline: ReloadReport, exportPath: string): ReloadReport {
  const known = new Set(baseline.ok ? [] : baseline.errors)
  const against = report.errors.filter((line) => {
    const named = pathsInExportError(line)
    return !(known.has(line) && named.length > 0 && !named.some(path => sameConfigPath(path, exportPath)))
  })
  return { ...report, against }
}

/** The export `entries` (all found by the shared path key) describe; null when there is none. */
function itemFrom(entries: ExportOnLine[]): ExportItem | null {
  const first = entries[0]
  if (first === undefined)
    return null
  return {
    export: { path: first.path, clients: entries.flatMap(entry => entry.clients) },
    revision: sha256(entries.map(entry => entry.raw).join('\n')),
    entries: entries.map(entry => ({ line: entry.line, clients: entry.clients })),
  }
}

/** The export at `exportPath`, found ONCE by the shared path key; null when the file does not export it. */
function itemFor(text: string, exportPath: string): ExportItem | null {
  return itemFrom(exportsOnLines(text, exportPath))
}

/**
 * The `changed` answer when the revision the change was computed from is not
 * the item's: nothing is written and the caller gets the item the file holds
 * NOW, so its STATE_CHANGED sentence can say what moved. Null when the change
 * may proceed (no revision was given, or it still matches).
 */
function changedUnless(item: ExportItem, ifRevision: string | undefined): ExportChange | null {
  return ifRevision === undefined || ifRevision === item.revision ? null : { code: 'changed', item }
}

/**
 * The honest restore report (cr4.conf D-3b): the read-back proves the pre-edit
 * bytes did NOT go back. Says where the path is now, and whether the exact
 * line this job wrote is still in the file — by its bytes, at its number. A
 * remove wrote no line, so it reports the path's lines without claiming them.
 */
function notRestored(now: string, written: string, exportPath: string): RestoreReport {
  const current = exportsOnLines(now, exportPath)
  const wrote = exportsOnLines(written, exportPath)[0] ?? null
  const same = wrote === null ? null : current.find(entry => entry.raw === wrote.raw) ?? null
  return {
    code: 'not-restored',
    lines: current.map(entry => entry.line),
    wrote: wrote !== null,
    wroteLine: same === null ? null : same.line,
  }
}

/** What the transform decided on the file it was handed: the new text, or an answer with nothing written. */
type Decision = { text: string } | { answer: ExportChange }

/**
 * The change sequence. `decide` runs on the text the config writer read under
 * its lock, so the last-moment checks (gone, duplicated, already there) and the
 * edit itself apply to the real current file. A change whose bytes would not
 * move is `unchanged`: nothing written, no baseline, no reload (own.8).
 */
async function writeAndReload(
  executor: CommandExecutor,
  path: string,
  exportPath: string,
  opts: ChangeOptions,
  decide: (current: string) => Decision,
): Promise<ExportChange> {
  opts.onStep?.('baseline')
  const baseline = await reload(executor)
  // A baseline that could not run stops the sequence before anything is
  // written: an answer, never an exception, so the caller says the reason its way.
  if (!baseline.ran)
    return { code: 'reload-unavailable', reload: baseline }

  opts.onStep?.('writing')
  let before: string | null = null
  let written: string | null = null
  let answer: ExportChange | null = null
  let wrote = false
  try {
    wrote = await editConfig(path, (current) => {
      const decision = decide(current)
      if ('answer' in decision) {
        answer = decision.answer
        return current
      }
      before = current
      written = decision.text
      return decision.text
    })
  }
  catch (err) {
    if (err instanceof ConfigConflictError)
      return { code: 'conflict' }
    if (err instanceof ConfigBackupError)
      return { code: 'backup-failed', backup: err.backup, reason: err.reason }
    // Any other failure of the writer (the file turned into a directory, the
    // parent went away or is not a directory) answers itself; nothing was
    // written by an attempt that could not reach the rename.
    return { code: 'write-failed', reason: why(err) }
  }
  if (answer !== null)
    return answer
  // The transform ran, so `written` is the text the writer compared; it wrote
  // only when that text was not the file's. The item is that text's own — a
  // path the text does not export is answered absent, never invented.
  if (!wrote) {
    const item = itemFor(written!, exportPath)
    return item === null ? { code: 'absent' } : { code: 'unchanged', item }
  }

  const writtenText = written!
  opts.onStep?.('reloading')
  // A reload that could not run is no different from one that exited non-zero:
  // the bytes are in the file and unproven, so the change counts as rejected
  // and the restore branch below puts the previous bytes back.
  const reloaded = withAgainst(await reload(executor), baseline, exportPath)
  // A reload that still fails only on errors the baseline already printed is
  // not this change's failure: the change stands and the caller says so.
  if (reloaded.ok || (!baseline.ok && reloaded.errors.length > 0 && reloaded.against.length === 0))
    return { code: 'written', after: await get(path, exportPath), reload: reloaded, removedLines: 0 }

  opts.onStep?.('restoring')
  let restore: RestoreReport
  try {
    // The previous bytes go back ONLY when the file is still what this job
    // wrote (a hand edit that landed meanwhile is left alone). The restore
    // writes WITHOUT a fresh backup (own.12d b): the copy the rejected write
    // made already holds the accepted bytes, and copying the rejected text
    // over it would destroy the one recovery copy worth keeping.
    const previous = before!
    await editConfig(path, current => (current === writtenText ? previous : current), { backup: false })
    // cr4.conf D-3b: believe the bytes, not the call.
    const now = await exportsFile.readAbsentAsEmpty(path)
    restore = now === previous
      ? { code: 'restored', reload: withAgainst(await reload(executor), baseline, exportPath) }
      : notRestored(now, writtenText, exportPath)
  }
  catch (err) {
    restore = { code: 'restore-failed', reason: why(err) }
  }
  return { code: 'rejected', reload: reloaded, against: reloaded.against, restore }
}

/** Every export in the file, one item per path, in file order. */
async function list(path: string): Promise<ExportsList> {
  const read = await exportsFile.read(path)
  if (read.code === 'unreadable')
    return read
  const text = read.code === 'ok' ? read.text : ''
  const items: ExportItem[] = []
  for (const row of parseExportsByPath(text)) {
    const item = itemFor(text, row.path)
    if (item !== null)
      items.push(item)
  }
  return { code: 'ok', items }
}

/** One export by path, every line the path is on, and the revision a change binds to. */
async function get(path: string, exportPath: string): Promise<ExportGet> {
  const read = await exportsFile.read(path)
  if (read.code === 'unreadable')
    return read
  const item = itemFor(read.code === 'ok' ? read.text : '', exportPath)
  return item === null ? { code: 'absent' } : { code: 'ok', item }
}

/** Add an export: `exists` when the path is already exported. */
async function create(executor: CommandExecutor, path: string, exp: NfsExport, opts: ChangeOptions = {}): Promise<ExportChange> {
  const read = await exportsFile.read(path)
  if (read.code === 'unreadable')
    return read
  const text = read.code === 'ok' ? read.text : ''
  const existing = itemFor(text, exp.path)
  if (existing !== null)
    return { code: 'exists', item: existing }
  return writeAndReload(executor, path, exp.path, opts, (current) => {
    // The last-moment backstop: a line for the path appeared while the change
    // waited — the file keeps its bytes.
    const present = itemFor(current, exp.path)
    if (present !== null)
      return { answer: { code: 'exists', item: present } }
    return { text: addExport(current, exp) }
  })
}

/**
 * Replace the client list of one export. `ifRevision` is checked twice: on the
 * first read (which avoids a needless baseline reload) and again under the
 * config writer's lock, on the text the writer actually holds — an entry that
 * moved while the baseline reloaded answers `changed` with the item in the
 * file now, and nothing is written.
 *
 * The replace changes the CLIENT LIST only: `replaceExport` is handed the
 * spelling the line has (the item's `export.path`), never the caller's, so a
 * line written `/srv/a/` addressed as `/srv/a` keeps `/srv/a/` (Principle 12:
 * bytes the operator did not ask to change are not changed).
 */
async function replace(executor: CommandExecutor, path: string, exportPath: string, exp: NfsExport, opts: ChangeOptions = {}): Promise<ExportChange> {
  const read = await exportsFile.read(path)
  if (read.code === 'unreadable')
    return read
  const text = read.code === 'ok' ? read.text : ''
  const found = exportsOnLines(text, exportPath)
  if (found.length === 0)
    return { code: 'absent' }
  if (found.length > 1)
    return { code: 'duplicated', lines: found.map(entry => entry.line) }
  const item = itemFrom(found)!
  const changed = changedUnless(item, opts.ifRevision)
  if (changed !== null)
    return changed
  if (replaceExport(text, exportPath, { path: item.export.path, clients: exp.clients }) === text)
    return { code: 'unchanged', item }
  return writeAndReload(executor, path, exportPath, opts, (current) => {
    const now = exportsOnLines(current, exportPath)
    const currentItem = itemFrom(now)
    if (currentItem === null)
      return { answer: { code: 'absent' } }
    const moved = changedUnless(currentItem, opts.ifRevision)
    if (moved !== null)
      return { answer: moved }
    if (now.length > 1)
      return { answer: { code: 'duplicated', lines: now.map(entry => entry.line) } }
    const next = replaceExport(current, exportPath, { path: currentItem.export.path, clients: exp.clients })
    if (next === current)
      return { answer: { code: 'unchanged', item: currentItem } }
    return { text: next }
  })
}

/** Remove EVERY line for the path — a path on several lines is one export. */
async function remove(executor: CommandExecutor, path: string, exportPath: string, opts: ChangeOptions = {}): Promise<ExportChange> {
  const read = await exportsFile.read(path)
  if (read.code === 'unreadable')
    return read
  const text = read.code === 'ok' ? read.text : ''
  const found = exportsOnLines(text, exportPath)
  if (found.length === 0)
    return { code: 'absent' }
  const item = itemFrom(found)!
  const changed = changedUnless(item, opts.ifRevision)
  if (changed !== null)
    return changed
  if (removeExport(text, exportPath) === text)
    return { code: 'unchanged', item }
  let removedLines = 0
  const result = await writeAndReload(executor, path, exportPath, opts, (current) => {
    const lines = exportsOnLines(current, exportPath)
    const currentItem = itemFrom(lines)
    if (currentItem === null)
      return { answer: { code: 'absent' } }
    // The revision is checked on the text the writer holds, as for `replace`.
    const moved = changedUnless(currentItem, opts.ifRevision)
    if (moved !== null)
      return { answer: moved }
    removedLines = lines.length
    return { text: removeExport(current, exportPath) }
  })
  return result.code === 'written' ? { ...result, removedLines } : result
}

/**
 * The /etc/exports operations. Every one takes the file's path first (the
 * owner is not yet bound to it: own.8's later binding step does that for all
 * owners at once), then the export's path.
 */
export const nfsExports: {
  list: (path: string) => Promise<ExportsList>
  get: (path: string, exportPath: string) => Promise<ExportGet>
  pathsOf: (path: string) => Promise<ExportPathsRead>
  pathsIn: (text: string) => string[]
  clientsText: (clients: NfsClient[]) => string
  create: (executor: CommandExecutor, path: string, exp: NfsExport, opts?: ChangeOptions) => Promise<ExportChange>
  replace: (executor: CommandExecutor, path: string, exportPath: string, exp: NfsExport, opts?: ChangeOptions) => Promise<ExportChange>
  remove: (executor: CommandExecutor, path: string, exportPath: string, opts?: ChangeOptions) => Promise<ExportChange>
} = { list, get, pathsOf, pathsIn, clientsText: serializeClients, create, replace, remove }
