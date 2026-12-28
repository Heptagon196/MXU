package io.github.heptagon196.fgaa

import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone

/**
 * Pure JVM-testable in-memory sanitized log ring buffer for API-02 (`GET /diagnostics/runtime`).
 * Keeps at most [MAX_LINES] (50) lines, each truncated to [MAX_LINE_LENGTH] (256) characters,
 * formatted as `"HH:mm:ss L FGAA: <sanitized>"`. Never leaks tokens, secrets, absolute file
 * paths, IP addresses, email addresses, or user/friend identifiers.
 */
object FgaaLogRingBuffer {
    const val MAX_LINES = 50
    const val MAX_LINE_LENGTH = 256
    private const val REDACTED = "[REDACTED]"
    private const val REDACTED_PATH = "[REDACTED_PATH]"
    private const val REDACTED_EMAIL = "[REDACTED_EMAIL]"
    private const val REDACTED_IP = "[REDACTED_IP]"

    private val WHITESPACE_COLLAPSE = Regex("[\\r\\n\\t]+")
    private val UNIX_PATH_REGEX = Regex(
        "(?<![A-Za-z0-9_])/(?:data|storage|sdcard|mnt|Users|home|tmp|var|proc|system|vendor)/[^\\s,;\"'()\\]]+",
    )
    private val WINDOWS_PATH_REGEX = Regex("\\b[A-Za-z]:\\\\[^\\s,;\"'()\\]]+")
    private val EMAIL_REGEX = Regex("\\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}\\b")
    private val IPV4_REGEX = Regex("\\b(?:\\d{1,3}\\.){3}\\d{1,3}\\b")
    private val IDENTITY_KV_REGEX = Regex(
        "(?i)\\b(friend[_-]?name|master[_-]?name|user[_-]?name|account[_-]?id|player[_-]?name|nickname|uid)([\"']?\\s*[:=]\\s*[\"']?)[^\\s,;\"'&}]+([\"']?)",
    )

    private val lock = Any()
    private val ring = ArrayDeque<String>(MAX_LINES)
    private val timeFormatter = SimpleDateFormat("HH:mm:ss", Locale.US)

    /** Sanitizes an arbitrary log line without mutating ring state (pure JVM helper). */
    fun sanitizeMessage(raw: String?): String {
        if (raw.isNullOrBlank()) return ""
        val collapsed = WHITESPACE_COLLAPSE.replace(raw, " ").trim()
        var clean = DiagnosticsSanitizer.sanitizeText(collapsed)
        clean = UNIX_PATH_REGEX.replace(clean, REDACTED_PATH)
        clean = WINDOWS_PATH_REGEX.replace(clean, REDACTED_PATH)
        clean = EMAIL_REGEX.replace(clean, REDACTED_EMAIL)
        clean = IPV4_REGEX.replace(clean, REDACTED_IP)
        clean = IDENTITY_KV_REGEX.replace(clean) { match ->
            "${match.groupValues[1]}${match.groupValues[2]}$REDACTED${match.groupValues[3]}"
        }
        return clean
    }

    /** Formats and appends a single sanitized log entry to the in-memory ring buffer. */
    fun append(
        level: Char,
        message: String?,
        wallTimeMs: Long = System.currentTimeMillis(),
        timeZone: TimeZone = TimeZone.getDefault(),
    ): String {
        val normalizedLevel = when (level.uppercaseChar()) {
            'I', 'W', 'E', 'D', 'V' -> level.uppercaseChar()
            else -> 'I'
        }
        val clean = sanitizeMessage(message)
        val formatted = synchronized(lock) {
            timeFormatter.timeZone = timeZone
            val timeText = timeFormatter.format(Date(wallTimeMs))
            val rawLine = "$timeText $normalizedLevel FGAA: $clean"
            val bounded = if (rawLine.length > MAX_LINE_LENGTH) {
                rawLine.take(MAX_LINE_LENGTH - 3) + "..."
            } else {
                rawLine
            }
            if (ring.size >= MAX_LINES) {
                ring.removeFirst()
            }
            ring.addLast(bounded)
            bounded
        }
        return formatted
    }

    /** Returns up to [limit] most recent sanitized log lines in chronological order. */
    fun tail(limit: Int = MAX_LINES): List<String> = synchronized(lock) {
        val count = limit.coerceIn(0, MAX_LINES)
        if (count == 0 || ring.isEmpty()) return@synchronized emptyList()
        val start = (ring.size - count).coerceAtLeast(0)
        val result = ArrayList<String>(ring.size - start)
        var idx = 0
        for (line in ring) {
            if (idx >= start) result.add(line)
            idx++
        }
        result
    }

    fun size(): Int = synchronized(lock) { ring.size }

    fun clear() = synchronized(lock) { ring.clear() }
}

/**
 * Thin FGAA lifecycle logger that writes to both Android logcat (`"FGAA"`) and
 * [FgaaLogRingBuffer]. Safe to call in pure JVM unit tests where `android.util.Log` is stubbed.
 */
internal object FgaaLog {
    private const val TAG = "FGAA"

    fun i(message: String, tr: Throwable? = null) {
        runCatching {
            if (tr != null) android.util.Log.i(TAG, message, tr) else android.util.Log.i(TAG, message)
        }
        FgaaLogRingBuffer.append('I', formatWithThrowable(message, tr))
    }

    fun w(message: String, tr: Throwable? = null) {
        runCatching {
            if (tr != null) android.util.Log.w(TAG, message, tr) else android.util.Log.w(TAG, message)
        }
        FgaaLogRingBuffer.append('W', formatWithThrowable(message, tr))
    }

    fun e(message: String, tr: Throwable? = null) {
        runCatching {
            if (tr != null) android.util.Log.e(TAG, message, tr) else android.util.Log.e(TAG, message)
        }
        FgaaLogRingBuffer.append('E', formatWithThrowable(message, tr))
    }

    private fun formatWithThrowable(message: String, tr: Throwable?): String {
        if (tr == null) return message
        val errDetail = tr.message?.takeIf { it.isNotBlank() } ?: tr.javaClass.simpleName
        return "$message ($errDetail)"
    }
}
