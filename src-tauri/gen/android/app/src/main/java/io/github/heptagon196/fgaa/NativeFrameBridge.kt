package io.github.heptagon196.fgaa

/** Maa leases reference Rust-owned copies, never ImageReader's recycled backing storage. */
object NativeFrameBridge {
    init { System.loadLibrary("mxu_lib") }
    external fun begin(displayId: Int): Int
    external fun publish(session: Int, width: Int, height: Int, bgr: ByteArray): Boolean
    external fun clear(session: Int)
    external fun authorized(session: Int, generation: Long): Boolean
    external fun recordingFrame(session: Int, generation: Long, display: Int, width: Int, height: Int): ByteArray?
    external fun releaseRequired(generation: Long): Boolean
}

