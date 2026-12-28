package io.github.heptagon196.fgaa

import android.annotation.SuppressLint
import android.graphics.PixelFormat
import android.media.Image
import android.media.ImageReader
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.Surface
import org.opencv.core.Mat
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * 2-slot ping-pong [ByteArray] buffer pool preventing per-frame multi-megabyte ART allocations
 * while keeping the previously published snapshot intact during single-reader direct battle.
 */
internal class FrameBufferPool(private val slotCount: Int = 2) {
    init {
        require(slotCount >= 2) { "FrameBufferPool requires at least 2 slots" }
    }

    private val lock = Any()
    private val slots = arrayOfNulls<ByteArray>(slotCount)
    private var cursor = 0
    private var allocatedLength = 0

    fun nextBuffer(byteLength: Int): ByteArray = nextBufferExcluding(byteLength, inUse = null)

    /**
     * Returns a reusable buffer of [byteLength] guaranteed NOT to be reference-equal to [inUse],
     * so static-frame skips can never advance the cursor onto a currently published snapshot.
     */
    fun nextBufferExcluding(byteLength: Int, inUse: ByteArray?): ByteArray = synchronized(lock) {
        require(byteLength > 0) { "Invalid buffer length: $byteLength" }
        if (allocatedLength != byteLength) {
            slots.fill(null)
            allocatedLength = byteLength
            cursor = 0
        }
        for (offset in 0 until slotCount) {
            val idx = (cursor + offset) % slotCount
            val existing = slots[idx]
            if (existing == null || existing !== inUse) {
                cursor = (idx + 1) % slotCount
                return@synchronized existing ?: ByteArray(byteLength).also { slots[idx] = it }
            }
        }
        ByteArray(byteLength)
    }

    fun clear() = synchronized(lock) {
        slots.fill(null)
        allocatedLength = 0
        cursor = 0
    }
}

/**
 * Pure JVM-testable lazy image acquisition gate paired with [OrderedTeardownCoordinator].
 * Guarantees that retained or on-demand images can NEVER be acquired or converted once teardown
 * starts, and that every replaced or retained [AutoCloseable] image is closed before [ImageReader.close].
 */
internal class LazyImageGate<T : AutoCloseable>(
    private val teardown: OrderedTeardownCoordinator,
) {
    private val imageLock = Any()
    private val latest = LatestMirrorImage<T>()

    val hasPendingRetained: Boolean get() = latest.pending

    fun offerRetained(expectedEpoch: Long, acquire: () -> T?): Boolean {
        if (!teardown.tryEnterImageAcquisition(expectedEpoch)) return false
        return try {
            synchronized(imageLock) {
                if (!teardown.isFramePublishAllowed(expectedEpoch)) return false
                val next = acquire() ?: return false
                latest.offer(next)
                true
            }
        } finally {
            teardown.exitImageAcquisition()
        }
    }

    fun <R> consumeRetained(expectedEpoch: Long, convert: (T) -> R): R? {
        if (!teardown.tryEnterImageAcquisition(expectedEpoch)) return null
        return try {
            synchronized(imageLock) {
                if (!teardown.isFramePublishAllowed(expectedEpoch)) return null
                latest.consume(convert)
            }
        } finally {
            teardown.exitImageAcquisition()
        }
    }

    fun <R> acquireAndConvertOnDemand(
        expectedEpoch: Long,
        acquire: () -> T?,
        convert: (T) -> R,
    ): R? {
        if (!teardown.tryEnterImageAcquisition(expectedEpoch)) return null
        return try {
            synchronized(imageLock) {
                if (!teardown.isFramePublishAllowed(expectedEpoch)) return null
                val pending = latest.consume(convert)
                if (pending != null) return pending
                val next = acquire() ?: return null
                next.use(convert)
            }
        } finally {
            teardown.exitImageAcquisition()
        }
    }

    fun closeRetained() {
        synchronized(imageLock) {
            latest.close()
        }
    }

    /** Runs [action] under `imageLock` after closing any retained image, ensuring no conversion is in flight. */
    fun runAfterInFlightReleased(action: () -> Unit) {
        synchronized(imageLock) {
            latest.close()
            action()
        }
    }
}

/**
 * App-process [ImageReader] receiving frames directly from a Shizuku mirror or virtual display [Surface].
 *
 * Architecture mirrors upstream FGA's `ImageReaderScreenshotService`:
 * - `maxImages = 3` (1 retained latest image for static-screen gray->color transitions & lazy
 *   on-demand BGR materialization + 2 free acquired slots for `acquireLatestImage()`).
 * - Unregisters `OnImageAvailableListener` immediately after frame 1 arrives so 30–60 Hz compositor
 *   updates incur ZERO Java wakeups, ZERO Handler posts, and ZERO allocations during idle/animations.
 * - Direct-Mat battle fast path ([acquireLatestMat]): converts RGBA `ByteBuffer` directly into a
 *   caller-owned `CV_8UC1` (1-step `COLOR_RGBA2GRAY`) or `CV_8UC3` (`COLOR_RGBA2BGR`) OpenCV `Mat`
 *   with ZERO JVM `ByteArray` allocations, clearing the idle [FrameBufferPool].
 * - Legacy / preview / recording BGR path ([acquireLatestOrReuse], [acquireLatestBgrCopy]): lazily
 *   converts the latest or retained `Image` on demand.
 */
internal class AppSurfaceImageReader(
    val width: Int,
    val height: Int,
    private val listenerHandler: Handler = Handler(Looper.getMainLooper()),
) : AutoCloseable {
    data class ReadResult(
        val width: Int,
        val height: Int,
        val sequence: Long,
        val bgr: ByteArray,
        val changed: Boolean,
        val capturedAtMonoMs: Long = 0L,
        val capturedAtWallMs: Long = 0L,
    )

    data class DirectMatReadResult(
        val width: Int,
        val height: Int,
        val sequence: Long,
        val mat: Mat,
        val isColor: Boolean,
        val changed: Boolean,
        val capturedAtMonoMs: Long = 0L,
        val capturedAtWallMs: Long = 0L,
    )

    private val lock = Any()
    private val closed = AtomicBoolean(false)
    private val firstFrame = CountDownLatch(1)
    private val bufferPool = FrameBufferPool(2)
    private var scratchMat: Mat? = null
    private var retainedImage: Image? = null
    private var hasFrame = false
    private var sequence = 0L
    private var lastBgr: ByteArray? = null
    private var lastBgrSequence = 0L
    private var lastCapturedMonoMs = 0L
    private var lastCapturedWallMs = 0L

    @SuppressLint("WrongConstant")
    private val reader: ImageReader = ImageReader.newInstance(
        width,
        height,
        PixelFormat.RGBA_8888,
        3,
    )

    val surface: Surface get() = reader.surface
    val isClosed: Boolean get() = closed.get()

    init {
        reader.setOnImageAvailableListener(
            { source ->
                firstFrame.countDown()
                // Unregister after the very first frame arrives to eliminate 30-60 Hz wakeups completely.
                runCatching { source.setOnImageAvailableListener(null, null) }
            },
            listenerHandler,
        )
    }

    /**
     * Waits up to [timeoutMs] for the first composited frame, converts it via OpenCV NEON, and
     * returns the initial BGR frame. Throws if closed or timed out.
     */
    fun awaitFirstFrameAndRead(timeoutMs: Long = FIRST_FRAME_TIMEOUT_MS): ReadResult {
        if (closed.get()) error("Surface ImageReader is closed")
        val immediate = tryAcquireLockedResult()
        if (immediate != null) return immediate

        if (!firstFrame.await(timeoutMs, TimeUnit.MILLISECONDS)) {
            error("Timed out waiting for first frame on App-side mirror Surface")
        }
        if (closed.get()) error("Surface ImageReader closed while awaiting first frame")
        return tryAcquireLockedResult()
            ?: error("App-side mirror Surface reported frame ready but returned null Image")
    }

    /**
     * Arms a one-shot [ImageReader.OnImageAvailableListener] BEFORE invoking [reattachAction],
     * then optionally waits up to [timeoutMs] (off main thread only) for the first freshly
     * composited frame after re-attaching a detached mirror Surface. Always clears the listener
     * before returning so zero 30-60 Hz wakeups occur afterwards.
     */
    fun runWithReattachFrameWait(
        timeoutMs: Long = MirrorVirtualDisplayPolicy.REATTACH_FRAME_WAIT_MS,
        waitForFrame: Boolean,
        reattachAction: () -> Boolean,
    ): Boolean {
        if (closed.get()) return false
        val shouldWait = waitForFrame && Looper.myLooper() != Looper.getMainLooper() && timeoutMs > 0L
        val latch = if (shouldWait) CountDownLatch(1) else null
        if (latch != null) {
            synchronized(lock) {
                if (closed.get()) return false
                // Drain any pre-detach queued image into retainedImage so all producer BufferQueue
                // slots are free for the newly recreated VirtualDisplay and the latch only fires on
                // a freshly composited post-recreate frame.
                runCatching { pullLatestImageIntoRetainedLocked() }
                runCatching {
                    reader.setOnImageAvailableListener(
                        { source ->
                            latch.countDown()
                            runCatching { source.setOnImageAvailableListener(null, null) }
                        },
                        listenerHandler,
                    )
                }
            }
        }
        val reattached = try {
            reattachAction()
        } catch (error: Throwable) {
            if (latch != null) {
                synchronized(lock) {
                    if (!closed.get()) runCatching { reader.setOnImageAvailableListener(null, null) }
                }
            }
            throw error
        }
        if (!reattached) {
            if (latch != null) {
                synchronized(lock) {
                    if (!closed.get()) runCatching { reader.setOnImageAvailableListener(null, null) }
                }
            }
            return false
        }
        if (latch != null) {
            val arrived = runCatching { latch.await(timeoutMs, TimeUnit.MILLISECONDS) }.getOrDefault(false)
            if (!arrived) {
                synchronized(lock) {
                    if (!closed.get()) runCatching { reader.setOnImageAvailableListener(null, null) }
                }
            }
        }
        return true
    }

    /**
     * Releases idle [ByteArray] frame pools and scratch conversion `Mat` when direct-Mat battle mode
     * is active so we do not retain 6.6–14.8 MiB of unused JVM `ByteArray`s during direct battle.
     */
    fun releaseByteArrayPool() = synchronized(lock) {
        if (closed.get()) return@synchronized
        bufferPool.clear()
        lastBgr = null
        lastBgrSequence = 0L
        runCatching { scratchMat?.release() }
        scratchMat = null
    }

    /**
     * Zero-`ByteArray` direct-Mat battle read (Item 3):
     * - Acquires the latest compositor `Image` if present (updating the retained latest `Image` for
     *   exact static-screen gray<->color reuse and lazy BGR materialization).
     * - Converts RGBA `ByteBuffer` directly into a fresh caller-owned `CV_8UC1` (`!color`) or
     *   `CV_8UC3` (`color`) OpenCV `Mat` in a SINGLE native OpenCV pass.
     * - Clears any idle JVM `ByteArray` pool while running in direct-Mat mode.
     * - Returns `null` cleanly if native OpenCV fast path is unavailable so the caller falls back
     *   to [acquireLatestOrReuse].
     */
    fun acquireLatestMat(color: Boolean): DirectMatReadResult? = synchronized(lock) {
        check(!closed.get()) { "Surface ImageReader is closed" }
        if (!CapturePixels.isNativeOpenCvAvailable()) return@synchronized null

        val fresh = pullLatestImageIntoRetainedLocked()
        val img = retainedImage ?: return@synchronized null
        val plane = img.planes[0]
        val imgW = img.width
        val imgH = img.height
        check(imgW == width && imgH == height) {
            "Surface ImageReader dimensions ${imgW}x${imgH} mismatch expected ${width}x${height}"
        }

        val buf = plane.buffer.duplicate().apply { rewind() }
        val dstMat = try {
            Mat()
        } catch (_: LinkageError) {
            return@synchronized null
        }
        val ok = try {
            CapturePixels.rgbaToMatAppFast(
                buffer = buf,
                width = imgW,
                height = imgH,
                rowStride = plane.rowStride,
                pixelStride = plane.pixelStride,
                color = color,
                dstMat = dstMat,
            )
        } catch (error: Throwable) {
            runCatching { dstMat.release() }
            throw error
        }
        if (!ok) {
            runCatching { dstMat.release() }
            return@synchronized null
        }

        if (fresh) {
            CaptureBlackFrameMonitor.observeRgbaBuffer(
                buffer = buf,
                width = imgW,
                height = imgH,
                rowStride = plane.rowStride,
                pixelStride = plane.pixelStride,
            )
            // Keep JVM ByteArray pools at 0 bytes while direct-Mat mode is active.
            if (lastBgr != null || scratchMat != null) {
                bufferPool.clear()
                lastBgr = null
                lastBgrSequence = 0L
                runCatching { scratchMat?.release() }
                scratchMat = null
            }
        }

        DirectMatReadResult(
            width = width,
            height = height,
            sequence = sequence,
            mat = dstMat,
            isColor = color,
            changed = fresh,
            capturedAtMonoMs = lastCapturedMonoMs,
            capturedAtWallMs = lastCapturedWallMs,
        )
    }

    /**
     * On-demand lazy read:
     * - If the compositor produced a newer frame since the last read, converts it via OpenCV NEON
     *   and returns `changed = true`.
     * - Otherwise returns the previously converted BGR buffer (or lazily converts the retained
     *   `Image` if direct-Mat mode cleared `lastBgr`) with `changed = false`.
     */
    fun acquireLatestOrReuse(): ReadResult = synchronized(lock) {
        check(!closed.get()) { "Surface ImageReader is closed" }
        val fresh = acquireImageLocked()
        if (fresh != null) {
            return@synchronized fresh
        }
        val cached = lastBgr?.takeIf { lastBgrSequence == sequence }
        if (cached != null) {
            return@synchronized ReadResult(
                width = width,
                height = height,
                sequence = sequence,
                bgr = cached,
                changed = false,
                capturedAtMonoMs = lastCapturedMonoMs,
                capturedAtWallMs = lastCapturedWallMs,
            )
        }
        val retained = retainedImage ?: error("Surface ImageReader has no frame yet")
        val bgr = convertRetainedImageToBgrLocked(retained, usePool = true)
        lastBgr = bgr
        lastBgrSequence = sequence
        ReadResult(
            width = width,
            height = height,
            sequence = sequence,
            bgr = bgr,
            changed = false,
            capturedAtMonoMs = lastCapturedMonoMs,
            capturedAtWallMs = lastCapturedWallMs,
        )
    }

    /** Returns an independent copy of the latest frame (acquiring any pending compositor frame first). */
    fun acquireLatestBgrCopy(): ByteArray? = synchronized(lock) {
        if (closed.get()) return@synchronized null
        val fresh = runCatching { pullLatestImageIntoRetainedLocked() }.getOrDefault(false)
        if (!fresh) {
            val cached = lastBgr?.takeIf { lastBgrSequence == sequence }
            if (cached != null) return@synchronized cached.copyOf()
        }
        val img = retainedImage ?: return@synchronized null
        runCatching { convertRetainedImageToBgrLocked(img, usePool = false) }.getOrNull()
    }

    private fun tryAcquireLockedResult(): ReadResult? = synchronized(lock) {
        if (closed.get()) return@synchronized null
        acquireImageLocked()
    }

    private fun pullLatestImageIntoRetainedLocked(): Boolean {
        val image: Image = reader.acquireLatestImage() ?: return false
        val imgW = image.width
        val imgH = image.height
        if (imgW != width || imgH != height) {
            runCatching { image.close() }
            error("Surface ImageReader dimensions ${imgW}x${imgH} mismatch expected ${width}x${height}")
        }
        val previous = retainedImage
        retainedImage = image
        runCatching { previous?.close() }
        val nowMono = SystemClock.elapsedRealtime()
        val nowWall = System.currentTimeMillis()
        hasFrame = true
        sequence += 1L
        lastCapturedMonoMs = nowMono
        lastCapturedWallMs = nowWall
        return true
    }

    private fun convertRetainedImageToBgrLocked(img: Image, usePool: Boolean): ByteArray {
        val plane = img.planes[0]
        val imgW = img.width
        val imgH = img.height
        check(imgW == width && imgH == height) {
            "Surface ImageReader dimensions ${imgW}x${imgH} mismatch expected ${width}x${height}"
        }
        val buf = plane.buffer.duplicate().apply { rewind() }
        val reusable = if (usePool) bufferPool.nextBufferExcluding(imgW * imgH * 3, lastBgr) else null
        return CapturePixels.bgrAppFast(
            buffer = buf,
            width = imgW,
            height = imgH,
            rowStride = plane.rowStride,
            pixelStride = plane.pixelStride,
            reusable = reusable,
            scratchMat = if (usePool) ensureScratchMatLocked() else null,
        )
    }

    private fun acquireImageLocked(): ReadResult? {
        if (!pullLatestImageIntoRetainedLocked()) return null
        val img = retainedImage ?: return null
        val bgr = convertRetainedImageToBgrLocked(img, usePool = true)
        lastBgr = bgr
        lastBgrSequence = sequence
        return ReadResult(
            width = width,
            height = height,
            sequence = sequence,
            bgr = bgr,
            changed = true,
            capturedAtMonoMs = lastCapturedMonoMs,
            capturedAtWallMs = lastCapturedWallMs,
        )
    }

    private fun ensureScratchMatLocked(): Mat? {
        if (!CapturePixels.isNativeOpenCvAvailable()) return null
        return scratchMat ?: runCatching { Mat() }.getOrNull()?.also { scratchMat = it }
    }

    override fun close() {
        if (!closed.compareAndSet(false, true)) return
        // Unblock any thread awaiting first frame BEFORE acquiring lock.
        firstFrame.countDown()
        synchronized(lock) {
            runCatching { reader.setOnImageAvailableListener(null, null) }
            // ALWAYS close retained Image BEFORE closing ImageReader!
            runCatching { retainedImage?.close() }
            retainedImage = null
            runCatching { reader.close() }
            runCatching { scratchMat?.release() }
            scratchMat = null
            bufferPool.clear()
            lastBgr = null
            lastBgrSequence = 0L
            hasFrame = false
            lastCapturedMonoMs = 0L
            lastCapturedWallMs = 0L
        }
    }

    companion object {
        const val FIRST_FRAME_TIMEOUT_MS = 2_500L
    }
}
