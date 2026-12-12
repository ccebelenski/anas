import type { MountEntry } from '@anas/shared'
import type { CommandExecutor } from '../executor/types.js'
import { ahrLvPath, dmName } from './ahr-paths.js'
import { directMountOptionArgs, mountOptionTokens } from './fstab-entry.js'
import { fstabMounts } from './fstab-owner.js'
import { MOUNT_TARGET_UNCHECKED_REASON, mountTargetRefusal, mountThroughOpenedDir } from './mounts.js'
import { boundedPathLinkDeps } from './path-link-probe.js'

/** The `@data` subvolume — the mounted tree of a subvol-layout pool (§12). */
export const SUBVOL_DATA = '@data'
/** The `@snapshots` subvolume — the snapshot home, outside the mounted tree. */
export const SUBVOL_SNAPSHOTS = '@snapshots'

const LEADING_SLASHES_RE = /^\/+/

/** The filesystem type ANAS writes for a pool line — the only type a pool's line can name (plus `auto`). */
const AHR_FSTYPE = 'btrfs'

/**
 * The fstab option ordering AHR pool mounts after the iSCSI target service
 * (story iscsi.8): LIO restores its LUNs from image files that live ON the
 * pool, so the pool's mount unit must start BEFORE rtslib-fb-targetctl.service
 * or LIO restores zero-byte placeholders. `x-systemd.before=` on the fstab line
 * is how the generator orders the generated `.mount` unit.
 */
export const AHR_ISCSI_ORDERING_OPTION = 'x-systemd.before=rtslib-fb-targetctl.service'

/**
 * The bound on how long the AHR mount waits for its BACKING DEVICE at boot
 * (live-proof O3). The 90 s stall O3 measured is not the mount's own timeout —
 * it is the `.device` job the mount waits on, so `x-systemd.device-timeout=` is
 * the knob that bounds it. The fstab generator turns this option into
 * `JobTimeoutSec=`/`TimeoutStartSec=` on the generated `.device` unit. 45 s
 * halves the absent-device stall while staying comfortably above any legitimate
 * present-device readiness.
 */
export const AHR_ISCSI_DEVICE_TIMEOUT_OPTION = 'x-systemd.device-timeout=45s'

/**
 * The canonical fstab entry for a pool: LV device, btrfs, nofail. When
 * `subvolLayout` is true (every pool created since §12) the entry carries
 * `subvol=@data` so the mountpoint mounts the data subvolume, not the
 * top-level — snapshots live under `@snapshots`, outside the mounted tree. A
 * pre-§12 flat pool has no `@data` subvolume, so its entry omits the option;
 * `changeAhrMountpoint` MUST pass the pool's real layout so a mountpoint move
 * never rewrites a flat pool's line to reference a subvolume it lacks.
 *
 * Every pool created from now on also carries {@link AHR_ISCSI_ORDERING_OPTION}
 * and {@link AHR_ISCSI_DEVICE_TIMEOUT_OPTION}, whether or not it will ever hold
 * a LUN. Together they cost a boot-time ordering edge on a service that is
 * usually not installed (systemd ignores a `Before=` on a unit that does not
 * exist) plus a bound on how long an absent device holds the boot (O3); they
 * are the difference between a pool that is mounted when LIO restores and one
 * that silently is not, without letting a pool that will never assemble stall
 * the boot for the full 90 s default.
 *
 * cr.52s-a: this is the line ANAS WRITES (pool create, or a move of a pool
 * that had no line). A verb that re-mounts a pool (the remount, a snapshot
 * rollback's remount, the boot re-attach, a move) mounts the pool's line AS
 * STORED instead (`mountAhrPool`'s `line`) — these defaults stand in only for a
 * pool with no line, and the caller says so.
 */
export function ahrFstabEntry(name: string, mountpoint: string, subvolLayout: boolean): MountEntry {
  return {
    spec: ahrLvPath(name),
    mountpoint,
    fstype: AHR_FSTYPE,
    options: {
      common: {
        readOnly: false,
        // nofail mirrors the mounts precedent: a pool that cannot assemble
        // must never hold the host's boot hostage (guest philosophy).
        nofail: true,
        noauto: false,
        automount: false,
        noatime: false,
        nosuid: false,
        nodev: false,
        noexec: false,
        netdev: false,
      },
      passthrough: subvolLayout
        ? `subvol=${SUBVOL_DATA},${AHR_ISCSI_ORDERING_OPTION},${AHR_ISCSI_DEVICE_TIMEOUT_OPTION}`
        : `${AHR_ISCSI_ORDERING_OPTION},${AHR_ISCSI_DEVICE_TIMEOUT_OPTION}`,
    },
    dump: 0,
    pass: 0,
  }
}

/** One `subvol=` token's value, its leading `/` dropped (btrfs accepts both spellings). */
function subvolOption(entry: MountEntry): string | null {
  for (const token of entry.options.passthrough.split(',')) {
    const t = token.trim()
    if (t.startsWith('subvol='))
      return t.slice('subvol='.length).replace(LEADING_SLASHES_RE, '')
  }
  return null
}

/**
 * The `subvol=` value from a mount's option string, e.g. "/@data" or "/".
 * Null when the option is absent (non-btrfs, or an old kernel that omits it).
 */
export function subvolFromMountOptions(options: string): string | null {
  for (const token of options.split(',')) {
    const eq = token.indexOf('=')
    if (eq > 0 && token.slice(0, eq) === 'subvol')
      return token.slice(eq + 1)
  }
  return null
}

/**
 * Whether a mount's options say it is the §12 subvolume layout — i.e. the
 * filesystem is mounted with `subvol=@data` (btrfs normalizes to `/@data`).
 * A flat pool mounts the top-level (`subvol=/`, `subvolid=5`) and returns
 * false. The mount is the source of truth (§5.3) — nothing is precomputed.
 */
export function isSubvolLayoutMount(options: string): boolean {
  const subvol = subvolFromMountOptions(options)
  if (subvol === null)
    return false
  const normalized = subvol.replace(LEADING_SLASHES_RE, '') // "/@data" → "@data"
  return normalized === SUBVOL_DATA
}

/**
 * Is `entry` the Previous Versions `@snapshots` line (smbsvc.1)? It carries
 * the pool's own LV spec, so the spec alone never tells it from the pool's
 * line (cr3 AHR-CORE-M3); the subvolume it mounts does.
 */
export function isAhrSnapshotsLine(entry: MountEntry): boolean {
  return subvolOption(entry) === SUBVOL_SNAPSHOTS
}

/**
 * Whether `entry` is written in THE spelling ANAS writes for the pool's LV, and
 * is not the `@snapshots` line (cr3 AHR-CORE-M3). It is a spelling answer, not
 * the whole rule: a line written another way (`UUID=`, `LABEL=`, ...) may still
 * BE the pool's, which {@link ahrPoolLines} answers by device identity. A
 * writer that must know where ANAS's own line is, and a reader that gives it
 * priority over a hand-written line, ask this one.
 */
export function isAhrPoolOwnLine(entry: MountEntry, name: string): boolean {
  return entry.spec === ahrLvPath(name) && !isAhrSnapshotsLine(entry)
}

/** `realpath` — resolves a device path to the node the kernel actually has. */
const REALPATH = '/usr/bin/realpath'

/**
 * The node a device path names, or null when it does not resolve (an absent
 * device, a broken link) or the read could not run at all. A failed read is
 * null here, never a thrown error: the caller turns null into its own answer.
 */
export async function resolveDeviceNode(executor: CommandExecutor, path: string): Promise<string | null> {
  try {
    const r = await executor.exec(REALPATH, ['-e', '--', path])
    return r.exitCode === 0 && r.stdout.trim() !== '' ? r.stdout.trim() : null
  }
  catch {
    return null
  }
}

/** The `by-*` link a `KEY=value` fstab spec names (libmount escapes the quotes). */
const SPEC_DEVICE_DIRS: readonly { prefix: string, dir: string }[] = [
  { prefix: 'UUID=', dir: '/dev/disk/by-uuid/' },
  { prefix: 'LABEL=', dir: '/dev/disk/by-label/' },
  { prefix: 'PARTUUID=', dir: '/dev/disk/by-partuuid/' },
  { prefix: 'PARTLABEL=', dir: '/dev/disk/by-partlabel/' },
  // mount(8) documents `ID=<name>` for the by-id link (operator ruling 2026-11-28).
  { prefix: 'ID=', dir: '/dev/disk/by-id/' },
]
/** The `KEY=` of any OTHER tag-shaped spec — a device ANAS cannot look up. */
const SPEC_TAG_RE = /^([A-Z][A-Z0-9_]*)=/
/** A double-quoted fstab value: `UUID="..."` — the parser leaves the quotes on, so strip them once here. */
const SPEC_QUOTED_RE = /^"(.*)"$/
/** `/dev/<vg>/<lv>`: LVM's own link to a volume, by name. */
const LV_LINK_RE = /^\/dev\/([^/]+)\/([^/]+)$/

/**
 * Does a device path NAME a device-mapper volume other than the pool's? LVM
 * links every volume as `/dev/<vg>/<lv>` and `/dev/mapper/<dm name>`, and a
 * name is one volume's on a node, so a path spelled for another name (PVE's
 * `/dev/pve/root`, `/dev/mapper/pve-swap`) is another volume's whatever the
 * read of the pool's own volume saw. udev's own links (`/dev/disk/by-*`,
 * `/dev/block/<maj>:<min>`) name no volume, so they are never judged here.
 */
function namesAnotherVolume(path: string, name: string): boolean {
  const link = LV_LINK_RE.exec(path)
  if (link === null || link[1] === 'disk' || link[1] === 'block')
    return false
  return link[1] === 'mapper' ? link[2] !== dmName(name, `${name}-vol`) : path !== ahrLvPath(name)
}

/** An LVM volume's node is ALWAYS a device-mapper node (cr5.on G2), whatever the failed volume read saw. */
const DM_NODE_RE = /^\/dev\/dm-\d+$/

/** How one fstab spec reads: a device path, a tag ANAS does not know, or not a device at all. */
type SpecPath
  = | { code: 'device', path: string }
    | { code: 'tag', tag: string }
    | { code: 'not-device' }

/**
 * The device path an fstab spec stands for, a tag ANAS cannot look up, or
 * `not-device` for a spec that is not a block device at all (an NFS
 * `host:/path`, a CIFS `//server/share`, `tmpfs`, a bare name).
 * `parsers/fstab.ts` keeps a value's double quotes on the spec, so a
 * `UUID="..."` loses them here, once.
 */
function specPath(spec: string): SpecPath {
  for (const { prefix, dir } of SPEC_DEVICE_DIRS) {
    if (spec.startsWith(prefix))
      return { code: 'device', path: `${dir}${spec.slice(prefix.length).replace(SPEC_QUOTED_RE, '$1')}` }
  }
  const tag = SPEC_TAG_RE.exec(spec)
  if (tag !== null)
    return { code: 'tag', tag: tag[1] }
  return spec.startsWith('/dev/') ? { code: 'device', path: spec } : { code: 'not-device' }
}

/**
 * Whose device an fstab spec names, resolved to the node it points at
 * (operator ruling 2026-11-28). The pool's own LV spelling is a `pool` answer
 * with no command; every other block-device spec resolves through `realpath`
 * and compares its node with the LV's. A spec that is not a block device is
 * another device's line by definition; a tag ANAS cannot look up (`FOO=bar`)
 * is `unresolved`, never `other` — ANAS cannot see what it names. A spec
 * whose own path does not resolve is `unresolved`, never `other` and never
 * `pool`.
 *
 * When the pool's own volume did not resolve (cr5.on G2), the answer is a
 * STRUCTURAL fact, not a guess: an LVM volume's node is always a device-mapper
 * node, `/dev/dm-<N>`. A spec that resolved to any OTHER node cannot be the
 * volume, whatever happened to the volume's own read, so it is `other`; a spec
 * that resolved to a `/dev/dm-<N>` node is `unresolved`, because ANAS could not
 * resolve the pool's volume and so cannot tell whether that node is it.
 */
export type SpecOwner
  = | { code: 'pool' }
    | { code: 'other', device: string }
    | { code: 'unresolved', reason: string }

/**
 * Whose device each distinct spec among `entries` names — THE one place that
 * resolves a spec and does the resolving (operator ruling 2026-11-28). The
 * spelling ANAS writes is the pool's with no command. EVERY other block-device
 * spec is resolved through `realpath` once — the pool's volume at most once for
 * the whole call — and compared with its node; the filesystem word on the line
 * is not part of the question, so a line that would fail to mount is still the
 * pool's line. A spec that is not a block device names another device by
 * definition, and a tag ANAS cannot look up names a device ANAS cannot see:
 * both are judged without a command, one `other` and one `unresolved`. A
 * spec that cannot be resolved at all is `unresolved`, never `other` and
 * never `pool`.
 *
 * When the pool's volume did not resolve (cr5.on G2), a resolved spec is
 * judged by its node's FORM, never by what the failed volume read might have
 * seen: an LVM volume is always a device-mapper node (`/dev/dm-<N>`), so a
 * spec resolving to any other node is `other`, and one resolving to a
 * `/dev/dm-<N>` node is `unresolved` — ANAS could not resolve the volume, so
 * it cannot tell whether that node is it.
 */
async function resolvePoolSpecs(
  executor: CommandExecutor,
  entries: readonly MountEntry[],
  name: string,
): Promise<{ owners: Map<string, SpecOwner>, volume: VolumeResolution }> {
  const lvSpec = ahrLvPath(name)
  const specs = new Set(entries.map(entry => entry.spec))
  const owners = new Map<string, SpecOwner>()
  let lvNode: string | null | undefined
  for (const spec of specs) {
    if (spec === lvSpec) {
      owners.set(spec, { code: 'pool' })
      continue
    }
    const path = specPath(spec)
    if (path.code === 'not-device') {
      owners.set(spec, { code: 'other', device: spec })
      continue
    }
    if (path.code === 'tag') {
      owners.set(spec, { code: 'unresolved', reason: `the spec ${spec} names the tag ${path.tag}, which ANAS cannot resolve to a device` })
      continue
    }
    if (lvNode === undefined)
      lvNode = await resolveDeviceNode(executor, lvSpec)
    const specNode = await resolveDeviceNode(executor, path.path)
    if (specNode === null) {
      owners.set(spec, { code: 'unresolved', reason: `${path.path} could not be resolved` })
      continue
    }
    // The pool's own volume did not resolve (cr5.on G2). An LVM volume's node
    // is ALWAYS a device-mapper node, so a spec that resolved to any other
    // node is provably another device's line, and one that resolved to a
    // `/dev/dm-<N>` node could be the volume ANAS could not resolve. Neither
    // answer depends on what failed in the volume's own read (a realpath that
    // could not run and a realpath that exited non-zero are the same null).
    if (lvNode === null) {
      owners.set(spec, DM_NODE_RE.test(specNode) && !namesAnotherVolume(path.path, name)
        ? { code: 'unresolved', reason: `ANAS could not resolve the pool's volume (${lvSpec}), so it cannot tell whether ${specNode} is it` }
        : { code: 'other', device: specNode })
      continue
    }
    // A spec that RESOLVES to the pool's node is the pool's line; one that
    // resolves to any other device is another device's line. `unresolved`
    // stays for a spec that cannot be resolved at all (cr5.on H4: a down
    // volume used to make every line unresolved, which deferred the pool's
    // missing line to the act).
    owners.set(spec, specNode === lvNode ? { code: 'pool' } : { code: 'other', device: specNode })
  }
  return { owners, volume: lvNode === undefined ? 'not-asked' : lvNode === null ? 'unresolved' : 'resolved' }
}

/**
 * How the pool's OWN volume (`ahrLvPath(name)`) read in an ALL-lines answer:
 * `resolved` — `realpath` named its node, so a line with the same node is the
 * pool's; `unresolved` — `realpath` could not name it, so no line can be
 * compared with it; `not-asked` — the file held nothing but the pool's own
 * spelling (or nothing), so no resolve was needed. It is a fact of its own, not
 * a reason string: destroy acts on it (a line that cannot be compared with a
 * pool it could not read is left, never refused).
 */
export type VolumeResolution = 'resolved' | 'unresolved' | 'not-asked'

/**
 * ALL the pool's lines in `text` — the SECOND question (destroy, operator
 * ruling 2026-11-28): a line is the pool's when its DEVICE IS the pool's
 * volume — the spelling ANAS writes, or another spelling (`UUID=`, `LABEL=`,
 * `ID=`, the kernel's node) that resolves to the same node — and it is not the
 * `@snapshots` line — the pool's own lines in `own`, its `@snapshots` lines
 * (however spelled) listed apart in `snapshots`. In file order, disabled lines
 * included. Destroy resolves every block-device line; that cost is accepted
 * there, and nowhere else asks this question.
 *
 * `unresolved` names every line (the `@snapshots` ones included) that could be
 * the pool's and could not be judged. Its line MAY be the pool's, so a caller
 * that would otherwise answer "no line" must refuse instead.
 */
export interface PoolLines {
  own: MountEntry[]
  snapshots: MountEntry[]
  unresolved: { entry: MountEntry, reason: string }[]
  /**
   * Whether the pool's OWN volume resolved in this answer (see
   * {@link VolumeResolution}) — the fact that tells a caller whether an
   * `unresolved` line could be compared with the pool at all. `not-asked` when
   * the answer needed no resolve.
   */
  volume: VolumeResolution
}

export async function ahrPoolLines(executor: CommandExecutor, text: string, name: string): Promise<PoolLines> {
  const entries = fstabMounts.text.entries(text)
  const { owners, volume } = await resolvePoolSpecs(executor, entries, name)
  const own: MountEntry[] = []
  const snapshots: MountEntry[] = []
  const unresolved: { entry: MountEntry, reason: string }[] = []
  for (const entry of entries) {
    const owner = owners.get(entry.spec)
    if (owner?.code === 'pool')
      (isAhrSnapshotsLine(entry) ? snapshots : own).push(entry)
    else if (owner?.code === 'unresolved')
      unresolved.push({ entry, reason: owner.reason })
  }
  return { own, snapshots, unresolved, volume }
}

/** A `SpecOwner` that is not `pool` — the two verdicts that make a line foreign. */
type ForeignSpecOwner = Exclude<SpecOwner, { code: 'pool' }>

/**
 * What {@link ahrPoolLineAt} found: the line that STANDS for the pool, the
 * pool's DISABLED line in ANAS's spelling (a mount never takes it, an edit
 * works on it), a line at the mountpoint that is another device's (or one that
 * could not be resolved), or nothing.
 */
export type PoolLineAt
  = | { code: 'line', entry: MountEntry }
    | { code: 'disabled', entry: MountEntry }
    | { code: 'foreign', entry: MountEntry, owner: ForeignSpecOwner }
    | { code: 'none' }

/**
 * The verdict for a line the map does not carry (the file changed under the
 * lock) — never "the pool's". A spec that is not a block device names another
 * device by definition and needs no command, even when it entered the file
 * after the resolve; a block-device (or unknown-tag) spec the map does not
 * carry was never resolved, so it stays `unresolved`.
 */
function foreignOwnerOf(owners: ReadonlyMap<string, SpecOwner>, spec: string): ForeignSpecOwner {
  const owner = owners.get(spec)
  if (owner !== undefined && owner.code !== 'pool')
    return owner
  if (owner === undefined && specPath(spec).code === 'not-device')
    return { code: 'other', device: spec }
  return { code: 'unresolved', reason: 'its device was not resolved' }
}

/**
 * How a FIRST-QUESTION reader asks (operator ruling 2026-11-28). The first
 * question is "which ONE line is the pool's?" — asked by the remount, the
 * snapshot rollback, the remount route gate, the boot cache-recovery mount,
 * the configured mountpoint, the mountpoint change and the boot-ordering
 * options. Destroy asks the other question, ALL the pool's lines, through
 * {@link ahrPoolLines}.
 */
export interface PoolLineQuery {
  /**
   * The mountpoint the caller knows the pool by, when it has one. Among lines
   * that resolve to the pool's volume, one at this path is preferred; a line
   * at this path that is another device's or unresolved is what its reader
   * refuses on. Absent (the boot rung, a pool whose mountpoint is unreadable):
   * the unscoped question — any unresolved line may be the pool's.
   */
  mountpoint?: string
  /**
   * A reader that only DISPLAYS the configured mountpoint accepts a disabled
   * line in ANAS's spelling when there is no active one (definition (2)); a
   * reader that MOUNTS never does.
   */
  display?: boolean
}

/**
 * THE line that STANDS FOR the pool (operator ruling 2026-11-28) — the ONE
 * definition every first-question caller shares:
 *
 *  1. the first ACTIVE line in ANAS's spelling ({@link isAhrPoolOwnLine})
 *     wherever it sits in the file, with no command spent on any other line;
 *  2. else, for a reader that only DISPLAYS (`display`), a disabled line in
 *     ANAS's spelling, as it always answered;
 *  3. else the first ACTIVE line that RESOLVES to the pool's volume (`pool` in
 *     `owners`), preferring one at the caller's `mountpoint` when it has one;
 *  4. else a line AT the mountpoint that is `unresolved` (or absent from
 *     `owners` — the file changed under the lock): the caller must refuse
 *     rather than take a line that may be the pool's, and one that is another
 *     device's (`other`) answers as it always did — the move refuses, the
 *     remount says "has no line";
 *  5. else the pool's DISABLED line in ANAS's spelling (`disabled`): a reader
 *     that MOUNTS never takes it (answers none), a reader that EDITS — the
 *     move, the boot-ordering options — works on it as it always did;
 *  6. else nothing.
 *
 * Only a caller that passes no spelled line comes here with work in `owners`:
 * {@link resolveSpecOwners} answers an empty map when the pool has a line in
 * ANAS's spelling, so a normal node costs ZERO commands at every door.
 */
export function ahrPoolLineAt(text: string, name: string, query: PoolLineQuery, owners: ReadonlyMap<string, SpecOwner>): PoolLineAt {
  const entries = fstabMounts.text.entries(text)
  const spelled = entries.filter(e => isAhrPoolOwnLine(e, name))
  const activeSpelled = spelled.find(e => !e.disabled)
  if (activeSpelled !== undefined)
    return { code: 'line', entry: activeSpelled }
  if (query.display === true && spelled.length > 0)
    return { code: 'line', entry: spelled[0] }
  const resolvedPool = entries.filter(e => !isAhrSnapshotsLine(e) && !e.disabled && owners.get(e.spec)?.code === 'pool')
  const atKnown = query.mountpoint === undefined ? undefined : resolvedPool.find(e => e.mountpoint === query.mountpoint)
  const stands = atKnown ?? resolvedPool[0]
  if (stands !== undefined)
    return { code: 'line', entry: stands }
  if (query.display === true)
    return { code: 'none' }
  // A line the pool owns by DEVICE is never "foreign": the answers above
  // already consumed the active ones, and a line whose spec is the pool's
  // volume is excluded here.
  const atPath = (query.mountpoint === undefined ? entries : entries.filter(e => e.mountpoint === query.mountpoint))
    .filter(e => !isAhrSnapshotsLine(e) && !isAhrPoolOwnLine(e, name) && owners.get(e.spec)?.code !== 'pool')
  const unresolved = atPath.find(e => foreignOwnerOf(owners, e.spec).code === 'unresolved')
  if (unresolved !== undefined)
    return { code: 'foreign', entry: unresolved, owner: foreignOwnerOf(owners, unresolved.spec) }
  const first = atPath[0]
  if (first !== undefined)
    return { code: 'foreign', entry: first, owner: foreignOwnerOf(owners, first.spec) }
  const disabled = spelled[0]
  return disabled === undefined ? { code: 'none' } : { code: 'disabled', entry: disabled }
}

/**
 * Resolve every block-device spec of every line that is not the `@snapshots`
 * line, keyed by its spec — the input {@link ahrPoolLineAt} reads, resolved by
 * the same {@link resolvePoolSpecs} every pool-line reader uses. A pool that
 * HAS an active line in ANAS's spelling answers without any of this, so the
 * resolve is skipped and NO command runs — the normal node's zero cost at every
 * door of the first question. A reader that only displays accepts a disabled
 * spelled line too (definition (2)).
 */
export async function resolveSpecOwners(
  executor: CommandExecutor,
  text: string,
  name: string,
  query: Pick<PoolLineQuery, 'display'> = {},
): Promise<ReadonlyMap<string, SpecOwner>> {
  const entries = fstabMounts.text.entries(text)
  if (entries.some(e => isAhrPoolOwnLine(e, name) && (query.display === true || !e.disabled)))
    return new Map()
  return (await resolvePoolSpecs(executor, entries.filter(e => !isAhrSnapshotsLine(e)), name)).owners
}

/** THE first question asked of `text` (operator ruling 2026-11-28): resolve once, then decide. */
export async function ahrPoolLineFor(executor: CommandExecutor, text: string, name: string, query: PoolLineQuery = {}): Promise<PoolLineAt> {
  const owners = await resolveSpecOwners(executor, text, name, query)
  return ahrPoolLineAt(text, name, query, owners)
}

/**
 * THE line for a reader that only DISPLAYS the pool's configured mountpoint
 * (cr.57 (f)): the first-question answer in display mode, or undefined. A pool
 * with a line in ANAS's spelling (even a disabled one) answers with no command.
 */
export async function ahrConfiguredLine(executor: CommandExecutor, text: string, name: string): Promise<MountEntry | undefined> {
  const at = await ahrPoolLineFor(executor, text, name, { display: true })
  return at.code === 'line' ? at.entry : undefined
}

/**
 * The TWO sentences for a line at the pool's mountpoint that is not the pool's
 * (operator ruling 2026-11-28), built in one place so the mountpoint change and
 * the destroy say them word for word. A `device` is the node the spec resolved
 * to (`other`); `null` is a spec that could not be told apart from the pool's
 * (`unresolved`, or one the lock's text gained after the resolve) and carries
 * the sentence destroy has always given that case.
 *
 * `moment` is which moment the refusal is said at: `'before'` (the default) is
 * before anything was done, so "nothing was changed" is true; `'under-lock'`
 * is the move's use AFTER its own unmount, where the pool is down — each
 * sentence says "the line was not moved" in place of "nothing was changed"
 * (the "cannot be told" one with its "so"), and nothing else altered.
 *
 * A spec whose device IS the spec itself (an NFS `host:/path` is not a block
 * device, so the spec is the device) omits the `, which is <device>` clause.
 */
export function foreignPoolLineSentence(facts: {
  fstabPath: string
  mountpoint: string
  spec: string
  name: string
  device: string | null
  moment?: 'before' | 'under-lock'
}): string {
  const lvSpec = ahrLvPath(facts.name)
  if (facts.device === null) {
    const unchanged = facts.moment === 'under-lock' ? 'so the line was not moved' : 'so nothing was changed'
    return `${facts.fstabPath} has a line for ${facts.mountpoint} with the spec ${facts.spec}, not the volume of pool '${facts.name}' (${lvSpec}) — it cannot be told whether that line is this pool's or another filesystem's, ${unchanged}. Point the pool's line at ${lvSpec} (or remove the other line) and retry`
  }
  const deviceClause = facts.device === facts.spec ? '' : `, which is ${facts.device}`
  const unchanged = facts.moment === 'under-lock' ? 'the line was not moved' : 'nothing was changed'
  return `${facts.fstabPath} has a line for ${facts.mountpoint} with the spec ${facts.spec}${deviceClause}, not the volume of pool '${facts.name}' (${lvSpec}) — ${unchanged}. Remove that line or give it another mountpoint, then retry`
}

/**
 * The pool's OWN fstab line as stored, four-valued (cr.52s-a, operator ruling
 * 2026-11-28): `line` — {@link ahrPoolLineAt}'s THE line; `none` — the file was
 * read, carries no line of the pool's and nothing it could not judge (or a line
 * at the mountpoint that is another device's, which a re-mount never takes);
 * `unresolved` — the file carries no line of the pool's, but carries a
 * block-device line that could be the pool's and could not be resolved (its
 * line MAY be the pool's, so the caller must refuse, never take a default);
 * `unreadable` — the file could not be read, which is never reported as "no
 * line" (a read that could not see never answers "nothing there"). A missing
 * file is answered `unreadable` here too (detail `the file does not exist`): a
 * pool whose fstab is gone is never remounted on ANAS's defaults as if it
 * simply had no line.
 *
 * A pool with an ACTIVE line in ANAS's spelling answers with ZERO commands,
 * whatever else the file holds. `mountpoint` scopes the `unresolved` answer to
 * lines at that path: a block-device line elsewhere cannot be the pool's line
 * by path, and a node's own btrfs root (or another pool's absent disk) must not
 * refuse a remount. A caller that does not know the pool's configured path (the
 * boot rung, for a pool whose mountpoint is unreadable) asks unscoped: then any
 * unresolved line may be the pool's, and the boot declines to mount.
 */
export type AhrPoolLine
  = | { kind: 'line', entry: MountEntry }
    | { kind: 'none' }
    | { kind: 'unresolved', entry: MountEntry, reason: string }
    | { kind: 'unreadable', detail: string }

export async function readAhrPoolLine(executor: CommandExecutor, fstabPath: string, name: string, mountpoint?: string): Promise<AhrPoolLine> {
  const read = await fstabMounts.read(fstabPath)
  if (read.code === 'unreadable')
    return { kind: 'unreadable', detail: read.reason }
  if (read.code === 'absent')
    return { kind: 'unreadable', detail: 'the file does not exist' }
  const at = await ahrPoolLineFor(executor, read.text, name, mountpoint === undefined ? {} : { mountpoint })
  if (at.code === 'line')
    return { kind: 'line', entry: at.entry }
  if (at.code === 'foreign' && at.owner.code === 'unresolved')
    return { kind: 'unresolved', entry: at.entry, reason: at.owner.reason }
  return { kind: 'none' }
}

/**
 * Mount a pool DIRECTLY (cr.52r D3), through a directory the daemon itself
 * opened — the kernel resolves `/proc/self/fd/3` to exactly the directory, so a
 * parent swapped after the open cannot redirect the mount — at `pool.mountpoint`
 * (the path the caller's gate checked).
 *
 * The spec, type and options are the pool's OWN fstab line AS STORED
 * (`directMountOptionTokens(line)`, cr.52s-a review defect 6): the operator's
 * `noatime`, `compress=`, … ride the argv exactly as the line carries them, the
 * way `mount -- <lv>` took them from fstab before cr.52r — minus the
 * userspace-only tokens (`nofail`, `x-systemd.*`, …), which the LINE keeps but
 * the direct mount drops (cr.52s-e, the utab fact from cr.52s-d). `ahrFstabEntry` (ANAS's
 * defaults) is used ONLY when the pool has no line (`line === null`) — the
 * caller says so in its progress/log. Throws on a failed mount (and when the
 * directory is missing/broken at argv time).
 */
export async function mountAhrPool(
  executor: Parameters<typeof mountThroughOpenedDir>[0],
  pool: { name: string, mountpoint: string, subvolLayout: boolean | null },
  line: MountEntry | null,
): Promise<void> {
  // cr3 review 3: ANAS's defaults carry the layout (`subvol=@data` or not); a
  // layout that could not be read (null) is never guessed into a mount. Null
  // means the pool is not mounted, or the kernel mount table did not answer.
  if (line === null && pool.subvolLayout === null)
    throw new Error(`pool '${pool.name}' has no fstab line, and ANAS could not read its subvolume layout (the pool is not mounted, or the kernel mount table did not answer) — not mounting it with guessed options. Write the pool's line into the node's fstab (its device is '${ahrLvPath(pool.name)}'), or retry once ANAS can read the kernel mount table`)
  const entry = line ?? ahrFstabEntry(pool.name, pool.mountpoint, pool.subvolLayout === true)
  // The SOURCE is always the pool's volume by its own path, whatever the line
  // spells (ground truth 2026-11-28, util-linux 2.41: `mount -c` — which the
  // fd-based mount requires — does not evaluate tags: `mount -c ... -- UUID=<x>`
  // fails "can't find UUID=<x>", and so does LABEL=). A line only reaches this
  // function as the pool's because its device IS this volume, so the volume's
  // path is the same device; the line still gives the type and the options.
  const args = ['-c', '-t', entry.fstype, ...directMountOptionArgs(entry), '--', ahrLvPath(pool.name)]
  const r = await mountThroughOpenedDir(executor, pool.mountpoint, args)
  if (r.exitCode !== 0)
    throw new Error(r.stderr.trim() || `mount exited ${r.exitCode}`)
}

/** One mount of the pool's own fstab line — {@link mountAhrPoolOwnLine}'s answer. */
export type MountOwnLineOutcome
  = | { code: 'mounted', mountpoint: string }
    | { code: 'fstab-unreadable', detail: string }
    | { code: 'no-line' }
    | { code: 'line-unresolved', spec: string }
    | { code: 'refused', message: string }
    // The mountpoint could not be read (a mount on its path did not answer): not a refusal of the path itself.
    | { code: 'unchecked', message: string }
    | { code: 'mount-failed', mountpoint: string, detail: string }

/** The pool's own line, resolved and gate-checked: everything short of the mount (cr5.on fold F10). */
export type AhrPoolLineResolution
  = | { code: 'line', entry: MountEntry }
    | { code: 'fstab-unreadable', detail: string }
    | { code: 'no-line' }
    // A line that could be the pool's and could not be judged still names a
    // mountpoint: a caller that guards that path (a placeholder LUN, a mount
    // lock) can use it even while the line is unresolved (cr5.on H5).
    | { code: 'line-unresolved', spec: string, mountpoint: string }
    | { code: 'refused', message: string }
    // The mountpoint could not be read (a mount on its path did not answer): not a refusal of the path itself.
    | { code: 'unchecked', message: string }

/**
 * Resolve the pool's own fstab line as stored ({@link readAhrPoolLine}) and
 * run its mountpoint through the stored-path gate ({@link mountTargetRefusal}),
 * WITHOUT mounting. Bring online asks this before its first act, so an
 * unreadable file, a missing line and a refused target stop it while nothing
 * has run (fold F11); the mount step below calls it, then mounts. A
 * `line-unresolved` answer is the caller's to judge (with the volume down a
 * line may resolve only once the volume is active).
 */
export async function resolveAhrPoolLine(
  executor: CommandExecutor,
  fstabPath: string,
  name: string,
): Promise<AhrPoolLineResolution> {
  const line = await readAhrPoolLine(executor, fstabPath, name)
  if (line.kind === 'unreadable')
    return { code: 'fstab-unreadable', detail: line.detail }
  if (line.kind === 'none')
    return { code: 'no-line' }
  if (line.kind === 'unresolved')
    return { code: 'line-unresolved', spec: line.entry.spec, mountpoint: line.entry.mountpoint }
  const refusal = await mountTargetRefusal(line.entry.mountpoint, boundedPathLinkDeps(executor))
  if (refusal)
    return { code: refusal.reason === MOUNT_TARGET_UNCHECKED_REASON ? 'unchecked' : 'refused', message: refusal.message }
  return { code: 'line', entry: line.entry }
}

/**
 * The ONE mount step every door that mounts a pool's OWN line shares (cr5.on
 * A1): the boot cache rung and Bring online. {@link resolveAhrPoolLine} reads
 * the line and gates its mountpoint, then the mount is {@link mountAhrPool}
 * with the line as stored. It answers a code per outcome and never throws for
 * them; a caller that cannot mount says its own sentence.
 *
 * `say`, when given, receives the mountpoint immediately before the mount
 * runs — the act's progress line, which needs the mountpoint only the line
 * read knows. The boot rung passes none and keeps its own log lines.
 */
export async function mountAhrPoolOwnLine(
  executor: CommandExecutor,
  fstabPath: string,
  name: string,
  say?: (message: string) => void,
): Promise<MountOwnLineOutcome> {
  const resolved = await resolveAhrPoolLine(executor, fstabPath, name)
  if (resolved.code !== 'line')
    return resolved
  const entry = resolved.entry
  say?.(`Mounting '${entry.mountpoint}'`)
  try {
    await mountAhrPool(executor, {
      name,
      mountpoint: entry.mountpoint,
      subvolLayout: isSubvolLayoutMount(mountOptionTokens(entry)),
    }, entry)
  }
  catch (err) {
    return { code: 'mount-failed', mountpoint: entry.mountpoint, detail: err instanceof Error ? err.message : String(err) }
  }
  return { code: 'mounted', mountpoint: entry.mountpoint }
}

/**
 * Read the pool's line for a verb that UNMOUNTS and then re-mounts it (the
 * remount, the snapshot rollback): call BEFORE the unmount, so an unreadable
 * fstab — or a line that could be the pool's and could not be resolved —
 * refuses while nothing has been done. Returns the stored line, or null (no
 * line: ANAS's defaults) after saying so through `say`.
 */
export async function ahrPoolLineForRemount(
  executor: CommandExecutor,
  fstabPath: string,
  name: string,
  say: (message: string) => void,
  mountpoint?: string,
): Promise<MountEntry | null> {
  const line = await readAhrPoolLine(executor, fstabPath, name, mountpoint)
  if (line.kind === 'unreadable')
    throw new Error(`could not read ${fstabPath} for the mount line of pool '${name}' (${line.detail}) — nothing was unmounted`)
  if (line.kind === 'unresolved')
    throw new Error(foreignPoolLineSentence({ fstabPath, mountpoint: line.entry.mountpoint, spec: line.entry.spec, name, device: null }))
  if (line.kind === 'none') {
    say(`Pool '${name}' has no line in ${fstabPath} — re-mounting with ANAS's default options`)
    return null
  }
  return line.entry
}
