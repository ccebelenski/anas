# mdstat-broken-*.txt

Captured 2026-11-28 on the stunt node (PVE 9.3, kernel 7.0.14-pve, mdadm 4.4): a three-member RAID5 with an
internal bitmap on whole virtual SCSI disks, members removed by a real hot-unplug from the hypervisor.

- `mdstat-broken-raid5.txt`: two members lost at once.
- `mdstat-broken-auto-read-only.txt`: one member lost, the array written while degraded, then a second lost.
- `mdstat-broken-after-readd.txt`: the stale member re-added to that array (`mdadm --re-add` exits 0); md shows a
  recovery it has no sources for.
- `mdstat-broken-all-readded.txt`: both re-added. Every slot reads `U`, the kernel still says `broken`, the written
  data is unreadable and md has recorded hundreds of bad blocks on the two re-added members.

The kernel word is `broken`; `mdadm --detail` prints `State : clean, FAILED` for the first two.

- `mdstat-broken-raid1.txt` (captured 2026-11-29, same node): a two-member RAID1, both members lost one after the
  other, nothing added. The kernel keeps the last mirror counted in sync: `[2/1] [U_]` under the `broken` word.
