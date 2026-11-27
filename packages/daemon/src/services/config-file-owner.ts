import { readFile } from 'node:fs/promises'
import { backupPath } from './config-writer.js'
import { errorWord } from './error-word.js'

/**
 * One read of a config file: its text; ABSENT when the file is not there
 * (ENOENT, ENOTDIR); or there and unreadable, with the path and the reason.
 * An empty file is a read file with the text ''.
 */
export type ConfigFileRead
  = | { code: 'ok', text: string }
    | { code: 'absent' }
    | { code: 'unreadable', path: string, reason: string }

/** A config file that is there and could not be read. One class: no caller treats one file's failure differently from another's; the path says which file. */
export class ConfigFileUnreadableError extends Error {
  constructor(
    readonly path: string,
    readonly reason: string,
  ) {
    super(`${path} could not be read (${reason}). Check the file, then try again.`)
    this.name = 'ConfigFileUnreadableError'
  }
}

/** What every owner of a config file answers. */
export interface ConfigFileOwner {
  /** The file's short name for logs: 'fstab', 'smb.conf', 'exports'. */
  readonly label: string
  /** An explicit path the caller was handed, else the env override, else the caller's mock copy (asked lazily), else the node's default. */
  resolvedPath: (opts?: { explicit?: string, mockPath?: () => string }) => string
  /** resolvedPath() with nothing handed in. */
  configuredPath: () => string
  /** Where the config writer keeps its backup of the file at `path`. */
  backupPath: (path: string) => string
  /** Reads `path` once: its text; absent (ENOENT, ENOTDIR); or unreadable with the path and errorWord(err). Never throws. */
  read: (path: string) => Promise<ConfigFileRead>
  /** The text, an absent file reading as ''. Throws ConfigFileUnreadableError when the file is there and could not be read. */
  readAbsentAsEmpty: (path: string) => Promise<string>
}

/** Reads `path` once and says which of the three it found. Never throws. */
async function readConfigFile(path: string): Promise<ConfigFileRead> {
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

/** The text of one read, where ABSENT reads as an empty file. */
function textAbsentAsEmpty(read: ConfigFileRead): string {
  if (read.code === 'ok')
    return read.text
  if (read.code === 'absent')
    return ''
  throw new ConfigFileUnreadableError(read.path, read.reason)
}

/**
 * An owner of one config file: the path it lives at (an explicit path, else
 * the env override, else a mock copy, else the node's default), the backup
 * the config writer keeps beside it, and the three-answer read every caller
 * asks. The file's own name and default live in the spec, so the index of
 * config files is one line per file.
 */
export function configFileOwner(spec: { label: string, env: string, defaultPath: string }): ConfigFileOwner {
  const resolvedPath = (opts: { explicit?: string, mockPath?: () => string } = {}): string =>
    opts.explicit ?? process.env[spec.env] ?? opts.mockPath?.() ?? spec.defaultPath
  return {
    label: spec.label,
    resolvedPath,
    configuredPath: () => resolvedPath(),
    backupPath,
    read: readConfigFile,
    readAbsentAsEmpty: async path => textAbsentAsEmpty(await readConfigFile(path)),
  }
}
