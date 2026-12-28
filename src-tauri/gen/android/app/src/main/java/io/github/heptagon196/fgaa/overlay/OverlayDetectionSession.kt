package io.github.heptagon196.fgaa.overlay

import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import io.github.heptagon196.fgaa.LocalShizukuCapture
import io.github.heptagon196.fgaa.NativeFgaBridge
import io.github.heptagon196.fgaa.OverlayDetectionOrigin
import java.util.concurrent.Executor
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import org.json.JSONObject

/** Explicit result classification for page auto-detection (Astra P1 #6 & #11). */
internal sealed class OverlayDetectionResult {
    abstract val origin: OverlayDetectionOrigin

    data class ExplicitMode(val mode: String, val elapsedMs: Long) : OverlayDetectionResult() {
        override val origin: OverlayDetectionOrigin = OverlayDetectionOrigin.EXPLICIT_MODE
    }

    data class FallbackBattle(val elapsedMs: Long) : OverlayDetectionResult() {
        override val origin: OverlayDetectionOrigin = OverlayDetectionOrigin.FALLBACK_BATTLE
    }

    data class UnsupportedMode(val mode: String, val elapsedMs: Long) : OverlayDetectionResult() {
        override val origin: OverlayDetectionOrigin = OverlayDetectionOrigin.UNSUPPORTED_MODE
    }

    data class TimedOut(val elapsedMs: Long, val pendingCleanup: Boolean) : OverlayDetectionResult() {
        override val origin: OverlayDetectionOrigin = OverlayDetectionOrigin.TIMED_OUT
    }

    data class Failed(val reason: String, val elapsedMs: Long) : OverlayDetectionResult() {
        override val origin: OverlayDetectionOrigin = OverlayDetectionOrigin.FAILED
    }

    data object Cancelled : OverlayDetectionResult() {
        override val origin: OverlayDetectionOrigin = OverlayDetectionOrigin.CANCELLED
    }
}

internal data class OverlayPollReply(
    val active: Boolean?,
    val error: String? = null,
)

/** Injectable bridge abstraction enabling pure JVM timeout & stress tests. */
internal interface OverlayDetectionBridge {
    fun prepareCaptureIfNeeded()
    fun startDetect(revision: Long, server: String): Pair<String, Long>?
    fun pollDetect(instanceId: String, taskId: Long, cancel: Boolean): OverlayPollReply
    fun readDetectionResultMode(taskId: Long): String?
}

/** Injectable main-thread scheduler enabling deterministic JVM deadline tests. */
internal interface OverlayMainScheduler {
    fun post(action: Runnable)
    fun postDelayed(action: Runnable, delayMs: Long)
    fun removeCallbacks(action: Runnable)
}

internal class AndroidMainScheduler(
    private val handler: Handler = Handler(Looper.getMainLooper()),
) : OverlayMainScheduler {
    override fun post(action: Runnable) { handler.post(action) }
    override fun postDelayed(action: Runnable, delayMs: Long) { handler.postDelayed(action, delayMs) }
    override fun removeCallbacks(action: Runnable) { handler.removeCallbacks(action) }
}

/**
 * Process-wide daemon cancellation executor immune to per-launcher `worker.shutdown()` (Astra P1 #7).
 * Guarantees late `taskId` arrivals after timeout/cancel/host-destroy always issue a Rust cancel.
 */
internal object OverlayCancellationChannel {
    private val daemonExecutor: Executor = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "FGAA-OverlayCancel").apply { isDaemon = true }
    }

    fun submit(executor: Executor = daemonExecutor, task: () -> Unit) {
        runCatching {
            executor.execute {
                runCatching(task)
            }
        }
    }
}

internal object NativeOverlayDetectionBridge : OverlayDetectionBridge {
    override fun prepareCaptureIfNeeded() {
        if (LocalShizukuCapture.active()) {
            LocalShizukuCapture.prepareForOverlayLaunch()
        }
    }

    override fun startDetect(revision: Long, server: String): Pair<String, Long>? {
        val reply = runCatching {
            JSONObject(NativeFgaBridge.detectPage(revision, server) ?: "{}")
        }.getOrNull() ?: return null
        if (!reply.has("taskId") || !reply.has("instanceId")) return null
        val tid = reply.optLong("taskId", -1L)
        val inst = reply.optString("instanceId", "").trim()
        return if (tid >= 0L && inst.isNotEmpty()) inst to tid else null
    }

    override fun pollDetect(instanceId: String, taskId: Long, cancel: Boolean): OverlayPollReply {
        val reply = runCatching {
            JSONObject(NativeFgaBridge.pollDetection(instanceId, taskId, cancel) ?: "{}")
        }.getOrNull() ?: return OverlayPollReply(active = null, error = "poll_reply_null")
        val err = reply.optString("error", "").trim().takeIf { it.isNotEmpty() }
        if (err != null) return OverlayPollReply(active = null, error = err)
        if (!reply.has("active")) return OverlayPollReply(active = null, error = "missing_active_field")
        return OverlayPollReply(active = reply.optBoolean("active"), error = null)
    }

    override fun readDetectionResultMode(taskId: Long): String? {
        val raw = NativeFgaBridge.detectionResult(taskId) ?: return null
        val result = runCatching { JSONObject(raw) }.getOrNull() ?: return null
        val payload = result.optJSONObject("payload") ?: return null
        if (payload.optString("reason") != "launcher_detected" || payload.optString("status") != "completed") {
            return null
        }
        return payload.optJSONObject("details")?.optString("mode")?.trim()?.takeIf { it.isNotEmpty() }
    }
}

/**
 * Single-session page detection coordinator with an **independent main-thread 1200ms hard deadline**
 * covering Shizuku capture pre-warm, blocking JNI `detectPage`, and polling (Astra P1 #6 & #7).
 */
internal class OverlayDetectionSession(
    private val bridge: OverlayDetectionBridge = NativeOverlayDetectionBridge,
    private val mainScheduler: OverlayMainScheduler = AndroidMainScheduler(),
    private val worker: ExecutorService = Executors.newSingleThreadExecutor { r ->
        Thread(r, "FGAA-OverlayDetect").apply { isDaemon = true }
    },
    private val cancellationExecutor: Executor? = null,
    private val clockMs: () -> Long = { SystemClock.uptimeMillis() },
    private val timeoutMs: Long = OverlayWorkbenchLayout.DETECT_SOFT_TIMEOUT_MS,
    private val pollIntervalMs: Long = OverlayWorkbenchLayout.DETECT_POLL_INTERVAL_MS,
    private val onStateChanged: () -> Unit = {},
    private val onCleanupStateChanged: (cleanupInFlight: Boolean) -> Unit = {},
) {
    companion object {
        private val SPECIFIC_UTILITY_MODES = setOf(
            "FP",
            "Lottery",
            "PresentBox",
            "CEBomb",
            "ServantLevel",
            "SupportImageMaker",
        )

        fun classifyDetectedMode(
            detectedMode: String?,
            availableModes: Set<String>,
            elapsedMs: Long,
        ): OverlayDetectionResult {
            val mode = detectedMode?.trim().orEmpty()
            if (mode.isEmpty()) {
                return OverlayDetectionResult.Failed("no_mode_detected", elapsedMs)
            }
            if (mode == "Battle") {
                return OverlayDetectionResult.FallbackBattle(elapsedMs)
            }
            if (mode in SPECIFIC_UTILITY_MODES) {
                return if (mode in availableModes) {
                    OverlayDetectionResult.ExplicitMode(mode, elapsedMs)
                } else {
                    OverlayDetectionResult.UnsupportedMode(mode, elapsedMs)
                }
            }
            return OverlayDetectionResult.UnsupportedMode(mode, elapsedMs)
        }
    }

    private class ActiveAttempt(
        val sessionToken: Long,
        val startedAtMs: Long,
        val availableModes: Set<String>,
        val onSettled: (OverlayDetectionResult) -> Unit,
    ) {
        val settled = AtomicBoolean(false)
        @Volatile var instanceId: String = ""
        @Volatile var taskId: Long? = null
        @Volatile var cancelEnqueued = false
        var deadlineRunnable: Runnable? = null
        var pollRunnable: Runnable? = null
    }

    private val lock = Any()
    private val pendingCleanups = AtomicInteger(0)
    @Volatile private var currentAttempt: ActiveAttempt? = null
    @Volatile private var lastKnownTaskId: Long = -1L
    @Volatile private var destroyed = false

    val isDetecting: Boolean
        get() = currentAttempt?.let { !it.settled.get() } == true

    val hasPendingCleanup: Boolean
        get() = pendingCleanups.get() > 0

    fun isDetectionTaskId(taskId: Long): Boolean {
        if (taskId < 0L) return false
        val activeTid = currentAttempt?.taskId
        return taskId == activeTid || taskId == lastKnownTaskId
    }

    /**
     * Begins a single exclusive auto-detection attempt. Returns `false` if destroyed or another
     * attempt is already active (enforcing single-session exclusivity — Astra P1 #7).
     */
    fun start(
        sessionToken: Long,
        revision: Long,
        server: String,
        availableModes: Set<String>,
        onSettled: (OverlayDetectionResult) -> Unit,
    ): Boolean {
        val attempt = ActiveAttempt(
            sessionToken = sessionToken,
            startedAtMs = clockMs(),
            availableModes = availableModes,
            onSettled = onSettled,
        )
        val deadline = Runnable {
            handleHardDeadline(attempt)
        }
        attempt.deadlineRunnable = deadline

        synchronized(lock) {
            if (destroyed) return false
            val existing = currentAttempt
            if (existing != null && !existing.settled.get()) {
                return false
            }
            currentAttempt = attempt
        }

        // Schedule hard deadline on main thread IMMEDIATELY — independent of blocked worker/JNI (Astra P1 #6).
        mainScheduler.postDelayed(deadline, timeoutMs)
        onStateChanged()

        try {
            worker.execute {
                runWorkerStart(attempt, revision, server)
            }
        } catch (t: Throwable) {
            settleOnMain(attempt, OverlayDetectionResult.Failed(t.message ?: "executor_rejected", elapsed(attempt)))
        }
        return true
    }

    /** Cancels any active detection immediately and dispatches backend cancel on the resilient channel. */
    fun cancelActive(deliverCallback: Boolean) {
        val attempt = synchronized(lock) { currentAttempt } ?: return
        if (!attempt.settled.compareAndSet(false, true)) {
            return
        }
        clearScheduledCallbacks(attempt)
        synchronized(lock) {
            if (currentAttempt === attempt) currentAttempt = null
        }
        enqueueBackendCancelIfBound(attempt)
        if (deliverCallback && !destroyed) {
            attempt.onSettled(OverlayDetectionResult.Cancelled)
        }
        onStateChanged()
    }

    fun destroy() {
        destroyed = true
        cancelActive(deliverCallback = false)
        worker.shutdown()
    }

    private fun runWorkerStart(attempt: ActiveAttempt, revision: Long, server: String) {
        try {
            if (attempt.settled.get() || destroyed) return
            bridge.prepareCaptureIfNeeded()
            if (attempt.settled.get() || destroyed) return

            val started = bridge.startDetect(revision, server)
            if (started == null) {
                settleOnMain(attempt, OverlayDetectionResult.Failed("detect_start_failed", elapsed(attempt)))
                return
            }
            val (inst, tid) = started
            synchronized(lock) {
                attempt.instanceId = inst
                attempt.taskId = tid
                lastKnownTaskId = tid
            }
            if (attempt.settled.get() || destroyed) {
                // Late arrival after 1200ms deadline, user cancel, or destroy -> clean up immediately!
                enqueueBackendCancelIfBound(attempt)
                return
            }
            mainScheduler.post(Runnable {
                if (!attempt.settled.get() && !destroyed) {
                    schedulePoll(attempt, delayMs = 0L)
                } else {
                    enqueueBackendCancelIfBound(attempt)
                }
            })
        } catch (t: Throwable) {
            enqueueBackendCancelIfBound(attempt)
            settleOnMain(attempt, OverlayDetectionResult.Failed(t.message ?: t.javaClass.simpleName, elapsed(attempt)))
        }
    }

    private fun schedulePoll(attempt: ActiveAttempt, delayMs: Long) {
        if (attempt.settled.get() || destroyed) return
        val runnable = Runnable {
            if (attempt.settled.get() || destroyed) return@Runnable
            val tid = attempt.taskId ?: return@Runnable
            val inst = attempt.instanceId
            try {
                worker.execute {
                    runWorkerPoll(attempt, inst, tid)
                }
            } catch (t: Throwable) {
                enqueueBackendCancelIfBound(attempt)
                settleOnMain(attempt, OverlayDetectionResult.Failed(t.message ?: "poll_rejected", elapsed(attempt)))
            }
        }
        attempt.pollRunnable = runnable
        if (delayMs <= 0L) {
            mainScheduler.post(runnable)
        } else {
            mainScheduler.postDelayed(runnable, delayMs)
        }
    }

    private fun runWorkerPoll(attempt: ActiveAttempt, instanceId: String, taskId: Long) {
        try {
            if (attempt.settled.get() || destroyed) {
                enqueueBackendCancelIfBound(attempt)
                return
            }
            val reply = bridge.pollDetect(instanceId, taskId, cancel = false)
            if (attempt.settled.get() || destroyed) {
                enqueueBackendCancelIfBound(attempt)
                return
            }
            if (reply.error != null || reply.active == null) {
                enqueueBackendCancelIfBound(attempt)
                settleOnMain(
                    attempt,
                    OverlayDetectionResult.Failed(reply.error ?: "invalid_poll_status", elapsed(attempt)),
                )
                return
            }
            if (reply.active) {
                mainScheduler.post(Runnable {
                    if (!attempt.settled.get() && !destroyed) {
                        schedulePoll(attempt, pollIntervalMs)
                    } else {
                        enqueueBackendCancelIfBound(attempt)
                    }
                })
            } else {
                val detectedMode = bridge.readDetectionResultMode(taskId)
                val result = classifyDetectedMode(detectedMode, attempt.availableModes, elapsed(attempt))
                settleOnMain(attempt, result)
            }
        } catch (t: Throwable) {
            enqueueBackendCancelIfBound(attempt)
            settleOnMain(attempt, OverlayDetectionResult.Failed(t.message ?: t.javaClass.simpleName, elapsed(attempt)))
        }
    }

    private fun handleHardDeadline(attempt: ActiveAttempt) {
        if (!attempt.settled.compareAndSet(false, true)) return
        clearScheduledCallbacks(attempt)
        synchronized(lock) {
            if (currentAttempt === attempt) currentAttempt = null
        }
        val boundNow = enqueueBackendCancelIfBound(attempt)
        val elapsedMs = elapsed(attempt)
        if (!destroyed) {
            attempt.onSettled(OverlayDetectionResult.TimedOut(elapsedMs = elapsedMs, pendingCleanup = boundNow))
        }
        onStateChanged()
    }

    private fun settleOnMain(attempt: ActiveAttempt, result: OverlayDetectionResult) {
        mainScheduler.post(Runnable {
            if (!attempt.settled.compareAndSet(false, true)) return@Runnable
            clearScheduledCallbacks(attempt)
            synchronized(lock) {
                if (currentAttempt === attempt) currentAttempt = null
            }
            if (!destroyed) {
                attempt.onSettled(result)
            }
            onStateChanged()
        })
    }

    private fun clearScheduledCallbacks(attempt: ActiveAttempt) {
        attempt.deadlineRunnable?.let { mainScheduler.removeCallbacks(it) }
        attempt.pollRunnable?.let { mainScheduler.removeCallbacks(it) }
    }

    /**
     * Dispatches a single idempotent backend cancellation onto [OverlayCancellationChannel],
     * succeeding even if this session's `worker` has already been shut down.
     */
    private fun enqueueBackendCancelIfBound(attempt: ActiveAttempt): Boolean {
        val pair: Pair<String, Long> = synchronized(lock) {
            val tid = attempt.taskId ?: return false
            val inst = attempt.instanceId
            if (inst.isEmpty() || attempt.cancelEnqueued) return false
            attempt.cancelEnqueued = true
            inst to tid
        }
        val activeCount = pendingCleanups.incrementAndGet()
        if (activeCount == 1) {
            mainScheduler.post(Runnable { onCleanupStateChanged(true) })
        }
        val cancelTask: () -> Unit = {
            try {
                bridge.pollDetect(pair.first, pair.second, cancel = true)
            } finally {
                val remaining = pendingCleanups.decrementAndGet().coerceAtLeast(0)
                if (remaining == 0) {
                    mainScheduler.post(Runnable { onCleanupStateChanged(false) })
                }
            }
        }
        if (cancellationExecutor != null) {
            OverlayCancellationChannel.submit(cancellationExecutor, cancelTask)
        } else {
            OverlayCancellationChannel.submit(task = cancelTask)
        }
        return true
    }

    private fun elapsed(attempt: ActiveAttempt): Long = (clockMs() - attempt.startedAtMs).coerceAtLeast(0L)
}
