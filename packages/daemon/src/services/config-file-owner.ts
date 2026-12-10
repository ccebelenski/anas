import { readFile } from 'node:fs/promises'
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

/** The third answer of {@link ConfigFileRead} alone: the read that failed, passed through by {@link readItem} and {@link listItems}. */
type Unreadable = Extract<ConfigFileRead, { code: 'unreadable' }>

/** ONE item from one read (own.14 a4): unreadable passes through, absent is the empty text, and the owner's own finder answers `ok` or `absent`. */
export async function readItem<T>(file: Pick<ConfigFileOwner, 'read'>, path: string, find: (text: string) => T | null): Promise<{ code: 'ok', item: T } | { code: 'absent' } | Unreadable> {
  const read = await file.read(path)
  if (read.code === 'unreadable')
    return read
  const item = find(read.code === 'ok' ? read.text : '')
  return item === null ? { code: 'absent' } : { code: 'ok', item }
}

/** ONE derived answer from one read (own.14 a4): unreadable passes through, absent is a state of its own, and the owner derives its facts from the text alone. */
export async function readDerived<T>(file: Pick<ConfigFileOwner, 'read'>, path: string, derive: (text: string) => T): Promise<{ code: 'ok' } & T | { code: 'absent' } | Unreadable> {
  const read = await file.read(path)
  if (read.code === 'unreadable')
    return read
  return read.code === 'absent' ? { code: 'absent' } : { code: 'ok', ...derive(read.text) }
}

/** ONE list from one read (own.14 a4): unreadable passes through; over the file's own text the owner's names and finder answer what is listed (a null item is not). */
export async function listItems<T>(file: Pick<ConfigFileOwner, 'read'>, path: string, names: (text: string) => string[], find: (text: string, name: string) => T | null): Promise<{ code: 'ok', items: T[] } | Unreadable> {
  const read = await file.read(path)
  if (read.code === 'unreadable')
    return read
  const text = read.code === 'ok' ? read.text : ''
  const items: T[] = []
  for (const name of names(text)) {
    const item = find(text, name)
    if (item !== null)
      items.push(item)
  }
  return { code: 'ok', items }
}

/**
 * An owner of one config file: the path it lives at (an explicit path, else
 * the env override, else a mock copy, else the node's default) and the
 * three-answer read every caller asks. The file's own name and default live in the spec, so the index of
 * config files is one line per file.
 */
export function configFileOwner(spec: { label: string, env: string, defaultPath: string }): ConfigFileOwner {
  const resolvedPath = (opts: { explicit?: string, mockPath?: () => string } = {}): string =>
    opts.explicit ?? process.env[spec.env] ?? opts.mockPath?.() ?? spec.defaultPath
  return {
    label: spec.label,
    resolvedPath,
    configuredPath: () => resolvedPath(),
    read: readConfigFile,
    readAbsentAsEmpty: async path => textAbsentAsEmpty(await readConfigFile(path)),
  }
}
