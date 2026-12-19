package io.github.heptagon196.fgaa

import org.junit.Assert.assertArrayEquals
import org.junit.Test
import java.nio.ByteBuffer

/** Validate and time a full-size ART frame without a game or capture permission. */
class CapturePixelsBenchmarkTest {
    @Test fun direct1080pBufferPreservesEveryPixel() {
        val width = 1920
        val height = 1080
        val stride = width * 4 + 64
        val source = ByteBuffer.allocateDirect(height * stride)
        source.put(ByteArray(source.capacity()) { (it * 31).toByte() }).rewind()
        val expected = ByteArray(width * height * 3) { output ->
            val pixel = output / 3
            val sourceOffset = (pixel / width) * stride + (pixel % width) * 4 + (2 - output % 3)
            (sourceOffset * 31).toByte()
        }
        repeat(3) {
            val start = System.nanoTime()
            val actual = CapturePixels.bgr(source, width, height, stride, 4)
            val end = System.nanoTime()
            assertArrayEquals(expected, actual)
            android.util.Log.i("FGAACaptureBenchmark", "conversionMs=${(end-start)/1_000_000}")
        }
    }
}
