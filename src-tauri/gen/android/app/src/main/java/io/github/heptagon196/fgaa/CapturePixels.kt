package io.github.heptagon196.fgaa

import java.nio.ByteBuffer

/** Removes ImageReader row padding and converts RGBA pixels to Maa's BGR layout. */
object CapturePixels {
    fun bgr(buffer: ByteBuffer, width: Int, height: Int, rowStride: Int, pixelStride: Int): ByteArray {
        require(width > 0 && height > 0 && pixelStride >= 4)
        val rowBytes = (width - 1).toLong() * pixelStride + 4
        val needed = (height - 1).toLong() * rowStride + rowBytes
        require(rowStride >= rowBytes && needed <= buffer.remaining())
        val length = width.toLong() * height * 3
        require(length <= Int.MAX_VALUE)
        val result = ByteArray(length.toInt())
        val base = buffer.position()
        // DirectByteBuffer.get(index) crosses the native buffer boundary for every
        // channel on ART. Copy a row once, then convert in managed memory instead.
        val reader = buffer.duplicate()
        val row = ByteArray(rowBytes.toInt())
        var destination = 0
        for (y in 0 until height) {
            reader.position(base + y * rowStride)
            reader.get(row)
            var source = 0
            repeat(width) {
                result[destination++] = row[source + 2]
                result[destination++] = row[source + 1]
                result[destination++] = row[source]
                source += pixelStride
            }
        }
        return result
    }
}
