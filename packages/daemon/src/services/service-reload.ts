import type { CommandExecutor } from '../executor/types.js'

/**
 * The binary paths the unit plumbing and the config-file reloads go through:
 * one home so those callers cannot spell them apart. This module imports only
 * a type, so the unit plumbing and the run-status reads can both import it
 * with no cycle. It is not yet every systemd/journald call ANAS makes:
 * routes/dashboard.ts, services/mounts.ts, services/smb-conf-owner.ts and
 * services/zfs-import-unit.ts still hold their own systemctl literal,
 * services/ahr-scrub.ts its own journalctl one, and server.ts its fixtures.
 */
export const SYSTEMCTL = '/usr/bin/systemctl'
export const JOURNALCTL = '/usr/bin/journalctl'

/**
 * An initramfs rebuild gets its own budget: it re-reads every module under
 * `/etc/initramfs-tools` and can legitimately outlive a job lane's default.
 * It lives beside the reload mechanics so the one owner that runs it and the
 * AHR jobs that still run it by hand share one number.
 */
export const UPDATE_INITRAMFS_BUDGET_MS = 600_000

/** What one reload command said. The shape every config-file owner reports a reload with. */
export interface ReloadReport {
  /** False when the command could not run at all; `message` carries why. */
  ran: boolean
  /** The command's exit code was 0. */
  ok: boolean
  /** Empty when the reload ran and exited 0; else its stderr trimmed, else the command's own note, else why it could not run. */
  message: string
}

/** A message from an error value, the way a reload has always reported one. */
function why(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** The command as the note names it: its basename and its arguments. */
function commandNote(command: string, args: string[]): string {
  return [command.slice(command.lastIndexOf('/') + 1), ...args].join(' ')
}

/**
 * Run ONE reload command and report what it said (the operator ruling,
 * 2026-11-27: a reload that fails AFTER the file was written leaves the text in
 * place — nothing is restored and nothing is raised). A command that cannot
 * run is answered as `ran: false`. `timeoutMs` is passed through for a reload
 * that can legitimately outlive its lane's default.
 */
export async function runReload(executor: CommandExecutor, command: string, args: string[], timeoutMs?: number): Promise<ReloadReport> {
  try {
    const r = await executor.exec(command, args, timeoutMs !== undefined ? { timeoutMs } : undefined)
    return { ran: true, ok: r.exitCode === 0, message: r.exitCode === 0 ? '' : r.stderr.trim() || `${commandNote(command, args)} exited ${r.exitCode}` }
  }
  catch (err) {
    return { ran: false, ok: false, message: why(err) }
  }
}
