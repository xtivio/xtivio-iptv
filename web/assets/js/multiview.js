/* multiview.js - Multiview (1.0.15.5): several live channels on one screen, sound from the focused tile only.
 * Tiles: Windows plays each in its own <video> (hls.js or mpegts.js, through the shell proxy). Android uses one native
 * player per tile through AndroidBridge.mv* when the build has it (1.0.15.6). The number of tiles is the device limit:
 * the bridge reports it, Windows allows 4. Live channels only. ES5. */
var Multiview = (function () {
    'use strict';

    var tiles = [];          // { ch, wrap, video, label, state, hls, mpegts, native, seq, retried }
    var focusIdx = 0;
    var layoutPick = {};     // chosen layout index per tile count
    var open = false;

    function $id(id) { return document.getElementById(id); }
    function T2(key, fb) { try { var v = T(key); if (v && v !== key) return v; } catch (e) {} return fb; }
    function mk(tag, cls, text) {
        var e = document.createElement(tag);
        if (cls) e.className = cls;
        if (text !== undefined && text !== null) e.textContent = text;
        return e;
    }
    function bridge() { try { return window.AndroidBridge || null; } catch (e) { return null; } }
    function hasNative() { var b = bridge(); return !!(b && typeof b.mvPlay === 'function'); }
    function isWindows() { return !!window.XtivioWindows; }

    /* How many tiles this device can decode at once. */
    function maxTiles() {
        var n = 0;
        try { var b = bridge(); if (b && typeof b.mvMaxTiles === 'function') n = parseInt(b.mvMaxTiles(), 10) || 0; } catch (e) {}
        if (!n && isWindows()) n = 4;
        if (n > 6) n = 6;
        return n;
    }
    function available() { return maxTiles() >= 2; }

    /* ---------- layouts: rectangles in percent, [x, y, w, h] ---------- */
    function gridRects(n, cols) {
        var rows = Math.ceil(n / cols), out = [], i = 0, r, c, inRow, w, h = 100 / rows;
        for (r = 0; r < rows; r++) {
            inRow = Math.min(cols, n - r * cols);
            w = 100 / inRow;
            for (c = 0; c < inRow; c++) { out.push([c * w, r * h, w, h]); i++; }
        }
        return out;
    }
    /* One big tile (about two thirds) with the others in a strip beside (L) or below (T) it. */
    function bigRects(n, side) {
        var out = [], k = n - 1, i;
        if (side === 'L') {
            out.push([0, 0, 66.67, 100]);
            for (i = 0; i < k; i++) out.push([66.67, i * (100 / k), 33.33, 100 / k]);
        } else {
            out.push([0, 0, 100, 66.67]);
            for (i = 0; i < k; i++) out.push([i * (100 / k), 66.67, 100 / k, 33.33]);
        }
        return out;
    }
    function layoutsFor(n) {
        if (n <= 1) return [{ id: 'one', big: false, rects: [[0, 0, 100, 100]] }];
        if (n === 2) return [{ id: 'cols', big: false, rects: gridRects(2, 2) }, { id: 'rows', big: false, rects: gridRects(2, 1) }];
        var cols = Math.ceil(Math.sqrt(n));
        var list = [];
        if (n === 3) list.push({ id: 'g3', big: false, rects: gridRects(3, 3) });
        else list.push({ id: 'g' + cols, big: false, rects: gridRects(n, cols) });
        list.push({ id: 'bigL', big: true, rects: bigRects(n, 'L') });
        list.push({ id: 'bigT', big: true, rects: bigRects(n, 'T') });
        return list;
    }
    function currentLayout() {
        var list = layoutsFor(tiles.length);
        var i = layoutPick[tiles.length] || 0;
        if (i >= list.length) i = 0;
        return list[i];
    }

    /* ---------- tile playback ---------- */
    function destroyEngine(t) {
        if (t.tmo) { clearTimeout(t.tmo); t.tmo = null; }
        try { if (t.feed) { t.feed.remove(); t.feed = null; } } catch (eF) {}
        try { if (t.hls) { t.hls.destroy(); } } catch (e) {}
        try { if (t.mpegts) { t.mpegts.pause(); t.mpegts.unload(); t.mpegts.detachMediaElement(); t.mpegts.destroy(); } } catch (e2) {}
        t.hls = null; t.mpegts = null;
        try { if (t.video) { t.video.onerror = null; t.video.onplaying = null; t.video.pause(); t.video.removeAttribute('src'); t.video.load(); } } catch (e3) {}
        if (t.native) { try { bridge().mvStop(t.id); } catch (e4) {} t.native = false; }
    }
    function setState(t, st, msg) {
        t.state = st;
        if (!t.stateEl) return;
        if (st === 'paused') { t.stateEl.className = 'mv-state mv-state-paused'; t.stateEl.textContent = T2('mv_paused', 'Paused'); return; }
        t.stateEl.className = 'mv-state mv-state-' + st;
        t.stateEl.textContent = st === 'loading' ? T2('ui_loading_stream', 'Loading stream...')
            : st === 'error' ? (msg || T2('mv_failed', 'Could not play this channel'))
            : st === 'empty' ? ('+  ' + T2('mv_select_channel', 'Select a channel')) : '';
    }
    /* Pause one tile. Resuming a live stream jumps back to the live edge (the tile starts again). */
    function togglePause(t) {
        if (!t || !t.ch) return;
        if (t.paused) {
            t.paused = false;
            // A short pause resumes from the player's buffer (the picture carries on where it stopped, a little behind live).
            // A long one would run past what the stream still offers, so that jumps to the live edge instead.
            if (Date.now() - (t.pausedAt || 0) <= 15000) {
                try {
                    if (t.native) { var b2 = bridge(); if (b2 && typeof b2.mvPause === 'function') b2.mvPause(t.id, false); }
                    else if (t.video) { var pr = t.video.play(); if (pr && pr['catch']) pr['catch'](function () {}); }
                    setState(t, 'ok');
                } catch (e0) { startTile(t); }
            } else { startTile(t); }
            refreshPauseBtn();
            return;
        }
        if (t.state === 'empty' || t.state === 'error') return;
        t.paused = true;
        t.pausedAt = Date.now();
        if (t.tmo) { clearTimeout(t.tmo); t.tmo = null; }
        try {
            if (t.native) { var b = bridge(); if (b && typeof b.mvPause === 'function') b.mvPause(t.id, true); }
            else if (t.video) t.video.pause();
        } catch (e) {}
        setState(t, 'paused');
        refreshPauseBtn();
    }
    function refreshPauseBtn() {
        var b = $id('mvPauseBtn'), t = tiles[focusIdx];
        if (!b) return;
        var on = !!(t && t.paused);
        b.textContent = on ? T2('mv_resume', 'Resume') : T2('mv_pause', 'Pause');
    }
    function startTile(t) {
        t.paused = false;
        refreshPauseBtn();
        destroyEngine(t);
        if (!t.ch) { setState(t, 'empty'); return; }
        var seq = ++t.seq;
        setState(t, 'loading');
        Player.resolveUrl(t.ch).then(function (url) {
            if (seq !== t.seq || !open) return;
            if (!url) { setState(t, 'error'); return; }
            // Same order as the normal player: the channel's own address first (Xtream: .m3u8), then its fallback (.ts).
            var urls = [String(url)];
            if (t.ch.fallbackUrl && t.ch.fallbackUrl !== url) urls.push(String(t.ch.fallbackUrl));
            if (shareOn() && urls.length > 1 && Player.isHlsStream(urls[0]) && !Player.isHlsStream(urls[1])) urls.reverse();
            t.queue = [];
            for (var u = 0; u < urls.length; u++) t.queue.push({ url: urls[u], alt: false });
            // Last resort per address: the other engine (the plain video element) when the first try used hls.js or mpegts.
            if (!hasNative()) {
                for (var u2 = 0; u2 < urls.length; u2++) { if (autoEngine(urls[u2]) !== 'native') t.queue.push({ url: urls[u2], alt: true }); }
            }
            playNext(t, seq);
        }, function () { if (seq === t.seq) setState(t, 'error'); });
    }
    /* Experimental connection sharing (Android native tiles): live .ts first, since only MPEG-TS can share. */
    var shareFailed = false;
    function shareOn() {
        try {
            if (shareFailed || !(Store.getSettings() || {}).mvShare) return false;
            if (hasNative()) return typeof bridge().mvShare === 'function';
            return isWindows() && !!window.ConnShare;
        } catch (e) { return false; }
    }
    /* Windows connection sharing: the screen's mpegts.js player reads from the shared feed instead of the network. */
    function createSharedPlayer(t, seq) {
        var v = t.video;
        t.mpegts = window.mpegts.createPlayer({ type: 'mpegts', isLive: true, url: 'xtivio-share://' + t.id },
            { enableWorker: false, enableStashBuffer: true, stashInitialSize: 1024 * 1024, liveBufferLatencyChasing: false, autoCleanupSourceBuffer: true, customLoader: t.feed.loaderClass });
        t.mpegts.attachMediaElement(v);
        t.mpegts.on('error', function () { fail(t, seq); });
        t.mpegts.load();
    }
    function onShareEvent(t, seq, ev) {
        if (seq !== t.seq || !open) return;
        if (ev.type === 'gap') {              // away longer than the panel's buffer reaches back: restart from the new data
            try { if (t.mpegts) { t.mpegts.destroy(); t.mpegts = null; } } catch (e) {}
            try { createSharedPlayer(t, seq); t.mpegts && t.video.play && t.video.play(); } catch (e2) {}
        } else if (ev.type === 'tile-failed') {
            setState(t, 'error');
        } else if (ev.type === 'unsupported') {
            shareFailed = true;
            try { UI.toast(T('mv_share_unsupported')); } catch (e3) {}
            for (var k = 0; k < tiles.length; k++) { if (tiles[k].ch && !tiles[k].paused) { tiles[k].retried = false; startTile(tiles[k]); } }
        }
    }
    function autoEngine(url) {
        var isHls = Player.isHlsStream(url);
        var raw = /\.(mp4|mkv|avi|webm|mov|m4v)(\?|$)/i.test(url);
        if (isHls && typeof Hls !== 'undefined' && Hls.isSupported && Hls.isSupported()) return 'hls';
        if (!isHls && !raw && isWindows() && window.mpegts && window.mpegts.isSupported && window.mpegts.isSupported()) return 'mpegts';
        return 'native';
    }
    /* Start the next address in the tile's queue; false when there is none left. */
    function playNext(t, seq) {
        if (seq !== t.seq || !open) return true;
        var item = t.queue && t.queue.shift();
        if (!item) return false;
        var url = item.url;
        destroyEngine(t);
        setState(t, 'loading');
        if (t.tmo) { clearTimeout(t.tmo); t.tmo = null; }
        if (hasNative()) {
            t.native = true;
            try { document.documentElement.setAttribute('data-mv-native', '1'); } catch (e0) {}
            try { bridge().mvPlay(t.id, url); } catch (e) { return playNext(t, seq); }
            t.tmo = setTimeout(function () { if (seq === t.seq && t.state === 'loading') fail(t, seq); }, 15000);
            layout();
            applyAudio();
            return true;
        }
        var v = t.video;
        v.muted = true;
        // The mpegts.js library is loaded on demand (Windows only); a .ts tile needs it before its engine is chosen.
        if (isWindows() && !item.alt && !Player.isHlsStream(url) && !(window.mpegts && window.mpegts.createPlayer) && Player.loadMpegtsLib && !t.libTried) {
            t.libTried = true; t.queue.unshift(item);
            Player.loadMpegtsLib(function () { playNext(t, seq); });
            return true;
        }
        var eng = item.alt ? 'native' : autoEngine(url);
        if (eng === 'hls') {
            t.hls = new Hls({ maxBufferLength: 8 });
            t.hls.on(Hls.Events.ERROR, function (ev, d) { if (d && d.fatal) fail(t, seq); });
            t.hls.loadSource(Player.shellUrl(url));
            t.hls.attachMedia(v);
        } else if (eng === 'mpegts' && shareOn() && window.ConnShare && (t.feed = ConnShare.add(t.id, url, function () { return v.currentTime || 0; }, function (ev) { onShareEvent(t, seq, ev); }))) {
            createSharedPlayer(t, seq);
        } else if (eng === 'mpegts') {
            t.mpegts = window.mpegts.createPlayer({ type: 'mpegts', isLive: true, url: Player.shellUrl(url) },
                { enableWorker: false, enableStashBuffer: true, stashInitialSize: 1024 * 1024, liveBufferLatencyChasing: false, autoCleanupSourceBuffer: true });
            t.mpegts.attachMediaElement(v);
            t.mpegts.on('error', function () { fail(t, seq); });
            t.mpegts.load();
        } else {
            v.src = Player.shellUrl(url);
        }
        v.onplaying = function () { if (seq === t.seq && !t.paused) { if (t.tmo) { clearTimeout(t.tmo); t.tmo = null; } setState(t, 'ok'); } };
        v.onerror = function () { fail(t, seq); };
        try { var pr = v.play(); if (pr && pr['catch']) pr['catch'](function () {}); } catch (e2) {}
        // No picture after 12 s counts as a failure of this address.
        // A shared screen waits for its turn on the one connection, so it gets longer before it counts as failed.
        t.tmo = setTimeout(function () { if (seq === t.seq && t.state === 'loading') fail(t, seq); }, t.feed ? 30000 : 12000);
        applyAudio();
        return true;
    }
    function fail(t, seq) {
        if (seq !== t.seq || t.paused) return;
        if (t.tmo) { clearTimeout(t.tmo); t.tmo = null; }
        if (playNext(t, seq)) return;       // the next address (the .ts link) gets its turn first
        if (!t.retried) {                   // then one quiet retry from the start: a live link often fails once while it warms up
            t.retried = true;
            setTimeout(function () { if (seq === t.seq && open) startTile(t); }, 1500);
            return;
        }
        destroyEngine(t);
        setState(t, 'error');
    }

    /* Only the focused tile has sound. */
    function applyAudio() {
        for (var i = 0; i < tiles.length; i++) {
            var on = (i === focusIdx);
            tiles[i].wrap.className = tiles[i].wrap.className.replace(/\s*mv-audio/g, '') + (on ? ' mv-audio' : '');
            try { tiles[i].video.muted = !on; tiles[i].video.volume = on ? 1 : 0; } catch (e) {}
            if (tiles[i].native) { try { bridge().mvVolume(tiles[i].id, on ? 1 : 0); } catch (e2) {} }
        }
    }

    /* ---------- DOM ---------- */
    function area() { return $id('mvArea'); }
    function layout() {
        var a = area();
        if (!a) return;
        var lay = currentLayout();
        var order = [], i;
        // Big layouts: the focused tile takes the big slot; the others keep their order.
        if (lay.big) { order.push(focusIdx); for (i = 0; i < tiles.length; i++) if (i !== focusIdx) order.push(i); }
        else for (i = 0; i < tiles.length; i++) order.push(i);
        var ar = a.getBoundingClientRect();
        for (i = 0; i < order.length; i++) {
            var t = tiles[order[i]], r = lay.rects[i];
            if (!t || !r) continue;
            var s = t.wrap.style;
            s.left = r[0] + '%'; s.top = r[1] + '%'; s.width = r[2] + '%'; s.height = r[3] + '%';
            t.rect = { x: ar.left + ar.width * r[0] / 100, y: ar.top + ar.height * r[1] / 100, w: ar.width * r[2] / 100, h: ar.height * r[3] / 100 };
            if (t.native) { try { bridge().mvBounds(t.id, Math.round(t.rect.x + 3), Math.round(t.rect.y + 3), Math.round(t.rect.w - 6), Math.round(t.rect.h - 6)); } catch (e) {} }
        }
        var lb = $id('mvLayoutBtn');
        if (lb) lb.style.display = layoutsFor(tiles.length).length > 1 ? '' : 'none';
        var ad = $id('mvAddBtn'); if (ad) ad.style.display = tiles.length < maxTiles() ? '' : 'none';
        var rm = $id('mvRemoveBtn'); if (rm) rm.style.display = tiles.length > 1 ? '' : 'none';
    }
    function nameOf(ch) { return ch ? ((window.Util && Util.cleanseDisplayName) ? Util.cleanseDisplayName(ch.name || '') : (ch.name || '')) : ''; }
    function refreshLabel(t) { if (t.label) t.label.textContent = nameOf(t.ch); }

    var nextId = 1;
    function addTile(ch) {
        var a = area();
        if (!a || tiles.length >= maxTiles()) return null;
        var id = nextId++;
        var wrap = mk('div', 'mv-tile focusable');
        wrap.setAttribute('tabindex', '-1');
        wrap.setAttribute('data-focus-key', 'mv-tile-' + id);
        var v = document.createElement('video');
        v.className = 'mv-video'; v.muted = true; v.setAttribute('playsinline', ''); v.autoplay = true;
        var label = mk('div', 'mv-label');
        var stateEl = mk('div', 'mv-state');
        var spk = mk('div', 'mv-spk', '♫');
        wrap.appendChild(v); wrap.appendChild(label); wrap.appendChild(stateEl); wrap.appendChild(spk);
        a.appendChild(wrap);
        var t = { id: id, ch: ch || null, wrap: wrap, video: v, label: label, stateEl: stateEl, state: '', seq: 0, retried: false, native: false };
        tiles.push(t);
        wrap.addEventListener('focus', function () { setFocus(tiles.indexOf(t)); });
        wrap.addEventListener('click', function () {
            if (!t.ch) pickChannel(t); else { setFocus(tiles.indexOf(t)); }
        });
        refreshLabel(t);
        if (ch) startTile(t); else setState(t, 'empty');
        layout();
        return t;
    }
    function removeTile(i) {
        var t = tiles[i];
        if (!t || tiles.length <= 1) return;
        t.seq++;
        destroyEngine(t);
        if (t.wrap.parentNode) t.wrap.parentNode.removeChild(t.wrap);
        tiles.splice(i, 1);
        if (focusIdx >= tiles.length) focusIdx = tiles.length - 1;
        layout(); applyAudio();
        focusTile(focusIdx);
    }
    function setFocus(i) {
        if (i < 0 || i >= tiles.length) return;
        var changed = (i !== focusIdx);
        focusIdx = i;
        applyAudio();
        refreshPauseBtn();
        if (changed && currentLayout().big) layout();
    }
    function focusTile(i) {
        var t = tiles[i];
        try { if (t && window.Focus) Focus.focus(t.wrap); } catch (e) {}
    }

    /* ---------- channel picker: Favorites first, then every category ---------- */
    function liveFavorites() {
        var out = [], favs = [];
        try { favs = Store.getFavorites() || []; } catch (e) {}
        for (var i = 0; i < favs.length; i++) {
            var f = favs[i];
            if (!f || f.type === 'vod' || f.type === 'series' || f.type === 'movies' || f.type === 'movie') continue;
            if (!f.url && f.type !== 'stalker') continue;
            out.push(f);
        }
        return out;
    }
    function allLive() {
        try {
            if (UI.isStalkerMode && UI.isStalkerMode()) return UI.getStalkerChannels ? UI.getStalkerChannels() : [];
            return UI.getChannels ? UI.getChannels() : [];
        } catch (e) { return []; }
    }
    function channelPicker(items, title, t) {
        var rows = [];
        for (var j = 0; j < items.length; j++) rows.push(nameOf(items[j]) || '?');
        UI.openListPicker({
            title: title, items: rows, selected: -1, filterable: true, wrapRows: true,
            filterPlaceholder: T2('ui_ph_filter_categories', 'Filter...'),
            onSelect: function (idx) { setChannel(t, items[idx]); }
        });
    }
    function pickChannelModal(t) {
        var favs = liveFavorites();
        var labels = [], loaders = [], i;
        if (favs.length) {
            labels.push('\u2605 ' + T2('ui_favorites', 'Favorites') + ' (' + favs.length + ')');
            loaders.push(function (cb) { cb(favs); });
        }
        var sp = (UI.isStalkerMode && UI.isStalkerMode() && UI.stalkerPickerData) ? UI.stalkerPickerData() : null;
        if (sp) {
            // Stalker: genres first; a genre's channels come from the whole-list load when it has finished,
            // from a genre already opened, or from the portal on demand.
            (function (genres) {
                for (var g = 0; g < genres.length; g++) (function (genre) {
                    if (!genre || genre.id === undefined || genre.id === null) return;
                    labels.push(String(genre.title || genre.id));
                    loaders.push(function (cb) {
                        var fresh = UI.stalkerPickerData() || sp, list = null, k;
                        if (String(genre.id) === '*' && fresh.all) list = fresh.all;
                        else if (fresh.byGenre && fresh.byGenre[genre.id] && fresh.byGenre[genre.id].length) list = fresh.byGenre[genre.id];
                        else if (fresh.all) { list = []; for (k = 0; k < fresh.all.length; k++) if (String(fresh.all[k].stalkerGenreId) === String(genre.id)) list.push(fresh.all[k]); }
                        if (list && list.length) { cb(list); return; }
                        try { UI.toast(T2('ui_loading_stream', 'Loading...'), 'ok'); } catch (e0) {}
                        UI.fetchStalkerGenreChannels(genre, function (err, chans) {
                            if (err || !chans.length) { try { UI.toast(T2('mv_no_channels', 'No live channels to pick from'), 'err'); } catch (e1) {} return; }
                            cb(chans);
                        });
                    });
                })(genres[g]);
            })(sp.genres);
        } else {
            var cats = {}, names = [], list = allLive();
            for (i = 0; i < list.length; i++) {
                var c = list[i];
                if (c.type === 'movies' || c.type === 'series') continue;
                var k2 = c.category || 'Uncategorized';
                if (!cats[k2]) { cats[k2] = []; names.push(k2); }
                cats[k2].push(c);
            }
            for (i = 0; i < names.length; i++) (function (n) {
                labels.push(n + ' (' + cats[n].length + ')');
                loaders.push(function (cb) { cb(cats[n]); });
            })(names[i]);
        }
        if (!labels.length) { try { UI.toast(T2('mv_no_channels', 'No live channels to pick from'), 'err'); } catch (e) {} return; }
        if (labels.length === 1) { loaders[0](function (items) { channelPicker(items, T2('mv_pick_channel', 'Pick a channel'), t); }); return; }
        UI.openListPicker({
            title: T2('mv_pick_source', 'Pick from'), items: labels, selected: favs.length ? 0 : -1, filterable: true, wrapRows: true,
            onSelect: function (idx) { setTimeout(function () { loaders[idx](function (items) { channelPicker(items, labels[idx], t); }); }, 0); }
        });
    }
    function setChannel(t, ch) {
        if (!t || !ch) return;
        // A copy: a Stalker link resolved for a tile must not be saved on the shared channel object.
        var copy = {}, k;
        for (k in ch) { if (Object.prototype.hasOwnProperty.call(ch, k)) copy[k] = ch[k]; }
        t.ch = copy; t.retried = false;
        refreshLabel(t);
        startTile(t);
        focusTile(tiles.indexOf(t));
    }

    /* ---------- channel pick: the normal Live TV screen (cards or list, whichever the person uses) ---------- */
    var picking = null;
    /* The Live TV page keeps its category column when it is shown again, so after a playlist switch it still listed the old
     * playlist's channels until Live was opened from the side menu. When the channel list (or Stalker mode) differs from the
     * one this page was last built for, show Live with a full rebuild. */
    var liveBuiltFor = null, liveBuiltStalker = null;
    function showLive() {
        var ref = null, st = false;
        try { ref = UI.getChannels ? UI.getChannels() : null; st = !!(UI.isStalkerMode && UI.isStalkerMode()); } catch (e) {}
        var fresh = (ref !== liveBuiltFor) || (st !== liveBuiltStalker);
        liveBuiltFor = ref; liveBuiltStalker = st;
        UI.showSection('livetv', fresh);
    }
    function stopAllEngines() {
        try { document.documentElement.removeAttribute('data-mv-native'); } catch (e0) {}
        for (var i = 0; i < tiles.length; i++) { tiles[i].seq++; destroyEngine(tiles[i]); }
        try { var b = bridge(); if (b && typeof b.mvStopAll === 'function') b.mvStopAll(); } catch (e) {}
    }
    function pickChannel(t) {
        var i = tiles.indexOf(t);
        if (i < 0) return;
        picking = { idx: i, wasEmpty: !t.ch };
        open = false;
        stopAllEngines();                       // the Live TV page covers the tiles; they restart when the person comes back
        UI.showScreen('home');
        showLive();
        try { UI.toast(T('mv_pick_hint', { n: i + 1 })); } catch (e) {}
    }
    function isPicking() { return !!picking; }
    /* Back to the tiles, every tile with a channel starts again (staggered so the decoders are not hit at once). */
    function resumeTiles(focus) {
        open = true;
        try { if (window.LiveTopMiniPlayer && LiveTopMiniPlayer.stop) LiveTopMiniPlayer.stop(); } catch (e) {}
        try { Player.stop(); } catch (e2) {}
        UI.showScreen('multiview');
        focusIdx = Math.max(0, Math.min(focus, tiles.length - 1));
        layout();
        for (var i = 0; i < tiles.length; i++) {
            (function (t, n) {
                if (!t.ch) { setState(t, 'empty'); return; }
                setTimeout(function () { if (open && tiles.indexOf(t) >= 0) startTile(t); }, n * 150);
            })(tiles[i], i);
        }
        applyAudio();
        refreshPauseBtn();
        setTimeout(function () { focusTile(focusIdx); }, 60);
    }
    /* Called by UI.tryPlay when a live channel is chosen while picking. */
    function pickDone(ch) {
        var p = picking;
        if (!p) return false;
        picking = null;
        var t = tiles[p.idx];
        if (t && ch) {
            var copy = {}, k;
            for (k in ch) { if (Object.prototype.hasOwnProperty.call(ch, k)) copy[k] = ch[k]; }
            t.ch = copy; t.retried = false; t.paused = false;
            refreshLabel(t);
        }
        resumeTiles(p.idx);
        return true;
    }
    function cancelPick() {
        var p = picking;
        if (!p) return;
        picking = null;
        var t = tiles[p.idx];
        if (p.wasEmpty && t && !t.ch && tiles.length > 1) {      // a screen added just for this pick goes away again
            if (t.wrap.parentNode) t.wrap.parentNode.removeChild(t.wrap);
            tiles.splice(p.idx, 1);
            p.idx = Math.max(0, p.idx - 1);
        }
        resumeTiles(p.idx);
    }

    /* ---------- notice: every screen is a connection to the provider ---------- */
    function noticeOff() { try { return !!(Store.getSettings() || {}).mvNoticeOff; } catch (e) { return false; } }
    function showNotice(done) {
        var body = document.createElement('div');
        body.className = 'resume-modal-body';
        var msg = document.createElement('div');
        msg.className = 'modal-body';
        msg.textContent = T('mv_notice_body');
        body.appendChild(msg);
        var actions = document.createElement('div');
        actions.className = 'resume-modal-actions';
        function btn(key, label, fn) {
            var b = document.createElement('button');
            b.className = 'btn focusable';
            b.setAttribute('tabindex', '-1');
            b.setAttribute('data-focus-key', key);
            b.textContent = label;
            b.addEventListener('click', fn);
            actions.appendChild(b);
        }
        btn('mvn-ok', T('mv_notice_ok'), function () { UI.closeModal(); if (done) done(); });
        btn('mvn-off', T('mv_notice_dismiss'), function () {
            try { var st = Store.getSettings() || {}; st.mvNoticeOff = true; Store.setSettings(st); } catch (e) {}
            UI.closeModal();
            if (done) done();
        });
        body.appendChild(actions);
        UI.openModal({ title: T('mv_notice_title'), bodyEl: body, cancelText: false });
        var card = document.querySelector('#modalLayer .modal-card');
        if (card) card.classList.add('resume-modal-card');
        var ok = document.getElementById('modalOk');
        if (ok && ok.parentNode) ok.parentNode.removeChild(ok);
        setTimeout(function () { try { Focus.focusKey('mvn-ok'); } catch (e) {} }, 100);
    }

    /* ---------- screen open / close ---------- */
    function ensureDom() {
        var a = area();
        if (!a) return false;
        return true;
    }
    function bindButtons() {
        var b;
        b = $id('mvAddBtn'); if (b && !b._mv) { b._mv = 1; b.addEventListener('click', function () {
            if (tiles.length >= maxTiles()) { try { UI.toast(T('mv_max_reached', { n: maxTiles() }), 'err'); } catch (e) {} return; }
            var t = addTile(null); if (t) { focusIdx = tiles.length - 1; applyAudio(); pickChannel(t); }
        }); }
        b = $id('mvRemoveBtn'); if (b && !b._mv) { b._mv = 1; b.addEventListener('click', function () { removeTile(focusIdx); }); }
        b = $id('mvLayoutBtn'); if (b && !b._mv) { b._mv = 1; b.addEventListener('click', function () {
            var n = tiles.length, cnt = layoutsFor(n).length;
            layoutPick[n] = ((layoutPick[n] || 0) + 1) % cnt;
            layout();
        }); }
        b = $id('mvPauseBtn'); if (b && !b._mv) { b._mv = 1; b.addEventListener('click', function () { togglePause(tiles[focusIdx]); }); }
        b = $id('mvChangeBtn'); if (b && !b._mv) { b._mv = 1; b.addEventListener('click', function () { if (tiles[focusIdx]) pickChannel(tiles[focusIdx]); }); }
        b = $id('mvCloseBtn'); if (b && !b._mv) { b._mv = 1; b.addEventListener('click', function () { close(); }); }
    }
    function openScreen(firstCh) {
        if (picking) { cancelPick(); return; }       // the sidebar button while choosing a channel: back to the tiles
        if (!available() || !ensureDom()) return;
        bindButtons();
        try { if (window.LiveTopMiniPlayer && LiveTopMiniPlayer.stop) LiveTopMiniPlayer.stop(); } catch (e) {}
        try { Player.stop(); } catch (e2) {}
        open = true;
        tiles = []; focusIdx = 0;
        area().innerHTML = '';
        UI.showScreen('multiview');
        try { if (hasNative() && typeof bridge().mvShare === 'function') bridge().mvShare(shareOn()); } catch (e3) {}
        var t0 = addTile(firstCh || null);
        addTile(null);
        applyAudio();
        setTimeout(function () {
            layout(); focusTile(0);
            var first = function () { if (open && t0 && !t0.ch) pickChannel(t0); };
            if (noticeOff()) first(); else showNotice(first);
        }, 60);
        if (!window._mvResize) { window._mvResize = 1; window.addEventListener('resize', function () { if (open) layout(); }); }
    }
    function close() {
        if (!open) return;
        open = false;
        try { document.documentElement.removeAttribute('data-mv-native'); } catch (e0) {}
        for (var i = 0; i < tiles.length; i++) { tiles[i].seq++; destroyEngine(tiles[i]); }
        try { var b = bridge(); if (b && typeof b.mvStopAll === 'function') b.mvStopAll(); } catch (e) {}
        tiles = [];
        if (area()) area().innerHTML = '';
        UI.showScreen('home');
        showLive();
    }
    function isOpen() { return open; }

    /* State pushed by the native tile players (Android). */
    window.XtivioMv = {
        onState: function (id, st, msg) {
            if (st === 'share-unsupported') {
                // This provider cannot share one connection: every screen goes back to its own connection.
                shareFailed = true;
                try { UI.toast(T('mv_share_unsupported')); } catch (e0) {}
                for (var k = 0; k < tiles.length; k++) { if (tiles[k].ch && !tiles[k].paused) { tiles[k].retried = false; startTile(tiles[k]); } }
                return;
            }
            for (var i = 0; i < tiles.length; i++) {
                if (tiles[i].id === id) {
                    if (tiles[i].paused) return;
                    if (st === 'error') { fail(tiles[i], tiles[i].seq); return; }   // native failure: next address, then retry, then error
                    if (st === 'playing' || st === 'ok') { if (tiles[i].tmo) { clearTimeout(tiles[i].tmo); tiles[i].tmo = null; } }
                    setState(tiles[i], st === 'playing' ? 'ok' : st, msg); return;
                }
            }
        }
    };

    return {
        open: openScreen, close: close, isOpen: isOpen, isPicking: isPicking, pickDone: pickDone, cancelPick: cancelPick, available: available, maxTiles: maxTiles,
        layoutsFor: layoutsFor, _tiles: function () { return tiles; }, _focus: function () { return focusIdx; }
    };
})();
