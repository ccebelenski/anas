/*
 * ANAS — Mounts view (Epic 18: story 18.3 + the UI half of 18.5 + the common
 * CIFS/NFS option tier & human-readable mode display of 18.8).
 *
 * A native ExtJS grid over the mount inventory plus a bottom detail area, and an
 * Add / Edit Remote Share wizard (NFS / CIFS) with a preflight Test, tiered
 * options, CIFS credentials, and a client-side fstab-line preview.
 *
 * Pure management (DESIGN "Mounts"): ANAS writes fstab (surgical round-trip) and
 * calls mount/umount; the kernel + mount.nfs/mount.cifs + systemd's fstab
 * generator do the work. configured = the fstab line, actual = findmnt, health =
 * a guarded probe. PVE-owned mounts (read-only storage.cfg parse) appear tagged
 * hands-off and reject mutations — same pattern as PVE-managed pools in 30-pools.
 *
 * The grid carries two derived facets in columns of their own (operator review
 * 2026-08-19): "Managed by" — who owns the mount (PVE / AHR / ANAS / LOCAL), the
 * same classification that gates the hands-off buttons — and "Persist", which
 * names the MECHANISM that brings the mount back (fstab / zfs / storage.cfg),
 * leaving "session" to mean what it says: nothing does.
 *
 * ---------------------------------------------------------------------------
 * DAEMON CONTRACT — the field names this view assumes beyond DESIGN.md's
 * endpoint table. Every read is defensive: aliases tolerated, absent fields
 * degrade to a muted dash.
 *
 *   GET /v1/mounts → { data: Mount[] }, each Mount:
 *     mountpoint  (string, identity)   source (string: 'srv:/exp' | '//srv/shr'
 *     | '/dev/..' | 'UUID=..')         type (string fstype; `fstype` accepted as
 *     an alias)                        state ('ok'|'stale'|'unreachable'|
 *     'unmounted'|'armed')             persistent (bool — has an fstab entry;
 *     `inFstab` accepted)              pveManaged (bool; OR a non-empty
 *     `pveStorages[]` like pools)      remote (bool; derived from type if absent)
 *     size, used (bytes; capacity bar) automount (bool)
 *
 *   GET /v1/mounts/:mountpoint → { data: MountDetail } (mountpoint URL-encoded):
 *     fstabLine (string, verbatim; `fstab` alias)   configuredOptions (string;
 *     `optionsConfigured` alias)                    effectiveOptions (string;
 *     `optionsEffective` alias)                     unit { name, activeState,
 *     subState, loadState, result } (`unitState` alias)   health { state, detail }
 *     (or top-level healthDetail)     capacity { size, used, available, percent }
 *     (or top-level size/used/available/capacity)   credentials { username,
 *     domain, set } (`credentialsSet` bool alias)   automount (bool),
 *     idleTimeout (number)            plus the Mount fields above.
 *
 *   POST /v1/mounts/test → { data: { verdict, detail } }
 *     verdict ('ok'|'unreachable'|'auth-failed'|'not-found'|'protocol-mismatch'|
 *     'invalid'; `stage` accepted as an alias; an empty server or CIFS share is
 *     refused up front — 400 + a guiding sentence, never a probe)   body:
 *     { type, server, remotePath, credentials?, options? }
 *
 *   POST /v1/mounts → 202 { job }   body (create):
 *     { type:'nfs'|'cifs', server, remotePath, mountpoint, persistent,
 *       automount, options:{ ro, noatime, nosuid, nodev, noexec, netdev,
 *         idleTimeout,                                        (common tier)
 *         vers, hard, timeo, retrans, rsize, wsize, proto, sec, noac,
 *         nconnect, bg, lookupcache, actimeo,                 (NFS tier)
 *         domain, uid, gid, fileMode, dirMode, cache, mfsymlinks, forceuid,
 *         forcegid, noserverino, nobrl, sec, iocharset },     (CIFS tier)
 *       extraOptions (free-text passthrough),
 *       credentials:{ username, password, domain } }         (CIFS; write-only)
 *     CIFS credentials are OPTIONAL: both fields blank sends no credentials
 *     block (a GUEST mount — the daemon writes `guest`); exactly one filled is
 *     refused by the dialog (a half-typed pair the schema would reject); a
 *     stored set on an edit is kept unless a new password is typed.
 *     nofail is FORCED by the daemon (default mode) — the UI shows it locked-on
 *     and does NOT send it as a choice.
 *     THE CLEAR CONTRACT (#34): every value-bearing option travels on EVERY
 *     save — its value when the field is filled, `null` when it is blank. `null`
 *     REMOVES the option from the entry; an omitted field would only ever mean
 *     "keep", which is why a blanked field used to come back on the next load.
 *   PUT /v1/mounts/:mountpoint → 202 { job }   same body minus `persistent`
 *     (create-time only — the PUT does not act on it) and minus `credentials`
 *     unless the operator typed a new password ("unchanged" otherwise). The
 *     server/export path are IDENTITY on an edit — the schema carries neither,
 *     so the dialog shows both read-only and tests the stored spec (#38).
 *   DELETE /v1/mounts/:mountpoint → 202/409   (unmount + drop fstab; busy → 409
 *     with confirm code + holding-process warnings). Optional
 *     ?removeMountpointDir=true also removes the mountpoint DIRECTORY — rmdir
 *     semantics only (empty, never recursive); a directory that stayed comes
 *     back in the completed job's result.warnings, never as a failure.
 *
 *   The pure mount/unmount toggle that does NOT touch fstab uses the pools
 *   action-subresource idiom:
 *     POST /v1/mounts/:mountpoint/state  body { action:'mount'|'unmount' } → 202
 *     (unmount busy → 409 + holding processes).
 * ---------------------------------------------------------------------------
 *
 * Test hooks: view 'anas-view anas-view-mounts'; grid 'anas-grid-mounts'; detail
 * 'anas-mount-detail'; toolbar 'anas-btn-mount-refresh' / 'anas-btn-mount-add' /
 * 'anas-btn-mount-toggle' / 'anas-btn-mount-edit' / 'anas-btn-mount-remove';
 * Managed-by column cells 'anas-mount-managed-by' + the per-owner class
 * 'anas-mount-pve-badge' / 'anas-mount-ahr-badge' / 'anas-mount-anas-badge' /
 * 'anas-mount-local-badge'; Persist cells 'anas-mount-persist' +
 * 'anas-mount-persist-<mechanism>'; wizard window 'anas-win-mount-edit' with test
 * area 'anas-mount-test', preview 'anas-mount-preview', save 'anas-btn-mount-save'.
 *
 * Plain ES5 to match PVE's compiled ExtJS bundle — no build step, no deps.
 * Fail-open everywhere: a broken view renders an error panel, never breaks PVE.
 */
(function () {
    'use strict';

    if (typeof window === 'undefined' || !window.ANAS || !window.ANAS.views) {
        return;
    }

    var ANAS = window.ANAS;

    // Reload cadence while the view is visible — matches the replication view.
    var POLL_MS = 10000;

    // A mountpoint is an absolute path; keep it strict but permissive of the
    // usual characters. Used to validate the wizard's mountpoint field.
    var MP_RE = /^\/[^\0]*$/;

    function t(str) {
        return ANAS.t ? ANAS.t(str) : str;
    }

    function enc(s) {
        return ANAS.enc(s);
    }

    // D-35: the default ExtJS BoundList renders a row's displayField as RAW
    // HTML (proven in a browser on PVE 9.2, ExtJS 7.0 — the fact recorded in
    // 68-backup.js and 75-iscsi.js), so a combo whose rows carry node text —
    // here the /identity account and group names behind the CIFS Owner and
    // Group pickers — renders its list through this encoded template, as the
    // shares, users and cloud panels do. A fresh object per combo: ExtJS
    // merges listConfig into the list it makes.
    function encodedList() {
        return {
            tpl: '<tpl for="."><div class="x-boundlist-item">{label:htmlEncode}</div></tpl>'
        };
    }

    function fmtBytes(v) {
        try {
            return ANAS.formatBytes(v);
        } catch (e) {
            return '' + v;
        }
    }

    // The daemon keys a mount by its URL-encoded mountpoint (a single path
    // segment — slashes become %2F). Mirrors the DESIGN "URL-encoded mountpoint".
    function encMp(mountpoint) {
        return encodeURIComponent('' + (mountpoint == null ? '' : mountpoint));
    }

    // Value of a form field by itemId selector; undefined on any failure.
    function valOf(win, sel) {
        try {
            var f = win.down(sel);
            return f ? f.getValue() : undefined;
        } catch (e) {
            return undefined;
        }
    }

    // Access radio → boolean, for the preview and the submit alike. The
    // radiogroup is the only source of truth: a hidden-field mirror is a
    // Text-class field, so a mirrored boolean comes back as the truthy string
    // 'false' and every save reads read-only (issue #26). Compare strings.
    function roOf(win) {
        try {
            var g = win.down('#roGroup');
            var v = g && g.getValue();
            return !!(v && v.roMode === 'ro');
        } catch (e) {
            return false;
        }
    }

    // ---- The clear contract (issue #34) ------------------------------------
    //
    // Every VALUE-BEARING option travels on every save: its value when the field
    // is filled, and null when the field is BLANK. null tells the daemon to
    // REMOVE the option from the fstab entry. Omitting a blank field (what this
    // dialog used to do) is indistinguishable from not touching it, so an option
    // could be set but never unset — blank the field, save, and it came back.
    //
    // Pure checkboxes need no null: false already renders as "no token".

    // A blank text field → null; otherwise the trimmed string.
    function textOrNull(win, sel) {
        var v = valOf(win, sel);
        v = ('' + (v === undefined || v === null ? '' : v)).trim();
        return v === '' ? null : v;
    }

    // A combobox with nothing chosen → null; otherwise the chosen value.
    function pickOrNull(win, sel) {
        var v = valOf(win, sel);
        return (v === undefined || v === null || v === '') ? null : v;
    }

    // A numeric field → an integer, or null when blank / unparseable. `positive`
    // mirrors the schema's own floor (`.positive()` vs `.nonnegative()`), so a
    // value the daemon would reject leaves as a clear instead of a 400.
    function numOrNull(win, sel, positive) {
        var n = parseInt(valOf(win, sel), 10);
        if (isNaN(n) || n < 0 || (positive && n < 1)) {
            return null;
        }
        return n;
    }

    // ---- Field aliasing (defensive: tolerate absent / renamed fields) -------

    function first() {
        for (var i = 0; i < arguments.length; i++) {
            var v = arguments[i];
            if (v !== undefined && v !== null && v !== '') {
                return v;
            }
        }
        return undefined;
    }

    function isArray(v) {
        try {
            return Object.prototype.toString.call(v) === '[object Array]';
        } catch (e) {
            return false;
        }
    }

    // One field getter for both shapes we classify: an Ext record (grid renderer,
    // selection) and a plain row object (store normalisation, before the record
    // exists). Every classifier below reads through this — one accessor, no
    // copies to diverge.
    function getf(rec, key) {
        try {
            if (rec && typeof rec.get === 'function') {
                return rec.get(key);
            }
            return rec ? rec[key] : undefined;
        } catch (e) {
            return undefined;
        }
    }

    // A mount row is PVE-managed when pveManaged is true OR (pools precedent) a
    // non-empty pveStorages[] is present. Fail-open: anything we cannot classify
    // stays ANAS-managed so we never wrongly block a real ANAS mount.
    function isPveManaged(rec) {
        if (getf(rec, 'pveManaged') === true) {
            return true;
        }
        var ps = getf(rec, 'pveStorages');
        return !!(isArray(ps) && ps.length);
    }

    // A mount row is AHR-managed (ANAS Hybrid RAID pool persistence) when the
    // daemon flags ahrManaged — derived from the mdadm.conf ARRAY pins, matched
    // on the LV spec. Hands-off here (same 30-pools pattern as PVE): the pool is
    // managed from the Hybrid RAID view, never the Mounts feature.
    function isAhrManaged(rec) {
        return getf(rec, 'ahrManaged') === true;
    }

    // Remote vs local — prefer an explicit flag, else derive from the fstype.
    function isRemoteType(type) {
        var s = ('' + (type || '')).toLowerCase();
        return s.indexOf('nfs') === 0 || s === 'cifs' || s === 'smb'
            || s === 'smbfs' || s === 'smb3';
    }

    function isRemoteRec(rec) {
        var r = getf(rec, 'remote');
        if (r === true || r === false) {
            return r;
        }
        return isRemoteType(getf(rec, 'type'));
    }

    // ---- Ownership (the "Managed by" facet) --------------------------------
    //
    // Who owns this mount — the single classification behind the Managed-by
    // column, the hands-off action gating and the row styling. Precedence
    // matches updateButtons: PVE first (storage.cfg is authoritative), then AHR
    // pool persistence, then ANAS's own remote shares, then plain local storage.
    var OWNER_SPEC = {
        pve: {
            label: 'PVE', cls: 'anas-mount-pve-badge',
            title: 'Managed by PVE (storage.cfg) — view only',
        },
        ahr: {
            label: 'AHR', cls: 'anas-mount-ahr-badge',
            title: 'ANAS Hybrid RAID pool — manage it from the Hybrid RAID view',
        },
        anas: {
            label: 'ANAS', cls: 'anas-mount-anas-badge',
            title: 'Remote NFS/CIFS mount managed by ANAS',
        },
        local: {
            label: 'LOCAL', cls: 'anas-mount-local-badge',
            title: 'Local filesystem — managed under Pools (ZFS), not the Mounts feature',
        },
        // cr3.mounts follow-up (4): PVE's storage.cfg could not be read, so
        // whether PVE owns the mount is unknown — never shown as ANAS's.
        unknown: {
            label: 'UNKNOWN', cls: 'anas-mount-unknown-badge',
            title: 'ANAS could not read PVE\'s storage configuration (storage.cfg), so whether PVE owns this mount is unknown — view only until it can be read',
        },
    };

    // PVE ownership unknown (the daemon could not read storage.cfg; additive —
    // absent on an older daemon and on a read that worked).
    function isPveUnknown(rec) {
        return getf(rec, 'pveOwnershipUnknown') === true;
    }

    function ownerOf(rec) {
        if (isPveManaged(rec)) {
            return 'pve';
        }
        if (isAhrManaged(rec)) {
            return 'ahr';
        }
        if (isPveUnknown(rec)) {
            return 'unknown';
        }
        return isRemoteRec(rec) ? 'anas' : 'local';
    }

    // ---- Small pill / badge builders (mount-state vocabulary) --------------

    // A coloured state pill. Mount states are NOT ZFS states, so gfx.statePill
    // does not apply — build a local pill keyed to the four (+armed) verdicts.
    var STATE_SPEC = {
        ok: { color: 'var(--anas-ok,#1f9c56)', label: 'OK',
            title: 'Mounted and answering.' },
        stale: { color: 'var(--anas-warn,#b06a12)', label: 'Stale',
            title: 'Stale file handle — the server changed the object under an open handle.' },
        unreachable: { color: 'var(--anas-danger,#c23b2c)', label: 'Unreachable',
            title: 'The server is not answering (network gone or server down).' },
        unmounted: { color: 'var(--anas-muted,gray)', label: 'Not mounted',
            title: 'Configured but not present in the mount table.' },
        armed: { color: 'var(--anas-accent,#3468c0)', label: 'Automount (armed)',
            title: 'An automount placeholder — mounts on first access. Not an error.' },
        // cr3.mounts INVENTED-STATE-M10: a state ANAS could not read — the
        // kernel mount table, or the guarded health probe, gave no answer.
        // Never drawn as "Not mounted".
        unknown: { color: 'var(--anas-warn,#b06a12)', label: 'Unknown',
            title: 'ANAS could not read this mount\'s state (the kernel mount table or the health probe did not answer) — it may or may not be mounted.' },
        disabled: { color: 'var(--anas-muted,gray)', label: 'Disabled',
            title: 'Deliberately disabled — the fstab line is kept, marked noauto,x-anas.disabled (an automount line is parked too). Enable removes the marker; the mount returns at the next boot or via Mount.' },
    };

    function statePill(state) {
        var key = ('' + (state || '')).toLowerCase();
        var spec = STATE_SPEC[key];
        if (!spec) {
            if (!key) {
                return '<span style="color:gray;">&mdash;</span>';
            }
            spec = { color: 'var(--anas-muted,gray)', label: state, title: '' };
        }
        return '<span class="anas-mount-state anas-mount-state-' + enc(key) + '" title="'
            + enc(t(spec.title)) + '" style="display:inline-block;padding:1px 9px;'
            + 'border-radius:9px;font-size:0.85em;color:' + spec.color + ';'
            + 'background:color-mix(in srgb,' + spec.color + ' 15%,transparent);">'
            + enc(t(spec.label)) + '</span>';
    }

    // `flush` drops the leading margin — a badge that stands alone in its own
    // column has nothing to sit beside.
    function tagBadge(text, color, title, flush) {
        return '<span class="anas-mount-tag" title="' + enc(title || '') + '"'
            + ' style="display:inline-block;padding:0 7px;border-radius:8px;'
            + (flush ? '' : 'margin-left:5px;')
            + 'font-size:0.8em;color:#fff;background:' + color + ';">' + enc(text) + '</span>';
    }

    // A muted pill for the Persist column — same shape as the state pills, one
    // colour per persistence mechanism.
    function mechPill(key, label, color, title) {
        return '<span class="anas-mount-persist anas-mount-persist-' + enc(key)
            + '" title="' + enc(title) + '"'
            + ' style="display:inline-block;padding:1px 8px;border-radius:9px;font-size:0.82em;'
            + 'color:' + color + ';'
            + 'background:color-mix(in srgb,' + color + ' 15%,transparent);">'
            + enc(t(label)) + '</span>';
    }

    // ---- Renderers ---------------------------------------------------------

    // The mountpoint is a plain identifier — never truncated, never decorated.
    // Ownership rides the Managed-by column (operator review 2026-08-19: tags
    // belong in a column of their own, not stapled to a value).
    function renderMountpoint(v, meta, rec) {
        var mp = '' + (v == null ? '' : v);
        if (!mp) {
            return '<span style="color:gray;">&mdash;</span>';
        }
        var html = '<span title="' + enc(mp) + '">' + enc(mp) + '</span>';
        // Row warnings the daemon sends (cr4.conf D-21: a mountpoint on more
        // than one fstab line no verb may touch). One tag, the sentence in its
        // tooltip — the row-badge shape this file already uses.
        var warnings = getf(rec, 'warnings');
        if (isArray(warnings) && warnings.length) {
            html += ' ' + tagBadge(t('warning'), 'var(--anas-warn,#b06a12)', warnings.join(' '), false);
        }
        return html;
    }

    // The ownership badge, alone in its column. PVE / AHR / LOCAL keep the gfx
    // hands-off badge they carried on the Mountpoint cell; the ANAS-managed
    // remote share keeps the colour of the old Type-column "remote" pill, so the
    // visual language survives the move.
    function renderManagedBy(v, meta, rec) {
        var owner = Object.prototype.hasOwnProperty.call(OWNER_SPEC, '' + v)
            ? ('' + v) : ownerOf(rec);
        var spec = OWNER_SPEC[owner] || OWNER_SPEC.local;
        var tip = t(spec.title);
        if (owner === 'anas') {
            return '<span class="anas-mount-managed-by ' + spec.cls + '">'
                + tagBadge(t(spec.label), 'var(--anas-series-2,#7a3fb0)', tip, true) + '</span>';
        }
        var badge = '';
        try {
            if (ANAS.gfx && typeof ANAS.gfx.badge === 'function') {
                badge = ANAS.gfx.badge(spec.label, { title: tip }) || '';
            }
        } catch (eB) {
            badge = '';
        }
        if (!badge) {
            badge = '<span class="anas-gfx-badge" title="' + enc(tip) + '">'
                + enc(spec.label) + '</span>';
        }
        return '<span class="anas-mount-managed-by ' + spec.cls + '" title="' + enc(tip) + '">'
            + badge + '</span>';
    }

    function renderSource(v, meta, rec) {
        var src = '' + (v == null ? '' : v);
        if (!src) {
            return '<span style="color:gray;">&mdash;</span>';
        }
        // Never truncate an identifier — show it whole, monospace, with a tooltip.
        return '<span title="' + enc(src) + '" style="font-family:monospace;font-size:0.92em;">'
            + enc(src) + '</span>';
    }

    function renderType(v, meta, rec) {
        var type = '' + (v == null ? '' : v);
        if (!type) {
            return '<span style="color:gray;">&mdash;</span>';
        }
        // Plain value — the remote/ANAS facet lives in the Managed-by column.
        return '<span class="anas-mount-type">' + enc(type) + '</span>';
    }

    function renderState(v, meta, rec) {
        return statePill(v);
    }

    // Capacity → a fullness-coloured gfx bar with a labelled used/total tooltip
    // (numbers get labeled context). Muted dash when size is unknown (remote,
    // unmounted, or a dead server — no synchronous stat here).
    function renderCapacity(v, meta, rec) {
        var size = Number(rec.get('size'));
        var used = Number(rec.get('used'));
        if (isNaN(size) || size <= 0 || isNaN(used) || used < 0) {
            return '<span style="color:gray;" title="'
                + enc(t('Capacity is unknown until the mount answers')) + '">&mdash;</span>';
        }
        var frac = used / size;
        var label = fmtBytes(used) + ' / ' + fmtBytes(size);
        try {
            if (ANAS.gfx && typeof ANAS.gfx.bar === 'function') {
                var html = ANAS.gfx.bar(frac, { title: label });
                if (html) {
                    return '<span title="' + enc(label) + '">' + html + '</span>';
                }
            }
        } catch (e) {
            // fall through to text
        }
        return '<span title="' + enc(label) + '">' + enc(label) + '</span>';
    }

    // Persist names the MECHANISM that brings this mount back, not merely
    // "fstab or not" (operator review 2026-08-19: a ZFS pool, a cephfs and a PVE
    // storage mount are not "session" mounts — calling them that is false).
    // Precedence: an fstab entry wins; then ZFS's own mountpoint property; then
    // PVE's storage.cfg; only a mount with NO owner at all is a session mount.
    // Derived entirely from facts the row already carries.
    function persistMechanism(rec) {
        var persisted = first(getf(rec, 'persistent'), getf(rec, 'inFstab'));
        if (persisted === true) {
            return 'fstab';
        }
        if (('' + (getf(rec, 'type') || '')).toLowerCase() === 'zfs') {
            return 'zfs';
        }
        if (isPveManaged(rec)) {
            return 'storage.cfg';
        }
        return persisted === false ? 'session' : '';
    }

    var PERSIST_SPEC = {
        'fstab': {
            key: 'fstab', color: 'var(--anas-ok,#1f9c56)',
            title: 'Persisted — has an /etc/fstab entry',
        },
        'zfs': {
            key: 'zfs', color: 'var(--anas-series-3,#147d68)',
            title: 'Mounted by ZFS on pool import (mountpoint property) — no fstab entry needed',
        },
        'storage.cfg': {
            key: 'storagecfg', color: 'var(--anas-series-5,#2f6f8f)',
            title: 'Mounted by PVE from storage.cfg',
        },
        'session': {
            key: 'session', color: 'var(--anas-muted,gray)',
            title: 'Mounted now only — nothing brings this mount back after a reboot',
        },
    };

    function renderPersisted(v, meta, rec) {
        var mech = persistMechanism(rec);
        var spec = PERSIST_SPEC[mech];
        if (!spec) {
            return '<span style="color:gray;">&mdash;</span>';
        }
        return mechPill(spec.key, mech, spec.color, t(spec.title));
    }

    // ---- Grid load / reload ------------------------------------------------

    function mountsGridOf(view) {
        try {
            return view ? view.down('#mountsGrid') : null;
        } catch (e) {
            return null;
        }
    }

    function selectedMount(grid) {
        var sel = grid ? grid.getSelection() : [];
        return (sel && sel.length) ? sel[0] : null;
    }

    // Normalise a raw mount object into a grid record (tolerate `fstype` alias).
    function mountRow(m) {
        m = m || {};
        var row = {
            mountpoint: m.mountpoint,
            source: m.source,
            type: first(m.type, m.fstype) || '',
            state: m.state || '',
            persistent: (m.persistent !== undefined ? m.persistent : m.inFstab),
            pveManaged: m.pveManaged === true
                || !!(isArray(m.pveStorages) && m.pveStorages.length),
            pveStorages: m.pveStorages,
            ahrManaged: m.ahrManaged === true,
            remote: (m.remote !== undefined ? m.remote : undefined),
            size: m.size,
            used: m.used,
            automount: !!m.automount,
            // Story iscsi.6: the holding iSCSI LUN, carried through verbatim.
            // Absent on an old daemon ⇒ undefined ⇒ nothing is gated.
            heldByLun: m.heldByLun,
            // cr3.mounts M10: the mount table could not be read (additive;
            // absent on an old daemon, and on a read that worked).
            tableUnreadable: m.tableUnreadable === true,
            pveOwnershipUnknown: m.pveOwnershipUnknown === true,
            disabled: m.disabled === true,
            // cr4.conf D-21: carried verbatim for the Mountpoint cell.
            warnings: m.warnings,
            raw: m,
        };
        // Materialise the ownership facet so the Managed-by column has a real
        // dataIndex to sort on (the renderer re-derives it defensively anyway).
        row.managedBy = ownerOf(row);
        return row;
    }

    // `quiet` skips the grid loading mask — the timed poll refreshes in place
    // with no visible flash; initial render and manual Reload keep the mask.
    function loadMounts(view, node, quiet) {
        var grid = mountsGridOf(view);
        if (!grid || grid.destroyed || grid.destroying) {
            return;
        }
        if (!quiet) {
            try {
                grid.setLoading(true);
            } catch (e) {
                // non-fatal
            }
        }
        // Remember the selected mountpoint so a poll refresh keeps the selection.
        var priorSel = selectedMount(grid);
        var priorMp = priorSel ? priorSel.get('mountpoint') : null;

        ANAS.api.get(node, '/mounts').then(function (res) {
            if (grid.destroyed || grid.destroying) {
                return;
            }
            if (!quiet) {
                try {
                    grid.setLoading(false);
                } catch (e) {
                    // non-fatal
                }
            }
            var list = (res && res.data) || [];
            // cr3.mounts follow-up (3): the daemon could not read the kernel
            // mount table — the list may be short (a mount not in fstab cannot
            // be listed) and nothing in it is known mounted or not. Said above
            // the grid, never left to read as "No mounts found".
            setTableNotice(grid, !!(res && res.tableUnreadable));
            // ahr.ro: mdadm.conf could not be read — the rows show what they
            // can and the list says once why Hybrid RAID is read-only here.
            setAhrConfNotice(grid, res && res.ahrConfUnreadable);
            var rows = [];
            for (var i = 0; i < list.length; i++) {
                rows.push(mountRow(list[i]));
            }
            // loadData clears the store, which fires selectionchange with an
            // EMPTY selection — guard so that transient doesn't blank the
            // detail panel; the re-select below (suppressed) can't refire it.
            grid.anasReloading = true;
            try {
                grid.getStore().loadData(rows);
            } catch (e2) {
                ANAS.warn('mounts grid load failed: ' + ANAS.errText(e2));
            }
            // Re-select the prior row by mountpoint. Restored → refresh the
            // detail QUIETLY (no spinner swap, no flicker) so it tracks state;
            // row gone (deleted elsewhere) → clear the detail for real.
            var restored = false;
            if (priorMp) {
                try {
                    var store = grid.getStore();
                    var idx = store.findExact('mountpoint', priorMp);
                    if (idx >= 0) {
                        grid.getSelectionModel().select(idx, false, true);
                        restored = true;
                    }
                } catch (eSel) {
                    // non-fatal
                }
            }
            grid.anasReloading = false;
            if (priorMp) {
                loadMountDetail(view, node, restored ? priorMp : null, true);
            }
            updateButtons(grid);
        }, function (err) {
            if (grid.destroyed || grid.destroying) {
                return;
            }
            grid.anasReloading = false;
            if (!quiet) {
                try {
                    grid.setLoading(false);
                } catch (e) {
                    // non-fatal
                }
            }
            ANAS.warn('mounts load failed: ' + ANAS.errText(err));
        });
    }

    ANAS.mounts = ANAS.mounts || {};
    ANAS.mounts.reload = loadMounts;
    ANAS.mounts.ahrConfNotice = ahrConfNoticeHtml;

    // Show or hide the "mount table could not be read" notice docked above the
    // grid (cr3.mounts follow-up (3)).
    function setTableNotice(grid, unreadable) {
        try {
            var notice = grid.down('#mountsTableNotice');
            if (notice) {
                notice.setHidden(!unreadable);
            }
        } catch (e) {
            // non-fatal
        }
    }

    // ahr.ro: the notice for an mdadm.conf that exists but cannot be read —
    // Hybrid RAID pools cannot be told from other mounts, so mount changes
    // are refused until it can be read. Empty when there is nothing to say
    // (the field is absent); one t('...') call per fixed fragment, every value
    // from the daemon encoded (the smbOtherConfigNotice pattern).
    function ahrConfNoticeHtml(info) {
        if (!info || !info.path) {
            return '';
        }
        return '<span style="color:var(--anas-warn,#b06a12);">'
            + '<i class="fa fa-exclamation-triangle" style="margin-right:5px;"></i>'
            + enc(t('mdadm.conf cannot be read')) + ' ('
            + enc(info.path) + ': ' + enc(info.reason) + '). '
            + enc(t('Hybrid RAID pools cannot be told from other mounts, so mount changes are refused until it can be read.'))
            + '</span>';
    }

    // Shown on every load that carries the field and hidden on the next one
    // without it (a stale notice after the file became readable is a defect).
    function setAhrConfNotice(grid, info) {
        try {
            var notice = grid.down('#mountsAhrConfNotice');
            if (notice) {
                var html = ahrConfNoticeHtml(info);
                notice.setHtml(html);
                notice.setHidden(!html);
            }
        } catch (e) {
            // non-fatal
        }
    }

    // ---- Toolbar state -----------------------------------------------------

    function setDisabled(grid, itemId, disabled) {
        try {
            var btn = grid.down('#' + itemId);
            if (btn) {
                btn.setDisabled(!!disabled);
            }
        } catch (e) {
            // non-fatal
        }
    }

    // A button tooltip is a QuickTip, and a QuickTip renders its text as HTML
    // (cr3.mounts L17: the iSCSI LUN tip carries the LUN's names from the
    // node) — every tip is encoded once here. setTooltip writes the attribute
    // through the DOM, so the attribute itself needs no second encoding.
    function btnSetTip(grid, itemId, msg) {
        try {
            var btn = grid.down('#' + itemId);
            if (btn && typeof btn.setTooltip === 'function') {
                btn.setTooltip(enc(msg || ''));
            }
        } catch (e) {
            // non-fatal
        }
    }

    // Can this row be opened in the Edit dialog? The ONE rule the Edit button
    // and the row double-click share (cr3.mounts M4): a remote share ANAS
    // manages (not PVE's, not an AHR pool's) whose line is not disabled.
    function canEditRec(rec) {
        if (!rec || isPveManaged(rec) || isAhrManaged(rec) || isPveUnknown(rec) || !isRemoteRec(rec)) {
            return false;
        }
        // cr3.mounts H2 (review fix 4): an edit re-mounts, so a mount an
        // iSCSI LUN's image sits under is not edited (the daemon's 409 too).
        if (mountHeldByLun(rec)) {
            return false;
        }
        return ('' + getf(rec, 'state')).toLowerCase() !== 'disabled' && getf(rec, 'disabled') !== true;
    }

    // Enable/disable selection-dependent actions. PVE-managed rows are hands-off
    // (30-pools pattern), and so are LOCAL filesystems — ANAS mutates remote
    // shares only (operator ruling: local rows are observe-only inventory).
    function updateButtons(grid) {
        var rec = selectedMount(grid);
        var has = !!rec;
        var pve = has && isPveManaged(rec);
        var ahr = has && isAhrManaged(rec);
        var pveUnknown = has && !pve && !ahr && isPveUnknown(rec);
        var mutable = has && !pve && !ahr && !pveUnknown && isRemoteRec(rec);

        setDisabled(grid, 'mountToggle', !mutable);
        setDisabled(grid, 'mountEdit', !mutable);
        setDisabled(grid, 'mountRemove', !mutable);

        var tip = pve ? t('Disabled — PVE manages this mount')
            : (ahr ? t('View only — this is an ANAS Hybrid RAID pool; manage it from the Hybrid RAID view')
                : (pveUnknown
                    ? t('View only — ANAS could not read PVE\'s storage configuration, so whether PVE owns this mount is unknown')
                    : (has && !isRemoteRec(rec)
                        ? t('View only — not an ANAS-managed filesystem')
                        : '')));
        btnSetTip(grid, 'mountToggle', tip);
        btnSetTip(grid, 'mountEdit', tip);
        btnSetTip(grid, 'mountRemove', tip);

        // Toggle label/icon: an unmounted row offers Mount; anything mounted
        // (ok/stale/unreachable/armed) offers Unmount.
        try {
            var toggle = grid.down('#mountToggle');
            if (toggle) {
                var state = ('' + (has ? rec.get('state') : '')).toLowerCase();
                var unmounted = state === 'unmounted';
                toggle.setText(unmounted ? t('Mount') : t('Unmount'));
                toggle.setIconCls(unmounted ? 'fa fa-play' : 'fa fa-stop');
            }
        } catch (e) {
            // non-fatal
        }
        // Disable/Enable (the noauto,x-anas.disabled marker since cr.6) — config-level, so only
        // fstab-persisted, non-PVE rows. The button label follows the state.
        var isOff = has && ('' + rec.get('state')).toLowerCase() === 'disabled';
        var persisted = has && first(rec.get('persistent'), rec.get('inFstab')) === true;
        setDisabled(grid, 'mountDisable', !(mutable && persisted));
        btnSetTip(grid, 'mountDisable', (pve || ahr || pveUnknown) ? tip
            : (has && !persisted ? t('Only fstab-persisted mounts can be disabled') : ''));
        try {
            var dbtn = grid.down('#mountDisable');
            if (dbtn) {
                dbtn.setText(isOff ? t('Enable') : t('Disable'));
                dbtn.setIconCls(isOff ? 'fa fa-check-circle-o' : 'fa fa-ban');
            }
        } catch (eD) {
            // non-fatal
        }
        // cr3.mounts L13: an ARMED automount is not mounted — the daemon
        // answers Unmount with "not currently mounted" (404). The toggle is
        // greyed with what to do instead.
        var rowState = has ? ('' + rec.get('state')).toLowerCase() : '';
        if (has && rowState === 'armed') {
            setDisabled(grid, 'mountToggle', true);
            btnSetTip(grid, 'mountToggle', t('Automount armed — it mounts on first access. Use Disable to stop it mounting.'));
        }
        // cr3.mounts M10: with the mount table unreadable, ANAS cannot tell
        // mounted from not — Mount/Unmount wait until it can (the daemon
        // refuses them 503 too).
        if (has && rec.get('tableUnreadable') === true) {
            setDisabled(grid, 'mountToggle', true);
            btnSetTip(grid, 'mountToggle', t('ANAS could not read the kernel mount table — whether this is mounted is unknown, so Mount/Unmount are unavailable until it can.'));
        }
        if (isOff) {
            // A disabled entry is config-off: enable it before mount/edit.
            setDisabled(grid, 'mountToggle', true);
            btnSetTip(grid, 'mountToggle', t('Enable this mount first'));
            setDisabled(grid, 'mountEdit', true);
            btnSetTip(grid, 'mountEdit', t('Enable this mount first'));
        }

        // Story iscsi.6, LAST so it wins: an iSCSI LUN's image file under this
        // mountpoint makes Unmount, Disable and Remove hard 409s at the daemon.
        // `umount` does not reliably fail on an open fileio backing file — LIO
        // holds the INODE — so the mount can go and leave the LUN serving a file
        // no path reaches, with `fuser`/`lsof` showing nothing (GT-40/GT-41).
        // A MOUNT (the same button when the row is unmounted) is never blocked:
        // it puts the file back where the backstore expects it.
        var held = has ? mountHeldByLun(rec) : null;
        if (held) {
            var lunTip = t('Disabled — a file under this mountpoint is ') + held.detail
                + t('. Delete the LUN from the iSCSI screen first.');
            var mounted = ('' + rec.get('state')).toLowerCase() !== 'unmounted';
            if (mounted) {
                setDisabled(grid, 'mountToggle', true);
                btnSetTip(grid, 'mountToggle', lunTip);
                setDisabled(grid, 'mountDisable', true);
                btnSetTip(grid, 'mountDisable', lunTip);
            }
            setDisabled(grid, 'mountRemove', true);
            btnSetTip(grid, 'mountRemove', lunTip);
            // H2 (review fix 4): Edit re-mounts — greyed with the same reason.
            setDisabled(grid, 'mountEdit', true);
            btnSetTip(grid, 'mountEdit', lunTip);
        }
    }

    // The holding iSCSI LUN for a mount row, or null (story iscsi.6). Absent
    // field ⇒ null ⇒ no gating, exactly today's screen against an old daemon.
    function mountHeldByLun(rec) {
        try {
            var held = rec && rec.get ? rec.get('heldByLun') : null;
            return (held && held.targetIqn) ? held : null;
        } catch (e) {
            return null;
        }
    }

    // ---- Detail area -------------------------------------------------------

    function detailPanelOf(view) {
        try {
            return view ? view.down('#mountDetail') : null;
        } catch (e) {
            return null;
        }
    }

    function kv(label, value) {
        return '<tr><td style="padding:2px 14px 2px 0;color:var(--anas-muted,gray);'
            + 'white-space:nowrap;vertical-align:top;">' + enc(label)
            + '</td><td style="padding:2px 0;">' + value + '</td></tr>';
    }

    function mono(s) {
        return '<span style="font-family:monospace;font-size:0.92em;word-break:break-all;">'
            + enc(s) + '</span>';
    }

    function detailHint() {
        return '<div style="padding:12px 14px;color:var(--anas-muted,gray);">'
            + enc(t('Select a mount to see its fstab line, effective options, unit state and health.'))
            + '</div>';
    }

    // Options string can arrive as an array or a comma string — normalise.
    function optStr(v) {
        if (isArray(v)) {
            return v.join(',');
        }
        return '' + (v == null ? '' : v);
    }

    function capacityRow(d) {
        var cap = d.capacity || {};
        var size = Number(first(cap.size, d.size));
        var used = Number(first(cap.used, d.used));
        var avail = Number(first(cap.available, d.available));
        if (isNaN(size) || size <= 0) {
            return '';
        }
        var parts = [];
        if (!isNaN(used)) {
            parts.push(t('used') + ' ' + fmtBytes(used));
        }
        if (!isNaN(avail)) {
            parts.push(t('free') + ' ' + fmtBytes(avail));
        }
        parts.push(t('total') + ' ' + fmtBytes(size));
        var bar = '';
        if (!isNaN(used) && ANAS.gfx && typeof ANAS.gfx.gauge === 'function') {
            try {
                bar = ANAS.gfx.gauge(used / size,
                    { label: fmtBytes(used) + ' / ' + fmtBytes(size), title: t('Capacity') }) || '';
            } catch (e) {
                bar = '';
            }
        }
        return kv(t('Capacity'), bar || enc(parts.join('  ·  ')));
    }

    function unitRow(d) {
        var u = first(d.unit, d.unitState);
        if (!u || typeof u !== 'object') {
            return '';
        }
        var bits = [];
        if (u.activeState) {
            bits.push(u.activeState + (u.subState ? ' (' + u.subState + ')' : ''));
        }
        if (u.loadState) {
            bits.push(u.loadState);
        }
        if (u.result && u.result !== 'success') {
            bits.push(t('result') + ': ' + u.result);
        }
        if (!bits.length) {
            return '';
        }
        // Supplementary info only — a failed unit on a nofail mount is NOT an
        // error on its own (NOTES SURPRISE A); the state pill above is authority.
        var name = u.name ? ('<span style="color:var(--anas-muted,gray);font-size:0.85em;"> '
            + enc(u.name) + '</span>') : '';
        return kv(t('systemd unit'), enc(bits.join('  ·  ')) + name);
    }

    function credentialsRow(d) {
        var c = d.credentials;
        var set = first(c && c.set, d.credentialsSet);
        if (!c && set === undefined) {
            return '';
        }
        var out = [];
        if (c && c.username) {
            out.push(t('user') + ' ' + enc(c.username));
        }
        if (c && c.domain) {
            out.push(t('domain') + ' ' + enc(c.domain));
        }
        // The API NEVER returns secrets — we only say whether a credentials file
        // is present.
        out.push(set === false
            ? '<span style="color:var(--anas-warn,#b06a12);">' + enc(t('no credentials set')) + '</span>'
            : '<span style="color:var(--anas-ok,#1f9c56);">' + enc(t('credentials set')) + '</span>');
        return kv(t('CIFS credentials'), out.join('  ·  '));
    }

    function detailHtml(d) {
        if (!d) {
            return '<div style="padding:12px 14px;color:var(--anas-danger,#c23b2c);">'
                + enc(t('No detail returned for this mount.')) + '</div>';
        }
        var configured = optStr(first(d.configuredOptions, d.optionsConfigured));
        var effective = optStr(first(d.effectiveOptions, d.optionsEffective));
        var fstab = first(d.fstabLine, d.fstab);
        var health = d.health || {};
        var healthDetail = first(health.detail, d.healthDetail);

        var rows = ''
            + kv(t('Mountpoint'), mono(d.mountpoint))
            + kv(t('Source'), mono(d.source))
            + kv(t('Type'), enc(first(d.type, d.fstype) || ''))
            + kv(t('State'), statePill(d.state) + (healthDetail
                ? ' <span style="color:var(--anas-muted,gray);font-size:0.9em;">'
                    + enc(healthDetail) + '</span>' : ''));
        var capRow = capacityRow(d);
        if (capRow) {
            rows += capRow;
        }
        if (configured) {
            rows += kv(t('Configured options'), mono(configured));
        }
        if (effective && effective !== configured) {
            rows += kv(t('Effective options'), mono(effective));
        }
        var uRow = unitRow(d);
        if (uRow) {
            rows += uRow;
        }
        var cRow = credentialsRow(d);
        if (cRow) {
            rows += cRow;
        }

        var html = '<div style="padding:10px 14px;">'
            + '<table style="border-collapse:collapse;width:100%;">' + rows + '</table>';

        // The fstab line, verbatim — config-is-the-API transparency (Principle 13).
        if (fstab) {
            html += '<div style="margin-top:10px;">'
                + '<div style="color:var(--anas-muted,gray);font-size:0.85em;margin-bottom:3px;">'
                + enc(t('/etc/fstab line (as written)')) + '</div>'
                + '<pre style="margin:0;padding:8px 10px;border-radius:6px;overflow-x:auto;'
                + 'background:rgba(127,127,127,0.10);font-size:12px;white-space:pre;">'
                + enc(fstab) + '</pre></div>';
        } else if (first(d.persistent, d.inFstab) === false) {
            html += '<div style="margin-top:10px;color:var(--anas-muted,gray);font-size:0.9em;">'
                + enc(t('Not persisted — this mount has no /etc/fstab entry.')) + '</div>';
        }

        // Advisory warnings (e.g. inline plaintext credentials → migrate on save).
        // Guide-don't-warn: surfaced here, never blocking.
        if (d.warnings && d.warnings.length) {
            var wHtml = '';
            for (var wi = 0; wi < d.warnings.length; wi++) {
                wHtml += '<div style="color:var(--anas-warn,#b06a12);font-size:0.9em;margin-top:4px;">'
                    + '<i class="fa fa-exclamation-triangle" style="margin-right:6px;"></i>'
                    + enc(d.warnings[wi]) + '</div>';
            }
            html += '<div style="margin-top:10px;">' + wHtml + '</div>';
        }
        html += '</div>';
        return html;
    }

    // `quiet` skips the spinner swap — used by the poll refresh, which updates
    // the already-rendered detail in place instead of flickering it.
    function loadMountDetail(view, node, mountpoint, quiet) {
        var panel = detailPanelOf(view);
        if (!panel) {
            return;
        }
        if (!mountpoint) {
            panel.update(detailHint());
            return;
        }
        if (!quiet) {
            panel.update('<div style="padding:12px 14px;color:var(--anas-muted,gray);">'
                + '<i class="fa fa-refresh fa-spin" style="margin-right:6px;"></i>'
                + enc(t('loading…')) + '</div>');
        }
        ANAS.api.get(node, '/mounts/' + encMp(mountpoint)).then(function (res) {
            if (panel.destroyed || panel.destroying) {
                return;
            }
            try {
                panel.update(detailHtml(res && res.data));
            } catch (e) {
                ANAS.warn('mount detail render failed: ' + ANAS.errText(e));
            }
        }, function (err) {
            if (panel.destroyed || panel.destroying) {
                return;
            }
            ANAS.warn('mount detail load failed: ' + ANAS.errText(err));
            panel.update('<div style="padding:12px 14px;color:var(--anas-danger,#c23b2c);">'
                + enc(t('Failed to load detail') + ': ' + ANAS.errText(err)) + '</div>');
        });
    }

    // ---- Mount / Unmount toggle (state action, no fstab change) ------------

    function mountToggle(view, node, rec) {
        if (!rec) {
            return;
        }
        var mp = rec.get('mountpoint');
        var state = ('' + rec.get('state')).toLowerCase();
        var mounting = state === 'unmounted';
        var action = mounting ? 'mount' : 'unmount';
        var grid = mountsGridOf(view);
        var opts = {
            node: node,
            method: 'post',
            path: '/mounts/' + encMp(mp) + '/state',
            body: { action: action },
            view: grid,
            failTitle: mounting ? 'Mount failed' : 'Unmount failed',
            successMsg: (mounting ? t('Mounted') : t('Unmounted')) + ' ' + mp,
            onComplete: function () {
                loadMounts(view, node);
                loadMountDetail(view, node, mp);
            },
        };
        if (mounting) {
            // A plain mount is a safe op — no confirm gate.
            ANAS.runJob(opts);
        } else {
            // Unmount confirms when the mount is busy or something rides the
            // path (cr.39): the 409's headline says which, and its warnings
            // list the holders and the shares/exports/tasks on the path.
            opts.confirmTitle = 'Unmount';
            opts.confirmIntro = t('Before this mount is unmounted:');
            opts.confirmHeadline = true;
            ANAS.confirmAndRun(opts);
        }
    }

    // ---- Disable / Enable (the noauto,x-anas.disabled marker; config-level) --
    //
    // disable = unmount now (busy → the standard 409 holder-list confirm) and
    // keep the fstab line LIVE with a noauto,x-anas.disabled marker appended
    // (the operator's own noauto is kept; an automount line parks its
    // x-systemd.automount as x-anas.disabled-automount, cr.19); credentials
    // are kept. Legacy '#ANAS'-commented lines still read as disabled and
    // convert only when ANAS next writes the line.
    // enable = drop the marker options ONLY — it does not mount; the row
    // shows 'unmounted' until Mount or the next boot.

    function mountEnableDisable(view, node, rec) {
        if (!rec) {
            return;
        }
        var mp = rec.get('mountpoint');
        var disabling = ('' + rec.get('state')).toLowerCase() !== 'disabled';
        var grid = mountsGridOf(view);
        var opts = {
            node: node,
            method: 'post',
            path: '/mounts/' + encMp(mp) + '/state',
            body: { action: disabling ? 'disable' : 'enable' },
            view: grid,
            failTitle: disabling ? 'Disable failed' : 'Enable failed',
            successMsg: (disabling ? t('Disabled') : t('Enabled')) + ' ' + mp,
            onComplete: function (job) {
                // cr.69 (b): a disable whose `.automount` unit would not stop
                // rides the COMPLETED job as a warning (the daemon pushes it
                // there) — show it like Remove shows its warnings, so the
                // failed stop reaches the operator and not only the job record.
                var warnings = [];
                try {
                    var result = (job && job.result) || {};
                    if (isArray(result.warnings)) {
                        warnings = result.warnings;
                    }
                } catch (eRes) {
                    warnings = [];
                }
                if (warnings.length) {
                    try {
                        Ext.Msg.alert(disabling ? t('Mount disabled') : t('Mount enabled'),
                            ANAS.warningsHtml(warnings));
                    } catch (eMsg) {
                        ANAS.warn(warnings.join(' '));
                    }
                }
                loadMounts(view, node);
                loadMountDetail(view, node, mp);
            },
        };
        if (disabling) {
            opts.confirmTitle = 'Disable mount';
            opts.confirmIntro = t('Before this mount is disabled:');
            opts.confirmHeadline = true;
            ANAS.confirmAndRun(opts);
        } else {
            ANAS.runJob(opts);
        }
    }

    // ---- Remove (unmount + drop the fstab entry) ---------------------------
    //
    // The dialog also decides what happens to the mountpoint DIRECTORY: a plain
    // umount leaves it behind, which is clutter, so the checkbox is CHECKED by
    // default and the choice rides the DELETE as ?removeMountpointDir=true. The
    // daemon removes it with rmdir semantics ONLY — never recursive — so only an
    // empty directory the mount lifecycle itself created can go; a directory
    // with anything in it stays and comes back as a warning on the completed
    // job (a leftover directory never fails the removal).

    // Fire the DELETE. `removeDir` appends the daemon's opt-in flag.
    function runRemoveMount(view, node, mp, removeDir) {
        var grid = mountsGridOf(view);
        // Remove always confirms (cr.39): the 409 names the holders and what
        // rides the path; confirmAndRun resends with the code, which binds the
        // removeMountpointDir flag riding the path.
        ANAS.confirmAndRun({
            node: node,
            method: 'del',
            path: '/mounts/' + encMp(mp) + (removeDir ? '?removeMountpointDir=true' : ''),
            view: grid,
            confirmTitle: 'Remove mount',
            confirmIntro: t('Before this mount is removed:'),
            confirmHeadline: true,
            failTitle: 'Remove failed',
            successMsg: t('Removed') + ' ' + mp,
            onComplete: function (job) {
                // The mount is gone either way; a directory that could not be
                // removed (not empty, still held) rides the COMPLETED job as a
                // warning — same shape as a backup run's warnings.
                var warnings = [];
                try {
                    var result = (job && job.result) || {};
                    if (isArray(result.warnings)) {
                        warnings = result.warnings;
                    }
                } catch (eRes) {
                    warnings = [];
                }
                if (warnings.length) {
                    try {
                        Ext.Msg.alert(t('Mount removed'), ANAS.warningsHtml(warnings));
                    } catch (eMsg) {
                        ANAS.warn(warnings.join(' '));
                    }
                }
                loadMounts(view, node);
                loadMountDetail(view, node, null);
            },
        });
    }

    function removeMount(view, node, rec) {
        if (!rec) {
            return;
        }
        var mp = rec.get('mountpoint');
        var persisted = first(rec.get('persistent'), rec.get('inFstab')) === true;
        var intro = persisted
            ? t('Unmount and remove the /etc/fstab entry for')
            : t('Unmount');
        try {
            var win = Ext.create('Ext.window.Window', {
                title: t('Remove Mount'),
                cls: 'anas-win-mount-remove',
                modal: true,
                width: 480,
                bodyPadding: 12,
                layout: 'anchor',
                items: [{
                    xtype: 'component',
                    html: '<b>' + enc(intro + ' "' + mp + '"?') + '</b>',
                    margin: '0 0 10 0',
                }, {
                    xtype: 'checkboxfield',
                    itemId: 'removeDir',
                    cls: 'anas-chk-mount-rmdir',
                    hideLabel: true,
                    checked: true,
                    boxLabel: enc(t('Also remove the empty directory') + ' ' + mp),
                }, {
                    xtype: 'component',
                    margin: '2 0 0 20',
                    html: '<span style="color:var(--anas-muted,gray);font-size:0.9em;">'
                        + enc(t('Only an empty directory is removed. If anything is left in it, '
                            + 'the directory stays and the removal still succeeds.'))
                        + '</span>',
                }],
                defaultButton: 'anasMountRemoveCancel',
                buttons: [{
                    text: t('Cancel'),
                    itemId: 'anasMountRemoveCancel',
                    handler: function () { win.close(); },
                }, {
                    text: t('Remove'),
                    cls: 'anas-btn-mount-remove-confirm',
                    handler: function () {
                        var removeDir = false;
                        try {
                            removeDir = win.down('#removeDir').getValue() === true;
                        } catch (eChk) {
                            removeDir = false;
                        }
                        win.close();
                        runRemoveMount(view, node, mp, removeDir);
                    },
                }],
            });
            win.show();
        } catch (e) {
            ANAS.warn('mount remove confirm failed: ' + ANAS.errText(e));
        }
    }

    // ======================================================================
    //  Add / Edit Remote Share wizard — 'anas-win-mount-edit'
    // ======================================================================

    // CIFS SMB dialect options; 1.0 is behind a loud warning (insecure/legacy).
    var CIFS_VERS = ['3.1.1', '3.0', '2.1', '2.0', '1.0'];
    var NFS_VERS = ['4.2', '4.1', '4.0', '3'];

    // Curated common-tier enum stores (mount.cifs(8) / nfs(5)); a leading blank
    // means "unset" (server / kernel default) — the daemon owns the true default.
    // [value, label] pairs; the free-text passthrough box carries the long tail.
    var NFS_PROTO = [['', t('(default — tcp)')], ['tcp', 'tcp'], ['udp', 'udp'], ['rdma', 'rdma']];
    var NFS_SEC = [['', t('(default — sys)')], ['sys', 'sys'], ['krb5', 'krb5'],
        ['krb5i', 'krb5i'], ['krb5p', 'krb5p'], ['none', 'none']];
    var NFS_LOOKUPCACHE = [['', t('(default — all)')], ['all', 'all'], ['none', 'none'],
        ['pos', 'pos'], ['positive', 'positive']];
    var CIFS_CACHE = [['', t('(default — strict)')], ['strict', 'strict'],
        ['loose', 'loose'], ['none', 'none']];
    var CIFS_SEC = [['', t('(default)')], ['ntlmssp', 'ntlmssp'], ['ntlmv2', 'ntlmv2'],
        ['ntlmv2i', 'ntlmv2i'], ['ntlm', 'ntlm'], ['ntlmi', 'ntlmi'], ['krb5', 'krb5'],
        ['krb5i', 'krb5i'], ['ntlmsspi', 'ntlmsspi'], ['none', 'none']];

    // Live octal→human helper (single source of truth in 00-core). Returns an
    // HTML fragment for the small hint under a mode field; empty when blank so an
    // untouched field shows nothing, a red hint when the octal is malformed.
    function modeHintHtml(octal) {
        var s = ('' + (octal == null ? '' : octal)).trim();
        if (!s) {
            return '';
        }
        var m = (ANAS.fmtMode ? ANAS.fmtMode(s) : { valid: false });
        if (!m.valid) {
            return '<span style="color:var(--anas-danger,#c23b2c);">'
                + '<i class="fa fa-exclamation-triangle" style="margin-right:5px;"></i>'
                + enc(t('not a valid octal mode (e.g. 0644)')) + '</span>';
        }
        return '<span style="font-family:monospace;">' + enc(m.symbolic) + '</span>'
            + '<span style="color:var(--anas-muted,gray);"> &middot; ' + enc(m.plain) + '</span>';
    }

    // Update the human-readable hint next to a mode field (itemId → hint itemId).
    function refreshModeHint(win, fieldSel, hintSel) {
        try {
            var hint = win.down(hintSel);
            if (hint) {
                hint.update(modeHintHtml(valOf(win, fieldSel)));
            }
        } catch (e) {
            // non-fatal
        }
    }

    // ---- Identity pickers (owner/group for CIFS uid/gid) -------------------
    //
    // CIFS has no Unix ownership of its own, so uid/gid are mount options mapping
    // to an owner/group. Load the Epic 8 identity lists the way shares/users do.

    function loadOwnerOptions(node, store) {
        ANAS.api.get(node, '/identity/users').then(function (res) {
            if (!store || store.destroyed) {
                return;
            }
            var rows = (res && res.data) || [];
            var data = [];
            for (var i = 0; i < rows.length; i++) {
                var u = rows[i] || {};
                if (u.uid === undefined || u.uid === null) {
                    continue;
                }
                data.push({ id: u.uid, label: u.name + ' (' + u.uid + ')' });
            }
            store.loadData(data);
        }, function (err) {
            ANAS.warn('mount owner list load failed: ' + ANAS.errText(err));
        });
    }

    function loadGroupOptions(node, store) {
        ANAS.api.get(node, '/identity/groups').then(function (res) {
            if (!store || store.destroyed) {
                return;
            }
            var rows = (res && res.data) || [];
            var data = [];
            for (var i = 0; i < rows.length; i++) {
                var g = rows[i] || {};
                if (g.gid === undefined || g.gid === null) {
                    continue;
                }
                data.push({ id: g.gid, label: g.name + ' (' + g.gid + ')' });
            }
            store.loadData(data);
        }, function (err) {
            ANAS.warn('mount group list load failed: ' + ANAS.errText(err));
        });
    }

    // ---- fstab-line preview (best-effort, client-side; daemon authoritative) --

    // Suggest /mnt/<server>-<share>: sanitise to safe path characters.
    function suggestMountpoint(server, remotePath) {
        var s = ('' + (server || '')).replace(/[^A-Za-z0-9._-]+/g, '');
        var seg = ('' + (remotePath || '')).replace(/^[\/\\]+|[\/\\]+$/g, '');
        var last = seg.split(/[\/\\]/).pop() || '';
        last = last.replace(/[^A-Za-z0-9._-]+/g, '');
        var name = [s, last].filter(function (x) { return !!x; }).join('-');
        return name ? ('/mnt/' + name) : '';
    }

    // Assemble the option list the way the daemon would (known tier + passthrough).
    // nofail is FORCED and shown first; this is a preview only.
    function buildOptionList(win, type) {
        var opts = [];
        if (roOf(win)) {
            opts.push('ro');
        } else {
            opts.push('rw');
        }
        opts.push('nofail'); // forced — an absent server never blocks boot
        // Remote default hardening (DESIGN: nosuid,nodev default-on for remote).
        if (valOf(win, '#optNosuid')) {
            opts.push('nosuid');
        }
        if (valOf(win, '#optNodev')) {
            opts.push('nodev');
        }
        if (valOf(win, '#optNoexec')) {
            opts.push('noexec');
        }
        if (valOf(win, '#optNoatime')) {
            opts.push('noatime');
        }
        if (valOf(win, '#optNetdev')) {
            opts.push('_netdev');
        }
        if (valOf(win, '#optAutomount')) {
            opts.push('x-systemd.automount');
            var idle = parseInt(valOf(win, '#optIdle'), 10);
            if (!isNaN(idle) && idle > 0) {
                opts.push('x-systemd.idle-timeout=' + idle);
            }
        }
        if (type === 'nfs') {
            var vers = valOf(win, '#nfsVers');
            if (vers) {
                opts.push('vers=' + vers);
            }
            // Same tri-state the save uses — an entry that carried neither token
            // keeps carrying neither, and the preview says so.
            var hard = hardOption(win);
            if (hard === false) {
                opts.push('soft');
            } else if (hard === true) {
                opts.push('hard');
            }
            var timeo = parseInt(valOf(win, '#nfsTimeo'), 10);
            if (!isNaN(timeo) && timeo > 0) {
                opts.push('timeo=' + timeo);
            }
            var retrans = parseInt(valOf(win, '#nfsRetrans'), 10);
            if (!isNaN(retrans) && retrans >= 0) {
                opts.push('retrans=' + retrans);
            }
            var rsize = parseInt(valOf(win, '#nfsRsize'), 10);
            if (!isNaN(rsize) && rsize > 0) {
                opts.push('rsize=' + rsize);
            }
            var wsize = parseInt(valOf(win, '#nfsWsize'), 10);
            if (!isNaN(wsize) && wsize > 0) {
                opts.push('wsize=' + wsize);
            }
            var proto = valOf(win, '#nfsProto');
            if (proto) {
                opts.push('proto=' + proto);
            }
            var nsec = valOf(win, '#nfsSec');
            if (nsec) {
                opts.push('sec=' + nsec);
            }
            var nconnect = parseInt(valOf(win, '#nfsNconnect'), 10);
            if (!isNaN(nconnect) && nconnect > 0) {
                opts.push('nconnect=' + nconnect);
            }
            var nactimeo = parseInt(valOf(win, '#nfsActimeo'), 10);
            if (!isNaN(nactimeo) && nactimeo >= 0) {
                opts.push('actimeo=' + nactimeo);
            }
            var lookupcache = valOf(win, '#nfsLookupcache');
            if (lookupcache) {
                opts.push('lookupcache=' + lookupcache);
            }
            if (valOf(win, '#nfsNoac')) {
                opts.push('noac');
            }
            if (valOf(win, '#nfsBg')) {
                opts.push('bg');
            }
        } else if (type === 'cifs') {
            var cvers = valOf(win, '#cifsVers');
            if (cvers) {
                opts.push('vers=' + cvers);
            }
            var ccache = valOf(win, '#cifsCache');
            if (ccache) {
                opts.push('cache=' + ccache);
            }
            var dom = ('' + (valOf(win, '#credDomain') || '')).trim();
            if (dom) {
                opts.push('domain=' + dom);
            }
            var uid = valOf(win, '#cifsUid');
            if (uid !== undefined && uid !== null && uid !== '') {
                opts.push('uid=' + uid);
            }
            if (valOf(win, '#cifsForceuid')) {
                opts.push('forceuid');
            }
            var gid = valOf(win, '#cifsGid');
            if (gid !== undefined && gid !== null && gid !== '') {
                opts.push('gid=' + gid);
            }
            if (valOf(win, '#cifsForcegid')) {
                opts.push('forcegid');
            }
            var fmode = ('' + (valOf(win, '#cifsFileMode') || '')).trim();
            if (fmode) {
                opts.push('file_mode=' + fmode);
            }
            var dmode = ('' + (valOf(win, '#cifsDirMode') || '')).trim();
            if (dmode) {
                opts.push('dir_mode=' + dmode);
            }
            var csec = valOf(win, '#cifsSec');
            if (csec) {
                opts.push('sec=' + csec);
            }
            var crsize = parseInt(valOf(win, '#cifsRsize'), 10);
            if (!isNaN(crsize) && crsize > 0) {
                opts.push('rsize=' + crsize);
            }
            var cwsize = parseInt(valOf(win, '#cifsWsize'), 10);
            if (!isNaN(cwsize) && cwsize > 0) {
                opts.push('wsize=' + cwsize);
            }
            var cactimeo = parseInt(valOf(win, '#cifsActimeo'), 10);
            if (!isNaN(cactimeo) && cactimeo >= 0) {
                opts.push('actimeo=' + cactimeo);
            }
            var iocharset = ('' + (valOf(win, '#cifsIocharset') || '')).trim();
            if (iocharset) {
                opts.push('iocharset=' + iocharset);
            }
            if (valOf(win, '#cifsMfsymlinks')) {
                opts.push('mfsymlinks');
            }
            if (valOf(win, '#cifsNoserverino')) {
                opts.push('noserverino');
            }
            if (valOf(win, '#cifsNobrl')) {
                opts.push('nobrl');
            }
            // Credentials live in a root-only file — never inline. Shown in the
            // preview as the reference the daemon will write. An edit that
            // already carries a credentials set keeps it (a blank password on
            // save means "unchanged"); a fresh entry with a full pair gets the
            // file; everything else is a GUEST mount — no creds file, the
            // `guest` token, exactly as the daemon writes it.
            var pu = ('' + (valOf(win, '#credUser') || '')).trim();
            var pp = valOf(win, '#credPass');
            var hasCreds = (win._stored && win._stored.credsSet) || (pu && pp);
            opts.push(hasCreds ? 'credentials=/etc/anas/creds/<mount>.cred' : 'guest');
        }
        var extra = ('' + (valOf(win, '#extraOptions') || '')).trim();
        if (extra) {
            opts.push(extra);
        }
        return opts;
    }

    // ---- server/share normalisation ----------------------------------------
    //
    // ONE shared implementation lives in packages/shared/src/mount-target.ts
    // (normalizeMountTarget) — the daemon normalises the SAME fields at the
    // boundary, so the typed value, this preview, the test body, and the
    // fstab line all agree. The browser cannot import the shared package;
    // this port is the ONE permitted duplicate — keep both in lockstep.
    //
    // It turns what the operator typed into what the daemon will write: a
    // bare host and a clean share/export path, so `//10.0.0.212` and
    // `/pictures` preview as `//10.0.0.212/pictures`, never `//10.0.0.212//
    // pictures` (which the kernel answers "Malformed UNC in devname").
    var MNT_SCHEME_RE = /^(?:smb|cifs|nfs):\/\//i;
    var MNT_LEAD_RE = /^[/\\]+/;
    var MNT_TRAIL_RE = /[\/\\]+$/;
    var MNT_SEG_RE = /[\/\\]/;

    function normalizeMountServer(type, raw) {
        var s = ('' + (raw || '')).trim().replace(MNT_SCHEME_RE, '').replace(MNT_LEAD_RE, '').replace(MNT_TRAIL_RE, '');
        if (type === 'nfs') {
            // `host:/export` — the server ends at the colon before the export
            // path (an unbracketed IPv6's colons never precede a `/`).
            if (s.charAt(s.length - 1) === ':') {
                return { server: s.slice(0, -1), export: '' };
            }
            var idx = s.indexOf(':/');
            if (idx !== -1) {
                return { server: s.slice(0, idx), export: s.slice(idx + 1) };
            }
            return { server: s, export: '' };
        }
        // cifs: the server is the host ONLY — a pasted URL/UNC keeps everything
        // before the first separator (the share stays as typed, never moved).
        var i = s.search(MNT_SEG_RE);
        if (i !== -1) {
            s = s.slice(0, i);
        }
        return { server: s, export: '' };
    }

    function normalizeMountTarget(type, server, remotePath) {
        var n = normalizeMountServer(type, server);
        var path = ('' + (remotePath || '')).trim();
        if (type === 'cifs') {
            // A share is a path on the server: backslashes are separators, the
            // outer slashes are noise — an inner prefix path is kept.
            path = path.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
        } else {
            // A pasted `host:/export` fills a BLANK export field only — a typed
            // path always wins. Exactly one leading `/`; blank = the root.
            if (!path && n.export) {
                path = n.export;
            }
            path = path === '' ? '/' : ('/' + path.replace(/^\/+/, ''));
        }
        var problems = [];
        if (!n.server) {
            problems.push('server is required');
        } else if (n.server.charAt(0) === '-') {
            // cr3.mounts L8 — the shared normaliser's rule, ported.
            problems.push('server must not begin with \'-\' (a host name or address never does)');
        }
        if (type === 'cifs' && !path) {
            problems.push('share name is required (the name of the share on the server, e.g. `pictures`)');
        }
        return { server: n.server, remotePath: path, problems: problems };
    }

    function fstabDevice(type, server, remotePath) {
        var n = normalizeMountTarget(type, server, remotePath);
        if (type === 'nfs') {
            return n.server + ':' + n.remotePath;
        }
        // cifs
        return '//' + n.server + '/' + n.remotePath;
    }

    // Re-run the shared normaliser on the two typed fields and write the
    // canonical values back IN PLACE — only when they actually changed, so
    // caret position and the undo history are not churned on every blur.
    // Wired to BLUR; the daemon re-normalises at the boundary regardless,
    // this only keeps what the user sees agreeing with what gets sent.
    function normalizeFields(win) {
        try {
            var type = valOf(win, '#type') || 'nfs';
            var n = normalizeMountTarget(type, valOf(win, '#server'), valOf(win, '#remotePath'));
            var sv = win.down('#server');
            var rp = win.down('#remotePath');
            if (sv && ('' + (valOf(win, '#server') || '')) !== n.server) {
                sv.setValue(n.server);
            }
            if (rp && ('' + (valOf(win, '#remotePath') || '')) !== n.remotePath) {
                rp.setValue(n.remotePath);
            }
        } catch (e) {
            ANAS.warn('mount field normalise failed: ' + ANAS.errText(e));
        }
    }

    function updatePreview(win) {
        var cmp = win.down('#mountPreview');
        if (!cmp) {
            return;
        }
        try {
            var type = valOf(win, '#type') || 'nfs';
            var server = valOf(win, '#server');
            var remotePath = valOf(win, '#remotePath');
            var mp = valOf(win, '#mountpoint');
            if (!server || !remotePath || !mp) {
                cmp.update('<span style="color:var(--anas-muted,gray);">'
                    + enc(t('Fill in server, path and mountpoint to preview the fstab line.'))
                    + '</span>');
                return;
            }
            var dev = fstabDevice(type, server, remotePath);
            var opts = buildOptionList(win, type).join(',');
            var line = dev + '  ' + mp + '  ' + type + '  ' + opts + '  0  0';
            cmp.update('<pre style="margin:0;white-space:pre;overflow-x:auto;">' + enc(line) + '</pre>');
        } catch (e) {
            cmp.update('<span style="color:var(--anas-muted,gray);">' + enc(t('preview unavailable')) + '</span>');
        }
    }

    // ---- Test connection (POST /v1/mounts/test) ----------------------------

    // The spec Test connection probes. On an edit that is the STORED spec (what
    // the mount actually points at), never a field value — the PUT cannot move a
    // mount, so a diagnosis of some other server would be a verdict about a
    // configuration this dialog can never save (issue #38).
    function testSpec(win) {
        var stored = win._stored;
        if (stored && stored.server) {
            return {
                server: ('' + stored.server).trim(),
                remotePath: ('' + (stored.remotePath || '')).trim(),
            };
        }
        // Typed values (a create): normalised the same way the daemon does, so
        // the probe targets the spec the write path would actually write.
        var type = valOf(win, '#type') || 'nfs';
        var n = normalizeMountTarget(type, valOf(win, '#server'), valOf(win, '#remotePath'));
        return { server: n.server, remotePath: n.remotePath };
    }

    function testBody(win) {
        var type = valOf(win, '#type') || 'nfs';
        var spec = testSpec(win);
        var body = {
            type: type,
            server: spec.server,
            remotePath: spec.remotePath,
        };
        if (type === 'cifs') {
            var user = ('' + (valOf(win, '#credUser') || '')).trim();
            var pass = valOf(win, '#credPass');
            var domRaw = '' + (valOf(win, '#credDomain') || '');
            var dom = domRaw.trim();
            // cr3.mounts L9: an EDIT with no new password tests the mount
            // with the credentials its line already carries — the dialog is
            // never shown the stored password, so it cannot send it, and a
            // username alone is a body the daemon refuses. The daemon reads
            // the line by its mountpoint (and probes only its own share).
            if (win._stored && win._stored.mountpoint && !pass) {
                // (review fix 3) a username typed WITHOUT its password is an
                // identity the stored credentials do not prove: no request,
                // the operator is told to type the password.
                // review 4 (D3): the Domain field is "changed" only against what
                // it was loaded with, byte for byte.
                var domChanged = win._domainLoaded !== undefined ? domRaw !== win._domainLoaded : dom !== (win._stored.domain || '');
                if ((user && user !== (win._stored.username || '')) || domChanged) {
                    return null;
                }
                body.mountpoint = win._stored.mountpoint;
                return body;
            }
            if (user || pass || dom) {
                body.credentials = {};
                if (user) { body.credentials.username = user; }
                if (pass) { body.credentials.password = pass; }
                if (dom) { body.credentials.domain = dom; }
            }
        }
        return body;
    }

    // Distinct verdict rendering — the diagnosis, not just pass/fail. auth-failed
    // is worded "username or password" (CIFS cannot tell them apart — NOTES §6).
    var VERDICT_SPEC = {
        ok: { level: 'ok',
            msg: 'Reachable — the share answered. You can save this mount.' },
        unreachable: { level: 'bad',
            msg: 'Unreachable — no route to the server, or the service is not listening.' },
        'auth-failed': { level: 'warn',
            msg: 'Authentication failed — check the username or password (CIFS cannot tell the two apart).' },
        'not-found': { level: 'warn',
            msg: 'Not found — the export or share does not exist on the server.' },
        'protocol-mismatch': { level: 'warn',
            msg: 'Protocol mismatch — the server does not offer the requested version.' },
        invalid: { level: 'bad',
            msg: 'Malformed — check the server and share fields.' },
    };

    function renderTestVerdict(win, data) {
        var area = win.down('#testResult');
        if (!area) {
            return;
        }
        data = data || {};
        var raw = first(data.verdict, data.stage);
        var spec = raw ? VERDICT_SPEC[String(raw).toLowerCase()] : null;
        if (!spec) {
            // An unknown (or absent) verdict says what it says — it must never
            // claim "no route to the server" about a failure we do not know.
            spec = { level: 'bad', msg: 'Test failed' + (data.detail ? ': ' + data.detail : '') };
        }
        win._tested = (data.verdict === 'ok');
        var color = spec.level === 'bad' ? 'var(--anas-danger,#c23b2c)'
            : spec.level === 'warn' ? 'var(--anas-warn,#b06a12)' : 'var(--anas-ok,#1f9c56)';
        var text = t(spec.msg) + (data.detail ? (' — ' + data.detail) : '');
        // cr3.mounts M7: a probe mount or directory the daemon could not take
        // down is said, with what to run (an older daemon sends no field).
        if (data.cleanup) {
            text += ' ' + t('Probe cleanup:') + ' ' + data.cleanup;
        }
        var html;
        if (ANAS.gfx && typeof ANAS.gfx.callout === 'function') {
            html = ANAS.gfx.callout(enc(text), { level: spec.level });
        } else {
            html = '<span style="color:' + color + ';">' + enc(text) + '</span>';
        }
        try {
            area.update(html);
        } catch (e) {
            ANAS.warn('test verdict render failed: ' + ANAS.errText(e));
        }
    }

    function runTest(win, node) {
        var type = valOf(win, '#type') || 'nfs';
        var spec = testSpec(win);
        var server = spec.server;
        var remotePath = spec.remotePath;
        // An NFS test needs only the host (the export defaults to the root);
        // CIFS needs the share too — the daemon refuses an empty one with the
        // guiding sentence, and the button is disabled until both are filled.
        if (!server || (type === 'cifs' && !remotePath)) {
            ANAS.alertMsg('Invalid input', t('Enter a server and, for CIFS, a share name to test.'));
            return;
        }
        var body = testBody(win);
        if (!body) {
            ANAS.alertMsg('Invalid input', t('Enter the password to test this username and domain — the saved credentials belong to another account.'));
            return;
        }
        var area = win.down('#testResult');
        if (area) {
            area.update('<span style="color:var(--anas-muted,gray);">'
                + '<i class="fa fa-refresh fa-spin" style="margin-right:6px;"></i>'
                + enc(t('testing…')) + '</span>');
        }
        ANAS.api.post(node, '/mounts/test', body).then(function (res) {
            if (win.destroyed || win.destroying) {
                return;
            }
            renderTestVerdict(win, (res && res.data) || {});
        }, function (err) {
            if (win.destroyed || win.destroying) {
                return;
            }
            ANAS.warn('mount test failed: ' + ANAS.errText(err));
            // No verdict: this is a failure of the TEST ITSELF (the request did
            // not round-trip) — render it as such, never as "unreachable".
            renderTestVerdict(win, { detail: ANAS.errText(err) });
        });
    }

    // ---- Wizard field tiers -----------------------------------------------

    function commonTier() {
        return {
            xtype: 'fieldset',
            title: t('Common options'),
            collapsible: false,
            defaults: { anchor: '100%', labelWidth: 150 },
            items: [
                {
                    xtype: 'radiogroup',
                    itemId: 'roGroup',
                    fieldLabel: t('Access'),
                    columns: 2,
                    items: [
                        { boxLabel: t('Read/write'), name: 'roMode', inputValue: 'rw', checked: true },
                        { boxLabel: t('Read-only'), name: 'roMode', inputValue: 'ro' },
                    ],
                    listeners: {
                        change: function (f) {
                            // The group itself is read at preview/submit time (roOf);
                            // this listener only keeps the preview current.
                            var win = f.up('window');
                            if (win) {
                                updatePreview(win);
                            }
                        },
                    },
                },
                {
                    xtype: 'component',
                    cls: 'anas-mount-nofail',
                    style: 'margin:2px 0 8px 154px;color:var(--anas-ok,#1f9c56);font-size:12px;',
                    html: '<i class="fa fa-lock" style="margin-right:5px;"></i>'
                        + enc(t('nofail is always on — an absent server never blocks boot (forced).')),
                },
                {
                    xtype: 'checkboxfield',
                    itemId: 'optNoatime',
                    boxLabel: t('noatime (do not update access times)'),
                    hideLabel: true,
                    margin: '0 0 0 154',
                },
                {
                    xtype: 'checkboxfield',
                    itemId: 'optNosuid',
                    boxLabel: t('nosuid'),
                    hideLabel: true,
                    checked: true,
                    margin: '0 0 0 154',
                },
                {
                    xtype: 'checkboxfield',
                    itemId: 'optNodev',
                    boxLabel: t('nodev'),
                    hideLabel: true,
                    checked: true,
                    margin: '0 0 0 154',
                },
                {
                    xtype: 'checkboxfield',
                    itemId: 'optNoexec',
                    boxLabel: t('noexec (forbid running programs from the share)'),
                    hideLabel: true,
                    margin: '0 0 0 154',
                },
                {
                    xtype: 'checkboxfield',
                    itemId: 'optNetdev',
                    boxLabel: t('_netdev (wait for the network before mounting) — recommended for network shares'),
                    hideLabel: true,
                    checked: true,
                    margin: '0 0 4 154',
                },
                {
                    xtype: 'checkboxfield',
                    itemId: 'optAutomount',
                    fieldLabel: t('Automount'),
                    boxLabel: t('Mount on first access (x-systemd.automount) — good for flaky links'),
                    listeners: {
                        change: function (f) {
                            var win = f.up('window');
                            if (win) {
                                var idle = win.down('#optIdle');
                                if (idle) { idle.setDisabled(!f.getValue()); }
                                updatePreview(win);
                            }
                        },
                    },
                },
                {
                    xtype: 'numberfield',
                    itemId: 'optIdle',
                    fieldLabel: t('Idle timeout (s)'),
                    // 1, not 0: the daemon's schema is `.positive()`, and a blank
                    // field is now how you CLEAR the timeout (#34) — 0 was a
                    // value the dialog offered and the API refused.
                    minValue: 1,
                    value: 60,
                    disabled: true,
                    emptyText: t('none'),
                },
            ],
        };
    }

    function nfsTier() {
        return {
            xtype: 'fieldset',
            itemId: 'nfsTier',
            title: t('NFS options'),
            hidden: false,
            defaults: { anchor: '100%', labelWidth: 150 },
            items: [
                {
                    xtype: 'combobox',
                    itemId: 'nfsVers',
                    fieldLabel: t('Version'),
                    store: NFS_VERS,
                    editable: false,
                    queryMode: 'local',
                    value: '4.2',
                },
                {
                    xtype: 'combobox',
                    itemId: 'nfsProto',
                    fieldLabel: t('Transport (proto)'),
                    store: NFS_PROTO,
                    editable: false,
                    queryMode: 'local',
                    value: '',
                },
                {
                    xtype: 'checkboxfield',
                    itemId: 'nfsHard',
                    fieldLabel: t('Hard mount'),
                    boxLabel: t('Retry indefinitely (hard) — recommended'),
                    checked: true,
                    listeners: {
                        change: function (f) {
                            var win = f.up('window');
                            if (win) {
                                var warn = win.down('#nfsSoftWarn');
                                if (warn) { warn.setHidden(!!f.getValue()); }
                                updatePreview(win);
                            }
                        },
                    },
                },
                {
                    xtype: 'component',
                    itemId: 'nfsSoftWarn',
                    hidden: true,
                    style: 'margin:0 0 8px 154px;color:var(--anas-warn,#b06a12);font-size:12px;',
                    html: '<i class="fa fa-exclamation-triangle" style="margin-right:5px;"></i>'
                        + enc(t('soft mounts can silently corrupt data on a server hiccup — '
                            + 'an I/O error is returned mid-write. Prefer hard unless you know why.')),
                },
                // minValue mirrors the shared schema exactly: `.positive()` → 1,
                // `.nonnegative()` → 0. Blank is how an option is CLEARED (#34).
                {
                    xtype: 'numberfield', itemId: 'nfsTimeo', fieldLabel: t('timeo (deciseconds)'),
                    minValue: 1, emptyText: t('server default'),
                },
                {
                    xtype: 'numberfield', itemId: 'nfsRetrans', fieldLabel: t('retrans'),
                    minValue: 0, emptyText: t('server default'),
                },
                {
                    xtype: 'numberfield', itemId: 'nfsRsize', fieldLabel: t('rsize (bytes)'),
                    minValue: 1, emptyText: t('negotiated'),
                },
                {
                    xtype: 'numberfield', itemId: 'nfsWsize', fieldLabel: t('wsize (bytes)'),
                    minValue: 1, emptyText: t('negotiated'),
                },
                {
                    xtype: 'fieldset',
                    itemId: 'nfsAdvanced',
                    title: t('Advanced NFS options'),
                    collapsible: true,
                    collapsed: true,
                    titleCollapse: true,
                    margin: '6 0 0 0',
                    defaults: { anchor: '100%', labelWidth: 150 },
                    items: [
                        {
                            xtype: 'combobox', itemId: 'nfsSec', fieldLabel: t('Security (sec)'),
                            store: NFS_SEC, editable: false, queryMode: 'local', value: '',
                        },
                        {
                            xtype: 'numberfield', itemId: 'nfsNconnect', fieldLabel: t('nconnect'),
                            minValue: 1, maxValue: 16, emptyText: t('1 (default)'),
                        },
                        {
                            xtype: 'numberfield', itemId: 'nfsActimeo', fieldLabel: t('actimeo (s)'),
                            minValue: 0, emptyText: t('default'),
                        },
                        {
                            xtype: 'combobox', itemId: 'nfsLookupcache', fieldLabel: t('lookupcache'),
                            store: NFS_LOOKUPCACHE, editable: false, queryMode: 'local', value: '',
                        },
                        {
                            xtype: 'checkboxfield', itemId: 'nfsNoac', hideLabel: true, margin: '0 0 0 154',
                            boxLabel: t('noac (disable attribute caching — stronger consistency, slower)'),
                        },
                        {
                            xtype: 'checkboxfield', itemId: 'nfsBg', hideLabel: true, margin: '0 0 0 154',
                            boxLabel: t('bg (retry the mount in the background at boot)'),
                        },
                    ],
                },
            ],
        };
    }

    function cifsTier(ownerStore, groupStore) {
        return {
            xtype: 'fieldset',
            itemId: 'cifsTier',
            title: t('CIFS / SMB options'),
            hidden: true,
            defaults: { anchor: '100%', labelWidth: 150 },
            items: [
                {
                    xtype: 'combobox',
                    itemId: 'cifsVers',
                    fieldLabel: t('SMB version'),
                    store: CIFS_VERS,
                    editable: false,
                    queryMode: 'local',
                    value: '3.1.1',
                    listeners: {
                        change: function (f) {
                            var win = f.up('window');
                            if (win) {
                                var warn = win.down('#cifsVersWarn');
                                if (warn) { warn.setHidden(f.getValue() !== '1.0'); }
                                updatePreview(win);
                            }
                        },
                    },
                },
                {
                    xtype: 'component',
                    itemId: 'cifsVersWarn',
                    hidden: true,
                    style: 'margin:0 0 8px 154px;color:var(--anas-danger,#c23b2c);font-size:12px;font-weight:600;',
                    html: '<i class="fa fa-exclamation-triangle" style="margin-right:5px;"></i>'
                        + enc(t('SMB 1.0 is insecure and deprecated — it exposes the host to known '
                            + 'attacks. Use it only for a legacy device that offers nothing newer.')),
                },
                {
                    xtype: 'combobox',
                    itemId: 'cifsCache',
                    fieldLabel: t('Cache'),
                    store: CIFS_CACHE,
                    editable: false,
                    queryMode: 'local',
                    value: '',
                },
                {
                    xtype: 'checkboxfield',
                    itemId: 'cifsMfsymlinks',
                    hideLabel: true,
                    margin: '0 0 4 154',
                    boxLabel: t('mfsymlinks (support symlinks on servers without Unix extensions)'),
                },
                {
                    xtype: 'combobox',
                    itemId: 'cifsUid',
                    fieldLabel: t('Owner (uid)'),
                    store: ownerStore,
                    valueField: 'id',
                    displayField: 'label',
                    listConfig: encodedList(),
                    queryMode: 'local',
                    editable: false,
                    emptyText: t('(default — root)'),
                    listeners: { change: function (f) { var w = f.up('window'); if (w) { updatePreview(w); } } },
                },
                {
                    xtype: 'checkboxfield',
                    itemId: 'cifsForceuid',
                    hideLabel: true,
                    margin: '0 0 4 154',
                    boxLabel: t('forceuid (always apply the owner above, ignore what the server reports)'),
                },
                {
                    xtype: 'combobox',
                    itemId: 'cifsGid',
                    fieldLabel: t('Group (gid)'),
                    store: groupStore,
                    valueField: 'id',
                    displayField: 'label',
                    listConfig: encodedList(),
                    queryMode: 'local',
                    editable: false,
                    emptyText: t('(default — root)'),
                    listeners: { change: function (f) { var w = f.up('window'); if (w) { updatePreview(w); } } },
                },
                {
                    xtype: 'checkboxfield',
                    itemId: 'cifsForcegid',
                    hideLabel: true,
                    margin: '0 0 4 154',
                    boxLabel: t('forcegid (always apply the group above, ignore what the server reports)'),
                },
                {
                    xtype: 'textfield', itemId: 'cifsFileMode', fieldLabel: t('file_mode'),
                    value: '0644', emptyText: '0644',
                    listeners: {
                        change: function (f) {
                            var w = f.up('window');
                            if (w) { refreshModeHint(w, '#cifsFileMode', '#cifsFileModeHint'); updatePreview(w); }
                        },
                    },
                },
                {
                    xtype: 'component',
                    itemId: 'cifsFileModeHint',
                    style: 'margin:0 0 6 154px;font-size:11px;',
                    html: '',
                },
                {
                    xtype: 'textfield', itemId: 'cifsDirMode', fieldLabel: t('dir_mode'),
                    value: '0755', emptyText: '0755',
                    listeners: {
                        change: function (f) {
                            var w = f.up('window');
                            if (w) { refreshModeHint(w, '#cifsDirMode', '#cifsDirModeHint'); updatePreview(w); }
                        },
                    },
                },
                {
                    xtype: 'component',
                    itemId: 'cifsDirModeHint',
                    style: 'margin:0 0 6 154px;font-size:11px;',
                    html: '',
                },
                {
                    xtype: 'fieldset',
                    itemId: 'cifsAdvanced',
                    title: t('Advanced CIFS options'),
                    collapsible: true,
                    collapsed: true,
                    titleCollapse: true,
                    margin: '6 0 0 0',
                    defaults: { anchor: '100%', labelWidth: 150 },
                    items: [
                        {
                            xtype: 'combobox', itemId: 'cifsSec', fieldLabel: t('Security (sec)'),
                            store: CIFS_SEC, editable: false, queryMode: 'local', value: '',
                        },
                        {
                            xtype: 'numberfield', itemId: 'cifsRsize', fieldLabel: t('rsize (bytes)'),
                            minValue: 1, emptyText: t('negotiated'),
                        },
                        {
                            xtype: 'numberfield', itemId: 'cifsWsize', fieldLabel: t('wsize (bytes)'),
                            minValue: 1, emptyText: t('negotiated'),
                        },
                        {
                            xtype: 'numberfield', itemId: 'cifsActimeo', fieldLabel: t('actimeo (s)'),
                            minValue: 0, emptyText: t('1 (default)'),
                        },
                        {
                            xtype: 'textfield', itemId: 'cifsIocharset', fieldLabel: t('iocharset'),
                            emptyText: 'utf8',
                        },
                        {
                            xtype: 'checkboxfield', itemId: 'cifsNoserverino', hideLabel: true, margin: '0 0 0 154',
                            boxLabel: t('noserverino (generate inode numbers locally)'),
                        },
                        {
                            xtype: 'checkboxfield', itemId: 'cifsNobrl', hideLabel: true, margin: '0 0 0 154',
                            boxLabel: t('nobrl (do not send byte-range locks — some legacy apps need this)'),
                        },
                    ],
                },
            ],
        };
    }

    function credentialsTier(isEdit) {
        return {
            xtype: 'fieldset',
            itemId: 'credTier',
            title: t('CIFS credentials'),
            hidden: true,
            defaults: { anchor: '100%', labelWidth: 150 },
            items: [
                {
                    xtype: 'component',
                    style: 'margin-bottom:8px;color:var(--anas-muted,gray);font-size:11px;',
                    html: enc(t('Stored in a root-only file under /etc/anas/creds/ — never inline in '
                        + 'fstab, never on the command line.')),
                },
                {
                    xtype: 'textfield', itemId: 'credUser', fieldLabel: t('Username'),
                    emptyText: 'smbuser',
                    // This dialog lives in the PVE origin: a user/password pair is
                    // exactly the shape a password manager autofills (issue #23).
                    inputAttrTpl: ANAS.noAutofill.user.inputAttrTpl,
                },
                {
                    xtype: 'textfield', itemId: 'credPass', fieldLabel: t('Password'),
                    inputType: 'password',
                    emptyText: isEdit ? t('(unchanged)') : '',
                    inputAttrTpl: ANAS.noAutofill.secret.inputAttrTpl,
                    listeners: {
                        afterrender: function (f) {
                            // Second layer: on edit, only a secret the operator
                            // actually typed or pasted may rotate the creds file —
                            // an injected value must not (submitMount reads the flag).
                            try {
                                var el = f.inputEl && f.inputEl.dom;
                                if (!el) {
                                    // Cannot observe interaction: fall back to the
                                    // value test alone rather than blocking rotation.
                                    f._userTyped = true;
                                    return;
                                }
                                var mark = function () { f._userTyped = true; };
                                el.addEventListener('keydown', mark);
                                el.addEventListener('paste', mark);
                            } catch (eTyped) {
                                f._userTyped = true;
                                ANAS.warn('mount password wiring failed: ' + ANAS.errText(eTyped));
                            }
                        },
                    },
                },
                {
                    xtype: 'textfield', itemId: 'credDomain', fieldLabel: t('Domain (optional)'),
                    emptyText: 'WORKGROUP',
                    listeners: { change: function (f) { var w = f.up('window'); if (w) { updatePreview(w); } } },
                },
            ],
        };
    }

    // Toggle tier visibility when the protocol changes.
    function applyType(win, type) {
        try {
            var nfs = win.down('#nfsTier');
            var cifs = win.down('#cifsTier');
            var cred = win.down('#credTier');
            if (nfs) { nfs.setHidden(type !== 'nfs'); }
            if (cifs) { cifs.setHidden(type !== 'cifs'); }
            if (cred) { cred.setHidden(type !== 'cifs'); }
            var pathFld = win.down('#remotePath');
            if (pathFld) {
                pathFld.setFieldLabel(type === 'nfs' ? t('Export path') : t('Share name'));
            }
        } catch (e) {
            ANAS.warn('mount type toggle failed: ' + ANAS.errText(e));
        }
        updatePreview(win);
    }

    function openMountEdit(view, node, existing) {
        var isEdit = !!existing;
        var e = existing || {};
        var raw = e.raw || e;
        var eType = ('' + (first(raw.type, raw.fstype) || 'nfs')).toLowerCase();
        // Normalise nfs4 → nfs for the protocol chooser.
        var protoType = eType.indexOf('nfs') === 0 ? 'nfs' : (eType === 'cifs' ? 'cifs' : 'nfs');

        var ownerStore = Ext.create('Ext.data.Store', { fields: ['id', 'label'], data: [] });
        var groupStore = Ext.create('Ext.data.Store', { fields: ['id', 'label'], data: [] });

        var win;
        try {
            win = Ext.create('Ext.window.Window', {
                cls: 'anas-win-mount-edit',
                // cr3.mounts H1: a window title is HTML — the mountpoint is
                // text from the node (a mount another user made can name it).
                title: isEdit ? (t('Edit Remote Share') + ': ' + enc(e.mountpoint || raw.mountpoint || ''))
                    : t('Add Remote Share'),
                modal: true,
                width: 560,
                height: 640,
                resizable: true,
                layout: 'fit',
                items: [{
                    xtype: 'form',
                    itemId: 'form',
                    bodyPadding: 12,
                    border: false,
                    scrollable: true,
                    defaults: { anchor: '100%', labelWidth: 150 },
                    items: [
                        {
                            xtype: 'combobox',
                            itemId: 'type',
                            cls: 'anas-fld-mount-type',
                            fieldLabel: t('Protocol'),
                            store: [['nfs', t('NFS')], ['cifs', t('CIFS / SMB')]],
                            editable: false,
                            queryMode: 'local',
                            value: protoType,
                            disabled: isEdit, // the protocol is fixed for an existing mount
                            listeners: {
                                change: function (f) { applyType(f.up('window'), f.getValue()); },
                            },
                        },
                        {
                            xtype: 'textfield',
                            itemId: 'server',
                            cls: 'anas-fld-mount-server',
                            fieldLabel: t('Server'),
                            emptyText: 'nas.example.com',
                            allowBlank: false,
                            // On edit this is filled from GET /mounts/:mp (detail.server),
                            // which parses the fstab spec — the summary row has no parts.
                            // READ-ONLY there: the spec is identity, exactly like the
                            // mountpoint. UpdateMountRequest carries no server, so an
                            // edited value was silently dropped by the save — a control
                            // that lied, and one Test connection would happily validate
                            // (issue #38). Re-point a share by removing and re-adding it.
                            readOnly: isEdit,
                            value: '',
                        },
                        {
                            xtype: 'textfield',
                            itemId: 'remotePath',
                            cls: 'anas-fld-mount-path',
                            fieldLabel: protoType === 'nfs' ? t('Export path') : t('Share name'),
                            emptyText: protoType === 'nfs' ? '/srv/export1' : 'share1',
                            allowBlank: false,
                            // Filled on edit from detail.remotePath (parsed spec).
                            readOnly: isEdit, // identity, same as Server (issue #38)
                            value: '',
                        },
                        {
                            xtype: 'textfield',
                            itemId: 'mountpoint',
                            cls: 'anas-fld-mount-mountpoint',
                            fieldLabel: t('Mountpoint'),
                            emptyText: '/mnt/nas-share',
                            allowBlank: false,
                            readOnly: isEdit, // identity — cannot change on edit
                            value: e.mountpoint || raw.mountpoint || '',
                        },
                        {
                            xtype: 'button',
                            itemId: 'testBtn',
                            cls: 'anas-btn-mount-testconn',
                            text: t('Test connection'),
                            iconCls: 'fa fa-plug',
                            width: 160,
                            margin: '2 0 6 154',
                            // Disabled until the target is testable (server, and
                            // the share for CIFS) — see refreshTest. An empty
                            // CIFS share used to run a probe that the kernel
                            // refused as a malformed UNC.
                            disabled: true,
                            handler: function () { runTest(win, node); },
                        },
                        {
                            xtype: 'component',
                            itemId: 'testResult',
                            cls: 'anas-mount-test',
                            margin: '0 0 8 0',
                            html: '<span style="color:var(--anas-muted,gray);font-size:12px;">'
                                + enc(t('Test diagnoses reachability, auth, and whether the share exists — '
                                    + 'a failed test warns but does not block saving.')) + '</span>',
                        },
                        commonTier(),
                        nfsTier(),
                        cifsTier(ownerStore, groupStore),
                        credentialsTier(isEdit),
                        {
                            xtype: 'textfield',
                            itemId: 'extraOptions',
                            cls: 'anas-fld-mount-extra',
                            fieldLabel: t('Additional options'),
                            emptyText: t('comma-separated, passed through verbatim'),
                            listeners: { change: function (f) { var w = f.up('window'); if (w) { updatePreview(w); } } },
                        },
                        {
                            xtype: 'checkboxfield',
                            itemId: 'persist',
                            cls: 'anas-fld-mount-persist',
                            fieldLabel: t('Persist'),
                            boxLabel: t('Write an /etc/fstab entry (off = mount now only)'),
                            readOnly: isEdit, // identity — cannot change on edit
                            checked: (first(raw.persistent, raw.inFstab) !== false),
                        },
                        {
                            xtype: 'component',
                            style: 'margin:8px 0 3px;color:var(--anas-muted,gray);font-size:11px;',
                            html: enc(t('fstab line preview (the daemon is authoritative):')),
                        },
                        {
                            xtype: 'component',
                            itemId: 'mountPreview',
                            cls: 'anas-mount-preview',
                            // line-height + min-height so the monospace line is not
                            // vertically clipped; grows to content, long lines scroll
                            // horizontally inside the box (see updatePreview's <pre>).
                            style: 'padding:8px 10px;border-radius:6px;background:rgba(127,127,127,0.10);'
                                + 'font-family:monospace;font-size:12px;line-height:1.5;'
                                + 'min-height:20px;overflow-x:auto;',
                            html: '',
                        },
                    ],
                }],
                buttons: [
                    { text: t('Cancel'), handler: function () { win.close(); } },
                    {
                        text: isEdit ? t('Save') : t('Add'),
                        itemId: 'saveBtn',
                        cls: 'anas-btn-mount-save',
                        disabled: true,
                        handler: function () {
                            try {
                                submitMount(win, view, node, isEdit);
                            } catch (ex) {
                                ANAS.warn('mount save failed: ' + ANAS.errText(ex));
                            }
                        },
                    },
                ],
            });
        } catch (ex) {
            ANAS.warn('mount edit window failed: ' + ANAS.errText(ex));
            return;
        }

        // Load identity lists for the owner/group pickers.
        loadOwnerOptions(node, ownerStore);
        loadGroupOptions(node, groupStore);

        // Wire preview + save-enable. Save is enabled once the required fields
        // are filled; a failed test warns but never hard-blocks (warn-never-fail).
        var refreshSave = function () {
            var ok = !!(('' + (valOf(win, '#server') || '')).trim()
                && ('' + (valOf(win, '#remotePath') || '')).trim()
                && MP_RE.test('' + (valOf(win, '#mountpoint') || '')));
            var btn = win.down('#saveBtn');
            if (btn) { btn.setDisabled(!ok); }
        };
        // The Test button arms once the target is TESTABLE: a server always,
        // and the share for CIFS (an NFS test is fine at the export root).
        var refreshTest = function () {
            try {
                var type = valOf(win, '#type') || 'nfs';
                var ok = !!('' + (valOf(win, '#server') || '')).trim()
                    && (type !== 'cifs' || !!('' + (valOf(win, '#remotePath') || '')).trim());
                var btn = win.down('#testBtn');
                if (btn) { btn.setDisabled(!ok); }
            } catch (e) {
                ANAS.warn('mount test-button gate failed: ' + ANAS.errText(e));
            }
        };
        var onChange = function () {
            updatePreview(win);
            refreshSave();
            refreshTest();
        };

        try {
            // Suggest a mountpoint from server+path while the user has not typed one.
            var maybeSuggest = function () {
                var mpFld = win.down('#mountpoint');
                if (!mpFld || isEdit || (mpFld.getValue() || '').length || mpFld._userTyped) {
                    return;
                }
                var s = suggestMountpoint(valOf(win, '#server'), valOf(win, '#remotePath'));
                if (s) { mpFld.setValue(s); }
            };
            win.down('#server').on('change', function () { maybeSuggest(); onChange(); });
            win.down('#remotePath').on('change', function () { maybeSuggest(); onChange(); });
            win.down('#mountpoint').on('change', onChange);
            win.down('#mountpoint').on('dirtychange', function (f) { f._userTyped = true; });
            // The server + share fields normalise on BLUR (the shared
            // normaliser, ported): `//10.0.0.212` becomes `10.0.0.212`,
            // `/pictures` becomes `pictures` — the daemon re-normalises at the
            // boundary; this keeps the typed value, the preview, and the test
            // body in agreement while the user types.
            var onFieldBlur = function () { normalizeFields(win); };
            win.down('#server').on('blur', onFieldBlur);
            win.down('#remotePath').on('blur', onFieldBlur);
            // Blanket: any field change refreshes the preview and re-gates the
            // Test button (a protocol toggle changes whether a share is needed).
            var fields = win.down('#form').query('field');
            for (var i = 0; i < fields.length; i++) {
                fields[i].on('change', function () { updatePreview(win); refreshTest(); });
            }
        } catch (eWire) {
            ANAS.warn('mount wizard wiring failed: ' + ANAS.errText(eWire));
        }

        // cr3.mounts L17: an edit acts on THIS mount — its identity, exactly
        // as the daemon spelled it (a trailing space is part of a path), is
        // the PUT's target; the read-only field's text is never re-parsed.
        win._editMountpoint = isEdit ? ('' + (e.mountpoint || raw.mountpoint || '')) : null;
        win.show();
        applyType(win, protoType);
        onChange();
        // Seed the human-readable mode hints from the default field values.
        refreshModeHint(win, '#cifsFileMode', '#cifsFileModeHint');
        refreshModeHint(win, '#cifsDirMode', '#cifsDirModeHint');

        // On edit, the grid summary row lacks the structured options, the parsed
        // server/share, and the saved username — those live only in the detail
        // (GET /mounts/:mp). Fetch it and populate every field so the dialog
        // round-trips the existing entry (blank Server/Share + disabled Save was
        // the reported bug). onChange re-enables Save once the required fields fill.
        if (isEdit) {
            populateFromDetail(win, node, e.mountpoint || raw.mountpoint || '', onChange);
        }
    }

    // Set a field's value by itemId selector, tolerating absent fields; skips
    // undefined/null so an omitted option keeps the form default.
    function setFld(win, sel, v) {
        if (v === undefined || v === null) {
            return;
        }
        try {
            var f = win.down(sel);
            if (f) { f.setValue(v); }
        } catch (e) {
            // non-fatal
        }
    }

    // Set a field EXACTLY as the entry has it: an absent option BLANKS the field
    // rather than leaving the field config's own default showing. A default the
    // operator never chose (vers=4.2 / 3.1.1, file_mode=0644, dir_mode=0755,
    // idle-timeout=60) that is left showing in an edit gets written on the next
    // save — the entry silently grows options it never had (#43 item 3). Blank
    // means absent, both ways: the submit sends null for a blank field.
    function setFldExact(win, sel, v) {
        try {
            var f = win.down(sel);
            if (f) { f.setValue(v === undefined || v === null ? null : v); }
        } catch (e) {
            // non-fatal
        }
    }

    // Set a checkbox by itemId to an explicit boolean (false must uncheck).
    function setChk(win, sel, on) {
        try {
            var f = win.down(sel);
            if (f) { f.setValue(!!on); }
        } catch (e) {
            // non-fatal
        }
    }

    // Fetch GET /mounts/:mp (MountDetail) and populate the edit dialog from the
    // parsed spec (server/remotePath), the structured configuredOptions, and the
    // saved CIFS username. Password is deliberately left blank — the secret is
    // never returned; a blank password on save means "keep the existing one".
    function populateFromDetail(win, node, mountpoint, onChange) {
        if (!mountpoint) {
            return;
        }
        ANAS.api.get(node, '/mounts/' + encMp(mountpoint)).then(function (res) {
            if (win.destroyed || win.destroying) {
                return;
            }
            var d = (res && res.data) || {};
            var co = d.configuredOptions || {};
            var common = co.common || {};

            // The STORED spec — the identity an edit cannot change (the PUT
            // schema carries no server/remotePath). Both fields are read-only
            // here, and Test connection probes these values, never a typed one
            // the save would drop on the floor (issue #38).
            win._stored = {
                server: d.server,
                remotePath: d.remotePath,
                // Does the entry already carry a credentials set? The preview
                // shows the creds-file reference only when it does (a blank
                // password on save keeps the set) — never for a guest entry.
                credsSet: !!(d.credentials && d.credentials.set),
                // The mount's identity, for a Test that uses the line's own
                // stored credentials (cr3.mounts L9).
                mountpoint: d.mountpoint || mountpoint,
                // The stored username (cr3.mounts L9 review fix 3): a different
                // typed one needs its password to be tested.
                username: (d.credentials && d.credentials.username) || '',
                // The Domain the field is pre-filled with (review 2 (3)): a
                // different one, like a different username, needs the password.
                domain: ('' + (first((co.cifs || {}).domain, d.credentials && d.credentials.domain) || '')).trim(),
            };
            setFld(win, '#server', d.server);
            setFld(win, '#remotePath', d.remotePath);

            // What the entry ACTUALLY carries, for the options whose absence the
            // form cannot draw (a checked box cannot mean "no token"). Read back
            // at submit time so an untouched save round-trips byte-identically.
            win._prefill = { hard: (co.nfs || {}).hard };

            // Common options. Access is a radiogroup, not a checkbox — set the
            // group's value map (roOf reads the same group back at submit time).
            try {
                var roGroup = win.down('#roGroup');
                if (roGroup) { roGroup.setValue({ roMode: common.readOnly ? 'ro' : 'rw' }); }
            } catch (eRo) {
                // non-fatal
            }
            setChk(win, '#optNoatime', common.noatime);
            setChk(win, '#optNosuid', common.nosuid);
            setChk(win, '#optNodev', common.nodev);
            setChk(win, '#optNoexec', common.noexec);
            setChk(win, '#optNetdev', common.netdev);
            setChk(win, '#optAutomount', common.automount);
            setFldExact(win, '#optIdle', common.automountIdleTimeout);

            // Persistence.
            if (d.persistent === true || d.persistent === false) {
                setChk(win, '#persist', d.persistent);
            }

            // NFS tier — every field EXACT (an absent option leaves it blank).
            var nfs = co.nfs || {};
            setFldExact(win, '#nfsVers', nfs.vers);
            setChk(win, '#nfsHard', nfs.hard !== false); // default hard when unset
            setFldExact(win, '#nfsTimeo', nfs.timeo);
            setFldExact(win, '#nfsRetrans', nfs.retrans);
            setFldExact(win, '#nfsRsize', nfs.rsize);
            setFldExact(win, '#nfsWsize', nfs.wsize);
            setFldExact(win, '#nfsProto', nfs.proto);
            setFldExact(win, '#nfsSec', nfs.sec);
            setFldExact(win, '#nfsNconnect', nfs.nconnect);
            setFldExact(win, '#nfsActimeo', nfs.actimeo);
            setFldExact(win, '#nfsLookupcache', nfs.lookupcache);
            setChk(win, '#nfsNoac', nfs.noac === true);
            setChk(win, '#nfsBg', nfs.bg === true);

            // CIFS tier.
            var cifs = co.cifs || {};
            setFldExact(win, '#cifsVers', cifs.vers);
            setFldExact(win, '#cifsCache', cifs.cache);
            // Domain lives in the credentials section; for a hand-written inline
            // entry it is surfaced via d.credentials.domain (never a cifs option).
            setFldExact(win, '#credDomain', first(cifs.domain, d.credentials && d.credentials.domain));
            // Where that domain came from (cr3.mounts L12 review fix 1): the
            // line's own `domain=`, or — only when the line has none — the
            // credentials file's metadata, which a save must not echo.
            win._fileDomain = (cifs.domain === undefined && d.credentials && d.credentials.domain)
                ? d.credentials.domain : undefined;
            // cr3.mounts review 4 (D3): what the field was LOADED with, byte
            // for byte (a file's `CORP ` keeps its space), and the line's own
            // value: an untouched field sends the line's own value, never a
            // trimmed copy of the file's.
            win._domainLoaded = '' + (valOf(win, '#credDomain') || '');
            win._lineDomain = cifs.domain;
            setFldExact(win, '#cifsUid', cifs.uid);
            setChk(win, '#cifsForceuid', cifs.forceuid === true);
            setFldExact(win, '#cifsGid', cifs.gid);
            setChk(win, '#cifsForcegid', cifs.forcegid === true);
            setFldExact(win, '#cifsFileMode', cifs.fileMode);
            setFldExact(win, '#cifsDirMode', cifs.dirMode);
            setFldExact(win, '#cifsSec', cifs.sec);
            setFldExact(win, '#cifsRsize', cifs.rsize);
            setFldExact(win, '#cifsWsize', cifs.wsize);
            setFldExact(win, '#cifsActimeo', cifs.actimeo);
            setFldExact(win, '#cifsIocharset', cifs.iocharset);
            setChk(win, '#cifsMfsymlinks', cifs.mfsymlinks === true);
            setChk(win, '#cifsNoserverino', cifs.noserverino === true);
            setChk(win, '#cifsNobrl', cifs.nobrl === true);
            refreshModeHint(win, '#cifsFileMode', '#cifsFileModeHint');
            refreshModeHint(win, '#cifsDirMode', '#cifsDirModeHint');

            // Unrecognized options round-trip verbatim through the extra field.
            setFldExact(win, '#extraOptions', co.passthrough);
            // cr3.mounts review 3 (9): what the line stores, byte for byte —
            // a save of an untouched field sends exactly this.
            win._storedPassthrough = (co.passthrough === undefined || co.passthrough === null) ? '' : ('' + co.passthrough);

            // Saved CIFS username (never the password).
            if (d.credentials && d.credentials.username) {
                setFld(win, '#credUser', d.credentials.username);
            }

            if (typeof onChange === 'function') { onChange(); }
        }, function (err) {
            ANAS.warn('mount detail load for edit failed: ' + ANAS.errText(err));
        });
    }

    // The whole flat options body for a save, under the clear contract (#34):
    // every value-bearing field is present on EVERY save — its value when set,
    // null when blank (= remove the option). Checkboxes stay plain booleans.
    function mountOptionsBody(win, type) {
        var options = {
            ro: roOf(win),
            noatime: !!valOf(win, '#optNoatime'),
            nosuid: !!valOf(win, '#optNosuid'),
            nodev: !!valOf(win, '#optNodev'),
            noexec: !!valOf(win, '#optNoexec'),
            netdev: !!valOf(win, '#optNetdev'),
            // An idle timeout belongs to Automount: unchecking it clears the
            // timeout too (the daemon enforces the same rule).
            idleTimeout: valOf(win, '#optAutomount') ? numOrNull(win, '#optIdle', true) : null,
        };
        if (type === 'nfs') {
            options.vers = pickOrNull(win, '#nfsVers');
            options.hard = hardOption(win);
            options.timeo = numOrNull(win, '#nfsTimeo', true);
            options.retrans = numOrNull(win, '#nfsRetrans');
            options.rsize = numOrNull(win, '#nfsRsize', true);
            options.wsize = numOrNull(win, '#nfsWsize', true);
            options.proto = pickOrNull(win, '#nfsProto');
            options.sec = pickOrNull(win, '#nfsSec');
            options.nconnect = numOrNull(win, '#nfsNconnect', true);
            options.actimeo = numOrNull(win, '#nfsActimeo');
            options.lookupcache = pickOrNull(win, '#nfsLookupcache');
            options.noac = !!valOf(win, '#nfsNoac');
            options.bg = !!valOf(win, '#nfsBg');
        } else if (type === 'cifs') {
            options.vers = pickOrNull(win, '#cifsVers');
            options.cache = pickOrNull(win, '#cifsCache');
            options.domain = textOrNull(win, '#credDomain');
            // cr3.mounts L12 (review fix 1) / review 4 (D3): `options.domain`
            // is the LINE's option. An UNTOUCHED field (compared byte for byte
            // with what it was loaded with) sends exactly the line's own value
            // — null when the line has none, whatever the credentials file
            // shows; only an edited field sends what the operator typed.
            if (win._domainLoaded !== undefined && ('' + (valOf(win, '#credDomain') || '')) === win._domainLoaded) {
                options.domain = (win._lineDomain === undefined || win._lineDomain === null) ? null : win._lineDomain;
            }
            options.uid = numOrNull(win, '#cifsUid');
            options.forceuid = !!valOf(win, '#cifsForceuid');
            options.gid = numOrNull(win, '#cifsGid');
            options.forcegid = !!valOf(win, '#cifsForcegid');
            options.fileMode = textOrNull(win, '#cifsFileMode');
            options.dirMode = textOrNull(win, '#cifsDirMode');
            options.sec = pickOrNull(win, '#cifsSec');
            options.rsize = numOrNull(win, '#cifsRsize', true);
            options.wsize = numOrNull(win, '#cifsWsize', true);
            options.actimeo = numOrNull(win, '#cifsActimeo');
            options.iocharset = textOrNull(win, '#cifsIocharset');
            options.mfsymlinks = !!valOf(win, '#cifsMfsymlinks');
            options.noserverino = !!valOf(win, '#cifsNoserverino');
            options.nobrl = !!valOf(win, '#cifsNobrl');
        }
        return options;
    }

    // `hard` is the one TRI-STATE at the fstab level: `hard`, `soft`, or NEITHER
    // token (mount.nfs's own default, which is hard). A checked box on an entry
    // that carried neither token stays neither — writing `hard` onto it would
    // change the line without changing the behaviour, which is exactly the
    // silent-default class this dialog is meant to stop writing (#43 item 3).
    // On a create there is no prefill, so the explicit `hard` is written.
    function hardOption(win) {
        if (valOf(win, '#nfsHard') === false) {
            return false; // soft — explicit, and warned about
        }
        return (win._prefill && win._prefill.hard === undefined) ? null : true;
    }

    function submitMount(win, view, node, isEdit) {
        var form = win.down('#form');
        var basicForm = form && form.getForm();
        if (basicForm && basicForm.isValid && !basicForm.isValid()) {
            ANAS.alertMsg('Invalid input', t('Fill in the required fields.'));
            return;
        }
        var type = valOf(win, '#type') || 'nfs';
        // The SAME shared normaliser the daemon runs at the boundary (ported):
        // the body carries the canonical host + share/export, never the raw
        // typed text (`//host`, `/share`). NFS normalises a blank export to
        // the root, so only the server can be empty there.
        var norm = normalizeMountTarget(type, valOf(win, '#server'), valOf(win, '#remotePath'));
        var server = norm.server;
        var remotePath = norm.remotePath;
        var mountpoint = (isEdit && win._editMountpoint)
            ? win._editMountpoint
            : ('' + (valOf(win, '#mountpoint') || '')).trim();
        if (!server || (type === 'cifs' && !remotePath)) {
            ANAS.alertMsg('Invalid input', t('Enter a server and, for CIFS, a share name.'));
            return;
        }
        if (norm.problems.length > 0) {
            ANAS.alertMsg('Invalid input', t(norm.problems.join('; ')));
            return;
        }
        if (!MP_RE.test(mountpoint)) {
            ANAS.alertMsg('Invalid input', t('Mountpoint must be an absolute path (e.g. /mnt/nas-share).'));
            return;
        }

        // Structured known-tier options + free-text passthrough. nofail is FORCED
        // by the daemon, so we do NOT send it as a choice. Every value-bearing
        // option goes UNCONDITIONALLY — value or null (the clear contract, #34).
        var options = mountOptionsBody(win, type);
        var automount = !!valOf(win, '#optAutomount');
        var dom = textOrNull(win, '#credDomain');

        var body = {
            type: type,
            server: server,
            remotePath: remotePath,
            mountpoint: mountpoint,
            automount: automount,
            options: options,
        };
        if (!isEdit) {
            // Persistence is create-time only — the PUT does not act on it, so
            // sending it would be a control that lies (issue #27).
            body.persistent = !!valOf(win, '#persist');
        }
        // Always sent: a BLANKED passthrough field must drop the stored
        // passthrough, which an omitted field could never say (#34).
        // cr3.mounts review 3 (9): an untouched field sends the stored bytes
        // (a hand-written trailing VT/NBSP is the line's, never trimmed off);
        // only what the operator typed is trimmed.
        var extraRaw = '' + (valOf(win, '#extraOptions') || '');
        body.extraOptions = (isEdit && win._storedPassthrough !== undefined && extraRaw === win._storedPassthrough)
            ? extraRaw : extraRaw.trim();
        if (type === 'cifs') {
            var user = ('' + (valOf(win, '#credUser') || '')).trim();
            var passFld = win.down('#credPass');
            var pass = passFld ? passFld.getValue() : '';
            // A password manager can fill this field inside the PVE origin; only a
            // typed/pasted secret counts as a rotation on edit (issue #23).
            var passTyped = !!(passFld && passFld._userTyped);
            if (!isEdit) {
                // Create: credentials are OPTIONAL — a server may allow guest
                // access. Both BLANK sends no credentials block at all (the
                // daemon writes `guest`); exactly ONE filled is a half-typed
                // pair the schema would refuse, so it is caught here, before
                // the job, with the guidance the daemon cannot give (it sees
                // only what was sent).
                if (!!user !== !!pass) {
                    ANAS.alertMsg('Invalid input', t('Enter both the SMB username and password, or leave both blank for guest access.'));
                    return;
                }
                if (user && pass) {
                    var creds = { username: user, password: pass };
                    if (dom) { creds.domain = dom; }
                    body.credentials = creds;
                }
            } else if (pass && passTyped) {
                // Edit: only ROTATE when a new password is entered. Username and
                // password travel together (the creds file needs both, and the
                // schema requires both). A blank (or merely autofilled) password
                // means "keep the existing credentials" — omit the block so the
                // daemon leaves the 0600 creds file untouched. (Domain still
                // round-trips as a mount option.)
                var creds2 = { username: user, password: pass };
                if (dom) { creds2.domain = dom; }
                body.credentials = creds2;
            }
        }

        ANAS.runJob({
            node: node,
            method: isEdit ? 'put' : 'post',
            path: isEdit ? ('/mounts/' + encMp(mountpoint)) : '/mounts',
            body: body,
            view: win,
            failTitle: isEdit ? 'Save failed' : 'Add failed',
            successMsg: (isEdit ? t('Mount saved') : t('Mount added')) + ': ' + mountpoint,
            onComplete: function () {
                if (!win.destroyed && !win.destroying) {
                    win.close();
                }
                loadMounts(view, node);
                loadMountDetail(view, node, mountpoint);
            },
        });
    }

    // ---- Poll loop control (visibility-gated) ------------------------------

    function startPolling(view, node) {
        var grid = mountsGridOf(view);
        if (!grid || grid.destroyed || grid.destroying) {
            return;
        }
        stopPolling(view);
        try {
            view._anasTimer = setInterval(function () {
                try {
                    var g = mountsGridOf(view);
                    if (!g || g.destroyed || g.destroying) {
                        stopPolling(view);
                        return;
                    }
                    if (typeof document !== 'undefined' && document.hidden) {
                        return;
                    }
                    if (typeof g.isVisible === 'function' && !g.isVisible()) {
                        return;
                    }
                    loadMounts(view, node, true);
                } catch (tickErr) {
                    ANAS.warn('mounts poll tick failed: ' + ANAS.errText(tickErr));
                }
            }, POLL_MS);
        } catch (e) {
            ANAS.warn('mounts interval start failed: ' + ANAS.errText(e));
        }
    }

    function stopPolling(view) {
        try {
            if (view && view._anasTimer) {
                clearInterval(view._anasTimer);
                view._anasTimer = null;
            }
        } catch (e) {
            // non-fatal
        }
    }

    function cleanup(view) {
        stopPolling(view);
        try {
            if (view && view._anasVisHandler && typeof document !== 'undefined'
                && document.removeEventListener) {
                document.removeEventListener('visibilitychange', view._anasVisHandler);
                view._anasVisHandler = null;
            }
        } catch (e) {
            // non-fatal
        }
    }

    // ---- View --------------------------------------------------------------

    function mountsView(node) {
        var store = Ext.create('Ext.data.Store', {
            fields: [
                'mountpoint', 'source', 'type', 'state',
                { name: 'persistent', type: 'auto' },
                { name: 'pveManaged', type: 'auto' },
                { name: 'pveStorages', type: 'auto' },
                { name: 'ahrManaged', type: 'auto' },
                { name: 'managedBy', type: 'auto' },
                { name: 'remote', type: 'auto' },
                { name: 'size', type: 'auto' },
                { name: 'used', type: 'auto' },
                { name: 'automount', type: 'auto' },
                // cr4.conf D-21: the row's warnings, rendered on the Mountpoint
                // cell (additive; absent on an old daemon).
                { name: 'warnings', type: 'auto' },
                { name: 'raw', type: 'auto' },
                // Story iscsi.6: the iSCSI LUN whose image file sits under this
                // mountpoint. AUTO field — absent on old daemons leaves get()
                // undefined and nothing is gated (version-skew ruling).
                { name: 'heldByLun', type: 'auto' },
            ],
            data: [],
            sorters: [{ property: 'mountpoint', direction: 'ASC' }],
        });

        var tbar = [
            {
                text: t('Reload'),
                cls: 'anas-btn-refresh anas-btn-mount-refresh',
                iconCls: 'fa fa-refresh',
                handler: function (btn) {
                    loadMounts(btn.up('#mountsView'), node);
                },
            },
            {
                text: t('Add Remote Share…'),
                cls: 'anas-btn-mount-add',
                iconCls: 'fa fa-plus',
                handler: function (btn) {
                    openMountEdit(btn.up('#mountsView'), node, null);
                },
            },
            '-',
            {
                text: t('Unmount'),
                itemId: 'mountToggle',
                cls: 'anas-btn-mount-toggle',
                iconCls: 'fa fa-stop',
                disabled: true,
                handler: function (btn) {
                    var view = btn.up('#mountsView');
                    mountToggle(view, node, selectedMount(mountsGridOf(view)));
                },
            },
            {
                text: t('Edit'),
                itemId: 'mountEdit',
                cls: 'anas-btn-mount-edit',
                iconCls: 'fa fa-pencil',
                disabled: true,
                handler: function (btn) {
                    var view = btn.up('#mountsView');
                    var rec = selectedMount(mountsGridOf(view));
                    openMountEdit(view, node, rec ? rec.getData() : null);
                },
            },
            {
                text: t('Disable'),
                itemId: 'mountDisable',
                cls: 'anas-btn-mount-disable',
                iconCls: 'fa fa-ban',
                disabled: true,
                handler: function (btn) {
                    var view = btn.up('#mountsView');
                    mountEnableDisable(view, node, selectedMount(mountsGridOf(view)));
                },
            },
            {
                text: t('Remove'),
                itemId: 'mountRemove',
                cls: 'anas-btn-mount-remove',
                iconCls: 'fa fa-trash',
                disabled: true,
                handler: function (btn) {
                    var view = btn.up('#mountsView');
                    removeMount(view, node, selectedMount(mountsGridOf(view)));
                },
            },
        ];

        return {
            xtype: 'panel',
            itemId: 'mountsView',
            cls: 'anas-view anas-view-mounts',
            title: t('Mounts'),
            layout: { type: 'vbox', align: 'stretch' },
            border: false,
            items: [
                {
                    xtype: 'gridpanel',
                    itemId: 'mountsGrid',
                    cls: 'anas-grid-mounts',
                    flex: 1,
                    border: false,
                    store: store,
                    selModel: { mode: 'SINGLE' },
                    emptyText: t('No mounts found'),
                    // cr3.mounts follow-up (3): shown by loadMounts when the
                    // daemon says the kernel mount table could not be read.
                    dockedItems: [{
                        xtype: 'component',
                        dock: 'top',
                        itemId: 'mountsTableNotice',
                        cls: 'anas-mounts-table-notice',
                        hidden: true,
                        padding: '6 10',
                        html: '<span style="color:var(--anas-warn,#b06a12);">'
                            + '<i class="fa fa-exclamation-triangle" style="margin-right:5px;"></i>'
                            + enc(t('ANAS could not read the kernel mount table (findmnt). Whether anything is mounted is unknown, and mounts that are not in /etc/fstab cannot be listed until it can be read.'))
                            + '</span>',
                    }, {
                        // ahr.ro: shown by loadMounts while the list response
                        // carries ahrConfUnreadable (its html is built per
                        // load, so the notice hides again without the field).
                        xtype: 'component',
                        dock: 'top',
                        itemId: 'mountsAhrConfNotice',
                        cls: 'anas-mounts-ahr-conf-notice',
                        hidden: true,
                        padding: '6 10',
                        html: '',
                    }],
                    viewConfig: {
                        getRowClass: function (record) {
                            try {
                                return isPveManaged(record) ? 'anas-mount-pve-row'
                                    : (isAhrManaged(record) ? 'anas-mount-ahr-row' : '');
                            } catch (e) {
                                return '';
                            }
                        },
                    },
                    columns: [
                        {
                            text: t('Mountpoint'), dataIndex: 'mountpoint',
                            flex: 1, minWidth: 200, renderer: renderMountpoint,
                        },
                        {
                            text: t('Source'), dataIndex: 'source',
                            flex: 1, minWidth: 180, sortable: false, menuDisabled: true,
                            renderer: renderSource,
                        },
                        {
                            text: t('Type'), dataIndex: 'type', width: 100,
                            renderer: renderType,
                        },
                        {
                            text: t('Managed by'), dataIndex: 'managedBy', width: 110,
                            align: 'center', menuDisabled: true, renderer: renderManagedBy,
                        },
                        {
                            text: t('State'), dataIndex: 'state', width: 150,
                            align: 'center', renderer: renderState,
                        },
                        {
                            text: t('Capacity'), dataIndex: 'used', width: 160,
                            sortable: false, menuDisabled: true, renderer: renderCapacity,
                        },
                        {
                            text: t('Persist'), dataIndex: 'persistent', width: 110,
                            align: 'center', menuDisabled: true, renderer: renderPersisted,
                        },
                    ],
                    tbar: ANAS.tbar(tbar),
                    listeners: {
                        selectionchange: function (selModel, selected) {
                            var grid = this;
                            // Ignore the transient empty selection fired by
                            // loadData during a poll refresh — loadMounts
                            // restores selection and detail itself.
                            if (grid.anasReloading && !(selected && selected.length)) {
                                return;
                            }
                            updateButtons(grid);
                            var view = grid.up('#mountsView');
                            var rec = (selected && selected.length) ? selected[0] : null;
                            loadMountDetail(view, node, rec ? rec.get('mountpoint') : null);
                        },
                        itemdblclick: function (grid, rec) {
                            // cr3.mounts M4: the row double-click opens Edit only
                            // when the Edit button would — the SAME gate
                            // (updateButtons), so a disabled line is never
                            // edited (the daemon refuses it too).
                            if (!rec || !canEditRec(rec)) {
                                return;
                            }
                            openMountEdit(grid.up('#mountsView'), node, rec.getData());
                        },
                    },
                },
                {
                    xtype: 'panel',
                    itemId: 'mountDetail',
                    cls: 'anas-mount-detail',
                    height: 240,
                    border: false,
                    scrollable: true,
                    bodyStyle: 'border-top:1px solid var(--anas-line,#dfe3e8);',
                    html: detailHint(),
                },
            ],
            listeners: {
                afterrender: function (view) {
                    loadMounts(view, node);
                    startPolling(view, node);
                    try {
                        view._anasVisHandler = function () {
                            try {
                                if (document.hidden) {
                                    stopPolling(view);
                                } else if (typeof view.isVisible === 'function' && view.isVisible()) {
                                    startPolling(view, node);
                                }
                            } catch (e2) {
                                // non-fatal
                            }
                        };
                        if (typeof document !== 'undefined' && document.addEventListener) {
                            document.addEventListener('visibilitychange', view._anasVisHandler);
                        }
                    } catch (e3) {
                        // non-fatal
                    }
                },
                activate: function (view) {
                    loadMounts(view, node);
                    startPolling(view, node);
                },
                deactivate: function (view) {
                    stopPolling(view);
                },
                show: function (view) {
                    startPolling(view, node);
                },
                hide: function (view) {
                    stopPolling(view);
                },
                beforedestroy: function (view) {
                    cleanup(view);
                },
                destroy: function (view) {
                    cleanup(view);
                },
            },
        };
    }

    // ---- View registration -------------------------------------------------

    ANAS.views['mounts'] = {
        itemId: 'anas-mounts',
        text: t('Mounts'),
        iconCls: 'fa fa-plug',
        factory: function (node) {
            try {
                return mountsView(node);
            } catch (e) {
                ANAS.warn('mounts view failed: ' + ANAS.errText(e));
                return ANAS.errorPanel(ANAS.errText(e));
            }
        },
    };
})();
