package io.github.heptagon196.fgaa

import android.os.Debug
import android.os.Process
import android.os.SystemClock
import android.system.Os
import android.system.OsConstants
import java.io.BufferedReader
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import kotlin.math.round
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray

/** Parsed CPU ticks from a Linux `/proc/<pid>/stat` or `/proc/<pid>/task/<tid>/stat` line. */
internal data class ProcStatSample(
    val pid: Int,
    val comm: String,
    val utimeTicks: Long,
    val stimeTicks: Long,
) {
    val totalTicks: Long get() = utimeTicks + stimeTicks
}

/** Aggregated CPU usage for one thread name (grouped across identical worker-pool names). */
internal data class RuntimeThreadCpuEntry(
    val name: String,
    val count: Int,
    val userSecs: Double,
    val sysSecs: Double,
    val windowDeltaSecs: Double,
)

internal data class RuntimeMemorySnapshot(
    val pssTotal: Double? = null,
    val rssTotal: Double? = null,
    val nativeHeapPss: Double? = null,
    val dalvikHeapPss: Double? = null,
    val graphicsPss: Double? = null,
    val swapPss: Double? = null,
)

internal data class RuntimeCaptureSnapshot(
    val captureBackend: String? = null,
    val surfaceDirect: Boolean? = null,
    val captureWidth: Int? = null,
    val captureHeight: Int? = null,
    val displayWidth: Int? = null,
    val displayHeight: Int? = null,
    val captureCounters: CaptureCounterSnapshot = CaptureCounterSnapshot(),
)

internal data class RuntimeCpuSnapshot(
    val processUserSecs: Double? = null,
    val processSysSecs: Double? = null,
    val topThreads: List<RuntimeThreadCpuEntry> = emptyList(),
)

internal data class RuntimeSmapsBucket(
    val name: String,
    val pssMiB: Double,
    val swapPssMiB: Double,
    val rssMiB: Double,
    val privateDirtyMiB: Double,
)

internal data class RuntimeNativeAllocatorSnapshot(
    val allocMiB: Double,
    val freeMiB: Double,
    val arenaMiB: Double,
    val mmapMiB: Double,
)

internal data class RuntimeDiagnosticsSnapshot(
    val observedAt: String,
    val processUptimeSecs: Long,
    val capture: RuntimeCaptureSnapshot,
    val memoryMiB: RuntimeMemorySnapshot,
    val cpu: RuntimeCpuSnapshot,
    val recentLogTail: List<String>,
    val smapsTopBuckets: List<RuntimeSmapsBucket> = emptyList(),
    val nativeAllocator: RuntimeNativeAllocatorSnapshot? = null,
) {
    fun toJson(): JsonObject = buildJsonObject {
        put("observedAt", observedAt)
        put("processUptimeSecs", processUptimeSecs)
        if (capture.captureBackend != null) put("captureBackend", capture.captureBackend) else put("captureBackend", JsonNull)
        if (capture.surfaceDirect != null) put("surfaceDirect", capture.surfaceDirect) else put("surfaceDirect", JsonNull)
        if (capture.captureWidth != null && capture.captureHeight != null &&
            capture.captureWidth > 0 && capture.captureHeight > 0
        ) {
            put("captureSize", buildJsonObject {
                put("width", capture.captureWidth)
                put("height", capture.captureHeight)
            })
        } else {
            put("captureSize", JsonNull)
        }
        if (capture.displayWidth != null && capture.displayHeight != null &&
            capture.displayWidth > 0 && capture.displayHeight > 0
        ) {
            put("displaySize", buildJsonObject {
                put("width", capture.displayWidth)
                put("height", capture.displayHeight)
            })
        } else {
            put("displaySize", JsonNull)
        }
        put("captureCounters", buildJsonObject {
            put("batchReads", capture.captureCounters.batchReads)
            put("batchPulls", capture.captureCounters.batchPulls)
            put("batchStaticHits", capture.captureCounters.batchStaticHits)
            put("batchStatusOnly", capture.captureCounters.batchStatusOnly)
        })
        put("memoryMiB", buildJsonObject {
            putNullableRounded("pssTotal", memoryMiB.pssTotal)
            putNullableRounded("rssTotal", memoryMiB.rssTotal)
            putNullableRounded("nativeHeapPss", memoryMiB.nativeHeapPss)
            putNullableRounded("dalvikHeapPss", memoryMiB.dalvikHeapPss)
            putNullableRounded("graphicsPss", memoryMiB.graphicsPss)
            putNullableRounded("swapPss", memoryMiB.swapPss)
        })
        put("cpu", buildJsonObject {
            putNullableRounded("processUserSecs", cpu.processUserSecs)
            putNullableRounded("processSysSecs", cpu.processSysSecs)
            putJsonArray("topThreads") {
                for (thread in cpu.topThreads) {
                    add(buildJsonObject {
                        put("name", thread.name)
                        if (thread.count > 1) {
                            put("count", thread.count)
                        }
                        put("userSecs", round2(thread.userSecs))
                        put("sysSecs", round2(thread.sysSecs))
                        put("windowDeltaSecs", round2(thread.windowDeltaSecs))
                    })
                }
            }
        })
        putJsonArray("recentLogTail") {
            for (line in recentLogTail) {
                add(JsonPrimitive(line))
            }
        }
        putJsonArray("smapsTopBuckets") {
            for (bucket in smapsTopBuckets) {
                add(buildJsonObject {
                    put("name", bucket.name)
                    put("pssMiB", round2(bucket.pssMiB))
                    put("swapPssMiB", round2(bucket.swapPssMiB))
                    put("rssMiB", round2(bucket.rssMiB))
                    put("privateDirtyMiB", round2(bucket.privateDirtyMiB))
                })
            }
        }
        if (nativeAllocator != null) {
            put("nativeAllocator", buildJsonObject {
                put("allocMiB", round2(nativeAllocator.allocMiB))
                put("freeMiB", round2(nativeAllocator.freeMiB))
                put("arenaMiB", round2(nativeAllocator.arenaMiB))
                put("mmapMiB", round2(nativeAllocator.mmapMiB))
            })
        } else {
            put("nativeAllocator", JsonNull)
        }
    }

    fun toJsonString(): String = toJson().toString()

    private fun kotlinx.serialization.json.JsonObjectBuilder.putNullableRounded(key: String, value: Double?) {
        if (value != null && value.isFinite()) {
            put(key, round2(value))
        } else {
            put(key, JsonNull)
        }
    }

    companion object {
        internal fun round2(value: Double): Double = round(value * 100.0) / 100.0
    }
}

/**
 * Pure JVM-testable thread CPU delta tracker. Keeps only the previous on-demand sample's per-TID
 * total ticks in memory so repeated calls compute accurate `windowDeltaSecs` with zero background
 * polling threads.
 */
internal class RuntimeThreadDeltaTracker(
    private val topLimit: Int = 10,
) {
    private val lock = Any()
    private var hasPreviousSample = false
    private var prevThreadTicks: Map<Int, Long> = emptyMap()

    fun updateAndGroup(
        samples: List<ProcStatSample>,
        clkTck: Long,
    ): List<RuntimeThreadCpuEntry> {
        val ticksPerSec = clkTck.coerceAtLeast(1L).toDouble()
        val deltaByTid: Map<Int, Long> = synchronized(lock) {
            val deltas = HashMap<Int, Long>(samples.size)
            val nextPrev = HashMap<Int, Long>(samples.size)
            for (sample in samples) {
                val total = sample.totalTicks.coerceAtLeast(0L)
                nextPrev[sample.pid] = total
                if (hasPreviousSample) {
                    val prev = prevThreadTicks[sample.pid]
                    deltas[sample.pid] = if (prev != null) {
                        (total - prev).coerceAtLeast(0L)
                    } else {
                        total
                    }
                } else {
                    deltas[sample.pid] = 0L
                }
            }
            prevThreadTicks = nextPrev
            hasPreviousSample = true
            deltas
        }

        data class GroupAcc(
            var count: Int = 0,
            var utime: Long = 0L,
            var stime: Long = 0L,
            var delta: Long = 0L,
        )

        val grouped = LinkedHashMap<String, GroupAcc>()
        for (sample in samples) {
            val cleanName = FgaaLogRingBuffer.sanitizeMessage(sample.comm).ifBlank { "thread" }
            val acc = grouped.getOrPut(cleanName) { GroupAcc() }
            acc.count += 1
            acc.utime += sample.utimeTicks.coerceAtLeast(0L)
            acc.stime += sample.stimeTicks.coerceAtLeast(0L)
            acc.delta += deltaByTid[sample.pid] ?: 0L
        }

        return grouped.entries
            .map { (name, acc) ->
                RuntimeThreadCpuEntry(
                    name = name,
                    count = acc.count,
                    userSecs = acc.utime.toDouble() / ticksPerSec,
                    sysSecs = acc.stime.toDouble() / ticksPerSec,
                    windowDeltaSecs = acc.delta.toDouble() / ticksPerSec,
                )
            }
            .sortedWith(
                compareByDescending<RuntimeThreadCpuEntry> { it.windowDeltaSecs }
                    .thenByDescending { it.userSecs + it.sysSecs }
                    .thenBy { it.name },
            )
            .take(topLimit)
    }

    fun reset() = synchronized(lock) {
        hasPreviousSample = false
        prevThreadTicks = emptyMap()
    }
}

/**
 * Pure JVM-testable on-demand Android runtime diagnostics collector (API-02).
 * Zero background threads, `<3ms` on-demand collection from `/proc/self/stat`,
 * `/proc/self/statm`, `/proc/self/task`, `Debug.getMemoryInfo()`, capture counters,
 * and [FgaaLogRingBuffer].
 */
internal object AndroidRuntimeDiagnostics {
    private const val DEFAULT_CLK_TCK = 100L
    private const val DEFAULT_PAGE_SIZE = 4096L
    private const val BYTES_PER_MIB = 1024.0 * 1024.0
    internal const val DEFAULT_SMAPS_TOP_LIMIT = 15
    private const val MAX_SMAPS_LINES = 250_000
    private const val MAX_BUCKET_NAME_LENGTH = 80

    private val threadTracker = RuntimeThreadDeltaTracker(topLimit = 10)
    private val utcFormatLock = Any()
    private val utcFormatter = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss'Z'", Locale.US).apply {
        timeZone = TimeZone.getTimeZone("UTC")
    }

    internal fun formatUtcRfc3339(wallTimeMs: Long): String = synchronized(utcFormatLock) {
        utcFormatter.format(Date(wallTimeMs))
    }

    /**
     * Parses a Linux `/proc/<pid>/stat` or `/proc/<pid>/task/<tid>/stat` line.
     * Uses `indexOf('(')` and `lastIndexOf(')')` so thread names containing spaces or parentheses
     * are parsed safely without shifting field indices.
     * After `") "`, field 0 is `state` (#3), field 11 is `utime` (#14), field 12 is `stime` (#15).
     */
    internal fun parseProcStat(content: String?): ProcStatSample? {
        if (content.isNullOrBlank()) return null
        val firstParen = content.indexOf('(')
        val lastParen = content.lastIndexOf(')')
        if (firstParen <= 0 || lastParen <= firstParen) return null
        val pid = content.substring(0, firstParen).trim().toIntOrNull() ?: return null
        val comm = content.substring(firstParen + 1, lastParen)
        val tail = content.substring(lastParen + 1).trim()
        if (tail.isEmpty()) return null
        val fields = tail.split(Regex("\\s+"))
        if (fields.size <= 12) return null
        val utime = fields[11].toLongOrNull() ?: return null
        val stime = fields[12].toLongOrNull() ?: return null
        return ProcStatSample(
            pid = pid,
            comm = comm,
            utimeTicks = utime.coerceAtLeast(0L),
            stimeTicks = stime.coerceAtLeast(0L),
        )
    }

    /** Parses Linux `/proc/self/statm` (`size resident shared ...`) returning RSS in MiB. */
    internal fun parseProcStatmRssMiB(content: String?, pageSizeBytes: Long = DEFAULT_PAGE_SIZE): Double? {
        if (content.isNullOrBlank()) return null
        val fields = content.trim().split(Regex("\\s+"))
        if (fields.size < 2) return null
        val residentPages = fields[1].toLongOrNull()?.takeIf { it >= 0L } ?: return null
        val pageBytes = pageSizeBytes.coerceAtLeast(512L)
        return (residentPages.toDouble() * pageBytes.toDouble()) / BYTES_PER_MIB
    }

    /**
     * Normalizes a `/proc/self/smaps` VMA pathname into a compact, privacy-safe aggregation bucket:
     * - Empty -> `[anon]`
     * - `[anon:scudo:primary]`, `[anon:scudo:secondary]`, `[anon:libc_malloc]`, `[anon:dalvik-*]`,
     *   `[anon:dmabuf]` preserved verbatim
     * - `[anon:stack_and_tls:...]` -> `[anon:stack_and_tls]`; `[stack:1234]` -> `[stack]`
     * - `/dmabuf*` or `dmabuf*` -> `[anon:dmabuf]`; `/dev/kgsl*` -> `kgsl`
     * - File-backed mappings (`.so`, `.apk`, `.vdex`, `.odex`, `.ttf`, etc.) -> basename only (no paths!)
     */
    internal fun normalizeSmapsBucketName(rawPath: String?): String {
        var name = rawPath?.trim().orEmpty()
        if (name.endsWith(" (deleted)")) {
            name = name.substring(0, name.length - " (deleted)".length).trim()
        }
        if (name.isEmpty()) return "[anon]"
        if (name.startsWith("[")) {
            return when {
                name.startsWith("[anon:stack_and_tls:") -> "[anon:stack_and_tls]"
                name.startsWith("[stack:") -> "[stack]"
                name.startsWith("[anon:dmabuf") -> "[anon:dmabuf]"
                else -> name.take(MAX_BUCKET_NAME_LENGTH)
            }
        }
        val lower = name.lowercase(Locale.ROOT)
        if (lower == "/dmabuf" || lower.startsWith("/dmabuf/") || lower.startsWith("dmabuf")) {
            return "[anon:dmabuf]"
        }
        if (lower.startsWith("/dev/kgsl") || lower.contains("kgsl-3d")) {
            return "kgsl"
        }
        if (lower.startsWith("/memfd:")) {
            return "[memfd]"
        }
        if (lower.startsWith("/dev/ashmem")) {
            return "[ashmem]"
        }
        val slash = name.lastIndexOf('/')
        val base = if (slash >= 0 && slash + 1 < name.length) name.substring(slash + 1) else name
        val cleanBase = base.trim().ifEmpty { "[anon]" }
        return cleanBase.take(MAX_BUCKET_NAME_LENGTH)
    }

    /**
     * Parses `/proc/self/smaps` line-by-line with zero regexes and minimal allocations, returning
     * the top [topLimit] normalized buckets sorted descending by `pssMiB + swapPssMiB`.
     */
    internal fun parseProcSelfSmaps(
        reader: BufferedReader,
        topLimit: Int = DEFAULT_SMAPS_TOP_LIMIT,
        maxLines: Int = MAX_SMAPS_LINES,
    ): List<RuntimeSmapsBucket> {
        class BucketAcc(
            var pssKb: Long = 0L,
            var swapPssKb: Long = 0L,
            var rssKb: Long = 0L,
            var privateDirtyKb: Long = 0L,
        )

        val buckets = HashMap<String, BucketAcc>(64)
        var currentAcc: BucketAcc? = null
        var linesRead = 0

        while (linesRead < maxLines) {
            val line = reader.readLine() ?: break
            linesRead++
            if (line.isEmpty()) continue
            val first = line[0]
            if (isSmapsHeaderLine(line, first)) {
                val rawPath = extractSmapsHeaderPath(line)
                val bucketName = normalizeSmapsBucketName(rawPath)
                currentAcc = buckets.getOrPut(bucketName) { BucketAcc() }
                continue
            }
            val acc = currentAcc ?: continue
            when (first) {
                'P' -> {
                    if (line.startsWith("Pss:")) {
                        acc.pssKb += parseSmapsKbValue(line, 4)
                    } else if (line.startsWith("Private_Dirty:")) {
                        acc.privateDirtyKb += parseSmapsKbValue(line, 14)
                    }
                }
                'S' -> {
                    if (line.startsWith("SwapPss:")) {
                        acc.swapPssKb += parseSmapsKbValue(line, 8)
                    }
                }
                'R' -> {
                    if (line.startsWith("Rss:")) {
                        acc.rssKb += parseSmapsKbValue(line, 4)
                    }
                }
            }
        }

        if (buckets.isEmpty()) return emptyList()
        return buckets.entries
            .asSequence()
            .filter { (_, acc) ->
                acc.pssKb > 0L || acc.swapPssKb > 0L || acc.rssKb > 0L || acc.privateDirtyKb > 0L
            }
            .sortedWith(
                compareByDescending<Map.Entry<String, BucketAcc>> { it.value.pssKb + it.value.swapPssKb }
                    .thenByDescending { it.value.pssKb }
                    .thenBy { it.key },
            )
            .take(topLimit.coerceAtLeast(1))
            .map { (name, acc) ->
                RuntimeSmapsBucket(
                    name = name,
                    pssMiB = acc.pssKb.toDouble() / 1024.0,
                    swapPssMiB = acc.swapPssKb.toDouble() / 1024.0,
                    rssMiB = acc.rssKb.toDouble() / 1024.0,
                    privateDirtyMiB = acc.privateDirtyKb.toDouble() / 1024.0,
                )
            }
            .toList()
    }

    private fun isSmapsHeaderLine(line: String, first: Char): Boolean {
        if (first !in '0'..'9' && first !in 'a'..'f') return false
        val len = line.length
        var i = 1
        while (i < len) {
            val ch = line[i]
            if (ch == '-') return true
            if (ch == ' ' || ch == ':') return false
            i++
        }
        return false
    }

    private fun extractSmapsHeaderPath(line: String): String {
        // Header columns: addr perms offset dev inode [pathname...]
        val len = line.length
        var idx = 0
        var col = 0
        while (idx < len && col < 5) {
            while (idx < len && line[idx] == ' ') idx++
            if (idx >= len) return ""
            while (idx < len && line[idx] != ' ') idx++
            col++
        }
        while (idx < len && line[idx] == ' ') idx++
        return if (idx < len) line.substring(idx) else ""
    }

    private fun parseSmapsKbValue(line: String, startIndex: Int): Long =
        parseSmapsKbValueOrNull(line, startIndex) ?: 0L

    private fun parseSmapsKbValueOrNull(line: String, startIndex: Int): Long? {
        val len = line.length
        var i = startIndex
        while (i < len && (line[i] == ' ' || line[i] == '\t')) i++
        var value = 0L
        var sawDigit = false
        while (i < len) {
            val ch = line[i]
            if (ch in '0'..'9') {
                sawDigit = true
                value = value * 10L + (ch - '0').toLong()
                i++
            } else {
                break
            }
        }
        return if (sawDigit) value else null
    }

    /**
     * Parses `SwapPss:` (proportional swapped PSS in kB) from Linux `/proc/self/smaps_rollup` and
     * returns MiB. Deliberately matches `SwapPss:` (agreeing with `dumpsys meminfo` `TOTAL SWAP PSS`
     * and `/proc/self/smaps`) and ignores unproportional `Swap:` (which `Debug.MemoryInfo`'s
     * `summary.total-swap` reports including shared zygote/framework pages).
     */
    internal fun parseProcSmapsRollupSwapPssMiB(content: String?): Double? {
        if (content.isNullOrBlank()) return null
        val len = content.length
        var pos = 0
        while (pos < len) {
            val lineEnd = content.indexOf('\n', pos).let { if (it < 0) len else it }
            if (lineEnd - pos >= 8 && content.regionMatches(pos, "SwapPss:", 0, 8)) {
                val kb = parseSmapsKbValueOrNull(content.substring(pos, lineEnd), 8) ?: return null
                return kb.toDouble() / 1024.0
            }
            pos = lineEnd + 1
        }
        return null
    }

    /**
     * Parses `NativeFgaBridge.nativeHeapAllocatorStatsJson()` (`mallinfo2()` bytes JSON):
     * `{"arenaBytes":u64,"uordblksBytes":u64,"fordblksBytes":u64,"hblkhdBytes":u64}`
     * into MiB fields `{allocMiB, freeMiB, arenaMiB, mmapMiB}`.
     */
    internal fun parseNativeAllocatorStats(rawJson: String?): RuntimeNativeAllocatorSnapshot? {
        if (rawJson.isNullOrBlank()) return null
        return runCatching {
            val obj = Json.parseToJsonElement(rawJson) as? JsonObject ?: return@runCatching null
            val uordblks = (obj["uordblksBytes"] as? JsonPrimitive)?.doubleOrNull ?: return@runCatching null
            val fordblks = (obj["fordblksBytes"] as? JsonPrimitive)?.doubleOrNull ?: return@runCatching null
            val arena = (obj["arenaBytes"] as? JsonPrimitive)?.doubleOrNull ?: return@runCatching null
            val hblkhd = (obj["hblkhdBytes"] as? JsonPrimitive)?.doubleOrNull ?: return@runCatching null
            if (!uordblks.isFinite() || !fordblks.isFinite() || !arena.isFinite() || !hblkhd.isFinite()) {
                return@runCatching null
            }
            RuntimeNativeAllocatorSnapshot(
                allocMiB = (uordblks.coerceAtLeast(0.0)) / BYTES_PER_MIB,
                freeMiB = (fordblks.coerceAtLeast(0.0)) / BYTES_PER_MIB,
                arenaMiB = (arena.coerceAtLeast(0.0)) / BYTES_PER_MIB,
                mmapMiB = (hblkhd.coerceAtLeast(0.0)) / BYTES_PER_MIB,
            )
        }.getOrNull()
    }

    /** Pure JVM-testable assembly helper used by both Android live collection and unit tests. */
    internal fun collectFromSources(
        wallTimeMs: Long,
        processUptimeSecs: Long,
        procSelfStat: String?,
        procSelfStatm: String?,
        threadStatLines: List<String>,
        clkTck: Long = DEFAULT_CLK_TCK,
        pageSizeBytes: Long = DEFAULT_PAGE_SIZE,
        debugMemory: RuntimeMemorySnapshot = RuntimeMemorySnapshot(),
        capture: RuntimeCaptureSnapshot = RuntimeCaptureSnapshot(),
        recentLogTail: List<String> = emptyList(),
        tracker: RuntimeThreadDeltaTracker = threadTracker,
        smapsTopBuckets: List<RuntimeSmapsBucket> = emptyList(),
        nativeAllocator: RuntimeNativeAllocatorSnapshot? = null,
        procSelfSmapsRollup: String? = null,
    ): RuntimeDiagnosticsSnapshot {
        val ticksPerSec = clkTck.coerceAtLeast(1L).toDouble()
        val selfStat = parseProcStat(procSelfStat)
        val threadSamples = threadStatLines.mapNotNull { parseProcStat(it) }
        val topThreads = tracker.updateAndGroup(threadSamples, clkTck)
        val rssFromStatm = parseProcStatmRssMiB(procSelfStatm, pageSizeBytes)
        val swapPssFromRollup = parseProcSmapsRollupSwapPssMiB(procSelfSmapsRollup)

        return RuntimeDiagnosticsSnapshot(
            observedAt = formatUtcRfc3339(wallTimeMs),
            processUptimeSecs = processUptimeSecs.coerceAtLeast(0L),
            capture = capture,
            memoryMiB = debugMemory.copy(
                rssTotal = debugMemory.rssTotal ?: rssFromStatm,
                swapPss = swapPssFromRollup ?: debugMemory.swapPss,
            ),
            cpu = RuntimeCpuSnapshot(
                processUserSecs = selfStat?.let { it.utimeTicks.toDouble() / ticksPerSec },
                processSysSecs = selfStat?.let { it.stimeTicks.toDouble() / ticksPerSec },
                topThreads = topThreads,
            ),
            recentLogTail = recentLogTail.takeLast(FgaaLogRingBuffer.MAX_LINES),
            smapsTopBuckets = smapsTopBuckets,
            nativeAllocator = nativeAllocator,
        )
    }

    /** Live Android on-demand collector invoked by [NativeFgaBridge.runtimeDiagnosticsDirectJson]. */
    fun collectLiveJson(): String {
        val wallTimeMs = System.currentTimeMillis()
        val uptimeSecs = runCatching {
            val now = SystemClock.elapsedRealtime()
            val start = Process.getStartElapsedRealtime()
            ((now - start).coerceAtLeast(0L)) / 1000L
        }.getOrElse {
            runCatching { SystemClock.elapsedRealtime() / 1000L }.getOrDefault(0L)
        }

        val clkTck = runCatching { Os.sysconf(OsConstants._SC_CLK_TCK) }
            .getOrDefault(DEFAULT_CLK_TCK)
            .takeIf { it > 0L } ?: DEFAULT_CLK_TCK
        val pageSize = runCatching { Os.sysconf(OsConstants._SC_PAGESIZE) }
            .getOrDefault(DEFAULT_PAGE_SIZE)
            .takeIf { it > 0L } ?: DEFAULT_PAGE_SIZE

        val selfStat = runCatching { File("/proc/self/stat").readText() }.getOrNull()
        val selfStatm = runCatching { File("/proc/self/statm").readText() }.getOrNull()
        val selfSmapsRollup = runCatching { File("/proc/self/smaps_rollup").readText() }.getOrNull()
        val threadStats = runCatching {
            val taskDir = File("/proc/self/task")
            val entries = taskDir.listFiles() ?: emptyArray()
            val lines = ArrayList<String>(entries.size)
            for (tidDir in entries) {
                val statFile = File(tidDir, "stat")
                runCatching { statFile.readText() }.getOrNull()?.let { lines.add(it) }
            }
            lines
        }.getOrDefault(emptyList())

        val debugMem = runCatching {
            val info = Debug.MemoryInfo()
            Debug.getMemoryInfo(info)
            val graphicsKb = runCatching { info.getMemoryStat("summary.graphics")?.toDoubleOrNull() }.getOrNull()
            val swapKb = runCatching { info.getMemoryStat("summary.total-swap")?.toDoubleOrNull() }.getOrNull()
            RuntimeMemorySnapshot(
                pssTotal = info.totalPss.toDouble() / 1024.0,
                rssTotal = null,
                nativeHeapPss = info.nativePss.toDouble() / 1024.0,
                dalvikHeapPss = info.dalvikPss.toDouble() / 1024.0,
                graphicsPss = graphicsKb?.div(1024.0),
                swapPss = swapKb?.div(1024.0),
            )
        }.getOrDefault(RuntimeMemorySnapshot())

        val smapsTopBuckets = runCatching {
            File("/proc/self/smaps").bufferedReader(bufferSize = 16 * 1024).use { reader ->
                parseProcSelfSmaps(reader, topLimit = DEFAULT_SMAPS_TOP_LIMIT)
            }
        }.getOrDefault(emptyList())

        val nativeAllocator = parseNativeAllocatorStats(
            NativeFgaBridge.nativeHeapAllocatorStatsJsonSafely(),
        )

        val capture = collectLiveCaptureSnapshot()
        val logs = FgaaLogRingBuffer.tail(FgaaLogRingBuffer.MAX_LINES)

        return collectFromSources(
            wallTimeMs = wallTimeMs,
            processUptimeSecs = uptimeSecs,
            procSelfStat = selfStat,
            procSelfStatm = selfStatm,
            threadStatLines = threadStats,
            clkTck = clkTck,
            pageSizeBytes = pageSize,
            debugMemory = debugMem,
            capture = capture,
            recentLogTail = logs,
            smapsTopBuckets = smapsTopBuckets,
            nativeAllocator = nativeAllocator,
            procSelfSmapsRollup = selfSmapsRollup,
        ).toJsonString()
    }

    private fun collectLiveCaptureSnapshot(): RuntimeCaptureSnapshot {
        val owner = runCatching { CaptureOwnerTracker.activeOwnerRecord() }.getOrDefault(CaptureOwnerRecord())
        val virtualActive = runCatching { VirtualNativeCapture.active() }.getOrDefault(false)
        val localShizukuActive = runCatching { LocalShizukuCapture.active() }.getOrDefault(false)
        val localA11yActive = runCatching { LocalCaptureService.instance != null }.getOrDefault(false)

        return when {
            virtualActive || owner.backend == CaptureBackendKind.VIRTUAL_SHIZUKU -> {
                val st = runCatching { VirtualNativeCapture.status() }.getOrNull()
                val w = st?.optInt("width", 0)?.takeIf { it > 0 }
                val h = st?.optInt("height", 0)?.takeIf { it > 0 }
                RuntimeCaptureSnapshot(
                    captureBackend = AgentLaunchGameOrchestrator.BACKEND_VIRTUAL_SHIZUKU,
                    surfaceDirect = st?.optBoolean("surfaceDirect", false),
                    captureWidth = w,
                    captureHeight = h,
                    displayWidth = w,
                    displayHeight = h,
                    captureCounters = runCatching { VirtualNativeCapture.captureCountersSnapshot() }
                        .getOrDefault(CaptureCounterSnapshot()),
                )
            }
            localShizukuActive || owner.backend == CaptureBackendKind.LOCAL_SHIZUKU -> {
                val st = runCatching { LocalShizukuCapture.status() }.getOrNull()
                RuntimeCaptureSnapshot(
                    captureBackend = AgentLaunchGameOrchestrator.BACKEND_LOCAL_SHIZUKU,
                    surfaceDirect = st?.optBoolean("surfaceDirect", false),
                    captureWidth = st?.optInt("captureWidth", 0)?.takeIf { it > 0 },
                    captureHeight = st?.optInt("captureHeight", 0)?.takeIf { it > 0 },
                    displayWidth = st?.let { it.optInt("displayWidth", it.optInt("width", 0)) }?.takeIf { it > 0 },
                    displayHeight = st?.let { it.optInt("displayHeight", it.optInt("height", 0)) }?.takeIf { it > 0 },
                    captureCounters = runCatching { LocalShizukuCapture.captureCountersSnapshot() }
                        .getOrDefault(CaptureCounterSnapshot()),
                )
            }
            localA11yActive || owner.backend == CaptureBackendKind.LOCAL_ACCESSIBILITY -> {
                val st = runCatching { LocalCaptureService.status() }.getOrNull()
                RuntimeCaptureSnapshot(
                    captureBackend = AgentLaunchGameOrchestrator.BACKEND_LOCAL_ACCESSIBILITY,
                    surfaceDirect = true,
                    captureWidth = st?.optInt("captureWidth", 0)?.takeIf { it > 0 },
                    captureHeight = st?.optInt("captureHeight", 0)?.takeIf { it > 0 },
                    displayWidth = st?.let { it.optInt("displayWidth", it.optInt("width", 0)) }?.takeIf { it > 0 },
                    displayHeight = st?.let { it.optInt("displayHeight", it.optInt("height", 0)) }?.takeIf { it > 0 },
                    captureCounters = runCatching { LocalCaptureService.captureCountersSnapshot() }
                        .getOrDefault(CaptureCounterSnapshot()),
                )
            }
            else -> {
                val combined = runCatching { VirtualNativeCapture.captureCountersSnapshot() }
                    .getOrDefault(CaptureCounterSnapshot()) +
                    runCatching { LocalShizukuCapture.captureCountersSnapshot() }
                        .getOrDefault(CaptureCounterSnapshot()) +
                    runCatching { LocalCaptureService.captureCountersSnapshot() }
                        .getOrDefault(CaptureCounterSnapshot())
                RuntimeCaptureSnapshot(
                    captureBackend = null,
                    surfaceDirect = null,
                    captureWidth = null,
                    captureHeight = null,
                    displayWidth = null,
                    displayHeight = null,
                    captureCounters = combined,
                )
            }
        }
    }
}
