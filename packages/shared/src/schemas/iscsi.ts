import { z } from 'zod'
import { fmtBytes, hasControlChars, ISODateTime, SingleLine } from './common.js'

/**
 * iSCSI — block storage (iscsi epic, story `iscsi.2`: schemas + the READ layer).
 *
 * ANAS is the TARGET side only: a generic, standards-compliant iSCSI target on
 * LIO (the kernel target), driven by `targetcli-fb`. The read model has two
 * sources and they disagree on purpose:
 *
 *   - `/etc/rtslib-fb-target/saveconfig.json` — what is PERSISTED, i.e. what
 *     `targetctl restore` will rebuild at the next boot;
 *   - `/sys/kernel/config/target/` (configfs) — what is LIVE in the kernel now.
 *
 * Their difference is not noise, it is the product: a boot restore whose backing
 * device was missing reports systemd SUCCESS and silently drops the LUN
 * (docs/ISCSI-GROUND-TRUTH.md GT-20/GT-21), so the only way to know is to diff
 * the two. {@link IscsiHealth} is that diff.
 *
 * Nothing in this file ever carries a CHAP secret. LIO stores them in plaintext
 * in both sources (GT-12/GT-35); the read layer reduces them to
 * `credentialsSet` booleans before they leave the parser.
 */

// ---------------------------------------------------------------------------
// iSCSI names (IQNs) and the ANAS naming convention
// ---------------------------------------------------------------------------

/**
 * An iSCSI node name. RFC 3720 defines three formats and ANAS must be able to
 * READ all of them — a foreign target or a third-party initiator may use any —
 * even though ANAS only ever GENERATES the `iqn.` form:
 *
 *   iqn.YYYY-MM.<reversed domain>[:<unique string>]
 *   eui.<16 hex digits>
 *   naa.<16 or 32 hex digits>
 *
 * iSCSI names are case-insensitive but are required to be transmitted (and are
 * stored by LIO) in lowercase, so the pattern is lowercase-only. The 223-byte
 * cap is RFC 3720 §3.2.6. No control characters: the name is written verbatim
 * into a configfs directory name and a `targetcli` argument.
 *
 * The naming authority of an `iqn.` name needs at least TWO labels, because
 * that is what **rtslib itself** enforces before it will create the target:
 * its wwn pattern is `iqn.<yyyy>-<mm>.<label>(.<label>)+`, so a
 * single-label authority like `iqn.2026-08.anas:vmstore` is rejected by the
 * layer underneath ANAS. Accepting it here would only move the failure from a
 * clear 400 to an opaque `targetcli` exit 1 half-way through a create.
 */
const ISCSI_NAME_RE
  = /^(?:iqn\.\d{4}-\d{2}\.[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::[a-z0-9._:-]+)?|eui\.[0-9a-f]{16}|naa\.[0-9a-f]{16}(?:[0-9a-f]{16})?)$/

/** A single legal IQN naming-authority label (a DNS label, lowercased). */
const IQN_LABEL_RE = /^[a-z0-9-]+$/

/** The `yyyy-mm` date field of an `iqn.` name. */
const IQN_DATE_RE = /^\d{4}-\d{2}$/

export const IscsiIqn = z
  .string()
  .min(1)
  .max(223, 'An iSCSI name is at most 223 characters (RFC 3720 §3.2.6)')
  .refine(s => !hasControlChars(s), 'Control characters are not allowed')
  .refine(
    s => ISCSI_NAME_RE.test(s),
    'Must be an iSCSI name: iqn.YYYY-MM.<reversed domain, at least two labels>[:<unique>], eui.<16 hex>, or naa.<16|32 hex>',
  )

/**
 * The naming-authority label ANAS appends to make an IQN self-identifying.
 *
 * There is no shadow state and no marker file: a target either LOOKS like one
 * ANAS generated or it does not. The convention is one line —
 *
 *     authority = reverse('anas.' + <node name>)
 *     iqn.<yyyy-mm>.<authority>:<target name>
 *
 * — so the node `nas.example.com` yields
 * `iqn.2026-08.com.example.nas.anas:vmstore` and the domainless node `nas`
 * yields `iqn.2026-08.nas.anas:vmstore`. The node's SHORT name is a label like
 * any other, not a missing domain: dropping it would leave the single-label
 * authority `anas`, which **rtslib refuses to create** (its wwn pattern demands
 * at least two labels), so the domainless case has to carry the hostname to be
 * legal at all.
 *
 * Recognition is date-agnostic and node-agnostic — it only asks whether the
 * authority's LAST label is `anas` — which matters because the node's name and
 * the creation month are both things a stateless daemon must not have to
 * remember. A node that is renamed keeps serving the targets it created.
 */
export const ANAS_IQN_AUTHORITY_LABEL = 'anas'

/**
 * The label that stands in for a node whose name yielded nothing usable — an
 * empty hostname, or one made entirely of characters an IQN label cannot carry.
 * It exists so the authority always has the two labels rtslib requires; it is
 * not expected to be reached on a real node.
 */
export const ANAS_IQN_FALLBACK_NODE_LABEL = 'node'

/**
 * A user-facing target name — the `:<name>` half of an ANAS-generated IQN. Kept
 * to the lowercase iSCSI-name alphabet minus `:` and `.` so a name can never
 * forge extra IQN structure, and so the generated IQN round-trips through
 * {@link isAnasIqn}.
 */
export const IscsiTargetName = z
  .string()
  .min(1)
  .max(64)
  .regex(
    /^[a-z0-9][a-z0-9-]*$/,
    'Must start with a lowercase letter or digit and contain only lowercase letters, digits, or hyphens',
  )

/**
 * The naming authority ANAS uses for a node: the node's name reversed with
 * `anas` appended.
 *
 * `nodeName` is the whole thing the node calls itself — `nas` or
 * `nas.example.com`, whichever `hostname()` gives — not just a domain part.
 * Non-conforming labels are dropped rather than smuggled into an IQN, and if
 * that leaves nothing at all the fallback label keeps the authority legal (see
 * {@link ANAS_IQN_FALLBACK_NODE_LABEL}).
 */
export function anasIqnAuthority(nodeName?: string | null): string {
  // Built reversed as we go (`unshift`), which is the whole point of an IQN
  // naming authority: `nas.example.com` is written `com.example.nas`.
  const reversed: string[] = []
  for (const raw of (nodeName ?? '').toLowerCase().split('.')) {
    const label = raw.trim()
    if (label.length > 0 && IQN_LABEL_RE.test(label))
      reversed.unshift(label)
  }
  if (reversed.length === 0)
    reversed.push(ANAS_IQN_FALLBACK_NODE_LABEL)
  reversed.push(ANAS_IQN_AUTHORITY_LABEL)
  return reversed.join('.')
}

/**
 * Generate the IQN for a new ANAS target. `date` defaults to now — the
 * `yyyy-mm` field is the date the naming authority was owned, which for our
 * purposes is creation time. Deterministic given its inputs, so the CREATE
 * story (`iscsi.4`) can generate and the READ layer can recognise with the same
 * one definition (there is no rename in LIO — GT-10 — so the IQN, once created,
 * is the target's identity for life).
 */
export function anasIqn(name: string, opts?: { nodeName?: string | null, date?: Date }): string {
  const d = opts?.date ?? new Date()
  const yyyy = d.getUTCFullYear().toString().padStart(4, '0')
  const mm = (d.getUTCMonth() + 1).toString().padStart(2, '0')
  return `iqn.${yyyy}-${mm}.${anasIqnAuthority(opts?.nodeName)}:${name}`
}

/** Split an IQN into its `yyyy-mm`, authority and unique-string parts. */
function splitIqn(iqn: string): { date: string, authority: string, unique: string } | null {
  if (!iqn.startsWith('iqn.'))
    return null
  const rest = iqn.slice(4)
  const firstDot = rest.indexOf('.')
  if (firstDot < 0)
    return null
  const date = rest.slice(0, firstDot)
  if (!IQN_DATE_RE.test(date))
    return null
  const tail = rest.slice(firstDot + 1)
  const colon = tail.indexOf(':')
  if (colon < 0)
    return { date, authority: tail, unique: '' }
  return { date, authority: tail.slice(0, colon), unique: tail.slice(colon + 1) }
}

/**
 * Does this IQN follow the ANAS naming convention? True when the name parses as
 * an `iqn.` name whose naming authority ends in the label `anas`, carries at
 * least one label BEFORE it (the node's own name — and the minimum rtslib will
 * create), and has a non-empty unique string. Half of the ownership derivation;
 * the other half is that every LUN's backing object sits on ANAS-managed
 * storage.
 *
 * Recognition deliberately ignores WHICH node label precedes `anas`: a node that
 * has been renamed, or a pool imported from a sibling node, still shows its ANAS
 * targets as ANAS targets. The alternative would be a stored node name, which is
 * the shadow state Principle 11 forbids.
 */
export function isAnasIqn(iqn: string): boolean {
  const parts = splitIqn(iqn)
  if (!parts || parts.unique.length === 0)
    return false
  const labels = parts.authority.split('.')
  return labels.length >= 2 && labels.at(-1) === ANAS_IQN_AUTHORITY_LABEL
}

/** The user-facing target name inside an ANAS IQN, or null for a foreign one. */
export function anasTargetName(iqn: string): string | null {
  if (!isAnasIqn(iqn))
    return null
  return splitIqn(iqn)?.unique ?? null
}

// ---------------------------------------------------------------------------
// Zvol device paths — one definition, several readers
// ---------------------------------------------------------------------------

/**
 * `/dev/zvol/` — the STABLE zvol path prefix. A zvol's `/dev/zdN` kernel name
 * moves across a reboot (GT-48), so this is the only spelling ANAS stores,
 * matches or hands to another program. Defined here because three unrelated
 * readers need it: iSCSI ownership (`classifyBacking`), the backup consistency
 * derivation (an `img` archive whose source is a zvol, backup2.4), and the
 * snapshot-device path the backup runner publishes with `snapdev`.
 */
export const ZVOL_PATH_PREFIX = '/dev/zvol/'

/** Trailing slashes, stripped before a zvol path is turned into a dataset. */
const ZVOL_TRAILING_SLASH_RE = /\/+$/

/**
 * The ZFS dataset behind a `/dev/zvol/<pool>/<vol>` path, or null when the path
 * is not a zvol path at all. Pure string arithmetic — the path is never stat'ed
 * (the hang rule), and a bare `/dev/zvol/<pool>` with no volume is not a volume.
 */
export function zvolDatasetFromPath(path: string): string | null {
  if (!path.startsWith(ZVOL_PATH_PREFIX))
    return null
  const dataset = path.slice(ZVOL_PATH_PREFIX.length).replace(ZVOL_TRAILING_SLASH_RE, '')
  // `<pool>` alone is a directory of volumes, not a volume.
  if (!dataset || !dataset.includes('/'))
    return null
  return dataset
}

/** The stable device path of a zvol dataset (`tank/vol1` → `/dev/zvol/tank/vol1`). */
export function zvolDevicePath(dataset: string): string {
  return `${ZVOL_PATH_PREFIX}${dataset}`
}

// ---------------------------------------------------------------------------
// Ownership — derived, never stored (Principle 11; the 3.25 PVE-tagging pattern)
// ---------------------------------------------------------------------------

/**
 * Who a target belongs to. `anas` means ANAS generated it AND every LUN's
 * backing object lives on storage ANAS manages; everything else is `foreign` and
 * hands-off, exactly like a PVE-managed pool.
 */
export const IscsiOwnership = z.enum(['anas', 'foreign'])
export type IscsiOwnership = z.infer<typeof IscsiOwnership>

/**
 * WHY a target got the ownership it got — the derivation is shown, never
 * asserted, so the UI can explain a hands-off badge instead of just wearing it.
 *
 * - `anas-managed`            — the IQN is ANAS's and every LUN is on ANAS storage.
 * - `backing-unresolved`      — ANAS's IQN, but at least one LUN's backing resolves
 *                               onto nothing right now (the boot-restore hole). Still
 *                               `anas`: see below.
 * - `no-luns`                 — ANAS's IQN with no LUNs at all — a target just created,
 *                               or one whose whole pool was late at boot (GT-21). Still
 *                               `anas`.
 * - `iqn-not-anas`            — the IQN was not generated by ANAS.
 * - `backing-pve-storage`     — a LUN's backing object is on a PVE-managed pool/dataset.
 * - `backing-pve-guest-disk`  — a LUN's backing object is a PVE guest volume (`vm-N-disk-M`).
 * - `backing-not-anas-storage` — a LUN's backing object is on storage ANAS does not manage.
 * - `backing-unreadable`      — a LUN's backing path could not be read from the
 *                               kernel target configuration, or the AHR topology
 *                               that could vouch for a file LUN could not be
 *                               read. The owner is UNKNOWN. A LUN with no
 *                               readable path at all is hands-off; a file that
 *                               merely could not be placed stays ANAS's (the
 *                               F2 rule). Either way nothing is claimed about
 *                               whose storage it is.
 *
 * The ownership-POSITIVE reasons (`backing-pve-storage`, `backing-pve-guest-disk`,
 * `backing-not-anas-storage`) are the ONLY positive ones that make a target
 * foreign, and that is the rule of story `iscsi.5`: **the ANAS IQN convention
 * is authoritative for `anas`, and only a backing that POSITIVELY resolves onto
 * PVE-managed or non-ANAS storage takes a target away.** `backing-unreadable` is
 * hands-off only where the read itself failed (an empty path), which is safe
 * without being a claim. An absence proves nothing about
 * ownership — a pool that is not imported yet, an image on a mount that has not
 * come up, a target that has no LUNs at all are all ANAS's problem to fix, and
 * handing them a hands-off badge would take away the tools at exactly the moment
 * they are needed.
 */
export const IscsiOwnershipReason = z.enum([
  'anas-managed',
  'backing-unresolved',
  'no-luns',
  'iqn-not-anas',
  'backing-pve-storage',
  'backing-pve-guest-disk',
  'backing-not-anas-storage',
  'backing-unreadable',
])
export type IscsiOwnershipReason = z.infer<typeof IscsiOwnershipReason>

/** The ownership verdict plus the deciding fact, in words. */
export const IscsiOwnershipTag = z.object({
  ownership: IscsiOwnership,
  reason: IscsiOwnershipReason,
  /** One sentence naming the fact that decided it (an IQN, a LUN, a path). */
  detail: z.string(),
})
export type IscsiOwnershipTag = z.infer<typeof IscsiOwnershipTag>

// ---------------------------------------------------------------------------
// Portals
// ---------------------------------------------------------------------------

/**
 * A network portal: the address:port a TPG listens on.
 *
 * `address` is NORMALISED — LIO stores an IPv6 portal bracketed
 * (`"[fd00:6774:0:1::1]"` in saveconfig, `np/[fd00:…]:3260` in configfs) and an
 * IPv4 one bare (GT-12/GT-13), so any comparison against a node address has to
 * strip the brackets first. They are stripped here, once.
 *
 * `carriedByInterface` answers the question LIO refuses to: a portal binds to an
 * address that does not exist, reports `[OK]`, survives the interface being
 * deleted and the service being restarted, and never logs a word (GT-24). It is
 * `null` when the node's addresses could not be read (fail-open, not "gone").
 */
export const IscsiPortal = z.object({
  /** Bare address — brackets stripped from IPv6. */
  address: z.string(),
  port: z.number().int().positive(),
  family: z.enum(['inet', 'inet6']),
  /** True when some interface on this node currently carries `address`. */
  carriedByInterface: z.boolean().nullable(),
  /** LIO's iSER flag; present in every portal record, unused by ANAS. */
  iser: z.boolean().optional(),
  /** LIO's offload flag; present in every portal record, unused by ANAS. */
  offload: z.boolean().optional(),
})
export type IscsiPortal = z.infer<typeof IscsiPortal>

/** `address:port` the way LIO compares portals: address case-insensitive, port exact. */
export function portalKey(p: { address: string, port: number }): string {
  return `${p.address.toLowerCase()}:${p.port}`
}

// ---------------------------------------------------------------------------
// LUNs and backstores
// ---------------------------------------------------------------------------

/**
 * What a LUN is backed by, in ANAS's own vocabulary. Four tiers, and the last
 * two are deliberately NOT the same thing (story `iscsi.5`, live-proof F2):
 *
 * - `zvol`       — a ZFS volume, `/dev/zvol/<pool>/<vol>` (the `block` plugin).
 * - `file`       — a raw image on a dataset or an AHR pool (the `fileio` plugin).
 * - `foreign`    — a backing that POSITIVELY resolves onto something ANAS does
 *                  not manage: a plain block device, a pscsi/ramdisk backstore,
 *                  a file on non-ANAS storage. It is there, and it is not ours.
 * - `unresolved` — a backing that resolves onto NO known storage right now: the
 *                  pool is exported, the dataset is gone, the image file is
 *                  absent. This is the boot-restore hole, not a foreign object,
 *                  and it must never be read as one — a file LUN on an exported
 *                  pool used to flip its own ANAS target to hands-off, which is
 *                  precisely the state the operator needs the tools for.
 *
 * The dividing line is existence, not naming: `unresolved` is only ever reported
 * when the backing path has actually been checked and is NOT there.
 */
export const IscsiLunKind = z.enum(['zvol', 'file', 'foreign', 'unresolved'])
export type IscsiLunKind = z.infer<typeof IscsiLunKind>

/** The backstore plugins LIO exposes. ANAS only ever creates the first two. */
export const ISCSI_BACKSTORE_PLUGINS = ['block', 'fileio', 'pscsi', 'ramdisk', 'user'] as const

/**
 * The attribute subset ANAS surfaces and (from `iscsi.4`) sets. LIO carries ~35
 * attributes per backstore; these five are the ones that change what an
 * initiator sees or what the storage does:
 *
 * - `emulateTpu` / `emulateTpws` — thin reclaim (UNMAP / WRITE SAME). Both ship
 *   OFF on both kinds (GT-26).
 * - `blockSize` — settable only BEFORE the backstore is mapped (GT-27), so it is
 *   a create-time choice and read-only thereafter.
 * - `writeBack` — the write cache. `fileio` ships write-back ON (GT-26), which
 *   is a crash-data-loss default, so the value has to be visible.
 * - `maxUnmapLbaCount` — the fileio default of 8192 (4 MiB) makes a whole-device
 *   discard fail outright (GT-30).
 *
 * Every field is optional: attributes are read from configfs, and a backstore
 * whose backing device went missing at boot restore has no configfs object at
 * all. Later daemons may add fields here; a client must tolerate that.
 */
export const IscsiLunAttributes = z.object({
  emulateTpu: z.boolean().optional(),
  emulateTpws: z.boolean().optional(),
  blockSize: z.number().int().positive().optional(),
  writeBack: z.boolean().optional(),
  maxUnmapLbaCount: z.number().int().nonnegative().optional(),
})
export type IscsiLunAttributes = z.infer<typeof IscsiLunAttributes>

/**
 * One LUN of one target.
 *
 * `serial` is the load-bearing field. LIO derives every identity an initiator
 * sees — the SCSI unit serial, the NAA WWN, both `/dev/disk/by-id` links, and
 * therefore **the PVE volid of any VM disk on this LUN** — from the backstore's
 * `wwn` (GT-14/GT-45). `wwn` is a CREATE-ONLY parameter with no `set` verb
 * (GT-16), and attributes are NOT carried across a recreate either (GT-18), so
 * every path that recreates a backstore has to replay `{serial, attributes}`.
 * That is why both travel together in this shape.
 *
 * `name` is not decoration: with `emulate_model_alias=1` and
 * `export_backstore_name_as_model=true` the backstore name IS the SCSI model
 * string the initiator reports and part of the VPD 0x83 designator (GT-15).
 *
 * `backingPath` is always the STABLE path (`/dev/zvol/<pool>/<vol>`, or the
 * image file). A `zdN` kernel name is never stored or matched — those numbers
 * move across a reboot (GT-48).
 */
export const IscsiLun = z.object({
  /** LUN number within the TPG — the `n` in `/v1/iscsi/targets/:iqn/luns/:n`. */
  index: z.number().int().nonnegative(),
  /** Backstore name = the SCSI model string initiators see. */
  name: z.string(),
  kind: IscsiLunKind,
  /** LIO backstore plugin (`block`, `fileio`, …) — see ISCSI_BACKSTORE_PLUGINS. */
  plugin: z.string(),
  /** Stable backing path: `/dev/zvol/<pool>/<vol>` or the image file. */
  backingPath: z.string(),
  /** Size in bytes; null when it could not be determined. */
  size: z.number().int().nonnegative().nullable(),
  /** SCSI unit serial (the backstore `wwn`), `T10 VPD…` prefix stripped. */
  serial: z.string().nullable(),
  attributes: IscsiLunAttributes,
  /** Initiator IQNs with a live session that maps this LUN. */
  connectedInitiators: z.array(z.string()),
  /**
   * Is the backstore live in configfs? False means the persisted config has this
   * LUN but the kernel does not — the GT-21 restore hole.
   */
  present: z.boolean(),
  /**
   * The saved configuration has this LUN and the live tree does not. Absent =
   * the LUN is in the live tree. `present` is false here too, but `present` is
   * also false for a live LUN whose backstore was not found live.
   */
  savedOnly: z.literal(true).optional(),
  /**
   * Does `backingPath` resolve on this node? A `zfs rename` under a live LUN
   * succeeds silently and leaves a dangling `udev_path` (GT-40), so a LUN whose
   * backing path does not resolve is BROKEN, not foreign. `null` when unchecked.
   */
  backingExists: z.boolean().nullable(),
  /** The ZFS pool the backing object lives on, when it resolves onto one. */
  pool: z.string().optional(),
  /** The ZFS dataset (zvol or the file's dataset), when it resolves onto one. */
  dataset: z.string().optional(),
  /**
   * cr3: true when an ACL that maps this LUN has a session that could not be
   * read (its configfs `info` was unreadable or said neither thing it always
   * says) — `connectedInitiators` is then a floor, not the answer, and every
   * session gate refuses. Absent = every mapped ACL's session was read. An
   * older panel ignores it.
   */
  connectedInitiatorsUnknown: z.boolean().optional(),
  /**
   * cr3: an image FILE whose dataset could not be judged — the ZFS mountpoint
   * table could not be read, so whether the file sits inside PVE's footprint
   * is unknown. Never "not PVE's" for a change to the backing (destroy,
   * resize refuse) and never "foreign" for the target. An older panel ignores it.
   */
  backingOwnershipUnknown: z.boolean().optional(),
})
export type IscsiLun = z.infer<typeof IscsiLun>

// ---------------------------------------------------------------------------
// Initiator ACLs
// ---------------------------------------------------------------------------

/**
 * An explicit initiator ACL. Under explicit ACLs — the only mode ANAS uses —
 * CHAP lives on the ACL, not the TPG (GT-32).
 *
 * There is NO secret here and there never will be. LIO keeps CHAP secrets in
 * plaintext in configfs and in saveconfig.json (GT-12/GT-35); the parser reduces
 * them to `credentialsSet` booleans and drops the values on the floor.
 */
export const IscsiAcl = z.object({
  initiatorIqn: z.string(),
  /** Incoming (one-way) CHAP username. Not a secret — sent in the clear. */
  chapUserid: z.string().nullable(),
  /** True when an incoming CHAP secret is set. NEVER the secret itself. */
  chapCredentialsSet: z.boolean(),
  /** Mutual (target-authenticates-to-initiator) CHAP username. */
  mutualUserid: z.string().nullable(),
  /** True when a mutual CHAP secret is set. NEVER the secret itself. */
  mutualCredentialsSet: z.boolean(),
  /**
   * LIO's `authenticate_target` flag — set automatically when a mutual secret is
   * written. Absent when the flag could not be read.
   */
  authenticateTarget: z.boolean().optional(),
  /**
   * own.4(e): true when one of the ACL's four CHAP value files could not be
   * read — `chapUserid`, `chapCredentialsSet`, `mutualUserid` and
   * `mutualCredentialsSet` are then placeholders for unknown (null / false),
   * NOT answers, and a stored secret may or may not exist. The update route
   * refuses an edit that would leave any of the four to the placeholder side,
   * and the panel says the secret could not be read instead of labelling the
   * field as if none were stored. Absent = all four reads succeeded. An older
   * panel ignores it.
   */
  authUnreadable: z.boolean().optional(),
  /** TPG LUN indexes mapped into this ACL. */
  mappedLuns: z.array(z.number().int().nonnegative()),
})
export type IscsiAcl = z.infer<typeof IscsiAcl>

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

/** One TCP connection inside a session. */
export const IscsiSessionConnection = z.object({
  cid: z.number().int().nonnegative(),
  address: z.string(),
  /** Raw LIO connection state, e.g. `TARG_CONN_STATE_LOGGED_IN`. */
  state: z.string(),
})
export type IscsiSessionConnection = z.infer<typeof IscsiSessionConnection>

/**
 * A live iSCSI session, read from `acls/<initiator IQN>/info`.
 *
 * NOT from `dynamic_sessions` — that file only lists sessions of dynamically
 * generated ACLs (`generate_node_acls=1`), which ANAS never uses, so under the
 * design ANAS has chosen it is always empty (GT-38).
 *
 * `targetcli sessions detail`'s `(NOT AUTHENTICATED)` label is deliberately NOT
 * surfaced: it reflects `authenticate_target` (mutual CHAP), not whether the
 * initiator authenticated, and a one-way-CHAP session prints it (GT-39).
 */
export const IscsiSession = z.object({
  initiatorIqn: z.string(),
  /** InitiatorAlias — cosmetic, chosen by the initiator. */
  initiatorAlias: z.string().nullable(),
  targetIqn: z.string(),
  tpgTag: z.number().int().nonnegative(),
  /** LIO session id; null when the info block did not carry one. */
  sessionId: z.number().int().nonnegative().nullable(),
  /** Raw LIO session state, e.g. `TARG_SESS_STATE_LOGGED_IN`. */
  state: z.string(),
  connections: z.array(IscsiSessionConnection),
  /** TPG LUN indexes this initiator's ACL maps. */
  mappedLuns: z.array(z.number().int().nonnegative()),
})
export type IscsiSession = z.infer<typeof IscsiSession>

// ---------------------------------------------------------------------------
// Targets
// ---------------------------------------------------------------------------

/** TPG-level switches that decide who can see and reach the target. */
export const IscsiTargetSecurity = z.object({
  /** `authentication=1` — CHAP enforced (per-ACL under explicit ACLs). */
  authentication: z.boolean(),
  /** `generate_node_acls=1` — LIO demo mode. ANAS never turns this on. */
  generateNodeAcls: z.boolean(),
  /** `demo_mode_discovery=1` — SendTargets discovery open to anyone (GT-31). */
  demoModeDiscovery: z.boolean(),
})
export type IscsiTargetSecurity = z.infer<typeof IscsiTargetSecurity>

/** The grid row: one target, enough to list it without reading its detail. */
/**
 * The PVE-firewall advisory on a target's detail (story `iscsi.6`).
 *
 * ANAS NEVER writes a firewall rule — `pve-firewall status` and the `.fw` files
 * are read, and the operator is pointed at PVE. Fail-open in both directions:
 * `enabled: null` means the check itself could not run (no `pve-firewall`
 * binary, an unreadable file) and `admits3260: null` means the rules could not
 * be read. An advisory is only ever raised on a POSITIVE "the firewall is
 * enabled AND nothing readable admits 3260/tcp".
 */
export const IscsiFirewallAdvisory = z.object({
  /** Is PVE's firewall enabled on this node? Null = could not tell. */
  enabled: z.boolean().nullable(),
  /** Does any readable rule admit 3260/tcp inbound? Null = could not tell. */
  admits3260: z.boolean().nullable(),
  /** The one-line advisory, or null when there is nothing to say. */
  advisory: z.string().nullable(),
})
export type IscsiFirewallAdvisory = z.infer<typeof IscsiFirewallAdvisory>

export const IscsiTargetSummary = z.object({
  iqn: z.string(),
  /** The `:<name>` half for an ANAS target; null for a foreign one. */
  name: z.string().nullable(),
  ownership: IscsiOwnership,
  ownershipReason: IscsiOwnershipReason,
  /** One sentence explaining the ownership verdict. */
  ownershipDetail: z.string(),
  /** TPG tag — ANAS creates exactly one TPG per target (tag 1). */
  tpgTag: z.number().int().nonnegative(),
  /** TPG `enable` flag: 0 refuses new logins (the listener stays — GT-37). */
  enabled: z.boolean(),
  portals: z.array(IscsiPortal),
  lunCount: z.number().int().nonnegative(),
  aclCount: z.number().int().nonnegative(),
  sessionCount: z.number().int().nonnegative(),
  /**
   * cr3: true when the session of at least one live ACL could not be read, so
   * `sessionCount` is a floor, not the count — the panel shows it as unknown
   * and every session gate refuses. Absent = every session was read. An older
   * panel ignores it.
   */
  sessionsUnknown: z.boolean().optional(),
  /**
   * cr3: configfs directories of this target that exist and could not be
   * listed (TPGs, portals, LUNs, ACLs) — what they hold is UNKNOWN, never
   * "none". The node is degraded and no change is made until they read.
   * Absent when every directory read. An older panel ignores it.
   */
  configfsUnreadable: z.array(z.string()).optional(),
  security: IscsiTargetSecurity,
  /** Live in configfs? False = persisted but not restored. */
  present: z.boolean(),
  /** Persisted in saveconfig.json? False = live but would not survive a boot. */
  persisted: z.boolean(),
  /** Count of this target's saveconfig LUNs with no configfs counterpart. */
  missingLunCount: z.number().int().nonnegative(),
  /** Count of this target's portals no live interface carries. */
  portalsWithoutInterfaceCount: z.number().int().nonnegative(),
})
export type IscsiTargetSummary = z.infer<typeof IscsiTargetSummary>

/**
 * A target portal group BEYOND the first (cr3, ISCSI-H2). ANAS creates exactly
 * one TPG per target, and the target's own fields describe the lowest-tagged
 * one; a target given a second TPG by hand still has LUNs, holes and sessions
 * there, and the health diff, the held-by-LUN claims, the served serials and
 * every session gate must see them. ANAS refuses to change such a target.
 */
export const IscsiTpgDetail = z.object({
  tpgTag: z.number().int().nonnegative(),
  enabled: z.boolean(),
  /** Live in configfs? */
  present: z.boolean(),
  /** In saveconfig.json? */
  persisted: z.boolean(),
  portals: z.array(IscsiPortal),
  luns: z.array(IscsiLun),
  acls: z.array(IscsiAcl),
})
export type IscsiTpgDetail = z.infer<typeof IscsiTpgDetail>

/** The detail window: the summary plus everything hanging off the target. */
export const IscsiTargetDetail = IscsiTargetSummary.extend({
  luns: z.array(IscsiLun),
  acls: z.array(IscsiAcl),
  /** Every live session, of EVERY TPG (each names its `tpgTag`). */
  sessions: z.array(IscsiSession),
  /**
   * cr3 (ISCSI-H2): every TPG after the first, present only when the target
   * has more than one. Optional and additive: an older panel ignores it.
   */
  otherTpgs: z.array(IscsiTpgDetail).optional(),
  /**
   * PVE-firewall advisory (story `iscsi.6`) — a portal can listen perfectly and
   * still be unreachable because `pve-firewall` drops 3260/tcp. ANAS reads the
   * firewall and says so; it never edits a rule. Optional and additive: an
   * older daemon omits it and the detail window shows nothing (version skew).
   */
  firewall: IscsiFirewallAdvisory.optional(),
})
export type IscsiTargetDetail = z.infer<typeof IscsiTargetDetail>

// ---------------------------------------------------------------------------
// Availability — "not installed" is a first-class state, never an error
// ---------------------------------------------------------------------------

/**
 * Whether the LIO stack is even here. A node without `targetcli-fb` has no
 * configfs target tree and no saveconfig.json; every iSCSI read reports that
 * honestly and returns empty collections rather than failing, so the rest of
 * ANAS keeps working on a node that serves no block storage.
 */
export const IscsiAvailability = z.object({
  /** True when the LIO target stack is usable (configfs target tree present). */
  installed: z.boolean(),
  /** Is `/sys/kernel/config/target/` present? */
  configfsPresent: z.boolean(),
  /** Is `/etc/rtslib-fb-target/saveconfig.json` present and parseable? */
  saveconfigPresent: z.boolean(),
  /** One sentence when `installed` is false; absent otherwise. */
  reason: z.string().optional(),
})
export type IscsiAvailability = z.infer<typeof IscsiAvailability>

/** `GET /v1/iscsi/targets`. */
export const IscsiTargetList = IscsiAvailability.extend({
  targets: z.array(IscsiTargetSummary),
  /**
   * The node's OWN initiator IQN, from `/etc/iscsi/initiatorname.iscsi`.
   *
   * The "Add this node" door in the create/edit dialog fills an ACL row with
   * it: the node is an ordinary initiator, and its own IQN is the one an
   * operator is most likely to mean. `null` when the file is absent,
   * unreadable or holds no legal name — open-iscsi may simply not be installed.
   * Optional and ADDITIVE (version-skew ruling): an older daemon omits it and
   * the UI hides the button and renders today's screen.
   */
  nodeInitiatorIqn: z.string().nullable().optional(),
})
export type IscsiTargetList = z.infer<typeof IscsiTargetList>

/** `GET /v1/iscsi/sessions` — every live session on the node. */
export const IscsiSessionList = IscsiAvailability.extend({
  sessions: z.array(IscsiSession),
})
export type IscsiSessionList = z.infer<typeof IscsiSessionList>

// ---------------------------------------------------------------------------
// Health — the saveconfig ⟷ configfs diff
// ---------------------------------------------------------------------------

/**
 * What a restore mark on a LUN's (or an unmapped backstore's) volume means NOW
 * (cr3.lunrestore): `in-progress` — a whole-image restore job is running onto
 * it; `interrupted` — a mark and no running job: the restore did not finish and
 * the object holds a partial image; `unverified` — the client reported the
 * image complete but its size could not be confirmed; `unreadable` — the mark
 * could not be read (never read as "no mark").
 */
export const IscsiRestoreMarkState = z.enum(['in-progress', 'interrupted', 'unverified', 'unreadable'])
export type IscsiRestoreMarkState = z.infer<typeof IscsiRestoreMarkState>

/**
 * What Repair can do with one hole (a LUN in the saved
 * configuration and missing from the live tree), decided in ONE place
 * (`holeRepairVerdict`, services/iscsi-hole.ts) and read by Repair, the save
 * gate, the warnings and the panel. The first state that holds, in this order:
 *  - `foreign-target`: the target is not ANAS's; ANAS never writes to it.
 *  - `target-hands-off`: an ANAS target ANAS will not write to (a TPG added
 *    by hand, a LUN whose backing's owner could not be judged).
 *  - `record-incomplete`: the saved record cannot be replayed (a name, serial,
 *    ACL name or backing path targetcli cannot be handed; fileio with no size).
 *  - `placeholder`: the path holds a 0-byte placeholder, not the image.
 *  - `backing-absent`: the backing is not on this node.
 *  - `backing-unreadable`: ANAS could not check the backing (whether it is
 *    there, or which device it names): unknown, never absent or present.
 *  - `backstore-live`: a live backstore of this name and plugin still
 *    exists, and ANAS cannot show it is the saved one; Repair would create it
 *    a second time.
 *  - `device-served-elsewhere`: the block path names a device LIO already
 *    serves under another backstore.
 *  - `restore-mark`: the backing carries a restore mark, the mark could not
 *    be read, or a restore is writing it.
 *  - `ready`: Repair puts it back with its saved serial and attributes; or,
 *    with `savedBackstoreLive`, it maps the hole's still-live saved backstore
 *    back as the LUN.
 * A state outside this list is a newer daemon's; a reader shows it as
 * unknown (ANAS.knownEnum).
 */
export const IscsiHoleRepairState = z.enum(['ready', 'foreign-target', 'target-hands-off', 'record-incomplete', 'placeholder', 'backing-absent', 'backing-unreadable', 'backstore-live', 'device-served-elsewhere', 'restore-mark'])
export type IscsiHoleRepairState = z.infer<typeof IscsiHoleRepairState>

export const IscsiHoleRepair = z.object({
  state: IscsiHoleRepairState,
  /**
   * The hole's own sentence for this state; its form is fixed per state (a clause for record-incomplete,
   *  backing-unreadable, backstore-live, device-served-elsewhere and restore-mark; full sentences otherwise).
   */
  detail: z.string(),
  /** The verdict as one whole sentence for a person: what Repair will do with this hole, or why it will not and what to do. Set by every daemon that sets `state`. */
  advice: z.string().optional(),
  /** `restore-mark` only: what the mark, or the job record, says now. */
  restoreMark: IscsiRestoreMarkState.optional(),
  /** `restore-mark` only: where the mark is (the volume, or the image file); null when it could not be read off the path. */
  markOn: z.string().nullable().optional(),
  /** `ready` and `restore-mark` only: the hole's backstore is still live and ANAS showed it is the saved one (same plugin, name, backing path and serial, and the path names the object it holds). On `ready`, Repair maps it back and creates nothing. */
  savedBackstoreLive: z.literal(true).optional(),
})
export type IscsiHoleRepair = z.infer<typeof IscsiHoleRepair>

/**
 * A LUN that `saveconfig.json` records but configfs does not have: the boot
 * restore skipped it because its backing device was missing, and reported
 * SUCCESS anyway (GT-20/GT-21). Nothing in systemd catches this; the diff is the
 * only detector.
 */
export const IscsiMissingLun = z.object({
  targetIqn: z.string(),
  tpgTag: z.number().int().nonnegative(),
  lunIndex: z.number().int().nonnegative(),
  backstoreName: z.string(),
  plugin: z.string(),
  /** The backing path the restore could not open. */
  backingPath: z.string(),
  /** Does that path exist now? Null when it could not be checked. */
  backingExists: z.boolean().nullable(),
  /**
   * The path holds a PLACEHOLDER right now — a 0-byte file `targetctl restore`
   * created for itself, or a file on the wrong filesystem (story `iscsi.8`).
   *
   * It is the difference between "your image is not here" and "something that
   * looks like your image is here and it is empty", and it survives the
   * quarantine: once ANAS has unmapped a stub the LUN is an ordinary hole, and
   * without this the card would stop saying what actually happened. Derived
   * fresh from the filesystem on every read — no state is kept.
   */
  stubBacking: z.boolean().optional(),
  /**
   * cr3 (ISCSI-L7, ruled 2026-11-14): whose target the hole is in. A hole in
   * a FOREIGN target still degrades the node (a save is node-wide and would
   * erase that target's saved LUN), but Repair never writes to it. Absent
   * from an older daemon. An older panel ignores it.
   */
  targetOwnership: IscsiOwnership.optional(),
  /**
   * Repair's verdict on this hole. Absent from an older daemon, and
   * when the read gathered no I/O facts for it (no job view: the save gate's
   * internal read, the boot scan). An older panel ignores it.
   */
  repair: IscsiHoleRepair.optional(),
})
export type IscsiMissingLun = z.infer<typeof IscsiMissingLun>

/**
 * A configured portal whose address no interface on this node carries. LIO binds
 * such a portal happily, shows it `[OK]`, keeps it across a service restart and
 * never logs a word (GT-24) — so ANAS computes this by diffing the configured
 * addresses against the node's own.
 */
export const IscsiPortalWithoutInterface = z.object({
  targetIqn: z.string(),
  tpgTag: z.number().int().nonnegative(),
  address: z.string(),
  port: z.number().int().positive(),
})
export type IscsiPortalWithoutInterface = z.infer<typeof IscsiPortalWithoutInterface>

/**
 * A target that restored with NONE of its LUNs — the whole-pool-late case
 * (GT-21): the target comes up, the TPG is enabled, all three portals listen,
 * an initiator logs in successfully and sees no disks at all. systemd reported
 * success throughout.
 *
 * It is a separate finding from the per-LUN holes it is made of, because the
 * consequence is different in kind: one missing LUN is a disk that vanished,
 * every missing LUN is a target that is lying about being ready.
 */
export const IscsiTargetServingNothing = z.object({
  targetIqn: z.string(),
  tpgTag: z.number().int().nonnegative(),
  /** How many LUNs the SAVED configuration has for this target. */
  persistedLunCount: z.number().int().nonnegative(),
  /** Is the TPG accepting logins while it has nothing behind it? */
  enabled: z.boolean(),
})
export type IscsiTargetServingNothing = z.infer<typeof IscsiTargetServingNothing>

/**
 * A fileio LUN that is being served over a PLACEHOLDER file (story `iscsi.8`).
 *
 * The worst finding of the 0.3.0 wave-2 live proof (F2): `targetctl restore`
 * does not skip a fileio backing whose file is missing — it **creates** the file
 * at the recorded size, as long as the mountpoint DIRECTORY still exists. A
 * filesystem that failed to mount, or mounted late, therefore yields a LUN that
 * is `ACTIVATED`, the right size, carrying the right serial, and full of zeros.
 * Nothing is missing, so the restore diff has nothing to report, and the only
 * signal that moves points the wrong way (the LUN's backing no longer resolves
 * onto ANAS storage, so ownership used to flip to `foreign` at the exact moment
 * the target needed managing).
 *
 * Two independent signals, either of which is enough to call a backing a stub:
 *
 *  - **`zeroSized`** — the file is 0 bytes while the saved configuration says it
 *    is bigger. ANAS creates image files with `ftruncate`, so a real (even
 *    completely sparse) image always reports its full `st_size`; only LIO's
 *    placeholder is 0.
 *  - **`wrongMount`** — the filesystem that actually contains the file
 *    (`findmnt`, longest prefix) is not the mountpoint of the ZFS dataset or AHR
 *    pool the path belongs to, i.e. the parent filesystem is holding a file that
 *    should live one mount deeper.
 *
 * A stub is never served: ANAS unmaps that LUN and deletes the stub backstore
 * (`quarantined`), leaving the persisted record alone so the hole becomes an
 * ordinary `missingLuns` entry that Repair puts back — with the same serial and
 * attributes — once the filesystem is mounted again.
 */
export const IscsiStubLun = z.object({
  targetIqn: z.string(),
  tpgTag: z.number().int().nonnegative(),
  lunIndex: z.number().int().nonnegative(),
  backstoreName: z.string(),
  /** The image path LIO is serving. */
  backingPath: z.string(),
  /** The size the saved configuration records for it. */
  persistedSize: z.number().int().nonnegative(),
  /** The file's real `st_size`; null when it could not be read. */
  actualSize: z.number().int().nonnegative().nullable(),
  /** The mount that actually contains the file; null when it is unknown. */
  containingMount: z.string().nullable(),
  /** The mountpoint of the dataset/pool the path belongs to; null when unknown. */
  expectedMount: z.string().nullable(),
  /** Signal 1: 0 bytes against a persisted size greater than 0. */
  zeroSized: z.boolean(),
  /** Signal 2: the containing mount is not the expected one. */
  wrongMount: z.boolean(),
  /**
   * Whose target the stub is on (F1). The stub verdict itself is ownership-blind
   * — a placeholder is reported wherever it is served — but only an ANAS-owned
   * stub raises `degraded` and gates ANAS mutations, because the quarantine acts
   * ONLY on ANAS-owned stubs (issue #54): a foreign stub ANAS will never touch,
   * so making it refuse every other mutation node-wide accomplishes nothing.
   */
  ownership: IscsiOwnership,
  /** Did ANAS take this LUN offline in this pass? */
  quarantined: z.boolean(),
  /** Was the 0-byte placeholder file removed? Only ever when BOTH signals agree. */
  fileRemoved: z.boolean(),
})
export type IscsiStubLun = z.infer<typeof IscsiStubLun>

/**
 * An ANAS-owned target whose TPG is DISABLED — it is serving nothing (live-proof
 * F12).
 *
 * ANAS creates targets enabled and only ever disables one deliberately: the
 * whole-image restore door takes the TARGET offline for the duration (LIO's
 * enable flag lives on the TPG, not the LUN) and, after a mid-stream failure,
 * LEAVES it disabled on purpose — a half-written LUN must not be served, and
 * re-enabling is the operator's acknowledgement. That decision is correct and it
 * was invisible: the job that made it is ephemeral by design, so nothing on the
 * dashboard said the target was dark.
 */
export const IscsiDisabledTarget = z.object({
  targetIqn: z.string(),
  tpgTag: z.number().int().nonnegative(),
  /** How many LUNs are behind the disabled TPG. */
  lunCount: z.number().int().nonnegative(),
  /**
   * Why, when a retained job says so — the partially-written image restore that
   * left it disabled. Absent when nothing recorded a reason (journald is
   * forensics, never correctness: ANAS stores no state to remember this).
   */
  detail: z.string().optional(),
})
export type IscsiDisabledTarget = z.infer<typeof IscsiDisabledTarget>

/**
 * The ZFS user property a whole-image restore sets on the VOLUME it writes
 * (cr3.lunrestore, operator ruling 2026-11-14: "the failed restore should
 * leave some kind of breadcrumb"). Set before the first byte is written,
 * removed (`zfs inherit`) only once the image is complete and its size
 * verified, by the Enable confirm that accepts a partial image, or replaced by
 * the next restore onto the object. A fact on the object itself (the
 * `anas:schedule` stamp's family, ident.1), never shadow state. Ground truth
 * (ZFS 2.4.2, captured 2026-11-15): it survives a full overwrite of the device
 * and a rollback, does not travel with a plain `zfs send` or onto a clone, and
 * `zfs inherit` clears it.
 */
export const RESTORE_MARK_PROPERTY = 'anas:restore'

/**
 * The value of {@link RESTORE_MARK_PROPERTY}: what was being restored and since
 * when. JSON, bounded, validated on read: a value that does not parse is still
 * a mark ("a restore was started here; its details could not be read").
 * `state`: `writing` from before the first byte until the verify; `unverified`
 * when the client reported the image complete but its size could not be
 * confirmed (nothing may treat such an image as good).
 */
export const RestoreMark = z.object({
  v: z.literal(1),
  repo: z.string().min(1).max(128),
  ns: z.string().max(256).optional(),
  snapshot: z.string().min(1).max(256),
  archive: z.string().min(1).max(128),
  /** ISO 8601 start of the restore. */
  started: z.string().min(1).max(40),
  state: z.enum(['writing', 'unverified']),
  /** Why the size was not verified (state `unverified` only). */
  reason: z.string().max(512).optional(),
})
export type RestoreMark = z.infer<typeof RestoreMark>

/**
 * The job error code a failed whole-image restore carries when it may have
 * left the backing holding an image that is not proven whole (cr3.lunrestore,
 * review2): `IMAGE_PARTIAL` — some of the image, or an unknown amount of it,
 * reached the backing; `IMAGE_UNVERIFIED` — the client reported the image
 * complete but ANAS could not confirm it (its size, or the flush to the medium).
 * A failure that provably wrote nothing carries neither.
 *
 * For a zvol the restore mark says the same on the object and outlives the
 * job. An image FILE carries no mark, so for a file backing this code on the
 * job ANAS still holds is the ONLY record: it lives in the daemon's job queue
 * and is gone after a restart of the daemon (or once the job is evicted: the
 * queue keeps a standing one past its job limit, up to a bound — review3 1).
 */
export const ImageRestoreFailureCode = z.enum(['IMAGE_PARTIAL', 'IMAGE_UNVERIFIED'])
export type ImageRestoreFailureCode = z.infer<typeof ImageRestoreFailureCode>

/**
 * Where a restore-mark row's verdict comes from (cr3.lunrestore, review2 D):
 * `mark` — the restore mark read off the volume (it outlives jobs, restarts
 * and reboots); `job` — this daemon's job records only: a restore RUNNING onto
 * the backing, or the retained failed restore onto an image FILE, which carries
 * no mark. A `job` verdict about a failed restore is forgotten when the ANAS
 * daemon restarts (or the job is evicted from the queue past its pin bound).
 */
export const IscsiRestoreMarkSource = z.enum(['mark', 'job'])
export type IscsiRestoreMarkSource = z.infer<typeof IscsiRestoreMarkSource>

/** One marked (or unreadable) backing, as the health read found it. */
export const IscsiRestoreMarkRow = z.object({
  backingPath: z.string(),
  /**
   * The volume the mark is on; null for an image file, whose mark is the
   * `trusted.anas.restore` extended attribute on the file itself (where the
   * filesystem it is on supports one).
   */
  dataset: z.string().nullable(),
  backstoreName: z.string(),
  /** The LUN, when a LUN maps the backstore; absent for an unmapped backstore. */
  targetIqn: z.string().optional(),
  tpgTag: z.number().int().nonnegative().optional(),
  lunIndex: z.number().int().nonnegative().optional(),
  state: IscsiRestoreMarkState,
  /** Where the verdict comes from: the mark on the volume, or this daemon's job records. */
  source: IscsiRestoreMarkSource,
  /** The mark's details; null when it did not parse, could not be read, or there is no mark. */
  mark: RestoreMark.nullable(),
  /** The restore job: the one running (`in-progress`), or the failed one a `job`-sourced verdict comes from. */
  job: z.string().optional(),
  /** One sentence: what is known. */
  detail: z.string(),
})
export type IscsiRestoreMarkRow = z.infer<typeof IscsiRestoreMarkRow>

/**
 * A LIVE backstore that no LUN in any target maps, on storage ANAS manages
 * (cr3.lunrestore).
 *
 * A new-LUN image restore creates its backstore, streams the image into the
 * backing, and maps the LUN only once the image is complete; so while it runs —
 * and after a daemon or node stop in that window — the backstore exists and is
 * mapped nowhere. A LUN deleted by hand with targetcli, its backstore kept,
 * looks the same. No initiator can see it (only a TPG LUN is a disk to an
 * initiator), so nothing is being served wrongly and the node is NOT degraded;
 * but its content may be incomplete, and it holds its backing (dataset and
 * pool verbs refuse on it), so it is reported with the ways out.
 *
 * Derived from configfs on every read — nothing is stored.
 */
export const IscsiUnmappedBackstore = z.object({
  /** The backstore name (the SCSI model string it would carry). */
  name: z.string(),
  /** `block` or `fileio`. */
  plugin: z.string(),
  /** The backing path (`udev_path`). */
  backingPath: z.string(),
  /** The unit serial it was created with; null when it could not be read. */
  serial: z.string().nullable(),
  /** Is the backstore in the saved configuration too (it comes back, unmapped, at boot)? Null when that is unknown. */
  persisted: z.boolean().nullable(),
  /**
   * A new-LUN image restore that is writing into it right now, as the caller's
   * job view says (`job <id>`). Absent when no running restore names it OR the
   * caller has no job view (the plain health read): never read as "none".
   */
  restoreInFlight: z.string().optional(),
  /** The restore mark on its volume, when there is one (or it could not be read). */
  restoreMark: IscsiRestoreMarkState.optional(),
})
export type IscsiUnmappedBackstore = z.infer<typeof IscsiUnmappedBackstore>

/**
 * A live/persisted divergence that is NOT a missing LUN: something exists in the
 * kernel that the persisted config does not describe (it would vanish at the
 * next boot), or the persisted backing path no longer matches the live one.
 */
export const IscsiForeignChangeKind = z.enum([
  'target-not-persisted',
  'target-not-restored',
  'lun-not-persisted',
  'backing-path-changed',
  'portal-not-persisted',
  'portal-not-restored',
])
export type IscsiForeignChangeKind = z.infer<typeof IscsiForeignChangeKind>

export const IscsiForeignChange = z.object({
  kind: IscsiForeignChangeKind,
  targetIqn: z.string(),
  /** One sentence naming what differs. */
  detail: z.string(),
})
export type IscsiForeignChange = z.infer<typeof IscsiForeignChange>

/**
 * `GET /v1/iscsi/health` — the persisted ⟷ live diff.
 *
 * Shaped so `collectIscsiWarnings` (story `iscsi.5`, `services/iscsi-warnings.ts`)
 * can turn it into dashboard cards without re-reading anything: each array
 * element already carries its own target reference and enough facts to render a
 * sentence.
 *
 * `degraded` is the guard `iscsi.4`/`iscsi.5` need before ever running
 * `saveconfig`: a save over an incomplete restore persists the hole and the LUN
 * is gone for good (GT-22). It is also the ONLY state in which
 * `POST /v1/iscsi/health/repair` has anything to do.
 */
export const IscsiHealth = IscsiAvailability.extend({
  missingLuns: z.array(IscsiMissingLun),
  /** Targets that came up with none of their saved LUNs (GT-21). */
  targetsServingNothing: z.array(IscsiTargetServingNothing),
  /**
   * fileio LUNs found to be serving a placeholder file, and what ANAS did about
   * them (story `iscsi.8`). Reported for the pass that FOUND them: once a stub
   * is quarantined it is an ordinary `missingLuns` hole on every later read.
   */
  stubLuns: z.array(IscsiStubLun),
  /** ANAS-owned targets whose TPG is disabled — serving nothing (F12). */
  disabledTargets: z.array(IscsiDisabledTarget),
  portalsWithoutInterface: z.array(IscsiPortalWithoutInterface),
  foreignChanges: z.array(IscsiForeignChange),
  /**
   * cr3.lunrestore: live backstores on ANAS storage that no LUN maps. Never
   * part of `degraded`. Absent from an older daemon; an older panel ignores it.
   */
  unmappedBackstores: z.array(IscsiUnmappedBackstore).optional(),
  /**
   * cr3.lunrestore: every LUN or unmapped backstore whose volume carries a
   * restore mark, or whose mark could not be read. Never part of `degraded`.
   * Absent when the caller did not read marks; an older panel ignores it.
   */
  restoreMarks: z.array(IscsiRestoreMarkRow).optional(),
  /**
   * True when the live config is known to be an INCOMPLETE restore (any missing
   * LUN, or a stub found in this pass). While this is true nothing may run
   * `saveconfig`.
   */
  degraded: z.boolean(),
  /**
   * True when the node's interface addresses could not be read, so
   * `portalsWithoutInterface` is "unknown", not "none" (fail-open).
   */
  interfacesUnknown: z.boolean(),
  /**
   * cr3 (ISCSI-L15): saveconfig.json is there but could not be read or
   * parsed — the reason. The diff above is then against NOTHING, not against
   * an empty saved configuration: `degraded` is true (a save now would
   * overwrite whatever the file holds) and Repair refuses. Absent when the
   * file read cleanly or is simply not there. An older panel ignores it.
   */
  saveconfigUnreadable: z.string().optional(),
  /**
   * cr3: every configfs directory (node-level or a target's) that exists and
   * could not be listed. The live side of the diff is then not known:
   * `degraded` is true, every change and Repair refuse. Absent when all read.
   */
  configfsUnreadable: z.array(z.string()).optional(),
  checkedAt: ISODateTime,
})
export type IscsiHealth = z.infer<typeof IscsiHealth>

// ===========================================================================
// Mutations (story `iscsi.4`) — the iSCSI menu's write half
// ===========================================================================
//
// Everything below is a REQUEST shape. Two rules run through all of them:
//
//  1. **No secret ever comes back.** A CHAP secret travels one way only. The
//     read shapes above carry `chapCredentialsSet` / `mutualCredentialsSet`
//     booleans and nothing else, and the daemon writes the secret straight into
//     configfs — never onto `targetcli`'s argv, never into journald (GT-35).
//  2. **value / null / omitted mean set / clear / keep** (the standing
//     dialog↔daemon ruling), applied per field. A collection field
//     (`portals`, `acls`) present at all is the COMPLETE desired set; absent
//     keeps what is there. That is what lets an untouched edit send nothing.

/** The 12–16 byte CHAP secret range initiators enforce and LIO does not. */
export const ISCSI_CHAP_SECRET_MIN_BYTES = 12
export const ISCSI_CHAP_SECRET_MAX_BYTES = 16

function utf8Length(s: string): number {
  return new TextEncoder().encode(s).length
}

/**
 * A CHAP secret, 12–16 bytes.
 *
 * LIO validates the length **not at all** — 1, 7, 8, 12, 16 and 20-character
 * secrets were all accepted and written to configfs verbatim (GT-34). The
 * 12–16-byte rule is a CLIENT rule (Windows enforces it, and an initiator that
 * refuses an 8-byte secret is indistinguishable from a wrong one at the target),
 * so if ANAS wants it, ANAS has to be the one enforcing it. It does, here, at
 * the boundary — once, for every caller.
 *
 * Measured in BYTES, not characters: the secret is written as UTF-8 into a
 * configfs file, and 16 characters of non-ASCII would overrun an initiator's
 * 16-byte field.
 */
/**
 * cr3 (ISCSI-L12): the kernel's ACL auth store compares the first four bytes
 * of a written value against `NULL` (`strncmp("NULL", page, 4)` in
 * iscsi_target_configfs.c) and CLEARS the credential when they match — so a
 * username or secret that merely STARTS with `NULL` is stored as "not set",
 * and CHAP login fails with nothing to say why. Refused at the boundary.
 * (Read from the kernel source; a node check settles the exact compare.)
 *
 * It is also what a clear WRITES: a zero-length write would store an EMPTY
 * credential and mark it as set, so clearing a CHAP value means writing `NULL`.
 */
export const LIO_AUTH_NULL = 'NULL'
/**
 * THE one rule for "is this stored CHAP value unset?" (cr3, ISCSI-L12) — the
 * kernel's own: empty, or anything that starts with `NULL`. The configfs
 * reader and the saveconfig parser both ask it, so they cannot disagree.
 */
export function lioAuthUnset(value: string): boolean {
  return value === '' || value.startsWith(LIO_AUTH_NULL)
}

const CHAP_NULL_PREFIX_MESSAGE = 'A CHAP username or secret may not start with \'NULL\' — LIO reads any value beginning with those four letters as "not set"'

export const IscsiChapSecret = z
  .string()
  .refine(s => !hasControlChars(s), 'Control characters are not allowed in a CHAP secret')
  .refine(s => !s.startsWith(LIO_AUTH_NULL), CHAP_NULL_PREFIX_MESSAGE)
  .refine(
    s => utf8Length(s) >= ISCSI_CHAP_SECRET_MIN_BYTES && utf8Length(s) <= ISCSI_CHAP_SECRET_MAX_BYTES,
    `A CHAP secret must be ${ISCSI_CHAP_SECRET_MIN_BYTES}–${ISCSI_CHAP_SECRET_MAX_BYTES} bytes (initiators enforce this range; the target does not)`,
  )

/**
 * A CHAP username. NOT a secret — it crosses the wire in the clear during the
 * CHAP exchange — but it is written into a configfs value file, so it is held
 * to printable non-space ASCII.
 */
export const IscsiChapUserid = z
  .string()
  .min(1)
  .max(255)
  // Printable ASCII, space excluded: U+0021 '!' through U+007E '~'. Spelled with
  // the escapes rather than the literal range so the bounds are unambiguous.
  .regex(/^[\u0021-\u007E]+$/, 'A CHAP username must be printable ASCII with no spaces')
  .refine(s => !s.startsWith(LIO_AUTH_NULL), CHAP_NULL_PREFIX_MESSAGE)

/**
 * How a target authenticates its initiators.
 *
 * - `none`        — ACLs only. An initiator not in the ACL list is refused at
 *                   login (`generate_node_acls=0`, LIO's default and the only
 *                   mode ANAS uses — GT-31).
 * - `chap`        — one-way CHAP: the initiator proves itself to the target.
 * - `mutual-chap` — both directions; LIO flips `authenticate_target` itself the
 *                   moment a mutual secret is written (GT-32).
 *
 * Under explicit ACLs the credentials live on the ACL, not the TPG: setting
 * `authentication=1` makes LIO ignore TPG-level userid/password entirely, and a
 * login with no PER-ACL credentials is refused even when the TPG carries a valid
 * pair (GT-32).
 */
export const IscsiAuthMode = z.enum(['none', 'chap', 'mutual-chap'])
export type IscsiAuthMode = z.infer<typeof IscsiAuthMode>

// ---------------------------------------------------------------------------
// Portal addresses
// ---------------------------------------------------------------------------

/** A dotted-quad shape; the range check is done per octet below. */
const IPV4_RE = /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/

/** A bracketed literal, `[…]` — how LIO STORES an IPv6 portal (GT-12/GT-13). */
const BRACKET_RE = /^\[(.+)\]$/

/** IPv6 link-local, `fe80::/10` — LIO refuses to create a portal on one (GT-25). */
const IPV6_LINK_LOCAL_RE = /^fe[89ab][0-9a-f]{0,2}:/i

/** IPv4 link-local, `169.254.0.0/16`. */
const IPV4_LINK_LOCAL_RE = /^169\.254\./

/** One IPv6 hextet. */
const HEXTET_RE = /^[0-9a-f]{1,4}$/i

/**
 * The wildcard listen addresses: a portal must never be bound to one (the
 * threat model), and targetcli's default portal is one (GT-8: `0.0.0.0:3260`).
 */
export const WILDCARD_ADDRESSES: ReadonlySet<string> = new Set(['0.0.0.0', '::'])

function isIpv4(s: string): boolean {
  if (!IPV4_RE.test(s))
    return false
  return s.split('.').every((o) => {
    const n = Number(o)
    return Number.isInteger(n) && n >= 0 && n <= 255 && String(n) === o
  })
}

/**
 * A pragmatic IPv6 literal check: hex groups separated by colons, at most one
 * `::` elision, an optional trailing dotted-quad, and no zone id (LIO has no
 * scope-id support, which is exactly why link-local fails — GT-25).
 */
function isIpv6(s: string): boolean {
  if (!s.includes(':') || s.includes('%'))
    return false
  const elisions = s.split('::').length - 1
  if (elisions > 1)
    return false
  const [head, tail] = elisions === 1 ? s.split('::') : [s, '']
  const split = (segment: string): string[] => (segment === '' ? [] : segment.split(':'))
  const all = [...split(head), ...split(tail)]
  if (all.includes(''))
    return false
  let groups = all.length
  const last = all.at(-1)
  if (last !== undefined && last.includes('.')) {
    // A trailing dotted-quad occupies two hextets (`::ffff:192.0.2.1`).
    if (!isIpv4(last))
      return false
    groups += 1
    all.pop()
  }
  if (!all.every(p => HEXTET_RE.test(p)))
    return false
  return elisions === 1 ? groups <= 7 : groups === 8
}

/** Strip the brackets LIO stores an IPv6 portal with. Idempotent. */
export function unbracketAddress(address: string): string {
  const trimmed = address.trim()
  return BRACKET_RE.exec(trimmed)?.[1] ?? trimmed
}

/** The family of an IP literal (bare or bracketed), or null when it is not one. */
export function ipFamily(address: string): 'inet' | 'inet6' | null {
  const bare = unbracketAddress(address)
  if (isIpv4(bare))
    return 'inet'
  if (isIpv6(bare))
    return 'inet6'
  return null
}

/**
 * A portal address: an IP LITERAL this node carries, never a hostname (LIO
 * binds addresses).
 *
 * Three things are refused here rather than downstream:
 *
 *  - **A hostname.** `targetcli` would resolve it and bind whatever came back,
 *    which is not a decision a storage target should make silently.
 *  - **A wildcard** (`0.0.0.0`, `::`). This is the epic's threat model in one
 *    line — a portal is bound to a CHOSEN address. It is also exactly what
 *    `auto_add_default_portal` creates behind ANAS's back on target create
 *    (GT-8), and which the create sequence deletes.
 *  - **A link-local address.** LIO refuses it outright ("Could not create
 *    NetworkPortal in configFS", exit 1) because it has no scope-id support
 *    (GT-25), so refusing it here turns an opaque failure into a sentence.
 *
 * The value is NORMALISED to the bare form: LIO stores an IPv6 portal bracketed
 * and an IPv4 one bare (GT-12), so brackets are stripped once, here.
 */
export const IscsiPortalAddress = z
  .string()
  .min(1)
  .max(64)
  .transform(s => unbracketAddress(s))
  .refine(
    s => !WILDCARD_ADDRESSES.has(s),
    'A portal must be bound to a specific address, never the wildcard — pick one of this node\'s addresses',
  )
  .refine(
    s => ipFamily(s) !== null,
    'Must be an IPv4 or IPv6 address literal (a portal binds an address, not a hostname)',
  )
  .refine(
    s => !IPV6_LINK_LOCAL_RE.test(s) && !IPV4_LINK_LOCAL_RE.test(s),
    'A link-local address cannot carry an iSCSI portal (LIO has no scope-id support and refuses it)',
  )

/** The IANA iSCSI port; LIO defaults to it and so does ANAS. */
export const ISCSI_DEFAULT_PORT = 3260

/** One requested network portal. */
export const IscsiPortalRequest = z.object({
  address: IscsiPortalAddress,
  port: z.number().int().min(1).max(65535).default(ISCSI_DEFAULT_PORT),
})
export type IscsiPortalRequest = z.infer<typeof IscsiPortalRequest>

// ---------------------------------------------------------------------------
// ACLs
// ---------------------------------------------------------------------------

/**
 * One explicit initiator ACL, as requested.
 *
 * The four credential fields follow the standing per-field contract exactly:
 * a **value** sets, **null** clears, and an **omitted** field keeps whatever is
 * there. That is what makes a secret rotation optional on an edit — the dialog
 * leaves the password box blank and simply does not send the key, the mounts
 * precedent — while still allowing an explicit "take the CHAP credentials off
 * this initiator" without deleting and recreating the ACL, which would drop its
 * session instantly and silently (GT-36).
 */
export const IscsiAclRequest = z.object({
  initiatorIqn: IscsiIqn,
  chapUserid: IscsiChapUserid.nullable().optional(),
  /** WRITE-ONLY. Never returned; written straight to configfs, never argv. */
  chapSecret: IscsiChapSecret.nullable().optional(),
  mutualUserid: IscsiChapUserid.nullable().optional(),
  /** WRITE-ONLY. Never returned; written straight to configfs, never argv. */
  mutualSecret: IscsiChapSecret.nullable().optional(),
})
export type IscsiAclRequest = z.infer<typeof IscsiAclRequest>

/** What an ACL must carry to be able to log in under a given auth mode. */
export interface IscsiAclCredentialState {
  chapUserid?: string | null
  chapSecret?: string | null
  mutualUserid?: string | null
  mutualSecret?: string | null
}

/**
 * Does this ACL carry what `auth` needs to be usable?
 *
 * Shared by the create-time schema refinement (nothing is stored yet, so the
 * request has to be complete) and by the daemon's edit path (where an omitted
 * secret means the stored one still stands), so "CHAP is on but this initiator
 * can never log in" is one rule, not two.
 */
export function aclSatisfiesAuth(acl: IscsiAclCredentialState, auth: IscsiAuthMode): boolean {
  if (auth === 'none')
    return true
  const oneWay = !!acl.chapUserid && !!acl.chapSecret
  if (auth === 'chap')
    return oneWay
  return oneWay && !!acl.mutualUserid && !!acl.mutualSecret
}

/** The sentence a caller gets when an ACL could not log in under `auth`. */
export function aclAuthRequirement(auth: IscsiAuthMode): string {
  return auth === 'mutual-chap'
    ? 'mutual CHAP needs a username and a secret in BOTH directions on every initiator ACL'
    : 'CHAP needs a username and a secret on every initiator ACL — under explicit ACLs LIO ignores TPG-level credentials entirely'
}

/**
 * The sentence an EMPTY initiator ACL list earns — one definition, two doors.
 *
 * ANAS creates every target with `demo_mode_discovery=0` and
 * `generate_node_acls=0`, so discovery answers nothing for a target nobody is
 * listed on: `iscsiadm -m discovery` says "No portals found" and the PVE
 * Add-Storage scan finds nothing, with nothing on the node to explain why. The
 * create route REFUSES an empty list with this sentence (a guiding 400), and an
 * edit that removes the LAST ACL carries it as a WARNING on the job result
 * (the operator may be mid-reconfigure, so the door stays open). `guide, don't
 * just warn` — the refusal says what to do next, and `nodeInitiatorIqn` is the
 * most likely answer.
 */
export function emptyAclsSentence(nodeInitiatorIqn: string | null): string {
  const tail = nodeInitiatorIqn ? ` (this node's own is ${nodeInitiatorIqn})` : ''
  return `A target needs at least one initiator ACL — discovery is closed to initiators not listed here (demo mode is off), so a target with no ACLs is invisible to everyone; add the initiator IQN of each host that should see it${tail}`
}

/**
 * The sentence a GROWN LUN-backed volume earns — one definition, two doors.
 *
 * A ZFS volume that backs an iSCSI LUN can be grown from either door: the
 * iSCSI screen's LUN resize (the zvol grows live, GT-28) and the Datasets
 * screen's Resize Volume (`zfs set volsize=`, the iscsi.8-allowed path under a
 * live session). Both doors hand the operator back a job that SUCCEEDED — and
 * then nothing. The grow is real at the LUN and at the initiators, but a
 * RUNNING VM still sees the old size: QEMU keeps the disk open at the size it
 * first saw, a reboot INSIDE the guest does not reopen it, and Proxmox's own
 * Resize button refuses to touch an iSCSI LUN at all. Verified on a real node
 * 2026-08-26 — the guest-side steps (power-cycle or `block_resize`, then
 * growpart + resize2fs in the guest) are the half the operator never finds on
 * their own, so the sentence says them. Plain ASCII on purpose: it rides job
 * results, logs and notifications, not just the UI.
 */
export function lunGrowGuidance(newSize: number): string {
  return `The LUN and this node's initiators now see ${fmtBytes(newSize)}. `
    + 'A RUNNING VM keeps the old size until QEMU reopens the disk: '
    + 'power-cycle it (a reboot inside the guest is not enough) or run `block_resize` from `qm monitor`, '
    + 'and the partition and filesystem inside the guest must then be grown there (e.g. growpart + resize2fs). '
    + 'Proxmox\'s own Resize button cannot resize an iSCSI LUN.'
}

// ---------------------------------------------------------------------------
// Targets
// ---------------------------------------------------------------------------

/**
 * `POST /v1/iscsi/targets`.
 *
 * `name` is the user-facing half; the IQN is GENERATED from it by `anasIqn` and
 * is immutable afterwards — LIO has no rename (GT-10), so a "rename" is a new
 * target and the dialog says so.
 */
export const CreateIscsiTargetRequest = z
  .object({
    name: IscsiTargetName,
    /** At least one — a target with no portal listens nowhere. */
    portals: z.array(IscsiPortalRequest).min(1, 'A target needs at least one portal'),
    auth: IscsiAuthMode.default('none'),
    acls: z.array(IscsiAclRequest).default([]),
  })
  .superRefine((req, ctx) => {
    const seen = new Set<string>()
    for (const p of req.portals) {
      const key = portalKey(p)
      if (seen.has(key))
        ctx.addIssue({ code: 'custom', path: ['portals'], message: `Portal ${p.address}:${p.port} is listed twice` })
      seen.add(key)
    }
    const iqns = new Set<string>()
    for (const a of req.acls) {
      if (iqns.has(a.initiatorIqn))
        ctx.addIssue({ code: 'custom', path: ['acls'], message: `Initiator ${a.initiatorIqn} is listed twice` })
      iqns.add(a.initiatorIqn)
      if (!aclSatisfiesAuth(a, req.auth)) {
        ctx.addIssue({
          code: 'custom',
          path: ['acls'],
          message: `Initiator ${a.initiatorIqn} would never be able to log in: ${aclAuthRequirement(req.auth)}`,
        })
      }
    }
  })
export type CreateIscsiTargetRequest = z.infer<typeof CreateIscsiTargetRequest>

/**
 * `PUT /v1/iscsi/targets/:iqn`.
 *
 * Every field is optional and OMISSION MEANS KEEP, so an untouched edit sends
 * `{}` and rewrites nothing. A collection that IS present is the complete
 * desired set — the daemon diffs it against the live one and issues only the
 * creates and deletes that differ, because an ACL delete is not a metadata edit:
 * it drops that initiator's session instantly and destroys its CHAP credentials
 * (GT-36).
 */
export const UpdateIscsiTargetRequest = z
  .object({
    portals: z.array(IscsiPortalRequest).min(1, 'A target needs at least one portal').optional(),
    acls: z.array(IscsiAclRequest).optional(),
    auth: IscsiAuthMode.optional(),
  })
  .superRefine((req, ctx) => {
    const seen = new Set<string>()
    for (const p of req.portals ?? []) {
      const key = portalKey(p)
      if (seen.has(key))
        ctx.addIssue({ code: 'custom', path: ['portals'], message: `Portal ${p.address}:${p.port} is listed twice` })
      seen.add(key)
    }
    const iqns = new Set<string>()
    for (const a of req.acls ?? []) {
      if (iqns.has(a.initiatorIqn))
        ctx.addIssue({ code: 'custom', path: ['acls'], message: `Initiator ${a.initiatorIqn} is listed twice` })
      iqns.add(a.initiatorIqn)
    }
  })
export type UpdateIscsiTargetRequest = z.infer<typeof UpdateIscsiTargetRequest>

/**
 * `POST /v1/iscsi/targets/:iqn/state` — the TPG `enable` flag.
 *
 * `disable` refuses NEW logins and makes discovery return nothing, but the
 * portal socket stays open and an established session keeps running (GT-37); the
 * UI says so rather than implying the target went away.
 */
export const IscsiTargetStateRequest = z.object({
  action: z.enum(['enable', 'disable']),
})
export type IscsiTargetStateRequest = z.infer<typeof IscsiTargetStateRequest>

// ---------------------------------------------------------------------------
// LUNs
// ---------------------------------------------------------------------------

/** How many characters of a LUN name a standard INQUIRY actually shows (GT-15). */
export const ISCSI_LUN_NAME_INQUIRY_CHARS = 16

/**
 * A LUN's name — and therefore the SCSI MODEL STRING every initiator sees.
 *
 * This is not an internal handle. With `emulate_model_alias=1` and targetcli's
 * `export_backstore_name_as_model=true`, the backstore name is what INQUIRY
 * reports as the product identification, what `lsblk MODEL` shows on the
 * initiator, and part of the VPD 0x83 T10 designator `<name>:<serial>` (GT-15).
 * Standard INQUIRY pads it to 16 characters, so only the first 16 are visible
 * there — longer names are legal and useful in the ANAS UI, just truncated in
 * that one field.
 *
 * It is also a configfs directory name, hence the conservative alphabet.
 */
export const IscsiLunName = z
  .string()
  .min(1)
  .max(64)
  .regex(
    /^[a-z0-9][\w.-]*$/i,
    'Must start with a letter or digit and contain only letters, digits, underscore, dot or hyphen',
  )

/**
 * The logical block size an initiator sees. Settable ONLY before the backstore
 * is mapped — on an activated one `set attribute block_size=` fails with
 * `[Errno 22] Invalid argument` (GT-27) — so it is a create-time choice and
 * read-only thereafter. Omitted keeps LIO's 512.
 */
export const IscsiBlockSize = z.union([
  z.literal(512),
  z.literal(1024),
  z.literal(2048),
  z.literal(4096),
])
export type IscsiBlockSize = z.infer<typeof IscsiBlockSize>

/** The two backing kinds ANAS creates. `foreign` is a READ verdict, never a request. */
export const IscsiLunCreateKind = z.enum(['zvol', 'file'])
export type IscsiLunCreateKind = z.infer<typeof IscsiLunCreateKind>

/**
 * `POST /v1/iscsi/targets/:iqn/luns`.
 *
 * `backing` means one of two things, and the kind says which:
 *
 *  - `zvol` — an EXISTING ANAS-managed ZFS volume, named as a dataset
 *    (`tank/vol1`) or as its stable device path (`/dev/zvol/tank/vol1`). A PVE
 *    guest volume (`vm-101-disk-0`) and anything on a PVE-managed pool are never
 *    eligible. `size` must be absent: a zvol already has one, and growing it is
 *    the PUT.
 *  - `file` — the ZFS dataset or AHR pool that will HOST a new sparse raw image
 *    (`tank/images`, `ahrpool`, or an absolute directory). `size` is required
 *    and then fixed: a fileio backstore's size is set at creation and cannot be
 *    changed in place (GT-29), which is why the PUT recreates it.
 */
export const AddIscsiLunRequest = z
  .object({
    name: IscsiLunName,
    kind: IscsiLunCreateKind,
    backing: SingleLine.pipe(z.string().min(1).max(4096)),
    /** `file` only: the image size in bytes. */
    size: z.number().int().positive().optional(),
    blockSize: IscsiBlockSize.optional(),
  })
  .superRefine((req, ctx) => {
    if (req.kind === 'file' && req.size === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['size'],
        message: 'An image-file LUN needs a size — a fileio backstore\'s size is fixed at creation and can only be changed by recreating it',
      })
    }
    if (req.kind === 'zvol' && req.size !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['size'],
        message: 'A zvol LUN takes its size from the volume — grow the volume instead',
      })
    }
    if (req.backing.includes('..'))
      ctx.addIssue({ code: 'custom', path: ['backing'], message: 'Path traversal is not allowed' })
  })
export type AddIscsiLunRequest = z.infer<typeof AddIscsiLunRequest>

/**
 * `PUT /v1/iscsi/targets/:iqn/luns/:n` — grow, or change the write cache.
 *
 * A SHRINK is refused: ZFS truncates a zvol silently even under a live session
 * (GT-40), and a fileio recreate at a smaller size throws away whatever was past
 * the new end. There is no safe way to take blocks away from a block device from
 * the outside, so that is a Level 1 refusal with no confirm bypass.
 */
export const UpdateIscsiLunRequest = z
  .object({
    /** The new size in BYTES. Must be ≥ the current size. */
    size: z.number().int().positive().optional(),
    /**
     * `emulate_write_cache`. LIO ships fileio with write-back ON — an unflushed
     * write is lost on a crash (GT-26) — so ANAS creates every LUN with it OFF
     * and only an explicit, warned choice turns it back on.
     */
    writeBack: z.boolean().optional(),
  })
  .refine(
    req => req.size !== undefined || req.writeBack !== undefined,
    'Nothing to change — send a size or a writeBack',
  )
export type UpdateIscsiLunRequest = z.infer<typeof UpdateIscsiLunRequest>

/** Boolean-ish query flag (a query string carries `?flag=true`, not a boolean). */
export const IscsiQueryFlag = z
  .union([z.boolean(), z.enum(['true', '1', 'false', '0'])])
  .transform(v => v === true || v === 'true' || v === '1')

/**
 * `DELETE /v1/iscsi/targets/:iqn/luns/:n`.
 *
 * Unmapping and deleting the backstore always happens. `destroyBacking` also
 * destroys the object underneath — the zvol or the image file — and is
 * confirm-gated, because that is the one irreversible half.
 */
export const DeleteIscsiLunQuery = z.object({
  destroyBacking: IscsiQueryFlag.default(false),
})
export type DeleteIscsiLunQuery = z.infer<typeof DeleteIscsiLunQuery>

// ---------------------------------------------------------------------------
// The cross-feature seam (story `iscsi.6` consumes this)
// ---------------------------------------------------------------------------

/**
 * One backing object a LUN currently holds — the answer to "is this zvol / image
 * / dataset held by a LUN?" that Pools, Datasets, AHR and Mounts need before they
 * destroy, rename, roll back or unmount anything.
 *
 * It is a shared shape rather than a daemon-private one because `iscsi.6` turns
 * it into refusal text in several places, and a rendered sentence must not be
 * written twice.
 */
export const IscsiClaim = z.object({
  /** The stable backing path: `/dev/zvol/<pool>/<vol>` or the image file. */
  backingPath: z.string(),
  kind: IscsiLunKind,
  /** The ZFS pool the object sits on, when it resolves onto one. */
  pool: z.string().optional(),
  /** The ZFS dataset (the zvol itself, or the image's dataset). */
  dataset: z.string().optional(),
  /**
   * The holding LUN's target, TPG and index. Absent ONLY on an `unmapped`
   * claim (cr3.lunrestore): a backstore no LUN maps has no target and no
   * index. Every mapped claim carries all three, as before.
   */
  targetIqn: z.string().optional(),
  tpgTag: z.number().int().nonnegative().optional(),
  lunIndex: z.number().int().nonnegative().optional(),
  /**
   * cr3.lunrestore: the holder is a live BACKSTORE that no LUN maps — a
   * new-LUN image restore writing into it, one an interrupted restore left,
   * or a LUN removed by hand. LIO holds the backing object because the
   * backstore exists, not because a LUN or a session does (GT-40), so it
   * holds exactly as a mapped LUN does. Absent = a mapped LUN. An older
   * consumer that keys on `targetIqn` does not see this claim at all.
   */
  unmapped: z.literal(true).optional(),
  /**
   * The backstore plugin (`block` / `fileio`): on an `unmapped` claim, and
   * (own.4 N4) on a `lunMissing` one too — a backstore's identity is
   * (plugin, name), so a claim that outlives the row it came from must be
   * able to say WHICH backstore it means.
   */
  plugin: z.string().optional(),
  /**
   * The LUN is in the saved configuration and missing from the live one. It
   * holds its backing until it is put back. Absent = the LUN is live (or the
   * claim is `unmapped`).
   */
  lunMissing: z.literal(true).optional(),
  /**
   * No live backstore holds the backing either, so nothing in the kernel has
   * it open. Only ever set together with `lunMissing`. Absent = a live
   * backstore holds it.
   */
  backstoreMissing: z.literal(true).optional(),
  backstoreName: z.string(),
  /** Initiator IQNs with a live session mapping this LUN. */
  connectedInitiators: z.array(z.string()),
  /**
   * cr3: a session mapping this LUN could not be read — `connectedInitiators`
   * is a floor, not the answer. Every session gate treats it as LIVE. Absent =
   * every session was read. An older consumer ignores it.
   */
  connectedInitiatorsUnknown: z.boolean().optional(),
  /** One sentence naming the holder, ready to append to a refusal. */
  detail: z.string(),
})
export type IscsiClaim = z.infer<typeof IscsiClaim>

/**
 * `iscsiClaims()` — every backing object an iSCSI configuration holds on this
 * node: one mapped into a live LUN, one a live backstore holds that no LUN
 * maps (`unmapped: true`), or one named by a saved LUN that is missing from
 * the live tree (`lunMissing: true`) and holds it until the LUN is put back.
 */
export const IscsiClaimList = IscsiAvailability.extend({
  claims: z.array(IscsiClaim),
})
export type IscsiClaimList = z.infer<typeof IscsiClaimList>

/**
 * The additive "a LUN holds this object" field carried by the Pools, Datasets,
 * AHR and Mounts read models (story `iscsi.6`).
 *
 * It is a REDUCTION of {@link IscsiClaim}, not a second source: the daemon
 * derives it from the same `iscsiClaims()` read, and its `detail` is the same
 * one sentence the refusals use. The UI never asks a second question per row —
 * the field rides the list response it already fetches, and an older daemon
 * simply omits it (version-skew ruling: absent ⇒ no gating, exactly today's
 * screen).
 */
export const IscsiHeldByLun = z.object({
  /**
   * The holding target's IQN — never truncated. Absent ONLY when `unmapped`
   * (cr3.lunrestore): the holder is a backstore no LUN maps, so there is no
   * target. An older panel gates on this field and does not grey a button for
   * such a holder; the daemon still refuses with the `detail` sentence.
   */
  targetIqn: z.string().optional(),
  /** LUN number within that target's TPG. Absent ONLY when `unmapped`. */
  index: z.number().int().nonnegative().optional(),
  /**
   * cr3.lunrestore: the holder is a backstore that no LUN maps (see
   * {@link IscsiClaim}). `name` and `backingPath` are the backstore's.
   */
  unmapped: z.literal(true).optional(),
  /** The backstore plugin (`block` / `fileio`), when `unmapped`. */
  plugin: z.string().optional(),
  /**
   * The LUN is in the saved configuration and missing from the live one. It
   * holds its backing until it is put back. Absent = the LUN is live (or the
   * claim is `unmapped`).
   */
  lunMissing: z.literal(true).optional(),
  /**
   * cr3 (ISCSI-H2): the TPG the LUN is in — `index` is an address inside one
   * TPG, so a lookup by index alone can find another TPG's LUN 0. Absent from
   * an older daemon (then: the target's first TPG).
   */
  tpgTag: z.number().int().nonnegative().optional(),
  /** The backstore name = the SCSI model string initiators see. */
  name: z.string(),
  /** The backing object the LUN holds (`/dev/zvol/<pool>/<vol>` or the image). */
  backingPath: z.string(),
  /** Initiator IQNs with a live session mapping this LUN (may be empty). */
  connectedInitiators: z.array(z.string()),
  /**
   * cr3: a session mapping this LUN could not be read — treat as live (a gate
   * that allows an act only with no session must refuse). Absent = all read.
   */
  connectedInitiatorsUnknown: z.boolean().optional(),
  /** The one holder sentence, ready for a tooltip or a refusal message. */
  detail: z.string(),
})
export type IscsiHeldByLun = z.infer<typeof IscsiHeldByLun>
