# Replication by snapshot identity (cr5.rg) — ground truth

Captured 2026-12-12 on the stunt node (PVE 9.3, `zfs-2.4.4-pve1`), on scratch datasets
under `datapool/rg-scratch` that were destroyed afterwards.

Setup: `srcA` and `srcB` each got a file, a snapshot `@n1`, a second write and a snapshot
`@n2`; `srcA@n1` was sent in full to `tgt` and `srcA@n2` incrementally from `@n1`
(`zfs recv -o readonly=on`). So `tgt` holds srcA's `@n1`/`@n2`, and srcB has snapshots of
the same names that are other snapshots.

| File | Command (stdout unless said) |
|------|------------------------------|
| `tgt-snaps-noguid.json` | `zfs list -j -o name,creation,used,referenced -t snapshot -- datapool/rg-scratch/tgt` (the argv before cr5.rg: no guid anywhere in the answer) |
| `tgt-snaps-guid.json`, `srcA-snaps-guid.json`, `srcB-snaps-guid.json` | `zfs list -j -o name,creation,used,referenced,guid -t snapshot -- <ds>`: the guid is `properties.guid.value`, a decimal string |
| `remote-tgt-snaps-noguid.txt` | `zfs list -H -t snapshot -o name,creation -s createtxg -- datapool/rg-scratch/tgt` (the remote read before cr5.rg; run over ssh, as a remote target is) |
| `remote-tgt-snaps-guid.txt` | the same with `-o name,creation,guid`: a third tab-separated column, decimal |
| `tree-snaps-p.txt` | `zfs list -Hp -t snapshot -o name,creation,guid -s createtxg -r -- datapool/rg-scratch` (the recursive read's argv) |
| `get-guid-all.txt` | `zfs get -Hp -o name,value guid` of all six snapshots |
| `recv-full-into-existing.txt` | `zfs send srcB@n2 \| zfs recv tgt`: stderr and exit |
| `recv-incr-name-exists.txt` | `zfs send -i @n1 srcB@n2 \| zfs recv tgt`: stderr and exit |
| `recv-incr-S-name-clash.txt` | srcA got `@n3`, `tgt` got its own `@n3` by hand; the two guids, then `zfs send -i @n2 srcA@n3 \| zfs recv tgt`: stderr and exit |
| `recv-incr-base-other-guid.txt` | srcB got `@n4`; `zfs send -i @n2 srcB@n4 \| zfs recv tgt` (the base name is on `tgt`, as srcA's snapshot): stderr and exit |
| `srcB-after-snaps-guid.json`, `tgt-after-snaps-guid.json`, `remote-tgt-after-snaps-guid.txt` | the listings after those steps (`tgt` has `@n3` of its own; srcB has `@n4`) |

What they show:

- A received snapshot keeps the source snapshot's guid (`srcA@n1` and `tgt@n1` are both
  14655105422971519814; `srcA@n2` and `tgt@n2` both 6670300135365880951).
- Two unrelated snapshots of the same name have different guids (`srcB@n1`
  17137844851077455270, `srcB@n2` 5935080285610355764).
- ZFS refuses every receive the name-only rule would have planned or skipped: a full
  stream into an existing dataset (`destination ... exists / must specify -F`), an
  incremental whose snapshot name the target already uses (`destination already exists`),
  and an incremental from a base whose name the target has as another snapshot
  (`most recent snapshot of ... does not match incremental source`).
- Asking `zfs list` for a property it does not know fails the whole listing with exit 2 and
  `bad property list: invalid property '<name>'` (`list-unknown-property.txt`, captured with a made-up
  property); a ZFS without `guid` would answer so (not captured: no such ZFS was at hand).
