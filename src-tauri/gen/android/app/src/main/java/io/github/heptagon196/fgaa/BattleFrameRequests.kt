package io.github.heptagon196.fgaa

import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/** Cumulative capture pipeline counters exposed by runtime diagnostics (API-02). */
internal data class CaptureCounterSnapshot(
    val batchReads: Long = 0L,
    val batchPulls: Long = 0L,
    val batchStaticHits: Long = 0L,
    val batchStatusOnly: Long = 0L,
) {
    operator fun plus(other: CaptureCounterSnapshot): CaptureCounterSnapshot =
        CaptureCounterSnapshot(
            batchReads = batchReads + other.batchReads,
            batchPulls = batchPulls + other.batchPulls,
            batchStaticHits = batchStaticHits + other.batchStaticHits,
            batchStatusOnly = batchStatusOnly + other.batchStatusOnly,
        )
}

/**
 * One FGA reader, one existing Shizuku pump. A request is satisfied by publishing a frame
 * or by the mirror confirming that the published image is still current. A status-only
 * heartbeat cannot satisfy a request that arrived while its Binder call was in flight.
 */
internal class BattleFrameRequests(val session: Int) {
    class Request internal constructor() {
        internal val done = CountDownLatch(1)
        internal var valid = false
    }

    @Volatile var pending: Request? = null
        private set
    private var closed = false
    private var reads = 0L
    private var pulls = 0L
    private var staticChecks = 0L
    private var statusOnly = 0L

    fun refresh(wake: () -> Unit, timeoutMs: Long = 1_500L) {
        val request = synchronized(this) {
            check(!closed) { "Battle capture stopped" }
            reads++
            check(pending == null) { "Concurrent battle frame request" }
            Request().also { pending = it }
        }
        try {
            wake()
            check(request.done.await(timeoutMs, TimeUnit.MILLISECONDS)) { "Battle frame refresh timed out" }
            check(request.valid) { "Battle frame unavailable or capture session changed" }
        } finally {
            synchronized(this) {
                if (pending === request) pending = null
            }
        }
    }

    @Synchronized fun complete(request: Request?, valid: Boolean) {
        if (request == null || pending !== request) return
        pending = null
        request.valid = valid
        request.done.countDown()
    }

    // Count only normal pump decisions, excluding display recovery and one-off controller setup.
    @Synchronized fun onPull() { pulls++ }
    @Synchronized fun onStaticMirror() { staticChecks++ }
    @Synchronized fun onStatusOnly() { statusOnly++ }
    @Synchronized fun recordDirectRead(changed: Boolean) {
        reads++
        if (changed) pulls++ else staticChecks++
    }
    @Synchronized fun snapshot(): CaptureCounterSnapshot =
        CaptureCounterSnapshot(
            batchReads = reads,
            batchPulls = pulls,
            batchStaticHits = staticChecks,
            batchStatusOnly = statusOnly,
        )
    @Synchronized fun summary() =
        "Battle capture reads=$reads pulls=$pulls static=$staticChecks statusOnly=$statusOnly"

    @Synchronized fun close() {
        closed = true
        complete(pending, false)
    }

    companion object {
        const val STATUS_INTERVAL_MS = 300L
        const val RELAXED_STATUS_INTERVAL_MS = 800L
    }
}
