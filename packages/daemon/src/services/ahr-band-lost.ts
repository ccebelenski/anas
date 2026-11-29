/**
 * The operator sentences for a band array that has lost more members than it
 * can rebuild from (cr5 C1; the fact is `mdCannotRebuild`, parsers/mdstat.ts).
 * ONE function per sentence. Ground truth 2026-11-28 (kernel 7.0, mdadm 4.4):
 * a disk added or re-added to such an array is accepted and is not rebuilt —
 * md records the stripes it cannot rebuild as bad blocks on the new member, and
 * the data stays unreadable after a forced reassembly. What works: with nothing
 * added, stop the array and `mdadm --assemble --force` it from the members
 * that were lost last; the stale member is re-added after that. That remedy is
 * proven ONLY while nothing was added, so the advisory never offers it for an
 * array a member was rebuilding on or was added to (`mdMemberAddedOrRebuilding`,
 * parsers/mdstat.ts).
 */

/** md's own `[n/m]` for the array, as the topology carries it (either may be absent). */
export interface BandCounts {
  activeDevices?: number
  raidDevices?: number
}

/** "1 of 3 in sync" when the counts show the loss; the kernel's word when they do not. */
function evidence(c: BandCounts): string {
  return c.activeDevices !== undefined && c.raidDevices !== undefined && c.activeDevices < c.raidDevices
    ? `${c.activeDevices} of ${c.raidDevices} in sync`
    : 'the kernel marks it broken'
}

/** Where the way out is written — once, in the pool's advisory. */
const SEE_ADVISORY = `The pool's advisory in the Hybrid RAID view says what can be done.`

/** The refusal of every verb that would add a disk to the array (`verb` completes "Cannot ...": "re-add a disk"). */
export function bandLostRefusalMessage(verb: string, label: string, counts: BandCounts): string {
  return `Cannot ${verb}: array ${label} has lost more members than it can rebuild from (${evidence(counts)}). A disk added to it now is not rebuilt: md records the data it cannot rebuild as unreadable. Nothing was changed. ${SEE_ADVISORY}`
}

/** The refusal of a verb that adds no disk but must not run while an array of the pool is failed (`verb`: "attach a cache"). */
export function bandLostPoolClosedMessage(verb: string, label: string): string {
  return `Cannot ${verb}: array ${label} has failed. Recover the array first. ${SEE_ADVISORY}`
}

/** How an expansion's or replace's halt notice ends while a band of the pool is failed. */
export const BAND_LOST_HALT_TAIL = 'The expansion is halted and the pool is NOT usable as it stands: recover the array first, then Resume or Abandon the expansion.'

/** A job that was WAITING on the array (a rebuild, a reshape, a replace copy) when it failed. */
export function bandLostDuringWaitMessage(label: string, counts: BandCounts): string {
  return `array ${label} lost more members than it can rebuild from while ANAS waited on it (${evidence(counts)}). The operation did not finish and redundancy is NOT restored; nothing more was added to the array. ${SEE_ADVISORY}`
}

/**
 * The pool's advisory line for the Hybrid RAID view: the state and the way out
 * the ground truth supports. `addedOrRebuilding` (`mdMemberAddedOrRebuilding`):
 * mdstat shows a member that was rebuilding when the array failed or was added
 * since — the forced reassembly is NOT proven then and is never offered, and
 * nothing is selected by event count (that member carries the newest). mdstat
 * cannot show every such case, so the recovery itself states its condition.
 */
export function bandLostAdvisory(pool: string, band: number, counts: BandCounts, addedOrRebuilding: boolean): string {
  const label = `${pool}-r${band}`
  if (addedOrRebuilding) {
    return `array ${label} has FAILED (${evidence(counts)}), and a member was being rebuilt on it when it failed, was added to it since, or is listed on it as a spare md may have started rebuilding onto: md does not finish rebuilding such a member and records what it cannot rebuild as unreadable, so data in those ranges may be lost for good. Do not add another disk, and do not pick members by their event count: that member carries the newest. 'mdadm --examine-badblocks' on each member shows the ranges`
  }
  return `array ${label} has FAILED: it has lost more members than it can run on (${evidence(counts)}), and the data on it cannot be read. Do not re-add, replace or add a disk: one added now is not rebuilt. To recover it by hand, and only if no disk was added or re-added to the array since it failed ('mdadm --examine-badblocks' lists nothing on any member): take the pool offline (stop what uses it, unmount it, 'vgchange -an ${pool}'), stop the array, and start it again with 'mdadm --assemble --force' from just enough members for it to run, taking those whose 'mdadm --examine' shows the highest event counts and leaving out the rest (the ones lost first); then 'vgchange -ay ${pool}', mount the pool, and Re-add what was left out. What was written after the array failed may be lost`
}

/** The dashboard card's clause (the card supplies "Hybrid RAID pool '<name>' "). */
export function bandLostCardClause(labels: string[]): string {
  return `has a FAILED array — ${labels.join(', ')} ${labels.length === 1 ? 'has' : 'have'} lost more members than ${labels.length === 1 ? 'it' : 'they'} can run on, and the data there cannot be read. Do not re-add, replace or add a disk until the array is recovered; see the Hybrid RAID view`
}
