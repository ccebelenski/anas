import { readFile } from 'node:fs/promises'
import { backupPath } from './config-writer.js'
import { errorWord } from './error-word.js'

/** The node's own smb.conf — the default when neither an option nor the env names one. */
const SMB_CONF_DEFAULT = '/etc/samba/smb.conf'

/**
 * The smb.conf path this daemon is configured with: SMB_CONF_PATH when set, else
 * /etc/samba/smb.conf. A running server may use another file (mock mode seeds a
 * copy), so code under the server uses the path it is handed and calls this only
 * as the default when it was handed none.
 */
export function configuredSmbConfPath(): string {
  return resolvedSmbConfPath()
}

/**
 * The ONE resolver for the smb.conf path: an explicit path the caller was handed,
 * else SMB_CONF_PATH, else the caller's mock copy (asked lazily, so no copy is
 * made when the env already answers), else /etc/samba/smb.conf. The env name and
 * the default literal live here and nowhere else in the daemon.
 */
export function resolvedSmbConfPath(opts: { explicit?: string, mockPath?: () => string } = {}): string {
  return opts.explicit ?? process.env.SMB_CONF_PATH ?? opts.mockPath?.() ?? SMB_CONF_DEFAULT
}

/**
 * The path of the config writer's backup copy of the smb.conf at `path` — the
 * copy `editConfig` refreshes before every write. The suffix is the writer's
 * (`backupPath`), so the backup is named one way everywhere.
 */
export function smbConfBackupPath(path: string): string {
  return backupPath(path)
}

/**
 * One read of an smb.conf file: its text; ABSENT when the file is not there
 * (ENOENT, ENOTDIR); or there and unreadable, with the path and the reason.
 * An empty file is a read file with the text ''.
 */
export type SmbConfRead
  = | { code: 'ok', text: string }
    | { code: 'absent' }
    | { code: 'unreadable', path: string, reason: string }

/** Reads `path` once and says which of the three it found. Never throws. */
export async function readSmbConf(path: string): Promise<SmbConfRead> {
  try {
    const text = await readFile(path, 'utf8')
    return { code: 'ok', text }
  }
  catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR')
      return { code: 'absent' }
    return { code: 'unreadable', path, reason: errorWord(err) }
  }
}

/** An smb.conf that is there and could not be read. Carries `path` and `reason`. */
export class SmbConfUnreadableError extends Error {
  constructor(
    readonly path: string,
    readonly reason: string,
  ) {
    super(`${path} could not be read (${reason}). Check the file, then try again.`)
    this.name = 'SmbConfUnreadableError'
  }
}

/**
 * The text of the smb.conf at `path`, where an ABSENT file reads as an empty one
 * (a node with no samba configures no shares). Throws SmbConfUnreadableError
 * when the file is there and could not be read.
 */
export async function readSmbConfAbsentAsEmpty(path: string): Promise<string> {
  const read = await readSmbConf(path)
  if (read.code === 'ok')
    return read.text
  if (read.code === 'absent')
    return ''
  throw new SmbConfUnreadableError(read.path, read.reason)
}
