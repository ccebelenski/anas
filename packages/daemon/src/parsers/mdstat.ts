/**
 * Parser for `/proc/mdstat` (Epic 11 + AHR).
 *
 * /proc/mdstat is the ONLY source for live md sync/reshape progress — percent,
 * speed, and finish ETA have no structured alternative (ground truth GT-13:
 * this text format is the sanctioned exception to the structured-output rule).
 * Everything identity-shaped that mdstat also shows (level, member roles) is
 * cross-checked against `mdadm --detail --export` by the topology layer;
 * kernel `mdNNN` names are transient handles for the current snapshot only,
 * never stored identities (GT-2).
 *
 * Shapes proven in the stage-0 fixtures (fixtures/ahr/mdstat-*.txt):
 *  - active arrays with and without a sync line (recovery/reshape captured live)
 *  - member flags: `(F)` faulty, `(S)` spare, `(R)` replacement target
 *  - the tab-indented `resync=DELAYED` marker (queued behind another sync)
 *  - `[n/m] [UU_]` raid-devices/active counts + per-slot status string
 *  - inactive all-spares arrays (the GT-8 post-power-loss state)
 *  - `(auto-read-only)` — the NORMAL post-assembly state, not a fault (GT-9)
 */

/** /proc path — read via the executor (`cat`) so mock/dev mode can fixture it. */
export const MDSTAT_PATH = '/proc/mdstat'

/** Args for `/usr/bin/cat` to read mdstat through the CommandExecutor. */
export const MDSTAT_CAT_ARGS = [MDSTAT_PATH]

/**
 * What the sync thread reports it is doing (mdstat's own verb — note
 *  `recovery`, which the shared AhrSyncAction schema spells `recover`).
 */
export type MdstatSyncAction = 'resync' | 'recovery' | 'reshape' | 'check'

/** One member device of an array as mdstat lists it. */
export interface MdstatMember {
  /** Kernel device name, e.g. "sdc1". Transient — join to by-id upstream. */
  device: string
  /** md device number (the `[N]` suffix — NOT the raid slot). */
  number: number
  /** `(F)` — faulted out of the array. */
  faulty: boolean
  /** `(S)` — spare (also every member of an inactive array, GT-8). */
  spare: boolean
  /** `(R)` — replacement target of an in-flight `mdadm --replace`. */
  replacement: boolean
}

/** The progress line of a running sync/recovery/reshape/check. */
export interface MdstatSync {
  action: MdstatSyncAction
  /** Percent complete (0–100). */
  percent: number
  /** Blocks done / total from the `(done/total)` pair, when present. */
  doneBlocks: number | null
  totalBlocks: number | null
  /** `finish=X.Ymin` — estimated minutes remaining. */
  finishMinutes: number | null
  /** `speed=NK/sec` — KiB per second. */
  speedKibPerSec: number | null
}

/** One md array block from /proc/mdstat. */
export interface MdstatArray {
  /** Kernel name, e.g. "md127" — a transient handle, never an identity (GT-2). */
  kernelName: string
  /** false = `inactive` (GT-8: udev's conservative degraded-reshape assembly). */
  active: boolean
  /**
   * The kernel's own word for an array that has lost more members than its
   * level can run without: `mdNNN : broken raid5 ...` (captured 2026-11-28,
   * kernel 7.0). A broken array is STARTED (`active` stays true): its
   * personality, members and counts print as usual, and after members are
   * re-added every slot can read `U` while the word stays — so this flag, never
   * the slot string, is the evidence.
   */
  broken: boolean
  /** `(read-only)` or `(auto-read-only)` marker present. */
  readOnly: boolean
  /** Specifically `(auto-read-only)` — normal until first write (GT-9). */
  autoReadOnly: boolean
  /** Personality, e.g. "raid5". null for inactive arrays (kernel omits it). */
  personality: string | null
  members: MdstatMember[]
  /** Size in 1 KiB blocks from the status line. */
  blocks: number | null
  /** `[n/m]` — n: configured raid devices. */
  raidDevices: number | null
  /** `[n/m]` — m: currently active devices (m < n ⇒ degraded). */
  activeDevices: number | null
  /** Per-slot status string, e.g. "UU_" (underscore = missing/failed slot). */
  statusFlags: string | null
  /** Present while a sync thread runs on this array. */
  sync: MdstatSync | null
  /** `resync=DELAYED` — queued behind another array's sync. */
  syncDelayed: boolean
  /** `resync=PENDING` — waiting (e.g. read-only array). */
  syncPending: boolean
}

/** `mdNNN : active|inactive|broken [(...)] ...` header. */
const HEADER_RE = /^(md\d+)\s*:\s*(active|inactive|broken)\b(.*)$/

/** Any array header, known word or not. */
const UNKNOWN_HEADER_RE = /^md\d+\s*:/

/** `sdc1[1]`, `sdb1[0](F)`, `sdg1[7](R)` — device + number + flag list. */
const MEMBER_RE = /^([^\s[]+)\[(\d+)\]((?:\([A-Z]\))*)$/

/** `2089984 blocks super 1.2 ... [3/2] [UU_]` (bracket groups optional). */
const BLOCKS_RE = /^(\d+)\s+blocks\b/
const COUNTS_RE = /\[(\d+)\/(\d+)\]\s+\[([U_]+)\]\s*$/

/** `[>....................]  recovery =  1.9% (20472/1044992) finish=0.8min speed=20472K/sec` */
const SYNC_RE = /\[[=>.]+\]\s+(resync|recovery|reshape|check)\s*=\s*([\d.]+)%(?:\s+\((\d+)\/(\d+)\))?(?:\s+finish=([\d.]+)min)?(?:\s+speed=(\d+)K\/sec)?/

const WHITESPACE_RE = /\s+/

/**
 * Parse /proc/mdstat into one record per array. Total and fail-safe: lines it
 * does not recognize (Personalities, bitmap, unused devices, future drift) are
 * skipped; malformed input yields an empty list rather than throwing.
 */
export function parseMdstat(text: string): MdstatArray[] {
  const arrays: MdstatArray[] = []
  let current: MdstatArray | null = null

  for (const rawLine of text.split('\n')) {
    const header = rawLine.match(HEADER_RE)
    if (header) {
      current = {
        kernelName: header[1],
        active: header[2] !== 'inactive',
        broken: header[2] === 'broken',
        readOnly: false,
        autoReadOnly: false,
        personality: null,
        members: [],
        blocks: null,
        raidDevices: null,
        activeDevices: null,
        statusFlags: null,
        sync: null,
        syncDelayed: false,
        syncPending: false,
      }
      arrays.push(current)
      // Rest of the header: optional (read-only)/(auto-read-only), optional
      // personality (inactive arrays have none), then member tokens.
      for (const token of header[3].trim().split(WHITESPACE_RE).filter(t => t.length > 0)) {
        if (token === '(auto-read-only)') {
          current.readOnly = true
          current.autoReadOnly = true
          continue
        }
        if (token === '(read-only)') {
          current.readOnly = true
          continue
        }
        const member = token.match(MEMBER_RE)
        if (member) {
          const flags = member[3]
          current.members.push({
            device: member[1],
            number: Number.parseInt(member[2], 10),
            faulty: flags.includes('(F)'),
            spare: flags.includes('(S)'),
            replacement: flags.includes('(R)'),
          })
        }
        else if (current.personality === null && current.members.length === 0) {
          current.personality = token
        }
      }
      continue
    }
    // A `mdNNN :` line this rule does not know (a future kernel word) starts
    // an array that is NOT read: its lines must never land on the array before
    // it (a broken array's `[3/1]` once overwrote its neighbour's counts).
    if (UNKNOWN_HEADER_RE.test(rawLine)) {
      current = null
      continue
    }

    if (!current)
      continue
    const line = rawLine.trim()
    if (line.length === 0)
      continue

    const blocks = line.match(BLOCKS_RE)
    if (blocks) {
      current.blocks = Number.parseInt(blocks[1], 10)
      const counts = line.match(COUNTS_RE)
      if (counts) {
        current.raidDevices = Number.parseInt(counts[1], 10)
        current.activeDevices = Number.parseInt(counts[2], 10)
        current.statusFlags = counts[3]
      }
      continue
    }

    const sync = line.match(SYNC_RE)
    if (sync) {
      current.sync = {
        action: sync[1] as MdstatSyncAction,
        percent: Number.parseFloat(sync[2]),
        doneBlocks: sync[3] ? Number.parseInt(sync[3], 10) : null,
        totalBlocks: sync[4] ? Number.parseInt(sync[4], 10) : null,
        finishMinutes: sync[5] ? Number.parseFloat(sync[5]) : null,
        speedKibPerSec: sync[6] ? Number.parseInt(sync[6], 10) : null,
      }
      continue
    }

    if (line.startsWith('resync=DELAYED'))
      current.syncDelayed = true
    else if (line.startsWith('resync=PENDING'))
      current.syncPending = true
  }

  return arrays
}

/** Members a level keeps running without, from mdstat's personality; null = not a level this rule knows. */
function lossTolerance(md: MdstatArray): number | null {
  switch (md.personality) {
    case 'raid1': return md.raidDevices === null ? null : md.raidDevices - 1
    case 'raid4':
    case 'raid5': return 1
    case 'raid6': return 2
    default: return null
  }
}

/**
 * Can this array NOT rebuild a member — has it lost more than its level can
 * run without? THE one answer (cr5 C1): the kernel's own `broken` word, or
 * fewer slots in sync than the level needs. Ground truth 2026-11-28: a member
 * added or re-added to such an array is accepted by mdadm (exit 0) and is not
 * rebuilt; md records what it cannot rebuild as bad blocks. An array whose
 * counts or level this cannot read answers false: never a failure verdict
 * manufactured from evidence it does not have.
 */
export function mdCannotRebuild(md: MdstatArray): boolean {
  if (md.broken)
    return true
  const tolerance = lossTolerance(md)
  if (tolerance === null || md.raidDevices === null || md.activeDevices === null)
    return false
  return md.raidDevices - md.activeDevices > tolerance
}

/**
 * Is `device` a member md holds in sync, as far as /proc/mdstat can prove it
 * (cr5.rp)? mdstat prints NO flag on a member that holds a slot while md is
 * still rebuilding it (captured 2026-11-30: `dm-3[3]` during a rebuild, sysfs
 * `spare`), so the flags alone never say "in sync": the member is listed
 * without `(F)`, `(S)` or `(R)` and every slot is in sync (`[n/n]`; a member
 * md is rebuilding leaves its slot out of the count, and one it copies onto
 * in a replace is `(R)`). A sync line does not change it: a `check` over a
 * whole band is not a rebuild of a member. Counts it cannot read answer false.
 */
export function mdMemberInSync(md: MdstatArray, device: string): boolean {
  const member = md.members.find(m => m.device === device)
  if (!member || member.faulty || member.spare || member.replacement)
    return false
  return md.raidDevices !== null && md.activeDevices !== null && md.activeDevices === md.raidDevices
}

/**
 * Does mdstat show that a member was being rebuilt on this failed array, or
 * was added to it since? (Reviews 2 and 3.) The proven hand recovery holds
 * only while nothing was added: after an add md "recovers" without sources,
 * records bad blocks, and the added member carries the array's CURRENT event
 * count — "highest event count" would pick it. Evidence, any one (case J and
 * the shapes derived from it): a sync line on an array that cannot rebuild; a
 * member listed without `(F)` beyond the slots in sync (a spare counts: md
 * rebuilds onto a spare at once); a `broken` array whose counts are back
 * within what the level tolerates (a member was marked in sync after the
 * failure). FAIL CLOSED: counts this cannot read answer true, so a read that
 * could not see never offers the recovery. It CANNOT see every case (a member
 * added and lost again leaves no trace here), which is why the advisory states
 * the condition in words as well.
 */
export function mdMemberAddedOrRebuilding(md: MdstatArray): boolean {
  if (!mdCannotRebuild(md))
    return false
  if (md.sync !== null)
    return true
  if (md.activeDevices === null || md.raidDevices === null)
    return true
  if (md.members.filter(m => !m.faulty).length > md.activeDevices)
    return true
  // A broken MIRROR keeps its last member counted in sync by design (captured
  // 2026-11-29: `broken raid1 sdb[0] [2/1] [U_]`, nothing added), so "counts
  // back within tolerance" says nothing there; an added mirror shows through
  // the listed-member rule above.
  if (md.personality === 'raid1')
    return false
  const tolerance = lossTolerance(md)
  return md.broken && (tolerance === null || md.raidDevices - md.activeDevices <= tolerance)
}
