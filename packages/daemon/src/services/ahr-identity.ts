import type { AhrExpansionIntent, AhrNotAssembledBand, AhrPool } from '@anas/shared'
import type { CommandExecutor, ExecResult } from '../executor/types.js'
import type { LvmPv, LvmVg } from '../parsers/lvm-report.js'
import type { MdadmDetailExport, MdadmMemberRole } from '../parsers/mdadm-detail.js'
import type { MdstatArray } from '../parsers/mdstat.js'
// The md read, its error and the md UUID / pin / PV-name facts moved to
// ahr-md.ts (ahr.r1), which imports neither this module nor ahr-topology.
// They are re-exported below so no other file's import changes.
import type { ReadMdArray, UnreadMdArray } from './ahr-md.js'
import type { MdadmPin } from './mdadm-conf-owner.js'
import { PoolName } from '@anas/shared'
import { parsePvsReport, parseVgsReport, PVS_ARGS, VGS_ARGS } from '../parsers/lvm-report.js'
import { matchAhrArrayName, mdadmExamineArgs, mdadmExamineExportArgs, parseMdadmDetailExport, parseMdadmMemberRole } from '../parsers/mdadm-detail.js'
import { isMdPvName, matchCachePartitionLabel, poolOfCacheLabel, UNKNOWN_PV_NAME } from './ahr-cache-state.js'
import { matchPartitionLabel } from './ahr-geometry.js'
import { AhrTopologyUnreadableError, canonicalMdUuid, normalizeMdUuid, pinnedUuids, poolPvNames, readMdArrays, readMdstat } from './ahr-md.js'
import { mdadmFile } from './mdadm-conf-file.js'
import { ahrArrayLineName, mdadmConf } from './mdadm-conf-owner.js'
import { BLKID_AMBIVALENT, BLKID_FOUND, BLKID_NOTHING, blkidContentSignatures } from './partition-device.js'

export { canonicalMdUuid, normalizeMdUuid, pinnedUuids, poolPvNames }

/**
 * "Is this array / partition / slice OURS?" — the ONE answer every AHR verb
 * asks before it acts (story ident.3, identity audit #3–#7).
 *
 * A NAME is a convention anyone can reuse: `<pool>-r<N>` md arrays,
 * `<pool>-d<n>-b<band>` and `<pool>-cache<n>` GPT labels. A hand-built
 * `media-r1` mirror, an ANAS pool moved in from another node, or the residue of
 * a pool destroyed last year all carry the same names as a live pool `media`.
 * Acting on the name — stopping, zeroing, zapping, force-starting — is how one
 * pool's verb reaches another's disks. So identity is decided by what the
 * system records that a name cannot fake:
 *
 *  - an md array is this pool's when its UUID is PINNED for the pool in
 *    mdadm.conf (the ARRAY line ANAS writes at create/expand — config is the
 *    API), or when the array is a PV of the pool's VG (the adoptable
 *    mdadm→LVM shape, and the one fact that survives a failed pin);
 *  - a member partition is this pool's when the md UUID INSIDE it
 *    (`mdadm --examine --export`) is one of the pool's array UUIDs;
 *  - a cache slice is this pool's when it is a PV of the pool's VG (a VG name
 *    is unique on a host at any instant, so "PV whose VG is <pool>" and "PV of
 *    the VG with this UUID" are the same set within one read).
 *
 * Every reader fails CLOSED toward "not ours": an unreadable mdadm.conf is no
 * pins, an unreadable `pvs` is no PVs, an unreadable superblock is no UUID.
 * The one exception is the ARRAY list itself (cr.63, review L15): an mdstat or
 * `--detail` read that fails throws {@link AhrTopologyUnreadableError} rather
 * than reading as "no arrays" — an array nobody could see is not an array that
 * is not there, and a teardown that skipped it would act around a live array.
 * Destroy, cache detach, the boot recovery ladder and the topology merge all
 * go through here; create asks {@link ahrNameOccupancy} so a name that is
 * already in use on the node is never handed out twice.
 *
 * Stateless: everything here is read live from md, LVM and mdadm.conf. The
 * expansion intent (the one persisted AHR record) carries the UUIDs it was
 * written for, and {@link isIntentStale} compares them — nothing new is stored.
 */

const MDADM = '/usr/sbin/mdadm'
const PVS = '/usr/sbin/pvs'
const VGS = '/usr/sbin/vgs'
const LSBLK = '/usr/bin/lsblk'
const BLKID = '/usr/sbin/blkid'

/** Labels only — the occupancy check needs nothing else from the tree. */
const LSBLK_LABEL_ARGS = ['-J', '-o', 'NAME,PARTLABEL']

/**
 * THE band count of a pool for the band rule (cr3 review2 2): an `[unknown]`
 * PV is the CACHE's only when every band already has its own named md PV, and
 * "every band" is not the arrays in /proc/mdstat — a band whose members are
 * ALL absent has no mdstat entry at all. The count is the larger of the
 * arrays seen and the arrays the pool's pins in mdadm.conf name; `null`
 * (unknown) when the conf could not be read.
 */
export function poolBandCount(pool: string, arraysSeen: number, pins: MdadmPin[] | null): number | null {
  if (pins === null)
    return null
  return Math.max(arraysSeen, pinnedUuids(pins, pool).size)
}

/** {@link poolBandCount} with its own conf read through the owner: an unreadable conf is unknown (null), an absent one is no pins. */
export async function readPoolBandCount(pool: string, arraysSeen: number, mdadmConfPath?: string): Promise<number | null> {
  const read = await mdadmConf.read(mdadmFile.resolvedPath({ explicit: mdadmConfPath }))
  if (read.code === 'unreadable')
    return null
  return poolBandCount(pool, arraysSeen, read.code === 'ok' ? read.pins : [])
}

/**
 * Which bands mdadm.conf PINS md is not running (cr5.on decision B) — the ONE
 * owner of that fact. The topology names them in an offline advisory and
 * builds its `notAssembled` list from the same answer, so the two cannot
 * disagree. For every ARRAY line that names an AHR pool and carries a
 * well-formed UUID:
 *
 *  - a read array with that UUID that mdstat says is ACTIVE is running — no
 *    claim (when the UUID is live twice, an active array wins over an inactive
 *    one);
 *  - a read array with that UUID md did not start is `inactive`, with the
 *    member devices md lists for it;
 *  - no read array with that UUID is `absent` — but ONLY while every array
 *    read succeeded: with ANY array unread, the band it could not read may be
 *    the unread one, so a UUID not found makes no claim (a read that could not
 *    see never says "not running").
 *
 * A pin with no UUID — or one whose UUID is not an md UUID — makes no claim: it
 * cannot be compared. Keyed by pool name, bands ascending; an absent or
 * unreadable mdadm.conf is no pins, so the caller passes `[]` and gets an
 * empty map.
 */
export function pinnedBandsNotRunning(
  pins: MdadmPin[],
  md: { read: ReadMdArray[], unread: UnreadMdArray[] },
): Map<string, AhrNotAssembledBand[]> {
  const out = new Map<string, AhrNotAssembledBand[]>()
  for (const [pool, bands] of pinnedBandsState(pins, md)) {
    out.set(pool, bands.map(b => ({
      band: b.band,
      device: b.device,
      uuid: b.uuid,
      shape: b.shape,
      members: b.members,
    })))
  }
  return out
}

/**
 * One pinned band md is not running, with the array md holds for it: the SAME
 * answer {@link pinnedBandsNotRunning} carries to the API, plus the live array
 * row (`mdstat` members and kernel name) a verb needs to act on an `inactive`
 * band. Absent for an `absent` band — md holds nothing to show.
 */
export interface PinnedBandState extends AhrNotAssembledBand {
  /** The read array carrying the band's UUID, for an `inactive` band. */
  live?: ReadMdArray
}

/**
 * {@link pinnedBandsNotRunning}'s derivation, kept as its own answer so the
 * owner stays one: the API projection strips `live`, Bring online reads it.
 */
export function pinnedBandsState(
  pins: MdadmPin[],
  md: { read: ReadMdArray[], unread: UnreadMdArray[] },
): Map<string, PinnedBandState[]> {
  const liveByUuid = new Map<string, ReadMdArray>()
  for (const array of md.read) {
    const uuid = canonicalMdUuid(array.detail.uuid)
    if (uuid === null)
      continue
    const seen = liveByUuid.get(uuid)
    // One UUID can be live twice (a stale-superblock reassembly). A band is
    // running when ANY array with its UUID is active, so an active array
    // replaces an earlier inactive one; otherwise the first read wins.
    if (seen === undefined || (!seen.mdstat.active && array.mdstat.active))
      liveByUuid.set(uuid, array)
  }
  const everyArrayRead = md.unread.length === 0
  const out = new Map<string, PinnedBandState[]>()
  // A duplicated pin (the same ARRAY line twice) claims the band once.
  const claimed = new Set<string>()
  for (const pin of pins) {
    const named = ahrArrayLineName(pin)
    if (named === null)
      continue
    const uuid = canonicalMdUuid(pin.uuid)
    if (uuid === null)
      continue
    const key = `${named.pool}:${uuid}`
    if (claimed.has(key))
      continue
    claimed.add(key)
    const live = liveByUuid.get(uuid)
    let band: PinnedBandState
    if (live === undefined) {
      if (!everyArrayRead)
        continue
      band = { band: named.band, device: pin.device, uuid, shape: 'absent', members: [] }
    }
    else if (live.mdstat.active) {
      continue
    }
    else {
      band = { band: named.band, device: pin.device, uuid, shape: 'inactive', members: live.detail.members.map(m => m.dev), live }
    }
    const list = out.get(named.pool) ?? []
    list.push(band)
    out.set(named.pool, list)
  }
  for (const list of out.values())
    list.sort((a, b) => a.band - b.band)
  return out
}

/**
 * The pinned bands of `pool`, canonical UUID → band number: what a caller
 * labels a live array with (cr5.on fold F16). ONE derivation beside
 * {@link pinnedBandsState}, so no caller loops over the pins itself. A pin
 * with no UUID, or one whose UUID is not an md UUID, is skipped (it cannot be
 * compared).
 */
export function pinnedBandNumbers(pins: MdadmPin[], pool: string): Map<string, number> {
  const out = new Map<string, number>()
  for (const pin of pins) {
    const named = ahrArrayLineName(pin)
    if (named === null || named.pool !== pool)
      continue
    const uuid = canonicalMdUuid(pin.uuid)
    if (uuid !== null)
      out.set(uuid, named.band)
  }
  return out
}

/**
 * The least number of members a band of `level` with `devices` configured
 * slots can run with (cr5.on A2): raid1 runs on 1, raid5 on n-1, raid6 on
 * n-2. Any other level, or a count the read did not carry, is `null` —
 * UNKNOWN, and a caller that would start a band refuses rather than guess. The
 * level and the count come from `mdadm --examine --export` of a member
 * (capture n5 R0: MD_LEVEL and MD_DEVICES name the FULL slot count even while
 * members are missing).
 *
 * `mdCannotRebuild` is a different question: it reads an ACTIVE array's mdstat
 * counts to say whether md can still rebuild a member. This answers what an
 * assembled-but-not-started band needs before `mdadm --run`.
 */
export function bandRunNeed(level: string | null, devices: number | null): number | null {
  if (level === null || devices === null || devices < 1)
    return null
  switch (level) {
    case 'raid1': return 1
    case 'raid5': return devices - 1
    case 'raid6': return devices - 2
    default: return null
  }
}

/** The facts the ownership rule reads about one live `<pool>-r<N>`-named array. */
export interface ArrayIdentityFacts {
  pool: string
  band: number
  /** MD_UUID from `--detail --export`, or null when it could not be read. */
  uuid: string | null
  /** Transient kernel name (`md127`) — matched against LVM's PV path only. */
  kernelName: string
}

/**
 * THE ownership rule for a live md array (identity audit #4/#5):
 *
 *  - its UUID is pinned for the pool → the pool's;
 *  - it is a PV of the pool's VG → the pool's (the one fact that survives a
 *    pin an expansion could not write);
 *  - the pool has NO pins at all, its VG exists AND the PV list gives no
 *    answer about this array → the pool's: an adopted mdadm→LVM→btrfs stack
 *    (§5.3) carries no ANAS marker, and its name plus its VG is all the
 *    evidence there is — the pre-ident.3 rule. The `pvNames` guard is the
 *    identity-audit-H6 narrowing: a VG whose JOINED PVs are NAMED (`pvs`
 *    resolved them) puts that array's ownership on record — an array that is
 *    not among them is someone else's (a hand-built `<pool>-r<N>`, another
 *    pool's array beside an unrelated VG of the same name), and the VG's name
 *    alone must not promote it to a pool Destroy could reach. The fallback
 *    survives EXACTLY the case it is needed: an unreadable `pvs` (every reader
 *    degrades it to no PVs) or a VG whose every PV is an `[unknown]` device —
 *    a dead cache slice or an unassembled band, devices that were the pool's
 *    (the ahrcache.1 'bandsdown' shape) — gives no named membership to
 *    contradict the array, so adoption by VG name stands. Adoption is a
 *    DISPLAY verdict; it is not enough to tear the VG down: the LVM gates
 *    ({@link requireOwnedVgPvs}, {@link requirePoolVg}) refuse a VG with no
 *    named PV of the pool's (cr.22), which is exactly this shape.
 *
 * Once a pool is pinned, only its pinned UUIDs (and its VG's PVs) are
 * admitted: a same-named array with neither is someone else's — never merged
 * into the pool, never stopped, never started, never zeroed.
 */
export function isOwnedArray(a: ArrayIdentityFacts, pinned: Set<string>, pvNames: Set<string>, vgExists: boolean): boolean {
  if (a.uuid !== null && pinned.has(normalizeMdUuid(a.uuid)))
    return true
  if (pvNames.has(`/dev/${a.kernelName}`) || pvNames.has(`/dev/md/${a.pool}-r${a.band}`))
    return true
  const pvAnswerUnknown = pvNames.size === 0 || [...pvNames].every(n => n === UNKNOWN_PV_NAME)
  return pinned.size === 0 && vgExists && pvAnswerUnknown
}

/** One live md array whose superblock name follows the AHR convention. */
export interface NamedMdArray {
  pool: string
  band: number
  kernelName: string
  uuid: string | null
  mdstat: MdstatArray
  detail: MdadmDetailExport
}

/**
 * Every live md array (mdstat discovers, `--detail --export` identifies —
 * GT-2/GT-3) whose superblock name matches `<pool>-r<N>`, foreign ones
 * included: callers filter with {@link isOwnedArray}.
 *
 * A read that could not SEE never answers "nothing there" (cr.63, review L15 —
 * the cr.33d rule `readAhrPools` already follows): a `/proc/mdstat` read that
 * exits non-zero, or a `--detail --export` that exits non-zero for ANY array,
 * throws {@link AhrTopologyUnreadableError} naming the read. Before, the first
 * read an empty list and the second skipped the array — its empty detail
 * matched no AHR name — so destroy, the create rollback, resume and the name
 * check all saw a live array as absent. An ABSENT `/proc/mdstat` (cat's ENOENT
 * line) is the one failed read that is honestly no arrays (cr.33e).
 */
export async function readNamedMdArrays(executor: CommandExecutor, mdstatText?: string): Promise<NamedMdArray[]> {
  // The ONE md read (ahr.r1 — ahr-md.ts `readMdArrays`), composed strictly:
  // the first array in mdstat order whose detail could not be read fails the
  // read with that array's error, exactly as the inline loop threw before.
  const { read, unread } = await readMdArrays(executor, mdstatText)
  if (unread.length > 0)
    throw unread[0].error
  const out: NamedMdArray[] = []
  for (const { mdstat, detail } of read) {
    const named = matchAhrArrayName(detail.name ?? detail.devName ?? '')
    if (!named)
      continue
    out.push({ ...named, kernelName: mdstat.kernelName, uuid: detail.uuid, mdstat, detail })
  }
  return out
}

/** One live array the pool owns. Kernel handles are valid for THIS pass only (GT-2). */
export interface OwnedMdArray extends NamedMdArray {
  /** `/dev/md127` — the handle commands run against. */
  dev: string
}

/** A pool's identity as the system records it right now. */
export interface AhrPoolIdentity {
  pool: string
  /** UUIDs pinned for the pool in mdadm.conf. */
  pinned: Set<string>
  /** Live arrays the pool owns (pinned, or a PV of its VG). */
  arrays: OwnedMdArray[]
  /** Live `<pool>-r<N>`-named arrays that are NOT the pool's — reported, never touched. */
  foreign: NamedMdArray[]
  /** Every UUID that is the pool's: pinned ∪ owned-live ∪ the caller's extras. */
  uuids: Set<string>
  /** The VG's LVM UUID, or null when the VG is absent or the column unreadable. */
  vgUuid: string | null
  /** PV names (as LVM reports them) of the pool's VG — md bands AND cache slices. */
  pvNames: Set<string>
}

export interface PoolIdentityOptions {
  /** mdadm.conf override (else ANAS_MDADM_CONF / the Debian default). */
  mdadmConfPath?: string
  /**
   * UUIDs the CALLER created in this same job (a failed create's rollback runs
   * before anything is pinned) — the pool's by construction.
   */
  extraUuids?: Iterable<string>
  /** /proc/mdstat as the caller already read it this pass (one read, one view). */
  mdstatText?: string
  /**
   * Read the VG's UUID even when the pool is pinned. `vgs` is otherwise asked
   * only for an UNPINNED pool, whose ownership rests on its VG existing.
   */
  withVgUuid?: boolean
}

/** Read a pool's identity live: pins, owned/foreign arrays, VG UUID, VG PVs. */
export async function readAhrPoolIdentity(
  executor: CommandExecutor,
  pool: string,
  opts: PoolIdentityOptions = {},
): Promise<AhrPoolIdentity> {
  const conf = await mdadmConf.read(mdadmFile.resolvedPath({ explicit: opts.mdadmConfPath }))
  // An absent or unreadable conf reads as no pins here: that only makes
  // ownership STRICTER (a pool then has to be claimed by its VG), never loose.
  const pinned = pinnedUuids(conf.code === 'ok' ? conf.pins : [], pool)
  const named = (await readNamedMdArrays(executor, opts.mdstatText)).filter(a => a.pool === pool)
  const pvsRes = await executor.exec(PVS, PVS_ARGS)
  const pvNames = pvsRes.exitCode === 0 ? poolPvNames(parsePvsReport(pvsRes.stdout), pool) : new Set<string>()
  let vg: LvmVg | undefined
  if (pinned.size === 0 || opts.withVgUuid) {
    const vgsRes = await executor.exec(VGS, VGS_ARGS)
    vg = vgsRes.exitCode === 0 ? parseVgsReport(vgsRes.stdout).find(v => v.name === pool) : undefined
  }

  const extras = new Set(Array.from(opts.extraUuids ?? [], normalizeMdUuid))
  const arrays: OwnedMdArray[] = []
  const foreign: NamedMdArray[] = []
  for (const a of named) {
    const owned = isOwnedArray(a, pinned, pvNames, vg !== undefined) || (a.uuid !== null && extras.has(normalizeMdUuid(a.uuid)))
    if (owned)
      arrays.push({ ...a, dev: `/dev/${a.kernelName}` })
    else
      foreign.push(a)
  }
  const uuids = new Set([...pinned, ...extras])
  for (const a of arrays) {
    if (a.uuid !== null)
      uuids.add(normalizeMdUuid(a.uuid))
  }
  return { pool, pinned, arrays, foreign, uuids, vgUuid: vg?.uuid ?? null, pvNames }
}

/** Does this UUID belong to the pool? (null/absent never does.) */
export function ownsUuid(identity: Pick<AhrPoolIdentity, 'uuids'>, uuid: string | null | undefined): boolean {
  return uuid !== null && uuid !== undefined && identity.uuids.has(normalizeMdUuid(uuid))
}

/**
 * What one member's superblock says about its array — {@link examineMember}'s
 * answer, a discriminated union on `outcome` so a failed read cannot be
 * mistaken for null facts and `failure` only exists where it does (c3 review
 * G4). `failed` is a NON-ZERO exit — the command ran and could not show a
 * superblock (an absent one, or an unreadable device). A caller that KNOWS md
 * lists the device as a member (Bring online) reads `failed` as a read that
 * could not see (cr5.on H7).
 */
export type ExaminedMember
  = | {
    outcome: 'answered'
    /** The array UUID, lowercase canonical form. */
    uuid: string | null
    /** The superblock name (possibly homehost-prefixed). */
    name: string | null
    /** MD_LEVEL, e.g. "raid5". */
    level: string | null
    /** MD_DEVICES — the array's configured slot count, even while members are missing. */
    devices: number | null
    /** MD_EVENTS — the member's event count; null when the read did not carry it. */
    events: number | null
  }
  | {
    outcome: 'failed'
    /** The failed command's stderr and exit, for a caller's sentence. */
    failure: { stderr: string, exitCode: number }
  }

/**
 * The md identity INSIDE one partition (`mdadm --examine --export`): the array
 * UUID, superblock name, level, configured slot count and event count; nulls
 * when the partition carries no md superblock (or could not be read — the same
 * nulls). The level and count are what {@link bandRunNeed} needs (cr5.on A2;
 * capture n5 R0), the event count tells a STALE member from a present one (H6,
 * capture n7c/n7f), and this is the ONE examine call site.
 *
 * `outcome` tells "the command failed" from "it answered" WITHOUT matching
 * stderr: mdadm exits non-zero both for a partition with no superblock and for
 * an I/O error, so only the caller's own knowledge that md lists the device
 * as a member can say the failure is a read that could not see.
 */
export async function examineMember(executor: CommandExecutor, device: string): Promise<ExaminedMember> {
  const res = await executor.exec(MDADM, mdadmExamineExportArgs(device))
  if (res.exitCode !== 0)
    return { outcome: 'failed', failure: { stderr: res.stderr, exitCode: res.exitCode } }
  const parsed = parseMdadmDetailExport(res.stdout)
  return { outcome: 'answered', uuid: parsed.uuid ? normalizeMdUuid(parsed.uuid) : null, name: parsed.name, level: parsed.level, devices: parsed.devices, events: parsed.events }
}

/** What one member's `mdadm --examine <dev>` role read answered — {@link examineMemberRole}'s answer. */
export type ExaminedMemberRole
  = | { outcome: 'answered', role: MdadmMemberRole }
    | { outcome: 'failed', failure: { stderr: string, exitCode: number } }

/**
 * The role a member plays in its band (`Device Role :`), read from
 * `mdadm --examine <dev>` with no `--export` (cr5.on G1): a hot spare's export
 * is identical in shape to a data member's, so this plain-text line is the one
 * source of the fact. Its own call site, separate from {@link examineMember},
 * because most callers of the identity read need only the UUID.
 *
 * `outcome` tells "the command failed" from "it answered", the same way
 * {@link examineMember} does: only a caller that KNOWS md lists the device can
 * call a non-zero exit a read that could not see.
 */
export async function examineMemberRole(executor: CommandExecutor, device: string): Promise<ExaminedMemberRole> {
  const res = await executor.exec(MDADM, mdadmExamineArgs(device))
  if (res.exitCode !== 0)
    return { outcome: 'failed', failure: { stderr: res.stderr, exitCode: res.exitCode } }
  return { outcome: 'answered', role: parseMdadmMemberRole(res.stdout) }
}

/** What one partition is, relative to a pool. */
export type PartitionVerdict = 'ours' | 'foreign' | 'blank'

/**
 * Classify one partition: `ours` when its md superblock's UUID is the pool's,
 * `foreign` when it carries a superblock of any other array OR any other
 * content, `blank` when it carries nothing. `blank` is not ownership — a
 * destroy zeroes nothing on it.
 *
 * "Any other content" is the block layer's own low-level probe, `blkid -p`
 * (cr.57, review M3), the same read the ZFS partition gate makes: a partition
 * with no md superblock can still be a ZFS leaf (`TYPE="zfs_member"`, the
 * captured `zfs/blkid-p-zfs-member-partition.txt`), an LVM PV or a
 * filesystem, and reading it as `blank` let an AHR resume `mdadm --add` over a
 * ZFS leaf that had been cut into one of its halted slices. blkid's own exit
 * codes decide: 2 = nothing, 0 with only `PART_ENTRY_*` keys = a blank
 * partition (the captured `zfs/blkid-p-blank-partition.txt`), 0 with any other
 * key = content, 8 = more than one signature; any other exit is a probe that
 * failed, and fails CLOSED as `foreign` with the rest of this module.
 *
 * cr.64cr (review of cr.64c, possible 1): blkid's exit 2 is BOTH "nothing
 * found" and "could not open the device" — the second prints `blkid: error:
 * <device>: Permission denied` (the captured `ahr/blkid-p-permission-denied.
 * stderr.txt`) and exits 2 all the same. cr.64c's destroy dropped the udev
 * FSTYPE witness that used to stand beside it, so exit 2 WITH stderr now
 * reads as a probe that could not see — `foreign`, with
 * {@link classifyPartitionWithReason}'s sentence naming the read.
 *
 * cr.64b2-iii (K, cr.64cr residual): the two remaining ways the probe itself
 * fails now answer `foreign` too, never `blank` — `blank` zaps.
 *  - The executor THROWS (the binary could not be spawned, ENOENT): the
 *    probe never ran, so nothing was seen.
 *  - Exit 2 with NO output: on a PARTITION device this is not the captured
 *    blank shape — a readable blank slice answers exit 0 carrying its
 *    `PART_ENTRY_*` keys (`zfs/blkid-p-blank-partition.txt`). Silence means
 *    blkid could not read the device at all: util-linux 2.41 exits 2
 *    silently for a path that is GONE, so a slice that vanished between the
 *    listing and this probe (the cr.64cr note's "pool-labelled slice on a
 *    vanished device") reads `foreign` and keeps the table instead of being
 *    zapped on the listing's word alone.
 * Exit 0 with no content keys stays `blank` — that is the captured shape.
 */
export async function classifyPartition(
  executor: CommandExecutor,
  identity: Pick<AhrPoolIdentity, 'uuids'>,
  device: string,
): Promise<PartitionVerdict> {
  return (await classifyPartitionWithReason(executor, identity, device)).verdict
}

/**
 * {@link classifyPartition} with the sentence behind a `foreign` that came
 * from a READ that could not see (blkid could not open the device, or failed
 * outright) rather than from content found — null for every other verdict.
 * A caller that reports the partitions it leaves alone can say why.
 */
export async function classifyPartitionWithReason(
  executor: CommandExecutor,
  identity: Pick<AhrPoolIdentity, 'uuids'>,
  device: string,
): Promise<{ verdict: PartitionVerdict, reason: string | null }> {
  const examined = await examineMember(executor, device)
  const uuid = examined.outcome === 'answered' ? examined.uuid : null
  if (uuid !== null)
    return { verdict: ownsUuid(identity, uuid) ? 'ours' : 'foreign', reason: null }
  let sig: ExecResult
  try {
    sig = await executor.exec(BLKID, ['-p', device])
  }
  catch (err) {
    // cr.64b2-iii (K): the probe never RAN (spawn failed — the binary is
    // gone, the fork failed). A read that never happened cannot call a
    // partition blank; blank zaps.
    const why = err instanceof Error ? err.message : String(err)
    return { verdict: 'foreign', reason: `${device} could not be probed by blkid -p (the probe could not run: ${why}) — a partition whose content cannot be read is not judged blank` }
  }
  const said = sig.stderr.trim().split('\n')[0] ?? ''
  if (sig.exitCode === BLKID_NOTHING) {
    if (said === '') {
      // cr.64b2-iii (K): silence on a partition device is not the captured
      // blank shape (that is exit 0 with PART_ENTRY_* keys) — it is blkid
      // failing to read the device at all, the util-linux 2.41 shape for a
      // path that vanished since the listing. Fail closed.
      return { verdict: 'foreign', reason: `${device} answered blkid -p with nothing at all (exit 2, no output) — a partition that shows no entry and no signature is a device that could not be read, not a blank slice` }
    }
    return { verdict: 'foreign', reason: `${device} could not be read by blkid -p (${said}) — a partition whose content cannot be read is not judged blank` }
  }
  if (sig.exitCode === BLKID_FOUND)
    return { verdict: blkidContentSignatures(sig.stdout).length === 0 ? 'blank' : 'foreign', reason: null }
  if (sig.exitCode === BLKID_AMBIVALENT)
    return { verdict: 'foreign', reason: null }
  return { verdict: 'foreign', reason: `${device} could not be probed by blkid -p (exit ${sig.exitCode}${said ? `: ${said}` : ''}) — a partition whose content cannot be read is not judged blank` }
}

/** The member-label shape with its pool prefix captured; {@link matchPartitionLabel} confirms it. */
const MEMBER_LABEL_POOL_RE = /^(.+)-d\d+-b\d+$/

/**
 * Whose AHR slice does this GPT partition label name, if any — the question
 * a door that is NOT an AHR verb asks, holding a label and no pool name (the
 * ZFS partition gate, cr.57 / review M3). A member label `<pool>-d<n>-b<band>`
 * ({@link matchPartitionLabel}) or a cache label `<pool>-cache<n>`
 * ({@link poolOfCacheLabel}), and only when the prefix is a name an AHR pool
 * can carry (`PoolName`) — ZFS's own whole-disk label (`zfs-<hex>`) and any
 * label AHR could never have written are null.
 */
export function ahrSliceLabelOwner(label: string): { pool: string, kind: 'member' | 'cache' } | null {
  const cachePool = poolOfCacheLabel(label)
  if (cachePool !== null && PoolName.safeParse(cachePool).success)
    return { pool: cachePool, kind: 'cache' }
  const m = label.match(MEMBER_LABEL_POOL_RE)
  if (m && matchPartitionLabel(m[1], label) !== null && PoolName.safeParse(m[1]).success)
    return { pool: m[1], kind: 'member' }
  return null
}

// ---- Retiring a disk: may its GPT go? (destroy's rule, cr.57 / review L13) --

/**
 * One partition of a disk a verb is about to give back, judged by destroy's
 * per-partition ownership rule (ahr-destroy.ts `zappable`): `ours` when the md
 * superblock inside it is the pool's, `blank-ours` when it is empty
 * ({@link classifyPartition} `blank` — no superblock and nothing `blkid -p`
 * finds) and carries one of the pool's own member or cache labels, `foreign`
 * otherwise — another array's superblock, any other content, an unlabelled
 * or foreign-labelled empty slice, a probe that failed.
 */
export type RetireVerdict = 'ours' | 'blank-ours' | 'foreign'

/** {@link RetireVerdict} of one partition of a disk the pool is giving back. */
export async function classifyRetiredPartition(
  executor: CommandExecutor,
  identity: Pick<AhrPoolIdentity, 'uuids'>,
  pool: string,
  device: string,
  partlabel: string | null,
): Promise<RetireVerdict> {
  return (await classifyRetiredPartitionWithReason(executor, identity, pool, device, partlabel)).verdict
}

/**
 * {@link classifyRetiredPartition} carrying {@link classifyPartitionWithReason}'s
 * sentence when the verdict is a `foreign` that came from a read that could
 * not see (cr.64b2-iii K) — a retire that keeps the table can say WHY the
 * slice was not judged blank, not just name its path.
 */
export async function classifyRetiredPartitionWithReason(
  executor: CommandExecutor,
  identity: Pick<AhrPoolIdentity, 'uuids'>,
  pool: string,
  device: string,
  partlabel: string | null,
): Promise<{ verdict: RetireVerdict, reason: string | null }> {
  const { verdict, reason } = await classifyPartitionWithReason(executor, identity, device)
  if (verdict === 'ours')
    return { verdict: 'ours', reason: null }
  const labelled = partlabel !== null && (matchPartitionLabel(pool, partlabel) !== null || matchCachePartitionLabel(pool, partlabel) !== null)
  return verdict === 'blank' && labelled ? { verdict: 'blank-ours', reason: null } : { verdict: 'foreign', reason }
}

/**
 * May the whole GPT go? Only when EVERY partition on the disk is the pool's
 * (destroy's rule): one that is not keeps the table, so a ZFS leaf the
 * operator cut in a member disk's free tail (nf.1 made that a legal ZFS
 * device) survives a Replace or a spare removal. A disk with no partition
 * read is not zapped either — there is nothing on it that is provably ours.
 */
export function mayZapRetiredDisk(verdicts: readonly RetireVerdict[]): boolean {
  return verdicts.length > 0 && verdicts.every(v => v !== 'foreign')
}

/**
 * The sentence a retire says when it keeps a disk's partition table
 * (destroy's wording, with the partitions). cr.64b2-iii (J): the EMPTY list
 * is its own case — the retire reaches the kept branch with no foreign
 * partition only when the disk's tree named no partitions at all, and the
 * named-list wording printed `()` and claimed slices were cleared when
 * nothing was.
 */
export function retiredDiskKeptSentence(diskId: string, foreign: readonly string[]): string {
  return foreign.length === 0
    ? `Leaving the partition table on ${diskId} — no partition on it is provably this pool's, so nothing was cleared and the table stays`
    : `Leaving the partition table on ${diskId} — it carries partitions that are not this pool's (${foreign.join(', ')}); only the pool's own slices were cleared`
}

// ---- The LVM gates: is the VG the pool's, ON THE DISKS? (H6, cr.22) --------

/** The lsblk partition view the LVM gates read (kernel name → GPT label). */
export interface VgGatePartition {
  partlabel: string | null
}

/** The evidence the LVM gates check a VG's PVs against. */
export interface RequireOwnedVgPvsOptions {
  /**
   * The pool's OWNED live md arrays — `readAhrPoolIdentity().arrays` (or a
   * topology read's `pool.arrays`), the ident.3 machinery ({@link
   * isOwnedArray}: pinned UUID, a PV of the pool's VG, or an adopted unpinned
   * array). A PV named after one of these (kernel path when known, or
   * `/dev/md/<pool>-r<N>`) is a pool band.
   */
  arrays: Array<{ pool: string, band: number, kernelName?: string }>
  /**
   * The lsblk partition index (kernel name → label), for recognizing a named,
   * non-md PV of the VG as this pool's CACHE slice (ahrcache.1: a
   * `<pool>-cache<n>` GPT label). Absent/empty when no tree was read: a
   * non-md PV is then never provably a cache slice, and reads FOREIGN (fail
   * closed).
   */
  partsByKernel?: ReadonlyMap<string, VgGatePartition>
}

/** What one live read says about the PVs of the VG named like the pool. */
export interface VgPvAssessment {
  /** The VG as `vgs` lists it, or undefined when the node has no VG of that name. */
  vg: LvmVg | undefined
  /** NAMED PVs of the VG that are provably the pool's (an owned band array or its labelled cache slice). */
  owned: string[]
  /** NAMED PVs of the VG that are not provably the pool's. */
  foreign: string[]
  /** `[unknown]` rows — PVs the VG's metadata records whose device is gone. */
  missing: number
  /** Every `pvs` row of the VG, `[unknown]` included. */
  rows: number
}

/**
 * Is NAMED `pvName` (never `[unknown]` — the caller splits those out) a device
 * of `pool`'s?
 */
function ownedNamedVgPv(pool: string, pvName: string, opts: RequireOwnedVgPvsOptions): boolean {
  if (isMdPvName(pvName)) {
    // A band array — owned by the SAME identity the ident.3 machinery decided
    // is the pool's (pinned UUID, a PV of its VG, or an adopted unpinned array).
    return opts.arrays.some(a =>
      (a.kernelName !== undefined && pvName === `/dev/${a.kernelName}`) || pvName === `/dev/md/${a.pool}-r${a.band}`)
  }
  // A named non-md PV is the pool's ONLY on one of its cache slices
  // (ahrcache.1): a `<pool>-cache<n>` GPT label. Without a readable label it
  // is someone else's — fail closed.
  const kernel = pvName.startsWith('/dev/') ? pvName.slice('/dev/'.length) : pvName
  const label = opts.partsByKernel?.get(kernel)?.partlabel ?? null
  return label !== null && matchCachePartitionLabel(pool, label) !== null
}

/**
 * Sort the VG's `pvs` rows into owned / foreign / missing — pure, so the
 * captures can drive it directly.
 */
export function assessVgPvs(pool: string, pvs: LvmPv[], vgs: LvmVg[], opts: RequireOwnedVgPvsOptions): VgPvAssessment {
  const vg = vgs.find(v => v.name === pool)
  const inVg = pvs.filter(pv => pv.vgName === pool)
  const owned: string[] = []
  const foreign: string[] = []
  let missing = 0
  for (const pv of inVg) {
    if (pv.name === UNKNOWN_PV_NAME)
      missing++
    else if (ownedNamedVgPv(pool, pv.name, opts))
      owned.push(pv.name)
    else
      foreign.push(pv.name)
  }
  return { vg, owned, foreign, missing, rows: inVg.length }
}

/** The first line of a command's stderr, for a refusal message. */
function firstLine(stderr: string): string {
  return stderr.trim().split('\n')[0] || '(no stderr)'
}

/**
 * Read `pvs` + `vgs` and decide whether the VG named `pool` is PROVABLY this
 * pool's — the part both gates share. Throws (fail closed) on:
 *
 *  - an unreadable `pvs` or `vgs`;
 *  - a VG `vgs` lists whose PVs `pvs` does not account for (cr.22 finding 2):
 *    ZERO rows, or fewer rows than the VG's own `pv_count`, means some PV of
 *    the VG went unreported, and the gate cannot vouch for a PV it was not
 *    shown;
 *  - a VG with NO named PV that is provably the pool's (cr.22 finding 1). An
 *    `[unknown]` row is the VG's own metadata saying "a member of mine is
 *    missing" — it is the POOL's missing device only when the VG is the
 *    pool's, and the only proof of that is a named PV of the VG that IS the
 *    pool's: a band array the ident.3 machinery owns, or its labelled cache
 *    slice — a device carrying this VG's metadata on the pool's own disk. A
 *    VG of nothing but `[unknown]` rows proves nothing: it is exactly what a
 *    foreign VG with dead devices looks like beside a hand-built `<vg>-r1`.
 *    (Real LVM lists a VG only through a PV it can read, so a listed VG has a
 *    named row; an all-`[unknown]` answer is a contradiction the gate refuses
 *    rather than interprets.)
 *
 * No VG of that name on the node returns an assessment with `vg` undefined:
 * there is then no LV, VG or PV of it for any LVM verb to reach.
 */
async function readVgPvAssessment(
  executor: CommandExecutor,
  pool: string,
  opts: RequireOwnedVgPvsOptions,
  verb: string,
  /** The teardown gate: a named PV that is not the pool's refuses outright. */
  refuseForeign: boolean,
): Promise<VgPvAssessment> {
  const pvsRes = await executor.exec(PVS, PVS_ARGS)
  if (pvsRes.exitCode !== 0) {
    throw new Error(
      `cannot read LVM physical volumes (pvs: ${firstLine(pvsRes.stderr)}) — refusing any ${verb} of volume group '${pool}': its PVs cannot be proven to be this pool's`,
    )
  }
  const vgsRes = await executor.exec(VGS, VGS_ARGS)
  if (vgsRes.exitCode !== 0) {
    throw new Error(
      `cannot read LVM volume groups (vgs: ${firstLine(vgsRes.stderr)}) — refusing any ${verb} of volume group '${pool}': it cannot be proven to be this pool's`,
    )
  }
  const a = assessVgPvs(pool, parsePvsReport(pvsRes.stdout), parseVgsReport(vgsRes.stdout), opts)
  if (!a.vg)
    return a
  // `pv_count` is a default `vgs` column; 0 means the report did not carry it
  // (a VG always has at least one PV), and then only the zero-row test applies.
  if (a.rows === 0 || (a.vg.pvCount > 0 && a.rows < a.vg.pvCount)) {
    const recorded = a.vg.pvCount > 0 ? `records ${a.vg.pvCount} physical volume${a.vg.pvCount === 1 ? '' : 's'}` : 'is listed by vgs'
    throw new Error(
      `volume group '${pool}' ${recorded} but pvs reported ${a.rows === 0 ? 'none' : `only ${a.rows}`} — `
      + `refusing any ${verb}: a physical volume that was not shown cannot be proven to be this pool's`,
    )
  }
  if (refuseForeign && a.foreign.length > 0) {
    throw new Error(
      `volume group '${pool}' contains physical volume${a.foreign.length === 1 ? '' : 's'} ${a.foreign.join(', ')} — `
      + `not this pool's arrays or cache slices. Refusing any LVM or md teardown: ANAS only removes a volume group whose every PV is its own`,
    )
  }
  if (a.owned.length === 0) {
    const shown = [...a.foreign, ...(a.missing > 0 ? [`${a.missing} missing device${a.missing === 1 ? '' : 's'} (${UNKNOWN_PV_NAME})`] : [])]
    throw new Error(
      `volume group '${pool}' has no physical volume that is this pool's own array or cache slice (it shows ${shown.join(', ')}) — `
      + `refusing any ${verb}: a missing device counts as the pool's only when the same volume group shows at least one of the pool's own devices`,
    )
  }
  return a
}

/**
 * THE gate every LVM teardown must pass before it may run (code review H6,
 * cr.22). Destroy's `lvconvert --uncache`, `lvremove`, `vgreduce
 * --removemissing`, `vgremove` and `pvremove` against the VG named `pool` — an
 * AHR pool's name IS its VG name — may act
 * only when the VG is PROVABLY this pool's and EVERY PV of it is either:
 *
 *  - a NAMED device the pool owns: a band array the ident.3 machinery owns
 *    (pinned, a PV of the VG, an adopted unpinned array) or its own cache
 *    slice (ahrcache.1: a named non-md PV on a `<pool>-cache<n>` labelled
 *    partition) — and at least one such named PV must be present; or
 *  - an `[unknown]` PV — a device the VG's metadata records that is gone now —
 *    admitted ONLY under that anchor ({@link readVgPvAssessment}): the named
 *    owned PV carries the VG's metadata on the pool's own disk, so the VG is
 *    the pool's, and its missing members are the pool's missing devices.
 *
 * Anything else — PVE's root `pve` VG (with named PVs or with every PV
 * missing), a same-named pool moved in from another node, an operator's
 * hand-added PV, a PV `pvs` did not report — REFUSES the whole teardown by
 * throwing, naming the VG and what it found. FAIL CLOSED: an unreadable
 * `pvs`/`vgs` is a refusal, never an admission — and because destroy tears
 * top-down (LVM before md), the md-layer teardown that follows never runs.
 *
 * Why the anchor and not the pin: an mdadm.conf ARRAY line is no proof the
 * array is ANAS's (`mdadm --detail --scan >> mdadm.conf` writes the same line
 * for a hand-built `pve-r1`), and a pinned array that is not a PV of the VG
 * says nothing about the VG at all.
 *
 * Stateless (Principle 11): the evidence is read live from the system — lvm's
 * PV/VG reports and the GPT labels on the disks. Nothing new is stored.
 *
 * Returns the assessment so the teardown acts on exactly what was proven:
 * `pvremove` names only the owned PVs, never `[unknown]` (cr.22 finding 4).
 * The cache verbs, which change the VG without removing it, use the weaker
 * {@link requirePoolVg}.
 */
export async function requireOwnedVgPvs(
  executor: CommandExecutor,
  pool: string,
  opts: RequireOwnedVgPvsOptions,
): Promise<VgPvAssessment> {
  return readVgPvAssessment(executor, pool, opts, 'LVM teardown', true)
}

/**
 * The gate for the cache verbs (cr.22 finding 3): `lvconvert --uncache`, the
 * orphan `lvremove -f <pool>/<pool>-cache` and `vgreduce` change the VG named
 * `pool` without removing it, so they need the VG to be PROVABLY the pool's —
 * the anchor {@link requireOwnedVgPvs} requires (a named PV that is an owned
 * band array or the pool's labelled cache slice; every PV reported) — but NOT
 * that every PV is the pool's: a PV an operator added to the pool's VG by hand
 * is left where it is (detach ejects only the pool's own slices), and refusing
 * over it would leave a dead cache in front of the pool. Whether an
 * `[unknown]` PV may be dropped is decided later, by `dropMissingCachePv`'s
 * band guard. Throws (fail closed) exactly as the teardown gate does.
 */
export async function requirePoolVg(
  executor: CommandExecutor,
  pool: string,
  opts: RequireOwnedVgPvsOptions,
): Promise<VgPvAssessment> {
  return readVgPvAssessment(executor, pool, opts, 'cache change', false)
}

// ---- Create: is the name free? --------------------------------------------

/** Every GPT partition label in an `lsblk -J` tree (any depth). */
function collectPartLabels(json: string): string[] {
  let root: { blockdevices?: LabelNode[] }
  try {
    root = JSON.parse(json)
  }
  catch {
    return []
  }
  const out: string[] = []
  const walk = (node: LabelNode): void => {
    if (typeof node.partlabel === 'string' && node.partlabel !== '')
      out.push(node.partlabel)
    for (const child of node.children ?? [])
      walk(child)
  }
  for (const node of root.blockdevices ?? [])
    walk(node)
  return out
}

interface LabelNode {
  partlabel?: string | null
  children?: LabelNode[]
}

/**
 * Why `name` cannot be given to a NEW pool, or an empty list when it is free
 * (identity audit #4: create did not refuse an occupied name). A name is
 * occupied when the node already has, under it:
 *
 *  - a live md array named `<name>-r<N>` — ours or anyone's;
 *  - an ARRAY pin for `/dev/md/<name>-r<N>` in mdadm.conf;
 *  - a partition labelled `<name>-d<n>-b<band>` or `<name>-cache<n>`;
 *  - an LVM volume group named `<name>` (code review H6) — the pool name
 *    BECOMES its VG name, and `vgcreate` runs only after the disks are wiped.
 *
 * Any one of them would make the new pool's identity ambiguous from its first
 * minute — exactly the merge every other check in this module exists to stop.
 *
 * FAIL-CLOSED per source (code review H6): an unreadable read cannot confirm
 * the name free, and a create that proceeds on guesswork could wipe disks
 * under a name an array, pin, label or volume group already carries. Each
 * source is answered with a reason the callers surface verbatim in their 409/
 * pre-wipe refusal.
 */
export async function ahrNameOccupancy(
  executor: CommandExecutor,
  name: string,
  opts: { mdadmConfPath?: string } = {},
): Promise<string[]> {
  const reasons: string[] = []
  // The ONE mdstat read (ahr.r1). This door answers EVERY failed read with
  // its own fail-closed reason (H6): the ABSENT file the owner reports as
  // null, and a read that could not see it as a throw — either way the
  // create must not proceed on guesswork.
  let mdstatText: string | null = null
  try {
    mdstatText = await readMdstat(executor)
  }
  catch (err) {
    if (!(err instanceof AhrTopologyUnreadableError))
      throw err
  }
  if (mdstatText === null) {
    reasons.push('cannot read /proc/mdstat — the name cannot be confirmed free')
  }
  else {
    // cr.63 (L15): an array whose superblock could not be read may carry the
    // name — the name cannot be confirmed free (fail closed per source).
    let named: NamedMdArray[] | null = null
    try {
      named = await readNamedMdArrays(executor, mdstatText)
    }
    catch (err) {
      if (!(err instanceof AhrTopologyUnreadableError))
        throw err
      reasons.push(`${err.message} — the name cannot be confirmed free`)
    }
    const arrays = (named ?? []).filter(a => a.pool === name)
    if (arrays.length > 0) {
      const list = arrays.map(a => `${a.pool}-r${a.band} (/dev/${a.kernelName})`).join(', ')
      reasons.push(`md array${arrays.length === 1 ? '' : 's'} ${list} already ${arrays.length === 1 ? 'uses' : 'use'} the name`)
    }
  }
  // An ABSENT conf is no pins (a fresh node); a real read failure refuses.
  const confRead = await mdadmConf.read(mdadmFile.resolvedPath({ explicit: opts.mdadmConfPath }))
  if (confRead.code === 'unreadable') {
    reasons.push('mdadm.conf is not readable — the name cannot be confirmed free')
  }
  else if (confRead.code === 'ok' && pinnedUuids(confRead.pins, name).size > 0) {
    reasons.push(`mdadm.conf already pins arrays named '${name}-r<N>'`)
  }
  const lsblk = await executor.exec(LSBLK, LSBLK_LABEL_ARGS)
  if (lsblk.exitCode === 0) {
    const labels = collectPartLabels(lsblk.stdout)
      .filter(l => matchPartitionLabel(name, l) !== null || matchCachePartitionLabel(name, l) !== null)
    if (labels.length > 0)
      reasons.push(`partition${labels.length === 1 ? '' : 's'} labelled ${[...new Set(labels)].join(', ')} already carry the name`)
  }
  else {
    reasons.push('cannot read the partition labels (lsblk failed) — the name cannot be confirmed free')
  }
  const vgsRes = await executor.exec(VGS, VGS_ARGS)
  if (vgsRes.exitCode !== 0) {
    reasons.push('LVM volume groups could not be read (vgs failed) — the name cannot be confirmed free')
  }
  else if (parseVgsReport(vgsRes.stdout).some(v => v.name === name)) {
    reasons.push(`an LVM volume group named '${name}' already exists`)
  }
  return reasons
}

// ---- The expansion intent: whose is it? -----------------------------------

/** The identity an intent records when it is written (story ident.3). */
export function poolIntentIdentity(pool: Pick<AhrPool, 'arrays' | 'vg'>): Pick<AhrExpansionIntent, 'arrayUuids' | 'vgUuid'> {
  const arrayUuids = pool.arrays.map(a => canonicalMdUuid(a.uuid)).filter((u): u is string => u !== null)
  return {
    ...(arrayUuids.length > 0 ? { arrayUuids } : {}),
    ...(pool.vg.uuid ? { vgUuid: pool.vg.uuid } : {}),
  }
}

/**
 * Is `intent` an earlier pool's? True when the identity it recorded cannot be
 * this pool's: a different VG UUID, or array UUIDs none of which the pool
 * knows. An intent written before ident.3 records nothing and is never stale
 * by this test (there is nothing to compare); neither is one compared against
 * a pool whose identity could not be read.
 */
export function isIntentStale(
  intent: Pick<AhrExpansionIntent, 'arrayUuids' | 'vgUuid'>,
  known: { uuids: Iterable<string>, vgUuid: string | null | undefined },
): boolean {
  if (intent.vgUuid && known.vgUuid && intent.vgUuid !== known.vgUuid)
    return true
  const recorded = (intent.arrayUuids ?? []).map(normalizeMdUuid)
  const live = new Set(Array.from(known.uuids, normalizeMdUuid))
  if (recorded.length === 0 || live.size === 0)
    return false
  return !recorded.some(u => live.has(u))
}

/** {@link isIntentStale} against a topology read of the pool. */
export function isIntentStaleForPool(intent: Pick<AhrExpansionIntent, 'arrayUuids' | 'vgUuid'>, pool: Pick<AhrPool, 'arrays' | 'vg'>): boolean {
  return isIntentStale(intent, {
    uuids: pool.arrays.map(a => a.uuid).filter((u): u is string => typeof u === 'string'),
    vgUuid: pool.vg.uuid,
  })
}
