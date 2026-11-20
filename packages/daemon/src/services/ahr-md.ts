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
import { ahrArrayLinePool } from './ahr-mdadm-conf.js'

/**
 * The ONE owner of the md read (ahr.r1): the `/proc/mdstat` read, the
 * `mdadm --detail --export` enumeration over every array it lists, and the
 * pure rule that decides which pool an UNREAD array could belong to.
 *
 * Before this module the enumeration existed twice — `readAhrPools`
 * (ahr-topology.ts) and `readNamedMdArrays` (ahr-identity.ts) repeated the
 * mdstat ENOENT rule and the detail loop line for line, each with its own
 * copy of the regex and the read options — and two more mdstat reads carried
 * the ENOENT rule elsewhere. A second derivation is a defect even while it
 * agrees, so every door now composes THIS read. The md UUID, pin and PV-name
 * facts the rule reads live here too, so this module imports neither
 * ahr-identity nor ahr-topology: the ahr-identity ⇄ ahr-topology runtime
 * import cycle is gone, not moved.
 *
 * The fail-closed rule (D12, cr.63/L15, cr.33e): a read that could not SEE
 * never answers "no arrays" — only an ABSENT `/proc/mdstat` (coreutils cat's
 * ENOENT line) is honestly "no md stack". Whether a failed `--detail` makes
 * the WHOLE read unreadable or just that ONE array unread is the caller's
 * choice of query function — `readMdArrays` reports both lists, the strict
 * doors throw on the first unread entry and the per-pool door attributes.
 * There is no mode flag anywhere.
 */

const CAT = '/usr/bin/cat'
const MDADM = '/usr/sbin/mdadm'

/** coreutils `cat`'s stderr line for an ABSENT file — the md-stack-less /proc/mdstat shape (F1). */
const CAT_MISSING_RE = /No such file or directory/
/**
 * The mdstat read runs in the C locale (cr3.followup): {@link CAT_MISSING_RE}
 * reads `cat`'s English strerror text, and a daemon started under a localized
 * LANG (systemd hands the unit the system locale) would otherwise turn "no md
 * stack" into an unreadable topology on every node without md.
 */
const MDSTAT_READ_OPTS = { env: { LC_ALL: 'C' } }

/**
 * The first line of a failed read's stderr, or the `no stderr` placeholder
 * when it carries none. The ONE owner: the base error's message and the
 * per-pool refusal sentence (ahr-topology.ts) both quote stderr this way,
 * and one operator must never see two different quotings of the same line.
 */
export function firstStderrLine(stderr: string): string {
  return stderr.trim().split('\n')[0] || 'no stderr'
}

/**
 * The AHR topology read FAILED: `cat /proc/mdstat` or one `mdadm --detail
 * --export` answered with a non-zero exit, so the node's md arrays could not
 * be enumerated and "there are no ANAS pools" cannot be asserted (D12). This
 * is the shape the throw already had for a spawn failure (mode B) — a failed
 * READ (mode A) is the same fact and now rides the same typed error, so every
 * existing fail-open caller keeps working and the readers answer a sentence.
 * It is deliberately NOT thrown for a topology that IS readable but names no
 * AHR array (a foreign md): that is honestly "no pools", an empty list. An
 * ABSENT `/proc/mdstat` (coreutils cat's ENOENT line, exit 1) is also NOT this
 * error — no md stack is honestly "no arrays"; only a read that could not SEE
 * throws.
 */
export class AhrTopologyUnreadableError extends Error {
  constructor(
    /** The command whose non-zero exit made the topology unreadable — names what could not be read. */
    readonly command: string,
    readonly exitCode: number,
    readonly stderr: string,
  ) {
    super(`the AHR topology could not be read (${command} exited ${exitCode}: ${firstStderrLine(stderr)})`)
    this.name = 'AhrTopologyUnreadableError'
  }
}

/**
 * The ONE `/proc/mdstat` read: text when the file read, `null` when the file
 * is ABSENT (coreutils cat's ENOENT line, exit 1 — honestly "no md stack",
 * cr.33e), and {@link AhrTopologyUnreadableError} for EVERY other failed read
 * (Permission denied, an I/O error): a read that could not see cannot assert
 * "no arrays" (D12). The read runs in the C locale
 * ({@link MDSTAT_READ_OPTS}) because the ENOENT test reads cat's English
 * strerror text.
 */
export async function readMdstat(executor: CommandExecutor): Promise<string | null> {
  const res = await executor.exec(CAT, MDSTAT_CAT_ARGS, MDSTAT_READ_OPTS)
  if (res.exitCode !== 0) {
    // An ABSENT /proc/mdstat — coreutils cat exits 1 printing
    // `cat: /proc/mdstat: No such file or directory`, nothing else — is
    // honestly "no md arrays": the node has no md stack, and a guest with no
    // arrays reports none. PVE kernels build md IN, so on a real node the file
    // exists and reads exit 0 with "unused devices: <none>" when there are no
    // arrays (coordinator-proven on the stunt node and the dev box); this
    // branch is belt-and-braces. EVERY other failed read — Permission denied,
    // an I/O error — is a topology that could not be seen: it must not read
    // as "no pools" either (D12).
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
 * Enumerate every live md array: mdstat discovers, `--detail --export`
 * identifies (GT-2/GT-3). Arrays whose detail READ land in `read`; arrays
 * whose detail exited non-zero land in `unread`, each carrying the
 * {@link AhrTopologyUnreadableError} a strict door throws — the strict doors
 * (`readAhrPools`, `readNamedMdArrays`) throw `unread[0].error`, first in
 * mdstat order, exactly as their inline loops did before this function
 * existed; the per-pool door attributes instead. Both lists keep mdstat
 * order.
 *
 * This function itself throws only for the mdstat read itself
 * ({@link readMdstat} — rule 1 of the ahr.r1 table): a failed detail is a
 * per-array fact, not a topology-wide one. An ABSENT `/proc/mdstat` reads as
 * two empty lists — no md stack, no arrays (cr.33e). Pass `mdstatText` to
 * enumerate over an mdstat already read (ahr-identity's name check reads it
 * once and hands the text down).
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
 * ahr.r1 attribution table, in priority order (a name meeting several holds
 * reports the earliest):
 *
 *  - `pv`: the pool's volume group lists an unread array as one of its PVs
 *    (LVM canonicalizes an md PV to the kernel name, GT-1 — `/dev/md127`);
 *  - `unknown-pv`: the pool's VG carries a PV no readable array accounts
 *    for — an `[unknown]` name (a dead cache slice reads that way,
 *    pvs-uuid-missing-pv-row.json) or an md-shaped PV outside the readable
 *    set. Over-attribution accepted: fail-closed says the pool may be the
 *    one missing an array, and only the pool's own door can show it;
 *  - `no-pv`: the pool has a VG and `pvs` lists no PV at all for it (the
 *    adoption fallback shape: a VG whose PV rows this read could not see);
 *  - `pin`: the pool has an mdadm.conf ARRAY pin whose UUID no readable
 *    array reports — ANAS's own record says it has bands the read could not
 *    see (a one-band pool's array LVM cannot open leaves NO VG at all:
 *    only the pin holds it).
 */
export type UnreadHoldCause = 'pv' | 'unknown-pv' | 'no-pv' | 'pin'

/** One pool that holds the unread arrays — see {@link unreadArrayHolders}. */
export interface UnreadHolder {
  cause: UnreadHoldCause
  /**
   * Whether AHR evidence names this pool at all: a readable `<pool>-r<N>`
   * array or a pin for it. A VG with no AHR evidence (root-on-md `pve`)
   * still holds (D12 says "could not rule it out" is not "not ours"), but
   * the door must not call it an ANAS pool either — row 11.
   */
  known: boolean
  /** For cause `pv`: the kernel name of the array the VG names as a PV — the one the refusal sentence names. Null for the other causes. */
  pvKernelName: string | null
  /**
   * EVERY unread array, mdstat order — never just the ones matching this
   * pool (row 13: a pool cannot rule out an array it could not read, and
   * the strict doors read `unread[0].error` as their first-failure error,
   * so the held records must agree with what the strict read threw).
   */
  unread: UnreadMdArray[]
}

/**
 * The pure per-pool rule (ahr.r1 rows 6-13): given one md read, the parsed
 * mdadm.conf and the LVM batch, decide which pool NAMES hold the unread
 * arrays and why. No executor, no reads — every caller (the per-pool door,
 * its tests, the r1 review) judges the same function.
 *
 * Candidate names are the AHR evidence (pools a readable array or a pin
 * names) plus every VG name that is a well-formed {@link PoolName} — a VG
 * named outside the pool grammar is not a pool and cannot hold; its unread
 * array then falls to the strays. Empty map when NOTHING is unread (row 10)
 * or when no candidate meets rows 6-9 (row 12: every unread array is then a
 * STRAY — no pool name explains it; the door reports strays as unattributed
 * until a later story attributes them). Each candidate is judged against
 * ALL unread arrays (row 13), and the empty-vs-held decision for one pool
 * never consults another pool.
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
