package io.github.heptagon196.fgaa

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Test
import java.nio.ByteBuffer

class CapturePixelsTest {
    @Test fun convertsReadOnlyDirectBufferWithWidePixelsAndShortFinalPadding() {
        val source = ByteBuffer.allocateDirect(29)
        source.put(byteArrayOf(88, 1,2,3,4,0,0, 5,6,7,8,0,0,0,0, 9,10,11,12,0,0, 13,14,15,16,0,0,0,0))
        source.position(1); source.limit(25)
        val buffer = source.asReadOnlyBuffer()
        assertArrayEquals(byteArrayOf(3,2,1,7,6,5,11,10,9,15,14,13), CapturePixels.bgr(buffer,2,2,14,6))
        assertEquals(1, buffer.position())
        assertEquals(25, buffer.limit())
    }
    @Test fun convertsPaddedRowsAndRespectsBufferPosition() {
        val pixels = byteArrayOf(99, 1,2,3,4, 5,6,7,8, 0,0,0,0, 9,10,11,12, 13,14,15,16)
        val buffer = ByteBuffer.wrap(pixels).apply { position(1) }
        assertArrayEquals(byteArrayOf(3,2,1, 7,6,5, 11,10,9, 15,14,13), CapturePixels.bgr(buffer,2,2,12,4))
        assertEquals(1, buffer.position())
    }
    @Test(expected = IllegalArgumentException::class)
    fun rejectsTruncatedLastPixel() {
        CapturePixels.bgr(ByteBuffer.allocate(7),2,1,8,4)
    }
    @Test(expected = IllegalArgumentException::class)
    fun rejectsOverlappingRows() {
        CapturePixels.bgr(ByteBuffer.allocate(16),2,2,4,4)
    }
}
