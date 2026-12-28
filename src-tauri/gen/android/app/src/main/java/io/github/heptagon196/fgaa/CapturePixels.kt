package io.github.heptagon196.fgaa

import org.opencv.core.CvType
import org.opencv.core.Mat
import org.opencv.imgproc.Imgproc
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

    /**
     * Lazily loads `libopencv_java4.so` and caps its `parallel_for_` thread pool via
     * [AndroidOpenCvRuntime] ONLY when called inside the App process via [isNativeOpenCvAvailable]
     * or [bgrAppFast]. Shizuku UserService processes (`LocalShizukuService` / `VirtualDisplayService`)
     * MUST keep using pure-Kotlin [bgr] so Shizuku never loads the 15-20 MiB OpenCV shared library.
     */
    internal fun isNativeOpenCvAvailable(): Boolean = AndroidOpenCvRuntime.ensureLoaded()

    /**
     * Zero-`ByteArray` App-process fast path converting Android's native `Image.Plane.buffer`
     * directly into [dstMat] in a SINGLE native OpenCV pass:
     * - `color == false` (~85% of FGA battle reads): `COLOR_RGBA2GRAY` -> 1-channel `CV_8UC1`
     *   (zero intermediate BGR `Mat`, zero JVM `ByteArray`).
     * - `color == true`: `COLOR_RGBA2BGR` -> 3-channel `CV_8UC3` (zero JVM `ByteArray`).
     *
     * Returns `true` when [dstMat] was populated with valid dimensions and channel type, or `false`
     * when the native OpenCV fast path is unavailable (non-direct buffer, non-4 pixel stride,
     * non-zero position, or missing `libopencv_java4.so`) so the caller can fall back cleanly.
     */
    fun rgbaToMatAppFast(
        buffer: ByteBuffer,
        width: Int,
        height: Int,
        rowStride: Int,
        pixelStride: Int,
        color: Boolean,
        dstMat: Mat,
    ): Boolean {
        require(width > 0 && height > 0 && pixelStride >= 4)
        val rowBytes = (width - 1).toLong() * pixelStride + 4
        val needed = (height - 1).toLong() * rowStride + rowBytes
        require(rowStride >= rowBytes && needed <= buffer.remaining())

        if (pixelStride != 4 || !buffer.isDirect || buffer.position() != 0 || !AndroidOpenCvRuntime.ensureLoaded()) {
            return false
        }

        val expectedType = if (color) CvType.CV_8UC3 else CvType.CV_8UC1
        val conversionCode = if (color) Imgproc.COLOR_RGBA2BGR else Imgproc.COLOR_RGBA2GRAY
        var rgbaMat: Mat? = null
        return try {
            rgbaMat = Mat(height, width, CvType.CV_8UC4, buffer, rowStride.toLong())
            Imgproc.cvtColor(rgbaMat, dstMat, conversionCode)
            !dstMat.empty() &&
                dstMat.cols() == width &&
                dstMat.rows() == height &&
                dstMat.type() == expectedType
        } catch (_: LinkageError) {
            false
        } finally {
            runCatching { rgbaMat?.release() }
        }
    }

    /**
     * App-process fast path using OpenCV NEON (`Mat(h, w, CV_8UC4, directBuffer, rowStride)` +
     * `Imgproc.cvtColor(..., COLOR_RGBA2BGR)`) directly on Android's native `Image.Plane.buffer`.
     * Automatically falls back to pure-Kotlin [bgr] for non-direct buffers, non-4 pixel strides,
     * non-zero buffer positions, or JVM unit test environments without `libopencv_java4.so`.
     */
    fun bgrAppFast(
        buffer: ByteBuffer,
        width: Int,
        height: Int,
        rowStride: Int,
        pixelStride: Int,
        reusable: ByteArray? = null,
        scratchMat: Mat? = null,
    ): ByteArray {
        require(width > 0 && height > 0 && pixelStride >= 4)
        val rowBytes = (width - 1).toLong() * pixelStride + 4
        val needed = (height - 1).toLong() * rowStride + rowBytes
        require(rowStride >= rowBytes && needed <= buffer.remaining())
        val lengthLong = width.toLong() * height * 3
        require(lengthLong <= Int.MAX_VALUE)

        if (pixelStride == 4 && buffer.isDirect && buffer.position() == 0 && AndroidOpenCvRuntime.ensureLoaded()) {
            val length = lengthLong.toInt()
            val result = reusable?.takeIf { it.size == length } ?: ByteArray(length)
            var rgbaMat: Mat? = null
            var tempDst: Mat? = null
            try {
                rgbaMat = Mat(height, width, CvType.CV_8UC4, buffer, rowStride.toLong())
                val dst = scratchMat ?: Mat().also { tempDst = it }
                Imgproc.cvtColor(rgbaMat, dst, Imgproc.COLOR_RGBA2BGR)
                check(dst.get(0, 0, result) == length) {
                    "OpenCV BGR copy size mismatch for ${width}x${height}"
                }
                return result
            } catch (_: LinkageError) {
                // Fall through to pure-Kotlin conversion if native OpenCV symbol unavailable.
            } finally {
                runCatching { rgbaMat?.release() }
                runCatching { tempDst?.release() }
            }
        }
        return bgr(buffer, width, height, rowStride, pixelStride, reusable)
    }

    fun bgr(
        buffer: ByteBuffer, width: Int, height: Int, rowStride: Int, pixelStride: Int,
        reusable: ByteArray? = null,
    ): ByteArray {
        require(width > 0 && height > 0 && pixelStride >= 4)
        val rowBytes = (width - 1).toLong() * pixelStride + 4
        val needed = (height - 1).toLong() * rowStride + rowBytes
        require(rowStride >= rowBytes && needed <= buffer.remaining())
        val length = width.toLong() * height * 3
        require(length <= Int.MAX_VALUE)
        val result = reusable?.takeIf { it.size == length.toInt() } ?: ByteArray(length.toInt())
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
    fun bgrFromArgb(pixels: IntArray, width: Int, height: Int, reusable: ByteArray? = null): ByteArray {
        require(width > 0 && height > 0)
        val total = width.toLong() * height
        require(total <= Int.MAX_VALUE && pixels.size >= total)
        val result = reusable?.takeIf { it.size == (total * 3).toInt() } ?: ByteArray((total * 3).toInt())
        bgrFromArgbChunk(pixels, count = total.toInt(), dst = result, dstOffset = 0)
        return result
    }

    /** Converts [count] ARGB_8888 pixels from a strip buffer into [dst] starting at [dstOffset]. */
    fun bgrFromArgbChunk(pixels: IntArray, count: Int, dst: ByteArray, dstOffset: Int) {
        require(count >= 0 && pixels.size >= count && dstOffset >= 0 && dstOffset + count * 3 <= dst.size)
        var dstIdx = dstOffset
        for (i in 0 until count) {
            val argb = pixels[i]
            dst[dstIdx++] = (argb and 0xFF).toByte()
            dst[dstIdx++] = ((argb ushr 8) and 0xFF).toByte()
            dst[dstIdx++] = ((argb ushr 16) and 0xFF).toByte()
        }
    }

    /**
     * Parses raw `/system/bin/screencap` (without `-p`) stdout payload.
     * Supports both 12-byte (width, height, format) and 16-byte (+ colorspace, Android 8+) headers.
     */
    fun parseRawScreencap(raw: ByteArray): RawScreencapFrame =
        parseRawScreencap(raw = raw, length = raw.size, reusableBgr = null)

    fun parseRawScreencap(
        raw: ByteArray,
        length: Int,
        reusableBgr: ByteArray? = null,
    ): RawScreencapFrame {
        require(length in 16..raw.size) { "Raw screencap output too short ($length bytes)" }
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
        val headerSize = when (length.toLong()) {
            16L + pixelBytes -> 16
            12L + pixelBytes -> 12
            else -> throw IllegalArgumentException(
                "Raw screencap payload length mismatch: got $length, expected ${16L + pixelBytes} or ${12L + pixelBytes}",
            )
        }
        val bgr = bgr(
            buffer = ByteBuffer.wrap(raw, headerSize, pixelBytes.toInt()),
            width = width,
            height = height,
            rowStride = width * 4,
            pixelStride = 4,
            reusable = reusableBgr,
        )
        return RawScreencapFrame(width = width, height = height, format = format, bgr = bgr)
    }
}
