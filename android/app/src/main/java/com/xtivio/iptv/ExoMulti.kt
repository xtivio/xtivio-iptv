package com.xtivio.iptv

import android.app.Activity
import android.graphics.Color
import android.view.Gravity
import android.view.SurfaceView
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DefaultHttpDataSource
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.DefaultRenderersFactory
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.hls.DefaultHlsExtractorFactory
import androidx.media3.exoplayer.hls.HlsMediaSource
import androidx.media3.exoplayer.source.MediaSource
import androidx.media3.exoplayer.source.ProgressiveMediaSource
import androidx.media3.extractor.DefaultExtractorsFactory
import androidx.media3.extractor.ts.DefaultTsPayloadReaderFactory

/**
 * Multiview on Android: one small ExoPlayer plus one SurfaceView per tile (live TV only).
 *
 * The web page (assets/js/multiview.js) owns the layout and the channel list. It calls, through
 * AndroidBridge: mvMaxTiles, mvPlay(id, url), mvBounds(id, x, y, w, h), mvVolume(id, 0|1), mvStop(id),
 * mvStopAll(). State goes back through [stateToWeb] as window.XtivioMv.onState(id, state, message)
 * with state "playing" (first picture shown) or "error".
 *
 * Compositing is the same trick the main player uses (see ExoController): the tile surfaces sit BEHIND
 * the WebView, so the page makes the tile areas transparent (html[data-mv-native]). A black backdrop
 * view goes under the surfaces so nothing of the main player's views shows through around the tiles.
 *
 * Only the focused tile has sound. The other tiles have their audio track switched OFF (not just
 * muted) so no audio decoder is spent on them. Tiles are lighter than the main player: a small
 * buffer window, no frame-rate matching, no audio focus handling (the main player owns that).
 *
 * UNCOMPILED here (no Kotlin/Gradle toolchain in the build sandbox): device build and test needed.
 * All calls arrive on the main thread (AndroidBridge uses runOnUiThread).
 */
@UnstableApi
class ExoMulti(
    private val activity: Activity,
    private val rootProvider: () -> ViewGroup,
    private val webViewProvider: () -> View,
    private val stateToWeb: (Int, String, String) -> Unit
) : MultiHandle {
    private class Tile(val id: Int, val view: SurfaceView) {
        var player: ExoPlayer? = null
        var wantAudio = false
        var x = 0; var y = 0; var w = 1; var h = 1
        var shown = false
        var url = ""
        var feed: ConnectionBroker.Feed? = null
        var host: String = ""
    }

    private val tiles = LinkedHashMap<Int, Tile>()
    private var backdrop: View? = null

    /** How many tiles this device can decode at once. The page caps it at 6 and never goes below 2 for the button. */
    override fun maxTiles(): Int {
        try {
            val am = activity.getSystemService(android.content.Context.ACTIVITY_SERVICE) as android.app.ActivityManager
            if (am.isLowRamDevice) return 2
        } catch (_: Exception) {}
        var n = 0
        try {
            if (android.os.Build.VERSION.SDK_INT >= 23) {
                val list = android.media.MediaCodecList(android.media.MediaCodecList.REGULAR_CODECS)
                for (info in list.codecInfos) {
                    if (info.isEncoder) continue
                    if (!info.supportedTypes.any { it.equals("video/avc", true) }) continue
                    // A hardware decoder is the one that limits concurrent streams.
                    if (android.os.Build.VERSION.SDK_INT >= 29 && info.isSoftwareOnly) continue
                    val inst = info.getCapabilitiesForType("video/avc").maxSupportedInstances
                    if (inst > n) n = inst
                }
            }
        } catch (_: Exception) {}
        // Leave one decoder for the main player; unknown (0) counts as 4.
        if (n <= 0) return 4
        val usable = n - 1
        return if (usable < 2) 2 else if (usable > 6) 6 else usable
    }

    private fun ensureBackdrop(root: ViewGroup) {
        if (backdrop != null) return
        val b = View(activity).apply {
            layoutParams = FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
            setBackgroundColor(Color.BLACK)
        }
        root.addView(b, webIndex(root))
        backdrop = b
    }

    /** Position just below the WebView, so tile views are above the main player's views and behind the page. */
    private fun webIndex(root: ViewGroup): Int {
        val i = root.indexOfChild(webViewProvider())
        return if (i < 0) root.childCount else i
    }

    private fun buildPlayer(): ExoPlayer {
        val renderers = DefaultRenderersFactory(activity).setEnableDecoderFallback(true)
        val load = DefaultLoadControl.Builder()
            .setBufferDurationsMs(4000, 8000, 300, 2000)
            .build()
        val p = ExoPlayer.Builder(activity, renderers).setLoadControl(load).build()
        p.setAudioAttributes(
            AudioAttributes.Builder().setUsage(C.USAGE_MEDIA).setContentType(C.AUDIO_CONTENT_TYPE_MOVIE).build(),
            /* handleAudioFocus= */ false
        )
        p.volume = 1f
        return p
    }

    private fun mediaSource(url: String): MediaSource {
        // Same player user agent and redirect rules as the main player (panels lock tokens to the UA).
        val ua = "Player (Linux; Android " + android.os.Build.VERSION.RELEASE + ")"
        val http = DefaultHttpDataSource.Factory()
            .setUserAgent(ua)
            .setAllowCrossProtocolRedirects(true)
            .setConnectTimeoutMs(15000)
            .setReadTimeoutMs(15000)
        // Broadcast MPEG-TS often starts on a plain I-frame; accept it (same flags as the main player).
        val tsFlags = DefaultTsPayloadReaderFactory.FLAG_ALLOW_NON_IDR_KEYFRAMES or
            DefaultTsPayloadReaderFactory.FLAG_DETECT_ACCESS_UNITS
        val item = MediaItem.fromUri(url)
        val lower = url.lowercase()
        return if (lower.contains(".m3u8") || lower.contains("/hls")) {
            HlsMediaSource.Factory(http)
                .setExtractorFactory(DefaultHlsExtractorFactory(tsFlags, false))
                .createMediaSource(item)
        } else {
            ProgressiveMediaSource.Factory(http, DefaultExtractorsFactory().setTsExtractorFlags(tsFlags))
                .createMediaSource(item)
        }
    }

    private fun applyAudio(t: Tile) {
        val p = t.player ?: return
        try {
            p.trackSelectionParameters = p.trackSelectionParameters.buildUpon()
                .setTrackTypeDisabled(C.TRACK_TYPE_AUDIO, !t.wantAudio)
                .build()
            p.volume = if (t.wantAudio) 1f else 0f
        } catch (_: Exception) {}
    }

    private fun applyBounds(t: Tile) {
        val lp = FrameLayout.LayoutParams(if (t.w > 0) t.w else 1, if (t.h > 0) t.h else 1)
        lp.leftMargin = t.x
        lp.topMargin = t.y
        lp.gravity = Gravity.TOP or Gravity.START
        t.view.layoutParams = lp
        t.view.requestLayout()
    }

    /** Start (or replace the stream of) tile [id]. */
    override fun play(id: Int, url: String) {
        val root = rootProvider()
        ensureBackdrop(root)
        var t = tiles[id]
        if (t == null) {
            val sv = SurfaceView(activity).apply { visibility = View.VISIBLE }
            t = Tile(id, sv)
            tiles[id] = t
            root.addView(sv, webIndex(root))
            applyBounds(t)
        }
        val tile: Tile = t ?: return
        // A previous shared registration of this tile goes away first.
        unshare(tile)
        tile.url = url
        if (shouldShare(url)) {
            val host = hostOf(url)
            val broker = brokers.getOrPut(host) { newBroker(host) }
            tile.host = host
            tile.feed = broker.add(id, url)
        }
        startPlayer(tile)
    }

    /** (Re)creates the tile's player. A shared tile reads from its broker feed, any other tile opens its own connection. */
    private fun startPlayer(tile: Tile) {
        val id = tile.id
        // A new stream gets a new player: switching sources on one instance can keep the old decoder.
        releasePlayer(tile)
        tile.shown = false
        val p = buildPlayer()
        tile.player = p
        p.setVideoSurfaceView(tile.view)
        applyAudio(tile)
        p.addListener(object : Player.Listener {
            override fun onRenderedFirstFrame() {
                if (tile.player === p && !tile.shown) { tile.shown = true; stateToWeb(id, "playing", "") }
            }
            override fun onPlayerError(error: PlaybackException) {
                if (tile.player !== p) return
                DebugLog.add("mv-error", "tile " + id + " " + error.errorCodeName)
                stateToWeb(id, "error", error.errorCodeName)
            }
        })
        try {
            val f = tile.feed
            p.setMediaSource(if (f != null) sharedMediaSource(tile.url, f) else mediaSource(tile.url))
            p.playWhenReady = true
            p.prepare()
        } catch (e: Exception) {
            stateToWeb(id, "error", e.javaClass.simpleName)
        }
    }

    // ---- Connection sharing (experimental, off by default; see ConnectionBroker) ----
    private var shareEnabled = false
    private val brokers = HashMap<String, ConnectionBroker>()
    private val shareOffHosts = HashSet<String>()

    override fun setShare(on: Boolean) {
        if (on && !shareEnabled) shareOffHosts.clear()      // turning it on again gives every provider another try
        shareEnabled = on
    }

    private fun hostOf(url: String): String = try { java.net.URI(url).host?.lowercase() ?: "" } catch (_: Exception) { "" }

    /** Only live MPEG-TS over http(s) can share; HLS keeps one connection per tile. */
    private fun shouldShare(url: String): Boolean {
        if (!shareEnabled) return false
        val l = url.lowercase()
        if (!l.startsWith("http")) return false
        if (l.contains(".m3u8") || l.contains("/hls")) return false
        val h = hostOf(url)
        return h.isNotEmpty() && !shareOffHosts.contains(h)
    }

    private fun newBroker(host: String): ConnectionBroker {
        val ua = "Player (Linux; Android " + android.os.Build.VERSION.RELEASE + ")"
        return ConnectionBroker(ua) { ev -> activity.runOnUiThread { onBrokerEvent(host, ev) } }
    }

    private fun sharedMediaSource(url: String, feed: ConnectionBroker.Feed): MediaSource {
        val tsFlags = DefaultTsPayloadReaderFactory.FLAG_ALLOW_NON_IDR_KEYFRAMES or
            DefaultTsPayloadReaderFactory.FLAG_DETECT_ACCESS_UNITS
        val factory = DataSource.Factory { BrokerDataSource(feed) }
        return ProgressiveMediaSource.Factory(factory, DefaultExtractorsFactory().setTsExtractorFlags(tsFlags))
            .createMediaSource(MediaItem.fromUri(url))
    }

    private fun unshare(t: Tile) {
        val f = t.feed ?: return
        t.feed = null
        brokers[t.host]?.remove(f.id)
    }

    private fun onBrokerEvent(host: String, ev: ConnectionBroker.Event) {
        when (ev) {
            is ConnectionBroker.Event.Gap -> {
                // The tile was away longer than the panel's buffer reaches back: restart it from the new data.
                val t = tiles[ev.id]
                if (t != null && t.feed != null) startPlayer(t)
            }
            is ConnectionBroker.Event.TileFailed -> {
                tiles[ev.id]?.let { releasePlayer(it); it.feed = null }
                stateToWeb(ev.id, "error", "share")
            }
            is ConnectionBroker.Event.Unsupported -> {
                // This panel cannot share: stop sharing on this host and let the page restart its tiles (one connection each).
                shareOffHosts.add(host)
                brokers.remove(host)?.stop()
                for (t in tiles.values) if (t.host == host) t.feed = null
                stateToWeb(-1, "share-unsupported", ev.reason)
            }
        }
    }

    override fun setBounds(id: Int, x: Int, y: Int, w: Int, h: Int) {
        val t = tiles[id] ?: return
        t.x = x; t.y = y; t.w = w; t.h = h
        applyBounds(t)
    }

    override fun setVolume(id: Int, volume: Float) {
        val t = tiles[id] ?: return
        t.wantAudio = volume > 0f
        applyAudio(t)
    }

    private fun releasePlayer(t: Tile) {
        val p = t.player ?: return
        t.player = null
        try { p.clearVideoSurfaceView(t.view) } catch (_: Exception) {}
        try { p.release() } catch (_: Exception) {}
    }

    override fun pause(id: Int, paused: Boolean) {
        val t = tiles[id] ?: return
        try { if (paused) t.player?.pause() else t.player?.play() } catch (_: Exception) {}
    }

    override fun stop(id: Int) {
        val t = tiles.remove(id) ?: return
        unshare(t)
        releasePlayer(t)
        try { (t.view.parent as? ViewGroup)?.removeView(t.view) } catch (_: Exception) {}
        if (tiles.isEmpty()) removeBackdrop()
    }

    override fun stopAll() {
        for (id in tiles.keys.toList()) stop(id)
        for (b in brokers.values) b.stop()
        brokers.clear()
        removeBackdrop()
    }

    private fun removeBackdrop() {
        val b = backdrop ?: return
        backdrop = null
        try { (b.parent as? ViewGroup)?.removeView(b) } catch (_: Exception) {}
    }

    fun pauseAll() { for (t in tiles.values) try { t.player?.pause() } catch (_: Exception) {} }
    fun resumeAll() { for (t in tiles.values) try { t.player?.play() } catch (_: Exception) {} }
    fun release() = stopAll()
}
