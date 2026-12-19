package io.github.heptagon196.fgaa

import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.DataOutputStream
import org.junit.Assert.*
import org.junit.Test

class VirtualFrameTest {
    @Test fun tallPhoneFrameRoundTrip() {
        val pixels = ByteArray(2608 * 1200 * 3) { (it % 251).toByte() }
        val bytes = ByteArrayOutputStream().apply { VirtualFrame(7, 3, 2608, 1200, pixels).write(this) }
        val frame = VirtualFrame.read(ByteArrayInputStream(bytes.toByteArray()), 7)
        assertEquals(2608, frame.width)
        assertEquals(1200, frame.height)
        assertArrayEquals(pixels, frame.bgr)
    }

    @Test fun rejectsExcessPixelArea() {
        val bytes = ByteArrayOutputStream().apply { DataOutputStream(this).apply {
            writeInt(0x46474131); writeLong(7); writeLong(3)
            writeInt(4096); writeInt(1200); writeInt(4096 * 1200 * 3)
        } }.toByteArray()
        assertThrows(IllegalStateException::class.java) { VirtualFrame.read(ByteArrayInputStream(bytes), 7) }
    }

    private fun encoded() = ByteArrayOutputStream().apply {
        VirtualFrame(7, 3, 1280, 720, ByteArray(1280 * 720 * 3) { (it % 251).toByte() }).write(this)
    }.toByteArray()

    @Test fun largeFrameRoundTrip() {
        val frame = VirtualFrame.read(ByteArrayInputStream(encoded()), 7)
        assertEquals(1280, frame.width); assertEquals(720, frame.height)
        assertEquals(3L, frame.sequence)
        assertArrayEquals(ByteArray(1280 * 720 * 3) { (it % 251).toByte() }, frame.bgr)
    }
    @Test fun rejectsStaleTruncatedAndTrailingPayloads() {
        assertThrows(IllegalStateException::class.java) { VirtualFrame.read(ByteArrayInputStream(encoded()), 6) }
        assertThrows(java.io.EOFException::class.java) { VirtualFrame.read(ByteArrayInputStream(encoded().dropLast(1).toByteArray()), 7) }
        assertThrows(IllegalStateException::class.java) { VirtualFrame.read(ByteArrayInputStream(encoded() + byteArrayOf(0)), 7) }
    }
    @Test fun rejectsOversizedHeaderBeforeAllocating() {
        val bytes = ByteArrayOutputStream().apply { DataOutputStream(this).apply {
            writeInt(0x46474131); writeLong(7); writeLong(3)
            writeInt(Int.MAX_VALUE); writeInt(Int.MAX_VALUE); writeInt(Int.MAX_VALUE)
        } }.toByteArray()
        assertThrows(IllegalStateException::class.java) { VirtualFrame.read(ByteArrayInputStream(bytes), 7) }
    }
}
