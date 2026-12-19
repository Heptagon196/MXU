package io.github.heptagon196.fgaa

import java.util.concurrent.TimeUnit
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

/** Ordered stages recorded during capture/display teardown. */
enum class TeardownPhase {
    IDLE,
    ACTIVE,
    STOPPING,
    STOPPED,
}

/** Summary of an ordered teardown execution for verification & diagnostics. */
data class TeardownReport(
    val generation: Long,
    val drainedInFlightImages: Boolean,
    val remainingInFlightImages: Int,
    val errors: List<Throwable>,
)

/**
 * Coordinates ordered stop & resource teardown without ImageReader use-after-close races:
 * 1. Disable new input & new frame acquisition (also aborting concurrent migration & cancelling touches).
 * 2. Detach listeners (ImageReader / MediaProjection / display callbacks).
 * 3. Wait for all in-flight ImageReader acquisitions to release their Image buffers.
 * 4. Close ImageReader & release VirtualDisplay & release WakeLock & clear running task references.
 *
 * Deadlock safety: callers MUST release the in-flight image permit (via [exitImageAcquisition])
 * BEFORE acquiring any outer service monitor lock.
 */
class OrderedTeardownCoordinator(
    private val imageReleaseWaitTimeoutMs: Long = 2000L,
) {
    private val stateLock = ReentrantLock()
    private val drainedCondition = stateLock.newCondition()
    private var phase: TeardownPhase = TeardownPhase.IDLE
    private var activeGeneration: Long = 0L
    private var acceptingInput: Boolean = false
    private var acceptingFrames: Boolean = false
    private var inFlightImages: Int = 0

    fun currentPhase(): TeardownPhase = stateLock.withLock { phase }
    fun currentGeneration(): Long = stateLock.withLock { activeGeneration }
    fun inFlightImageCount(): Int = stateLock.withLock { inFlightImages }
    fun isAcceptingInput(expectedGeneration: Long): Boolean = stateLock.withLock {
        phase == TeardownPhase.ACTIVE && acceptingInput && activeGeneration == expectedGeneration
    }

    fun isFramePublishAllowed(expectedGeneration: Long): Boolean = stateLock.withLock {
        phase == TeardownPhase.ACTIVE && acceptingFrames && activeGeneration == expectedGeneration
    }

    /** Activate a new generation for input and frame acquisition. */
    fun activate(generation: Long) {
        stateLock.withLock {
            activeGeneration = generation
            acceptingInput = true
            acceptingFrames = true
            phase = TeardownPhase.ACTIVE
        }
    }

    /**
     * Try to acquire an in-flight image permit before calling ImageReader.acquireLatestImage().
     * Returns false if teardown has started or generation no longer matches.
     */
    fun tryEnterImageAcquisition(expectedGeneration: Long): Boolean = stateLock.withLock {
        if (phase != TeardownPhase.ACTIVE || !acceptingFrames || activeGeneration != expectedGeneration) {
            return@withLock false
        }
        inFlightImages++
        true
    }

    /** Release an in-flight image permit right after Image.close() completes. */
    fun exitImageAcquisition() {
        stateLock.withLock {
            if (inFlightImages > 0) {
                inFlightImages--
            }
            if (inFlightImages == 0) {
                drainedCondition.signalAll()
            }
        }
    }

    /**
     * Execute strict ordered teardown:
     * Step 1: disable new input & frame acquisition (plus cancel touches / abort migrations / clear task refs)
     * Step 2: detach listeners
     * Step 3: wait for in-flight image release
     * Step 4: close ImageReader, release VirtualDisplay, release wakelocks
     */
    fun stopOrdered(
        onDisableInputAndFrames: () -> Unit = {},
        onDetachListeners: () -> Unit = {},
        onCloseReaderAndDisplay: () -> Unit = {},
    ): TeardownReport {
        val stoppedGeneration: Long = stateLock.withLock {
            acceptingInput = false
            acceptingFrames = false
            phase = TeardownPhase.STOPPING
            activeGeneration
        }

        val errors = mutableListOf<Throwable>()

        // Step 1: Disable new input, cancel touches, abort concurrent migration, clear task refs.
        runCatching { onDisableInputAndFrames() }.onFailure { errors.add(it) }

        // Step 2: Detach listeners so no new callbacks are scheduled.
        runCatching { onDetachListeners() }.onFailure { errors.add(it) }

        // Step 3: Wait for all in-flight ImageReader acquisitions to finish and close their Images.
        val (drained, remaining) = awaitInFlightImagesReleased()

        // Step 4: Close ImageReader & VirtualDisplay & WakeLock.
        runCatching { onCloseReaderAndDisplay() }.onFailure { errors.add(it) }

        stateLock.withLock {
            if (activeGeneration == stoppedGeneration) {
                phase = TeardownPhase.STOPPED
            }
        }

        return TeardownReport(
            generation = stoppedGeneration,
            drainedInFlightImages = drained,
            remainingInFlightImages = remaining,
            errors = errors.toList(),
        )
    }

    private fun awaitInFlightImagesReleased(): Pair<Boolean, Int> = stateLock.withLock {
        if (inFlightImages == 0) return@withLock true to 0
        var remainingNs = TimeUnit.MILLISECONDS.toNanos(imageReleaseWaitTimeoutMs)
        while (inFlightImages > 0 && remainingNs > 0L) {
            try {
                remainingNs = drainedCondition.awaitNanos(remainingNs)
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
                break
            }
        }
        (inFlightImages == 0) to inFlightImages
    }
}
