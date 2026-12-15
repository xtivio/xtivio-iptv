package com.xtivio.iptv

import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit

/**
 * Shares ONE provider connection between several live MPEG-TS Multiview tiles (experimental, off by default).
 *
 * This is a port of tools-package/rig/mux-model.js, which is tested against a simulated one-connection panel
 * (rig/t123-mux-model.js). Change both together. UNCOMPILED here: device build and test needed.
 *
 * How it works: many panels answer a fresh live .ts request with a fast burst of what they have buffered
 * (often 15 to 25 seconds) before they settle into real time. A visit opens a channel, takes the burst and
 * closes again; the broker visits the tile with the least unplayed content next. A fresh connection starts in
 * the past, so its first packets repeat what the tile already holds: they are dropped packet by packet (hash of
 * the 188 bytes) and the new content follows on, so the player sees one continuous stream. If nothing repeats
 * (the tile was away longer than the panel's buffer reaches back) that is a gap: the tile is told to restart
 * from the new data. Panels that do not burst, or whose connections never repeat each other, are reported as
 * unsupported so the caller can fall back to one connection per tile.
 */
class ConnectionBroker(
    private val userAgent: String,
    private val onEvent: (Event) -> Unit
) {
    sealed class Event {
        data class Gap(val id: Int) : Event()
        data class Unsupported(val reason: String) : Event()
        data class TileFailed(val id: Int) : Event()
    }

    companion object {
        const val TARGET_SEC = 20.0
        const val URGENT_SEC = 2.5
        const val MIN_AFTER_URGENT = 4.0
        const val MAX_VISIT_MS = 12000L
        const val NO_DATA_MS = 8000L
        const val DEFAULT_BITRATE = 4_000_000.0
        const val INDEX_MAX = 120000
        const val PTS_NONE = -1L

        fun hash(b: ByteArray, o: Int): Long {            // FNV-1a 64 over one 188 byte packet
            var h = -3750763034362895579L                  // 0xcbf29ce484222325
            for (i in 0 until 188) { h = (h xor (b[o + i].toLong() and 0xff)) * 1099511628211L }
            return h
        }
    }

    /** One tile's side of the broker: the player reads from it (see BrokerDataSource), the broker fills it. */
    class Feed(val id: Int, val url: String) {
        private val lock = Object()
        private val chunks = ArrayDeque<ByteArray>()
        private var headOffset = 0
        var unread = 0; private set
        val index = HashSet<Long>()
        val order = ArrayDeque<Long>()
        var firstPts = PTS_NONE; var lastPts = PTS_NONE; var bytesIn = 0L; var vpid = -1
        private class Mark(val end: Long, val pts: Long)
        private val marks = ArrayDeque<Mark>()
        private var pushed = 0L; private var taken = 0L; private var consumedPts = PTS_NONE
        var visits = 0; var fails = 0
        @Volatile var closed = false

        fun bitrate(): Double =
            if (firstPts != PTS_NONE && lastPts - firstPts >= 8 * 90000) bytesIn * 8.0 / ((lastPts - firstPts) / 90000.0) else DEFAULT_BITRATE

        /** Unplayed content in seconds: newest picture time received minus the picture time at the read position. */
        fun reserveSec(): Double = synchronized(lock) {
            if (lastPts == PTS_NONE || marks.isEmpty()) return unread * 8.0 / bitrate()
            val from = if (consumedPts != PTS_NONE) consumedPts else firstPts
            val s = (lastPts - from) / 90000.0
            if (s < 0) 0.0 else s
        }

        fun remember(h: Long) {
            index.add(h); order.addLast(h)
            if (order.size > INDEX_MAX) index.remove(order.removeFirst())
        }

        fun push(buf: ByteArray) = synchronized(lock) {
            chunks.addLast(buf); unread += buf.size; pushed += buf.size
            marks.addLast(Mark(pushed, lastPts))
            lock.notifyAll()
        }

        /** Player side. Blocks until data, close, or [timeoutMs]. Returns bytes copied, or -1 when closed. */
        fun read(dst: ByteArray, off: Int, len: Int, timeoutMs: Long): Int = synchronized(lock) {
            val end = System.currentTimeMillis() + timeoutMs
            while (chunks.isEmpty()) {
                if (closed) return -1
                val left = end - System.currentTimeMillis()
                if (left <= 0) throw java.io.IOException("no data from the shared connection")
                lock.wait(left)
            }
            val c = chunks.first()
            val avail = c.size - headOffset
            val n = if (len < avail) len else avail
            System.arraycopy(c, headOffset, dst, off, n)
            headOffset += n; unread -= n; taken += n
            if (headOffset >= c.size) { chunks.removeFirst(); headOffset = 0 }
            while (marks.isNotEmpty() && marks.first().end < taken) marks.removeFirst()
            if (marks.isNotEmpty() && marks.first().pts != PTS_NONE) consumedPts = marks.first().pts
            n
        }

        /** Gap: drop what is unread; the tile restarts from new data on a new timeline. */
        fun clearUnread() = synchronized(lock) {
            chunks.clear(); headOffset = 0; unread = 0; marks.clear(); taken = pushed; consumedPts = PTS_NONE
            firstPts = PTS_NONE; lastPts = PTS_NONE; bytesIn = 0; index.clear(); order.clear()
        }

        fun close() { closed = true; synchronized(lock) { lock.notifyAll() } }

        /** Picture time (90 kHz) of a video PES start in packet [i] of [d], or PTS_NONE. */
        fun ptsOf(d: ByteArray, i: Int): Long {
            val pusi = (d[i + 1].toInt() and 0x40) != 0
            val pid = ((d[i + 1].toInt() and 0x1f) shl 8) or (d[i + 2].toInt() and 0xff)
            val afc = (d[i + 3].toInt() shr 4) and 3
            var off = i + 4
            if (!pusi || (afc and 1) == 0) return PTS_NONE
            if ((afc and 2) != 0) off += 1 + (d[i + 4].toInt() and 0xff)
            if (off + 14 > i + 188) return PTS_NONE
            if (d[off].toInt() != 0 || d[off + 1].toInt() != 0 || d[off + 2].toInt() != 1) return PTS_NONE
            val sid = d[off + 3].toInt() and 0xff
            if (sid < 0xe0 || sid > 0xef) return PTS_NONE
            if (vpid < 0) vpid = pid
            if (pid != vpid || (d[off + 7].toInt() and 0x80) == 0) return PTS_NONE
            fun u(k: Int) = d[off + k].toLong() and 0xff
            return ((u(9) and 0x0e) * 536870912L) + (u(10) * 4194304L) + ((u(11) and 0xfe) * 16384L) + (u(12) * 128L) + (u(13) shr 1)
        }
    }

    /** One visit's packet filter: drops null packets and the overlap, keeps the rest. */
    private class Visit(val feed: Feed) {
        var carry = ByteArray(0)
        var synced = false
        var skipping = true
        var dups = 0
        var gap = false
        val hadIndex = feed.index.isNotEmpty()

        /** Returns the bytes to append for this chunk of network data, or null. */
        fun process(chunk: ByteArray, len: Int): ByteArray? {
            val d = if (carry.isNotEmpty()) carry + chunk.copyOf(len) else chunk.copyOf(len)
            var i = 0
            val out = java.io.ByteArrayOutputStream()
            if (!synced) {
                while (i + 376 < d.size && !(d[i].toInt() == 0x47 && d[i + 188].toInt() == 0x47 && d[i + 376].toInt() == 0x47)) i++
                if (i + 376 >= d.size) { carry = d.copyOfRange(i, d.size); return null }
                synced = true
            }
            while (i + 188 <= d.size) {
                if (d[i].toInt() != 0x47) { synced = false; i++; continue }   // lost sync: resync on the next call
                val pid = ((d[i + 1].toInt() and 0x1f) shl 8) or (d[i + 2].toInt() and 0xff)
                if (pid != 0x1fff) {
                    val h = hash(d, i)
                    if (skipping && feed.index.contains(h)) {
                        dups++
                    } else {
                        if (skipping) {
                            skipping = false
                            // A real overlap is thousands of packets; a few repeated PAT/PMT packets are not an overlap.
                            if (hadIndex && dups < 50) gap = true
                        }
                        val pts = feed.ptsOf(d, i)
                        if (pts != PTS_NONE) { if (feed.firstPts == PTS_NONE) feed.firstPts = pts; feed.lastPts = pts }
                        feed.remember(h)
                        out.write(d, i, 188)
                        feed.bytesIn += 188
                    }
                }
                i += 188
            }
            carry = d.copyOfRange(i, d.size)
            return if (out.size() > 0) out.toByteArray() else null
        }
    }

    private val feeds = LinkedHashMap<Int, Feed>()
    @Volatile private var running = false
    @Volatile private var generation = 0
    private var worker: Thread? = null
    @Volatile private var current: Feed? = null
    @Volatile private var currentConn: HttpURLConnection? = null
    private var visitsTotal = 0; private var eligible = 0; private var gaps = 0; private var burstFactor = -1.0
    @Volatile var unsupported = false; private set

    @Synchronized fun add(id: Int, url: String): Feed {
        val f = Feed(id, url)
        feeds[id] = f
        if (!running) start()
        return f
    }

    @Synchronized fun remove(id: Int) {
        val f = feeds.remove(id) ?: return
        f.close()
        if (current === f) abortCurrent()
    }

    @Synchronized fun stop() {
        running = false
        for (f in feeds.values) f.close()
        feeds.clear()
        abortCurrent()
    }

    private fun abortCurrent() { try { currentConn?.disconnect() } catch (_: Exception) {} }

    @Synchronized private fun snapshot(): List<Feed> = feeds.values.toList()

    private fun pick(): Feed? {
        var best: Feed? = null; var bestSec = 0.0
        for (f in snapshot()) {
            if (f.closed) continue
            val s = f.reserveSec()
            if (s >= TARGET_SEC) continue
            if (best == null || s < bestSec) { best = f; bestSec = s }
        }
        return best
    }

    private fun urgentOther(f: Feed): Boolean {
        for (o in snapshot()) if (o !== f && !o.closed && o.visits > 0 && o.reserveSec() < URGENT_SEC) return true
        return false
    }

    private fun start() {
        running = true
        val gen = ++generation                 // an older worker that is still finishing a visit must not keep running
        val t = Thread {
            while (running && gen == generation) {
                val f = pick()
                if (f == null) { try { Thread.sleep(150) } catch (_: InterruptedException) {}; continue }
                try { visit(f) } catch (e: Exception) { f.fails++; try { Thread.sleep(500) } catch (_: InterruptedException) {} }
                if (f.fails >= 3) {
                    onEvent(Event.TileFailed(f.id))
                    synchronized(this) { feeds.remove(f.id) }
                    f.close()
                }
            }
        }
        t.name = "xtivio-broker"; t.isDaemon = true
        worker = t
        t.start()
    }

    private class Chunk(val data: ByteArray?, val len: Int, val error: Boolean, val end: Boolean)

    private fun openConnection(startUrl: String): HttpURLConnection {
        var u = startUrl
        var hop = 0
        while (true) {
            val c = URL(u).openConnection() as HttpURLConnection
            c.instanceFollowRedirects = false
            c.setRequestProperty("User-Agent", userAgent)
            c.setRequestProperty("Connection", "close")
            c.connectTimeout = 10000
            c.readTimeout = 8000
            val code = c.responseCode
            if (code in intArrayOf(301, 302, 303, 307, 308) && hop < 5) {
                val loc = c.getHeaderField("Location") ?: throw java.io.IOException("redirect without location")
                u = URL(URL(u), loc).toString()
                c.disconnect(); hop++
                continue
            }
            if (code != 200) { c.disconnect(); throw java.io.IOException("http $code") }
            return c
        }
    }

    /** One visit: open the channel, take the start burst, leave. Mirrors Broker.visit in mux-model.js. */
    private fun visit(f: Feed) {
        val v = Visit(f)
        val t0 = System.currentTimeMillis()
        var firstByte = 0L
        var lastData = t0
        var peak = 0.0
        val winT = ArrayDeque<Long>(); val winPts = ArrayDeque<Long>()
        val q = LinkedBlockingQueue<Chunk>()
        var why = "ended"
        val conn = try {
            openConnection(f.url)
        } catch (e: Exception) {
            f.fails++; finishVisit(f, v, "error", peak, false); return
        }
        currentConn = conn; current = f
        val reader = Thread {
            try {
                val ins = conn.inputStream
                val buf = ByteArray(32768)
                while (true) {
                    val n = ins.read(buf)
                    if (n < 0) { q.put(Chunk(null, 0, false, true)); break }
                    if (n > 0) q.put(Chunk(buf.copyOf(n), n, false, false))
                }
            } catch (e: Exception) { q.put(Chunk(null, 0, true, false)) }
        }
        reader.isDaemon = true; reader.name = "xtivio-broker-read"; reader.start()
        try {
            loop@ while (running && !f.closed) {
                val c = q.poll(100, TimeUnit.MILLISECONDS)
                val now = System.currentTimeMillis()
                if (c != null) {
                    if (c.end) { why = "ended"; break@loop }
                    if (c.error) { why = "error"; f.fails++; break@loop }
                    if (firstByte == 0L) firstByte = now
                    lastData = now
                    val out = v.process(c.data!!, c.len)
                    if (out != null) f.push(out)
                    winT.addLast(now); winPts.addLast(f.lastPts)
                }
                if (now - t0 > MAX_VISIT_MS) { why = "max"; break@loop }
                if (firstByte == 0L && now - t0 > NO_DATA_MS) { why = "nodata"; f.fails++; break@loop }
                if (firstByte != 0L && now - lastData > NO_DATA_MS) { why = "nodata"; f.fails++; break@loop }
                if (firstByte == 0L) continue
                val sec = f.reserveSec()
                if (sec >= TARGET_SEC) { why = "full"; break@loop }
                // content seconds delivered during the last second (picture time, so the channel's bitrate does not matter)
                val cutoff = now - 1000
                while (winT.size > 1 && winT.elementAt(1) <= cutoff) { winT.removeFirst(); winPts.removeFirst() }
                var rate = 0.0
                if (winT.isNotEmpty() && f.lastPts != PTS_NONE && winPts.first() != PTS_NONE && now - winT.first() >= 800) {
                    rate = (f.lastPts - winPts.first()) / 90000.0 / ((now - winT.first()) / 1000.0)
                }
                if (rate > peak) peak = rate
                if (now - firstByte >= 2000 && rate < maxOf(0.4 * peak, 1.6) && sec >= 3) { why = "burst-over"; break@loop }
                if (sec >= MIN_AFTER_URGENT && urgentOther(f)) { why = "urgent"; break@loop }
            }
        } finally {
            try { conn.disconnect() } catch (_: Exception) {}
            currentConn = null; current = null
        }
        if (why != "error" && why != "nodata") f.fails = 0
        finishVisit(f, v, why, peak, firstByte != 0L, if (firstByte != 0L) System.currentTimeMillis() - firstByte else 0L)
    }

    private fun finishVisit(f: Feed, v: Visit, why: String, peak: Double, gotData: Boolean, dataMs: Long = 0L) {
        f.visits++; visitsTotal++
        if (v.hadIndex) eligible++
        if (v.hadIndex && v.gap) { gaps++; f.clearUnread(); onEvent(Event.Gap(f.id)) }
        if (gotData && f.visits <= 3 && peak > 0) burstFactor = if (burstFactor < 0) peak else maxOf(burstFactor, peak)
        if (!unsupported) {
            // A first visit that streamed for 5 s or more and never ran faster than 1.8x real time: this panel does not burst.
            if (!v.hadIndex && gotData && dataMs >= 5000 && peak < 1.8) { unsupported = true; onEvent(Event.Unsupported("no-burst")) }
            else if (f.visits >= 3 && burstFactor >= 0 && burstFactor < 1.8) { unsupported = true; onEvent(Event.Unsupported("no-burst")) }
            else if (eligible >= 4 && gaps.toDouble() / eligible > 0.6) { unsupported = true; onEvent(Event.Unsupported("no-overlap")) }
        }
    }
}
