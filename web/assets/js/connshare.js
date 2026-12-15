/* Connection sharing for Multiview on Windows (experimental, off by default): several live .ts screens of one
 * provider share ONE provider connection. The Android version is ConnectionBroker.kt; both are ports of
 * tools-package/rig/mux-model.js (tested against a simulated one-connection panel). Change all three together.
 *
 * Many panels answer a fresh live .ts request with a fast burst of what they have buffered before they settle into
 * real time. A visit opens a channel, takes the burst and closes again; the next visit goes to the screen with the
 * least unplayed video. A fresh connection starts in the past, so its first packets repeat what the screen already
 * has: they are dropped packet by packet and the new video is joined on. If nothing repeats (the screen was away
 * longer than the panel's buffer reaches back) that is a gap and the screen restarts from the new data.
 * Panels that do not burst, or whose connections never repeat each other, are reported as unsupported.
 *
 * Use: var feed = ConnShare.add(id, url, getPlayedSeconds, onEvent); the mpegts.js player gets
 * { customLoader: feed.loaderClass } and the screen is removed with feed.remove(). ES5 only. */
var ConnShare = (function () {
    var TARGET_SEC = 20, URGENT_SEC = 2.5, MIN_AFTER_URGENT = 4, MAX_VISIT_MS = 12000, NO_DATA_MS = 8000, INDEX_MAX = 120000;
    var brokers = {};          // one broker per provider host
    var offHosts = {};         // hosts that turned out not to share (session only)

    function hostOf(u) { var m = /^https?:\/\/([^\/:?#]+)/i.exec(String(u)); return m ? m[1].toLowerCase() : ''; }
    function pktKey(d, o) {
        var h1 = 0x811c9dc5 | 0, h2 = 0x01000193 | 0;
        for (var i = 0; i < 188; i++) { var c = d[o + i]; h1 = Math.imul(h1 ^ c, 0x01000193); h2 = Math.imul(h2 + c + 0x9e3779b9, 0x85ebca6b) ^ (h1 >>> 7); }
        return (h1 >>> 0) + '/' + (h2 >>> 0);
    }
    function concat(a, b) { if (!a.length) return b; var r = new Uint8Array(a.length + b.length); r.set(a, 0); r.set(b, a.length); return r; }

    /* ---- one screen's side ---- */
    function Feed(id, url, getPlayed, onEvent) {
        this.id = id; this.url = url; this.getPlayed = getPlayed || function () { return 0; }; this.onEvent = onEvent || function () {};
        this.index = {}; this.indexSize = 0; this.order = [];
        this.firstPts = null; this.lastPts = null; this.vpid = -1;
        this.pending = []; this.loader = null;
        this.visits = 0; this.fails = 0; this.closed = false; this.broker = null;
        var self = this;
        // The class handed to mpegts.js (config.customLoader): it only forwards what the broker collected.
        this.loaderClass = function () {
            this.type = 'xtivio-share'; this.needStashBuffer = true; this._self = self; this._byte = 0;
            this.onContentLengthKnown = null; this.onURLRedirect = null; this.onDataArrival = null; this.onComplete = null; this.onError = null;
        };
        this.loaderClass.isSupported = function () { return true; };
        this.loaderClass.prototype.isWorking = function () { return !self.closed && self.loader === this; };
        this.loaderClass.prototype.open = function () { self.loader = this; self.flush(); };
        this.loaderClass.prototype.abort = function () { if (self.loader === this) self.loader = null; };
        this.loaderClass.prototype.destroy = function () { if (self.loader === this) self.loader = null; };
    }
    /* Unplayed content in seconds: picture time received minus the picture time the screen has played. */
    Feed.prototype.reserveSec = function () {
        if (this.firstPts === null || this.lastPts === null) return 0;
        var s = (this.lastPts - this.firstPts) / 90000 - this.getPlayed();
        return s < 0 ? 0 : s;
    };
    Feed.prototype.remember = function (k) {
        if (!this.index[k]) { this.index[k] = 1; this.indexSize++; }
        this.order.push(k);
        if (this.order.length > INDEX_MAX) { var old = this.order.shift(); if (this.index[old]) { delete this.index[old]; this.indexSize--; } }
    };
    Feed.prototype.push = function (u8) { this.pending.push(u8); this.flush(); };
    Feed.prototype.flush = function () {
        var l = this.loader;
        if (!l || !l.onDataArrival) return;
        while (this.pending.length) {
            var c = this.pending.shift();
            var ab = c.buffer.slice(c.byteOffset, c.byteOffset + c.byteLength);
            var at = l._byte; l._byte += ab.byteLength;
            try { l.onDataArrival(ab, at, l._byte); } catch (e) {}
        }
    };
    Feed.prototype.restartFresh = function () {      // gap: forget what was received; the screen restarts from new data
        this.pending = []; this.index = {}; this.indexSize = 0; this.order = []; this.firstPts = null; this.lastPts = null;
    };
    Feed.prototype.remove = function () { this.closed = true; if (this.broker) this.broker.remove(this.id); };
    Feed.prototype.ptsOf = function (d, i) {
        var pusi = (d[i + 1] & 0x40) !== 0, pid = ((d[i + 1] & 0x1f) << 8) | d[i + 2], afc = (d[i + 3] >> 4) & 3, off = i + 4;
        if (!pusi || !(afc & 1)) return null;
        if (afc & 2) off += 1 + d[i + 4];
        if (off + 14 > i + 188 || d[off] !== 0 || d[off + 1] !== 0 || d[off + 2] !== 1 || d[off + 3] < 0xe0 || d[off + 3] > 0xef) return null;
        if (this.vpid < 0) this.vpid = pid;
        if (pid !== this.vpid || !(d[off + 7] & 0x80)) return null;
        return ((d[off + 9] & 0x0e) * 536870912) + (d[off + 10] * 4194304) + ((d[off + 11] & 0xfe) * 16384) + (d[off + 12] * 128) + (d[off + 13] >> 1);
    };

    /* ---- one visit's packet filter ---- */
    function Visit(feed) { this.feed = feed; this.carry = new Uint8Array(0); this.synced = false; this.skipping = true; this.dups = 0; this.gap = false; this.hadIndex = feed.indexSize > 0; }
    Visit.prototype.process = function (chunk) {
        var f = this.feed, d = concat(this.carry, chunk), i = 0, outParts = [], outLen = 0;
        if (!this.synced) {
            while (i + 376 < d.length && !(d[i] === 0x47 && d[i + 188] === 0x47 && d[i + 376] === 0x47)) i++;
            if (i + 376 >= d.length) { this.carry = d.subarray(i); return null; }
            this.synced = true;
        }
        while (i + 188 <= d.length) {
            if (d[i] !== 0x47) { this.synced = false; i++; continue; }
            var pid = ((d[i + 1] & 0x1f) << 8) | d[i + 2];
            if (pid !== 0x1fff) {
                var k = pktKey(d, i);
                if (this.skipping && f.index[k]) { this.dups++; }
                else {
                    if (this.skipping) { this.skipping = false; if (this.hadIndex && this.dups < 50) this.gap = true; }
                    var pts = f.ptsOf(d, i);
                    if (pts !== null) { if (f.firstPts === null) f.firstPts = pts; f.lastPts = pts; }
                    f.remember(k);
                    outParts.push(d.subarray(i, i + 188)); outLen += 188;
                }
            }
            i += 188;
        }
        this.carry = d.slice(i);
        if (!outLen) return null;
        var out = new Uint8Array(outLen), p = 0;
        for (var j = 0; j < outParts.length; j++) { out.set(outParts[j], p); p += 188; }
        return out;
    };

    /* ---- the broker: one connection per provider host ---- */
    function Broker(host) {
        this.host = host; this.feeds = {}; this.count = 0; this.running = false; this.cur = null;
        this.stats = { visits: 0, gaps: 0, eligible: 0, burst: null, unsupported: false };
    }
    Broker.prototype.add = function (feed) {
        this.feeds[feed.id] = feed; this.count++; feed.broker = this;
        if (!this.running) this.start();
    };
    Broker.prototype.remove = function (id) {
        var f = this.feeds[id];
        if (!f) return;
        delete this.feeds[id]; this.count--; f.closed = true;
        if (this.cur && this.cur.feed === f) this.cur.abort();
        if (this.count <= 0) { this.running = false; delete brokers[this.host]; }
    };
    Broker.prototype.pick = function () {
        var best = null, id, f;
        for (id in this.feeds) { f = this.feeds[id]; if (f.closed || f.reserveSec() >= TARGET_SEC) continue; if (!best || f.reserveSec() < best.reserveSec()) best = f; }
        return best;
    };
    Broker.prototype.urgentOther = function (f) {
        for (var id in this.feeds) { var o = this.feeds[id]; if (o !== f && !o.closed && o.visits > 0 && o.reserveSec() < URGENT_SEC) return true; }
        return false;
    };
    Broker.prototype.start = function () {
        var self = this;
        this.running = true;
        function loop() {
            if (!self.running) return;
            var f = self.pick();
            if (!f) { setTimeout(loop, 150); return; }
            self.visit(f, function () {
                if (f.fails >= 3 && !f.closed) { f.onEvent({ type: 'tile-failed', id: f.id }); f.remove(); }
                setTimeout(loop, 0);
            });
        }
        loop();
    };
    Broker.prototype.visit = function (f, done) {
        var self = this, v = new Visit(f), t0 = Date.now(), firstByte = null, lastData = t0, win = [], peak = 0, finished = false, timer, ac = null, why = 'ended';
        function finish(w) {
            if (finished) return; finished = true; why = w;
            clearInterval(timer);
            try { if (ac) ac.abort(); } catch (e) {}
            self.cur = null;
            f.visits++; self.stats.visits++;
            if (v.hadIndex) self.stats.eligible++;
            if (v.hadIndex && v.gap) { self.stats.gaps++; f.restartFresh(); f.onEvent({ type: 'gap', id: f.id }); }
            if (firstByte !== null && f.visits <= 3 && peak > 0) self.stats.burst = self.stats.burst === null ? peak : Math.max(self.stats.burst, peak);
            if (!self.stats.unsupported) {
                var bad = null;
                if (!v.hadIndex && firstByte !== null && Date.now() - firstByte >= 5000 && peak < 1.8) bad = 'no-burst';
                else if (f.visits >= 3 && self.stats.burst !== null && self.stats.burst < 1.8) bad = 'no-burst';
                else if (self.stats.eligible >= 4 && self.stats.gaps / self.stats.eligible > 0.6) bad = 'no-overlap';
                if (bad) { self.stats.unsupported = true; offHosts[self.host] = true; f.onEvent({ type: 'unsupported', reason: bad, host: self.host }); }
            }
            if (w === 'nodata' || w === 'error') f.fails++; else f.fails = 0;
            done();
        }
        self.cur = { feed: f, abort: function () { finish('abort'); } };
        timer = setInterval(function () {
            var now = Date.now();
            if (f.closed) return finish('closed');
            if (now - t0 > MAX_VISIT_MS) return finish('max');
            if (firstByte === null && now - t0 > NO_DATA_MS) return finish('nodata');
            if (firstByte !== null && now - lastData > NO_DATA_MS) return finish('nodata');
            if (firstByte === null) return;
            var sec = f.reserveSec();
            if (sec >= TARGET_SEC) return finish('full');
            // content seconds delivered during the last second (picture time, so the channel's bitrate does not matter)
            var cutoff = now - 1000, rate = 0;
            while (win.length > 1 && win[1].t <= cutoff) win.shift();
            if (win.length && f.lastPts !== null && win[0].pts !== null && now - win[0].t >= 800) rate = (f.lastPts - win[0].pts) / 90000 / ((now - win[0].t) / 1000);
            if (rate > peak) peak = rate;
            if (now - firstByte >= 2000 && rate < Math.max(0.4 * peak, 1.6) && sec >= 3) return finish('burst-over');
            if (sec >= MIN_AFTER_URGENT && self.urgentOther(f)) return finish('urgent');
        }, 100);
        try {
            ac = (typeof AbortController !== 'undefined') ? new AbortController() : null;
            var addr = (window.Player && Player.shellUrl) ? Player.shellUrl(f.url) : f.url;
            fetch(addr, { cache: 'no-store', signal: ac ? ac.signal : undefined }).then(function (resp) {
                if (!resp.ok || !resp.body) { finish('error'); return; }
                var reader = resp.body.getReader();
                (function pump() {
                    reader.read().then(function (r) {
                        if (finished) { try { reader.cancel(); } catch (e) {} return; }
                        if (r.done) { finish('ended'); return; }
                        var now = Date.now();
                        if (firstByte === null) firstByte = now;
                        lastData = now;
                        var out = v.process(r.value);
                        if (out) f.push(out);
                        win.push({ t: now, pts: f.lastPts });
                        pump();
                    }, function () { finish(finished ? why : 'error'); });
                })();
            }, function () { finish('error'); });
        } catch (e) { finish('error'); }
    };

    return {
        /* Register a screen. Returns the feed (loaderClass for mpegts.js), or null when this host cannot share. */
        add: function (id, url, getPlayed, onEvent) {
            var host = hostOf(url);
            if (!host || offHosts[host]) return null;
            var b = brokers[host];
            if (!b) { b = new Broker(host); brokers[host] = b; }
            var feed = new Feed(id, url, getPlayed, onEvent);
            b.add(feed);
            return feed;
        },
        isOff: function (url) { return !!offHosts[hostOf(url)]; },
        resetOff: function () { offHosts = {}; },
        _brokers: brokers
    };
})();
