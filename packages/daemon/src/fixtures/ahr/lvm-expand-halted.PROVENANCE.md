# lvm-expand-halted-p{1,2,3}-{pvs,vgs,lvs}.json

Captured 2026-11-30 on the stunt node (kernel 7.0.14-30-pve, LVM 2.03.31(2)) on a real AHR pool `gtexpand` (a raid1
of two 2 GiB disks, expanded by two 4 GiB disks), for story cr5.pv (pv1): an expansion that halted between a band's
build and the filesystem growth. The expansion job ran array-convert r1, reshape-wait, array-create r2, wait,
pv-resize r1, then failed at pv-create r2 (`pvcreate` was made to fail). Each file is the daemon's own report argv
(`pvs`/`vgs`/`lvs --reportformat json --units b --nosuffix`, `pvs -o +dev_size`, `vgs -o +vg_uuid`) verbatim, except
that the pool name `gtexpand` is renamed `tank` (VG, LV `tank-vol`), the shape the executor and resume tests use. The
kernel names are unchanged and already match those tests: `/dev/md127` is band 1 (`/dev/md/gtexpand-r1`, raid5 x4)
and `/dev/md126` is band 2 (`/dev/md/gtexpand-r2`, raid1 x2).

- P1, the state the job halted in: band 2 built, no PV on it. `pvs` lists only `/dev/md127` (in the VG, resized:
  `pv_size` 6421479424 against `dev_size` 6426525696, `pv_free` 4282384384); `vgs` `vg_free` 4282384384.
- P2, after `pvcreate /dev/md/gtexpand-r2` by hand: `/dev/md126` is a PV in no VG (`"vg_name":""`, `pv_attr` `---`,
  `pv_size` = `dev_size` = 2143223808).
- P3, after `vgextend gtexpand /dev/md/gtexpand-r2` by hand: `/dev/md126` is in the VG with `pv_size` 2139095040
  against `dev_size` 2143223808 (LVM's extent rounding, 3.94 MiB, not an under-sized PV); `vgs` `pv_count` 2,
  `vg_free` 6421479424; the LV is still 2139095040 bytes.

In each state every Resume of the expansion planned no step and then halted at the delivered-capacity check ("the
pool delivered 1.99 GiB of usable capacity but the plan projected 8 GiB").

Not captured: the state after `lvextend` (VG free 0, LV grown) and after the filesystem grow. A test that runs the
whole chain derives those reads from P3 and says so where it does.
