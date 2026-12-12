import type { AhrPool, AhrPoolState } from '@anas/shared'
import type { CommandExecutor, ExecResult } from '../executor/types.js'
import type { ExaminedMember, PinnedBandState } from './ahr-identity.js'
import type { ReadMdArray } from './ahr-md.js'
import type { AhrTopology } from './ahr-topology.js'
import type { MdadmPin } from './mdadm-conf-owner.js'
import { mdadmExamineArgs, mdadmExamineExportArgs } from '../parsers/mdadm-detail.js'
import { bandLostPoolClosedMessage } from './ahr-band-lost.js'
import { mountAhrPoolOwnLine, readAhrPoolLine, resolveAhrPoolLine } from './ahr-fstab.js'
import { bandRunNeed, canonicalMdUuid, examineMember, examineMemberRole, normalizeMdUuid, pinnedBandNumbers, pinnedBandsState, pinnedUuids } from './ahr-identity.js'
import { readMdArrays } from './ahr-md.js'
import { ahrLvPath } from './ahr-paths.js'
import { arrayState, buildAhrTopology } from './ahr-topology.js'
import { fstabMounts } from './fstab-owner.js'
import { mdadmFile } from './mdadm-conf-file.js'
import { mdadmConf } from './mdadm-conf-owner.js'
import { UDEVADM, UDEVADM_SETTLE_BUDGET_MS, udevSettleArgs } from './udev-settle.js'

const MDADM = '/usr/sbin/mdadm'
const VGCHANGE = '/usr/sbin/vgchange'
/** The topology error's own wrapper, which a sentence already says (see {@link topologyDetail}). */
const TOPOLOGY_WRAPPER_RE = /^the AHR topology could not be read \((.*)\)$/s

/**
 * Bring an AHR pool ONLINE (cr5.on (c), the act — not the door): start the
 * bands md is not running, activate the volume, mount the pool's own fstab
 * line. The route that calls it owns the confirm, the locks and the gates;
 * this function only acts, and re-derives every fact from its own reads (it
 * never trusts a caller's snapshot of what is down).
 *
 * An AHR pool is md bands (`/dev/md/<pool>-r<N>`, pinned in mdadm.conf) → LVM
 * VG `<pool>` → LV `<pool>-vol` → a btrfs mount from the pool's own fstab
 * line. Each layer is skipped when the read says it is already up:
 *
 *  S0 reads (no act): the conf, the md read, and the topology built from that
 *     SAME read — one moment answers both "which bands are down" and "what
 *     does the pool row say". A conf that cannot be read refuses, a read that
 *     could not see refuses, a pool with no pin and no row is not found,
 *     a pool that is already online answers `already-online` having run
 *     nothing but reads.
 *  S1 `mdadm --assemble --scan --no-degraded <pin's device>` per ABSENT band
 *     (G5: exit 0 both when md started it and when md assembled it without
 *     starting it; exit 2 on an array already running), then one bounded
 *     `udevadm settle` and ONE fresh md read. A non-zero assemble is a failure
 *     unless the fresh read shows the band active (G5's already-running case).
 *  S2 every band still not running: `absent` → reconnect its disks; an
 *     `inactive` band whose members md does not all list as spares → hand
 *     recovery; an all-spares band is counted against what its level needs to
 *     run (A2, from a member's `--examine --export`), and started with
 *     `mdadm --run` only once the operator confirms the band's UUID AT ITS
 *     MEMBER COUNT from a first read (`needs-confirm`); a count that changed
 *     asks again. A band is never started short without that confirmation
 *     (G13: md does not refuse a short band safely, so ANAS must). Every
 *     check of every band runs before the first `--run`.
 *  S2b after the `--run` calls: one `udevadm settle` and ONE fresh md read —
 *     a band never gets `--readwrite` without a read after its `--run`. A
 *     band the read shows FAILED (md started it broken, n5 R2) refuses
 *     `band-failed`; the single auto-read-only pass then sets read-write ONLY
 *     an active, auto-read-only band the array-state owner does not call
 *     failed.
 *  S3 re-read the topology: a failed read cache in front of an inactive
 *     volume refuses (the data is intact; the operator detaches the cache by
 *     hand), an inactive volume gets `vgchange -ay`.
 *  S4 mount the pool's own line through the ONE shared mount step (A1),
 *     unless it is already mounted.
 *  S5 re-read; the result says what actually ran and the state it left.
 *
 * Failures are ONE error class carrying a code (which step) and the operator
 * sentence, so the route sends it as the job's error and tests branch on the
 * code — never a string.
 */

/** Why Bring online stopped — the step it happened at. */
export type AhrOnlineFailureCode
  = | 'conf-unreadable'
    | 'md-unreadable'
    | 'not-found'
    | 'topology-unreadable'
    | 'mount-unreadable'
    | 'assemble-failed'
    | 'settle-failed'
    | 'reread-failed'
    | 'band-absent'
    | 'band-hand-recovery'
    | 'band-need-unknown'
    | 'band-too-few'
    | 'member-unreadable'
    | 'band-failed'
    | 'run-failed'
    | 'readwrite-failed'
    | 'pool-row-missing'
    | 'volume-missing'
    | 'cache-failed'
    | 'vgchange-failed'
    | 'fstab-unreadable'
    | 'fstab-no-line'
    | 'fstab-line-unresolved'
    | 'mount-refused'
    | 'mount-failed'
    | 'final-read-failed'
    | 'command-unanswered'

/**
 * The one failure class: a code the route and tests branch on, and the
 * operator sentence the job reports. Nothing here matches a string.
 */
export class AhrOnlineError extends Error {
  constructor(
    readonly code: AhrOnlineFailureCode,
    message: string,
  ) {
    super(message)
    this.name = 'AhrOnlineError'
  }
}

/**
 * The one clause every operator sentence uses to send a press to the door
 * (cr5.on (d)): the "Bring online" button in the Hybrid RAID view, which runs
 * the act of this module. Name it ONLY in a sentence describing a state a
 * press works on: the pool is not mounted, its volume is not active, or its
 * bands are stopped or assembled and not started. Never name it in a sentence
 * about a failed band, a pool with no fstab line or an object that is not an
 * AHR pool — the door refuses those and says what to restore instead.
 */
export const BRING_ONLINE_CLAUSE = 'Use Bring online in the Hybrid RAID view'

/** One band a first press stopped at: what md found, and what starting it short would mean. */
export interface AhrOnlineConfirmBand {
  /** Band index (1-based) — the caller names it `<pool>-r<band>`. */
  band: number
  uuid: string
  level: string
  /** The band's configured slot count (MD_DEVICES from a member's examine). */
  devices: number
  /** The least number of members the band can run with (A2). */
  need: number
  /** The members md lists that answered the examine with this band's UUID AT the highest event count (the present ones). */
  members: string[]
  /** The members md lists for the band that answered with an OLDER event count — md will not start the band from them (H6). */
  stale: string[]
  /** The members md lists as the band's hot spares — they hold no data and are never counted as members (G1). */
  spares: string[]
  /** The live array's kernel name (`md127`), which `--run` and a way out name. */
  kernelName: string
}

export type AhrOnlineResult
  = | { code: 'online', did: string[], state: AhrPoolState, mountpoint: string }
    | { code: 'already-online' }
    // cr5.on (c2a) R4: the `did` list rides `needs-confirm` too, so the door
    // can say WHAT ANAS did before it stopped and asked — never re-derived.
    | { code: 'needs-confirm', bands: AhrOnlineConfirmBand[], did: string[] }

/**
 * What a plan's reads answer (cr5.on (c2a) R1): the act's S0, plus the S2
 * band check on that SAME read, with no act. Every refusal is an
 * {@link AhrOnlineError} the door maps to its status.
 */
export interface AhrOnlinePlanOptions {
  /** The node's fstab — the file the pool's own mount line is read from. */
  fstabPath: string
  /** mdadm.conf override (else ANAS_MDADM_CONF / the Debian default). */
  mdadmConfPath?: string
}

/** The bands md holds but is not running, split by what Bring online would do with them. */
export interface AhrOnlinePlan {
  /** Every pinned band of the pool, canonical, sorted — the pool's identity. */
  bandUuids: string[]
  /** The bands md shows absent: their disks are not assembled at all. */
  absent: PinnedBandState[]
  /** The inactive bands ANAS may start, with the members md lists for them. */
  startable: AhrOnlineConfirmBand[]
  /** The pool's row when the topology names one; null for a pool only mdadm.conf pins. */
  row: AhrPool | null
  /** The mountpoint the pool's OWN fstab line names — resolved or not; null when the file names no line that could be it. */
  mountpoint: string | null
}

/**
 * The plan's answer. `already-online` carries the row and the pins too, so the
 * guard can bind the pool's identity and locks when another door brought it
 * online while a job waited (the job then reports it, never an identity
 * mismatch).
 */
export type AhrOnlineRead
  = | { code: 'already-online', row: AhrPool, bandUuids: string[], mountpoint: string }
    | ({ code: 'plan' } & AhrOnlinePlan)

export interface BringAhrPoolOnlineOptions {
  /** The node's fstab — the file the pool's own mount line is read from. */
  fstabPath: string
  /** mdadm.conf override (else ANAS_MDADM_CONF / the Debian default). */
  mdadmConfPath?: string
  /** The bands the operator CONFIRMED may be started short: each band's UUID and the member COUNT it was confirmed at. Empty on a first press. */
  startShort: { uuid: string, members: number }[]
}

/** One `did` entry, in the operator's words: the act, named. */
function didPhrase(entry: string): string {
  const colon = entry.indexOf(':')
  const code = entry.slice(0, colon)
  const value = entry.slice(colon + 1)
  switch (code) {
    case 'assemble': return `assembled band '${value}'`
    case 'run': return `started band '${value}'`
    case 'run-failed': return `tried to start band '${value}'`
    case 'readwrite': return `set band '${value}' read-write`
    case 'vgchange': return 'activated the volume'
    case 'mount': return `mounted the pool at '${value}'`
    default: return entry
  }
}

/**
 * THE subject of every failure sentence: what ANAS did, in the order it did
 * it, from `did` and nothing else (cr5.on fold F1). Empty `did` is "ANAS
 * changed nothing"; the acts are joined with ", " and a final " and ".
 */
export function didClause(did: readonly string[]): string {
  if (did.length === 0)
    return 'ANAS changed nothing'
  const phrases = did.map(didPhrase)
  if (phrases.length === 1)
    return `ANAS ${phrases[0]}`
  return `ANAS ${phrases.slice(0, -1).join(', ')} and ${phrases.at(-1)}`
}

/** How far behind the freshest member's event count md still takes a member as current. */
const MD_EVENT_MARGIN = 1

/**
 * The closing of a way out that needs a partial array stopped before ANAS can
 * assemble it again from all its disks (H9, n7e). Shared by the hand-recovery
 * way out and the `--run` failure so both name the same command.
 */
function stopAndAssembleAgain(target: string): string {
  return `To have ANAS assemble it again from its disks, stop it with 'mdadm --stop ${target}', then use Bring online again.`
}

/** The way out of a band ANAS will not start by itself (fold F3, H9). */
function handRecoveryWayOut(target: string, member?: string): string {
  const examine = member === undefined ? '' : ` and 'mdadm --examine ${member}'`
  return `Look at it with 'mdadm --detail ${target}'${examine}. ${stopAndAssembleAgain(target)}`
}

/**
 * The clause naming members md lists for a band whose superblock is at an
 * OLDER event count (H6) — md will not start the band from them. Empty when
 * there are none. Shared by the too-few sentence and the confirm warning so
 * both say it word for word.
 */
export function staleBandMembersClause(devices: readonly string[]): string {
  if (devices.length === 0)
    return ''
  const named = devices.map(d => `'${d}'`).join(' and ')
  return devices.length === 1
    ? `md lists ${named} for this band, and it holds an older state of the band (md will not start the band from it)`
    : `md lists ${named} for this band, and they hold an older state of the band (md will not start the band from it)`
}

/**
 * The clause naming the band's HOT SPARES md lists (G1): they hold no data and
 * are never counted as members. Empty when there are none. Shared by the
 * too-few sentence and the confirm warning (and its needs-confirm twin) so all
 * say it word for word.
 */
export function spareBandMembersClause(devices: readonly string[]): string {
  if (devices.length === 0)
    return ''
  const named = devices.length === 1
    ? `'${devices[0]}'`
    : `${devices.slice(0, -1).map(d => `'${d}'`).join(', ')} and '${devices.at(-1)}'`
  return devices.length === 1
    ? `md also lists the band's hot spare ${named}, which holds no data`
    : `md also lists the band's hot spares ${named}, which hold no data`
}

/**
 * A topology read's failure for a sentence: the class's own wrapper ("the AHR
 * topology could not be read (...)") is dropped, since the sentence says it.
 */
function topologyDetail(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err)
  const wrapped = TOPOLOGY_WRAPPER_RE.exec(text)
  return wrapped === null ? text : wrapped[1]
}

/** Command output quoted mid-sentence: one trailing period, never two. */
function quotedDetail(text: string): string {
  return text.endsWith('.') ? text.slice(0, -1) : text
}

/** The one command line's failure detail: md's stderr, or its exit when silent. */
function failureDetail(res: { exitCode: number, stderr: string }): string {
  return quotedDetail(res.stderr.trim() || `exit ${res.exitCode}`)
}

/** The read array carrying `uuid` — running or not — in an md read. */
function arrayForUuid(md: { read: ReadMdArray[] }, uuid: string): ReadMdArray | undefined {
  return md.read.find(a => canonicalMdUuid(a.detail.uuid) === uuid)
}

/** One mount-table read's failure, wherever it is found. */
function mountUnreadable(name: string, did: readonly string[]): AhrOnlineError {
  return new AhrOnlineError('mount-unreadable', `${didClause(did)}. ANAS could not read the kernel mount table, so whether pool '${name}' is mounted is unknown. Retry once the mount table can be read.`)
}

/** A band the read marks failed: the same sentence at S0 and S3. */
function bandFailed(did: readonly string[], name: string, band: number): AhrOnlineError {
  return new AhrOnlineError('band-failed', `${didClause(did)}. ${bandLostPoolClosedMessage('bring this pool online', bandLabel(name, band))}`)
}

/** A failed read cache in front of an inactive volume: the same sentence at S0 and S3. */
function cacheFailed(did: readonly string[]): AhrOnlineError {
  return new AhrOnlineError('cache-failed', `${didClause(did)}. A failed read cache sits in front of the pool's volume, and ANAS does not activate a volume behind a failed read cache. The data is intact (a writethrough cache holds no only copy). Detach the cache by hand, then use Bring online again.`)
}

/** The volume the pool needs is not there: the same sentence at S0 (no band left to start) and S3. */
function volumeMissing(did: readonly string[], row: Pick<AhrPool, 'name' | 'vg' | 'lv'>): AhrOnlineError {
  const missing = row.vg.sizeBytes === null
    ? `no volume group '${row.name}'`
    : `no logical volume '${row.lv.name}' in volume group '${row.name}'`
  return new AhrOnlineError('volume-missing', `${didClause(did)}. LVM shows ${missing}, so there is no volume to activate. Check ${row.vg.sizeBytes === null ? `'vgs' and 'pvs'` : `'lvs' in '${row.name}'`} on the node, then use Bring online again.`)
}

/** The pool's own mount line could not be read: the same sentence before the first act and at S4. */
function fstabUnreadable(did: readonly string[], fstabPath: string, detail: string): AhrOnlineError {
  return new AhrOnlineError('fstab-unreadable', `${didClause(did)}. ANAS could not read '${fstabPath}' (${quotedDetail(detail)}), so it cannot find the pool's mount line. Fix that file and its pool line, then use Bring online again.`)
}

/**
 * The pool has no active line of its own: the sentence names the backup only
 * when the SAME line owner finds the pool's line in it (H10, n7a). A copy that
 * reads but holds no line for the pool is not a way back.
 */
async function fstabNoLine(executor: CommandExecutor, did: readonly string[], fstabPath: string, name: string): Promise<AhrOnlineError> {
  const backup = await fstabMounts.backupPathFor(fstabPath)
  const previous = await readAhrPoolLine(executor, backup, name)
  const restore = previous.kind === 'line'
    ? `ANAS's previous copy of the file, '${backup}', holds the pool's line; copy it back`
    : `Write the pool's line back by hand (its device is '${ahrLvPath(name)}')`
  return new AhrOnlineError('fstab-no-line', `${didClause(did)}. '${fstabPath}' has no active line for the pool, and ANAS never invents a mount. ${restore}, then use Bring online again.`)
}

/** The pool's line names a device ANAS could not resolve: the same sentence before the first act and at S4. */
function fstabLineUnresolved(did: readonly string[], fstabPath: string, name: string, spec: string): AhrOnlineError {
  return new AhrOnlineError('fstab-line-unresolved', `${didClause(did)}. '${fstabPath}' has a line that could be the pool's and ANAS could not resolve it (${spec}). Point the pool's line at '/dev/${name}/${name}-vol' (or fix the device it names), then use Bring online again.`)
}

/** The pool's line names a mountpoint ANAS refuses: the same sentence before the first act and at S4. */
function mountRefused(did: readonly string[], message: string): AhrOnlineError {
  return new AhrOnlineError('mount-refused', `${didClause(did)}. ${message}. Give the pool's line a mountpoint ANAS may mount (not a system or protected path), then use Bring online again.`)
}

/** The mountpoint of the pool's line could not be read: an unreadable state (503), with the gate's own way out. */
function mountUnchecked(did: readonly string[], message: string): AhrOnlineError {
  return new AhrOnlineError('mount-unreadable', `${didClause(did)}. ${message}.`)
}

/** The reads S0 leaves behind for the act (and for the plan's band check). */
interface AhrOnlineState {
  confPath: string
  pins: MdadmPin[]
  md: Awaited<ReturnType<typeof readMdArrays>>
  topology: AhrTopology
  row: AhrPool | null
  /** The pool's pinned bands md is not running — the S0 read's one answer (the plan and the act use it). */
  notRunning: PinnedBandState[]
  /** The pool's own fstab line's mountpoint — resolved or unresolved; null when the file names no line that could be it. */
  mountpoint: string | null
  bandUuids: string[]
}

/**
 * The act's S0 (cr5.on R1): the conf, the md read, the topology from that
 * SAME read, not-found, mount-unknown, already-online, a failed band and a
 * failed cache, and the fstab line resolution — reads only. Returns the
 * already-online answer with the row and pins, or the state the caller builds
 * the band plan from. Both {@link readAhrOnlinePlan} and
 * {@link bringAhrPoolOnline} call THIS, so the door and the act can never
 * describe two moments.
 */
async function ahrOnlineRead(
  executor: CommandExecutor,
  name: string,
  opts: AhrOnlinePlanOptions,
): Promise<{ code: 'already-online', row: AhrPool, bandUuids: string[], mountpoint: string } | ({ code: 'proceed' } & AhrOnlineState)> {
  const did: string[] = []

  const confPath = mdadmFile.resolvedPath({ explicit: opts.mdadmConfPath })
  const conf = await mdadmConf.read(confPath)
  if (conf.code === 'unreadable')
    throw new AhrOnlineError('conf-unreadable', `${didClause(did)}. ANAS could not read '${conf.path}' (${quotedDetail(conf.reason)}), so it cannot tell which bands pool '${name}' owns. Fix that file, then use Bring online again.`)
  // An absent conf is honestly no pins; it only makes the not-found rule stricter.
  const pins = conf.code === 'ok' ? conf.pins : []
  const pinned = pinnedUuids(pins, name)

  const md = await readMdArrays(executor).catch((err: unknown): never => {
    throw new AhrOnlineError('md-unreadable', `${didClause(did)}. ANAS could not read the md stack for pool '${name}' (${quotedDetail(err instanceof Error ? err.message : String(err))}). Check 'cat /proc/mdstat' and 'mdadm --detail /dev/mdN', then use Bring online again.`)
  })
  if (md.unread.length > 0) {
    const arrays = md.unread.map(a => `/dev/${a.mdstat.kernelName}`).join(', ')
    throw new AhrOnlineError('md-unreadable', `${didClause(did)}. ANAS could not read ${arrays} with 'mdadm --detail', so it cannot tell which bands of pool '${name}' are down. Check the md stack, then use Bring online again.`)
  }

  // The topology from the SAME md read: the band answer and the pool row can
  // never describe two moments.
  const topology = await buildTopology(executor, md, opts.mdadmConfPath, did)
  const row = topology.pools.find(p => p.name === name)
  if (topology.unreadable.some(u => u.name === name))
    throw topologyUnreadable(name, did)
  // No row and no pin: the pool is not found, whatever md lists (fold F13).
  if (row === undefined && pinned.size === 0)
    throw new AhrOnlineError('not-found', `${didClause(did)}. ANAS finds no Hybrid RAID pool '${name}': no pool has that name and '${confPath}' pins no band of it. Check the name.`)
  // eslint-disable-next-line e18e/prefer-array-to-sorted -- toSorted() is ES2023; this package targets ES2022 (no such lib member)
  const bandUuids = [...pinnedBandNumbers(pins, name).keys()].sort()
  const notRunning = pinnedBandsState(pins, md).get(name) ?? []
  // A row means the topology tried to describe the pool; without the mount
  // table it cannot say whether the pool is up. No row is different: the
  // topology returns before any batch read when md lists no array at all
  // (every band stopped, G4) — there the pins are the evidence and the bands
  // are the work, so the act carries on.
  if (row !== undefined) {
    if (!topology.mountsKnown)
      throw mountUnreadable(name, did)
    if (row.mounted && row.state !== 'offline' && row.state !== 'failed')
      return { code: 'already-online', row, bandUuids, mountpoint: row.mountpoint }
    // Fold F12: a read that already shows the band failed, or a failed read
    // cache in front of an inactive volume, refuses before the first act. S3
    // checks again — the state after the band pass can differ.
    const failedBand = row.arrays.find(a => a.state === 'failed')
    if (failedBand !== undefined)
      throw bandFailed(did, name, failedBand.band)
    if (row.state === 'offline' && row.cache?.state === 'failed')
      throw cacheFailed(did)
    // H3: the S3 volume-missing refusal is knowable NOW when no band is left
    // to assemble or start — LVM then tells the whole truth about the volume.
    // With a band down the VG may be missing its PVs only until the band pass.
    if (notRunning.length === 0 && (row.vg.sizeBytes === null || row.lv.sizeBytes === null))
      throw volumeMissing(did, row)
  }
  // Fold F11: when the pool is not known to be mounted, resolve its own line
  // before the first act. An unreadable file, a missing line and a refused
  // target stop ANAS now, while `did` is empty; a line that does not resolve
  // is judged at S4, when the volume is active — but it still NAMES a
  // mountpoint, which the plan carries for the placeholder gate and the mount
  // lock (H5).
  let mountpoint: string | null = null
  if (row === undefined || !row.mounted) {
    const resolved = await resolveAhrPoolLine(executor, opts.fstabPath, name)
    if (resolved.code === 'fstab-unreadable')
      throw fstabUnreadable(did, opts.fstabPath, resolved.detail)
    if (resolved.code === 'no-line')
      throw await fstabNoLine(executor, did, opts.fstabPath, name)
    if (resolved.code === 'refused')
      throw mountRefused(did, resolved.message)
    if (resolved.code === 'unchecked')
      throw mountUnchecked(did, resolved.message)
    if (resolved.code === 'line')
      mountpoint = resolved.entry.mountpoint
    if (resolved.code === 'line-unresolved')
      mountpoint = resolved.mountpoint
  }

  return { code: 'proceed', confPath, pins, md, topology, row: row ?? null, notRunning, mountpoint, bandUuids }
}

/**
 * The plan (cr5.on (c2a) R1): the act's S0, plus the S2 band check run on that
 * SAME read for every band md shows inactive now. Reads only; throws
 * {@link AhrOnlineError} for every refusal. The route's gates and the act's
 * confirm both start here.
 */
export async function readAhrOnlinePlan(
  executor: CommandExecutor,
  name: string,
  opts: AhrOnlinePlanOptions,
): Promise<AhrOnlineRead> {
  const state = await ahrOnlineRead(executor, name, opts)
  if (state.code === 'already-online')
    return state
  const bands = await bandStartPlan(executor, name, state.notRunning, state.confPath, [], 'collect')
  return {
    code: 'plan',
    row: state.row,
    bandUuids: state.bandUuids,
    absent: bands.absent,
    startable: bands.startable.map(s => s.confirm),
    mountpoint: state.mountpoint,
  }
}

/** One inactive band ANAS may start, with the live array it needs to `--run`. */
interface StartableBand {
  readonly confirm: AhrOnlineConfirmBand
  readonly state: PinnedBandState
  readonly kernelName: string
}

/**
 * The S2 band check (cr5.on R1), run on ONE md read: every not-running band is
 * sorted into `absent` (no member assembled) or a startable band, and every
 * refusal a band can give (hand recovery, no need known, too few) is thrown
 * here — after every band before it was checked, before any `--run`. `absent`
 * is a refusal when the caller has already tried to assemble (`refuse`) and a
 * listed fact when the caller is planning the assemble (`collect`).
 */
async function bandStartPlan(
  executor: CommandExecutor,
  name: string,
  bands: readonly PinnedBandState[],
  confPath: string,
  did: readonly string[],
  absent: 'refuse' | 'collect',
): Promise<{ absent: PinnedBandState[], startable: StartableBand[] }> {
  const absentBands: PinnedBandState[] = []
  const startable: StartableBand[] = []
  for (const band of bands) {
    const label = bandLabel(name, band.band)
    if (band.shape === 'absent') {
      if (absent === 'refuse')
        throw new AhrOnlineError('band-absent', `${didClause(did)}. md found no member of band '${label}'. Reconnect its disks, then use Bring online again. If the pool no longer has this band, remove its ARRAY line from '${confPath}'.`)
      absentBands.push(band)
      continue
    }
    const live = band.live
    if (live === undefined)
      throw new AhrOnlineError('band-hand-recovery', `${didClause(did)}. md lists no member of band '${label}', so ANAS cannot count what it needs to run. ${handRecoveryWayOut(band.device)}`)
    const members = live.mdstat.members
    if (members.length === 0 || !members.every(m => m.spare)) {
      const listed = members.length === 0 ? 'no member' : members.map(m => m.device).join(', ')
      const member = members.length === 0 ? undefined : `/dev/${members[0].device}`
      throw new AhrOnlineError('band-hand-recovery', `${didClause(did)}. md lists band '${label}' assembled but not running, and md does not list every member of it as a spare (md lists: ${listed}). ANAS starts only a band md lists with every member as a spare. ${handRecoveryWayOut(`/dev/${live.mdstat.kernelName}`, member)}`)
    }
    // A2/H6: the band's level and full slot count come from ONE member's
    // superblock; the members PRESENT are those md lists whose node answers
    // the examine with THIS band's UUID AT the highest event count. A member
    // behind that count is STALE — md will not start the band from it (n7c/n7d).
    const answering: { device: string, found: Extract<ExaminedMember, { outcome: 'answered' }> }[] = []
    for (const member of members) {
      const device = `/dev/${member.device}`
      const args = mdadmExamineExportArgs(device)
      const found = await answered(did, `mdadm ${args.join(' ')}`, () => examineMember(executor, device))
      // H7: md LISTS this device as a member of the band. A failed examine is
      // a read that could not see — never "no superblock, so absent".
      if (found.outcome === 'failed')
        throw new AhrOnlineError('member-unreadable', `${didClause(did)}. ANAS could not read the md superblock of '${device}', which md lists as a member of band '${label}' (${failureDetail(found.failure)}). Check the disk ('mdadm --examine ${device}'), then use Bring online again.`)
      if (found.uuid === band.uuid)
        answering.push({ device, found })
    }
    if (answering.length === 0) {
      throw new AhrOnlineError('band-need-unknown', `${didClause(did)}. ANAS cannot tell how many members band '${label}' needs to run (no member md lists answered 'mdadm --examine' with this band's UUID). ${handRecoveryWayOut(`/dev/${live.mdstat.kernelName}`, `/dev/${members[0].device}`)}`)
    }
    // G1: the UUID alone cannot tell a data member from a hot spare — a hot
    // spare's `--examine --export` has the band's UUID, the slot count and a
    // current event count too. The `Device Role :` line is the one source; a
    // member whose role is anything else, or cannot be read, refuses.
    const data: { device: string, slot: number, found: Extract<ExaminedMember, { outcome: 'answered' }> }[] = []
    const spares: string[] = []
    for (const { device, found } of answering) {
      const role = await answered(did, `mdadm ${mdadmExamineArgs(device).join(' ')}`, () => examineMemberRole(executor, device))
      if (role.outcome === 'answered' && role.role.code === 'active') {
        data.push({ device, slot: role.role.index, found })
        continue
      }
      if (role.outcome === 'answered' && role.role.code === 'spare') {
        spares.push(device)
        continue
      }
      const said = role.outcome === 'failed'
        ? failureDetail(role.failure)
        : role.role.code === 'other' ? role.role.text : 'no Device Role line'
      throw new AhrOnlineError('member-unreadable', `${didClause(did)}. ANAS could not tell what '${device}' is in band '${label}' (mdadm --examine says: ${said}). Check the disk ('mdadm --examine ${device}'), then use Bring online again.`)
    }
    const unknownEvents = data.find(a => a.found.events === null)
    if (unknownEvents !== undefined) {
      throw new AhrOnlineError('band-need-unknown', `${didClause(did)}. A member's superblock gave no event count ('${unknownEvents.device}'), so ANAS cannot tell which members of band '${label}' are current. ${handRecoveryWayOut(`/dev/${live.mdstat.kernelName}`, unknownEvents.device)}`)
    }
    // `events` is non-null for every entry here (checked above).
    const highest = Math.max(...data.map(a => a.found.events as number))
    // md's own rule, in mdadm and in the kernel (md.c super_1_validate: "we
    // allow event counter difference of 1 from the freshest device"): a
    // member one event behind the freshest still starts with the band.
    const fresh = data.filter(a => (a.found.events as number) + MD_EVENT_MARGIN >= highest)
    const stale = data.filter(a => (a.found.events as number) + MD_EVENT_MARGIN < highest)
    const present = fresh.map(a => a.device)
    const staleDevices = stale.map(a => a.device)
    // Level and slot count come from a current DATA member; when every member
    // md lists is a hot spare, a spare's superblock still describes the band.
    const source = fresh[0] ?? answering[0]
    const level = source.found.level
    const devices = source.found.devices
    const need = bandRunNeed(level, devices)
    if (need === null || level === null || devices === null) {
      const why = devices === null || devices < 1
        ? `a member's superblock gave no device count`
        : `the level is '${level}', which ANAS does not start`
      throw new AhrOnlineError('band-need-unknown', `${didClause(did)}. ANAS cannot tell how many members band '${label}' needs to run (${why}). ${handRecoveryWayOut(`/dev/${live.mdstat.kernelName}`, `/dev/${members[0].device}`)}`)
    }
    // A band has one device per place. Two current devices that claim the same
    // place (a cloned disk beside its original), or a place the band does not
    // have, is nothing ANAS counts as members.
    const slots = fresh.map(a => a.slot)
    const misplaced = fresh.find((a, i) => a.slot >= devices || slots.indexOf(a.slot) !== i)
    if (misplaced !== undefined) {
      throw new AhrOnlineError('band-hand-recovery', `${didClause(did)}. '${misplaced.device}' claims place ${misplaced.slot} of band '${label}', which ${misplaced.slot >= devices ? `has ${devices} places` : 'another device md lists claims too'}, so ANAS does not count the band's members. ${handRecoveryWayOut(`/dev/${live.mdstat.kernelName}`, misplaced.device)}`)
    }
    const staleClause = staleBandMembersClause(staleDevices)
    const spareClause = spareBandMembersClause(spares)
    if (present.length < need) {
      // G3: say what md LISTS and what is CURRENT, never a count md does not
      // show. The way out asks to reconnect only when data devices are
      // actually unlisted; a listed stale disk is a stop-and-reassemble.
      const listedData = present.length + staleDevices.length
      const wayOut = listedData < devices
        ? `Reconnect the missing disks. If they are connected already, stop the partial array with 'mdadm --stop /dev/${live.mdstat.kernelName}' and use Bring online again, so that ANAS assembles the band from all of them.`
        : `Every disk of the band is connected, and too few of them hold its current state. ANAS does not force a band to start from a disk that holds an older state: that is a hand recovery with 'mdadm --assemble --force' (see mdadm(8)), and it can lose the newest writes.`
      throw new AhrOnlineError('band-too-few', `${didClause(did)}. md lists ${members.length} device${members.length === 1 ? '' : 's'} for band '${label}', and ${present.length} of the band's ${devices} members ${present.length === 1 ? 'holds' : 'hold'} its current state; a ${level} band needs ${need} to run.${staleClause === '' ? '' : ` ${staleClause}.`}${spareClause === '' ? '' : ` ${spareClause}.`} ${wayOut}`)
    }
    startable.push({
      confirm: { band: band.band, uuid: band.uuid, level, devices, need, members: present, stale: staleDevices, spares, kernelName: live.mdstat.kernelName },
      state: band,
      kernelName: live.mdstat.kernelName,
    })
  }
  return { absent: absentBands, startable }
}

/**
 * The act: bring pool `name` online. See the module comment for the sequence;
 * `progress` is told a plain sentence before each act.
 */
export async function bringAhrPoolOnline(
  executor: CommandExecutor,
  name: string,
  opts: BringAhrPoolOnlineOptions,
  progress: (message: string) => void = () => {},
): Promise<AhrOnlineResult> {
  const did: string[] = []

  // ---- S0: reads only (shared with the door's plan, cr5.on (c2a) R1) -------
  const state = await ahrOnlineRead(executor, name, opts)
  if (state.code === 'already-online')
    return { code: 'already-online' }
  const { confPath, pins, md, notRunning } = state
  let topology = state.topology
  let row: AhrPool | null = state.row
  let latestMd = md

  // ---- S1/S2: start the bands ---------------------------------------------
  if (notRunning.length > 0) {
    const assembled: { band: PinnedBandState, res: ExecResult }[] = []
    const assembledOk: PinnedBandState[] = []
    for (const band of notRunning.filter(b => b.shape === 'absent')) {
      progress(`Assembling band '${bandLabel(name, band.band)}'`)
      const args = ['--assemble', '--scan', '--no-degraded', band.device]
      const res = await answered(did, `mdadm ${args.join(' ')}`, () => executor.exec(MDADM, args))
      if (res.exitCode === 0) {
        did.push(`assemble:${bandLabel(name, band.band)}`)
        assembledOk.push(band)
      }
      else { assembled.push({ band, res }) }
    }

    // udev may still be delivering a slow disk (cr3 AHR-CORE-L7, G13): let it
    // finish, then read mdstat ONCE. A settle or a re-read that did not answer
    // is unknown — never a reason to start a band degraded.
    await settleBands(executor, did)
    const fresh = await readMdArrays(executor).catch((err: unknown): never => {
      throw new AhrOnlineError('reread-failed', `${didClause(did)}. ANAS could not re-read /proc/mdstat (${quotedDetail(err instanceof Error ? err.message : String(err))}), so ANAS does not start any band. Check the md stack, then use Bring online again.`)
    })
    if (fresh.unread.length > 0) {
      const arrays = fresh.unread.map(a => `/dev/${a.mdstat.kernelName}`).join(', ')
      throw new AhrOnlineError('reread-failed', `${didClause(did)}. ANAS could not read ${arrays} with 'mdadm --detail', so ANAS does not start any band. Check the md stack, then use Bring online again.`)
    }
    // H8: `mdadm --assemble --scan` can exit 0 having assembled nothing. An
    // assemble is claimed in `did` only once the fresh read holds the band
    // (active or inactive). A band the read does not show is not "ANAS
    // assembled band", so the claim is taken back before any sentence uses it.
    for (const band of assembledOk) {
      if (arrayForUuid(fresh, band.uuid) !== undefined)
        continue
      const claimed = `assemble:${bandLabel(name, band.band)}`
      const at = did.indexOf(claimed)
      if (at >= 0)
        did.splice(at, 1)
    }
    // G5: an assemble that exited non-zero is still done when the array is
    // ACTIVE on the fresh read (an already-running array answers exit 2). It
    // changed nothing then, so it is not in `did` (fold F2).
    for (const { band, res } of assembled) {
      if (arrayForUuid(fresh, band.uuid)?.mdstat.active === true)
        continue
      throw new AhrOnlineError('assemble-failed', `${didClause(did)}. ANAS ran 'mdadm --assemble --scan --no-degraded ${band.device}' for band '${bandLabel(name, band.band)}' and it failed: ${failureDetail(res)}. Check that the band's disks are connected ('mdadm --examine' one member), then use Bring online again. If the pool no longer has this band, remove its ARRAY line from '${confPath}'.`)
    }

    const confirmed = new Map(opts.startShort.map(c => [normalizeMdUuid(c.uuid), c.members]))
    const confirms: AhrOnlineConfirmBand[] = []
    const toRun: { band: PinnedBandState, label: string, kernelName: string }[] = []
    // The SAME band check the door planned with, on THIS press's fresh read.
    const bands = await bandStartPlan(executor, name, pinnedBandsState(pins, fresh).get(name) ?? [], confPath, did, 'refuse')
    for (const { confirm, state: band, kernelName } of bands.startable) {
      // Fold F15: the confirm binds the UUID AND the member count it was
      // confirmed at. A different count on this press's fresh read goes back
      // into needs-confirm with the fresh numbers, and nothing is started.
      const confirmedMembers = confirmed.get(confirm.uuid)
      if (confirmedMembers === undefined || confirm.members.length !== confirmedMembers)
        confirms.push(confirm)
      else
        toRun.push({ band, label: bandLabel(name, confirm.band), kernelName })
    }
    // Nothing is started before every band is checked AND the operator has
    // confirmed the ones that would start short (G13).
    if (confirms.length > 0)
      return { code: 'needs-confirm', bands: confirms, did }

    for (const { label, kernelName } of toRun) {
      progress(`Starting band '${label}'`)
      const args = ['--run', `/dev/${kernelName}`]
      const run = await answered(did, `mdadm ${args.join(' ')}`, () => executor.exec(MDADM, args))
      if (run.exitCode !== 0) {
        // G6: a failed `mdadm --run` HAS changed the array (n7d: a member
        // dropped, the rest no longer spares), so the attempt belongs in `did`.
        // The successful job's `did` never holds it.
        did.push(`run-failed:${label}`)
        throw new AhrOnlineError('run-failed', `${didClause(did)}. 'mdadm --run /dev/${kernelName}' failed for band '${label}': ${failureDetail(run)}. Check 'mdadm --detail /dev/${kernelName}'. ${stopAndAssembleAgain(`/dev/${kernelName}`)}`)
      }
      did.push(`run:${label}`)
    }

    // Fold F14: a band never gets --readwrite without a read AFTER its --run.
    // When a band was started, let udev finish, read mdstat ONCE, and rebuild
    // the topology from it; the single auto-read-only pass below decides
    // read-write. With no --run the assembles changed md and the fresh read
    // already carries the result.
    if (toRun.length === 0) {
      latestMd = fresh
      topology = await buildTopology(executor, fresh, opts.mdadmConfPath, did)
    }
    else {
      await settleBands(executor, did)
      const after = await readMdArrays(executor).catch((err: unknown): never => {
        throw new AhrOnlineError('reread-failed', `${didClause(did)}. ANAS could not re-read /proc/mdstat (${quotedDetail(err instanceof Error ? err.message : String(err))}), so ANAS cannot confirm what the bands are doing. Check the md stack, then use Bring online again.`)
      })
      if (after.unread.length > 0) {
        const arrays = after.unread.map(a => `/dev/${a.mdstat.kernelName}`).join(', ')
        throw new AhrOnlineError('reread-failed', `${didClause(did)}. ANAS could not read ${arrays} with 'mdadm --detail', so ANAS cannot confirm what the bands are doing. Check the md stack, then use Bring online again.`)
      }
      latestMd = after
      topology = await buildTopology(executor, after, opts.mdadmConfPath, did)
      // A band md started BROKEN is failed (n5 R2), never a candidate for
      // read-write: the ONE array-state owner decides, and the act refuses
      // here so the operator recovers it before anything writes.
      for (const { band } of toRun) {
        const live = arrayForUuid(after, band.uuid)
        if (live !== undefined && arrayState(live.mdstat) === 'failed')
          throw bandFailed(did, name, band.band)
      }
    }
  }

  // An ACTIVE band md left auto-read-only (n5 R2's `(auto-read-only)` line) is
  // normal after an assembly but takes no writes until md is told — whether or
  // not a band had to be assembled here. A band the read shows FAILED is never
  // set read-write (fold F14), and the array-state owner is asked, not the
  // text.
  const labelByUuid = new Map<string, string>()
  for (const [uuid, band] of pinnedBandNumbers(pins, name))
    labelByUuid.set(uuid, bandLabel(name, band))
  for (const array of latestMd.read) {
    const uuid = canonicalMdUuid(array.detail.uuid)
    const label = uuid === null ? undefined : labelByUuid.get(uuid)
    if (label === undefined || !array.mdstat.active || !array.mdstat.autoReadOnly)
      continue
    if (arrayState(array.mdstat) === 'failed')
      continue
    if (did.includes(`readwrite:${label}`))
      continue
    progress(`Setting band '${label}' read-write`)
    const args = ['--readwrite', `/dev/${array.mdstat.kernelName}`]
    const rw = await answered(did, `mdadm ${args.join(' ')}`, () => executor.exec(MDADM, args))
    if (rw.exitCode !== 0)
      throw new AhrOnlineError('readwrite-failed', `${didClause(did)}. 'mdadm --readwrite /dev/${array.mdstat.kernelName}' failed for band '${label}': ${failureDetail(rw)}. Check 'mdadm --detail /dev/${array.mdstat.kernelName}', then use Bring online again.`)
    did.push(`readwrite:${label}`)
  }

  // ---- S3: the volume ------------------------------------------------------
  row = topology.pools.find(p => p.name === name) ?? null
  if (topology.unreadable.some(u => u.name === name))
    throw topologyUnreadable(name, did)
  if (!topology.mountsKnown)
    throw mountUnreadable(name, did)
  if (row === null)
    throw new AhrOnlineError('pool-row-missing', `${didClause(did)}. LVM shows no volume group '${name}' (the topology read has no row for the pool). Check 'vgs' and 'pvs' on the node, then use Bring online again.`)
  if (row.vg.sizeBytes === null || row.lv.sizeBytes === null)
    throw volumeMissing(did, row)
  const broken = row.arrays.find(a => a.state === 'failed')
  if (broken !== undefined)
    throw bandFailed(did, name, broken.band)
  if (row.state === 'offline') {
    if (row.cache?.state === 'failed')
      throw cacheFailed(did)
    progress('Activating the volume')
    const args = ['-ay', name]
    const vg = await answered(did, `vgchange ${args.join(' ')}`, () => executor.exec(VGCHANGE, args))
    if (vg.exitCode !== 0)
      throw new AhrOnlineError('vgchange-failed', `${didClause(did)}. 'vgchange -ay ${name}' failed: ${failureDetail(vg)}. Check 'vgs' and 'pvs' on the node, then use Bring online again.`)
    did.push(`vgchange:${name}`)
  }

  // ---- S4: the mount -------------------------------------------------------
  if (!row.mounted) {
    const outcome = await mountAhrPoolOwnLine(executor, opts.fstabPath, name, progress)
    switch (outcome.code) {
      case 'mounted':
        did.push(`mount:${outcome.mountpoint}`)
        break
      case 'fstab-unreadable':
        throw fstabUnreadable(did, opts.fstabPath, outcome.detail)
      case 'no-line':
        throw await fstabNoLine(executor, did, opts.fstabPath, name)
      case 'line-unresolved':
        throw fstabLineUnresolved(did, opts.fstabPath, name, outcome.spec)
      case 'refused':
        throw mountRefused(did, outcome.message)
      case 'unchecked':
        throw mountUnchecked(did, outcome.message)
      case 'mount-failed':
        throw new AhrOnlineError('mount-failed', `${didClause(did)}. mount could not mount the pool at '${outcome.mountpoint}': ${quotedDetail(outcome.detail)}. Look at the pool's line in '${opts.fstabPath}' and at 'findmnt ${outcome.mountpoint}', then use Bring online again.`)
    }
  }

  // ---- S5: the state left --------------------------------------------------
  const finalMd = await readMdArrays(executor).catch((err: unknown): never => {
    throw finalReadFailed(did, err instanceof Error ? err.message : String(err))
  })
  if (finalMd.unread.length > 0) {
    const arrays = finalMd.unread.map(a => `/dev/${a.mdstat.kernelName}`).join(', ')
    throw finalReadFailed(did, `'mdadm --detail' could not read ${arrays}`)
  }
  let final: AhrTopology
  try {
    final = await buildAhrTopology(executor, finalMd, opts.mdadmConfPath)
  }
  catch (err) {
    throw finalReadFailed(did, topologyDetail(err))
  }
  if (final.unreadable.some(u => u.name === name))
    throw finalReadFailed(did, 'an array of the pool could not be detailed')
  const finalRow = final.pools.find(p => p.name === name)
  if (finalRow === undefined)
    throw finalReadFailed(did, `the topology read lists no row for pool '${name}'`)
  return { code: 'online', did, state: finalRow.state, mountpoint: finalRow.mountpoint }
}

/** `<pool>-r<N>` — the band's own name (the form mdadm.conf pins and mdstats show). */
function bandLabel(pool: string, band: number): string {
  return `${pool}-r${band}`
}

/** The topology from an md read the act already made; any read that failed is the act's own failure. */
async function buildTopology(
  executor: CommandExecutor,
  md: Parameters<typeof buildAhrTopology>[1],
  mdadmConfPath: string | undefined,
  did: readonly string[],
): Promise<AhrTopology> {
  return buildAhrTopology(executor, md, mdadmConfPath).catch((err: unknown): never => {
    throw new AhrOnlineError('topology-unreadable', `${didClause(did)}. ANAS could not read the AHR topology (${topologyDetail(err)}). Check 'vgs', 'lvs' and 'cat /proc/mdstat', then use Bring online again.`)
  })
}

/** One sentence for a topology the act cannot use: it could not see the pool. */
function topologyUnreadable(name: string, did: readonly string[]): AhrOnlineError {
  return new AhrOnlineError('topology-unreadable', `${didClause(did)}. ANAS could not read pool '${name}' cleanly (an array of it could not be detailed), so it does not guess at the pool's state. Check 'cat /proc/mdstat' and 'mdadm --detail /dev/mdN', then use Bring online again.`)
}

/** The S5 read could not confirm the state the act left (fold F9). */
function finalReadFailed(did: readonly string[], detail: string): AhrOnlineError {
  return new AhrOnlineError('final-read-failed', `${didClause(did)}. ANAS could not read the pool again to confirm its state (${quotedDetail(detail)}). Look at the Hybrid RAID view before relying on it.`)
}

/**
 * One command that changes something (or reads a superblock): a REJECTION
 * (spawn error, deadline) means ANAS does not know whether it took effect
 * (fold F17). `command` is the operator-facing binary and arguments.
 */
async function answered<T>(did: readonly string[], command: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  }
  catch (err) {
    const lead = did.length === 0 ? '' : `${didClause(did)}. `
    throw new AhrOnlineError('command-unanswered', `${lead}ANAS ran '${command}' and got no answer (${quotedDetail(err instanceof Error ? err.message : String(err))}), so ANAS does not know whether it took effect. Look at the Hybrid RAID view, then use Bring online again.`)
  }
}

/** The bounded `udevadm settle` every band pass waits on; a failed or unanswered settle refuses (fold F14's "same helper"). */
async function settleBands(executor: CommandExecutor, did: readonly string[]): Promise<void> {
  try {
    const settle = await executor.exec(UDEVADM, udevSettleArgs(), { timeoutMs: UDEVADM_SETTLE_BUDGET_MS })
    if (settle.exitCode !== 0)
      throw new Error(failureDetail(settle))
  }
  catch (err) {
    throw new AhrOnlineError('settle-failed', `${didClause(did)}. 'udevadm settle' failed (${quotedDetail(err instanceof Error ? err.message : String(err))}), so ANAS does not start any band. Check udev on the node ('udevadm settle'), then use Bring online again.`)
  }
}
