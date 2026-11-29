import { z } from 'zod'
import { EXPORT_PATH_MSG, ExportClientSpec, ExportOption, isExportPath } from '../formats/exports.js'
import { SmbConfListEntry, SmbConfValue, SmbSharePath } from '../formats/smb-conf.js'
import { AbsolutePath, NewShareName, ShareName, SingleLine } from './common.js'

// ============================================================================
// SMB (Samba) — shares are managed by surgical in-place edits to smb.conf.
// ============================================================================

/** One live SMB connection to a share (from `smbstatus`). */
export const SmbConnection = z.object({
  /** Authenticated user, or 'guest' */
  user: z.string(),
  /** Client machine (hostname or IP) */
  machine: z.string(),
})
export type SmbConnection = z.infer<typeof SmbConnection>

/**
 * What a read-time check of a share's backing path found (cr.35). The check
 * is `timeout 2 stat -f <path>` through the executor — never a `stat` on the
 * daemon's own event loop, which a dead hard NFS mount would freeze along
 * with every other request:
 *
 * - `exists`        the path answered;
 * - `missing`       the path is gone (ENOENT / ENOTDIR): the share is stale;
 * - `not-answering` the stat did not return within 2 s — the storage under
 *                   the path (usually an NFS or CIFS mount) is hung. NOT a
 *                   guess either way: the path may exist;
 * - `unreadable`    the stat answered with another error (EACCES, EIO,
 *                   ESTALE): the path is there in some form but unusable or
 *                   unverifiable;
 * - `not-mounted`   the path answered, but it sits on a mount the system is
 *                   configured to have (an /etc/fstab line or a ZFS dataset)
 *                   and does not have right now — the directory below the
 *                   mountpoint is what clients are served.
 */
export const SharePathState = z.enum(['exists', 'missing', 'not-answering', 'unreadable', 'not-mounted'])
export type SharePathState = z.infer<typeof SharePathState>

// ---------------------------------------------------------------------------
// Self-service features on SMB shares (smbsvc.1–3, DESIGN "Self-service on
// SMB shares"). Each feature is pure surgical smb.conf wiring of a Samba VFS
// module set; the `vfs objects` line is COMPOSED from the enabled set, and
// every feature key is a managed parameter. All three schemas are cut once
// here — smbsvc.2 (recycle) and smbsvc.3 (Time Machine) reuse them.
// ---------------------------------------------------------------------------

/**
 * Which snapshot schedule bucket a share's Previous Versions exposes. The
 * daemon picks it (the finest cadence scheduled on the share's backing
 * dataset/pool, `daily` when none) and the stanza is the store: the value is
 * parsed back from `shadow:format = anas-<bucket>-…` on every read — never
 * kept anywhere else (Principle 11).
 */
export const PreviousVersionsState = z.object({ bucket: z.string().min(1) })
export type PreviousVersionsState = z.infer<typeof PreviousVersionsState>

/** Purge age for the recycle bin, in days; `null` = never purge. */
export const RecyclePurgeDays = z.union([
  z.literal(7),
  z.literal(14),
  z.literal(30),
  z.literal(90),
  z.null(),
])
export type RecyclePurgeDays = z.infer<typeof RecyclePurgeDays>

export const RecycleState = z.object({ purgeDays: RecyclePurgeDays })
export type RecycleState = z.infer<typeof RecycleState>

/** Time Machine size cap in bytes (the `fruit:time machine max size` value). */
export const TimeMachineState = z.object({ maxSize: z.number().int().positive() })
export type TimeMachineState = z.infer<typeof TimeMachineState>

/**
 * The self-service feature set a request SETS. Each field is three-valued per
 * the §2 dialog↔daemon contract: value = set, `null` = clear, omitted = keep.
 * `previousVersions.enabled=false` is the explicit "turn it off" that the
 * boolean needs (there is no value to hold).
 */
export const PreviousVersionsRequest = z.object({ enabled: z.boolean() }).nullable()
export type PreviousVersionsRequest = z.infer<typeof PreviousVersionsRequest>

/** Request shape for the recycle bin: a value sets it (purge age, `null` inside = never). */
export const RecycleRequest = z.object({ purgeDays: RecyclePurgeDays }).nullable()
export type RecycleRequest = z.infer<typeof RecycleRequest>

/** Request shape for the Time Machine target (cap in bytes). */
export const TimeMachineRequest = TimeMachineState.nullable()
export type TimeMachineRequest = z.infer<typeof TimeMachineRequest>

/**
 * An SMB share (a `[name]` stanza in smb.conf). ANAS lists ALL shares,
 * whether it or an admin created them (Principle 11).
 */
export const SmbShare = z.object({
  /** Share name = smb.conf section name, e.g. "media" */
  name: ShareName,
  /** Shared directory */
  path: AbsolutePath,
  /**
   * `comment` — free text, but single-line (a newline would forge extra
   *  smb.conf parameters). Spaces/punctuation (e.g. "Bob's share") are fine.
   */
  comment: SingleLine.nullable(),
  browseable: z.boolean(),
  readOnly: z.boolean(),
  guestOk: z.boolean(),
  /**
   * `valid users` — names may be users or @groups (resolved via getent).
   *  Each entry is single-line (no control chars / smb.conf line injection).
   */
  validUsers: z.array(SingleLine),
  /** `hosts allow` — host/subnet allow-list (per-share client access) */
  hostsAllow: z.array(SingleLine),
  /** `hosts deny` */
  hostsDeny: z.array(SingleLine),
  /**
   * Whether `path` currently exists on disk — a READ-TIME observation, never
   * stored state (the daemon stats the path when it lists the share). A share
   * whose backing storage is gone is stale: the definition outlives the path
   * and clients cannot use it. `false` = confirmed missing; `undefined` =
   * unknown (old daemon, or the stat failed, e.g. EACCES — never a false stale).
   * `pathState` says which unknown (cr.35); `pathExists` stays for wire
   * compatibility and is set only for `exists` (true) and `missing` (false).
   */
  pathExists: z.boolean().optional(),
  /** The read-time path check, all outcomes (cr.35, cr5.sp). Absent from an old daemon. */
  pathState: SharePathState.optional(),
  /** The sentence for `not-mounted`, and for `unreadable` when the mount facts failed; absent otherwise. */
  pathDetail: z.string().optional(),
  /**
   * cr3.shares (INVENTED-STATE-M6): the share's live client connections, from
   * ONE `smbstatus` read for the whole list. `null` = smbstatus could not be
   * read — unknown, never 0. Absent from an old daemon (render unknown).
   */
  activeConnections: z.number().int().nonnegative().nullable().optional(),
  /**
   * cr3.shares (review): true when the section's name holds characters ANAS
   * does not use in a share name (`ShareName`: letters, digits, `_`, `-`) —
   * `[My Space]`, `[ public]`. Such a share is LISTED (Samba serves it) but
   * not managed by ANAS: its name cannot address the detail, edit, remove or
   * permissions doors, and the panel offers no action on it. Absent = managed.
   */
  unmanagedName: z.boolean().optional(),
  /**
   * The share's `vfs objects` module list, parsed from the stanza — absent
   * when the stanza carries no such line. Read-only information (what the
   * config says), and the input {@link hasCustomVfsObjects} answers from.
   */
  vfsObjects: z.array(z.string()).optional(),
  /**
   * Previous Versions (smbsvc.1), derived FROM the stanza (`shadow:format`).
   * Present iff the feature is on. Absent = off / not configured here.
   */
  previousVersions: PreviousVersionsState.optional(),
  /** Recycle bin (smbsvc.2), derived from the stanza + its purge marker. */
  recycle: RecycleState.optional(),
  /** Time Machine target (smbsvc.3, beta), derived from the fruit keys. */
  timeMachine: TimeMachineState.optional(),
})
export type SmbShare = z.infer<typeof SmbShare>

/**
 * The free space of the storage a share path resolves onto — a READ-TIME
 * observation (never stored state), carried on the DETAIL only, to suggest the
 * Time Machine cap (smbsvc.3): the dialog prefills half of it. Resolved from
 * the ZFS dataset's `available` or the AHR pool's free bytes; omitted when the
 * path sits on neither.
 */
export const ShareCapacity = z.object({ availableBytes: z.number().int().nonnegative() })
export type ShareCapacity = z.infer<typeof ShareCapacity>

/** SMB share detail = the share plus its live connections. */
export const SmbShareDetail = SmbShare.extend({
  connections: z.array(SmbConnection),
  /**
   * cr3.shares (SHARES-L8): true when smbstatus could not be read — then
   * `connections` is empty because nothing could be seen, not because nobody
   * is connected. Absent when the read answered.
   */
  connectionsUnknown: z.boolean().optional(),
  /** Free space under the share path, when it resolves onto ZFS or AHR. */
  capacity: ShareCapacity.optional(),
})
export type SmbShareDetail = z.infer<typeof SmbShareDetail>

/**
 * One directive in the main smb.conf that makes Samba load configuration from
 * somewhere ANAS does not read (own.5). Detected, never followed: the file the
 * directive names is never opened, so ANAS reports only what the main file says.
 */
export const SmbOtherConfigurationEntry = z.object({
  /** `include = <file>`, `include = registry`, or `config file = <file>`. */
  kind: z.enum(['include', 'registry', 'config-file']),
  /** The directive's value exactly as the file writes it (trimmed). Empty for `registry`. */
  value: z.string(),
  /** 1-based physical line where the directive starts. */
  line: z.number().int().positive(),
})
export type SmbOtherConfigurationEntry = z.infer<typeof SmbOtherConfigurationEntry>

/**
 * What the main smb.conf loads besides itself (own.5). On a node whose smb.conf
 * is one file, `entries` is empty.
 */
export const SmbOtherConfiguration = z.object({
  /** The file ANAS reads and manages. */
  file: z.string(),
  /** What that file loads besides itself. Empty on a node whose smb.conf is one file. */
  entries: z.array(SmbOtherConfigurationEntry),
})
export type SmbOtherConfiguration = z.infer<typeof SmbOtherConfiguration>

/** Samba `[global]` settings ANAS surfaces (GET/PUT /v1/shares/smb/global). */
export const SmbGlobalConfig = z.object({
  /** `workgroup` — single-line (written verbatim as a `[global]` parameter). */
  workgroup: SingleLine,
  /** `server string` — single-line; may contain spaces and `%v`-style macros. */
  serverString: SingleLine,
  /**
   * `interfaces` — which NICs/IPs/subnets smbd serves on (multi-NIC lever).
   *  Each entry is single-line — they are space-joined into the `interfaces`
   *  line, so a newline would forge another `[global]` parameter.
   */
  interfaces: z.array(SingleLine),
  /** `bind interfaces only` — actually restrict smbd to `interfaces` */
  bindInterfacesOnly: z.boolean(),
})
export type SmbGlobalConfig = z.infer<typeof SmbGlobalConfig>

/**
 * The share-path grant (access.1, GitHub #75) — the Permissions editor with
 * its form pre-filled, run inside the share job. PRESENT = grant: each
 * `valid users` principal gets a named ACL entry on the share path at
 * Read-Write (Read on a read-only share), guest access gives Everyone the same
 * level, owner/group and every existing named entry are kept, nobody is
 * lowered, and access AND default entries are written so new files inherit.
 * ABSENT = no grant (a client that does not know the field changes nothing).
 * On an edit the grant runs only when the principals, guest flag, read-only
 * flag or path actually changed, or `applyToExisting` asks for it explicitly.
 * Nothing is ever revoked: removing a principal
 * or deleting the share leaves the path's ACL as it is.
 */
export const ShareAccessGrantRequest = z.object({
  /**
   * Also rewrite the files already under the path (`setfacl -R`/`chmod -R`) —
   * the editor's "apply to existing files", the user's explicit choice only.
   */
  applyToExisting: z.boolean().optional(),
})
export type ShareAccessGrantRequest = z.infer<typeof ShareAccessGrantRequest>

/**
 * Create an SMB share (POST /v1/shares/smb). Every field that is written
 * VERBATIM into smb.conf is gated by the per-format layer (ruling (i)): the
 * values (`path`, `comment`) and each ENTRY of the space-joined lists
 * (`validUsers`, `hostsAllow`, `hostsDeny`) must be a safe smb.conf value
 * (no control characters, no trailing `\` — Samba's line continuation). The
 * read-model {@link SmbShare} stays lenient (the parser never refuses to read
 * a hand-written file).
 */
export const CreateSmbShareRequest = z.object({
  // cr.20 (audit #23): a NEW share may not be named one of Samba's special
  // sections — `global` would append a second `[global]` Samba merges into
  // the first, and ANAS could neither show nor delete the stanza it wrote.
  name: NewShareName,
  // cr3.shares L6: and exactly the path Samba serves (no edge or doubled
  // whitespace, no `%` macro) — the gates judge the string they are given.
  path: AbsolutePath.and(SmbConfValue).and(SmbSharePath),
  comment: SmbConfValue.optional(),
  browseable: z.boolean().optional(),
  readOnly: z.boolean().optional(),
  guestOk: z.boolean().optional(),
  validUsers: z.array(SmbConfListEntry).optional(),
  hostsAllow: z.array(SmbConfListEntry).optional(),
  hostsDeny: z.array(SmbConfListEntry).optional(),
  /**
   * Self-service features (smbsvc.1–3): value = set, `null` = clear, omitted
   * = keep (the §2 dialog↔daemon contract). Enabling is refused on a share
   * with a custom `vfs objects` line and on a path with nothing to expose.
   */
  previousVersions: PreviousVersionsRequest.optional(),
  recycle: RecycleRequest.optional(),
  timeMachine: TimeMachineRequest.optional(),
  /** Grant the selected principals access on the share path (access.1). */
  grantAccess: ShareAccessGrantRequest.optional(),
})
export type CreateSmbShareRequest = z.infer<typeof CreateSmbShareRequest>

/** Update an SMB share (PUT /v1/shares/smb/:name) — any subset of options. */
export const UpdateSmbShareRequest = CreateSmbShareRequest
  .partial()
  .omit({ name: true })
  // cr3.shares L6 (review): an edit carries the stanza's own path back
  // whatever it holds (a hand-written `/srv/profiles/%U` included — the panel
  // always sends `path`), so the request stays lenient here; the daemon holds
  // a path that CHANGES to SmbSharePath (exactly what Samba serves).
  .extend({ path: AbsolutePath.and(SmbConfValue).optional() })
export type UpdateSmbShareRequest = z.infer<typeof UpdateSmbShareRequest>

/**
 * Update SMB global config (PUT /v1/shares/smb/global). Rebuilt field-by-field
 * rather than `SmbGlobalConfig.partial()` because the read-model stays lenient
 * (a hand-written [global] stanza parses even when it could not be written),
 * while the request gates every value that reaches smb.conf through the
 * per-format layer ({@link SmbConfValue} / {@link SmbConfListEntry}).
 */
export const UpdateSmbGlobalConfigRequest = z.object({
  workgroup: SmbConfValue.optional(),
  serverString: SmbConfValue.optional(),
  interfaces: z.array(SmbConfListEntry).optional(),
  bindInterfacesOnly: z.boolean().optional(),
})
export type UpdateSmbGlobalConfigRequest = z.infer<typeof UpdateSmbGlobalConfigRequest>

// ============================================================================
// NFS — exports are managed by surgical in-place edits to /etc/exports.
// ============================================================================

/**
 * One client entry on an export: a host/subnet spec and its options. Both
 * fields are the per-format /etc/exports layer (cr.13, review H3(b)) — the
 * schema gates the WRITE side: `spec` is one whitespace-delimited token (no
 * `(`, `)`, `,`, `"`, `\`, `#` — each would add a client, start an option
 * list, or break the line), and each option is a comma-free token. The daemon
 * parser that reads the system's own file stays the lenient boundary (a
 * hand-written line parses and round-trips; only what ANAS WRITES is gated).
 */
export const NfsClient = z.object({
  /**
   * e.g. "10.0.0.0/24", "*", "host.example.com", "@trusted", "*.lan".
   */
  spec: ExportClientSpec,
  /**
   * e.g. ["rw", "sync", "no_subtree_check", "root_squash"]. Each option is
   * one token (name of letters/digits/`_`, optionally `= value`).
   */
  options: z.array(ExportOption),
})
export type NfsClient = z.infer<typeof NfsClient>

/** An NFS export (a line in /etc/exports): a path shared to ≥1 client. */
export const NfsExport = z.object({
  /**
   * The exported path — `AbsolutePath` plus the export write-safety rule
   * (cr.13): no `"` (breaks the writer's quoting), `\` (line continuation),
   * `#` or control characters. SPACES stay legal — the writer double-quotes
   * a whitespace path and the reader parses it back.
   */
  path: AbsolutePath.refine(isExportPath, EXPORT_PATH_MSG),
  clients: z.array(NfsClient).min(1),
  /**
   * Whether `path` currently exists on disk — a READ-TIME observation, never
   * stored state (the daemon stats the path when it lists the export). An
   * export whose backing storage is gone is stale: the line outlives the path
   * and clients cannot use it. `false` = confirmed missing; `undefined` =
   * unknown (old daemon, or the stat failed, e.g. EACCES — never a false stale).
   * `pathState` says which unknown (cr.35); `pathExists` stays for wire
   * compatibility and is set only for `exists` (true) and `missing` (false).
   */
  pathExists: z.boolean().optional(),
  /** The read-time path check, all outcomes (cr.35, cr5.sp). Absent from an old daemon. */
  pathState: SharePathState.optional(),
  /** The sentence for `not-mounted`, and for `unreadable` when the mount facts failed; absent otherwise. */
  pathDetail: z.string().optional(),
  /**
   * What a read of /etc/exports noticed beyond the export itself (cr4.conf
   * D-2): today only that the path is on more than one line, with the line
   * numbers — the verbs that change or remove a line refuse until one line
   * is left, and the operator needs the numbers to pick which line to delete.
   * Absent when the file says nothing worth carrying (one line).
   */
  warnings: z.array(z.string()).optional(),
})
export type NfsExport = z.infer<typeof NfsExport>

/** Create an NFS export (POST /v1/shares/nfs). */
export const CreateNfsExportRequest = z.object({
  /** The exported path — `AbsolutePath` plus the export write-safety rule. */
  path: AbsolutePath.refine(isExportPath, EXPORT_PATH_MSG),
  clients: z.array(NfsClient).min(1),
})
export type CreateNfsExportRequest = z.infer<typeof CreateNfsExportRequest>

/** Update an NFS export (PUT /v1/shares/nfs/:path) — replaces the client list. */
export const UpdateNfsExportRequest = z.object({
  clients: z.array(NfsClient).min(1),
})
export type UpdateNfsExportRequest = z.infer<typeof UpdateNfsExportRequest>

// --- Unified list (the single "Shares" view) ---

/** A row in the unified Shares grid — SMB share or NFS export, tagged. */
export const ShareEntry = z.discriminatedUnion('protocol', [
  z.object({ protocol: z.literal('smb'), share: SmbShare, activeConnections: z.number().int().nonnegative() }),
  z.object({ protocol: z.literal('nfs'), export: NfsExport }),
])
export type ShareEntry = z.infer<typeof ShareEntry>
