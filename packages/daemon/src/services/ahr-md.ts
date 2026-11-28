import type { CommandExecutor } from '../executor/types.js'
import type { LvmPv, LvmVg } from '../parsers/lvm-report.js'
import type { MdadmConfDoc } from '../parsers/mdadm-conf.js'
import type { MdadmDetailExport } from '../parsers/mdadm-detail.js'
import type { MdstatArray } from '../parsers/mdstat.js'
import { PoolName } from '@anas/shared'
import { getArrays } from '../parsers/mdadm-conf.js'
import { matchAhrArrayName, mdadmDetailExportArgs, parseMdadmDetailExport } from '../parsers/mdadm-detail.js'
import { MDSTAT_CAT_ARGS, parseMdstat } from '../parsers/mdstat.js'
import { isMdPvName, UNKNOWN_PV_NAME } from './ahr-cache-state.js'
import { ahrArrayLinePool } from './mdadm-conf-owner.js'

/**
 * The ONE owner of the md read (ahr.r1): the `/proc/mdstat` read, the
 * `--detail --export` enumeration, and the rule that decides which pool an
 * UNREAD array could belong to. Fail closed: a read that could not SEE never
 * answers "no arrays" — only an ABSENT `/proc/mdstat` is honestly "no md
 * stack". A failed `--detail` is per-array: `readMdArrays` reports both lists
 * and each caller picks its query function, never a mode flag.
 */

const CAT = '/usr/bin/cat'
const MDADM = '/usr/sbin/mdadm'

/** coreutils `cat`'s stderr line for an ABSENT file — the md-stack-less /proc/mdstat shape (F1). */
const CAT_MISSING_RE = /No such file or directory/
/** The C locale: {@link CAT_MISSING_RE} reads `cat`'s English strerror text. */
const MDSTAT_READ_OPTS = { env: { LC_ALL: 'C' } }

/** The first line of a failed read's stderr (or `no stderr`) — the ONE quoting. */
export function firstStderrLine(stderr: string): string {
  return stderr.trim().split('\n')[0] || 'no stderr'
}

/**
 * The AHR topology read FAILED — a read that could not SEE cannot assert "no
 * ANAS pools" (D12). A readable foreign md and an ABSENT `/proc/mdstat` are
 * honestly "no pools" and never throw this.
 */
export class AhrTopologyUnreadableError extends Error {
  /**
   * The sentence WITHOUT a list's tail: per-pool and stray subclasses override
   * it with the shorter text a backup verdict or a lock refusal can carry (the
   * topology-wide class's summary IS its message).
   */
  summary: string
  constructor(
    /** The command whose non-zero exit made the topology unreadable — names what could not be read. */
    readonly command: string,
    readonly exitCode: number,
    readonly stderr: string,
  ) {
    const text = `the AHR topology could not be read (${command} exited ${exitCode}: ${firstStderrLine(stderr)})`
    super(text)
    this.name = 'AhrTopologyUnreadableError'
    this.summary = text
  }
}

/**
 * The ONE `/proc/mdstat` read: text, or `null` for an ABSENT file (honestly
 * "no md stack"). Every other failed read throws — a read that could not see
 * cannot assert "no arrays" (D12).
 */
export async function readMdstat(executor: CommandExecutor): Promise<string | null> {
  const res = await executor.exec(CAT, MDSTAT_CAT_ARGS, MDSTAT_READ_OPTS)
  if (res.exitCode !== 0) {
    // An ABSENT /proc/mdstat (cat's ENOENT line) is honestly "no arrays";
    // every other failed read is a topology that could not be seen (D12).
    if (CAT_MISSING_RE.test(res.stderr))
      return null
    throw new AhrTopologyUnreadableError('cat /proc/mdstat', res.exitCode, res.stderr)
  }
  return res.stdout
}

/** One md array whose `--detail --export` READ: the mdstat entry and the parsed superblock export. */
export interface ReadMdArray {
  mdstat: MdstatArray
  detail: MdadmDetailExport
}

/** One md array whose `--detail --export` FAILED to read, with the error a strict door throws for it. */
export interface UnreadMdArray {
  mdstat: MdstatArray
  /** Built exactly as the strict throw always built it: names the array, the exit and the stderr. */
  error: AhrTopologyUnreadableError
}

/**
 * Enumerate every live md array, both lists in mdstat order: the details that
 * read, and those that exited non-zero, each with the error a strict door
 * throws. Throws only for the mdstat read itself; a failed detail is a
 * per-array fact. `mdstatText` re-enumerates an mdstat already read.
 */
export async function readMdArrays(
  executor: CommandExecutor,
  mdstatText?: string,
): Promise<{ read: ReadMdArray[], unread: UnreadMdArray[] }> {
  let text = mdstatText
  if (text === undefined) {
    const mdstat = await readMdstat(executor)
    if (mdstat === null)
      return { read: [], unread: [] }
    text = mdstat
  }
  const read: ReadMdArray[] = []
  const unread: UnreadMdArray[] = []
  for (const md of parseMdstat(text)) {
    const res = await executor.exec(MDADM, mdadmDetailExportArgs(`/dev/${md.kernelName}`))
    if (res.exitCode !== 0) {
      // A --detail that EXITS NON-ZERO is a failed read (the array could not
      // be detailed) — a per-array fact here; whether it fails the whole read
      // is the caller's call (an empty detail would silently match no AHR name
      // and a LIVE pool would read as "no AHR pools", D12).
      unread.push({
        mdstat: md,
        error: new AhrTopologyUnreadableError(`mdadm --detail --export /dev/${md.kernelName}`, res.exitCode, res.stderr),
      })
      continue
    }
    read.push({ mdstat: md, detail: parseMdadmDetailExport(res.stdout) })
  }
  return { read, unread }
}

/** mdadm UUID: four colon-separated groups of eight hex digits. */
const MD_UUID_RE = /^[0-9a-f]{8}(?::[0-9a-f]{8}){3}$/i

/** mdadm UUIDs compare case-insensitively; the canonical form is lowercase. */
export function normalizeMdUuid(uuid: string): string {
  return uuid.trim().toLowerCase()
}

/** The canonical (lowercase) form of a well-formed md UUID, else null. */
export function canonicalMdUuid(uuid: string | null | undefined): string | null {
  if (typeof uuid !== 'string')
    return null
  const u = normalizeMdUuid(uuid)
  return MD_UUID_RE.test(u) ? u : null
}

/**
 * The md UUIDs pinned for `pool` — every ARRAY line whose device is
 * `/dev/md/<pool>-r<N>` (the form ANAS writes) or whose `name=` is
 * `<pool>-r<N>` (homehost-tolerant). Foreign ARRAY lines are never counted.
 */
export function pinnedUuids(doc: MdadmConfDoc, pool: string): Set<string> {
  const out = new Set<string>()
  for (const a of getArrays(doc)) {
    if (a.uuid === undefined)
      continue
    if (ahrArrayLinePool(a) === pool)
      out.add(normalizeMdUuid(a.uuid))
  }
  return out
}

/** Names (as LVM reports them) of every PV in the VG named `pool`. */
export function poolPvNames(pvs: LvmPv[], pool: string): Set<string> {
  return new Set(pvs.filter(p => p.vgName === pool).map(p => p.name))
}

/**
 * Why one pool cannot rule the unread arrays out of itself — rows 6-9 of the
 * ahr.r1 table, in priority order: `pv` (its VG lists an unread array as a
 * PV), `unknown-pv` (a PV no readable array accounts for), `no-pv` (a VG with
 * no PV rows), `pin` (a conf pin whose UUID no readable array reports). Each
 * is a suspicion the pool's own door settles; over-attribution is the safe
 * side.
 */
export type UnreadHoldCause = 'pv' | 'unknown-pv' | 'no-pv' | 'pin'

/** One pool that holds the unread arrays — see {@link unreadArrayHolders}. */
export interface UnreadHolder {
  cause: UnreadHoldCause
  /** Whether AHR evidence (a readable array name or a pin) names this pool; `false` is a VG the door may not call an ANAS pool (row 11). */
  known: boolean
  /** For cause `pv`: the kernel name of the array the VG names as a PV — the one the sentence names. */
  pvKernelName: string | null
  /** EVERY unread array, mdstat order (row 13) — a pool cannot rule out what the read could not see. */
  unread: UnreadMdArray[]
}

/**
 * The pure per-pool rule (ahr.r1 rows 6-13): given one md read, the parsed
 * conf and the LVM batch, which pool NAMES hold the unread arrays and why.
 * No executor, no reads. Candidates are the AHR evidence plus every VG that
 * is a well-formed {@link PoolName}; an empty map means nothing is unread or
 * no name explains an array (a stray). Each candidate is judged against ALL
 * unread arrays.
 */
export function unreadArrayHolders(
  md: { read: ReadMdArray[], unread: UnreadMdArray[] },
  conf: MdadmConfDoc,
  vgs: LvmVg[],
  pvs: LvmPv[],
): Map<string, UnreadHolder> {
  const holders = new Map<string, UnreadHolder>()
  if (md.unread.length === 0)
    return holders
  // What the readable arrays account for: the PV path LVM names for them —
  // the kernel name ONLY (GT-1: pvs reports `/dev/md127` for a band created
  // as /dev/md/<pool>-r1) — and their canonical UUIDs; AHR evidence is their
  // names plus the conf's AHR-shaped ARRAY lines.
  const readPvNames = new Set<string>()
  const readUuids = new Set<string>()
  const ahrEvidence = new Set<string>()
  for (const { mdstat: a, detail } of md.read) {
    readPvNames.add(`/dev/${a.kernelName}`)
    const uuid = canonicalMdUuid(detail.uuid)
    if (uuid !== null)
      readUuids.add(uuid)
    const named = matchAhrArrayName(detail.name ?? detail.devName ?? '')
    if (named !== null)
      ahrEvidence.add(named.pool)
  }
  for (const line of getArrays(conf)) {
    const pool = ahrArrayLinePool(line)
    if (pool !== null)
      ahrEvidence.add(pool)
  }
  const candidates = new Set<string>(ahrEvidence)
  for (const name of [...vgs.map(v => v.name), ...pvs.map(p => p.vgName)]) {
    if (name !== null && PoolName.safeParse(name).success)
      candidates.add(name)
  }
  const vgNames = new Set(vgs.map(v => v.name))
  for (const pool of candidates) {
    const known = ahrEvidence.has(pool)
    const hold = (cause: UnreadHoldCause, pvKernelName: string | null = null): void => {
      holders.set(pool, { cause, known, pvKernelName, unread: md.unread })
    }
    // Row 6, highest priority: the volume group itself names an unread
    // array as its PV — the array the sentence can point at.
    const pvHolder = md.unread.find(u =>
      pvs.some(p => p.vgName === pool && p.name === `/dev/${u.mdstat.kernelName}`))
    if (pvHolder !== undefined) {
      hold('pv', pvHolder.mdstat.kernelName)
      continue
    }
    const pvNames = poolPvNames(pvs, pool)
    // Row 7: a PV of this VG no readable array accounts for. Never the
    // guessed /dev/md/<pool>-r<N> of an array that was not seen — only
    // names the read actually reported.
    if ([...pvNames].some(n => (n === UNKNOWN_PV_NAME || isMdPvName(n)) && !readPvNames.has(n))) {
      hold('unknown-pv')
      continue
    }
    // Row 8: a VG with no PV rows at all (the adoption fallback shape).
    if (vgNames.has(pool) && pvNames.size === 0) {
      hold('no-pv')
      continue
    }
    // Row 9: a pin whose UUID no readable array has. A pin set fully
    // covered by the reads is not a hold; an unparseable pin UUID never
    // matches, so it holds — fail closed.
    const pins = pinnedUuids(conf, pool)
    if (pins.size > 0 && [...pins].some(u => !readUuids.has(u)))
      hold('pin')
  }
  return holders
}
