package io.github.heptagon196.fgaa


import io.github.fgaa.host.RecordingSink
import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaFormat
import android.media.MediaMuxer
import android.os.SystemClock
import java.nio.file.Files
import java.nio.file.Path
import java.util.UUID

/** Worker-confined H.264 sink. Uses existing captured pixels, never a second projection. */
class AndroidVideoRecording(directory: Path, val width: Int, val height: Int, val fps: Int = 10) : RecordingSink {
    private val owner = Thread.currentThread()
    private var codec: MediaCodec? = null
    private var muxer: MediaMuxer? = null
    private var track = -1
    private var input: VideoInputSurface? = null
    private var closed = false
    private val info = MediaCodec.BufferInfo()
    private val partial: Path
    private val destination: Path
    var frames = 0L
        private set
    override var output: Path? = null
        private set

    init {
        require(width in 16..4096 && height in 16..4096 && width.toLong() * height <= 8_388_608)
        require(width % 2 == 0 && height % 2 == 0 && fps in 1..60)
        Files.createDirectories(directory)
        val name = "recording-${UUID.randomUUID()}"
        partial = directory.resolve("$name.partial.mp4")
        destination = directory.resolve("$name.mp4")
        Files.createFile(partial)
        try {
            muxer = MediaMuxer(partial.toString(), MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4)
            codec = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_VIDEO_AVC)
            val format = MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_AVC, width, height).apply {
                setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface)
                setInteger(MediaFormat.KEY_BIT_RATE, (width.toLong() * height * fps / 4).coerceIn(256_000, 16_000_000).toInt())
                setInteger(MediaFormat.KEY_FRAME_RATE, fps)
                setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 1)
                setInteger(MediaFormat.KEY_COLOR_RANGE, MediaFormat.COLOR_RANGE_LIMITED)
                setInteger(MediaFormat.KEY_COLOR_STANDARD, MediaFormat.COLOR_STANDARD_BT601_NTSC)
                setInteger(MediaFormat.KEY_COLOR_TRANSFER, MediaFormat.COLOR_TRANSFER_SDR_VIDEO)
            }
            codec!!.configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
            input = VideoInputSurface(codec!!.createInputSurface(), width, height)
            codec!!.start()
        } catch (failure: Throwable) {
            releaseResources()?.let(failure::addSuppressed)
            Files.deleteIfExists(partial)
            throw failure
        }
    }

    override fun append(bgr: ByteArray) {
        check(Thread.currentThread() === owner && !closed) { "Recording is closed or on another worker" }
        require(bgr.size == width * height * 3) { "Recording frame dimensions changed" }
        input!!.append(bgr, frames * 1_000_000_000L / fps)
        frames++
        drain(0)
    }

    private fun drain(timeoutUs: Long): Boolean {
        while (true) {
            when (val index = codec!!.dequeueOutputBuffer(info, timeoutUs)) {
                MediaCodec.INFO_TRY_AGAIN_LATER -> return false
                MediaCodec.INFO_OUTPUT_FORMAT_CHANGED -> {
                    check(track < 0) { "Video output format changed during recording" }
                    track = muxer!!.addTrack(codec!!.outputFormat)
                    muxer!!.start()
                }
                else -> if (index >= 0) {
                    try {
                        if (info.size > 0 && info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG == 0) {
                            check(track >= 0)
                            val buffer = checkNotNull(codec!!.getOutputBuffer(index))
                            buffer.position(info.offset); buffer.limit(info.offset + info.size)
                            muxer!!.writeSampleData(track, buffer, info)
                        }
                        if (info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM != 0) return true
                    } finally { codec!!.releaseOutputBuffer(index, false) }
                }
            }
        }
    }

    private fun releaseResources(): Throwable? {
        var failure: Throwable? = null
        fun release(action: () -> Unit) { try { action() } catch (error: Throwable) {
            if (failure == null) failure = error else failure!!.addSuppressed(error)
        } }
        input?.let { release { it.close() } }; input = null
        codec?.let { release { it.stop() }; release { it.release() } }; codec = null
        muxer?.let { if (track >= 0) release { it.stop() }; release { it.release() } }; muxer = null
        return failure
    }

    override fun close() {
        check(Thread.currentThread() === owner)
        if (closed) return
        closed = true
        var failure: Throwable? = null
        try {
            if (frames > 0) {
                codec!!.signalEndOfInputStream()
                val deadline = SystemClock.elapsedRealtime() + 5000
                while (!drain(10_000)) check(SystemClock.elapsedRealtime() < deadline) { "Video encoder finalization timed out" }
            }
        } catch (error: Throwable) { failure = error }
        releaseResources()?.let { if (failure == null) failure = it else failure!!.addSuppressed(it) }
        failure?.let { throw it }
        if (frames == 0L) Files.deleteIfExists(partial)
        else { Files.move(partial, destination); output = destination }
    }
}







