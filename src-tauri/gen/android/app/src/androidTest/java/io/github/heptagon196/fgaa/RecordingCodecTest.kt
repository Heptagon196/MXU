package io.github.heptagon196.fgaa

import android.graphics.Color
import android.media.MediaExtractor
import android.media.MediaFormat
import android.media.MediaMetadataRetriever
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import org.junit.Assert.*
import org.junit.Test

/** Encodes and independently decodes actual MP4 samples on the device. */
class RecordingCodecTest {
    @Test fun nativeRecordingReaderRejectsUnboundIdentity() {
        assertNull(NativeFrameBridge.recordingFrame(-1, 0, 0, 1280, 720))
        assertNull(NativeFrameBridge.recordingFrame(Int.MAX_VALUE, Long.MAX_VALUE, 25, 1280, 720))
        assertNull(NativeFgaBridge.recordingIdentity("nonexistent-recording-test-instance"))
    }
    @Test fun systemCodecFinalizesPlayableVideo() = verifyVideo(160, 96, 10)
    @Test fun gameSizedVideoPreservesOrientation() = verifyVideo(1280, 720, 30)

    @Test fun pacedWorkerFinalizesActualVideoOnStop() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val root = File(context.cacheDir, "recording-worker-${System.nanoTime()}")
        val sampled = java.util.concurrent.CountDownLatch(6)
        lateinit var encoder: AndroidVideoRecording
        var sourceClosed = false
        try {
            val recording = io.github.fgaa.host.RecordingWorker.start(source = {
                object : io.github.fgaa.host.RecordingSource {
                    override fun capture(): io.github.fgaa.host.RecordingFrame {
                        sampled.countDown()
                        return io.github.fgaa.host.RecordingFrame(1280,720,ByteArray(1280*720*3) { if (it % 3 == 2) 255.toByte() else 0 })
                    }
                    override fun close() { sourceClosed = true }
                }
            }, sink = { w,h,fps -> AndroidVideoRecording(root.toPath(),w,h,fps).also { encoder = it } })
            try { assertTrue(sampled.await(3, java.util.concurrent.TimeUnit.SECONDS)) }
            finally { recording.close() }
            assertTrue(sourceClosed)
            assertTrue(encoder.frames >= 5)
            assertEquals(encoder.output, recording.output)
            val extractor = MediaExtractor()
            try {
                extractor.setDataSource(requireNotNull(recording.output).toString())
                extractor.selectTrack(0)
                var count = 0L
                while (extractor.sampleTime >= 0) {
                    assertEquals(count * 100_000L, extractor.sampleTime)
                    count++; extractor.advance()
                }
                assertEquals(encoder.frames, count)
            } finally { extractor.release() }
        } finally { root.deleteRecursively() }
    }
    private fun verifyVideo(width: Int, height: Int, count: Int) {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val root = File(context.cacheDir, "recording-codec-${System.nanoTime()}")
        assertTrue(root.mkdirs())
        try {
            val recording = AndroidVideoRecording(root.toPath(), width, height, 10)
            val red = ByteArray(width * height * 3) { if (it % 3 == (if (it / (width * 3) < height / 2) 2 else 0)) 255.toByte() else 0 }
            val blue = ByteArray(width * height * 3) { if (it % 3 == (if (it / (width * 3) < height / 2) 0 else 2)) 255.toByte() else 0 }
            repeat(count / 2) { recording.append(red) }
            repeat(count / 2) { recording.append(blue) }
            recording.close(); recording.close()
            val video = requireNotNull(recording.output)
            val extractor = MediaExtractor()
            try {
                extractor.setDataSource(video.toString())
                assertEquals(1, extractor.trackCount)
                val format = extractor.getTrackFormat(0)
                assertEquals("video/avc", format.getString(MediaFormat.KEY_MIME))
                assertEquals(width, format.getInteger(MediaFormat.KEY_WIDTH))
                assertEquals(height, format.getInteger(MediaFormat.KEY_HEIGHT))
                extractor.selectTrack(0)
                repeat(count) { index ->
                    assertEquals(index * 100_000L, extractor.sampleTime)
                    extractor.advance()
                }
                assertEquals(-1L, extractor.sampleTime)
            } finally { extractor.release() }
            val decoder = MediaMetadataRetriever()
            try {
                decoder.setDataSource(video.toString())
                for ((time, isRed) in listOf(100_000L to true, (count - 2) * 100_000L to false)) {
                    val frame = requireNotNull(decoder.getFrameAtTime(time, MediaMetadataRetriever.OPTION_CLOSEST))
                    try {
                        assertEquals(width, frame.width); assertEquals(height, frame.height)
                        for (y in listOf(height / 4, height * 3 / 4)) {
                            val pixel = frame.getPixel(width / 2, y)
                            val r = Color.red(pixel); val g = Color.green(pixel); val b = Color.blue(pixel)
                            val redExpected = if (y < height / 2) isRed else !isRed
                            assertTrue("Decoded RGB=$r,$g,$b at $time y=$y", if (redExpected) r > 240 && g < 15 && b < 15 else b > 240 && g < 15 && r < 15)
                        }
                    } finally { frame.recycle() }
                }
            } finally { decoder.release() }
            val empty = AndroidVideoRecording(root.toPath(), width, height)
            empty.close()
            assertNull(empty.output)
            assertEquals(1, root.listFiles()!!.size)
        } finally { root.deleteRecursively() }
    }
}




