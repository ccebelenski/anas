import type { ShareGroup, ShareUser } from '@anas/shared'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { CommandExecutor, ExecOptions, ExecResult } from '../executor/types.js'
import type { LockClaim } from '../jobs/locks.js'
import type { JobQueue } from '../jobs/queue.js'
import type { GroupEntry, PasswdEntry } from '../parsers/getent.js'
import type { PassdbEntry } from '../parsers/pdbedit.js'
import type { ConfirmStore } from '../safety/confirm.js'
import type { Advisory, Gate, GuardPass, GuardReads, GuardSpec, Refusal } from '../safety/guard.js'
import type { IdKind, OwnershipReadOpts } from '../services/identity-ids.js'
import type { IdentityRefHit } from '../services/smb-conf-owner.js'
import { constants } from 'node:fs'
import { access } from 'node:fs/promises'
import {
  CreateGroupRequest,
  CreateShareUserRequest,
  LookupName,
  SetSmbPasswordRequest,
  SetUserEnabledRequest,
  SHARE_ID_MAX,
  SHARE_ID_MIN,
  UpdateGroupMembersRequest,
} from '@anas/shared'
import {
  DEFAULT_PRIMARY_GID,
  isExpired,
  isJoinableGroup,
  isListedGroup,
  isMutableShareId,
  isShareRelevant,
  parseGroups,
  parsePasswd,
  parseShadowExpiry,
  primaryGroupName,
  toSystemGroup,
  userGroups,
} from '../parsers/getent.js'
import {
  parsePdbeditEntries,
  passdbEntry,
  passdbOwnedByOther,
  passdbServes,
} from '../parsers/pdbedit.js'
import { gidClaim, guardCheck, guardConfirm, guarded, GuardRefusalError, idnameClaim, sendRefusal, uidClaim } from '../safety/guard.js'
import { readConfig } from '../services/config-writer.js'
import { exportsFile } from '../services/exports-file.js'
import { ID_PICK_TRIES, idHolder, idOwnership, otherKind, pickId } from '../services/identity-ids.js'
import { smbConfFile } from '../services/smb-conf-file.js'
import { SMB_OTHER_CONFIG_WARNING, smbShares } from '../services/smb-conf-owner.js'
import { requireIdentity } from './identity.js'

// Command whitelist (Principle 5). Debian/PVE paths: user/group admin tools
// live in /usr/sbin; getent/gpasswd/smbpasswd/pdbedit in /usr/bin.
const GETENT = '/usr/bin/getent'
const USERADD = '/usr/sbin/useradd'
const USERMOD = '/usr/sbin/usermod'
const USERDEL = '/usr/sbin/userdel'
const GROUPADD = '/usr/sbin/groupadd'
const GROUPDEL = '/usr/sbin/groupdel'
const GPASSWD = '/usr/bin/gpasswd'
const SMBPASSWD = '/usr/bin/smbpasswd'
const PDBEDIT = '/usr/bin/pdbedit'

const NOLOGIN = '/usr/sbin/nologin'

/** What a system account is, in the refusals' words: outside the share band [1000, 60000] (cr.3, cr.29c). */
const SYSTEM_IDS = `uid/gid below ${SHARE_ID_MIN} or above ${SHARE_ID_MAX}`

/**
 * identity.5 (#78, ruled 2026-10-29): a system account is an out-of-band id
 * or a Proxmox VE login of the `pam` realm (`user:<name>@pam:` in
 * /etc/pve/user.cfg; §2: ANAS-created users are "never PVE users"), nothing
 * else. cr.58 (L2) also counted a member of the root group or of a group
 * NAMED root/sudo/adm/wheel/admin, whatever its gid — so a share group an
 * operator created as `admin` (gid 3000) froze every member it was given.
 * Group membership is not a criterion, gid 0 included: an in-band account
 * is a share account whatever groups it sits in, and an in-band group is a
 * share group whatever it is called. sudo membership does nothing for an
 * account that cannot run a process (ANAS-created users are nologin, with
 * no home). A hand-made admin login (`adduser chris; usermod -aG sudo
 * chris`) is listed in Share Users and can be disabled there — reversible,
 * root@pam's shell recovers it — and deleting it asks for the confirm code
 * like any user. The PVE web login is the one login class where a disable
 * bites, and that is the @pam test, keyed by name as PVE keys it.
 * The login SHELL is not a criterion either: the common Samba recipe
 * (`adduser bob; smbpasswd -a bob`) makes /bin/bash share users.
 */

/** PVE's user list (pmxcfs); read, never written (§2 Shares & identities). */
const PVE_USER_CFG = '/etc/pve/user.cfg'

/** The user refusals' description of a system account (cr.58; identity.5: the id band and @pam logins, nothing else). */
const SYSTEM_ACCOUNTS = `${SYSTEM_IDS}, or a Proxmox VE @pam login`

/**
 * The account names that are `pam`-realm PVE logins in a user.cfg text: its
 * `user:<userid>:<enable>:…` lines whose userid ends in `@pam` (PVE allows
 * one realm of type pam, named `pam`). Disabled logins count — they are the
 * operator's records all the same.
 */
export function pamLogins(userCfg: string): Set<string> {
  const names = new Set<string>()
  for (const line of userCfg.split('\n')) {
    const [kind, userid] = line.split(':')
    if (kind === 'user' && userid !== undefined && userid.endsWith('@pam') && userid.length > '@pam'.length)
      names.add(userid.slice(0, -'@pam'.length))
  }
  return names
}

/** A login.defs `USERGROUPS_ENAB <rest>` line: the rest of the line after the key. */
const USERGROUPS_ENAB_RE = /^\s*USERGROUPS_ENAB\s+(\S(?:.*\S)?)\s*$/

/**
 * The VALUE shadow's own getdef reads from the rest of a login.defs line —
 * Debian's parser, which is what PVE runs (proven on the stunt node, shadow
 * 4.17.4, `passwd` links no libeconf; docs/probes/wave2-node/out/
 * ldefs-debian-shadow.txt): a value that starts with `"` ends at its closing
 * quote and whatever follows is ignored (`"yes" # note` → `yes`); an unquoted
 * value runs to the END OF THE LINE — there are no inline comments, so
 * `yes # note` is the value `yes # note` (not yes) and so is `yes#x`. The
 * cr.29e stripping of a trailing `#…` was Fedora's libeconf behaviour and
 * over-estimated removal on Debian (the safe direction, but wrong).
 */
function loginDefsValue(rest: string): string {
  if (rest.startsWith('"')) {
    const close = rest.indexOf('"', 1)
    return close === -1 ? rest.slice(1) : rest.slice(1, close)
  }
  return rest
}

/**
 * Does `userdel` remove a user's same-named group on this node (cr.29d)?
 * login.defs(5), USERGROUPS_ENAB: "If set to yes, userdel will remove the
 * user's group if it contains no more members, and useradd will create by
 * default a group with the name of the user." shadow's getdef reads `NAME
 * value` lines (a comment LINE starts with `#`; a later line wins; the value
 * may be double-quoted — see {@link loginDefsValue} for Debian's exact rule),
 * and getdef_bool is true only for `yes`, in any case.
 *
 * `text` null = the file could not be read. Fail closed: only a readable file
 * that SETS the key to something other than `yes` says no. An unreadable file,
 * an absent one, or one without the key reads as yes (PVE 9.2 ships
 * `USERGROUPS_ENAB yes`, probe P06; Debian's 4.17.4 itself KEEPS the group
 * when the key is absent — the capture above — so this is the documented
 * over-estimate, never a missed removal). A line whose value is only a
 * comment (`USERGROUPS_ENAB # note`) sets the value `# note`: not yes, kept —
 * which is what Debian's userdel does with it.
 */
export function userdelRemovesUserGroup(text: string | null): boolean {
  if (text === null)
    return true
  let value: string | undefined
  for (const raw of text.split('\n')) {
    const m = USERGROUPS_ENAB_RE.exec(raw)
    if (m)
      value = loginDefsValue(m[1])
  }
  return value === undefined || value.toLowerCase() === 'yes'
}

/**
 * The group `userdel <name>` removes with the user (cr.29d), or null.
 *
 * shadow's userdel has no option to keep it: its getopt string is `fhrR:P:Z`
 * (src/userdel.c, shadow 4.17.4 and 4.19.0; `userdel -K …` answers "invalid
 * option -- 'K'" on 4.19.0 — the `-K KEY=VALUE` override is useradd's, not
 * userdel's), and with
 * USERGROUPS_ENAB its update_groups() first drops the user from every member
 * list, then calls remove_usergroup(), which removes the group NAMED like the
 * user unless (1) its gid is not the user's primary gid, (2) it still has
 * members, or (3) — without `-f`, which ANAS never passes — another account
 * has it as its primary group. userdel(8) says the same: "userdel will delete
 * the group with the same name as the user … will check that this group is not
 * used as a primary group for another user". This mirrors those three checks
 * on what the node has now, each against the source shadow reads (cr.29e):
 * `group` from the LOCAL files DB (`getent -s files group`, shadow 4.19.0
 * removes it from /etc/group), and check (3) against the LOCAL passwd file
 * only (`getent -s files passwd`) — userdel edits /etc/passwd with the local
 * files tools and never consults the directory, so a directory account is not
 * "another account" to it. What the mirror must therefore never be handed is
 * every account: an sssd/AD primary holder would make it answer "stays" while
 * the real userdel removes the group. A directory account's primary group is
 * caught one step later instead — the delete runs the group's own
 * primary-group gate (all of NSS, deliberately over-strict) on the going
 * group and refuses, because userdel would orphan that account.
 */
export function groupRemovedWithUser(user: PasswdEntry, group: GroupEntry | undefined, localUsers: PasswdEntry[]): GroupEntry | null {
  if (!group || group.name !== user.name || group.gid !== user.gid)
    return null
  if (group.members.some(m => m !== user.name))
    return null
  if (localUsers.some(u => u.name !== user.name && u.gid === group.gid))
    return null
  return group
}

/**
 * The create confirms' unsigned fields (cr.29c; WAVE3-DESIGN §5.2: each named
 * with its reason, and a test lists them).
 *
 * cr.66r (§2 Safety altitudes): what is unsigned here is the password VALUE.
 * The signed request carries `smbPasswordSet` — the presence of the field —
 * beside it: a confirm signs the NAMES of every field it writes, never a
 * secret value, so a create that adds an SMB password to one minted without
 * re-challenges, while a rotation with the same presence is the same request.
 */
export const USER_CREATE_PRESENTATION_ONLY: Record<string, string> = {
  smbPassword: 'a secret VALUE: never kept in the confirm store or named in a mismatch sentence (its presence rides the signed smbPasswordSet); the confirm is about the uid, which no password changes',
}
export const GROUP_CREATE_PRESENTATION_ONLY: Record<string, string> = {}

/**
 * The actionable "no samba on this node" sentence (issue #6). smbpasswd lives in
 * `samba-common-bin`, which the `samba` package pulls in — naming the package
 * the operator actually installs keeps the fix one apt command. The installer
 * now guarantees samba, so this only fires on a node where it was removed.
 */
const SMB_NOT_INSTALLED
  = `Samba is not installed on this node — ${SMBPASSWD} is missing. Install it with: apt install samba`

/** The "useradd landed, smbpasswd didn't" wording, in one place. */
function halfCreated(name: string, reason: string): string {
  return `User '${name}' was created, but setting the SMB password failed: ${reason}`
}

/**
 * Default samba probe: is the whitelisted smbpasswd there and executable?
 * Stateless — asked fresh every time, never cached (Principle 11).
 */
async function smbpasswdIsInstalled(): Promise<boolean> {
  try {
    await access(SMBPASSWD, constants.X_OK)
    return true
  }
  catch {
    return false
  }
}

export interface ShareIdentityRouteOptions {
  executor: CommandExecutor
  jobQueue: JobQueue
  /** Used by the delete routes' confirm gate (Principle 14). */
  confirmStore: ConfirmStore
  /**
   * Absolute path to smb.conf — the delete routes read it to refuse an
   * identity a share still names in any user-list parameter (identity.1d,
   * extended to the full cr.30 parameter set).
   */
  smbConfPath: string
  /**
   * Absolute path to /etc/exports — a create reads its export paths (with
   * smb.conf's share paths) as the share roots a picked uid/gid must own
   * nothing under (cr.29).
   */
  exportsPath: string
  /**
   * The cr.29 ownership check's clock and budget (default: `Date.now`, 10 s
   * per guard run); tests shorten them.
   */
  idCheck?: Pick<OwnershipReadOpts, 'now' | 'budgetMs'>
  /**
   * Absolute path to /etc/login.defs: the user delete reads USERGROUPS_ENAB
   * from it to tell whether `userdel` also removes the user's group (cr.29d).
   * Unset (the dev mock, tests that do not ask): PVE's default, `yes` (probe
   * P06), is assumed without reading anything.
   */
  loginDefsPath?: string
  /**
   * Absolute path to PVE's /etc/pve/user.cfg (default: that path): every
   * user verb reads its `@pam` logins, which are system accounts (cr.58, L2)
   * — and the user CREATE refuses a name that is such a login with no unix
   * account, the dormant-admin case (cr.58r, review P4). An ABSENT file (a
   * node without pmxcfs, the dev mock) holds no login; one that cannot be
   * read refuses 503.
   */
  pveUserCfgPath?: string
  /**
   * Is `smbpasswd` present and executable on this node? Defaults to a real
   * access(X_OK) probe. The dev mock overrides it to `true` (nothing is ever
   * really spawned there), and tests override it to `false` to prove the
   * missing-samba path.
   */
  smbpasswdAvailable?: () => Promise<boolean>
  /** The server's resolved mdadm.conf path — the id gate's AHR pool read asks the same file. */
  mdadmConfPath?: string
}

/** A strict passdb read (cr.58): the entries, or why `pdbedit -L` could not list them. */
type PassdbRead = { entries: PassdbEntry[] } | { unreadable: string }

export async function shareIdentityRoutes(
  server: FastifyInstance,
  opts: ShareIdentityRouteOptions,
) {
  const { executor, jobQueue, confirmStore, smbConfPath, exportsPath } = opts
  const smbAvailable = opts.smbpasswdAvailable ?? smbpasswdIsInstalled

  /**
   * Run smbpasswd, turning a spawn failure into an actionable message. execFile
   * REJECTS on ENOENT/EACCES instead of returning an exit code (see
   * executor/prod.ts), so the `exitCode !== 0` guards at the call sites below
   * never fire on a node without samba — the operator got Node's raw
   * `spawn /usr/bin/smbpasswd ENOENT` instead (issue #6). The routes preflight
   * with `smbAvailable()`; this is the belt-and-braces for samba going away
   * between that check and the queued job actually running.
   */
  async function execSmbpasswd(args: string[], execOpts?: ExecOptions): Promise<ExecResult> {
    try {
      return await executor.exec(SMBPASSWD, args, execOpts)
    }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT')
        throw new Error(SMB_NOT_INSTALLED)
      throw err
    }
  }

  // --- getent-backed reads (source-agnostic — the Epic 8 seam) --------------

  /** All passwd entries (getent passwd). */
  async function allUsers(): Promise<PasswdEntry[]> {
    const r = await executor.exec(GETENT, ['passwd'])
    if (r.exitCode !== 0 && !r.stdout.trim())
      return []
    return parsePasswd(r.stdout)
  }

  /** All group entries (getent group). */
  async function allGroups(): Promise<GroupEntry[]> {
    const r = await executor.exec(GETENT, ['group'])
    if (r.exitCode !== 0 && !r.stdout.trim())
      return []
    return parseGroups(r.stdout)
  }

  /**
   * The Samba passdb entries (pdbedit -L), STRICT: throws a sentence when the
   * passdb cannot be read. The post-smbpasswd verify (identity.3) uses this —
   * an unreadable passdb must not pass for "no entry" there.
   */
  async function readPassdb(): Promise<PassdbEntry[]> {
    let r: ExecResult
    try {
      r = await executor.exec(PDBEDIT, ['-L'])
    }
    catch (err) {
      throw new Error(`Could not read Samba's password database (pdbedit -L): ${err instanceof Error ? err.message : String(err)}`)
    }
    if (r.exitCode !== 0 && !r.stdout.trim())
      throw new Error(`Could not read Samba's password database (pdbedit -L): ${r.stderr.trim() || `exit code ${r.exitCode}`}`)
    return parsePdbeditEntries(r.stdout)
  }

  /**
   * The Samba passdb entries (pdbedit -L), FAIL-OPEN: never throws. pdbedit
   * ships in the `samba` package, and execFile REJECTS (rather than returning
   * an exit code) when the binary is missing, so on a node without samba this
   * would otherwise 500 the whole Share Users list (issue #6). No passdb means
   * nobody holds an SMB password, and `smbEnabled: false` for everyone is the
   * honest answer.
   *
   * The LIST GETs only (`GET /identity/users`, `GET /identity/users/:name`;
   * cr.58, review M4): a gate or a job that read this would take a transient
   * `pdbedit` failure for "no entry" and skip `smbpasswd -d`, skip the
   * `pdbedit -x` before `userdel`, or let a password land on another
   * account's entry. Gates and jobs read {@link passdbForGuard}.
   */
  async function smbEntries(): Promise<PassdbEntry[]> {
    try {
      return await readPassdb()
    }
    catch {
      return []
    }
  }

  /**
   * The Samba passdb as a gate or a job reads it (cr.58, review M4): STRICT.
   * A `pdbedit -L` that ran and failed (exit non-zero — "tdb locked", a
   * corrupt tdb — even with some lines printed, which would be a partial
   * list) is `{ unreadable }`, never "no entries"; the gate that needs it
   * refuses 503 and names the read. There is no passdb to keep consistent
   * only when Samba is not installed: `smbAvailable()` false (the routes'
   * issue #6 preflight), or `pdbedit` itself missing (ENOENT — it ships in
   * the `samba` package with smbd, so nothing serves SMB logons without it;
   * a missing binary is not a transient failure).
   */
  async function passdbForGuard(): Promise<PassdbRead> {
    if (!(await smbAvailable()))
      return { entries: [] }
    let r: ExecResult
    try {
      r = await executor.exec(PDBEDIT, ['-L'])
    }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT')
        return { entries: [] }
      return { unreadable: err instanceof Error ? err.message : String(err) }
    }
    if (r.exitCode !== 0)
      return { unreadable: r.stderr.trim() || `exit code ${r.exitCode}` }
    return { entries: parsePdbeditEntries(r.stdout) }
  }

  /** The 503 of a gate that could not read the passdb (cr.58): names the read and what it could not check. */
  function passdbUnreadable(detail: string, check: string): Refusal {
    return {
      status: 503,
      code: 'UNAVAILABLE',
      message: `ANAS could not read Samba's password database (pdbedit -L: ${detail}), so it cannot check ${check} — nothing was done`,
    }
  }

  /**
   * Run `smbpasswd -a -s <name>` with the password on stdin (never argv —
   * never logged). Throws the smbpasswd message on a non-zero exit.
   */
  async function smbpasswdAdd(name: string, password: string): Promise<void> {
    const r = await execSmbpasswd(['-a', '-s', name], { stdin: `${password}\n${password}\n` })
    if (r.exitCode !== 0)
      throw new Error(r.stderr.trim() || `smbpasswd exited with code ${r.exitCode}`)
  }

  /**
   * Set an SMB password and PROVE it landed on an entry that serves the account
   * (identity.3, #68). tdbsam keys entries by the lowercased name but stores the
   * name as first written, and `smbpasswd -a Alice` on an orphan stored as
   * `alice` exits 0 while leaving the stored name — and so the logon mapping —
   * broken: Samba accepts the password, `getpwnam(alice)` fails, the session
   * becomes a guest. So after smbpasswd, `pdbedit -L` must show the name
   * EXACTLY, with the uid `getent passwd <name>` gives. On a mismatch the
   * stale entry is dropped (`pdbedit -x -u <stored>` — the fix an operator
   * does by hand) and the password set again, then re-verified. An entry that
   * belongs to ANOTHER live account is never removed (the routes refuse that
   * case before the job runs). Returns the replaced stored name, if any.
   */
  async function setSmbPasswordVerified(
    name: string,
    password: string,
    updateProgress: (message: string) => void,
  ): Promise<string | undefined> {
    await smbpasswdAdd(name, password)
    const account = await resolveUser(name)
    if (!account)
      throw new Error(`User '${name}' does not resolve (getent passwd), so its SMB entry cannot be checked against it`)
    const entry = passdbEntry(await readPassdb(), name)
    if (passdbServes(entry, name, account.uid))
      return undefined
    if (!entry)
      throw new Error(`smbpasswd reported success, but Samba's password database has no entry for '${name}'`)
    if (passdbOwnedByOther(entry, account.uid))
      throw new Error(`Samba's password database entry for '${name}' is stored as '${entry.stored}', which belongs to another account (uid ${entry.uid}); Samba matches user names case-insensitively, so '${name}' cannot hold its own SMB password. ANAS did not remove that entry.`)

    const stale = entry.stored
    updateProgress(`Replacing the SMB entry stored as '${stale}' for '${name}'`)
    const dropped = await executor.exec(PDBEDIT, ['-x', '-u', stale])
    if (dropped.exitCode !== 0)
      throw new Error(`Samba's password database stores the entry for '${name}' as '${stale}', and removing it failed: ${dropped.stderr.trim() || `pdbedit exited with code ${dropped.exitCode}`}`)
    server.log.info(`identity: SMB passdb entry stored as '${stale}' did not match account '${name}' (uid ${account.uid}); replaced it (pdbedit -x -u ${stale}, then smbpasswd -a ${name})`)

    await smbpasswdAdd(name, password)
    const again = passdbEntry(await readPassdb(), name)
    if (!passdbServes(again, name, account.uid)) {
      const shown = again ? `'${again.stored}' (uid ${again.uid ?? 'unmapped'})` : 'no entry at all'
      throw new Error(`Samba's password database still does not hold '${name}' exactly after replacing the entry stored as '${stale}': it shows ${shown}. Remove it with 'pdbedit -x -u ${again?.stored ?? name}' and set the SMB password again.`)
    }
    return stale
  }

  /** Names present in the LOCAL files DB → ANAS can manage them. */
  async function localUserNames(): Promise<Set<string>> {
    const r = await executor.exec(GETENT, ['-s', 'files', 'passwd'])
    if (r.exitCode !== 0 && !r.stdout.trim())
      return new Set()
    return new Set(parsePasswd(r.stdout).map(u => u.name))
  }

  /** Group names present in the LOCAL files DB. */
  async function localGroupNames(): Promise<Set<string>> {
    const r = await executor.exec(GETENT, ['-s', 'files', 'group'])
    if (r.exitCode !== 0 && !r.stdout.trim())
      return new Set()
    return new Set(parseGroups(r.stdout).map(g => g.name))
  }

  /** name → shadow expire-days (getent shadow), for the `locked` flag. */
  async function shadowExpiry(): Promise<Map<string, string>> {
    const r = await executor.exec(GETENT, ['shadow'])
    if (r.exitCode !== 0 && !r.stdout.trim())
      return new Map()
    return parseShadowExpiry(r.stdout)
  }

  /** Resolve a single user by name (getent passwd <name>), or null. */
  async function resolveUser(name: string): Promise<PasswdEntry | null> {
    const r = await executor.exec(GETENT, ['passwd', name])
    if (r.exitCode !== 0 || !r.stdout.trim())
      return null
    return parsePasswd(r.stdout)[0] ?? null
  }

  /** Resolve a single group by name (getent group <name>), or null. */
  async function resolveGroup(name: string): Promise<GroupEntry | null> {
    const r = await executor.exec(GETENT, ['group', name])
    if (r.exitCode !== 0 || !r.stdout.trim())
      return null
    return parseGroups(r.stdout)[0] ?? null
  }

  /** Is the user resolvable from the LOCAL files DB (manageable, not directory)? */
  async function isLocalUser(name: string): Promise<boolean> {
    const r = await executor.exec(GETENT, ['-s', 'files', 'passwd', name])
    return r.exitCode === 0 && !!r.stdout.trim()
  }

  /** Is the group resolvable from the LOCAL files DB? */
  async function isLocalGroup(name: string): Promise<boolean> {
    const r = await executor.exec(GETENT, ['-s', 'files', 'group', name])
    return r.exitCode === 0 && !!r.stdout.trim()
  }

  /** Assemble the enriched ShareUser from an entry and the joined lookups. */
  function toShareUser(
    entry: PasswdEntry,
    groups: GroupEntry[],
    passdb: PassdbEntry[],
    local: boolean,
    expire: string,
  ): ShareUser {
    // identity.3: the entry Samba would use is found case-folded, but only an
    // exact-case entry mapped to this account's uid lets it log in. A folded
    // match that is nobody's (an orphan) is reported by its stored name so the
    // panel can say what to repair; one that belongs to another live account
    // is that account's, not a mismatch of this one.
    const smb = passdbEntry(passdb, entry.name)
    const serves = passdbServes(smb, entry.name, entry.uid)
    const mismatch = smb && !serves && !passdbOwnedByOther(smb, entry.uid) ? smb.stored : undefined
    return {
      name: entry.name,
      uid: entry.uid,
      fullName: entry.gecos || null,
      primaryGroup: primaryGroupName(entry, groups),
      groups: userGroups(entry, groups),
      smbEnabled: serves,
      ...(mismatch !== undefined ? { smbEntryMismatch: mismatch } : {}),
      locked: isExpired(expire),
      local,
    }
  }

  // --- the guard (story cr.42, WAVE3-DESIGN §2.5 identity row, §3.3) -------
  //
  // Every identity verb is a guard spec: the route runs its gates, the job
  // runs the SAME gates again against facts read when it starts, and the queue
  // starts it only while it holds the object's keys. The object's id is its
  // uid / gid, never its name: a user deleted and re-created under the same
  // name between the request and the job is another user (IDENTITY_MISMATCH),
  // and the job acts on what it read, never on the request-time entry.

  /** The per-run reads the identity gates share (one per guard run, never across doors). */
  const idReads = {
    user: (reads: GuardReads, name: string) => reads.once(`passwd:${name}`, () => resolveUser(name)),
    group: (reads: GuardReads, name: string) => reads.once(`group:${name}`, () => resolveGroup(name)),
    /**
     * Every account (`getent passwd`), STRICT: null when the database could
     * not be read. The list GETs fail open (`allUsers`); a gate never does.
     * cr.58r (review P2, the rule {@link passdbForGuard} already applies to
     * `pdbedit -L`): a non-zero exit is unreadable EVEN WITH partial stdout —
     * an NSS module that died mid-listing prints what it got, and a listing
     * missing lines is not a fact a gate may decide on (a cut-off `sudo:x:27:`
     * membership line would read the admin as nobody).
     */
    users: (reads: GuardReads) => reads.once('passwd', async (): Promise<PasswdEntry[] | null> => {
      const r = await executor.exec(GETENT, ['passwd'])
      return r.exitCode !== 0 ? null : parsePasswd(r.stdout)
    }),
    groups: (reads: GuardReads) => reads.once('group', () => allGroups()),
    /** Every group (`getent group`), STRICT: null when the database could not be read (cr.58r: any non-zero exit, partial output or not). */
    groupsStrict: (reads: GuardReads) => reads.once('group:strict', async (): Promise<GroupEntry[] | null> => {
      const r = await executor.exec(GETENT, ['group'])
      return r.exitCode !== 0 ? null : parseGroups(r.stdout)
    }),
    /** The Samba passdb, STRICT (cr.58, {@link passdbForGuard}): a gate never reads the fail-open list. */
    passdb: (reads: GuardReads) => reads.once('passdb', () => passdbForGuard()),
    /** One read of smb.conf per guard run, with the owner's three answers. */
    smbConf: (reads: GuardReads) => reads.once('smb.conf', () => smbConfFile.read(smbConfPath)),
    /** One read of /etc/exports per guard run, with the owner's three answers. */
    exports: (reads: GuardReads) => reads.once('exports', () => exportsFile.read(exportsPath)),
    /** cr.58 (L2): the `@pam` PVE logins; null when user.cfg could not be read (an ABSENT file holds none). */
    pveLogins: (reads: GuardReads) => reads.once('user.cfg', async (): Promise<Set<string> | null> => {
      try {
        return pamLogins(await readConfig(opts.pveUserCfgPath ?? PVE_USER_CFG))
      }
      catch {
        return null
      }
    }),
    /** cr.29d: does userdel remove a user's same-named group here (login.defs USERGROUPS_ENAB)? */
    usergroupsEnab: (reads: GuardReads) => reads.once('login.defs', async (): Promise<boolean> => {
      if (opts.loginDefsPath === undefined)
        return true
      let text: string | null
      try {
        text = await readConfig(opts.loginDefsPath)
      }
      catch {
        text = null
      }
      return userdelRemovesUserGroup(text)
    }),
    /** Every LOCAL group (`getent -s files group`), STRICT: null when it could not be read (cr.58r: any non-zero exit, partial output or not). */
    localGroupsStrict: (reads: GuardReads) => reads.once('group:files:strict', async (): Promise<GroupEntry[] | null> => {
      const r = await executor.exec(GETENT, ['-s', 'files', 'group'])
      return r.exitCode !== 0 ? null : parseGroups(r.stdout)
    }),
    /**
     * Every LOCAL account (`getent -s files passwd`), STRICT: null when it
     * could not be read. cr.29e: the userdel mirror's "another account's
     * primary group" check reads the files source only — userdel does.
     * cr.58r: any non-zero exit is unreadable, partial output or not.
     */
    localUsersStrict: (reads: GuardReads) => reads.once('passwd:files:strict', async (): Promise<PasswdEntry[] | null> => {
      const r = await executor.exec(GETENT, ['-s', 'files', 'passwd'])
      return r.exitCode !== 0 ? null : parsePasswd(r.stdout)
    }),
  }

  /**
   * What `userdel` does to the user's same-named group (cr.29d): `group` the
   * one it removes (null: none), or the database that could not be read.
   */
  type UserGroupFate = { group: GroupEntry | null } | { unreadable: string }

  interface UserObject {
    name: string
    entry: PasswdEntry
    local: boolean
    /** The delete only (cr.29d): the group userdel will remove with the user. */
    fate?: UserGroupFate
    /**
     * Enable, disable and delete (cr.58): the passdb as this guard run read
     * it — the SMB half of the verb acts on it (`smbpasswd -d/-e`, `pdbedit
     * -x`), and {@link passdbReadGate} refuses before the first act when it
     * is unreadable.
     */
    passdb?: PassdbRead
  }

  /** {@link groupRemovedWithUser} on what the node has now (cr.29d). */
  async function userGroupFate(entry: PasswdEntry, reads: GuardReads): Promise<UserGroupFate> {
    if (!(await idReads.usergroupsEnab(reads)))
      return { group: null }
    const local = await idReads.localGroupsStrict(reads)
    if (local === null)
      return { unreadable: 'the local group file (getent -s files group)' }
    const group = local.find(g => g.name === entry.name)
    if (!group)
      return { group: null }
    const localUsers = await idReads.localUsersStrict(reads)
    if (localUsers === null)
      return { unreadable: 'the local account file (getent -s files passwd)' }
    return { group: groupRemovedWithUser(entry, group, localUsers) }
  }
  interface GroupObject { name: string, entry: GroupEntry, local: boolean }
  /** A create's object: the name it claims (no id exists yet). */
  interface NameSlot { name: string }

  /**
   * The name key of a verb that changes the account namespace (create,
   * delete). Case-FOLDED: Samba finds a passdb entry case-insensitively
   * (identity.3), so a create of `Alice` and one of `alice` must not run side
   * by side — each job's passdb gate would pass before the other's smbpasswd
   * landed.
   */
  function nameClaim(name: string) {
    return idnameClaim(name.toLowerCase())
  }

  /**
   * The (share, parameter) pairs that reference an identity (identity.1d,
   * extended by cr.30 to every user-list parameter of WAVE2-DESIGN §6 C4:
   * `valid users`, `invalid users`, `read list`, `write list`, `admin users`,
   * `force user`, `force group`; quoted entries, `[global]`, `%S` and `+&`
   * read the way Samba reads them). A user matches bare entries; a group
   * matches the `@`/`+`/`&` forms and `force group` (any spelling); the match
   * is case-folded (Samba is case-insensitive in smb.conf too).
   *
   * Returns `{ refs, unknown }`: `unknown` is true when smb.conf could not
   * be read (a read error, not an absent file) — the route then discloses it
   * at the confirm door instead of failing open silently (the ahr-mutate D3
   * pattern), and the job refuses when it cannot read what the confirm could.
   * An ABSENT file (samba removed) genuinely means no references.
   */
  async function sharesReferencing(
    reads: GuardReads,
    name: string,
    isGroup: boolean,
  ): Promise<{ refs: IdentityRefHit[], unknown: boolean }> {
    const read = await idReads.smbConf(reads)
    if (read.code === 'unreadable')
      return { refs: [], unknown: true }
    return { refs: read.code === 'ok' ? smbShares.text.identityReferences(read.text, name, isGroup) : [], unknown: false }
  }

  /** The hard-409 refusal for a referenced identity — ONE shape for both verbs and both doors. */
  function referencedRefusal(kind: 'user' | 'group', name: string, refs: IdentityRefHit[]): Refusal {
    // One line per share, naming every parameter of it that holds the name:
    // `media (valid users, write list), archive (force user)`.
    const byShare = new Map<string, string[]>()
    for (const ref of refs) {
      const params = byShare.get(ref.share) ?? []
      if (!params.includes(ref.parameter))
        params.push(ref.parameter)
      byShare.set(ref.share, params)
    }
    const listed = Array.from(byShare, ([share, params]) => `${share} (${params.join(', ')})`)
    return {
      status: 409,
      code: 'CONFLICT',
      reason: 'referenced-by-share',
      message: `${kind === 'user' ? 'User' : 'Group'} '${name}' is referenced by share(s): ${listed.join(', ')}. Remove it from those share parameters first. This refusal has no confirm bypass.`,
    }
  }

  /** 409 for a mutation aimed at a directory-provided (read-only) identity. */
  function directoryRefusal(kind: 'user' | 'group', name: string): Refusal {
    return {
      status: 409,
      code: 'CONFLICT',
      message: `${kind === 'user' ? 'User' : 'Group'} '${name}' is directory-provided (not in the local files DB) and is read-only here`,
    }
  }

  /**
   * The cr.3 hard-409 (Principle 14 "blocked" — like the reference refusal, no
   * confirm code is minted): the target's uid/gid is outside the share band,
   * so it is a system account and ANAS never changes it (review C3).
   */
  function systemAccountRefusal(kind: 'user' | 'group', name: string, id: number): Refusal {
    const what = kind === 'user' ? 'User' : 'Group'
    return {
      status: 409,
      code: 'SYSTEM_ACCOUNT',
      message: `${what} '${name}' (${kind === 'user' ? 'uid' : 'gid'} ${id}) is a system account. System accounts (${SYSTEM_IDS}) are managed outside ANAS.`,
    }
  }

  /** The Samba preflight (issue #6) as a gate: the sentence names what was NOT done. */
  function sambaInstalledGate<O>(notDone: string): Gate<O> {
    return async () => (await smbAvailable())
      ? null
      : { status: 400, code: 'VALIDATION_ERROR', message: `${SMB_NOT_INSTALLED}. ${notDone}` }
  }

  // User gates (each one function, run by both doors).

  const localUserGate: Gate<UserObject> = async o => o.local ? null : directoryRefusal('user', o.name)

  /**
   * What makes an in-band account a system account anyway (cr.58 L2, as
   * identity.5 left it): a Proxmox VE @pam login of the same name. `{ system }`
   * the reason, `{ unreadable }` user.cfg could not be read (the caller
   * refuses 503 — fail closed: an unread list is never "not a login"), null
   * an account ANAS may change. No group is read: membership is not a
   * criterion (identity.5).
   */
  async function pamLoginFact(entry: PasswdEntry, reads: GuardReads): Promise<{ system: string } | { unreadable: string } | null> {
    const logins = await idReads.pveLogins(reads)
    if (logins === null)
      return { unreadable: `Proxmox VE's user list (${opts.pveUserCfgPath ?? PVE_USER_CFG})` }
    if (logins.has(entry.name))
      return { system: `it is a Proxmox VE login ('${entry.name}@pam')` }
    return null
  }

  /**
   * Is this account a system account (cr.3 band, cr.58 @pam login)? The refusal
   * when it is — or a 503 when what decides it cannot be read. `act` is
   * appended to the sentence when the refused account is not the verb's own
   * object (a group member, L1).
   */
  async function systemUserRefusal(entry: PasswdEntry, reads: GuardReads, act = ''): Promise<Refusal | null> {
    if (!isMutableShareId(entry.uid)) {
      const band = systemAccountRefusal('user', entry.name, entry.uid)
      return act ? { ...band, message: `${band.message}${act}` } : band
    }
    const fact = await pamLoginFact(entry, reads)
    if (fact === null)
      return null
    if ('unreadable' in fact)
      return { status: 503, code: 'UNAVAILABLE', message: `ANAS could not read ${fact.unreadable}, so it cannot check that user '${entry.name}' is not a system account — nothing was done` }
    return {
      status: 409,
      code: 'SYSTEM_ACCOUNT',
      message: `User '${entry.name}' (uid ${entry.uid}) is a system account: ${fact.system}. System accounts (${SYSTEM_ACCOUNTS}) are managed outside ANAS.${act}`,
    }
  }

  /**
   * cr.3: the uid must be in the mutable share band (`isMutableShareId`);
   * cr.58 (L2): and the account must not be a Proxmox VE @pam login — every
   * user verb (SMB password, enable, disable, delete), at both doors.
   */
  const mutableUserGate: Gate<UserObject> = async (o, reads) => systemUserRefusal(o.entry, reads)

  /**
   * identity.3: smbpasswd lands on the entry Samba finds case-folded — when
   * that entry is ANOTHER live account's, setting this password would change
   * that account's. Re-run in the job: an entry that appears while the job
   * waits would otherwise take the password.
   */
  const passdbNotOwnedGate: Gate<UserObject> = async (o, reads) => {
    // cr.58 (M4): an unreadable passdb is not "no entry" — smbpasswd would
    // land on whatever entry Samba finds, another account's included.
    const passdb = await idReads.passdb(reads)
    if ('unreadable' in passdb)
      return passdbUnreadable(passdb.unreadable, `that the SMB entry '${o.name}' would write is not another account's. The password was NOT changed`)
    const existing = passdbEntry(passdb.entries, o.name)
    if (!existing || !passdbOwnedByOther(existing, o.entry.uid))
      return null
    return {
      status: 409,
      code: 'CONFLICT',
      reason: 'passdb-entry-owned',
      message: `Samba's password database entry for '${o.name}' is stored as '${existing.stored}', which belongs to another account (uid ${existing.uid}). Samba matches user names case-insensitively, so '${o.name}' cannot hold its own SMB password. The password was NOT changed.`,
    }
  }

  /**
   * cr.58 (review M4): enable, disable and delete act on the user's SMB entry
   * (`smbpasswd -e/-d`, `pdbedit -x` before `userdel`), so a passdb that
   * cannot be read refuses before the first act — at the route a 503, in the
   * job a failed job with the same sentence — never a skipped SMB step.
   */
  function passdbReadGate(check: string): Gate<UserObject> {
    return async o => o.passdb && 'unreadable' in o.passdb ? passdbUnreadable(o.passdb.unreadable, check) : null
  }

  /**
   * The user's own SMB entry in a strict read: found case-folded the way
   * smbpasswd / Samba find it (identity.1b), never one that belongs to
   * another live account (identity.3). Null: none (or the read refused).
   */
  function ownSmbEntry(o: UserObject): PassdbEntry | null {
    if (!o.passdb || 'unreadable' in o.passdb)
      return null
    const smb = passdbEntry(o.passdb.entries, o.name)
    return smb && !passdbOwnedByOther(smb, o.entry.uid) ? smb : null
  }

  /** identity.1d / cr.30: a name a share still carries in any user-list parameter (hard, no bypass). */
  const userNotReferencedGate: Gate<UserObject> = async (o, reads) => {
    const { refs } = await sharesReferencing(reads, o.name, false)
    return refs.length > 0 ? referencedRefusal('user', o.name, refs) : null
  }

  // Group gates.

  const localGroupGate: Gate<GroupObject> = async o => o.local ? null : directoryRefusal('group', o.name)

  /** cr.3: the delete door's band. gid 100 (`users`) is outside it, so it is never deleted (identity.5). */
  const mutableGroupGate: Gate<GroupObject> = async o =>
    isMutableShareId(o.entry.gid) ? null : systemAccountRefusal('group', o.name, o.entry.gid)

  /**
   * The Members door's band (identity.5, #78): the share band plus the
   * default primary group `users` (gid 100, {@link isJoinableGroup}) — a
   * user whose primary group is another one can join it, so a share's
   * `@users` grant reaches them too. root and every other system group stay
   * refused; who is added or removed is {@link membersGate}'s question.
   */
  const joinableGroupGate: Gate<GroupObject> = async o =>
    isJoinableGroup(o.entry.gid) ? null : systemAccountRefusal('group', o.name, o.entry.gid)

  /**
   * groupdel cannot run while the group is ANY account's primary group (the
   * account would be left with an unresolvable primary gid). Every resolvable
   * account is checked, not only local ones: a directory user pinned to this
   * gid would be broken the same way.
   *
   * `except` (a user delete's going group, cr.29e) is the account being
   * deleted itself: its own primary gid leaves with it, so it is not who the
   * check guards. It is matched by name AND uid (cr.29e review): nsswitch can
   * hold a directory account under the SAME name as the local user with
   * another uid, and that account's primary group is exactly what userdel
   * would orphan — excepting by name alone let it through.
   */
  function primaryGroupGate(except?: { name: string, uid: number }): Gate<GroupObject> {
    return async (o, reads) => {
      const users = await idReads.users(reads)
      if (users === null)
        return accountsUnreadable(`that group '${o.name}' is nobody's primary group`)
      const primaries = users
        .filter(u => u.gid === o.entry.gid && !(except !== undefined && u.name === except.name && u.uid === except.uid))
        .map(u => u.name)
      if (primaries.length === 0)
        return null
      return {
        status: 409,
        code: 'CONFLICT',
        reason: 'primary-group-in-use',
        message: `Group '${o.name}' is the primary group of: ${primaries.join(', ')}. Change their primary group (or remove the users) first. This refusal has no confirm bypass.`,
      }
    }
  }

  const notPrimaryGroupGate = primaryGroupGate()

  const groupNotReferencedGate: Gate<GroupObject> = async (o, reads) => {
    const { refs } = await sharesReferencing(reads, o.name, true)
    return refs.length > 0 ? referencedRefusal('group', o.name, refs) : null
  }

  /**
   * cr.29d: a user delete never removes a group behind the group delete's
   * gates. When userdel will take the user's same-named group with it (see
   * {@link groupRemovedWithUser}), that group passes the group delete's own
   * gates first — the band (cr.3), "nobody else's primary group" and the
   * share references (cr.30); local is given (userdel removes it from
   * /etc/group). The primary-group gate reads ALL of NSS (minus the user
   * being deleted) and is deliberately over-strict (cr.29e): the mirror said
   * "removed" precisely because no LOCAL account holds the gid, so this is
   * where a directory account's primary group makes the delete REFUSE —
   * userdel would remove the group and orphan that account's primary gid. A
   * refusal keeps the group gate's code and reason, its sentence led by why
   * the user delete reached the group.
   */
  const userGroupGate: Gate<UserObject> = async (o, reads) => {
    const fate = o.fate
    if (!fate)
      return null
    if ('unreadable' in fate) {
      return {
        status: 503,
        code: 'UNAVAILABLE',
        message: `ANAS could not read ${fate.unreadable}, so it cannot tell whether deleting user '${o.name}' would also remove its group '${o.name}' — nothing was done`,
      }
    }
    const group = fate.group
    if (!group)
      return null
    const target: GroupObject = { name: group.name, entry: group, local: true }
    for (const gate of [mutableGroupGate, primaryGroupGate({ name: o.name, uid: o.entry.uid }), groupNotReferencedGate]) {
      const refused = await gate(target, reads)
      if (refused) {
        return {
          ...refused,
          message: `Deleting user '${o.name}' would also remove group '${group.name}' (gid ${group.gid}): userdel removes a user's same-named primary group when no other local account uses it, and that group cannot be deleted. ${refused.message}`,
        }
      }
    }
    return null
  }

  /** A gate that could not read the account database refuses (fail closed, §3.2). */
  function accountsUnreadable(check: string): Refusal {
    return { status: 503, code: 'UNAVAILABLE', message: `ANAS could not read the account database (getent passwd), so it cannot check ${check} — nothing was done` }
  }

  /**
   * Members being ADDED must resolve (getent); removals need not (a stale
   * member line is removed by name). cr.58 (review L1): the group's gid is
   * not the only id a members edit changes — every member that resolves,
   * added or removed, passes the user verbs' system-account test on ITS
   * account ({@link systemUserRefusal}: the band, a PVE @pam login).
   * `gpasswd -a www-data media` handed pveproxy's account the share group's
   * files; `gpasswd -d` of a service's or a PVE login's membership is the
   * same system management, from the other side. A
   * member is looked up by its exact name in `getent passwd` — what gpasswd
   * resolves it to.
   */
  function membersGate(add: string[], remove: string[]): Gate<GroupObject> {
    return async (o, reads) => {
      if (add.length === 0 && remove.length === 0)
        return null
      const users = await idReads.users(reads)
      if (users === null)
        return accountsUnreadable(`that ${[...add, ...remove].join(', ')} exist and are not system accounts`)
      const byName = new Map(users.map(u => [u.name, u]))
      const missing = add.filter(u => !byName.has(u))
      if (missing.length > 0)
        return { status: 400, code: 'VALIDATION_ERROR', message: `Unknown user(s): ${missing.join(', ')}` }
      for (const [member, verb] of [...add.map(u => [u, 'added to'] as const), ...remove.map(u => [u, 'removed from'] as const)]) {
        const entry = byName.get(member)
        if (!entry)
          continue
        const refused = await systemUserRefusal(entry, reads, ` It cannot be ${verb} group '${o.name}' here.`)
        if (refused)
          return refused
      }
      return null
    }
  }

  /**
   * The delete's advisory: smb.conf could not be read, so the reference gate
   * saw nothing; or the file was read but loads other configuration ANAS does
   * not read (own.5), so a share defined there may depend on this account.
   */
  async function smbConfAdvisories(reads: GuardReads, name: string, isGroup: boolean, whom?: string): Promise<Advisory[]> {
    // The text is the SAME read sharesReferencing performed (`reads.once`).
    const [{ unknown }, read] = await Promise.all([sharesReferencing(reads, name, isGroup), idReads.smbConf(reads)])
    if (unknown)
      return [{ key: 'unreadable:smb.conf', warning: `ANAS could not read smb.conf to check for share references. If this node has SMB shares, verify none of them names ${whom ?? `this ${isGroup ? 'group' : 'user'}`} before confirming.` }]
    return read.code === 'ok' && smbShares.text.otherConfiguration(read.text).length > 0
      ? [{ key: 'unread:smb-other-config', warning: SMB_OTHER_CONFIG_WARNING }]
      : []
  }

  /**
   * The reference gate passes on an unreadable smb.conf (the route discloses
   * it in the confirm instead). When the job cannot read the file the confirm
   * DID read, the operator confirmed a check the job cannot repeat: fail
   * closed, nothing done.
   */
  function refuseNewlyUnreadable(newAdvisories: string[], whom: string): void {
    if (newAdvisories.length === 0)
      return
    throw new GuardRefusalError({
      status: 409,
      code: 'STATE_CHANGED',
      message: `ANAS could not read smb.conf when the job ran, so it cannot check that no share names ${whom} (it could at the confirmation) — nothing was done; confirm again`,
    })
  }

  /** The verbs on an existing user. */
  type UserVerb = 'smb-password' | 'enable' | 'disable' | 'delete'

  /**
   * The guard spec of a verb on an existing user (WAVE3-DESIGN §3.3 User row):
   *  - id: the uid (`getent passwd <name>`), compared by the job — a user
   *    deleted and re-created under the name is another user;
   *  - gates: local, band, then per verb — the SMB password re-checks Samba
   *    and the passdb entry's owner, the delete re-runs the share references;
   *  - scope (delete, cr.29d): the group userdel removes with the user, so
   *    the confirm binds it and a job that would remove another (or one the
   *    confirm did not name) refuses;
   *  - advisories (delete): an smb.conf that could not be read;
   *  - locks: `uid:<n>` exclusive; the delete also takes the name key, and
   *    the `gid:<n>` key of the group it removes.
   */
  function userGuardSpec(name: string, verb: UserVerb): GuardSpec<UserObject> {
    const gates: Gate<UserObject>[] = [localUserGate, mutableUserGate]
    if (verb === 'smb-password')
      gates.push(sambaInstalledGate('The password was NOT changed.'), passdbNotOwnedGate)
    if (verb === 'enable' || verb === 'disable')
      gates.push(passdbReadGate(`whether '${name}' has SMB access to ${verb}`))
    if (verb === 'delete')
      gates.push(userNotReferencedGate, userGroupGate, passdbReadGate(`whether '${name}' has an SMB password entry to remove before userdel`))
    const goingGroup = (o: UserObject): GroupEntry | null => o.fate && 'group' in o.fate ? o.fate.group : null
    return {
      operation: verb === 'smb-password' ? 'identity.smbpasswd.set' : `identity.user.${verb}`,
      object: {
        what: `User '${name}'`,
        read: async (reads) => {
          const entry = await idReads.user(reads, name)
          if (!entry)
            return null
          const object: UserObject = { name, entry, local: await isLocalUser(name) }
          if (verb === 'delete')
            object.fate = await userGroupFate(entry, reads)
          if (verb !== 'smb-password')
            object.passdb = await idReads.passdb(reads)
          return object
        },
        notFound: () => ({ status: 404, code: 'NOT_FOUND', message: `User '${name}' not found` }),
        id: async o => ({ uid: String(o.entry.uid) }),
        ...(verb === 'delete'
          ? {
              // cr.29d: '' = userdel removes no group; an unreadable fate is
              // an unbound scope (the route's gate has refused it already).
              scope: async (o: UserObject) => {
                if (!o.fate || 'unreadable' in o.fate)
                  return null
                return { group: o.fate.group ? `'${o.fate.group.name}' (gid ${o.fate.group.gid})` : '' }
              },
            }
          : {}),
        unbound: part => part === 'scope'
          ? `Could not read whether deleting user '${name}' would also remove its group — refusing`
          : `Could not read the uid of user '${name}' — refusing`,
      },
      gates,
      ...(verb === 'delete'
        ? {
            advisories: async (o: UserObject, reads: GuardReads) => {
              const group = goingGroup(o)
              return smbConfAdvisories(reads, o.name, false, group ? `this user or its group '${group.name}'` : undefined)
            },
          }
        : {}),
      locks: async (o) => {
        const group = verb === 'delete' ? goingGroup(o) : null
        return [
          uidClaim(o.entry.uid, name),
          ...(verb === 'delete' ? [nameClaim(name)] : []),
          ...(group ? [gidClaim(group.gid, group.name)] : []),
        ]
      },
    }
  }

  /** The verbs on an existing group. */
  type GroupVerb = 'members' | 'delete'

  /**
   * The guard spec of a verb on an existing group: id the gid; gates local,
   * band (members: the band plus `users`, identity.5; delete: the band
   * alone), then the added members resolve and no member added or removed is
   * a system account (members, cr.58 L1) or the primary-group use and the
   * share references (delete); locks `gid:<n>`, the delete also the name key.
   */
  function groupGuardSpec(name: string, verb: GroupVerb, add: string[] = [], remove: string[] = []): GuardSpec<GroupObject> {
    const gates: Gate<GroupObject>[] = [localGroupGate, verb === 'members' ? joinableGroupGate : mutableGroupGate]
    if (verb === 'members')
      gates.push(membersGate(add, remove))
    if (verb === 'delete')
      gates.push(notPrimaryGroupGate, groupNotReferencedGate)
    return {
      operation: `identity.group.${verb}`,
      object: {
        what: `Group '${name}'`,
        read: async (reads) => {
          const entry = await idReads.group(reads, name)
          return entry ? { name, entry, local: await isLocalGroup(name) } : null
        },
        notFound: () => ({ status: 404, code: 'NOT_FOUND', message: `Group '${name}' not found` }),
        id: async o => ({ gid: String(o.entry.gid) }),
        unbound: () => `Could not read the gid of group '${name}' — refusing`,
      },
      gates,
      ...(verb === 'delete' ? { advisories: async (o: GroupObject, reads: GuardReads) => smbConfAdvisories(reads, o.name, true) } : {}),
      locks: async o => [gidClaim(o.entry.gid, name), ...(verb === 'delete' ? [nameClaim(name)] : [])],
    }
  }

  // --- cr.29: the uid / gid a create passes to useradd / groupadd ----------
  //
  // Ruled 2026-10-15 (WAVE2-DESIGN §6; no tombstones): every create passes an
  // explicit `-u`/`-g`. The operator's own id is used as given (refused only
  // when an account holds it — the band is the schema's), never checked for
  // files; otherwise ANAS picks one that owns nothing under the paths it
  // manages (services/identity-ids.ts). The id is decided at the route door,
  // promised to the request, and the create's guard takes its `uid:`/`gid:`
  // key; the job re-checks it.

  /**
   * Ids promised to creates that have not finished: `uid:<n>` / `gid:<n>` →
   * the job that will use it (no job yet while the route is still deciding).
   * Two creates at once must not pick the same id, and the job queue's lock
   * keys only order jobs that already have one, so the pick consults this.
   * Runtime state of the job queue's own kind — once the job ends the account
   * database is the answer again — so a promise lapses when its job is no
   * longer queued or running, or (never submitted) after a minute.
   */
  const promisedIds = new Map<string, { jobId?: string, at: number }>()
  const PROMISE_UNSUBMITTED_MS = 60_000

  function promisedTo(key: string): boolean {
    const p = promisedIds.get(key)
    if (!p)
      return false
    const status = p.jobId !== undefined ? jobQueue.get(p.jobId)?.status : undefined
    const live = p.jobId !== undefined
      ? status === 'queued' || status === 'running'
      : Date.now() - p.at < PROMISE_UNSUBMITTED_MS
    if (!live)
      promisedIds.delete(key)
    return live
  }

  /** Promise `key` to this request — synchronously; false when another create holds it. */
  function promiseId(key: string): boolean {
    if (promisedTo(key))
      return false
    promisedIds.set(key, { at: Date.now() })
    return true
  }

  /** What a create decides about its id; the route door fills `id` and `key`, the job door reads them. */
  interface CreateId {
    kind: IdKind
    /** The operator gave it (never checked for files). */
    explicit: boolean
    id: number | null
    /** The promise this request holds (`uid:<n>`); null until the route door decided. */
    key: string | null
    /** Ids the pick moved past because they own something. */
    skipped: { id: number, where: string }[]
    /**
     * A user create's primary group when the request names one (cr.29c),
     * with the gid the route door read; absent = the default (GROUP=100).
     */
    primary?: { name: string, gid: number }
  }

  function createId(kind: IdKind, explicit: number | undefined): CreateId {
    return { kind, explicit: explicit !== undefined, id: explicit ?? null, key: null, skipped: [] }
  }

  /** The progress line's tail naming the ids a pick moved past (empty when none). */
  function skippedNote(state: CreateId): string {
    if (state.skipped.length === 0)
      return ''
    return ` (${state.skipped.map(s => `${state.kind} ${s.id} still owns ${s.where}`).join('; ')})`
  }

  /**
   * The delete confirm's one sentence about the number (cr.29): it stays on
   * the files; a create skips it while ANAS can still see it owning
   * something, but ids seen only in exported pools or backups cannot be
   * checked; re-creating with the same id is how the files come back.
   */
  function leftOnFiles(kind: IdKind, id: number): string {
    const whom = kind === 'uid' ? 'user' : 'group'
    return `Files owned by this ${whom} keep ${kind} ${id}. ANAS will not give ${kind} ${id} to a new ${whom} while it still owns files on an imported ZFS filesystem or under a share, but it cannot check ids seen only in exported pools, on disconnected disks or in backups. To give the files back later, re-create the ${whom} with ${idField(kind)} ${id}.`
  }

  /** `User ID` / `Group ID` — what the Add dialog calls the field. */
  function idField(kind: IdKind): string {
    return kind === 'uid' ? 'User ID' : 'Group ID'
  }

  function idWhom(kind: IdKind): string {
    return kind === 'uid' ? 'user' : 'group'
  }

  /** The 409 when a source of the check could not be read (fail closed, never a guess). */
  function idCheckUnreadable(state: CreateId, unreadable: string, id: number | null): Refusal {
    const what = id === null ? `which ${state.kind} is free` : `that ${state.kind} ${id} ${state.explicit ? 'is free' : 'owns no files'}`
    const out = state.explicit ? '' : ` To create the ${idWhom(state.kind)} without this check, give its ${idField(state.kind)} explicitly (an id you give is not checked for files).`
    return {
      status: 409,
      code: 'CONFLICT',
      reason: 'id-check-unreadable',
      message: `ANAS could not check ${what}: it could not read ${unreadable}. Nothing was created.${out}`,
    }
  }

  /** The 409 when an account already holds the id. */
  function idInUse(state: CreateId, id: number, holder: string, verb: string): Refusal {
    const next = state.explicit
      ? ` Give another ${idField(state.kind)}, or leave it empty and ANAS picks a free one.`
      : ' Create it again and ANAS picks another.'
    return {
      status: 409,
      code: 'CONFLICT',
      reason: 'id-in-use',
      message: `${state.kind} ${id} ${verb} ${idWhom(state.kind)} '${holder}'. Nothing was created.${next}`,
    }
  }

  /**
   * The create's id gate, run by both doors (the LAST gate, so a pass at the
   * route goes straight to the submit that binds its promise):
   *  - route door (`key` null): an explicit id must be held by no account and
   *    promised to no other create; otherwise one is picked (`pickId`) —
   *    either way the id is promised to this request;
   *  - job door: the promised id is still held by no account, and a PICKED id
   *    still owns nothing (ruling (j); nothing is re-picked — the job's lock
   *    is that id's key).
   */
  function createIdGate(state: CreateId): Gate<NameSlot> {
    return async (_slot, reads) => {
      const own: OwnershipReadOpts = {
        executor,
        reads,
        smbConf: () => idReads.smbConf(reads),
        exports: () => idReads.exports(reads),
        ...(opts.mdadmConfPath !== undefined ? { mdadmConfPath: opts.mdadmConfPath } : {}),
        ...opts.idCheck,
      }
      const keyOf = (n: number): string => `${state.kind}:${n}`

      if (state.key === null && state.explicit) {
        const id = state.id!
        const held = await idHolder(executor, state.kind, id)
        if ('unreadable' in held)
          return idCheckUnreadable(state, held.unreadable, id)
        if (held.holder !== null)
          return idInUse(state, id, held.holder, 'already belongs to')
        if (!promiseId(keyOf(id))) {
          return {
            status: 409,
            code: 'CONFLICT',
            reason: 'id-in-use',
            message: `${state.kind} ${id} is being given to another ${idWhom(state.kind)} by a create that has not finished. Nothing was created.`,
          }
        }
        state.key = keyOf(id)
        return null
      }

      if (state.key === null) {
        const accounts = state.kind === 'uid'
          ? (await idReads.users(reads))?.map(u => u.uid)
          : (await idReads.groupsStrict(reads))?.map(g => g.gid)
        if (accounts === undefined) {
          return state.kind === 'uid'
            ? accountsUnreadable('which uid is free')
            : { status: 503, code: 'UNAVAILABLE', message: 'ANAS could not read the group database (getent group), so it cannot check which gid is free — nothing was done' }
        }
        // cr.29c: step around numbers the OTHER kind holds, so a picked uid
        // never lands on a group's gid (or a picked gid on a user's uid).
        const others = state.kind === 'uid'
          ? (await idReads.groupsStrict(reads))?.map(g => g.gid)
          : (await idReads.users(reads))?.map(u => u.uid)
        if (others === undefined) {
          return state.kind === 'uid'
            ? { status: 503, code: 'UNAVAILABLE', message: 'ANAS could not read the group database (getent group), so it cannot check which uid no group holds as its gid — nothing was done' }
            : accountsUnreadable('which gid no user holds as its uid')
        }
        const avoid = { ids: others, held: (n: number) => promisedTo(`${otherKind(state.kind)}:${n}`) }
        const picked = await pickId(state.kind, accounts, { held: n => promisedTo(keyOf(n)), take: n => promiseId(keyOf(n)) }, own, avoid)
        if ('id' in picked) {
          state.id = picked.id
          state.key = keyOf(picked.id)
          state.skipped = picked.skipped
          return null
        }
        if (picked.refusal === 'unreadable')
          return idCheckUnreadable(state, picked.unreadable, null)
        const field = `${idWhom(state.kind)}'s ${idField(state.kind)}`
        const message = picked.refusal === 'tries'
          ? `The next ${ID_PICK_TRIES} free ${state.kind}s from ${picked.from} all still own files (${state.kind} ${picked.skipped[0].id} owns ${picked.skipped[0].where}, …), so ANAS did not pick one. Nothing was created. Give the ${field} explicitly.`
          : `No ${state.kind} from ${picked.from} to ${SHARE_ID_MAX} is free. Nothing was created. Give the ${field} explicitly (any free id from ${SHARE_ID_MIN}).`
        return { status: 409, code: 'CONFLICT', reason: 'no-free-id', message }
      }

      // The job door.
      const id = state.id!
      const held = await idHolder(executor, state.kind, id)
      if ('unreadable' in held)
        return idCheckUnreadable(state, held.unreadable, id)
      if (held.holder !== null)
        return idInUse(state, id, held.holder, 'was given meanwhile to')
      if (!state.explicit) {
        const owned = await idOwnership(state.kind, id, own)
        if ('unreadable' in owned)
          return idCheckUnreadable(state, owned.unreadable, id)
        if (owned.owns) {
          return {
            status: 409,
            code: 'STATE_CHANGED',
            reason: 'id-owns-files',
            message: `${state.kind} ${id} owns ${owned.where} now (it owned nothing when the request was checked). Nothing was created. Create it again and ANAS picks another.`,
          }
        }
      }
      return null
    }
  }

  /** The route door of a create: guardCheck, dropping the id promise on any refusal or throw. */
  async function createCheck(spec: GuardSpec<NameSlot>, state: CreateId): ReturnType<typeof guardCheck<NameSlot>> {
    const drop = (): void => {
      if (state.key !== null)
        promisedIds.delete(state.key)
    }
    try {
      const pre = await guardCheck(spec)
      if ('refusal' in pre)
        drop()
      return pre
    }
    catch (err) {
      drop()
      throw err
    }
  }

  /**
   * Submit a create's job with its id promise bound to it: the promise is
   * dropped as soon as the body ends (the account database answers from then
   * on), and lapses if the job is cancelled before it ever starts.
   */
  function submitCreate(state: CreateId, ...[operation, submitter, handler, submitOpts]: Parameters<JobQueue['submit']>): ReturnType<JobQueue['submit']> {
    const key = state.key!
    const job = jobQueue.submit(operation, submitter, async (...args) => {
      try {
        return await handler(...args)
      }
      finally {
        promisedIds.delete(key)
      }
    }, submitOpts)
    const p = promisedIds.get(key)
    if (p && p.jobId === undefined)
      p.jobId = job.id
    return job
  }

  /**
   * The guard spec of a create: the object is the name slot, the gates are
   * the request's with the id gate last. A create takes the case-folded name
   * key and its id's `uid:`/`gid:` key (cr.29); a user created into
   * supplementary groups changes those groups too, so it also takes their
   * `gid:` keys.
   */
  function createGuardSpec(kind: 'user' | 'group', name: string, gates: Gate<NameSlot>[], state: CreateId, groups: string[] = []): GuardSpec<NameSlot> {
    return {
      operation: kind === 'user' ? 'identity.user.add' : 'identity.group.add',
      object: {
        what: `${kind === 'user' ? 'User' : 'Group'} name '${name}'`,
        read: async () => ({ name }),
        id: async () => ({ name }),
        unbound: () => `Could not read the name '${name}' — refusing`,
        scopeLabels: { [state.kind]: `the ${state.kind}`, sameNumber: 'what holds the same number' },
      },
      gates: [...gates, createIdGate(state)],
      // cr.29c: uid N and gid N belonging to two unrelated accounts is a
      // confirm (advisories run after the gates, so the id is decided).
      advisories: async (_slot, reads) => sameNumberAdvisories(state, name, reads),
      locks: async (_slot, _bound, reads) => {
        const byName = new Map((groups.length > 0 ? await idReads.groups(reads) : []).map(g => [g.name, g]))
        const gids = groups.map(g => byName.get(g)).filter((g): g is GroupEntry => g !== undefined)
        const idKey = state.kind === 'uid' ? uidClaim(state.id!, name) : gidClaim(state.id!, name)
        // The same number of the other kind too (cr.29c): a group create of
        // gid N and a user create of uid N serialise, so whichever runs second
        // sees the other in its job-door re-read of the same-number check.
        const other = otherKind(state.kind)
        const sameNumber: LockClaim = { key: `${other}:${state.id!}`, mode: 'exclusive', what: `${other} ${state.id!}` }
        // cr.29c: a create into a named primary group changes that group too.
        const primary = state.primary ? [gidClaim(state.primary.gid, state.primary.name)] : []
        return [nameClaim(name), idKey, sameNumber, ...primary, ...gids.map(g => gidClaim(g.gid, g.name))]
      },
    }
  }

  /**
   * cr.29c (operator 2026-10-15): a uid and a gid of the same number belonging
   * to two unrelated accounts is a confirm, never silent.
   *
   *  - user create, uid N: a group already has gid N, and it is not the new
   *    user's primary group. ANAS creates users with `useradd -N`
   *    (identity.1c), so no private group is made: the primary group is the
   *    default (`GROUP=100`, {@link DEFAULT_PRIMARY_GID}) or the one the
   *    request names;
   *  - group create, gid N: a user already has uid N and its primary group is
   *    not gid N (were it gid N, the new group would be that user's private
   *    group — a repair, not a collision).
   *
   * Looked up BY NUMBER (every NSS source). A lookup that fails is disclosed
   * at the confirm instead (the delete's smb.conf pattern), never a guess.
   */
  async function sameNumberAdvisories(state: CreateId, name: string, reads: GuardReads): Promise<Advisory[]> {
    const id = state.id
    if (id === null)
      return []
    const other = otherKind(state.kind)
    const held = await reads.once(`samenumber:${other}:${id}`, () => idHolder(executor, other, id))
    if ('unreadable' in held) {
      return [{
        key: `samenumber-unreadable:${other}:${id}`,
        warning: `ANAS could not check whether a ${idWhom(other)} already has ${other} ${id}: it could not read ${held.unreadable}. If one does, uid ${id} and gid ${id} will belong to two unrelated accounts.`,
      }]
    }
    if (held.holder === null)
      return []
    if (state.kind === 'uid') {
      if ((state.primary?.gid ?? DEFAULT_PRIMARY_GID) === id)
        return []
      const primary = state.primary ? `'${state.primary.name}' (gid ${state.primary.gid})` : `gid ${DEFAULT_PRIMARY_GID} (the default)`
      return [{
        key: `samenumber:gid:${id}:${held.holder}`,
        warning: `Group '${held.holder}' already has gid ${id}. User '${name}' will get uid ${id} with primary group ${primary}, so uid ${id} and gid ${id} will belong to two unrelated accounts. To avoid it, give another User ID, choose '${held.holder}' as the primary group, or leave the User ID empty and ANAS picks one no group holds as its gid.`,
      }]
    }
    if (held.primaryGid === id)
      return []
    return [{
      key: `samenumber:uid:${id}:${held.holder}`,
      warning: `User '${held.holder}' already has uid ${id}, and its primary group is gid ${held.primaryGid}. Group '${name}' will get gid ${id}, so uid ${id} and gid ${id} will belong to two unrelated accounts: '${name}' looks like the private group of '${held.holder}' without being it. To avoid it, give another Group ID, or leave it empty and ANAS picks one no user holds as its uid.`,
    }]
  }

  /**
   * The create's confirm door (cr.29c): only when the same-number check
   * listed something. The code signs the request (a secret left out, named in
   * `presentationOnly`) and the id with what holds its number, so a resend
   * after either changed is asked again. Answering the challenge drops the id
   * promise: the resend decides its id afresh. False = answered (`return reply`).
   */
  function createConfirm(
    request: FastifyRequest,
    reply: FastifyReply,
    spec: GuardSpec<NameSlot>,
    pre: GuardPass<NameSlot>,
    state: CreateId,
    validated: Record<string, unknown>,
    presentationOnly: Record<string, string>,
    message: string,
  ): boolean {
    if (pre.advisories.length === 0)
      return true
    const passed = guardConfirm(confirmStore, request, reply, spec, pre, {
      validated,
      address: ['name'],
      presentationOnly,
      confirmScope: { [state.kind]: String(state.id), sameNumber: pre.advisories.map(a => a.key).join(', ') },
      message,
      warnings: pre.advisories.map(a => a.warning),
    })
    if (!passed && state.key !== null)
      promisedIds.delete(state.key)
    return passed
  }

  /** The job door's half: a same-number collision that appeared since the request refuses. */
  function refuseNewSameNumber(newAdvisories: string[]): void {
    if (newAdvisories.length === 0)
      return
    throw new GuardRefusalError({
      status: 409,
      code: 'STATE_CHANGED',
      message: `Since the request was checked: ${newAdvisories.join(' ')} Nothing was created; create it again to confirm.`,
    })
  }

  // --- GET /identity/users — enriched ShareUser list ------------------------
  server.get('/identity/users', async () => {
    const [users, groups, smb, local, shadow] = await Promise.all([
      allUsers(),
      allGroups(),
      smbEntries(),
      localUserNames(),
      shadowExpiry(),
    ])
    const data = users
      .filter(u => isShareRelevant(u.uid))
      .map(u => toShareUser(u, groups, smb, local.has(u.name), shadow.get(u.name) ?? ''))
    return { data }
  })

  // --- GET /identity/groups — enriched ShareGroup list ----------------------
  server.get('/identity/groups', async () => {
    const [groups, users, local] = await Promise.all([allGroups(), allUsers(), localGroupNames()])
    // #78: the band and root as the user list draws them, plus the default
    // primary group `users` (gid 100) — listed, membership editable, never
    // deleted (isListedGroup; identity.5).
    const data: ShareGroup[] = groups
      .filter(g => isListedGroup(g.gid))
      .map((g) => {
        // identity.1c: explain an existing user-private group — a user with
        // the SAME NAME whose PRIMARY gid is this group. Exact match: both
        // sides come from the same (case-sensitive) account database.
        const owner = users.find(u => u.name === g.name && u.gid === g.gid)
        return {
          ...toSystemGroup(g),
          members: g.members,
          local: local.has(g.name),
          ...(owner ? { privateGroupOf: owner.name } : {}),
        }
      })
    return { data }
  })

  // --- GET /identity/users/:name — single ShareUser ------------------------
  server.get<{ Params: { name: string } }>('/identity/users/:name', async (request, reply) => {
    const nameParsed = LookupName.safeParse(request.params.name)
    if (!nameParsed.success) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid user name: ${nameParsed.error.issues[0]?.message}` } }
    }
    const name = nameParsed.data

    const entry = await resolveUser(name)
    if (!entry) {
      reply.code(404)
      return { error: { code: 'NOT_FOUND', message: `User '${name}' not found` } }
    }

    const [groups, smb, local, shadow] = await Promise.all([
      allGroups(),
      smbEntries(),
      isLocalUser(name),
      shadowExpiry(),
    ])
    return { data: toShareUser(entry, groups, smb, local, shadow.get(name) ?? '') }
  })

  // --- POST /identity/users — create a local share user --------------------
  server.post('/identity/users', async (request, reply) => {
    const bodyParsed = CreateShareUserRequest.safeParse(request.body ?? {})
    if (!bodyParsed.success) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid create user request: ${bodyParsed.error.issues[0]?.message}` } }
    }
    const req = bodyParsed.data

    const identity = requireIdentity(request, reply)
    if (!identity)
      return

    const groups = req.groups ?? []
    const idState = createId('uid', req.uid)
    const gates: Gate<NameSlot>[] = [
      // 409 if the name already resolves anywhere (local OR directory) —
      // getent is the source of truth, and useradd would collide.
      async (s, reads) => (await idReads.user(reads, s.name))
        ? { status: 409, code: 'CONFLICT', message: `User '${s.name}' already exists` }
        : null,
      // cr.58r (review P4): a name that is a `@pam` login in PVE's user.cfg
      // but resolves to NO unix account is a DORMANT PVE admin login — the
      // login PVE's own auth maps to a `getpwnam` that currently fails.
      // Creating the unix account here hands that dormant admin login its
      // account (its ssh/PVE surface appears the moment the account exists),
      // and §2 (Shares & identities) says ANAS-created users are never PVE
      // users. The cr.58 (L2) code for a @pam login being a system account,
      // at the create's name gate; an unreadable user.cfg is 503 like every
      // other verb's read of it (an ABSENT file holds none). Exact-case:
      // user.cfg userids are case-sensitive, and so is the login.
      async (s, reads) => {
        const logins = await idReads.pveLogins(reads)
        if (logins === null) {
          return {
            status: 503,
            code: 'UNAVAILABLE',
            message: `ANAS could not read Proxmox VE's user list (${opts.pveUserCfgPath ?? PVE_USER_CFG}), so it cannot check that the name '${s.name}' is not a Proxmox VE login — nothing was done`,
          }
        }
        if (!logins.has(s.name))
          return null
        return {
          status: 409,
          code: 'SYSTEM_ACCOUNT',
          message: `'${s.name}' is a Proxmox VE login ('${s.name}@pam' in ${opts.pveUserCfgPath ?? PVE_USER_CFG}) with no Unix account — a dormant PVE admin login. Creating the Unix account it maps to is PVE user management, outside ANAS. The user was NOT created.`,
        }
      },
      // Referenced supplementary groups must exist.
      async (_s, reads) => {
        if (groups.length === 0)
          return null
        const known = new Set((await idReads.groups(reads)).map(g => g.name))
        const missing = groups.filter(g => !known.has(g))
        return missing.length > 0 ? { status: 400, code: 'VALIDATION_ERROR', message: `Unknown group(s): ${missing.join(', ')}` } : null
      },
      // cr.3 (review C3): existing ≠ mutable. `useradd -G sudo` would hand the
      // new account the sudo group; membership of anything outside the share
      // band is system management, so name the group and refuse. identity.5:
      // the default primary group (gid 100, `users`) is taken here exactly as
      // the primary-group gate below takes it ({@link isJoinableGroup}).
      async (_s, reads) => {
        if (groups.length === 0)
          return null
        const byName = new Map((await idReads.groups(reads)).map(g => [g.name, g]))
        const systemGroups = groups.filter((g) => {
          const entry = byName.get(g)
          return entry !== undefined && !isJoinableGroup(entry.gid)
        })
        return systemGroups.length > 0
          ? {
              status: 409,
              code: 'SYSTEM_ACCOUNT',
              message: `Group(s) ${systemGroups.map(g => `'${g}' (gid ${byName.get(g)?.gid})`).join(', ')} are system groups. System accounts (${SYSTEM_IDS}) are managed outside ANAS; the default primary group (gid ${DEFAULT_PRIMARY_GID}) is the one exception.`,
            }
          : null
      },
      // cr.29c: the explicit primary group (`useradd -g <gid> -N`). It must
      // exist, and sit in the share band like a supplementary group (cr.3) —
      // or be the default primary group itself (gid 100, `users`; probe P06
      // `useradd -D` GROUP=100), which every user ANAS creates already has.
      // The route door records the gid it read; the job door refuses when the
      // name has another gid by then (the `-g` it passes is that number).
      async (_s, reads) => {
        if (req.primaryGroup === undefined)
          return null
        const entry = await idReads.group(reads, req.primaryGroup)
        if (!entry)
          return { status: 400, code: 'VALIDATION_ERROR', message: `Unknown primary group: ${req.primaryGroup}` }
        if (!isJoinableGroup(entry.gid)) {
          return {
            status: 409,
            code: 'SYSTEM_ACCOUNT',
            message: `Group '${entry.name}' (gid ${entry.gid}) is a system group, so it cannot be a share user's primary group. System accounts (${SYSTEM_IDS}) are managed outside ANAS; the default primary group (gid ${DEFAULT_PRIMARY_GID}) is the one exception.`,
          }
        }
        if (idState.primary === undefined) {
          idState.primary = { name: entry.name, gid: entry.gid }
          return null
        }
        return idState.primary.gid === entry.gid
          ? null
          : { status: 409, code: 'STATE_CHANGED', message: `Group '${entry.name}' has gid ${entry.gid} now (it had gid ${idState.primary.gid} when the request was checked). Nothing was created; create the user again.` }
      },
      // Samba preflight (issue #6). Refuse BEFORE the job runs useradd, so a
      // node without samba never ends up with a half-created user whose SMB
      // password silently never landed. The API is the authority on what is
      // possible (Principle 14) — the client just gets a 400 that says what
      // to install.
      ...(req.smbPassword !== undefined ? [sambaInstalledGate<NameSlot>('The user was NOT created.')] : []),
      // identity.3 (#68): Samba looks passdb entries up case-FOLDED, so an
      // entry left under another case would be the one this account logs in
      // with — and it can never map to it. An orphan (its account gone) is
      // replaced by the job when this create sets an SMB password; without
      // one there is nothing to replace it with, and an entry that belongs to
      // another live account is never touched. Re-run in the job (cr.42): an
      // entry that appears while the job waits refuses before useradd.
      async (s, reads) => {
        // cr.58 (M4): unreadable is not "no entry" — the new account could
        // inherit an entry this gate never saw.
        const passdb = await idReads.passdb(reads)
        if ('unreadable' in passdb)
          return passdbUnreadable(passdb.unreadable, `whether an SMB entry already answers to '${s.name}'. The user was NOT created`)
        const existing = passdbEntry(passdb.entries, s.name)
        if (existing && passdbOwnedByOther(existing, null)) {
          return {
            status: 409,
            code: 'CONFLICT',
            reason: 'passdb-entry-owned',
            message: `Samba's password database already holds an entry stored as '${existing.stored}', which belongs to another account (uid ${existing.uid}). Samba matches user names case-insensitively, so '${s.name}' could never hold its own SMB password. Pick a different name. The user was NOT created.`,
          }
        }
        // cr.58 (review M5, audit #24): what is left is an orphan — no
        // account answers to its stored name (uid unmapped) — WHATEVER its
        // case. An exact-case one is worse than a guest session: the new
        // account maps to it and logs in with the deleted account's SMB
        // password. Refused (not purged in the job): the same rule and outs
        // as the other-case orphan, and a create never removes a passdb
        // record the operator did not name. With an SMB password the job
        // replaces it: it drops the entry the guard run read (`pdbedit -x -u
        // <stored>`, cr.58r — `smbpasswd -a` on an existing entry would keep
        // its old attributes, a `D` flag included) and writes a fresh one.
        if (existing && req.smbPassword === undefined) {
          const consequence = existing.stored === s.name
            ? `A new account named '${s.name}' would take it over, and log in over SMB with the deleted account's password`
            : `Samba would match it to '${s.name}' and turn its logons into guest sessions`
          return {
            status: 409,
            code: 'CONFLICT',
            reason: 'passdb-orphan',
            message: `Samba's password database holds an orphan entry stored as '${existing.stored}' (its account no longer exists). ${consequence}. Set an SMB password in this dialog to replace it, or remove it first with: pdbedit -x -u ${existing.stored}. The user was NOT created.`,
          }
        }
        return null
      },
    ]
    const spec = createGuardSpec('user', req.name, gates, idState, groups)
    const pre = await createCheck(spec, idState)
    if ('refusal' in pre)
      return sendRefusal(reply, pre.refusal)
    const uid = idState.id!
    // The whole validated request signs as-is EXCEPT the SMB password value
    // (presentation-only, named below); its PRESENCE rides `smbPasswordSet`
    // — cr.66r, §2 Safety altitudes.
    if (!createConfirm(request, reply, spec, pre, idState, { ...req, smbPasswordSet: req.smbPassword !== undefined }, USER_CREATE_PRESENTATION_ONLY, `Create user '${req.name}' with uid ${uid}?`))
      return reply

    // useradd -N -M -s /usr/sbin/nologin -u <uid> [-g <gid>] [-c <fullName>] [-G <groups>] <name>
    // -N (identity.1c): NO user-private group — the account takes the default
    // group from /etc/default/useradd, so creating 'Alice' does not conjure a
    // phantom group 'alice' into the Groups list. Pre-existing users keep
    // whatever group they already had. -u (cr.29): the uid decided above,
    // never useradd's own highest-plus-one. -g (cr.29c): the primary group
    // the request names, by the gid the gate read — useradd(8): "-g, --gid
    // GROUP  The name or the number of the user's primary group … A group
    // number must refer to an already existing group"; with -N, "add the user
    // to the group specified by the -g option".
    const args = ['-N', '-M', '-s', NOLOGIN, '-u', String(uid)]
    if (idState.primary !== undefined)
      args.push('-g', String(idState.primary.gid))
    if (req.fullName !== undefined)
      args.push('-c', req.fullName)
    if (groups.length > 0)
      args.push('-G', groups.join(','))
    args.push(req.name)

    const smbPassword = req.smbPassword

    const job = submitCreate(
      idState,
      'identity.user.add',
      // The audit line (cr.29c): the uid used and whether the operator gave
      // it (`explicit: true`) or ANAS picked it; the primary group by gid.
      {
        ...identity,
        params: {
          user: req.name,
          uid,
          explicit: idState.explicit,
          ...(idState.primary !== undefined ? { primaryGroup: idState.primary.name, primaryGid: idState.primary.gid } : {}),
          groups: req.groups,
          smbEnabled: smbPassword !== undefined,
        },
      },
      // Ruling (j): the name is still free, the groups still exist and are
      // in band, Samba is still there, no passdb entry claims the name, and
      // the uid is still free (a picked one still owns nothing).
      guarded(spec, pre, async (_slot, { updateProgress, newAdvisories, reads }) => {
        refuseNewSameNumber(newAdvisories)
        updateProgress(`Creating share user '${req.name}' with uid ${uid}${skippedNote(idState)}`)
        const created = await executor.exec(USERADD, args)
        if (created.exitCode !== 0)
          throw new Error(created.stderr.trim() || `useradd exited with code ${created.exitCode}`)

        let replaced: string | undefined
        if (smbPassword !== undefined) {
          // cr.58r (review P3): the passdb gate admitted this create over an
          // orphan entry precisely because the job would replace it — but
          // `smbpasswd -a` on an EXISTING entry rewrites only the password:
          // the entry keeps its old attributes, including a `D` (disabled)
          // flag, so the new account would log in over SMB DISABLED. Drop the
          // entry the job's guard run read (`pdbedit -x -u <stored>`,
          // identity.3's by-stored-name verb) BEFORE `smbpasswd -a`, so the
          // account's entry is fresh. After the gate passed, any folded entry
          // is an orphan: another live account's was refused, and none is
          // none. A failed drop fails the job before any smbpasswd — the
          // half-state stays the one the halfCreated wording names.
          const passdb = await idReads.passdb(reads)
          const orphan = 'entries' in passdb ? passdbEntry(passdb.entries, req.name) : null
          if (orphan) {
            updateProgress(`Removing the orphan SMB entry stored as '${orphan.stored}' before setting the new password`)
            const dropped = await executor.exec(PDBEDIT, ['-x', '-u', orphan.stored])
            if (dropped.exitCode !== 0) {
              throw new Error(halfCreated(req.name, `removing the orphan SMB entry stored as '${orphan.stored}' failed: ${dropped.stderr.trim() || `pdbedit exited with code ${dropped.exitCode}`}`))
            }
            replaced = orphan.stored
            server.log.info(`identity: SMB passdb entry stored as '${orphan.stored}' did not match account '${req.name}' (uid ${uid}); replaced it (pdbedit -x -u ${orphan.stored}, then smbpasswd -a ${req.name})`)
          }
          updateProgress(`Setting SMB password for '${req.name}'`)
          try {
            // Password on stdin (smbpasswd -s), never argv — never logged;
            // verified exact-case afterwards, a stale entry replaced.
            replaced = await setSmbPasswordVerified(req.name, smbPassword, updateProgress) ?? replaced
          }
          catch (err) {
            // Any failure here (a spawn failure because samba went away since
            // the route preflight, a passdb that will not verify) leaves the
            // account without a working password — say so in one wording.
            throw new Error(halfCreated(req.name, err instanceof Error ? err.message : String(err)))
          }
        }
        return {
          created: req.name,
          uid,
          smbEnabled: smbPassword !== undefined,
          ...(replaced !== undefined ? { smbEntryReplaced: replaced } : {}),
        }
      }),
      { locks: pre.locks },
    )

    reply.code(202)
    return { job }
  })

  // --- POST /identity/users/:name/smb-password — set/replace SMB password ---
  server.post<{ Params: { name: string } }>('/identity/users/:name/smb-password', async (request, reply) => {
    const nameParsed = LookupName.safeParse(request.params.name)
    if (!nameParsed.success) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid user name: ${nameParsed.error.issues[0]?.message}` } }
    }
    const name = nameParsed.data

    const bodyParsed = SetSmbPasswordRequest.safeParse(request.body ?? {})
    if (!bodyParsed.success) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid SMB password request: ${bodyParsed.error.issues[0]?.message}` } }
    }
    const { password } = bodyParsed.data

    const identity = requireIdentity(request, reply)
    if (!identity)
      return

    // exists → local → band (cr.3: system accounts never take an SMB password;
    // root's would ride the same PAM/ssh surface ANAS must not touch) → Samba
    // installed (issue #6) → the case-folded passdb entry is not another live
    // account's (identity.3) — at the route and again in the job.
    const spec = userGuardSpec(name, 'smb-password')
    const pre = await guardCheck(spec)
    if ('refusal' in pre)
      return sendRefusal(reply, pre.refusal)

    const job = jobQueue.submit(
      'identity.smbpasswd.set',
      { ...identity, params: { user: name } },
      // Ruling (j): the same uid, every gate again, before the first smbpasswd.
      guarded(spec, pre, async (_o, { updateProgress }) => {
        // Password on stdin (smbpasswd -s), never argv — never logged;
        // verified exact-case afterwards, a stale entry replaced (identity.3).
        const replaced = await setSmbPasswordVerified(name, password, updateProgress)
        return { user: name, smbEnabled: true, ...(replaced !== undefined ? { smbEntryReplaced: replaced } : {}) }
      }),
      { locks: pre.locks },
    )

    reply.code(202)
    return { job }
  })

  // --- PUT /identity/users/:name — enable / disable (no deletion) ------------
  server.put<{ Params: { name: string } }>('/identity/users/:name', async (request, reply) => {
    const nameParsed = LookupName.safeParse(request.params.name)
    if (!nameParsed.success) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid user name: ${nameParsed.error.issues[0]?.message}` } }
    }
    const name = nameParsed.data

    const bodyParsed = SetUserEnabledRequest.safeParse(request.body ?? {})
    if (!bodyParsed.success) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid enable request: ${bodyParsed.error.issues[0]?.message}` } }
    }
    const { enabled } = bodyParsed.data

    const identity = requireIdentity(request, reply)
    if (!identity)
      return

    // exists → local → band (cr.3: `usermod --expiredate 1` on root or a
    // service account locks the node — PVE @pam login and sshd honour expiry)
    // — at the route and again in the job.
    const spec = userGuardSpec(name, enabled ? 'enable' : 'disable')
    const pre = await guardCheck(spec)
    if ('refusal' in pre)
      return sendRefusal(reply, pre.refusal)

    // enable → clear expiry; disable → expire immediately. Share users have no
    // Unix password, so `--lock`/`--unlock` is redundant (it warns on a
    // passwordless account and is fragile across OSes); the `locked` flag is
    // derived from shadow EXPIRY, not the password field, so expiry alone is
    // the whole toggle. The SMB smbpasswd -d/-e side is handled below.
    const usermodArgs = enabled
      ? ['--expiredate', '', name]
      : ['--expiredate', '1', name]

    const job = jobQueue.submit(
      enabled ? 'identity.user.enable' : 'identity.user.disable',
      { ...identity, params: { user: name, enabled } },
      // Ruling (j): the same uid, every gate again, before the first usermod.
      guarded(spec, pre, async (o, { updateProgress }) => {
        // cr.58r (review P1, the §2 no-partial-op ruling): the SMB step runs
        // FIRST. `smbpasswd -d/-e` is the act that can fail transiently (the
        // tdb locked at that instant); `usermod --expiredate` on an account
        // whose uid the guard run just read, under the held `uid:` key,
        // essentially cannot. With the SMB step first, a failed smbpasswd
        // leaves BOTH halves untouched — the consistent state the ruling
        // demands — where the old order left the unix account disabled with
        // its SMB access live. The residual half (smbpasswd done, usermod
        // failed) leaves the SMB side in the target state and is the rare
        // direction. Delete already orders this way (`pdbedit -x` before
        // `userdel`, identity.2).
        //
        // Toggle the SMB side only if the user actually has a passdb entry —
        // smbpasswd -d/-e errors on users with no entry, which is normal for a
        // share user that never had an SMB password. The entry is the one
        // this job's guard run read STRICTLY before any act (cr.58, M4): an
        // unreadable passdb refused the job there, so a transient pdbedit
        // failure can no longer leave SMB live on a user the panel shows
        // locked. Only a node without samba has no entries (skipped).
        // Found case-FOLDED (identity.1b) the way smbpasswd finds it — but an
        // entry that belongs to another live account is that account's to
        // toggle, never this one's (identity.3). The uid is the one the job
        // read (cr.42), never the request's.
        const entry = ownSmbEntry(o)
        if (entry) {
          updateProgress(`${enabled ? 'Enabling' : 'Disabling'} SMB access for '${name}'`)
          const smb = await execSmbpasswd([enabled ? '-e' : '-d', name])
          if (smb.exitCode !== 0)
            throw new Error(smb.stderr.trim() || `smbpasswd exited with code ${smb.exitCode}`)
        }
        updateProgress(`${enabled ? 'Enabling' : 'Disabling'} account '${name}'`)
        const r = await executor.exec(USERMOD, usermodArgs)
        if (r.exitCode !== 0)
          throw new Error(r.stderr.trim() || `usermod exited with code ${r.exitCode}`)
        return { user: name, enabled }
      }),
      { locks: pre.locks },
    )

    reply.code(202)
    return { job }
  })

  // --- POST /identity/groups — create a local group ------------------------
  server.post('/identity/groups', async (request, reply) => {
    const bodyParsed = CreateGroupRequest.safeParse(request.body ?? {})
    if (!bodyParsed.success) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid create group request: ${bodyParsed.error.issues[0]?.message}` } }
    }
    const req = bodyParsed.data

    const identity = requireIdentity(request, reply)
    if (!identity)
      return

    const idState = createId('gid', req.gid)
    const spec = createGuardSpec('group', req.name, [
      async (s, reads) => (await idReads.group(reads, s.name))
        ? { status: 409, code: 'CONFLICT', message: `Group '${s.name}' already exists` }
        : null,
    ], idState)
    const pre = await createCheck(spec, idState)
    if ('refusal' in pre)
      return sendRefusal(reply, pre.refusal)
    const gid = idState.id!
    if (!createConfirm(request, reply, spec, pre, idState, { ...req }, GROUP_CREATE_PRESENTATION_ONLY, `Create group '${req.name}' with gid ${gid}?`))
      return reply

    const job = submitCreate(
      idState,
      'identity.group.add',
      // The audit line (cr.29c): the gid used, explicit or picked.
      { ...identity, params: { group: req.name, gid, explicit: idState.explicit } },
      // Ruling (j): the name and the gid are still free (a picked gid still
      // owns nothing) when groupadd runs.
      guarded(spec, pre, async (_slot, { updateProgress, newAdvisories }) => {
        refuseNewSameNumber(newAdvisories)
        updateProgress(`Creating group '${req.name}' with gid ${gid}${skippedNote(idState)}`)
        // groupadd -g <gid> <name> (cr.29): never groupadd's own highest-plus-one.
        const r = await executor.exec(GROUPADD, ['-g', String(gid), req.name])
        if (r.exitCode !== 0)
          throw new Error(r.stderr.trim() || `groupadd exited with code ${r.exitCode}`)
        return { created: req.name, gid }
      }),
      { locks: pre.locks },
    )

    reply.code(202)
    return { job }
  })

  // --- PUT /identity/groups/:name/members — add / remove members ------------
  server.put<{ Params: { name: string } }>('/identity/groups/:name/members', async (request, reply) => {
    const nameParsed = LookupName.safeParse(request.params.name)
    if (!nameParsed.success) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid group name: ${nameParsed.error.issues[0]?.message}` } }
    }
    const name = nameParsed.data

    const bodyParsed = UpdateGroupMembersRequest.safeParse(request.body ?? {})
    if (!bodyParsed.success) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid members update: ${bodyParsed.error.issues[0]?.message}` } }
    }
    const req = bodyParsed.data
    const add = req.add ?? []
    const remove = req.remove ?? []

    const identity = requireIdentity(request, reply)
    if (!identity)
      return

    // exists → local → band (cr.3: `gpasswd -a <u> sudo` hands `u` the sudo
    // group — membership edits of system groups are system management,
    // outside ANAS; identity.5: the default primary group `users`, gid 100,
    // takes members) → the members being added resolve → no member added or
    // removed is a system account (cr.58, L1: `gpasswd -a root media` /
    // `gpasswd -a www-data media` changed system accounts through a share
    // group) — at the route and again in the job.
    const spec = groupGuardSpec(name, 'members', add, remove)
    const pre = await guardCheck(spec)
    if ('refusal' in pre)
      return sendRefusal(reply, pre.refusal)

    const job = jobQueue.submit(
      'identity.group.members',
      { ...identity, params: { group: name, add, remove } },
      // Ruling (j): the same gid, every gate again, before the first gpasswd.
      guarded(spec, pre, async (_o, { updateProgress }) => {
        for (const user of add) {
          updateProgress(`Adding '${user}' to '${name}'`)
          const r = await executor.exec(GPASSWD, ['-a', user, name])
          if (r.exitCode !== 0)
            throw new Error(r.stderr.trim() || `gpasswd -a ${user} exited with code ${r.exitCode}`)
        }
        for (const user of remove) {
          updateProgress(`Removing '${user}' from '${name}'`)
          const r = await executor.exec(GPASSWD, ['-d', user, name])
          if (r.exitCode !== 0)
            throw new Error(r.stderr.trim() || `gpasswd -d ${user} exited with code ${r.exitCode}`)
        }
        return { group: name, added: add, removed: remove }
      }),
      { locks: pre.locks },
    )

    reply.code(202)
    return { job }
  })

  // --- DELETE /identity/users/:name — delete a local share user -------------
  //
  // Identity.1d. The same local-identity gate the update routes use (LookupName
  // → exists → local), then the HARD refusals (no confirm bypass): a name a
  // share still carries in any user-list parameter (cr.30). What remains is confirm-gated
  // (Principle 14): the account is gone from the system, and the files it owns
  // keep their uid — `userdel` without `-r`, by design.
  server.delete<{ Params: { name: string } }>('/identity/users/:name', async (request, reply) => {
    const nameParsed = LookupName.safeParse(request.params.name)
    if (!nameParsed.success) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid user name: ${nameParsed.error.issues[0]?.message}` } }
    }
    const name = nameParsed.data

    const identity = requireIdentity(request, reply)
    if (!identity)
      return

    // exists → local → band (cr.3: userdel has no uid floor — without the band
    // gate this route could delete root or any service account, review C3) →
    // no share names the user (cr.30) → the group userdel removes with it
    // passes the group delete's gates (cr.29d) — at the route and again in
    // the job.
    const spec = userGuardSpec(name, 'delete')
    const pre = await guardCheck(spec)
    if ('refusal' in pre)
      return sendRefusal(reply, pre.refusal)
    const { entry, fate } = pre.object
    const goingGroup = fate && 'group' in fate ? fate.group : null

    // The passdb check is route-time for the WARNING (it describes what will
    // happen), read strictly by the guard run (cr.58: an unreadable passdb
    // refused above); the job re-reads it so the `pdbedit -x` side stays
    // honest if the passdb moves between the two.
    const hasSmb = ownSmbEntry(pre.object) !== null
    const warnings = [
      `User '${name}' (uid ${entry.uid}) will be removed from the system`,
      leftOnFiles('uid', entry.uid),
    ]
    if (hasSmb)
      warnings.push(`Its SMB password entry will be removed`)
    // cr.29d: userdel offers no way to keep the group (no -K), so the confirm
    // names it; the gates above have already run the group delete's checks.
    if (goingGroup) {
      warnings.push(
        `Its group '${goingGroup.name}' (gid ${goingGroup.gid}) will be removed too: it is the user's primary group, named like the user, and no other account uses it, so userdel removes it (USERGROUPS_ENAB in /etc/login.defs)`,
        leftOnFiles('gid', goingGroup.gid),
      )
    }
    warnings.push(...pre.advisories.map(a => a.warning))
    // TODO(cr.30): ACL-root references as a confirm WARNING naming the roots
    // (WAVE2-DESIGN §6 C4: `getfacl -n -p` of every share root for a named
    // entry). cr.29 as ruled (2026-10-15) reads OWNERSHIP (`zfs userspace`,
    // `find -uid`), not ACL entries, so no scan exists for this to ride yet.

    // cr.42 (WAVE3-DESIGN §5.1 "User / group delete"): the code signs the
    // request AND the uid, so a resend after the name was re-created for
    // another account is 409 IDENTITY_MISMATCH, never a delete of the
    // namesake.
    if (!guardConfirm(confirmStore, request, reply, spec, pre, {
      validated: { name },
      address: ['name'],
      message: goingGroup
        ? `Deleting share user '${name}' removes the account and its group '${goingGroup.name}'`
        : `Deleting share user '${name}' removes the account`,
      warnings,
    })) {
      return reply
    }

    const job = jobQueue.submit(
      'identity.user.delete',
      { ...identity, params: { user: name } },
      // Ruling (j): the confirmed uid, local, band, the share references and
      // the group userdel removes with the user (the bound scope, cr.29d: a
      // job that would remove another group, or one the confirm did not
      // name, refuses STATE_CHANGED) run again against what the node has now.
      guarded(spec, pre, async (o, { updateProgress, newAdvisories }) => {
        refuseNewlyUnreadable(newAdvisories, `user '${name}'`)
        // Order kept from identity.2: the SMB entry is dropped FIRST, so a
        // failed SMB step destroys nothing. identity.3: by its STORED name
        // with `pdbedit -x -u` — `smbpasswd -x` resolves the entry through a
        // Unix account and fails on an orphan or case-mismatched entry, which
        // then blocked the delete. The entry is found case-folded (the one
        // Samba would use for this account); an absent one is skipped, and one
        // that belongs to another live account is left alone. The passdb is
        // the one this job's guard run read STRICTLY (cr.58, M4): an
        // unreadable one refused the job before this line, so userdel never
        // runs past an SMB entry nobody saw (the orphan that M5's create
        // would then inherit). Only a node without samba has no entries.
        let smbEntryRemoved = false
        const smb = ownSmbEntry(o)
        if (smb) {
          updateProgress(`Removing SMB password entry for '${name}' (stored as '${smb.stored}')`)
          const dropped = await executor.exec(PDBEDIT, ['-x', '-u', smb.stored])
          if (dropped.exitCode !== 0)
            throw new Error(dropped.stderr.trim() || `pdbedit exited with code ${dropped.exitCode}`)
          smbEntryRemoved = true
        }

        const group = o.fate && 'group' in o.fate ? o.fate.group : null
        updateProgress(group ? `Deleting share user '${name}' and its group '${group.name}'` : `Deleting share user '${name}'`)
        // Without `-r`: the files keep their uid, and nothing is swept from
        // disk. A later create skips the uid while it still owns files ANAS
        // can see (cr.29); re-creating with the same uid gives them back.
        // Without `-f`: userdel keeps a same-named group that is another
        // account's primary group (cr.29d relies on that check).
        const r = await executor.exec(USERDEL, [name])
        if (r.exitCode !== 0)
          throw new Error(r.stderr.trim() || `userdel exited with code ${r.exitCode}`)
        return { deleted: name, smbEntryRemoved, groupRemoved: group ? group.name : null }
      }),
      { locks: pre.locks },
    )

    reply.code(202)
    return { job }
  })

  // --- DELETE /identity/groups/:name — delete a local group ------------------
  //
  // Identity.1d. Same gates as the user delete, plus the group's own hard
  // refusal: groupdel cannot run while the group is ANY account's primary
  // group (the account would be left with an unresolvable primary gid).
  server.delete<{ Params: { name: string } }>('/identity/groups/:name', async (request, reply) => {
    const nameParsed = LookupName.safeParse(request.params.name)
    if (!nameParsed.success) {
      reply.code(400)
      return { error: { code: 'VALIDATION_ERROR', message: `Invalid group name: ${nameParsed.error.issues[0]?.message}` } }
    }
    const name = nameParsed.data

    const identity = requireIdentity(request, reply)
    if (!identity)
      return

    // exists → local → band (cr.3: groupdel has no gid floor — without the
    // band gate this route could delete `sudo` (gid 27), `root`, or any system
    // group, review C3) → nobody's primary group → no share names the group
    // (cr.30) — at the route and again in the job.
    const spec = groupGuardSpec(name, 'delete')
    const pre = await guardCheck(spec)
    if ('refusal' in pre)
      return sendRefusal(reply, pre.refusal)
    const { entry } = pre.object

    const warnings = [
      `Group '${name}' (gid ${entry.gid}) will be removed from the system`,
      leftOnFiles('gid', entry.gid),
    ]
    warnings.push(...pre.advisories.map(a => a.warning))
    // TODO(cr.30): ACL-root confirm warning here too — see the user delete route.

    // cr.42: the code signs the request and the gid (see the user delete).
    if (!guardConfirm(confirmStore, request, reply, spec, pre, {
      validated: { name },
      address: ['name'],
      message: `Deleting group '${name}' removes the group`,
      warnings,
    })) {
      return reply
    }

    const job = jobQueue.submit(
      'identity.group.delete',
      { ...identity, params: { group: name } },
      // Ruling (j): the confirmed gid, local, band, the primary-group use and
      // the share references run again before groupdel.
      guarded(spec, pre, async (_o, { updateProgress, newAdvisories }) => {
        refuseNewlyUnreadable(newAdvisories, `group '${name}'`)
        updateProgress(`Deleting group '${name}'`)
        const r = await executor.exec(GROUPDEL, [name])
        if (r.exitCode !== 0)
          throw new Error(r.stderr.trim() || `groupdel exited with code ${r.exitCode}`)
        return { deleted: name }
      }),
      { locks: pre.locks },
    )

    reply.code(202)
    return { job }
  })
}
