import type { CommandExecutor } from '../executor/types.js'
import { sameConfigPath } from '@anas/shared'
import { why } from './error-word.js'

/**
 * The kernel export table's reload (own.14 a3, lifted out of the /etc/exports
 * owner): one `exportfs -ra`, what it said, and which of its error lines do NOT
 * predate the change being reloaded (cr4.conf D-3a). About the SERVICE, never
 * about editing the file: the owner runs the baseline and the reload around it.
 */

/** `exportfs -ra` re-reads /etc/exports and syncs the kernel export table. */
const EXPORTFS = '/usr/sbin/exportfs'

/** The file `exportfs -ra` itself re-reads; it is not an export it can name. */
const EXPORTS_FILE = '/etc/exports'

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

/** One `exportfs -ra`: what it said. A command that cannot run is answered, never raised. */
export async function reload(executor: CommandExecutor): Promise<ReloadReport> {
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
export function withAgainst(report: ReloadReport, baseline: ReloadReport, exportPath: string): ReloadReport {
  const known = new Set(baseline.ok ? [] : baseline.errors)
  const against = report.errors.filter((line) => {
    const named = pathsInExportError(line)
    return !(known.has(line) && named.length > 0 && !named.some(path => sameConfigPath(path, exportPath)))
  })
  return { ...report, against }
}

/** A reload that still fails only on errors the baseline already printed is not this change's failure (main's waiver, cr4.conf D-3a): the change stands. */
export function standsAgainstChange(reloaded: ReloadReport, baseline: ReloadReport): boolean {
  return reloaded.ok || (!baseline.ok && reloaded.errors.length > 0 && reloaded.against.length === 0)
}

/** Ends a path token in an exportfs error line: a blank, a colon, a comma or a quote — main's EXPORT_ERROR_BOUNDS set without a regular expression (`trim` strips exactly `\s`'s characters). */
function isBound(ch: string): boolean {
  return ch === ':' || ch === ',' || ch === '"' || ch === '\'' || (ch !== '' && ch.trim() === '')
}

/** The tokens of one error line, in order: outside a double quote a token ends at a bound; a double-quoted run is ONE token, its blanks included (one the line never closes reaches the end of the line). */
function errorLineTokens(line: string): string[] {
  const out: string[] = []
  let token = ''
  let i = 0
  const flush = (): void => {
    if (token !== '')
      out.push(token)
    token = ''
  }
  while (i < line.length) {
    if (line[i] === '"') {
      flush()
      const end = line.indexOf('"', i + 1)
      out.push(line.slice(i + 1, end === -1 ? line.length : end))
      i = end === -1 ? line.length : end + 1
      continue
    }
    if (isBound(line[i])) {
      flush()
      i++
      continue
    }
    token += line[i]
    i++
  }
  flush()
  return out
}

/**
 * The paths an `exportfs -ra` error line NAMES, read as whole tokens. An
 * exportfs error quotes the export it choked on as a path (`exportfs: Failed
 * to stat /testpool/share1: No such file or directory` — node pass capture),
 * so a path is a token that BEGINS with `/`: a slash inside a word names
 * nothing, and a quoted run keeps its blanks. `/etc/exports` is the file being
 * reloaded, never an export (`exportfs: /etc/exports:3: unknown keyword`). A
 * line with no path in it (`exportfs: duplicated export entries`) names no
 * export (cr4.conf D-3a). Exported so the table test pins every line's answer
 * (own.14 a3); production reaches it through {@link withAgainst} alone.
 */
export function pathsInExportError(line: string): string[] {
  return errorLineTokens(line).filter(token => token.startsWith('/') && !sameConfigPath(token, EXPORTS_FILE))
}
