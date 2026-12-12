import type { SnapshotIdentity } from '../replication-snapshots.js'

/**
 * cr5.rg test support: the guid a fixture gives a snapshot NAME, the same on
 * every dataset. A received snapshot keeps its source snapshot's guid
 * (captured, `fixtures/zfs/replication-identity/README.md`), so a source
 * fixture and a target fixture that list one name describe the same snapshot,
 * as every fixture written before cr5.rg meant. A test of two DIFFERENT
 * snapshots of one name gives one of them another guid explicitly.
 */
export function replicaGuid(name: string): string {
  let h = 0xCBF29CE484222325n
  for (const c of name) {
    h ^= BigInt(c.codePointAt(0)!)
    h = (h * 0x100000001B3n) & 0xFFFFFFFFFFFFFFFFn
  }
  return h.toString()
}

/** Snapshot identities for names, each with its {@link replicaGuid}. */
export function ids(...names: string[]): SnapshotIdentity[] {
  return names.map(name => ({ name, guid: replicaGuid(name) }))
}
