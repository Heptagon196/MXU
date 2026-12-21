package io.github.heptagon196.fgaa

import java.nio.ByteBuffer
import java.nio.ByteOrder

/** Decoded raw `/system/bin/screencap` frame converted to Maa's BGR layout. */
data class RawScreencapFrame(
    val width: Int,
    val height: Int,
    val format: Int,
    val bgr: ByteArray,
)

/** Removes ImageReader row padding and converts RGBA/ARGB pixels to Maa's BGR layout. */
object CapturePixels {
    private const val PIXEL_FORMAT_RGBA_8888 = 1
    private const val PIXEL_FORMAT_RGBX_8888 = 2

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

    /** Converts Android ARGB_8888 IntArray pixels into tightly packed BGR bytes. */
    fun bgrFromArgb(pixels: IntArray, width: Int, height: Int): ByteArray {
        require(width > 0 && height > 0)
        val total = width.toLong() * height
        require(total <= Int.MAX_VALUE && pixels.size >= total)
        val result = ByteArray((total * 3).toInt())
        var dst = 0
        for (i in 0 until total.toInt()) {
            val argb = pixels[i]
            result[dst++] = (argb and 0xFF).toByte()
            result[dst++] = ((argb ushr 8) and 0xFF).toByte()
            result[dst++] = ((argb ushr 16) and 0xFF).toByte()
        }
        return result
    }

    /**
     * Parses raw `/system/bin/screencap` (without `-p`) stdout payload.
     * Supports both 12-byte (width, height, format) and 16-byte (+ colorspace, Android 8+) headers.
     */
    fun parseRawScreencap(raw: ByteArray): RawScreencapFrame {
        require(raw.size >= 16) { "Raw screencap output too short (${raw.size} bytes)" }
        val header = ByteBuffer.wrap(raw, 0, 16).order(ByteOrder.LITTLE_ENDIAN)
        val width = header.getInt(0)
        val height = header.getInt(4)
        val format = header.getInt(8)
        require(width in 1..4096 && height in 1..4096 && width.toLong() * height <= 4_194_304) {
            "Invalid raw screencap dimensions: ${width}x${height}"
        }
        require(format == PIXEL_FORMAT_RGBA_8888 || format == PIXEL_FORMAT_RGBX_8888) {
            "Unsupported raw screencap pixel format: $format"
        }
        val pixelBytes = width.toLong() * height * 4L
        val headerSize = when (raw.size.toLong()) {
            16L + pixelBytes -> 16
            12L + pixelBytes -> 12
            else -> throw IllegalArgumentException(
                "Raw screencap payload length mismatch: got ${raw.size}, expected ${16L + pixelBytes} or ${12L + pixelBytes}",
            )
        }
        val bgr = bgr(
            buffer = ByteBuffer.wrap(raw, headerSize, pixelBytes.toInt()),
            width = width,
            height = height,
            rowStride = width * 4,
            pixelStride = 4,
        )
        return RawScreencapFrame(width = width, height = height, format = format, bgr = bgr)
    }
}
