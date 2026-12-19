package io.github.heptagon196.fgaa

import io.github.fgaa.host.RecordingFrame
import io.github.fgaa.host.RecordingSource

/** Identity must come from the task controller, not the currently visible/active display. */
internal class NativeRecordingSource(
    private val session: Int,
    private val generation: Long,
    private val display: Int,
    private val width: Int,
    private val height: Int,
) : RecordingSource {
    companion object {
        /** Resolve on the callback thread, before creating the recording worker. */
        fun factory(instanceId: String): () -> RecordingSource {
            val identity = checkNotNull(NativeFgaBridge.recordingIdentity(instanceId)) {
                "Task capture is unavailable or changing; reconnect before recording"
            }
            check(identity.size == 5)
            return { NativeRecordingSource(identity[0].toInt(), identity[1], identity[2].toInt(), identity[3].toInt(), identity[4].toInt()) }
        }
    }
    private val owner = Thread.currentThread()
    private var closed = false
    init {
        require(session >= 0 && generation > 0 && display >= 0)
        require(width > 0 && height > 0 && width.toLong() * height <= 8_388_608)
    }
    override fun capture(): RecordingFrame {
        check(Thread.currentThread() === owner && !closed) { "Recording source is closed or on another worker" }
        val pixels = checkNotNull(NativeFrameBridge.recordingFrame(session, generation, display, width, height)) {
            "Recording capture stopped, rebound or changed dimensions"
        }
        return RecordingFrame(width, height, pixels)
    }
    override fun close() {
        check(Thread.currentThread() === owner)
        // Releases only this reader. The running task owns the display/capture producer.
        closed = true
    }
}

