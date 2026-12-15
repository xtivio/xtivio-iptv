package com.xtivio.iptv

import android.app.ActivityManager
import android.content.Context
import android.media.MediaCodecInfo
import android.media.MediaCodecList
import android.os.Build
import java.io.BufferedReader
import java.io.InputStreamReader
import java.text.SimpleDateFormat
import java.util.ArrayDeque
import java.util.Date
import java.util.Locale

/**
 * Debug-build log for "Export debug log" in Settings. DEBUG BUILDS ONLY: every entry point returns
 * at once when BuildConfig.DEBUG is false, so a release build records and exposes nothing.
 * It does not depend on the DEBUG flag in config.js.
 *
 * Nothing sensitive is stored: add() redacts each line before it goes into the ring buffer, and
 * dump() redacts the device log lines again. Web addresses become scheme://hostN[:port]/...ext (host
 * numbered per export, path and query dropped, only the file type kept), IPv4/IPv6 and MAC addresses,
 * e-mail addresses, name=value pairs such as username/password/token/mac, and long token-like strings
 * are replaced. The person still checks the text before sharing it.
 */
object DebugLog {
    private const val MAX_LINES = 900
    private const val MAX_LOGCAT_LINES = 1500
    private val lines = ArrayDeque<String>()
    private val hostIds = LinkedHashMap<String, Int>()
    private val stamp = SimpleDateFormat("HH:mm:ss.SSS", Locale.US)

    val enabled: Boolean get() = BuildConfig.DEBUG

    @Synchronized
    fun add(tag: String, msg: String) {
        if (!enabled) return
        try {
            val line = stamp.format(Date()) + " [" + tag + "] " + redact(msg)
            if (lines.size >= MAX_LINES) lines.removeFirst()
            lines.addLast(if (line.length > 600) line.substring(0, 600) + "..." else line)
        } catch (e: Exception) { }
    }

    private val urlRe = Regex("(?i)\\b([a-z][a-z0-9+.\\-]*)://([^\\s/?#\"'<>\\\\]+)([^\\s\"'<>\\\\]*)")
    private val ipv4Re = Regex("\\b\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}\\b")
    private val ipv6Re = Regex("(?i)\\b(?:[0-9a-f]{1,4}:){3,7}[0-9a-f]{1,4}\\b")
    private val macRe = Regex("(?i)\\b(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}\\b")
    private val mailRe = Regex("[A-Za-z0-9._%+\\-]+@[A-Za-z0-9.\\-]+\\.[A-Za-z]{2,}")
    private val secretKvRe = Regex("(?i)\\b(user(?:name)?|pass(?:word|wd)?|pwd|token|key|secret|mac|serial|sn|device_?id|auth\\w*|login|portal)\\s*([=:])\\s*[^\\s&;,\"']+")
    private val longTokenRe = Regex("\\b[A-Za-z0-9_\\-]{32,}\\b")
    private val domainRe = Regex("(?i)\\b(?:[a-z0-9\\-]+\\.)+(?:com|net|org|tv|vip|fyi|xyz|io|me|cc|info|live|to|co|us|uk|de|ru|pro|app|site|online|top|club|link|one|biz|eu|nl|fr|es|it|pl|tk|ws)\\b(?!\\.?[A-Za-z0-9])")

    private fun hostId(host: String): String {
        val h = host.lowercase(Locale.US)
        var n = hostIds[h]
        if (n == null) { n = hostIds.size + 1; hostIds[h] = n }
        return "host$n"
    }

    @Synchronized
    fun redact(input: String): String {
        var s = input
        try {
            s = urlRe.replace(s) { m ->
                val scheme = m.groupValues[1]
                var auth = m.groupValues[2]
                val rest = m.groupValues[3]
                val at = auth.lastIndexOf('@')
                if (at >= 0) auth = auth.substring(at + 1)
                var host = auth
                var port = ""
                val colon = auth.lastIndexOf(':')
                if (colon > 0 && !auth.endsWith("]")) { host = auth.substring(0, colon); port = auth.substring(colon) }
                val pathOnly = rest.substringBefore('?').substringBefore('#')
                val last = pathOnly.substringAfterLast('/')
                val dot = last.lastIndexOf('.')
                val ext = if (dot >= 0 && last.length - dot <= 6) last.substring(dot).lowercase(Locale.US) else ""
                val hasQuery = rest.contains('?')
                scheme + "://" + hostId(host) + port + (if (rest.isNotEmpty()) "/..." + (if (ext.isNotEmpty()) "*$ext" else "") + (if (hasQuery) "?..." else "") else "")
            }
            s = macRe.replace(s, "xx:xx:xx:xx:xx:xx")
            s = ipv4Re.replace(s) { m -> if (m.range.first > 0 && s[m.range.first - 1] == '-') m.value else "x.x.x.x" }   // a dotted number right after a dash is a version, not an address
            s = ipv6Re.replace(s, "xxxx:ipv6")
            s = mailRe.replace(s, "user@example")
            s = secretKvRe.replace(s) { m -> m.groupValues[1] + m.groupValues[2] + "<removed>" }
            s = domainRe.replace(s) { m -> hostId(m.value) }
            s = longTokenRe.replace(s, "<token>")
        } catch (e: Exception) { }
        return s
    }

    private fun codecSection(sb: StringBuilder) {
        sb.append("\n== Decoders on this device ==\n")
        val wanted = arrayOf("video/avc", "video/hevc", "video/mpeg2", "video/x-vnd.on2.vp9", "video/av01",
            "audio/mp4a-latm", "audio/ac3", "audio/eac3", "audio/mpeg")
        try {
            val infos = MediaCodecList(MediaCodecList.ALL_CODECS).codecInfos
            for (info in infos) {
                if (info.isEncoder) continue
                for (t in info.supportedTypes) {
                    if (!wanted.contains(t.lowercase(Locale.US))) continue
                    val kind = if (Build.VERSION.SDK_INT >= 29)
                        (if (info.isSoftwareOnly) "software" else if (info.isHardwareAccelerated) "hardware" else "other")
                        else "?"
                    var extra = ""
                    try {
                        val caps = info.getCapabilitiesForType(t)
                        val vc = caps.videoCapabilities
                        if (vc != null) {
                            extra = " max " + vc.supportedWidths.upper + "x" + vc.supportedHeights.upper +
                                " instances " + (if (Build.VERSION.SDK_INT >= 23) caps.maxSupportedInstances.toString() else "?")
                        }
                        val ac = caps.audioCapabilities
                        if (ac != null) extra = " max " + ac.maxInputChannelCount + "ch"
                    } catch (e: Exception) { extra = " (caps n/a)" }
                    sb.append(info.name).append("  ").append(t).append("  ").append(kind).append(extra).append('\n')
                }
            }
        } catch (e: Exception) { sb.append("codec list failed: ").append(e.toString()).append('\n') }
    }

    private fun logcatSection(sb: StringBuilder) {
        sb.append("\n== Device log (this app only, last ").append(MAX_LOGCAT_LINES).append(" lines) ==\n")
        try {
            val p = Runtime.getRuntime().exec(arrayOf("logcat", "-d", "-v", "time", "-t", MAX_LOGCAT_LINES.toString()))
            val r = BufferedReader(InputStreamReader(p.inputStream))
            var n = 0
            var ln = r.readLine()
            while (ln != null && n < MAX_LOGCAT_LINES) {
                sb.append(redact(ln)).append('\n')
                n++
                ln = r.readLine()
            }
            r.close()
            if (n == 0) sb.append("(empty)\n")
        } catch (e: Exception) { sb.append("logcat not available: ").append(e.toString()).append('\n') }
    }

    /** The whole export as text. Returns a short notice in a release build. */
    fun dump(ctx: Context, webInfo: String): String {
        if (!enabled) return "Debug log is only available in a debug build."
        val sb = StringBuilder()
        sb.append("Xtivio debug log\n")
        sb.append("Web addresses, IPs, MACs, e-mails, logins and tokens are removed. Check this text before you share it.\n\n")
        sb.append("== Build and device ==\n")
        sb.append("build ").append(BuildConfig.XTIVIO_BUILD_ID).append('\n')
        sb.append(Build.MANUFACTURER).append(' ').append(Build.MODEL).append(" (").append(Build.DEVICE).append(", ").append(Build.HARDWARE).append(")\n")
        sb.append("Android ").append(Build.VERSION.RELEASE).append(" (API ").append(Build.VERSION.SDK_INT).append("), ")
        sb.append(Build.SUPPORTED_ABIS.joinToString(",")).append('\n')
        try {
            val am = ctx.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
            val mi = ActivityManager.MemoryInfo()
            am.getMemoryInfo(mi)
            sb.append("heap class ").append(am.memoryClass).append(" MB, free RAM ").append(mi.availMem / 1048576L).append(" MB of ").append(mi.totalMem / 1048576L).append(" MB, low=").append(mi.lowMemory).append('\n')
            val dm = ctx.resources.displayMetrics
            sb.append("display ").append(dm.widthPixels).append('x').append(dm.heightPixels).append(" density ").append(dm.density).append('\n')
        } catch (e: Exception) { }
        if (webInfo.isNotEmpty()) sb.append("\n== App ==\n").append(redact(webInfo)).append('\n')
        codecSection(sb)
        sb.append("\n== Player events (newest last) ==\n")
        synchronized(this) { for (l in lines) sb.append(l).append('\n') }
        logcatSection(sb)
        return sb.toString()
    }
}
