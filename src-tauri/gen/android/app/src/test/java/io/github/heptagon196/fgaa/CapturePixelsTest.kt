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

    @Test fun parses16ByteAnd12ByteRawScreencapAndConvertsBgr() {
        // 2x1 RGBA pixels: (R=10,G=20,B=30,A=255), (R=40,G=50,B=60,A=255)
        val rgba = byteArrayOf(10, 20, 30, -1, 40, 50, 60, -1)
        val expectedBgr = byteArrayOf(30, 20, 10, 60, 50, 40)

        val raw16 = ByteBuffer.allocate(16 + rgba.size).order(java.nio.ByteOrder.LITTLE_ENDIAN)
            .putInt(2).putInt(1).putInt(1).putInt(0).put(rgba).array()
        val parsed16 = CapturePixels.parseRawScreencap(raw16)
        assertEquals(2, parsed16.width)
        assertEquals(1, parsed16.height)
        assertArrayEquals(expectedBgr, parsed16.bgr)

        val raw12 = ByteBuffer.allocate(12 + rgba.size).order(java.nio.ByteOrder.LITTLE_ENDIAN)
            .putInt(2).putInt(1).putInt(1).put(rgba).array()
        val parsed12 = CapturePixels.parseRawScreencap(raw12)
        assertEquals(2, parsed12.width)
        assertEquals(1, parsed12.height)
        assertArrayEquals(expectedBgr, parsed12.bgr)

        val argb = intArrayOf((0xFF shl 24) or (10 shl 16) or (20 shl 8) or 30, (0xFF shl 24) or (40 shl 16) or (50 shl 8) or 60)
        assertArrayEquals(expectedBgr, CapturePixels.bgrFromArgb(argb, 2, 1))
    }

    @Test(expected = IllegalArgumentException::class)
    fun rejectsCorruptRawScreencapPayload() {
        val bad = ByteBuffer.allocate(20).order(java.nio.ByteOrder.LITTLE_ENDIAN)
            .putInt(2).putInt(2).putInt(1).putInt(0).array()
        CapturePixels.parseRawScreencap(bad)
    }
}
