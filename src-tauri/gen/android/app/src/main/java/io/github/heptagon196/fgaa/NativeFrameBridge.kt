package io.github.heptagon196.fgaa

/** Maa leases reference Rust-owned copies, never ImageReader's recycled backing storage. */
object NativeFrameBridge {
    init { System.loadLibrary("mxu_lib") }
    external fun begin(displayId: Int): Int
    external fun publish(session: Int, width: Int, height: Int, bgr: ByteArray): Boolean
    external fun publishMeta(
        session: Int,
        captureWidth: Int,
        captureHeight: Int,
        displayWidth: Int,
        displayHeight: Int,
        sequence: Long,
    ): Boolean
    external fun publishWithDisplay(
        session: Int,
        captureWidth: Int,
        captureHeight: Int,
        displayWidth: Int,
        displayHeight: Int,
        sequence: Long,
        bgr: ByteArray,
    ): Boolean
    external fun hasActivePixelConsumers(): Boolean
    external fun clear(session: Int)
    external fun authorized(session: Int, generation: Long): Boolean
    external fun recordingFrame(session: Int, generation: Long, display: Int, width: Int, height: Int): ByteArray?
    external fun releaseRequired(generation: Long): Boolean

    /**
     * Publishes frame metadata without copying multi-megabyte BGR pixels into Rust when no
     * Rust-side pixel consumer (live preview, recording, or Maa controller) is active.
     * For pull-based App-side ImageReader sources (`preferLazyPull = true`), always publishes
     * metadata-only so Rust stays at 0 bytes steady-state and pulls guaranteed-fresh bytes via
     * [NativeFgaBridge.pullFramePixels] on demand.
     */
    internal fun publishFrameSmart(
        session: Int,
        captureWidth: Int,
        captureHeight: Int,
        displayWidth: Int,
        displayHeight: Int,
        sequence: Long,
        bgr: ByteArray,
        preferLazyPull: Boolean,
    ): Boolean {
        CaptureBlackFrameMonitor.observeBgrFrame(bgr, captureWidth, captureHeight)
        val pushPixels = !preferLazyPull && runCatching { hasActivePixelConsumers() }.getOrDefault(false)
        return if (pushPixels) {
            publishWithDisplay(
                session = session,
                captureWidth = captureWidth,
                captureHeight = captureHeight,
                displayWidth = displayWidth,
                displayHeight = displayHeight,
                sequence = sequence,
                bgr = bgr,
            )
        } else {
            publishMeta(
                session = session,
                captureWidth = captureWidth,
                captureHeight = captureHeight,
                displayWidth = displayWidth,
                displayHeight = displayHeight,
                sequence = sequence,
            )
        }
    }
}
