/*
 * ANAS — Pools view (story 13.10).
 *
 * A native ExtJS grid of ZFS pools with a topology/properties/scan detail
 * window and a Start Scrub action that goes through the job API. PVE idioms
 * throughout (grid + toolbar, Ext.window.Window for detail, render_zfs_health
 * style state column). Fail-open: a broken view renders an error panel, never
 * breaks PVE.
 *
 * Data:
 *   GET  /pools                 → { data: PoolSummary[] }
 *   GET  /pools/:name           → { data: PoolDetail }
 *   POST /pools/:name/scrub     → 202 { job }
 *   POST /pools/:name/trim      → 202 { job }   (body { action:'start'|'cancel' })
 *   POST /pools/:name/upgrade   → 409 confirm → 202 { job }   (one-way, gated)
 *   GET  /jobs/:id              → { job }
 *
 * Toolbar actions (story 4.12): Trim is a safe online op run via ANAS.runJob
 * (plain 202, no confirm). Upgrade applies feature flags and is irreversible,
 * so the daemon confirmation-gates it (409 + warnings) and we route it through
 * ANAS.confirmAndRun — the same warnings-then-confirmed-retry flow as
 * export/destroy. Test hooks: anas-btn-pool-trim, anas-btn-pool-upgrade.
 */
(function () {
    'use strict';

    var ANAS = window.ANAS || (window.ANAS = {});

    // ---- Pools action registry --------------------------------------------
    //
    // Per-operation view files (31-*, 32-*, …) register toolbar actions here
    // instead of editing the grid's tbar array, so parallel work never collides
    // on one file. Each action:
    //   { itemId, text, cls, iconCls,
    //     needsSelection      — disabled until a pool row is selected,
    //     disableWhileScanning — also disabled while the selected pool scrubs,
    //     handler(node, grid, poolName) }
    // Helpers for action files: ANAS.pools.reload(grid, node),
    //   ANAS.pools.selectedPool(grid).
    ANAS.pools = ANAS.pools || {};
    if (!ANAS.pools.actions) {
        ANAS.pools.actions = [];
    }
    ANAS.pools.registerAction = function (spec) {
        ANAS.pools.actions.push(spec);
    };

    // Human role labels for vdev groups.
    var ROLE_LABELS = {
        data: 'Data',
        log: 'Log',
        cache: 'Cache',
        spare: 'Spare',
        special: 'Special',
        dedup: 'Dedup',
    };

    function roleLabel(role) {
        return ANAS.t(ROLE_LABELS[role] || role);
    }

    // ---- Per-disk health (story 3.19) --------------------------------------
    //
    // Derive a per-disk health level inline from what PoolDetail gives us —
    // vdev state + read/write/checksum error counts. Mirrors the daemon's
    // computeHealth (packages/daemon/src/routes/disks.ts) for the in-pool case:
    //   FAULTED/UNAVAIL/REMOVED or read>0 or write>0 → 'critical'
    //   OFFLINE/DEGRADED or checksum>0               → 'warning'
    //   ONLINE, no errors                            → 'healthy'
    // Deviation: computeHealth also returns 'critical' when SMART self-assessment
    // failed (smartHealthy === false) and 'unknown' for disks not in any pool.
    // PoolDetail carries neither SMART nor out-of-pool disks, so those branches
    // do not apply here — every topology disk is a live pool member.
    // An error counter as read, or null when the record does not carry it
    // (cr3: absent is unknown, never 0).
    function errCounter(v) {
        return (typeof v === 'number' && isFinite(v)) ? v : null;
    }

    function diskHealthLevel(state, read, write, cksum) {
        var r = errCounter(read);
        var w = errCounter(write);
        var c = errCounter(cksum);
        if (state === 'FAULTED' || state === 'UNAVAIL' || state === 'REMOVED'
            || r > 0 || w > 0) {
            return 'critical';
        }
        if (state === 'OFFLINE' || state === 'DEGRADED' || c > 0) {
            return 'warning';
        }
        // cr3: healthy only for a state that says so (a spare reads AVAIL or
        // INUSE) AND all three counters read as zero; an absent or
        // unrecognised state, or an absent counter, is 'unknown', never a
        // healthy default.
        if ((state === 'ONLINE' || state === 'AVAIL' || state === 'INUSE')
            && r === 0 && w === 0 && c === 0) {
            return 'healthy';
        }
        return 'unknown';
    }

    var HEALTH_LABELS = {
        healthy: 'Healthy',
        warning: 'Warning',
        critical: 'Critical',
        unknown: 'Unknown',
    };

    var HEALTH_ICONS = {
        healthy: 'check-circle',
        warning: 'exclamation-circle',
        critical: 'times-circle',
        unknown: 'question-circle',
    };

    // Colored dot + label for the topology Health column. Carries the
    // anas-topo-health-<level> class as a test hook. Fail-open: any failure
    // degrades to a bare (translated) label.
    function renderTopoHealth(value) {
        if (!value) {
            return '';
        }
        var level = value;
        var label = ANAS.t(HEALTH_LABELS[level] || level);
        var icon = HEALTH_ICONS[level] || 'question-circle';
        try {
            return '<i class="fa fa-' + icon + ' anas-topo-health-' + level
                + '"></i> ' + Ext.String.htmlEncode(label);
        } catch (e) {
            return label;
        }
    }

    // Error-count cell: nonzero values turn red + bold so a degrading disk's
    // counters visibly stand out. Blank for the group/vdev structural rows.
    function renderErrCount(value) {
        if (value === '' || value === undefined || value === null) {
            return '';
        }
        var txt;
        try {
            txt = Ext.String.htmlEncode('' + value);
        } catch (e) {
            txt = '' + value;
        }
        if ((Number(value) || 0) > 0) {
            return '<span style="color:#d9534f;font-weight:bold;">' + txt + '</span>';
        }
        return txt;
    }

    // Inject the topology health styles once (icon colors + subtle row tint).
    // No stylesheet ships with the integration bundle, so we add a single
    // guarded <style> element. Idempotent and fail-open.
    function ensureTopoStyles() {
        try {
            if (typeof document === 'undefined' || !document.getElementById) {
                return;
            }
            if (document.getElementById('anas-topo-styles')) {
                return;
            }
            var css = ''
                + '.anas-topo-health-healthy{color:#21BF13;}'
                + '.anas-topo-health-warning{color:#f0ad4e;}'
                + '.anas-topo-health-critical{color:#d9534f;}'
                + '.anas-topo-disk.anas-topo-row-warning .x-grid-cell'
                + '{background-color:rgba(240,173,78,0.14);}'
                + '.anas-topo-disk.anas-topo-row-critical .x-grid-cell'
                + '{background-color:rgba(217,83,79,0.16);}';
            var style = document.createElement('style');
            style.id = 'anas-topo-styles';
            style.type = 'text/css';
            if (style.styleSheet) {
                style.styleSheet.cssText = css;
            } else {
                style.appendChild(document.createTextNode(css));
            }
            var head = document.getElementsByTagName('head')[0] || document.documentElement;
            head.appendChild(style);
        } catch (e) {
            // non-fatal — indicators still render via inline icon classes
            ANAS.warn('topology style injection failed: ' + ANAS.errText(e));
        }
    }

    // ---- gfx retrofit (story 15.3) -----------------------------------------
    //
    // The graphical "monitor side" of the composer's visual language, built on
    // the frozen ANAS.gfx foundation (15-gfx.js). Every builder below is fully
    // fail-open: any throw / missing gfx / '' return degrades to the existing
    // text rendering (renderState / formatPercent) or an omitted graphic — the
    // native ExtJS grid and error-count tree always still render.

    function encHtml(s) {
        return ANAS.enc(s);
    }

    // Map a derived per-disk health level (diskHealthLevel) to a gfx icon state
    // token. gfx.icon/diskCard key their status dot + dead/greyscale material off
    // the lowercase tokens online|degraded|faulted; ZFS states are UPPERCASE, so
    // we route through the health derivation already used by the tree — a disk
    // that is ONLINE but throwing read/write errors still shows RED, which is the
    // whole point of colouring the topology by *live* health.
    function gfxDiskState(level) {
        if (level === 'critical') {
            return 'faulted';
        }
        if (level === 'warning') {
            return 'degraded';
        }
        // cr3: the green tick only for a derived 'healthy'; an unknown level
        // (or a derivation that threw) draws no status dot.
        return level === 'healthy' ? 'online' : undefined;
    }

    // by-id identifiers can be long (scsi-0QEMU_QEMU_HARDDISK_ANAS_HOT1). Keep a
    // short trailing form for the card's top line; the full id stays in title.
    function shortDiskId(id) {
        id = '' + (id || '');
        if (id.length > 24) {
            return '…' + id.substring(id.length - 22);
        }
        return id;
    }

    // Card sub-line. PoolDetail carries no per-disk kind or size, so the honest
    // secondary descriptor is the live signal: a compact error summary when any
    // counter is nonzero, otherwise the raw ZFS state (lowercased).
    function diskSub(disk) {
        var r = errCounter(disk.readErrors);
        var w = errCounter(disk.writeErrors);
        var c = errCounter(disk.checksumErrors);
        // A counter the record does not carry shows '?' (cr3), never a 0.
        if (r !== 0 || w !== 0 || c !== 0) {
            return 'R:' + (r === null ? '?' : r) + ' W:' + (w === null ? '?' : w)
                + ' C:' + (c === null ? '?' : c);
        }
        return ('' + (disk.state || '')).toLowerCase();
    }

    // Grid State column: render the pool state as a gfx status pill.
    // Fail-open to the FA-icon renderState.
    function renderStatePill(value) {
        try {
            var gfx = ANAS.gfx;
            if (gfx && typeof gfx.statePill === 'function' && value) {
                var html = gfx.statePill(value, { label: value });
                if (html) {
                    return html;
                }
            }
        } catch (e) {
            // fall through
        }
        return ANAS.renderState(value);
    }

    // A grid renderer that shows a muted dash for a value the row does not
    // carry (cr3: unknown, never 0 B / 0%), else `fn(value)`.
    var UNKNOWN_CELL = '<span class="anas-cell-unknown" style="color:gray;">—</span>';
    function renderKnown(fn) {
        return function (value, meta, record) {
            if (value === undefined || value === null || (typeof value === 'number' && isNaN(value))) {
                return UNKNOWN_CELL;
            }
            return fn(value, meta, record);
        };
    }

    // Grid Capacity column: render capacity% (0–100) as a fullness-coloured gfx
    // bar; the numeric % stays legible in the bar's trailing label. Fail-open to
    // the plain formatPercent text.
    function renderCapacityBar(value) {
        try {
            var gfx = ANAS.gfx;
            if (gfx && typeof gfx.bar === 'function'
                && value !== null && value !== undefined && !isNaN(value)) {
                var html = gfx.bar(Number(value) / 100,
                    { title: ANAS.formatPercent(value) });
                if (html) {
                    return html;
                }
            }
        } catch (e) {
            // fall through
        }
        return ANAS.formatPercent(value);
    }

    // Build one skeuomorphic disk card from a PoolDisk. PoolDetail carries no
    // disk kind, so the card draws the neutral 'disk' shape (cr3).
    function diskCardHtml(gfx, disk) {
        var level;
        try {
            level = diskHealthLevel(disk.state, disk.readErrors,
                disk.writeErrors, disk.checksumErrors);
        } catch (e) {
            level = '';
        }
        var card = gfx.diskCard({
            // PoolDetail carries no disk kind: the neutral shape (cr3).
            kind: 'disk',
            state: gfxDiskState(level),
            id: shortDiskId(disk.id),
            sub: diskSub(disk),
            title: disk.id + ' — ' + (disk.state || ANAS.t('state unknown')),
        });
        return { html: card || '', level: level };
    }

    // A byte value the read did not return is the same dash the grid and the
    // detail rows show (cr4, P-3), never a blank.
    function knownBytesOrDash(bytes) {
        if (bytes === undefined || bytes === null || (typeof bytes === 'number' && isNaN(bytes))) {
            return '—';
        }
        return ANAS.formatBytes(bytes);
    }

    // ---- The topology callouts (cr5.zv) ------------------------------------
    //
    // One line per fact ZFS reports, decided by STATE and counters, never by
    // matching text. Most severe first (the brief's order) and every
    // applicable line is shown, each as its own banner. A SUSPENDED pool shows
    // the Suspended line alone: the members' states are the suspension's
    // effect, and "replace the device" would send the operator after the wrong
    // fix — reconnecting and a Clear errors is the way out. diskHealthLevel
    // still colours the disk cards; this function only writes the words.
    function idsHtml(ids) {
        var out = [];
        for (var i = 0; i < ids.length; i++) {
            out.push('<b>' + encHtml(ids[i]) + '</b>');
        }
        return out.join(', ');
    }

    function poolCallouts(d) {
        var out = [];
        var state = ('' + ((d && d.state) || '')).toUpperCase();
        if (state === 'SUSPENDED') {
            out.push({
                level: 'bad',
                html: '<b>' + encHtml(ANAS.t('Suspended')) + '</b> — '
                    + encHtml(ANAS.t('ZFS stopped all I/O on this pool because its '
                        + 'disks dropped out. Reconnect the disks, then use Clear errors.')),
            });
            return out;
        }
        var faulted = [];
        var removed = [];
        var offline = [];
        var errored = [];
        var unknown = [];
        var groups = (d && d.vdevGroups) || [];
        for (var g = 0; g < groups.length; g++) {
            var vdevs = (groups[g] && groups[g].vdevs) || [];
            for (var v = 0; v < vdevs.length; v++) {
                var disks = (vdevs[v] && vdevs[v].disks) || [];
                for (var k = 0; k < disks.length; k++) {
                    var disk = disks[k] || {};
                    var id = (typeof disk.id === 'string' && disk.id) ? disk.id : '';
                    if (!id) {
                        continue;
                    }
                    var st = ('' + (disk.state || '')).toUpperCase();
                    if (st === 'FAULTED' || st === 'UNAVAIL') {
                        faulted.push(id);
                    } else if (st === 'REMOVED') {
                        removed.push(id);
                    } else if (st === 'OFFLINE') {
                        offline.push(id);
                    } else if (st === 'ONLINE'
                        && (errCounter(disk.readErrors) > 0
                            || errCounter(disk.writeErrors) > 0
                            || errCounter(disk.checksumErrors) > 0)) {
                        errored.push(id);
                    } else if (diskHealthLevel(disk.state, disk.readErrors,
                        disk.writeErrors, disk.checksumErrors) === 'unknown') {
                        // cr3: never "healthy" over a member whose state or
                        // counters did not say (kept from the old callout).
                        unknown.push(id);
                    }
                }
            }
        }
        if (faulted.length) {
            var flvl = (state === 'FAULTED' || state === 'UNAVAIL'
                || state === 'DEGRADED') ? 'bad' : 'warn';
            out.push({
                level: flvl,
                html: '<b>' + encHtml(ANAS.t('Degraded')) + '</b> — '
                    + idsHtml(faulted) + ' '
                    + encHtml(ANAS.t(faulted.length > 1 ? 'have faulted' : 'has faulted')) + '. '
                    + encHtml(ANAS.t('Replace the affected device, or use Clear errors '
                        + 'if you repaired it; a resilver rebuilds redundancy automatically.')),
            });
        }
        if (removed.length) {
            out.push({
                level: 'warn',
                html: idsHtml(removed) + ' '
                    + encHtml(ANAS.t(removed.length > 1 ? 'were removed' : 'was removed')) + '. '
                    + encHtml(ANAS.t('Reconnect the disk: ZFS brings it back by itself. '
                        + 'Use Online disk if it stays removed, or Replace it.')),
            });
        }
        if (offline.length) {
            out.push({
                level: 'warn',
                html: idsHtml(offline) + ' '
                    + encHtml(ANAS.t(offline.length > 1 ? 'are offline' : 'is offline')) + ': '
                    + encHtml(ANAS.t('an administrator took the disk offline. '
                        + 'Use Online disk to bring it back, or Replace it.')),
            });
        }
        if (errored.length) {
            out.push({
                level: 'warn',
                html: '<b>' + encHtml(ANAS.t('Attention')) + '</b> — '
                    + idsHtml(errored) + ' '
                    + encHtml(ANAS.t(errored.length > 1
                        ? 'are reporting errors' : 'is reporting errors')) + '. '
                    + encHtml(ANAS.t('Check the disk; use Clear errors to reset '
                        + 'the counters once you have.')),
            });
        }
        if (!out.length && state === 'DEGRADED') {
            out.push({ level: 'warn', html: encHtml(ANAS.t('Pool is degraded.')) });
        }
        if (unknown.length) {
            out.push({
                level: 'warn',
                html: encHtml(ANAS.t('State unknown')) + ' — ' + idsHtml(unknown) + ' '
                    + encHtml(ANAS.t('— the state or error counters could not be read.')),
            });
        }
        if (!out.length && state === 'ONLINE') {
            out.push({ level: 'ok', html: encHtml(ANAS.t('Pool is healthy.')) });
        }
        return out;
    }

    // The headline graphic: capacity gauge + state pill, an activity strip while
    // a scan runs, a bay per vdev (each member a health-coloured disk card so a
    // faulted drive shows RED right where it physically lives), and an advisory
    // callout naming any bad member. Returns '' on any failure → the caller omits
    // the panel and the error-count tree carries the detail alone.
    function topologyGfxHtml(d) {
        try {
            var gfx = ANAS.gfx;
            if (!gfx || typeof gfx.bay !== 'function'
                || typeof gfx.diskCard !== 'function') {
                return '';
            }

            // Header: state pill + capacity gauge (spike pool-header row).
            var pill = '';
            try {
                pill = gfx.statePill(d.state, { label: d.state }) || '';
            } catch (eP) {
                pill = '';
            }
            var gauge = '';
            // cr4 (P-3): `Number(null)` is 0, so a capacity the read did not
            // return would draw a 0% gauge; the dash the detail rows use stands
            // in for it instead.
            var capKnown = (d.capacity !== undefined && d.capacity !== null
                && !isNaN(Number(d.capacity)));
            var cap = capKnown ? Number(d.capacity) : 0;
            if (capKnown) {
                try {
                    gauge = gfx.gauge(cap / 100, {
                        label: knownBytesOrDash(d.allocated) + ' / '
                            + knownBytesOrDash(d.size),
                        title: ANAS.t('Pool capacity'),
                    }) || '';
                } catch (eG) {
                    gauge = '';
                }
            }
            var head = '<div class="anas-pool-topo-head" style="display:flex;'
                + 'align-items:center;gap:14px;flex-wrap:wrap;margin-bottom:12px;">'
                + pill + gauge + '</div>';

            // Activity strip while a scan is in progress.
            var activity = '';
            if (d.scan && d.scan.state === 'SCANNING') {
                var isResilver = d.scan.function === 'RESILVER';
                var pc = Number(d.scan.percentComplete);
                var frac = isNaN(pc) ? null : pc / 100;
                try {
                    activity = gfx.activity(frac, {
                        label: isResilver ? ANAS.t('Resilvering') : ANAS.t('Scrubbing'),
                    }) || '';
                } catch (eA) {
                    activity = '';
                }
                if (activity) {
                    activity = '<div style="margin-bottom:12px;">' + activity + '</div>';
                }
            }

            // Bays, grouped by vdev role.
            var groups = d.vdevGroups || [];
            var body = '';
            var gi;
            for (gi = 0; gi < groups.length; gi++) {
                var grp = groups[gi];
                var vdevs = grp.vdevs || [];
                var baysHtml = '';
                var vi;
                for (vi = 0; vi < vdevs.length; vi++) {
                    var v = vdevs[vi];
                    var disks = v.disks || [];
                    var cardsHtml = '';
                    var di;
                    for (di = 0; di < disks.length; di++) {
                        var disk = disks[di];
                        cardsHtml += diskCardHtml(gfx, disk).html;
                    }
                    // Structural vdev with no leaf disks — render the vdev itself
                    // as a card so the bay is never empty.
                    if (!disks.length) {
                        var vlvl;
                        try {
                            vlvl = diskHealthLevel(v.state, v.readErrors,
                                v.writeErrors, v.checksumErrors);
                        } catch (eV) {
                            vlvl = '';
                        }
                        cardsHtml += gfx.diskCard({
                            kind: 'disk',
                            state: gfxDiskState(vlvl),
                            id: v.name,
                            sub: ('' + (v.state || '')).toLowerCase(),
                            title: v.name + ' — ' + (v.state || ANAS.t('state unknown')),
                        }) || '';
                    }
                    var bay = gfx.bay(v.name || '', cardsHtml);
                    if (bay) {
                        baysHtml += '<div class="anas-pool-topo-bay">' + bay + '</div>';
                    }
                }
                // Role-group wrapper via the gfx primitive (story 15.3 gap).
                // Fail-open: if bayGroup degrades to '', keep the group's bays
                // rather than dropping the whole role silently.
                var groupHtml = '';
                if (typeof gfx.bayGroup === 'function') {
                    groupHtml = gfx.bayGroup(roleLabel(grp.role), baysHtml) || '';
                }
                body += groupHtml
                    || ('<div class="anas-gfx-baygroup">'
                        + '<div class="anas-gfx-baygroup-lbl">' + encHtml(roleLabel(grp.role)) + '</div>'
                        + '<div class="anas-gfx-baygroup-bays">' + baysHtml + '</div></div>');
            }

            // Advisory callouts — one per fact, most severe first (cr5.zv).
            var callout = '';
            try {
                var lines = poolCallouts(d);
                for (var li = 0; li < lines.length; li++) {
                    var banner = gfx.callout(lines[li].html, { level: lines[li].level });
                    if (banner) {
                        callout += '<div style="margin-top:4px;">' + banner + '</div>';
                    }
                }
            } catch (eC) {
                callout = '';
            }

            return '<div class="anas-pool-topo">'
                + head + activity + body + callout + '</div>';
        } catch (e) {
            ANAS.warn('pool topology graphic failed: ' + ANAS.errText(e));
            return '';
        }
    }

    // ---- PVE-managed classification (story 3.25) ---------------------------
    //
    // A pool is PVE-managed iff its `pveStorages` is a *non-empty array*. That
    // field carries the /etc/pve/storage.cfg entries that name this pool
    // ([{ storage, type:'zfspool'|'dir'|'zfs', dataset?, content:[] }]). Older
    // daemon responses omit it — treat missing as [] (ANAS-managed). Fail-open
    // is deliberate: anything we cannot positively classify as PVE-managed
    // (malformed / non-array) stays ANAS-managed so we never silently block a
    // real ANAS pool's destructive actions.

    // Registered actions that PVE ownership makes hands-off. Scrub/Trim/Upgrade/
    // Detail (base toolbar) and Refresh stay enabled; Create/Import are not
    // selection-bound so they are untouched. Keyed by registered-action itemId.
    var PVE_HANDS_OFF = {
        exportPool: 1,
        destroyPool: 1,
        addVdevs: 1,
        removeVdev: 1,
        attachDisk: 1,
        detachDisk: 1,
        modifyProps: 1,
    };

    // Story iscsi.6: the verbs the daemon REFUSES outright while an iSCSI LUN
    // is serving something on the pool. Destroy would take the LUN's data with
    // it; Export would pull the block device out from under a live target. Both
    // are hard 409s with no confirm bypass, so the button is greyed and carries
    // the reason — a click that can only ever produce a refusal is not an
    // affordance.
    var LUN_HELD_BLOCKS = {
        exportPool: 1,
        destroyPool: 1,
    };

    function isArray(v) {
        try {
            return Object.prototype.toString.call(v) === '[object Array]';
        } catch (e) {
            return false;
        }
    }

    // A pool is PVE-managed iff its ROOT is owned: a `pve` verdict on the
    // summary (new daemons stamp the root's ownership — storage root, system
    // pool, config unreadable, dir storage on the root) OR a non-empty
    // `pveStorages` (any daemon). The ONE helper (ANAS.pve) answers both: with
    // perNodeAvailable false it reads the row's `pve` first, then the
    // whole-pool rule.
    function isPveManaged(rec) {
        try {
            if (ANAS.pve && typeof ANAS.pve.isOwned === 'function') {
                return ANAS.pve.isOwned(rec, rec, false);
            }
        } catch (e) {
            // helper unavailable or a malformed row — degrade to the raw rule
        }
        var pve = (rec && typeof rec.get === 'function')
            ? rec.get('pve') : (rec && rec.pve);
        if (pve && typeof pve === 'object') {
            return true;
        }
        var ps = (rec && typeof rec.get === 'function')
            ? rec.get('pveStorages') : (rec && rec.pveStorages);
        return !!(isArray(ps) && ps.length);
    }

    // Tooltip like "PVE storage: datapool (images, rootdir)". Joins multiple
    // storages with "; ". Fail-open to a bare label.
    function pveTooltip(storages) {
        try {
            var parts = [];
            for (var i = 0; i < storages.length; i++) {
                var s = storages[i] || {};
                var nm = s.storage || s.dataset || '';
                var content = isArray(s.content) ? s.content.join(', ') : '';
                parts.push(('' + nm) + (content ? ' (' + content + ')' : ''));
            }
            return ANAS.t('PVE storage') + ': ' + parts.join('; ');
        } catch (e) {
            return ANAS.t('PVE storage');
        }
    }

    // Name column: the pool name, plus a standout badge for a pool whose ROOT
    // is owned (test hook: anas-pool-pve-badge). A new daemon stamps the root's
    // verdict on the summary (`pve`) — the badge is the shared kind badge
    // (ANAS.pve.badge), so system pools, config-unreadable pools and a dir
    // storage on the pool root are visible here, not just "PVE". An older
    // daemon sends no `pve`: the badge is the storages' "PVE" tag. Either way
    // the tooltip says datasets outside PVE's footprint are manageable —
    // except config-unreadable, which names no footprint at all. ANAS-managed
    // pools show the plain name. Fully fail-open — any throw or a missing gfx
    // foundation degrades to just the encoded name.
    function renderPoolName(value, meta, record) {
        var name = encHtml(value);
        // cr3: a not-managed pool is listed and visibly marked, with the
        // daemon's sentence (encoded: it names the pool, which may carry a
        // space or markup).
        var um = poolUnmanaged(record);
        if (um) {
            return '<span class="anas-pool-unmanaged" title="' + encHtml(unmanagedMessage(um)) + '">'
                + name + ' <span class="anas-gfx-badge" style="opacity:.8">'
                + encHtml(ANAS.t('NOT MANAGED')) + '</span></span>';
        }
        try {
            var manageable = ' '
                + ANAS.t('Datasets outside PVE\'s footprint are manageable in Datasets.');
            var rootPve = null;
            try {
                rootPve = (record && typeof record.get === 'function')
                    ? record.get('pve') : (record && record.pve);
            } catch (ePve) {
                rootPve = null;
            }
            if (rootPve && typeof rootPve === 'object'
                && ANAS.pve && typeof ANAS.pve.badge === 'function') {
                var b = ANAS.pve.badge(rootPve);
                var tip = b.tip + (rootPve.kind === 'config-unreadable' ? '' : manageable);
                return name + ' <span class="anas-pool-pve-badge" title="'
                    + encHtml(tip) + '">' + b.html + '</span>';
            }
            var storages = (ANAS.pve && typeof ANAS.pve.storagesOf === 'function')
                ? ANAS.pve.storagesOf(record) : [];
            if (!storages.length) {
                return name;
            }
            var tip2 = pveTooltip(storages) + manageable;
            var badge = '';
            try {
                var gfx = ANAS.gfx;
                if (gfx && typeof gfx.badge === 'function') {
                    badge = gfx.badge('PVE', { title: tip2 }) || '';
                }
            } catch (eB) {
                badge = '';
            }
            if (!badge) {
                // gfx unavailable — a plain inline tag still conveys PVE + tip.
                badge = '<span class="anas-gfx-badge" title="' + encHtml(tip2)
                    + '">PVE</span>';
            }
            return name + ' <span class="anas-pool-pve-badge" title="'
                + encHtml(tip2) + '">' + badge + '</span>';
        } catch (e) {
            return name;
        }
    }

    // The holding LUN on the selected pool, or null (story iscsi.6).
    //
    // ABSENT ⇒ null ⇒ no gating: an older daemon does not send the field at all,
    // and the version-skew ruling says today's screen must keep working against
    // it (the daemon still refuses — the UI just cannot pre-empt it).
    function heldByLun(rec) {
        try {
            var held = rec && rec.get ? rec.get('heldByLun') : null;
            return (held && held.targetIqn) ? held : null;
        } catch (e) {
            return null;
        }
    }

    // The one sentence a greyed button carries. Built from the daemon's own
    // `detail` so the tooltip and the 409 say the same thing.
    //
    // cr3 (POOLS-PANEL-L8): the tip is HTML (setTooltip stores the string
    // raw and the QuickTip renders it), and `detail` is daemon text naming a
    // LUN, a target IQN and a backing path: it is encoded.
    function lunHeldTip(held) {
        return ANAS.t('Disabled — this pool is ') + ANAS.enc(held.detail)
            + ANAS.t('. Delete the LUN from the iSCSI screen first.');
    }

    // Set/clear the "why disabled" tooltip on a hands-off button. Guarded — a
    // toolbar button without setTooltip must never break updateButtons.
    function setPveTooltip(btn, blocked) {
        try {
            if (!btn || typeof btn.setTooltip !== 'function') {
                return;
            }
            btn.setTooltip(blocked
                ? ANAS.t('Disabled — PVE manages this pool')
                : '');
        } catch (e) {
            // non-fatal
        }
    }

    // Guarded button.setText — a toolbar button missing setText must never break
    // updateButtons (fail-open, story 4.12 scrub toggle).
    function btnSetText(btn, text) {
        try {
            if (btn && typeof btn.setText === 'function') {
                btn.setText(ANAS.t(text));
            }
        } catch (e) {
            // non-fatal
        }
    }

    // Guarded button.setTooltip with an explicit (already-translated) message.
    function btnSetTip(btn, msg) {
        try {
            if (btn && typeof btn.setTooltip === 'function') {
                btn.setTooltip(msg || '');
            }
        } catch (e) {
            // non-fatal
        }
    }

    // A flag from the selected pool record, tri-state: true / false when the
    // field is present, null when ABSENT or null.
    //
    // cr3 (INVENTED-STATE-L12): null is UNKNOWN — the daemon could not read it
    // (a failed probe) or never sent it. Callers never read it as false: an
    // action that depends on it is not offered, and its tooltip says why. (It
    // used to mean "old daemon, do not gate"; the panel and the daemon ship in
    // one tarball, and a failed read said "false".)
    function capFlag(rec, field) {
        try {
            var v = rec.get(field);
            if (v === undefined || v === null) {
                return null;
            }
            return !!v;
        } catch (e) {
            return null;
        }
    }

    // cr3 daemon contract: `unmanaged` ({ reason: 'pool-name', message }) on a
    // pool row ANAS does not manage (a name ZFS allows and PoolName refuses:
    // `.`, `:`, a space). The row is listed and marked; NO verb is offered on
    // it. Answers the marker or null.
    function poolUnmanaged(rec) {
        try {
            var u = rec && (typeof rec.get === 'function' ? rec.get('unmanaged') : rec.unmanaged);
            return (u && typeof u === 'object') ? u : null;
        } catch (e) {
            return null;
        }
    }
    // The sentence a not-managed row carries (daemon text: callers encode).
    function unmanagedMessage(u) {
        return (u && typeof u.message === 'string' && u.message)
            || ANAS.t('ANAS does not manage this pool.');
    }
    // A verb reached on a not-managed row (a stale button, a double-click)
    // says why and does nothing. Answers true when it refused.
    function refuseUnmanaged(grid) {
        var sel = grid && grid.getSelection ? grid.getSelection() : [];
        var u = (sel && sel.length) ? poolUnmanaged(sel[0]) : null;
        if (!u) {
            return false;
        }
        ANAS.alertMsg('Not managed by ANAS', unmanagedMessage(u));
        return true;
    }

    // ---- Shared per-vdev action window (cr5.zv) ---------------------------
    //
    // The modal the Remove vdev and Online disk actions both open: load
    // GET /pools/:name, show one row per pickable leaf/vdev, hand the picked
    // row to the action. `spec`:
    //   cls, title (window), gridItemId, gridCls, emptyText,
    //   noteItemId, noteCls, note (the refusal sentence the daemon owns),
    //   submitText, submitCls, fields, columns,
    //   rows(detail) -> row objects,
    //   onPick(win, node, grid, poolName) -> runs the job for the selection.
    // One implementation, so the two actions differ only in their rows and
    // their job — never in a second copy of the window plumbing.
    function openVdevActionWindow(node, grid, poolName, spec) {
        var store = Ext.create('Ext.data.Store', {
            fields: spec.fields,
            data: [],
        });
        var win;
        try {
            win = Ext.create('Ext.window.Window', {
                cls: spec.cls,
                // A window title is HTML; the name is data (cr3, L8).
                title: ANAS.t(spec.title) + ': ' + ANAS.enc(poolName),
                modal: true,
                width: 680,
                height: 380,
                minWidth: 460,
                minHeight: 260,
                resizable: true,
                layout: { type: 'vbox', align: 'stretch' },
                items: [
                    {
                        xtype: 'grid',
                        itemId: spec.gridItemId,
                        cls: spec.gridCls,
                        border: false,
                        flex: 1,
                        emptyText: ANAS.t(spec.emptyText),
                        store: store,
                        selModel: { mode: 'SINGLE' },
                        columns: spec.columns,
                    },
                    {
                        xtype: 'component',
                        itemId: spec.noteItemId,
                        cls: spec.noteCls,
                        html: Ext.String.htmlEncode(ANAS.t(spec.note)),
                    },
                ],
                buttons: [
                    {
                        text: ANAS.t('Cancel'),
                        handler: function () {
                            win.close();
                        },
                    },
                    {
                        text: ANAS.t(spec.submitText),
                        cls: spec.submitCls,
                        handler: function () {
                            try {
                                spec.onPick(win, node, grid, poolName);
                            } catch (e) {
                                ANAS.warn('vdev action submit failed: ' + ANAS.errText(e));
                            }
                        },
                    },
                ],
            });
        } catch (e) {
            ANAS.warn('vdev action window failed: ' + ANAS.errText(e));
            return;
        }
        win.show();
        var vdevGrid = win.down('#' + spec.gridItemId);
        if (!vdevGrid) {
            return;
        }
        vdevGrid.setLoading(true);
        ANAS.api.get(node, '/pools/' + encodeURIComponent(poolName)).then(function (res) {
            if (win.destroyed || win.destroying) {
                return;
            }
            vdevGrid.setLoading(false);
            vdevGrid.getStore().loadData(spec.rows(res && res.data));
        }, function (err) {
            if (win.destroyed || win.destroying) {
                return;
            }
            vdevGrid.setLoading(false);
            ANAS.warn('pool vdev read failed: ' + ANAS.errText(err));
            ANAS.alertMsg('Error', ANAS.t('Failed to read the pool topology')
                + ': ' + ANAS.errText(err));
        });
    }
    ANAS.pools.openVdevActionWindow = openVdevActionWindow;

    // The node-level "ZFS is not available here" sentence from a list
    // envelope (GET /pools, GET /pools/import) or the /v1/status summary, or
    // null (cr3 daemon contract).
    function zfsUnavailableOf(res) {
        var v = res ? res.zfsUnavailable : null;
        return (typeof v === 'string' && v) ? v : null;
    }
    // A grid's empty-state text, encoded (daemon text). Guarded: a view
    // without setEmptyText takes the property, read at its next refresh.
    function setGridEmptyText(grid, text) {
        try {
            var view = grid && typeof grid.getView === 'function' ? grid.getView() : null;
            var html = '<div class="anas-grid-empty">' + ANAS.enc(text) + '</div>';
            if (view && typeof view.setEmptyText === 'function') {
                view.setEmptyText(html);
            } else if (view) {
                view.emptyText = html;
            }
        } catch (e) {
            // non-fatal — the toolbar reason still says it
        }
    }
    ANAS.pools.zfsUnavailableOf = zfsUnavailableOf;
    ANAS.pools.setGridEmptyText = setGridEmptyText;

    // ONE accessor per pool field a failed read can leave unknown (the field
    // name written once, here). Each answers true / false / null (unknown).
    function poolScanRunning(rec) { return capFlag(rec, 'scanRunning'); }
    function poolTrimSupported(rec) { return capFlag(rec, 'trimSupported'); }
    function poolUpgradeAvailable(rec) { return capFlag(rec, 'upgradeAvailable'); }

    // The Scan column (cr3, POOLS-PANEL-L7): a RESILVER says "Resilvering",
    // not "Scrubbing"; a running scan of no stated kind says "Scanning"; an
    // unread scan state says "Unknown", never "Idle".
    function renderScan(value, meta, record) {
        var running = (value === undefined || value === null) ? null : !!value;
        if (running === null) {
            return '<span class="anas-pool-scan-unknown" style="color:var(--anas-muted,gray)" title="'
                + ANAS.enc(ANAS.t('The scan state could not be read.')) + '">'
                + ANAS.enc(ANAS.t('Unknown')) + '</span>';
        }
        if (!running) {
            return ANAS.enc(ANAS.t('Idle'));
        }
        var fn = null;
        try {
            fn = record && typeof record.get === 'function' ? record.get('scanFunction') : null;
        } catch (e) {
            fn = null;
        }
        if (fn === 'RESILVER') {
            return ANAS.enc(ANAS.t('Resilvering'));
        }
        if (fn === 'SCRUB') {
            return ANAS.enc(ANAS.t('Scrubbing'));
        }
        return ANAS.enc(ANAS.t('Scanning'));
    }

    // ---- Grid --------------------------------------------------------------

    function loadPools(grid, node) {
        try {
            grid.setLoading(true);
        } catch (e) {
            // non-fatal
        }
        ANAS.api.get(node, '/pools').then(function (res) {
            if (grid.destroyed || grid.destroying) {
                return;
            }
            grid.setLoading(false);
            var rows = (res && res.data) || [];
            // cr3 daemon contract: `zfsUnavailable` rides the ENVELOPE (next to
            // `data`) when ZFS is not available on this node: the empty list is
            // an answer, said in place of an empty grid; Create and Import are
            // not offered (updateButtons).
            grid._anasZfsUnavailable = zfsUnavailableOf(res);
            setGridEmptyText(grid, grid._anasZfsUnavailable || ANAS.t('No pools'));
            grid.getStore().loadData(rows);
            updateButtons(grid);
        }, function (err) {
            if (grid.destroyed || grid.destroying) {
                return;
            }
            grid.setLoading(false);
            var why = ANAS.errText(err);
            // cr4 (D-16): a rejected read never stands as an empty grid. Like
            // the import scan (33-pool-import.js), the failure is said in
            // place of the rows, and no earlier rows stay standing as if they
            // were current. Create and Import stay offered: the composer
            // reads GET /disks for itself and the import window runs its own
            // scan — neither depends on this list.
            setGridEmptyText(grid, ANAS.t('The pool list could not be read') + ' (' + why + ').');
            grid.getStore().loadData([]);
            ANAS.warn('pools load failed: ' + why);
            try {
                ANAS.alertMsg('Error',
                    ANAS.t('Failed to load pools') + ': ' + why);
            } catch (e) {
                // non-fatal
            }
        });
    }

    // Enable/disable the selection-dependent toolbar buttons. Start Scrub is
    // disabled when nothing is selected or when the selected pool is already
    // scrubbing.
    function updateButtons(grid) {
        var sel = grid.getSelection();
        var has = sel && sel.length > 0;
        var rec = has ? sel[0] : null;
        var scrubBtn = grid.down('#scrub');
        var detailBtn = grid.down('#detail');
        var trimBtn = grid.down('#trim');
        var upgradeBtn = grid.down('#upgrade');
        var pveManaged = has && isPveManaged(rec);
        if (detailBtn) {
            detailBtn.setDisabled(!has);
        }
        // Scrub is a start/stop TOGGLE (story 4.12). While a SCRUB runs the
        // button stays ENABLED but flips to "Stop Scrub" (its handler then posts
        // {action:'stop'} — see startScrub). While a RESILVER runs it is disabled
        // (you cannot scrub during a resilver, nor stop a resilver). Otherwise
        // it is the normal "Start Scrub". An old daemon omits scanFunction, so a
        // running scan of unknown type keeps today's behavior: disabled, no flip.
        if (scrubBtn) {
            var scanning = has ? poolScanRunning(rec) : false;
            var fn = has ? rec.get('scanFunction') : null;
            if (has && scanning === null) {
                // cr3: whether a scan runs could not be read — neither Start
                // nor Stop is offered, and the tooltip says why.
                scrubBtn.setDisabled(true);
                btnSetText(scrubBtn, 'Start Scrub');
                btnSetTip(scrubBtn, ANAS.t('The scan state could not be read; reload to try again'));
            } else if (scanning && fn === 'SCRUB') {
                scrubBtn.setDisabled(!has);
                btnSetText(scrubBtn, 'Stop Scrub');
                btnSetTip(scrubBtn, '');
            } else if (scanning && fn === 'RESILVER') {
                scrubBtn.setDisabled(true);
                btnSetText(scrubBtn, 'Start Scrub');
                btnSetTip(scrubBtn, ANAS.t('Cannot scrub while the pool is resilvering'));
            } else if (scanning) {
                // Unknown scan type (old daemon) — preserve prior behavior.
                scrubBtn.setDisabled(true);
                btnSetText(scrubBtn, 'Start Scrub');
                btnSetTip(scrubBtn, '');
            } else if (has && (rec.get('state') === null || rec.get('state') === undefined)) {
                // cr4 (D-18): a health the read did not answer is UNKNOWN —
                // the panel never calls it "not ONLINE". Same shape as the
                // unread scan state above: neither verb is offered, and the
                // tooltip says what could not be read.
                scrubBtn.setDisabled(true);
                btnSetText(scrubBtn, 'Start Scrub');
                btnSetTip(scrubBtn, ANAS.t('The pool health could not be read; reload to try again'));
            } else {
                // Start Scrub only on a healthy (ONLINE) pool — parallel with the
                // AHR Expand/Scrub gate: scrubbing a degraded/faulted pool piles
                // load on already-vulnerable data; fix the fault first. A state
                // that was read and is not ONLINE keeps its own reason.
                var online = has && rec.get('state') === 'ONLINE';
                scrubBtn.setDisabled(!online);
                btnSetText(scrubBtn, 'Start Scrub');
                btnSetTip(scrubBtn, online ? '' : ANAS.t('Resolve the pool health before scrubbing (pool is not ONLINE)'));
            }
        }
        // Trim is capability-gated (story 4.12): disabled unless a member device
        // supports discard. Deliberately NOT composed with the PVE hands-off
        // gate — the 3.25 decision keeps maintenance ops (Scrub/Trim/Upgrade/
        // Detail) available on PVE-managed pools; only structural mutations are
        // hands-off. cr3 (INVENTED-STATE-L12): an unread trimSupported (null
        // or absent) is UNKNOWN — Trim is not offered and the tooltip says so.
        if (trimBtn) {
            var trimCap = has ? poolTrimSupported(rec) : null;
            trimBtn.setDisabled(!has || trimCap !== true);
            if (has && trimCap === false) {
                btnSetTip(trimBtn, ANAS.t('No devices in this pool support TRIM'));
            } else if (has && trimCap === null) {
                btnSetTip(trimBtn, ANAS.t('Whether this pool\'s devices support TRIM could not be read; reload to try again'));
            } else {
                btnSetTip(trimBtn, '');
            }
        }
        // Upgrade is availability-gated (story 4.12): disabled unless the pool
        // has supported-but-disabled features. Like Trim, stays available on
        // PVE-managed pools (3.25 maintenance carve-out). An unread
        // upgradeAvailable is UNKNOWN (cr3): not offered, and said.
        if (upgradeBtn) {
            var upgCap = has ? poolUpgradeAvailable(rec) : null;
            upgradeBtn.setDisabled(!has || upgCap !== true);
            if (has && upgCap === false) {
                btnSetTip(upgradeBtn, ANAS.t('All supported features are already enabled'));
            } else if (has && upgCap === null) {
                btnSetTip(upgradeBtn, ANAS.t('Whether this pool has features to enable could not be read; reload to try again'));
            } else {
                btnSetTip(upgradeBtn, '');
            }
        }
        // Registered actions: toggle by their declared selection needs, plus
        // the story 3.25 hands-off gate. When the selected pool is PVE-managed,
        // the destructive/topology-mutating actions (Export/Destroy/Add-vdev/
        // Attach/Modify) are disabled with an explanatory tooltip; Scrub/Trim/
        // Upgrade/Detail (base toolbar) and Refresh stay enabled. Create/Import
        // are not selection-bound (needsSelection false) so the loop skips them.
        // An unread scan state counts as scanning for an action that must not
        // run during one (fail closed: cr3).
        var scanningSel = has && poolScanRunning(rec) !== false;
        var held = has ? heldByLun(rec) : null;
        var actions = ANAS.pools.actions;
        for (var i = 0; i < actions.length; i++) {
            var a = actions[i];
            if (!a.needsSelection) {
                continue;
            }
            var btn = a.itemId ? grid.down('#' + a.itemId) : null;
            if (!btn) {
                continue;
            }
            var pveBlock = !!(pveManaged && PVE_HANDS_OFF[a.itemId]);
            var lunBlock = !!(held && LUN_HELD_BLOCKS[a.itemId]);
            btn.setDisabled(!has || (a.disableWhileScanning && scanningSel)
                || pveBlock || lunBlock);
            if (lunBlock) {
                btnSetTip(btn, lunHeldTip(held));
            } else {
                setPveTooltip(btn, pveBlock);
            }
        }
        // cr3 daemon contract: ZFS not available on this node — Create and
        // Import would be refused (409 zfs-unavailable): off, with the
        // node's sentence as the reason. Absent: as before (enabled).
        var zfsNo = grid._anasZfsUnavailable || null;
        for (var zi = 0; zi < actions.length; zi++) {
            var za = actions[zi];
            var zb = (!za.needsSelection && za.itemId) ? grid.down('#' + za.itemId) : null;
            if (zb) {
                zb.setDisabled(!!zfsNo);
                btnSetTip(zb, zfsNo ? ANAS.enc(zfsNo) : '');
            }
        }
        // cr3: a not-managed pool offers NO verb — every selection-bound
        // button, the base toolbar's included, is off and carries the
        // daemon's sentence (encoded: the tip renders HTML and the sentence
        // names the pool).
        var unmanaged = has ? poolUnmanaged(rec) : null;
        if (unmanaged) {
            var uTip = ANAS.enc(unmanagedMessage(unmanaged));
            var baseIds = ['detail', 'scrub', 'trim', 'upgrade'];
            for (var bi = 0; bi < baseIds.length; bi++) {
                var bb = grid.down('#' + baseIds[bi]);
                if (bb) {
                    bb.setDisabled(true);
                    btnSetTip(bb, uTip);
                }
            }
            for (var ui = 0; ui < actions.length; ui++) {
                var ua = actions[ui];
                var ub = (ua.needsSelection && ua.itemId) ? grid.down('#' + ua.itemId) : null;
                if (ub) {
                    ub.setDisabled(true);
                    btnSetTip(ub, uTip);
                }
            }
        }
    }

    function selectedPool(grid) {
        var sel = grid.getSelection();
        return (sel && sel.length) ? sel[0].get('name') : null;
    }

    // Expose helpers for per-operation action files.
    ANAS.pools.selectedPool = selectedPool;
    ANAS.pools.reload = loadPools;
    // The pure parts, exported so a harness can drive them without an ExtJS
    // grid (cr3 pins the Scan column, the unknown-flag gating, the derived
    // disk health and the encoded tooltip on this seam).
    ANAS.pools.renderScan = renderScan;
    ANAS.pools.updateButtons = updateButtons;
    ANAS.pools.diskHealthLevel = diskHealthLevel;
    ANAS.pools.topologyGfxHtml = topologyGfxHtml;
    ANAS.pools.summaryHtml = summaryHtml;
    // cr5.zv seams for the harness: the Save list text, the Clear errors rule
    // and the topology callouts, driven without an ExtJS window.
    ANAS.pools.damagedFilesText = damagedFilesText;
    ANAS.pools.damagedListFilename = damagedListFilename;
    ANAS.pools.canClearErrors = canClearErrors;
    ANAS.pools.poolCallouts = poolCallouts;
    ANAS.pools.propsHtml = propsHtml;
    ANAS.pools.showPoolDetail = showPoolDetail;

    // Scrub via the shared runJob helper (submit 202 → poll job → refresh).
    // This is the start/stop TOGGLE handler (story 4.12): if the selected pool
    // is mid-SCRUB it posts {action:'stop'} (→ `zpool scrub -s`), otherwise
    // {action:'start'}. The decision reads the live record rather than the
    // button label so it is correct regardless of render timing. After the job
    // completes, onComplete reloads /pools; the fresh scanRunning/scanFunction
    // flips the button text back via updateButtons (no manual relabel needed).
    function startScrub(grid, node) {
        var sel = grid.getSelection();
        var pool = selectedPool(grid);
        if (!pool) {
            return;
        }
        var rec = (sel && sel.length) ? sel[0] : null;
        var stopping = !!(rec && poolScanRunning(rec) === true
            && rec.get('scanFunction') === 'SCRUB');
        var action = stopping ? 'stop' : 'start';
        ANAS.runJob({
            node: node,
            method: 'post',
            path: '/pools/' + encodeURIComponent(pool) + '/scrub',
            body: { action: action },
            view: grid,
            failTitle: stopping ? 'Stop scrub failed' : 'Scrub failed',
            successMsg: stopping
                ? (ANAS.t('Stopping scrub on pool') + ' ' + pool)
                : (ANAS.t('Scrub started on pool') + ' ' + pool),
            onComplete: function () {
                loadPools(grid, node);
            },
        });
    }

    // Trim via the shared runJob helper (story 4.12). `zpool trim` is a safe,
    // online operation, so no confirmation gate — submit 202, poll, refresh.
    function startTrim(grid, node) {
        var pool = selectedPool(grid);
        if (!pool) {
            return;
        }
        ANAS.runJob({
            node: node,
            method: 'post',
            path: '/pools/' + encodeURIComponent(pool) + '/trim',
            body: { action: 'start' },
            view: grid,
            failTitle: 'Trim failed',
            successMsg: ANAS.t('Trim started on') + ' ' + pool,
            onComplete: function () {
                loadPools(grid, node);
            },
        });
    }

    // Upgrade via confirmAndRun (story 4.12). Feature-flag upgrade is one-way,
    // so the daemon answers the first request with 409 + warnings;
    // confirmAndRun surfaces them and resends with the confirm code — exactly
    // like export/destroy. No request body.
    function upgradePool(grid, node) {
        var pool = selectedPool(grid);
        if (!pool) {
            return;
        }
        ANAS.confirmAndRun({
            node: node,
            method: 'post',
            path: '/pools/' + encodeURIComponent(pool) + '/upgrade',
            view: grid,
            confirmTitle: 'Upgrade pool',
            // The intro is HTML (Ext.Msg.confirm): the name is data (cr3 L8).
            confirmIntro: ANAS.t('Upgrade') + ' ' + ANAS.enc(pool) + '?',
            successMsg: ANAS.t('Pool') + ' ' + pool + ' ' + ANAS.t('upgraded'),
            failTitle: 'Upgrade failed',
            onComplete: function () {
                loadPools(grid, node);
            },
        });
    }

    // Build a toolbar button config from a registered action spec.
    function actionButton(node, spec) {
        return {
            text: ANAS.t(spec.text),
            itemId: spec.itemId,
            cls: spec.cls,
            iconCls: spec.iconCls,
            disabled: !!spec.needsSelection,
            handler: function (btn) {
                var grid = btn.up('grid');
                if (spec.needsSelection && refuseUnmanaged(grid)) {
                    return;
                }
                if (grid && grid._anasZfsUnavailable) {
                    ANAS.alertMsg('ZFS is not available', grid._anasZfsUnavailable);
                    return;
                }
                try {
                    spec.handler(node, grid, selectedPool(grid));
                } catch (e) {
                    ANAS.warn('pool action "' + spec.itemId + '" failed: ' + ANAS.errText(e));
                }
            },
        };
    }

    function poolsGrid(node) {
        var store = Ext.create('Ext.data.Store', {
            fields: [
                'name', 'state',
                // cr3: allowNull — a typed field coerced an absent value to 0
                // ("0 B", "0%"); null renders as unknown (renderKnown).
                { name: 'size', type: 'int', allowNull: true },
                { name: 'allocated', type: 'int', allowNull: true },
                { name: 'free', type: 'int', allowNull: true },
                { name: 'capacity', type: 'float', allowNull: true },
                { name: 'fragmentation', type: 'float', allowNull: true },
                { name: 'dedupRatio', type: 'float', allowNull: true },
                // cr3: an AUTO field — a typed boolean coerced an unread
                // (null / absent) scan state to false, i.e. "Idle".
                'scanRunning',
                // story 4.12 gating: keep these as AUTO fields (no type coercion)
                // so an omitted or null value leaves get() undefined / null —
                // UNKNOWN to the button logic (cr3), never coerced to false.
                //   scanFunction    — 'SCRUB'|'RESILVER', present only while scanning
                //   trimSupported   — any member device supports discard
                //   upgradeAvailable— pool has supported-but-disabled features
                'scanFunction', 'trimSupported', 'upgradeAvailable',
                // story 3.27: pool root mountpoint + mounted flag (the Mount
                // column). AUTO fields — absent on old daemons leaves get()
                // undefined and the renderer shows nothing (no regression).
                'mountpoint', 'mounted',
                // story 3.25: PVE-managed classification. Auto field keeps the
                // array verbatim; empty/absent ⇒ ANAS-managed (see isPveManaged).
                'pveStorages',
                // pvepool.2 review: the pool ROOT's ownership verdict, stamped
                // by a new daemon (PveOwnership, incl. childrenManageable).
                // Auto field — absent on older daemons leaves get() undefined
                // and the pveStorages rule stands (version skew).
                { name: 'pve', type: 'auto' },
                // story iscsi.6: the holding iSCSI LUN, when one is serving
                // something on this pool. AUTO field — absent on old daemons
                // leaves get() undefined and nothing is gated (version skew).
                'heldByLun',
                // cr3: the not-managed marker ({ reason, message }); auto.
                'unmanaged',
            ],
            data: [],
            sorters: [{ property: 'name', direction: 'ASC' }],
        });

        // Base toolbar (always present) + any actions registered by 31-*/32-*…
        var tbar = [
            {
                text: ANAS.t('Reload'),
                itemId: 'refresh',
                cls: 'anas-btn-refresh',
                iconCls: 'fa fa-refresh',
                handler: function (btn) {
                    loadPools(btn.up('grid'), node);
                },
            },
            {
                text: ANAS.t('Detail'),
                itemId: 'detail',
                cls: 'anas-btn-detail',
                iconCls: 'fa fa-search',
                disabled: true,
                handler: function (btn) {
                    var grid = btn.up('grid');
                    var pool = selectedPool(grid);
                    if (pool && !refuseUnmanaged(grid)) {
                        showPoolDetail(node, pool);
                    }
                },
            },
            {
                text: ANAS.t('Start Scrub'),
                itemId: 'scrub',
                cls: 'anas-btn-scrub',
                iconCls: 'fa fa-check-circle',
                disabled: true,
                handler: function (btn) {
                    if (!refuseUnmanaged(btn.up('grid'))) {
                        startScrub(btn.up('grid'), node);
                    }
                },
            },
            {
                text: ANAS.t('Trim'),
                itemId: 'trim',
                cls: 'anas-btn-pool-trim',
                iconCls: 'fa fa-eraser',
                disabled: true,
                handler: function (btn) {
                    if (!refuseUnmanaged(btn.up('grid'))) {
                        startTrim(btn.up('grid'), node);
                    }
                },
            },
            {
                text: ANAS.t('Upgrade'),
                itemId: 'upgrade',
                cls: 'anas-btn-pool-upgrade',
                iconCls: 'fa fa-arrow-circle-up',
                disabled: true,
                handler: function (btn) {
                    if (!refuseUnmanaged(btn.up('grid'))) {
                        upgradePool(btn.up('grid'), node);
                    }
                },
            },
        ];
        for (var ai = 0; ai < ANAS.pools.actions.length; ai++) {
            tbar.push(actionButton(node, ANAS.pools.actions[ai]));
        }

        return {
            xtype: 'grid',
            itemId: 'poolsGrid',
            cls: 'anas-view anas-view-pools anas-grid-pools',
            store: store,
            selModel: { mode: 'SINGLE' },
            // Tag PVE-managed rows (test hook: anas-pool-pve-row) so a test can
            // assert the hands-off classification at the row level. Fail-open.
            viewConfig: {
                getRowClass: function (record) {
                    try {
                        return isPveManaged(record) ? 'anas-pool-pve-row' : '';
                    } catch (e) {
                        return '';
                    }
                },
            },
            columns: [
                {
                    text: ANAS.t('Name'),
                    dataIndex: 'name',
                    flex: 1,
                    renderer: renderPoolName,
                },
                {
                    text: ANAS.t('State'),
                    dataIndex: 'state',
                    width: 130,
                    renderer: renderStatePill,
                },
                {
                    text: ANAS.t('Size'),
                    dataIndex: 'size',
                    width: 110,
                    renderer: renderKnown(ANAS.formatBytes),
                },
                {
                    text: ANAS.t('Allocated'),
                    dataIndex: 'allocated',
                    width: 110,
                    renderer: renderKnown(ANAS.formatBytes),
                },
                {
                    text: ANAS.t('Free'),
                    dataIndex: 'free',
                    width: 110,
                    renderer: renderKnown(ANAS.formatBytes),
                },
                {
                    text: ANAS.t('Capacity'),
                    dataIndex: 'capacity',
                    width: 150,
                    renderer: renderKnown(renderCapacityBar),
                },
                // story 3.27: shared Mount column — identical to the AHR grid's.
                ANAS.gfx.mountColumn(),
                {
                    text: ANAS.t('Fragmentation'),
                    dataIndex: 'fragmentation',
                    width: 120,
                    renderer: renderKnown(ANAS.formatPercent),
                },
                {
                    text: ANAS.t('Scan'),
                    dataIndex: 'scanRunning',
                    width: 110,
                    renderer: renderScan,
                },
            ],
            tbar: ANAS.tbar(tbar),
            listeners: {
                afterrender: function (grid) {
                    loadPools(grid, node);
                },
                // ExtJS fires selectionchange with (selModel, selected, …) —
                // the first arg is the selection model, NOT the grid. Use `this`
                // (the grid, per listener scope) so updateButtons gets a real grid.
                selectionchange: function () {
                    updateButtons(this);
                },
                itemdblclick: function (grid, record) {
                    // A not-managed pool opens nothing (cr3): its sentence.
                    var u = poolUnmanaged(record);
                    if (u) {
                        ANAS.alertMsg('Not managed by ANAS', unmanagedMessage(u));
                        return;
                    }
                    showPoolDetail(node, record.get('name'));
                },
            },
        };
    }

    // ---- Detail window -----------------------------------------------------

    function kv(label, value) {
        var enc = ANAS.enc;
        return '<tr><td style="padding:2px 12px 2px 0;color:gray;white-space:nowrap;">'
            + enc(label) + '</td><td style="padding:2px 0;">' + value + '</td></tr>';
    }

    // ---- Permanent-error (damaged-file) list (cr5.zv) ----------------------
    //
    // `errorList` is a modelled state: none / files (which may be EMPTY while
    // `errorCount` > 0) / unavailable (ZFS's own reason it could not list
    // them). The panel shows the first DAMAGED_ROWS paths and the Save list
    // button saves them ALL from the same read; the file is built and saved in
    // the operator's browser, nothing is written on the node.
    var DAMAGED_ROWS = 200;

    // The damaged paths of a detail, or null (no list: none/unavailable/absent).
    function damagedFilesOf(d) {
        var el = d && d.errorList;
        if (!el || el.kind !== 'files' || !isArray(el.files)) {
            return null;
        }
        return el.files;
    }

    // The Summary block under the Errors row. '' for none / an older daemon.
    function damagedFilesHtml(d) {
        var enc = ANAS.enc;
        var el = d && d.errorList;
        if (!el || !el.kind || el.kind === 'none') {
            return '';
        }
        var head = '<div class="anas-pool-damaged" style="margin-top:10px;">';
        if (el.kind === 'files') {
            var files = damagedFilesOf(d) || [];
            if (!files.length) {
                // ZFS counts permanent errors it cannot name: the count stands
                // until a scrub finishes, and Clear errors does not touch it.
                // An empty list with no count ZFS gave says nothing: never a
                // zero the read did not make.
                if (!(typeof d.errorCount === 'number' && isFinite(d.errorCount) && d.errorCount > 0)) {
                    return '';
                }
                var n = d.errorCount;
                return head
                    + '<div class="anas-pool-damaged-count">'
                    + enc(ANAS.t('ZFS counts')) + ' ' + n + ' '
                    + enc(ANAS.t(n === 1 ? 'permanent error' : 'permanent errors')) + ' '
                    + enc(ANAS.t('and lists no file for them. The count clears when a scrub has finished.'))
                    + '</div></div>';
            }
            var shown = Math.min(files.length, DAMAGED_ROWS);
            var lines = '';
            var i;
            for (i = 0; i < shown; i++) {
                lines += '<div>' + enc(files[i]) + '</div>';
            }
            if (files.length > shown) {
                lines += '<div class="anas-pool-damaged-more" '
                    + 'style="margin-top:4px;font-style:italic;">'
                    + enc(ANAS.t('and')) + ' ' + (files.length - shown) + ' '
                    + enc(ANAS.t('more: use Save list for all of them')) + '</div>';
            }
            return head
                + '<div class="anas-pool-damaged-head" style="font-weight:600;">'
                + enc(ANAS.t('Damaged files')) + ' (' + files.length + ')</div>'
                + '<div class="anas-pool-damaged-list" style="max-height:160px;overflow:auto;'
                + 'font-family:monospace;font-size:11px;padding:6px;margin-top:4px;'
                + 'border:1px solid var(--anas-line,#ccc);border-radius:4px;">' + lines + '</div>'
                + '<div class="anas-pool-damaged-note" style="margin-top:6px;">'
                + enc(ANAS.t('ZFS keeps this list until you restore or delete the damaged '
                    + 'files, and any snapshot that holds them, and a scrub has finished. '
                    + 'Clear errors does not remove it.'))
                + '</div></div>';
        }
        if (el.kind === 'unavailable') {
            var reason = (typeof el.reason === 'string' && el.reason)
                ? el.reason : ANAS.t('the reason was not given');
            return head
                + '<div class="anas-pool-damaged-unavailable">'
                + enc(ANAS.t('ZFS could not list the damaged files')) + ': '
                + enc(reason) + '.' + '</div></div>';
        }
        return '';
    }

    /** The Save list filename: `<pool>-damaged-files-<YYYY-MM-DD>.txt` (local date). */
    function damagedListFilename(poolName) {
        var now = new Date();
        function two(n) {
            return n < 10 ? '0' + n : '' + n;
        }
        return ('' + poolName) + '-damaged-files-' + now.getFullYear() + '-'
            + two(now.getMonth() + 1) + '-' + two(now.getDate()) + '.txt';
    }

    /** The Save list file: a header, a blank line, then EVERY damaged path. */
    function damagedFilesText(poolName, files, errorCount) {
        var n = (typeof errorCount === 'number' && isFinite(errorCount)) ? errorCount : 'unknown';
        var list = isArray(files) ? files : [];
        var out = 'Pool: ' + ('' + poolName) + '\n'
            + 'Read: ' + new Date().toISOString() + '\n'
            + 'Permanent errors: ' + n + '\n'
            + '\n';
        for (var i = 0; i < list.length; i++) {
            out += ('' + list[i]) + '\n';
        }
        return out;
    }

    function summaryHtml(d) {
        var enc = ANAS.enc;
        // cr4 (P-3): a value the `zpool list -j` read did not return is the same
        // dash the grid shows, never a blank cell or a 0 the read never made.
        var unknownValue = '—';
        function known(fn) {
            return function (value) {
                if (value === undefined || value === null || (typeof value === 'number' && isNaN(value))) {
                    return unknownValue;
                }
                return fn(value);
            };
        }
        var bytes = known(ANAS.formatBytes);
        var pct = known(ANAS.formatPercent);
        var rows = ''
            + kv(ANAS.t('State'), ANAS.renderState(d.state));
        // story 3.27: the pool root's mountpoint (absent on old daemons).
        if (d.mountpoint) {
            var mountVal = enc(d.mountpoint);
            if (d.mounted === false) {
                mountVal += ' <span style="color:var(--anas-warn);font-size:11px">('
                    + enc(ANAS.t('not mounted')) + ')</span>';
            }
            rows += kv(ANAS.t('Mount'), mountVal);
        }
        rows += ''
            + kv(ANAS.t('Size'), enc(bytes(d.size)))
            + kv(ANAS.t('Allocated'), enc(bytes(d.allocated)))
            + kv(ANAS.t('Free'), enc(bytes(d.free)))
            + kv(ANAS.t('Capacity'), enc(pct(d.capacity)))
            + kv(ANAS.t('Fragmentation'), enc(pct(d.fragmentation)))
            // cr3: an absent ratio is a dash, never "0.00x" (1.00x = no dedup).
            + kv(ANAS.t('Dedup ratio'), enc((typeof d.dedupRatio === 'number' && isFinite(d.dedupRatio))
                ? d.dedupRatio.toFixed(2) + 'x' : '—'))
            + kv(ANAS.t('Errors'), enc(d.errorCount))
            + kv(ANAS.t('GUID'), enc(d.guid));
        if (d.health && (d.health.status || d.health.action)) {
            if (d.health.status) {
                rows += kv(ANAS.t('Status'), enc(d.health.status));
            }
            if (d.health.action) {
                rows += kv(ANAS.t('Action'), enc(d.health.action));
            }
        }
        return '<table style="border-collapse:collapse;">' + rows + '</table>'
            + damagedFilesHtml(d);
    }

    function propsHtml(p) {
        var enc = ANAS.enc;
        p = p || {};
        // cr3 daemon contract: each property is null when the read did not
        // return it — "unknown", never "null" or a "No" from a falsy value.
        function known(v) {
            return v !== null && v !== undefined && v !== '';
        }
        function boolCell(v) {
            return (v === true || v === false) ? enc(ANAS.formatBool(v)) : enc(ANAS.t('unknown'));
        }
        var rows = ''
            + kv(ANAS.t('ashift'), enc(known(p.ashift) ? p.ashift : ANAS.t('unknown')))
            + kv(ANAS.t('autoexpand'), boolCell(p.autoexpand))
            + kv(ANAS.t('autoreplace'), boolCell(p.autoreplace))
            + kv(ANAS.t('autotrim'), boolCell(p.autotrim))
            + kv(ANAS.t('failmode'), enc(known(p.failmode) ? p.failmode : ANAS.t('unknown')));
        return '<table style="border-collapse:collapse;">' + rows + '</table>';
    }

    function scanHtml(scan) {
        var enc = ANAS.enc;
        if (!scan) {
            return '<p style="color:gray;">' + enc(ANAS.t('No scan has run on this pool.')) + '</p>';
        }
        var rows = ''
            + kv(ANAS.t('Type'), enc(scan.function))
            + kv(ANAS.t('State'), enc(scan.state))
            + kv(ANAS.t('Progress'), enc(ANAS.formatPercent(scan.percentComplete)))
            + kv(ANAS.t('Examined'), enc(ANAS.formatBytes(scan.examinedBytes)
                + ' / ' + ANAS.formatBytes(scan.totalBytes)))
            + kv(ANAS.t('Repaired'), enc(ANAS.formatBytes(scan.processedBytes)))
            + kv(ANAS.t('Errors'), enc(scan.errors))
            + kv(ANAS.t('Started'), enc(scan.startedAt || '—'))
            + kv(ANAS.t('Finished'), enc(scan.finishedAt || '—'));
        return '<table style="border-collapse:collapse;">' + rows + '</table>';
    }

    // Build the topology tree root from vdevGroups → vdevs → disks.
    function topologyRoot(vdevGroups) {
        var groups = [];
        var gi;
        vdevGroups = vdevGroups || [];
        for (gi = 0; gi < vdevGroups.length; gi++) {
            var g = vdevGroups[gi];
            var groupNode = {
                name: roleLabel(g.role),
                state: '',
                read: '',
                write: '',
                cksum: '',
                expanded: true,
                children: [],
            };
            var vi;
            var vdevs = g.vdevs || [];
            for (vi = 0; vi < vdevs.length; vi++) {
                var v = vdevs[vi];
                var vdevNode = {
                    name: v.name,
                    state: v.state,
                    read: v.readErrors,
                    write: v.writeErrors,
                    cksum: v.checksumErrors,
                    expanded: true,
                    children: [],
                };
                var di;
                var disks = v.disks || [];
                for (di = 0; di < disks.length; di++) {
                    var disk = disks[di];
                    var diskNode = {
                        name: disk.id,
                        state: disk.state,
                        read: disk.readErrors,
                        write: disk.writeErrors,
                        cksum: disk.checksumErrors,
                        isDisk: true,
                        health: '',
                        leaf: true,
                    };
                    // Fail-open: if derivation throws, the row still renders
                    // with its existing state + error display, no health tag.
                    try {
                        diskNode.health = diskHealthLevel(
                            disk.state, disk.readErrors,
                            disk.writeErrors, disk.checksumErrors);
                    } catch (e) {
                        diskNode.health = '';
                    }
                    vdevNode.children.push(diskNode);
                }
                if (!vdevNode.children.length) {
                    vdevNode.leaf = true;
                    delete vdevNode.children;
                }
                groupNode.children.push(vdevNode);
            }
            groups.push(groupNode);
        }
        return { expanded: true, children: groups };
    }

    function renderDetail(win, d) {
        var content = win.down('#content');
        if (!content) {
            return;
        }
        content.removeAll();
        if (!d) {
            content.add(ANAS.errorPanel(ANAS.t('No pool detail returned.')));
            return;
        }
        ensureTopoStyles();

        // Headline skeuomorphic topology (story 15.3). Built as a fail-open HTML
        // string; when it degrades to '' the graphical panel is omitted entirely
        // and the error-count tree below carries the topology alone.
        var topoGfx = '';
        try {
            topoGfx = topologyGfxHtml(d);
        } catch (e) {
            topoGfx = '';
        }
        // Summary body, plus the Save list button under the damaged-file list
        // (cr5.zv) when ZFS listed one. Both read the SAME detail: the on-screen
        // box is capped, the saved file holds every path.
        var summaryBody = [{
            xtype: 'component',
            itemId: 'summaryBody',
            html: summaryHtml(d),
        }];
        var damaged = damagedFilesOf(d) || [];
        if (damaged.length) {
            var poolLabel = d.name || win._poolName || '';
            summaryBody.push({
                xtype: 'button',
                itemId: 'saveDamagedList',
                cls: 'anas-btn-pool-save-damaged',
                text: ANAS.t('Save list'),
                iconCls: 'fa fa-download',
                margin: '8 0 0 0',
                handler: function () {
                    var started = ANAS.downloadTextFile(
                        damagedListFilename(poolLabel),
                        damagedFilesText(poolLabel, damaged, d.errorCount));
                    if (!started) {
                        ANAS.alertMsg('Save list', ANAS.t('The browser did not start '
                            + 'the download. Allow downloads for this site, then '
                            + 'use Save list again.'));
                    }
                },
            });
        }
        var items = [
            {
                xtype: 'panel',
                title: ANAS.t('Summary'),
                bodyPadding: 10,
                border: false,
                items: summaryBody,
            },
        ];
        if (topoGfx) {
            items.push({
                xtype: 'panel',
                title: ANAS.t('Topology'),
                cls: 'anas-pool-topo-panel',
                bodyPadding: 12,
                border: false,
                html: topoGfx,
            });
        }
        items.push(
            {
                xtype: 'treepanel',
                // Secondary per-disk read/write/checksum error-count detail; the
                // graphical bays above are the headline (story 15.3). Titled to
                // reflect its role when the graphic is present.
                title: topoGfx ? ANAS.t('Device Errors') : ANAS.t('Topology'),
                cls: 'anas-pool-topology',
                // The detail body is a scrollable vbox. flex:1 collapses to 0px
                // once the graphical topology above fills the viewport (a flex
                // item can't take negative space), which hid this tree entirely.
                // With the graphic present, stack at a fixed height and let the
                // whole body scroll; without it, flex to fill as the sole view.
                flex: topoGfx ? undefined : 1,
                height: topoGfx ? 280 : undefined,
                rootVisible: false,
                border: false,
                store: Ext.create('Ext.data.TreeStore', {
                    fields: ['name', 'state', 'read', 'write', 'cksum',
                        'health', { name: 'isDisk', type: 'boolean' }],
                    root: topologyRoot(d.vdevGroups),
                }),
                // Tag each disk row (test hook: anas-topo-disk) and tint the row
                // for a disk in trouble so it visibly stands out. Fail-open.
                viewConfig: {
                    getRowClass: function (record) {
                        try {
                            if (!record.get('isDisk')) {
                                return '';
                            }
                            var cls = 'anas-topo-disk';
                            var h = record.get('health');
                            if (h === 'critical' || h === 'warning') {
                                cls += ' anas-topo-row-' + h;
                            }
                            return cls;
                        } catch (e) {
                            return '';
                        }
                    },
                },
                columns: [
                    { xtype: 'treecolumn', text: ANAS.t('Name'), dataIndex: 'name', flex: 1, renderer: ANAS.enc },
                    {
                        text: ANAS.t('Health'),
                        dataIndex: 'health',
                        width: 110,
                        renderer: renderTopoHealth,
                    },
                    {
                        text: ANAS.t('State'),
                        dataIndex: 'state',
                        width: 130,
                        renderer: ANAS.renderState,
                    },
                    { text: 'READ', dataIndex: 'read', width: 80, renderer: renderErrCount },
                    { text: 'WRITE', dataIndex: 'write', width: 80, renderer: renderErrCount },
                    { text: 'CKSUM', dataIndex: 'cksum', width: 80, renderer: renderErrCount },
                ],
            },
            {
                xtype: 'panel',
                title: ANAS.t('Properties'),
                bodyPadding: 10,
                border: false,
                html: propsHtml(d.properties),
            },
            {
                xtype: 'panel',
                title: ANAS.t('Scan'),
                bodyPadding: 10,
                border: false,
                html: scanHtml(d.scan),
            }
        );
        content.add(items);
    }

    // ---- Clear errors (cr5.zv) --------------------------------------------
    //
    // The detail's Clear errors verb (POST /pools/:name/clear). It is NOT
    // behind the PVE hands-off rule — the operator's ruling: the daemon accepts
    // it on every pool. Offered only when it can act: a leaf with a nonzero
    // counter, a FAULTED leaf, or a suspended pool. A not-managed pool offers
    // no verb (cr3), so it stays off there.
    function canClearErrors(d) {
        if (!d || poolUnmanaged(d)) {
            return false;
        }
        if (('' + (d.state || '')).toUpperCase() === 'SUSPENDED') {
            return true;
        }
        var groups = d.vdevGroups || [];
        for (var g = 0; g < groups.length; g++) {
            var vdevs = (groups[g] && groups[g].vdevs) || [];
            for (var v = 0; v < vdevs.length; v++) {
                var disks = (vdevs[v] && vdevs[v].disks) || [];
                for (var k = 0; k < disks.length; k++) {
                    var disk = disks[k] || {};
                    if (('' + (disk.state || '')).toUpperCase() === 'FAULTED'
                        || errCounter(disk.readErrors) > 0
                        || errCounter(disk.writeErrors) > 0
                        || errCounter(disk.checksumErrors) > 0) {
                        return true;
                    }
                }
            }
        }
        return false;
    }

    // The completed sentence, from the job result's cleared list. A clear that
    // reset no counter (a faulted or suspended pool with clean counters) says
    // so without a count of zero.
    function clearedSentence(n, poolName) {
        if (!n) {
            return ANAS.t('Cleared the errors on pool') + ' ' + poolName + '.';
        }
        return ANAS.t('Cleared the error counters of') + ' ' + n + ' '
            + ANAS.t(n === 1 ? 'disk' : 'disks') + ' ' + ANAS.t('on pool') + ' '
            + poolName + '.';
    }

    // The pools grid behind the detail window, or null (a standalone render).
    function visiblePoolsGrid() {
        try {
            return (Ext && Ext.ComponentQuery && Ext.ComponentQuery.query('#poolsGrid')[0]) || null;
        } catch (e) {
            return null;
        }
    }

    // The Pools grid and the open detail behind a job, after either outcome.
    function refreshViews(node, grid, poolName) {
        if (grid) {
            try {
                ANAS.pools.reload(grid, node);
            } catch (e) {
                ANAS.warn('pools reload failed: ' + ANAS.errText(e));
            }
        }
        try {
            ANAS.pools.reloadDetail(poolName);
        } catch (e2) {
            ANAS.warn('pool detail reload failed: ' + ANAS.errText(e2));
        }
    }
    ANAS.pools.refreshViews = refreshViews;

    // Clear errors, through the shared job helper. A completed job's own
    // warnings (cr5.jw) are raised once by ANAS.runJob; this door does not
    // repeat them — onComplete here runs after the operator dismisses them.
    function clearPoolErrors(win, node, grid, poolName) {
        ANAS.runJob({
            node: node,
            method: 'post',
            path: '/pools/' + encodeURIComponent(poolName) + '/clear',
            view: win,
            what: ANAS.t('Clear errors'),
            failTitle: 'Clear errors failed',
            onComplete: function (job) {
                var result = job && job.result;
                var n = (result && isArray(result.cleared))
                    ? result.cleared.length : 0;
                ANAS.toast(clearedSentence(n, poolName));
                refreshViews(node, grid, poolName);
            },
            onFailed: function () {
                refreshViews(node, grid, poolName);
            },
        });
    }

    // Whether a mountpoint value is a real directory path the pool can move
    // (the mounted-pool flow — story 3.27). ZFS legacy/none, an empty value, or
    // an unmounted device path are out of scope, so Change mount stays disabled.
    function isMovableMountpoint(mp) {
        if (!mp) {
            return false;
        }
        if (mp === 'legacy' || mp === 'none' || mp === '-') {
            return false;
        }
        return mp.charAt(0) === '/' && mp.indexOf('/dev/') !== 0;
    }

    // Change the pool's mountpoint (story 3.27 — mirrors the AHR flow). Prompt
    // prefilled with the current path; the daemon validates (reserved paths,
    // collisions, PVE hands-off) and confirm-gates the ZFS-native remount.
    function changeMountpoint(win, node, poolName, current) {
        ANAS.changeMountpointFlow({
            node: node,
            resourcePath: '/pools/' + encodeURIComponent(poolName),
            label: poolName,
            current: current || '',
            view: win,
            onDone: function () {
                if (win && !win.destroyed && !win.destroying && win._reload) {
                    win._reload();
                }
                var grid = Ext.ComponentQuery.query('#poolsGrid')[0];
                if (grid) {
                    loadPools(grid, node);
                }
            },
        });
    }

    function showPoolDetail(node, poolName) {
        var win;
        try {
            win = Ext.create('Ext.window.Window', {
                cls: 'anas-view-pool-detail',
                // A window title is HTML; the name is data (cr3 L8).
                title: ANAS.t('Pool') + ': ' + ANAS.enc(poolName),
                modal: true,
                width: 820,
                height: 640,
                resizable: true,
                layout: 'fit',
                tbar: ANAS.tbar([
                    {
                        text: ANAS.t('Reload'),
                        iconCls: 'fa fa-refresh',
                        handler: function () {
                            loadDetail();
                        },
                    },
                    {
                        // cr5.zv: resets the leaf counters and brings a FAULTED
                        // leaf back. Works on every pool (operator ruling) — not
                        // behind the PVE hands-off rule. Offered only when the
                        // detail shows something to clear (canClearErrors).
                        text: ANAS.t('Clear errors'),
                        itemId: 'clearErrors',
                        cls: 'anas-btn-pool-clear-errors',
                        iconCls: 'fa fa-undo',
                        disabled: true,
                        handler: function () {
                            var d = win._poolDetail;
                            if (!d || !canClearErrors(d)) {
                                return;
                            }
                            try {
                                clearPoolErrors(win, node, visiblePoolsGrid(), poolName);
                            } catch (eClear) {
                                ANAS.warn('clear errors failed: ' + ANAS.errText(eClear));
                            }
                        },
                    },
                    {
                        // story 3.27: confirm-gated mountpoint change. Enabled
                        // only for an ANAS-managed, movably-mounted pool once the
                        // detail loads (PVE-managed pools stay hands-off — 3.25).
                        text: ANAS.t('Change mount…'),
                        itemId: 'changeMount',
                        cls: 'anas-btn-pool-remount',
                        iconCls: 'fa fa-folder-open-o',
                        disabled: true,
                        handler: function () {
                            var d = win._poolDetail;
                            if (d && poolUnmanaged(d)) {
                                ANAS.alertMsg('Not managed by ANAS', unmanagedMessage(poolUnmanaged(d)));
                                return;
                            }
                            if (d) {
                                changeMountpoint(win, node, poolName, d.mountpoint);
                            }
                        },
                    },
                ]),
                items: [{
                    xtype: 'panel',
                    itemId: 'content',
                    border: false,
                    scrollable: true,
                    layout: { type: 'vbox', align: 'stretch' },
                }],
            });
        } catch (e) {
            ANAS.warn('pool detail window failed: ' + ANAS.errText(e));
            return;
        }

        function loadDetail() {
            if (win.destroyed || win.destroying) {
                return;
            }
            try {
                win.setLoading(true);
            } catch (e) {
                // non-fatal
            }
            ANAS.api.get(node, '/pools/' + encodeURIComponent(poolName)).then(function (res) {
                if (win.destroyed || win.destroying) {
                    return;
                }
                win.setLoading(false);
                var d = res && res.data;
                renderDetail(win, d);
                // story 3.27: gate Change mount. Enabled only for an ANAS-managed
                // pool (3.25 hands-off otherwise) whose root is movably mounted.
                win._poolDetail = d;
                try {
                    var mbtn = win.down('#changeMount');
                    if (mbtn) {
                        // cr3 daemon contract: a not-managed pool's detail is
                        // read-only — no action, its sentence as the reason.
                        var um = d ? poolUnmanaged(d) : null;
                        var canMove = !!d && !um && !isPveManaged(d)
                            && isMovableMountpoint(d.mountpoint);
                        mbtn.setDisabled(!canMove);
                        mbtn.setTooltip(um
                            ? ANAS.enc(unmanagedMessage(um))
                            : ((d && isPveManaged(d))
                                ? ANAS.t('Disabled — PVE manages this pool')
                                : (canMove ? '' : ANAS.t('The pool root is not mounted at a movable path'))));
                    }
                } catch (eg) {
                    // non-fatal — the button simply stays disabled
                }
                // cr5.zv: Clear errors follows the loaded detail, not pool
                // ownership. A not-managed detail offers no verb (cr3), so its
                // sentence is the tooltip; otherwise the rule is the counters.
                try {
                    var cbtn = win.down('#clearErrors');
                    if (cbtn) {
                        var umClear = d ? poolUnmanaged(d) : null;
                        var canClear = !!d && canClearErrors(d);
                        cbtn.setDisabled(!canClear);
                        cbtn.setTooltip(umClear
                            ? ANAS.enc(unmanagedMessage(umClear))
                            : (canClear ? '' : ANAS.t('No error counters to clear.')));
                    }
                } catch (ec) {
                    // non-fatal — the button simply stays disabled
                }
            }, function (err) {
                if (win.destroyed || win.destroying) {
                    return;
                }
                win.setLoading(false);
                ANAS.warn('pool detail load failed: ' + ANAS.errText(err));
                // The detail behind the verbs is gone with the failed read:
                // Clear errors must not act on a stale one (cr5.zv).
                win._poolDetail = null;
                try {
                    var cbtnFail = win.down('#clearErrors');
                    if (cbtnFail) {
                        cbtnFail.setDisabled(true);
                        cbtnFail.setTooltip(ANAS.t('No error counters to clear.'));
                    }
                } catch (eCf) {
                    // non-fatal — the button simply stays disabled
                }
                var content = win.down('#content');
                if (content) {
                    content.removeAll();
                    content.add(ANAS.errorPanel(
                        ANAS.t('Failed to load pool detail') + ': ' + ANAS.errText(err)));
                }
            });
        }

        // Expose the loader so the mountpoint-change flow can refresh the window.
        win._reload = loadDetail;
        // …and hold it for the grid's own actions (story vdevs.2): a topology
        // mutation run from the toolbar must refresh the detail behind it, not
        // just the grid. One window at a time — the detail is modal.
        win._poolName = poolName;
        openDetailWin = win;

        win.show();
        loadDetail();
    }

    // The pool-detail window currently open, if any.
    var openDetailWin = null;

    /**
     * Reload the open pool-detail window when it shows `poolName` (story
     * vdevs.2). No window, a closed one, or a different pool — nothing happens.
     */
    ANAS.pools.reloadDetail = function (poolName) {
        var win = openDetailWin;
        if (!win || win.destroyed || win.destroying || typeof win._reload !== 'function') {
            return;
        }
        if (poolName && win._poolName !== poolName) {
            return;
        }
        win._reload();
    };

    // ---- Add Vdevs action (stories 3.21 / 3.22 / 3.23) ---------------------
    //
    // Pool expansion is the Pool Composer's job (expand mode): stage new
    // Log/Cache/Spare/special/dedup/data vdevs against the selected pool and
    // commit each via POST /pools/:name/vdevs with the right role — the ONE
    // add-vdev path. Keeps the .anas-btn-addvdev test hook so toolbar specs
    // resolve.
    // PVE-managed pools must not be expandable → itemId is in PVE_HANDS_OFF.
    ANAS.pools.registerAction({
        itemId: 'addVdevs',
        text: 'Add Vdevs',
        cls: 'anas-btn-addvdev anas-btn-addvdevs',
        iconCls: 'fa fa-plus-square',
        needsSelection: true,
        disableWhileScanning: false,
        handler: function (node, grid, poolName) {
            try {
                if (poolName && ANAS.composer && typeof ANAS.composer.open === 'function') {
                    ANAS.composer.open({
                        node: node,
                        grid: grid,
                        mode: 'expand',
                        poolName: poolName,
                    });
                    return;
                }
                ANAS.alertMsg('Add Vdevs', ANAS.t('The Pool Composer is unavailable.'));
            } catch (e) {
                ANAS.warn('add-vdevs (composer expand) failed: ' + ANAS.errText(e));
            }
        },
    });

    // ---- View registration -------------------------------------------------

    ANAS.views.pools = {
        itemId: 'anas-pools',
        text: ANAS.t('Pools'),
        iconCls: 'fa fa-th-large',
        factory: function (node) {
            try {
                return poolsGrid(node);
            } catch (e) {
                ANAS.warn('pools view failed: ' + ANAS.errText(e));
                return ANAS.errorPanel(ANAS.errText(e));
            }
        },
    };
})();
