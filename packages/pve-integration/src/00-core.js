/*
 * ANAS — Proxmox VE web UI integration: core.
 *
 * Namespace (window.ANAS), fail-open helpers, small formatters, and the menu
 * injection machinery. This is the foundation every per-view file builds on.
 *
 * The panels follow the Ceph model: native ExtJS injected into pve-manager,
 * talking to the ANAS gateway on the same host (PVEAuthCookie flows
 * automatically — same host, cookies ignore ports). No iframe, no handoff.
 *
 * DESIGN CONTRACT — this file must FAIL OPEN. The PVE UI must never break
 * because of ANAS. Everything is try/catch-guarded and every ExtJS / PVE /
 * Proxmox internal we touch is feature-detected. Worst case: the ANAS section
 * simply does not appear, plus one console.warn.
 *
 * Plain ES5 to match PVE's compiled ExtJS bundle — no build step, no deps.
 */
(function () {
    'use strict';

    var ANAS = window.ANAS || (window.ANAS = {});

    // View registry: per-view files assign ANAS.views['pools'] = { ... };
    // 90-register wires these into the node menu in a fixed order.
    if (!ANAS.views) {
        ANAS.views = {};
    }

    // Credential fields opt out of password-manager autofill (issue #23: a
    // username/secret pair in a dialog is exactly the shape managers fill in).
    // Spread into every credential field config: 'user' for the name side,
    // 'secret' for the password side. Each attribute earns its place:
    //
    // - autocomplete: 'new-password' is the one hint browsers reliably honour
    //   on password inputs (bare 'off' is advisory on a text input next to a
    //   password input and routinely ignored).
    // - data-1p-ignore / data-lpignore / data-bwignore: the per-vendor
    //   skip-flags — 1Password, LastPass, Bitwarden. Managers ignore
    //   autocomplete entirely; they key on the label/name and honour only
    //   their own attribute.
    // - readonly (user side only) + onfocus: managers skip readonly inputs,
    //   and onfocus drops the attribute the moment the operator engages the
    //   field. readonly blocks user TYPING only — ExtJS setValue() writes the
    //   DOM value directly, so a dialog that pre-fills the saved username on
    //   edit (e.g. the CIFS credential tier, the CHAP userid fields) still
    //   displays it untouched.
    ANAS.noAutofill = {
        user: { inputAttrTpl: 'autocomplete="off" data-1p-ignore data-lpignore="true" data-bwignore="true" readonly onfocus="this.removeAttribute(\'readonly\')"' },
        secret: { inputAttrTpl: 'autocomplete="new-password" data-1p-ignore data-lpignore="true" data-bwignore="true"' },
    };

    // ---- Fail-open helpers -------------------------------------------------

    ANAS.warn = function (msg) {
        try {
            if (typeof console !== 'undefined' && console.warn) {
                console.warn('[ANAS] ' + msg);
            }
        } catch (e) {
            // Nothing we can do — stay silent rather than break the page.
        }
    };

    ANAS.errText = function (e) {
        return (e && e.message) ? e.message : ('' + e);
    };

    // gettext when PVE provides it, identity otherwise.
    ANAS.t = function (str) {
        try {
            if (typeof gettext === 'function') {
                return gettext(str);
            }
        } catch (e) {
            // fall through
        }
        return str;
    };

    // HTML-encode for safe interpolation into markup. Prefers ExtJS's encoder
    // (matches PVE); on any failure falls back to escaping the four dangerous
    // characters directly. Fail-open: always returns an escaped string.
    ANAS.enc = function (s) {
        try {
            return Ext.String.htmlEncode('' + s);
        } catch (e) {
            return ('' + s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
                .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
        }
    };

    // Save a text file in the operator's browser (cr5.zv: the damaged-file
    // list). Built and saved client-side — nothing is written on the node.
    // Returns true when the download started, false when the browser would
    // not offer one (the caller says so). Fail-open, never throws.
    ANAS.downloadTextFile = function (filename, text) {
        try {
            var BlobCtor = (typeof window !== 'undefined' && window.Blob)
                || (typeof Blob !== 'undefined' ? Blob : null);
            var urls = (typeof window !== 'undefined' && window.URL)
                || (typeof URL !== 'undefined' ? URL : null);
            if (!BlobCtor || !urls || typeof urls.createObjectURL !== 'function'
                || typeof document === 'undefined' || !document.body) {
                return false;
            }
            var url = urls.createObjectURL(new BlobCtor([text], {
                type: 'text/plain;charset=utf-8',
            }));
            var a = document.createElement('a');
            a.href = url;
            a.download = filename;
            a.style.display = 'none';
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            setTimeout(function () {
                try {
                    urls.revokeObjectURL(url);
                } catch (eR) {
                    // the object URL is released with the page either way
                }
            }, 1000);
            return true;
        } catch (e) {
            ANAS.warn('text download failed: ' + ANAS.errText(e));
            return false;
        }
    };

    // One notice for the units a list reply said ANAS could not read — the
    // backup, cloud sync and replication grids (`unreadableTasks`) and the
    // snapshot schedule grid (`unreadableSchedules`), each row `{ name, reason }`.
    // `noun` is the caller's already-translated plural ("Backup tasks"); the
    // count and the rows follow it. A row with no name is skipped, not drawn
    // blank. Buttons cannot act on those units, so the note says they are not
    // listed below and cannot be run, edited or deleted. Empty string when
    // there is nothing to name — the panels hide the note on that.
    ANAS.unreadableUnitsHtml = function (list, noun) {
        var items = [];
        var src;
        try {
            src = Object.prototype.toString.call(list) === '[object Array]' ? list : [];
        } catch (eList) {
            src = [];
        }
        for (var i = 0; i < src.length; i++) {
            var u = src[i] || {};
            if (typeof u.name !== 'string' || !u.name) {
                continue;
            }
            items.push('<li><span style="font-family:monospace;">' + ANAS.enc(u.name) + '</span>: '
                + ANAS.enc(typeof u.reason === 'string' && u.reason ? u.reason : ANAS.t('the reason was not given')) + '</li>');
        }
        if (!items.length) {
            return '';
        }
        return '<div style="font-size:12px;color:var(--anas-danger,#c23b2c);">'
            + '<i class="fa fa-exclamation-triangle" style="margin-right:6px;"></i>'
            + ANAS.enc(noun + ' ' + ANAS.t('that could not be read') + ' (' + items.length + '). '
                + ANAS.t('They are not listed below and cannot be run, edited or deleted from here until their units can be read'))
            + ':<ul style="margin:4px 0 0 18px;padding:0;">' + items.join('') + '</ul></div>';
    };

    // Put that notice into a panel's component (or hide it when there is
    // nothing to say) — the four grids share the lookup, so each panel names
    // only its component and its noun. `scope.down` finds the component
    // anywhere under it; a panel without it is a no-op, never a broken view.
    ANAS.showUnreadableNote = function (scope, itemId, list, noun) {
        var note = null;
        try {
            note = scope && scope.down ? scope.down('#' + itemId) : null;
        } catch (eDown) {
            note = null;
        }
        if (!note) {
            return;
        }
        try {
            var html = ANAS.unreadableUnitsHtml(list, noun);
            note.update(html);
            note.setHidden(!html);
        } catch (eShow) {
            ANAS.warn(itemId + ' note failed: ' + ANAS.errText(eShow));
        }
    };

    // A grid whose load failed says so above its rows: what could not be read,
    // the reason, and what the rows below are — the last successful read, or
    // nothing at all ("the list is unknown, not empty"). Rows already shown
    // stay (dimmed, said to be possibly out of date); with none the grid's
    // empty text is withheld, because a failed read is not an empty list. A
    // later good load (err null) hides the line and restores the empty text.
    // The line is the hidden top-docked `loadFail` component from
    // `ANAS.loadFailCfg`. Fail-open: any ExtJS failure leaves the page standing.
    ANAS.showLoadState = function (grid, what, err) {
        if (!grid || grid.destroyed || grid.destroying) {
            return;
        }
        var bar = null;
        var view = null;
        try {
            bar = grid.down('#loadFail');
            view = grid.getView();
        } catch (eFind) {
            bar = null;
        }
        if (view && grid._anasEmptyText === undefined) {
            grid._anasEmptyText = view.emptyText;
        }
        var failed = err !== undefined && err !== null;
        var rows = 0;
        try {
            rows = grid.getStore().getCount();
        } catch (eCount) {
            rows = 0;
        }
        try {
            if (failed) {
                var reason = ANAS.errText(err);
                var tail = rows
                    ? ANAS.t('the rows below are from the last successful read and may be out of date.')
                    : ANAS.t('the list is unknown, not empty.');
                if (bar) {
                    bar.update('<span style="color:var(--anas-danger,#c23b2c);">'
                        + '<i class="fa fa-exclamation-triangle" aria-hidden="true" style="margin-right:6px;"></i>'
                        + ANAS.enc(what + ' ' + ANAS.t('could not be read') + ': ' + reason + ' — ' + tail)
                        + '</span>');
                    bar.show();
                }
                if (typeof grid.addCls === 'function') {
                    grid.addCls('anas-load-failed');
                }
                if (view) {
                    view.emptyText = '';
                    if (typeof view.setStyle === 'function') {
                        view.setStyle('opacity', rows ? '0.6' : '1');
                    }
                    if (typeof view.refresh === 'function') {
                        view.refresh();
                    }
                }
            } else {
                if (bar) {
                    bar.hide();
                }
                if (typeof grid.removeCls === 'function') {
                    grid.removeCls('anas-load-failed');
                }
                if (view) {
                    view.emptyText = grid._anasEmptyText;
                    if (typeof view.setStyle === 'function') {
                        view.setStyle('opacity', '1');
                    }
                }
            }
        } catch (eShow) {
            ANAS.warn('load state failed for ' + what + ': ' + ANAS.errText(eShow));
        }
    };

    // The hidden top-docked line a grid shows its load failure in
    // (ANAS.showLoadState): itemId 'loadFail', found by `grid.down`.
    ANAS.loadFailCfg = function () {
        return {
            xtype: 'component',
            dock: 'top',
            itemId: 'loadFail',
            cls: 'anas-load-fail',
            hidden: true,
            padding: '6 10',
            html: ''
        };
    };

    // ---- Formatters --------------------------------------------------------

    // Human-readable byte size. Prefers Proxmox's own formatter (identical
    // units across the UI); falls back to a local IEC implementation.
    ANAS.formatBytes = function (bytes) {
        if (bytes === undefined || bytes === null || isNaN(bytes)) {
            return '';
        }
        try {
            if (typeof Proxmox !== 'undefined' && Proxmox.Utils
                && typeof Proxmox.Utils.format_size === 'function') {
                return Proxmox.Utils.format_size(bytes);
            }
        } catch (e) {
            // fall through to local implementation
        }
        var units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB', 'EiB'];
        var order = 0;
        var size = Number(bytes);
        while (size >= 1024 && order < units.length - 1) {
            size = size / 1024;
            order++;
        }
        return size.toFixed(order === 0 ? 0 : 2) + ' ' + units[order];
    };

    ANAS.formatPercent = function (value) {
        if (value === undefined || value === null || isNaN(value)) {
            return '';
        }
        return Number(value).toFixed(0) + '%';
    };

    ANAS.formatBool = function (value) {
        try {
            if (typeof Proxmox !== 'undefined' && Proxmox.Utils
                && typeof Proxmox.Utils.format_boolean === 'function') {
                return Proxmox.Utils.format_boolean(value);
            }
        } catch (e) {
            // fall through
        }
        return value ? ANAS.t('Yes') : ANAS.t('No');
    };

    // Human duration from milliseconds: "45s", "12m 3s", "1h 2m", "2d 3h".
    // Shared so every "how long / how old" line on every view reads alike.
    ANAS.formatDuration = function (ms) {
        var n = Number(ms);
        if (isNaN(n) || n < 0) {
            return '';
        }
        var s = Math.round(n / 1000);
        if (s < 60) {
            return s + 's';
        }
        var m = Math.floor(s / 60); s = s % 60;
        if (m < 60) {
            return m + 'm ' + s + 's';
        }
        var h = Math.floor(m / 60); m = m % 60;
        if (h < 24) {
            return h + 'h ' + m + 'm';
        }
        var d = Math.floor(h / 24); h = h % 24;
        return d + 'd ' + h + 'h';
    };

    // Relative "<age> ago" from an ISO timestamp or epoch-ms: "45s ago",
    // "just now" under 10 s, never negative. '' when the input is absent or
    // unparsable — callers simply omit the clause (disks.1's "SMART read <age>
    // ago" and "as of <age>", the dashboard's job times).
    ANAS.ago = function (when) {
        if (when === undefined || when === null || when === '') {
            return '';
        }
        var ms = typeof when === 'number' ? when : Date.parse('' + when);
        if (isNaN(ms)) {
            return '';
        }
        var delta = Date.now() - ms;
        if (delta < 0) {
            delta = 0;
        }
        if (delta < 10000) {
            return ANAS.t('just now');
        }
        var dur = ANAS.formatDuration(delta);
        return dur === '' ? '' : dur + ' ' + ANAS.t('ago');
    };

    // The name ONE vdev leaf answers to — its device-path basename
    // (`ata-SSD-part1`, `sdb2`), falling back to the leaf id when the daemon
    // reports no path. Single source of truth for every dialog that hands the
    // daemon a leaf (Remove vdev…, Expand / Replace): `disk.id` has had its
    // `-partN` suffix stripped to name the DISK, so on a split device — one SSD
    // carrying the log on -part1 and the cache on -part2 — every leaf carries
    // the SAME id, and a token spelled that way names all of them (GitHub #66).
    // The daemon refuses such a token rather than guessing, so what the dialog
    // shows and what it sends must both be this.
    ANAS.vdevLeafName = function (disk) {
        var path = (disk && disk.path) || '';
        if (path) {
            var cut = path.lastIndexOf('/');
            return cut === -1 ? path : path.slice(cut + 1);
        }
        return (disk && disk.id) || '';
    };

    // Translate a POSIX octal mode ("0644", "755", "0000") into a human-readable
    // form: the symbolic triad string ("rw-r--r--") plus a plain-English gloss
    // ("Owner: read & write · Group: read · Others: read"). Single source of
    // truth for every octal-mode display in the UI (CIFS file_mode/dir_mode today,
    // dataset POSIX perms tomorrow). Accepts 3- or 4-digit octal (the leading
    // special-bit digit of a 4-digit value is ignored for the rwx view); any
    // invalid input returns { valid:false } with empty strings so callers can
    // degrade gracefully as the operator types. Pure and side-effect-free.
    ANAS.fmtMode = function (octal) {
        var s = ('' + (octal === undefined || octal === null ? '' : octal)).trim();
        if (!/^[0-7]{3,4}$/.test(s)) {
            return { valid: false, octal: s, symbolic: '', plain: '' };
        }
        // Use the last three digits (owner/group/other); a 4-digit value's
        // leading setuid/setgid/sticky bit does not change the rwx triads.
        var triaDigits = s.slice(s.length - 3);
        var who = [ANAS.t('Owner'), ANAS.t('Group'), ANAS.t('Others')];
        var symbolic = '';
        var glossParts = [];
        for (var i = 0; i < 3; i++) {
            var d = parseInt(triaDigits.charAt(i), 8);
            symbolic += (d & 4 ? 'r' : '-') + (d & 2 ? 'w' : '-') + (d & 1 ? 'x' : '-');
            var perms = [];
            if (d & 4) { perms.push(ANAS.t('read')); }
            if (d & 2) { perms.push(ANAS.t('write')); }
            if (d & 1) { perms.push(ANAS.t('execute')); }
            var desc = perms.length ? perms.join(' & ') : ANAS.t('no access');
            glossParts.push(who[i] + ': ' + desc);
        }
        return { valid: true, octal: s, symbolic: symbolic, plain: glossParts.join(' · ') };
    };

    // ---- Notification mode (16.12 backup / 9.4 snapshots + replication) ----
    // Three views now offer the SAME per-task knob, so the combo and its
    // normalizer live here ONCE — the Backup, Snapshots and Replication dialogs
    // must read identically (parallel construction), and three copies of a
    // two-value enum would drift. The DEFAULT is per-family and passed in:
    // backup defaults to 'always' (vzdump parity), snapshots and replication to
    // 'on-failure' (a schedule can fire every 15 minutes).
    ANAS.notifyMode = {
        // Normalize whatever the daemon sent (or nothing at all) to a mode.
        // An ABSENT value is the family's default — which is exactly what a task
        // stored before the field existed reads back as.
        of: function (value, dflt) {
            var fallback = dflt === 'always' ? 'always' : 'on-failure';
            var s = ('' + (value === undefined || value === null ? '' : value)).toLowerCase();
            if (s === 'always') {
                return 'always';
            }
            if (s === 'on-failure') {
                return 'on-failure';
            }
            return fallback;
        },

        // The combo itself. `cfg` carries the per-view bits: itemId, cls, value.
        field: function (cfg) {
            cfg = cfg || {};
            return {
                xtype: 'combobox',
                itemId: cfg.itemId || 'notifyMode',
                cls: cfg.cls,
                fieldLabel: cfg.fieldLabel || ANAS.t('Notification mode'),
                store: [
                    ['always', ANAS.t('Always')],
                    ['on-failure', ANAS.t('On failure')]
                ],
                queryMode: 'local',
                editable: false,
                forceSelection: true,
                allowBlank: false,
                value: cfg.value
            };
        },

        // A detail view's "Notifications" row — the mode in the words the dialog
        // uses. (Backup's own detail says the same thing plus its off-week-skip
        // caveat, which no other family has, so it keeps its own sentence.)
        rowHtml: function (mode, what, type) {
            var text = mode === 'on-failure'
                ? ANAS.t('on failure — only a failed ' + what + ', or one that completed with warnings, notifies')
                : ANAS.t('always — every ' + what + ' notifies, including a successful one');
            return ANAS.enc(text) + ' <span style="color:var(--anas-muted,gray);font-size:0.9em;">'
                + ANAS.enc(ANAS.t('— delivered by the Proxmox notification system (type ' + type + ')'))
                + '</span>';
        },

        // The muted hint under the combo. `what` names the thing that runs
        // ("run", "fire") and `type` the PVE notification type it is delivered
        // as, so each view says the same sentence about its own events.
        hintHtml: function (what, type) {
            return '<span style="color:var(--anas-muted,gray);font-size:11px;">'
                + ANAS.enc(ANAS.t('A finished ' + what + ' notifies through the Proxmox notification system '
                    + '(type ' + type + ') — the same matchers and targets the rest of PVE uses. '
                    + '"Always" also mails a ' + what + ' that succeeded; "On failure" mails only a failed '
                    + what + ' or one that completed with warnings.'))
                + '</span>';
        }
    };

    // Render a ZFS pool/vdev state with a coloured Font Awesome icon, mirroring
    // PVE's own render_zfs_health column style. Extends it with SUSPENDED.
    ANAS.renderState = function (value) {
        if (value === undefined || value === null || value === '') {
            return '';
        }
        var iconCls = 'question-circle';
        switch (value) {
            case 'ONLINE':
            case 'AVAIL':
            case 'INUSE':
                iconCls = 'check-circle good';
                break;
            case 'DEGRADED':
            case 'REMOVED':
                iconCls = 'exclamation-circle warning';
                break;
            case 'FAULTED':
            case 'OFFLINE':
            case 'UNAVAIL':
            case 'SUSPENDED':
                iconCls = 'times-circle critical';
                break;
            default:
                // unknown → question mark
        }
        try {
            return '<i class="fa fa-' + iconCls + '"></i> ' + Ext.String.htmlEncode(value);
        } catch (e) {
            return '' + value;
        }
    };

    // A value of a daemon enum this loaded page can render, or null when it
    // cannot. The panel runs in the browser and the daemon on each node, and
    // a PVE cluster upgrades the two independently — so a value the page has
    // never heard of must render as unknown, never as the alarm or the
    // advice of a known value (cr4.panels2 D-27/P-10). `known` is a map
    // whose OWN keys are the values the page names; a value the map carries
    // only through its prototype is not one of them.
    //
    // An absent value (undefined, null, '') is null as well: it is not a
    // value at all, and each caller answers for its own field's optionality
    // — a required field missing is unknown to the caller, an optional one
    // keeps its documented default arm.
    ANAS.knownEnum = function (value, known) {
        if (value === undefined || value === null || value === '') {
            return null;
        }
        var v = '' + value;
        return (known && Object.prototype.hasOwnProperty.call(known, v)) ? v : null;
    };

    // Brief success notification: Ext.toast when available, else a msgbox.
    // Body is HTML-encoded by default; use ANAS.toastHtml for deliberate markup.
    ANAS.toast = function (msg) {
        var enc = ANAS.enc(msg);
        try {
            if (typeof Ext !== 'undefined' && typeof Ext.toast === 'function') {
                Ext.toast(enc);
                return;
            }
        } catch (e) {
            // fall through
        }
        try {
            Ext.Msg.alert(ANAS.t('Success'), enc);
        } catch (e2) {
            ANAS.warn(msg);
        }
    };

    // Toast with raw HTML body. Caller must encode every interpolated value.
    ANAS.toastHtml = function (msg) {
        try {
            if (typeof Ext !== 'undefined' && typeof Ext.toast === 'function') {
                Ext.toast(msg);
                return;
            }
        } catch (e) {
            // fall through
        }
        try {
            Ext.Msg.alert(ANAS.t('Success'), msg);
        } catch (e2) {
            ANAS.warn(msg);
        }
    };

    // Fail-open error alert: translate the TITLE, encode the body by default.
    // The single home for the `try { Ext.Msg.alert(t(title), msg) } catch`
    // idiom that every view used to redefine locally. Bodies are encoded (callers
    // that want HTML use ANAS.alertHtml); only the title is t()'d.
    ANAS.alertMsg = function (title, msg) {
        var enc = ANAS.enc(msg);
        try {
            Ext.Msg.alert(ANAS.t(title), enc);
        } catch (e) {
            ANAS.warn(msg);
        }
    };

    // Alert with raw HTML body. Caller must encode every interpolated value.
    ANAS.alertHtml = function (title, html) {
        try {
            Ext.Msg.alert(ANAS.t(title), html);
        } catch (e) {
            ANAS.warn(html);
        }
    };

    // A panel config that displays an error message — used as the fail-open
    // fallback when a view factory throws, so a broken view degrades to a
    // message instead of breaking the PVE content area.
    ANAS.errorPanel = function (msg) {
        return {
            xtype: 'panel',
            cls: 'anas-view anas-view-error',
            bodyPadding: 20,
            border: false,
            scrollable: true,
            html: '<h2>' + Ext.String.htmlEncode(ANAS.t('ANAS view error'))
                + '</h2><p>' + Ext.String.htmlEncode(msg || '') + '</p>',
        };
    };

    // Toolbar config with overflow handling. A plain `tbar` array
    // gives ExtJS's default toolbar, which has NO overflow handling — when the
    // window is narrow the buttons are clipped instead of collapsing into the
    // standard `»` overflow menu. PVE's own views opt in per view, and we must
    // NOT override Ext.toolbar.Toolbar globally (that would change Proxmox's
    // own UI), so every ANAS grid/window builds its toolbar through this one
    // helper. `overflowHandler: 'menu'` is the ExtJS 7 spelling; PVE ships the
    // ExtJS 7 bundle (this integration runs in pve-manager's page).
    ANAS.tbar = function (items) {
        return {
            xtype: 'toolbar',
            overflowHandler: 'menu',
            items: items,
        };
    };

    // ---- Menu injection machinery -----------------------------------------

    // Inject the ANAS group + child items into an already-initialised
    // PVE.node.Config. We augment the finished menu structure (tree store +
    // savedItems) that PVE.panel.Config built in callParent, mirroring exactly
    // what PVE produces for a group (e.g. Ceph). `order` is the list of view
    // keys to render, in order; missing keys are skipped.
    ANAS.injectMenu = function (cfg, order) {
        var store = cfg && cfg.store;
        var savedItems = cfg && cfg.savedItems;
        if (!store || typeof store.getRoot !== 'function' || !savedItems) {
            throw new Error('config panel internals unavailable');
        }
        if (typeof Ext === 'undefined' || typeof Ext.create !== 'function') {
            throw new Error('Ext.create unavailable');
        }

        var nodename = cfg.pveSelNode && cfg.pveSelNode.data && cfg.pveSelNode.data.node;
        if (!nodename) {
            throw new Error('no node name');
        }

        var root = store.getRoot();
        if (typeof root.findChild !== 'function') {
            throw new Error('tree root unusable');
        }
        // Idempotent: never inject twice into the same panel.
        if (root.findChild('id', 'anas', false)) {
            return;
        }

        // Collect the registered views in the requested order, skipping any
        // that are not present (partial installs / merges still work).
        var entries = [];
        var i;
        for (i = 0; i < order.length; i++) {
            var view = ANAS.views[order[i]];
            if (view && view.itemId && typeof view.factory === 'function') {
                entries.push(view);
            }
        }
        if (!entries.length) {
            return;
        }

        var group = Ext.create('Ext.data.TreeModel', {
            id: 'anas',
            text: 'ANAS',
            iconCls: 'fa fa-database',
            leaf: false,
            // Expanded from the start: clicking a group with no card of its own
            // does not toggle expansion in PVE's config treelist (mirrors
            // Ceph's expandedOnInit behavior).
            expanded: true,
        });
        root.appendChild(group);

        for (i = 0; i < entries.length; i++) {
            var card = ANAS.makeCard(nodename, entries[i]);
            savedItems[card.itemId] = card;
            group.appendChild(Ext.create('Ext.data.TreeModel', {
                id: card.itemId,
                text: entries[i].text,
                iconCls: entries[i].iconCls,
                leaf: true,
            }));
        }
    };

    // Build the content-area card for one view: a fit panel wrapping the view's
    // factory in the not-installed probe. Its own function scope captures node
    // and view so the closure is correct regardless of loop iteration.
    ANAS.makeCard = function (node, view) {
        var factory = function () {
            return view.factory(node);
        };
        return {
            xtype: 'panel',
            itemId: view.itemId,
            // Marker so overlays (e.g. the Pool Composer) can find the ANAS
            // content-region card and size themselves to it, not the viewport.
            cls: 'anas-view-card',
            title: view.text,
            iconCls: view.iconCls,
            layout: 'fit',
            border: 0,
            items: [ANAS.withInstallCheck(node, factory)],
        };
    };

    // Install the prototype patch that injects our menu group whenever a node
    // Config panel initialises. Direct prototype patch with the original
    // captured in a closure — deliberately NOT Ext.override (callParent inside a
    // runtime override resolves against the override's absent class hierarchy
    // and crashes node panel construction with "null (reading 'apply')").
    // Calling the captured original directly has no resolution machinery to
    // fail, so PVE's own init path is untouched and only our guarded injection
    // can degrade. Idempotent — patches at most once.
    ANAS.installMenu = function (order) {
        if (typeof PVE === 'undefined' || !PVE.node || !PVE.node.Config
            || !PVE.node.Config.prototype
            || typeof PVE.node.Config.prototype.initComponent !== 'function') {
            throw new Error('PVE.node.Config unavailable');
        }
        var proto = PVE.node.Config.prototype;
        if (proto.anasMenuPatched) {
            return;
        }
        var origInitComponent = proto.initComponent;
        proto.initComponent = function () {
            origInitComponent.apply(this, arguments);
            try {
                ANAS.injectMenu(this, order);
            } catch (e) {
                ANAS.warn('menu injection failed: ' + ANAS.errText(e));
            }
        };
        proto.anasMenuPatched = true;
    };
})();
