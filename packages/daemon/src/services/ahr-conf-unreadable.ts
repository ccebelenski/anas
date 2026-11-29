import type { Refusal } from '../safety/guard.js'

/**
 * The operator sentences for an mdadm.conf that EXISTS but cannot be read
 * (the 2026-11-28 ruling: "mdadm.conf unreadable is a problem, not something
 * we should hide with an unknown tag"). The owner answers the FACT
 * (`mdadmConf.read` → `{ code: 'unreadable', path, reason }`,
 * services/mdadm-conf-owner.ts); this file says it — ONE exported function
 * per sentence, so no door can drift the wording and no door re-derives the
 * fact. An ABSENT mdadm.conf is NOT this case: a node with no array has no
 * file, and everything behaves as today.
 */

/**
 * The refusal every AHR change answers while the conf is unreadable (S-refuse):
 * the pools cannot be identified safely, so nothing on them can change.
 */
export function ahrConfChangeRefusalMessage(path: string, reason: string): string {
  return `mdadm.conf cannot be read (${path}: ${reason}) — the Hybrid RAID pools on this node cannot be identified safely, so nothing can be changed there until the file can be read. Check the file, then try again.`
}

/** The shape of that refusal — 503 UNAVAILABLE, the file's idiom for a read the operation depends on. */
export function ahrConfChangeRefusal(path: string, reason: string): Refusal {
  return { status: 503, code: 'UNAVAILABLE', message: ahrConfChangeRefusalMessage(path, reason) }
}

/**
 * The dashboard warning (S-dash): the node says plainly that Hybrid RAID is
 * read-only and mount changes are refused until the file can be read.
 */
export function ahrConfDashboardMessage(path: string, reason: string): string {
  return `mdadm.conf cannot be read (${path}: ${reason}). Hybrid RAID is read-only and mount changes are refused until it can be read; check the file.`
}

/**
 * The notification body when a NODE-STARTED cache recovery (the boot rung, the
 * udev removal event) was held off by an unreadable mdadm.conf (operator
 * ruling 2026-11-28: the recovery stays refused, and the node says so —
 * nobody is at a keyboard when these run). It claims only what is known: the
 * cache was not checked. Only the clause naming WHEN differs.
 */
export function ahrConfCacheUncheckedBody(vg: string, when: 'boot' | 'udev', path: string, reason: string): string {
  const opening = when === 'boot'
    ? `Volume group '${vg}' carries a read cache, and mdadm.conf cannot be read (${path}: ${reason}), so ANAS did not check at start-up whether that cache has failed`
    : `A read cache device of '${vg}' was reported removed, and mdadm.conf cannot be read (${path}: ${reason}), so ANAS did not check whether that cache has failed`
  return `${opening}; the automatic recovery of a failed or missing cache device did not run. `
    + `If '${vg}' is an AHR pool whose cache device has failed, every read on the pool returns an I/O error until the cache is removed. `
    + `Make the file readable, then check the pool in the Hybrid RAID view and Detach the cache there if it reads failed.`
}
