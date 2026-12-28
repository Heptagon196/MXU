package io.github.heptagon196.fgaa

import io.github.fate_grand_automata.scripts.FgoGameAreaManager
import io.github.lib_automata.Location
import io.github.lib_automata.RealScale
import io.github.lib_automata.Size
import kotlin.math.abs
import kotlin.math.roundToInt

/** Recognition-scaled mirror capture dimensions (decoupled from physical display size). */
internal data class CaptureSize(
    val width: Int,
    val height: Int,
)

/**
 * Computes Android mirror capture dimensions matching [FgoGameAreaManager] / [RealScale]
 * recognition scale (~720p height on >=16:9 phones/ultrawide, 1280 width on <16:9 tablets),
 * rounded to even integers for MediaCodec / H.264 compatibility while never upscaling.
 */
internal object CaptureScaling {
    const val SYSPROP_FULL_RESOLUTION_MIRROR = "fgaa.capture.fullResolutionMirror"
    const val SYSPROP_DISABLE_SURFACE_DIRECT = "fgaa.capture.disableSurfaceDirect"

    fun isFullResolutionMirrorEnabled(): Boolean =
        System.getProperty(SYSPROP_FULL_RESOLUTION_MIRROR)?.trim()?.equals("true", ignoreCase = true) == true

    fun isSurfaceDirectEnabled(): Boolean =
        System.getProperty(SYSPROP_DISABLE_SURFACE_DIRECT)?.trim()?.equals("true", ignoreCase = true) != true

    fun recognitionCaptureSize(
        displayWidth: Int,
        displayHeight: Int,
        fullResolution: Boolean = isFullResolutionMirrorEnabled(),
    ): CaptureSize {
        require(displayWidth > 0 && displayHeight > 0) {
            "Invalid display dimensions: ${displayWidth}x${displayHeight}"
        }
        if (fullResolution) {
            return CaptureSize(displayWidth, displayHeight)
        }
        val scale = RealScale(
            gameAreaManager = FgoGameAreaManager(Size(displayWidth, displayHeight)) { Location(0, 0) },
        ).screenToImage
        // Never upscale (e.g. portrait 1080x2400 has CompareBy.Width(1280) -> scale > 1.0, or <=720p displays).
        if (scale == null || !scale.isFinite() || scale >= 1.0) {
            return CaptureSize(displayWidth, displayHeight)
        }
        val scaledWidth = roundToNearestEven(displayWidth * scale, minEven = 2, maxDim = displayWidth)
        val scaledHeight = roundToNearestEven(displayHeight * scale, minEven = 2, maxDim = displayHeight)
        return CaptureSize(scaledWidth, scaledHeight)
    }

    internal fun roundToNearestEven(value: Double, minEven: Int = 2, maxDim: Int): Int {
        val maxEven = if (maxDim >= 2) (maxDim and 1.inv()) else maxDim.coerceAtLeast(1)
        val effectiveMin = minEven.coerceAtMost(maxEven)
        val rounded = value.roundToInt()
        val even = if (rounded % 2 == 0) {
            rounded
        } else {
            val lower = rounded - 1
            val upper = rounded + 1
            if (upper <= maxEven && abs(value - upper) < abs(value - lower)) {
                upper
            } else if (lower >= effectiveMin) {
                lower
            } else {
                upper
            }
        }
        return even.coerceIn(effectiveMin, maxEven)
    }
}
