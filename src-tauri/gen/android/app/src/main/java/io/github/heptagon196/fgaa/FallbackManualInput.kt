package io.github.heptagon196.fgaa

import android.accessibilityservice.AccessibilityService
import android.app.KeyguardManager
import android.content.Context
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.math.roundToInt
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.put

internal sealed class FallbackInputCommand {
    data class Tap(val x: Double, val y: Double) : FallbackInputCommand()
    data class Swipe(
        val x1: Double,
        val y1: Double,
        val x2: Double,
        val y2: Double,
        val durationMs: Int,
    ) : FallbackInputCommand()
    data object Back : FallbackInputCommand()
}

internal sealed class FallbackInputParseResult {
    data class Valid(val command: FallbackInputCommand) : FallbackInputParseResult()
    data class Invalid(val message: String) : FallbackInputParseResult()
}

internal data class FallbackSwipeStep(
    val x: Int,
    val y: Int,
    val targetElapsedMs: Long,
)

internal data class FallbackSwipePlan(
    val pixelX1: Int,
    val pixelY1: Int,
    val pixelX2: Int,
    val pixelY2: Int,
    val durationMs: Int,
    val moveSteps: List<FallbackSwipeStep>,
)

internal object FallbackInputParser {
    const val DEFAULT_SWIPE_DURATION_MS = 300
    const val MIN_SWIPE_DURATION_MS = 50
    const val MAX_SWIPE_DURATION_MS = 3000

    fun parse(payload: String): FallbackInputParseResult {
        val root = try {
            Json.parseToJsonElement(payload) as? JsonObject
                ?: return FallbackInputParseResult.Invalid("Fallback input payload must be a JSON object")
        } catch (error: Exception) {
            return FallbackInputParseResult.Invalid("Invalid fallback input JSON: ${error.message ?: error.javaClass.simpleName}")
        }
        val kind = (root["kind"] as? JsonPrimitive)?.takeIf { it.isString }?.content?.trim()
            ?: return FallbackInputParseResult.Invalid("Missing or non-string field 'kind'")

        return when (kind) {
            "tap" -> {
                val x = readNormalizedCoord(root, "x")
                    ?: return FallbackInputParseResult.Invalid("Field 'x' must be a finite number in [0.0, 1.0]")
                val y = readNormalizedCoord(root, "y")
                    ?: return FallbackInputParseResult.Invalid("Field 'y' must be a finite number in [0.0, 1.0]")
                FallbackInputParseResult.Valid(FallbackInputCommand.Tap(x = x, y = y))
            }
            "swipe" -> {
                val x1 = readNormalizedCoord(root, "x1")
                    ?: return FallbackInputParseResult.Invalid("Field 'x1' must be a finite number in [0.0, 1.0]")
                val y1 = readNormalizedCoord(root, "y1")
                    ?: return FallbackInputParseResult.Invalid("Field 'y1' must be a finite number in [0.0, 1.0]")
                val x2 = readNormalizedCoord(root, "x2")
                    ?: return FallbackInputParseResult.Invalid("Field 'x2' must be a finite number in [0.0, 1.0]")
                val y2 = readNormalizedCoord(root, "y2")
                    ?: return FallbackInputParseResult.Invalid("Field 'y2' must be a finite number in [0.0, 1.0]")
                val durationElement = root["durationMs"]
                val durationMs = if (durationElement == null || durationElement is JsonNull) {
                    DEFAULT_SWIPE_DURATION_MS
                } else {
                    val parsed = (durationElement as? JsonPrimitive)
                        ?.takeIf { !it.isString }
                        ?.intOrNull
                        ?: return FallbackInputParseResult.Invalid("Field 'durationMs' must be an integer in $MIN_SWIPE_DURATION_MS..$MAX_SWIPE_DURATION_MS")
                    if (parsed !in MIN_SWIPE_DURATION_MS..MAX_SWIPE_DURATION_MS) {
                        return FallbackInputParseResult.Invalid("Field 'durationMs' must be in $MIN_SWIPE_DURATION_MS..$MAX_SWIPE_DURATION_MS (got $parsed)")
                    }
                    parsed
                }
                FallbackInputParseResult.Valid(
                    FallbackInputCommand.Swipe(
                        x1 = x1,
                        y1 = y1,
                        x2 = x2,
                        y2 = y2,
                        durationMs = durationMs,
                    ),
                )
            }
            "back" -> FallbackInputParseResult.Valid(FallbackInputCommand.Back)
            else -> FallbackInputParseResult.Invalid("Unsupported fallback input kind '$kind' (expected tap, swipe, or back)")
        }
    }

    private fun readNormalizedCoord(root: JsonObject, key: String): Double? {
        val primitive = root[key] as? JsonPrimitive ?: return null
        if (primitive.isString) return null
        val value = primitive.doubleOrNull ?: return null
        if (!value.isFinite() || value < 0.0 || value > 1.0) return null
        return value
    }
}

internal object FallbackInputGeometry {
    const val TAP_HOLD_MS = 40L
    const val MIN_SWIPE_STEPS = 4
    const val MAX_SWIPE_STEPS = 60
    const val TARGET_STEP_INTERVAL_MS = 16

    fun normalizedToPixel(norm: Double, size: Int): Int {
        require(size > 0) { "Display dimension must be positive" }
        val clamped = norm.coerceIn(0.0, 1.0)
        return (clamped * (size - 1).toDouble()).roundToInt().coerceIn(0, size - 1)
    }

    fun planSwipe(
        x1: Double,
        y1: Double,
        x2: Double,
        y2: Double,
        width: Int,
        height: Int,
        durationMs: Int,
    ): FallbackSwipePlan {
        val px1 = normalizedToPixel(x1, width)
        val py1 = normalizedToPixel(y1, height)
        val px2 = normalizedToPixel(x2, width)
        val py2 = normalizedToPixel(y2, height)
        val stepCount = (durationMs / TARGET_STEP_INTERVAL_MS).coerceIn(MIN_SWIPE_STEPS, MAX_SWIPE_STEPS)
        val steps = buildList(stepCount) {
            for (i in 1..stepCount) {
                val t = i.toDouble() / stepCount.toDouble()
                val curX = (px1 + (px2 - px1) * t).roundToInt().coerceIn(0, width - 1)
                val curY = (py1 + (py2 - py1) * t).roundToInt().coerceIn(0, height - 1)
                val targetElapsedMs = (durationMs.toLong() * i.toLong()) / stepCount.toLong()
                add(FallbackSwipeStep(x = curX, y = curY, targetElapsedMs = targetElapsedMs))
            }
        }
        return FallbackSwipePlan(
            pixelX1 = px1,
            pixelY1 = py1,
            pixelX2 = px2,
            pixelY2 = py2,
            durationMs = durationMs,
            moveSteps = steps,
        )
    }
}

internal data class FallbackVirtualShizukuState(
    val active: Boolean,
    val session: Int,
    val displayId: Int,
    val width: Int,
    val height: Int,
    val awaitingFreshFrame: Boolean,
    val gamePackage: String,
    val error: String = "",
)

internal data class FallbackLocalShizukuState(
    val active: Boolean,
    val session: Int,
    val width: Int,
    val height: Int,
    val screenInteractive: Boolean,
    val screenLocked: Boolean,
    val foregroundPackage: String,
    val guardState: ForegroundAppGuardState,
    val inputReady: Boolean,
    val secureBlocked: Boolean,
    val geometryMatched: Boolean,
    val error: String = "",
)

internal data class FallbackLocalAccessibilityState(
    val screenInteractive: Boolean,
    val keyguardLocked: Boolean,
    val serviceAvailable: Boolean,
    val captureActive: Boolean,
    val session: Int,
    val width: Int,
    val height: Int,
    val foregroundPackage: String,
    val geometryValidation: GeometryValidation,
)

internal interface FallbackInputBackendAdapter {
    fun activeOwnerRecord(): CaptureOwnerRecord
    fun isVirtualOwner(): Boolean
    fun activeInputGeneration(captureSession: Int): Long
    fun nowMonoMs(): Long
    fun sleepMs(durationMs: Long)

    fun queryVirtualShizukuState(): FallbackVirtualShizukuState
    fun virtualTouch(args: LocalTouchArgs)
    fun virtualCancelTouches()
    fun virtualPressKey(captureSession: Int, inputGeneration: Long, keyCode: Int)

    fun queryLocalShizukuState(): FallbackLocalShizukuState
    fun localShizukuTouch(args: LocalTouchArgs)
    fun localShizukuCancelTouches()
    fun localShizukuPressKey(captureSession: Int, inputGeneration: Long, keyCode: Int)

    fun queryLocalAccessibilityState(): FallbackLocalAccessibilityState
    fun localAccessibilityGesture(args: LocalGestureArgs): String?
    fun localAccessibilityBack(): String?
}

internal data class FallbackInputResponse(
    val ok: Boolean,
    val accepted: Boolean,
    val code: String,
    val message: String,
    val backend: String? = null,
    val displayId: Int? = null,
    val foregroundPackage: String? = null,
    val pixelX: Int? = null,
    val pixelY: Int? = null,
    val pixelX1: Int? = null,
    val pixelY1: Int? = null,
    val pixelX2: Int? = null,
    val pixelY2: Int? = null,
    val durationMs: Int? = null,
    val steps: Int? = null,
    val width: Int? = null,
    val height: Int? = null,
    val keyCode: Int? = null,
) {
    fun toJsonString(): String = buildJsonObject {
        put("ok", ok)
        put("accepted", accepted)
        put("code", code)
        put("message", message)
        backend?.let { put("backend", it) }
        displayId?.let { put("displayId", it) }
        foregroundPackage?.takeIf { it.isNotBlank() }?.let { put("foregroundPackage", it) }
        pixelX?.let { put("pixelX", it) }
        pixelY?.let { put("pixelY", it) }
        pixelX1?.let { put("pixelX1", it) }
        pixelY1?.let { put("pixelY1", it) }
        pixelX2?.let { put("pixelX2", it) }
        pixelY2?.let { put("pixelY2", it) }
        durationMs?.let { put("durationMs", it) }
        steps?.let { put("steps", it) }
        width?.let { put("width", it) }
        height?.let { put("height", it) }
        keyCode?.let { put("keyCode", it) }
    }.toString()
}

/**
 * Pure JVM-testable guarded manual fallback input dispatcher (`tap` / `swipe` / `back`).
 * Enforces all real safety gates (owner isolation, strict virtual-display no-fallback,
 * live FGO foreground + unlocked + screen-interactive checks) with ZERO count budget limits.
 */
internal object FallbackManualInputDispatcher {
    const val CODE_OK = "OK"
    const val CODE_UNSAFE_INPUT_CONTEXT = "UNSAFE_INPUT_CONTEXT"
    const val CODE_VIRTUAL_DISPLAY_UNAVAILABLE = "VIRTUAL_DISPLAY_UNAVAILABLE"
    const val CODE_INVALID_INPUT = "INVALID_INPUT"
    const val CODE_DISPATCH_FAILED = "DISPATCH_FAILED"

    const val BACKEND_VIRTUAL_SHIZUKU = "virtual_shizuku"
    const val BACKEND_LOCAL_SHIZUKU = "local_shizuku"
    const val BACKEND_LOCAL_ACCESSIBILITY = "local_accessibility"

    const val KEYCODE_BACK = 4

    fun dispatchJson(payload: String, adapter: FallbackInputBackendAdapter): String =
        dispatch(payload, adapter).toJsonString()

    fun dispatch(payload: String, adapter: FallbackInputBackendAdapter): FallbackInputResponse {
        val command = when (val parsed = FallbackInputParser.parse(payload)) {
            is FallbackInputParseResult.Invalid -> return FallbackInputResponse(
                ok = false,
                accepted = false,
                code = CODE_INVALID_INPUT,
                message = parsed.message,
            )
            is FallbackInputParseResult.Valid -> parsed.command
        }

        val owner = adapter.activeOwnerRecord()
        val isVirtualOwner = adapter.isVirtualOwner()

        if (owner.backend == CaptureBackendKind.VIRTUAL_SHIZUKU) {
            return dispatchVirtualShizuku(command, owner, adapter)
        }

        if (!owner.isActive) {
            if (isVirtualOwner) {
                return FallbackInputResponse(
                    ok = false,
                    accepted = false,
                    code = CODE_VIRTUAL_DISPLAY_UNAVAILABLE,
                    message = "Virtual display capture is unavailable or draining; refusing default-display fallback",
                    backend = BACKEND_VIRTUAL_SHIZUKU,
                )
            }
            return FallbackInputResponse(
                ok = false,
                accepted = false,
                code = CODE_UNSAFE_INPUT_CONTEXT,
                message = "No active capture owner; refusing fallback input",
            )
        }

        // Strict virtual-display no-fallback: never touch display 0 while virtual display owns capture.
        if (isVirtualOwner) {
            return FallbackInputResponse(
                ok = false,
                accepted = false,
                code = CODE_VIRTUAL_DISPLAY_UNAVAILABLE,
                message = "Virtual display owns capture; refusing default-display fallback",
                backend = BACKEND_VIRTUAL_SHIZUKU,
            )
        }

        return when (owner.backend) {
            CaptureBackendKind.LOCAL_SHIZUKU -> dispatchLocalShizuku(command, owner, adapter)
            CaptureBackendKind.LOCAL_ACCESSIBILITY -> dispatchLocalAccessibility(command, owner, adapter)
            CaptureBackendKind.VIRTUAL_SHIZUKU -> dispatchVirtualShizuku(command, owner, adapter)
            CaptureBackendKind.NONE -> FallbackInputResponse(
                ok = false,
                accepted = false,
                code = CODE_UNSAFE_INPUT_CONTEXT,
                message = "No active capture owner; refusing fallback input",
            )
        }
    }

    private fun dispatchVirtualShizuku(
        command: FallbackInputCommand,
        owner: CaptureOwnerRecord,
        adapter: FallbackInputBackendAdapter,
    ): FallbackInputResponse {
        val state = adapter.queryVirtualShizukuState()
        val effectiveDisplayId = state.displayId.takeIf { it > 0 } ?: owner.displayId.takeIf { it > 0 }
        val fgPkg = state.gamePackage.trim().ifEmpty { null }

        if (!state.active || state.displayId <= 0 || state.width <= 0 || state.height <= 0 ||
            state.awaitingFreshFrame || state.session < 0 ||
            state.session != owner.session || state.displayId != owner.displayId
        ) {
            val reason = when {
                !state.active -> state.error.ifBlank { "Virtual display capture is not active" }
                state.displayId <= 0 -> "Virtual display ID is invalid (${state.displayId}); refusing display 0 fallback"
                state.width <= 0 || state.height <= 0 -> "Virtual display geometry is invalid (${state.width}x${state.height})"
                state.awaitingFreshFrame -> "Virtual display is awaiting a fresh frame"
                else -> "Virtual display session does not match active capture owner"
            }
            return FallbackInputResponse(
                ok = false,
                accepted = false,
                code = CODE_VIRTUAL_DISPLAY_UNAVAILABLE,
                message = reason,
                backend = BACKEND_VIRTUAL_SHIZUKU,
                displayId = effectiveDisplayId,
                foregroundPackage = fgPkg,
            )
        }

        val inputGeneration = adapter.activeInputGeneration(state.session)
        if (inputGeneration <= 0L) {
            return FallbackInputResponse(
                ok = false,
                accepted = false,
                code = CODE_VIRTUAL_DISPLAY_UNAVAILABLE,
                message = "Virtual display input generation is unavailable for session ${state.session}",
                backend = BACKEND_VIRTUAL_SHIZUKU,
                displayId = state.displayId,
                foregroundPackage = fgPkg,
            )
        }

        return when (command) {
            is FallbackInputCommand.Tap -> {
                val px = FallbackInputGeometry.normalizedToPixel(command.x, state.width)
                val py = FallbackInputGeometry.normalizedToPixel(command.y, state.height)
                try {
                    adapter.virtualTouch(
                        buildTouchArgs(
                            displayId = state.displayId,
                            method = 6,
                            x = px,
                            y = py,
                            width = state.width,
                            height = state.height,
                            captureSession = state.session,
                            inputGeneration = inputGeneration,
                        ),
                    )
                    adapter.sleepMs(FallbackInputGeometry.TAP_HOLD_MS)
                    adapter.virtualTouch(
                        buildTouchArgs(
                            displayId = state.displayId,
                            method = 8,
                            x = px,
                            y = py,
                            width = state.width,
                            height = state.height,
                            captureSession = state.session,
                            inputGeneration = inputGeneration,
                        ),
                    )
                    FallbackInputResponse(
                        ok = true,
                        accepted = true,
                        code = CODE_OK,
                        message = "Dispatched tap ($px, $py) on virtual display ${state.displayId}",
                        backend = BACKEND_VIRTUAL_SHIZUKU,
                        displayId = state.displayId,
                        foregroundPackage = fgPkg,
                        pixelX = px,
                        pixelY = py,
                        width = state.width,
                        height = state.height,
                    )
                } catch (error: Exception) {
                    runCatching { adapter.virtualCancelTouches() }
                    virtualDispatchError(error, state.displayId, fgPkg)
                }
            }
            is FallbackInputCommand.Swipe -> {
                val plan = FallbackInputGeometry.planSwipe(
                    x1 = command.x1,
                    y1 = command.y1,
                    x2 = command.x2,
                    y2 = command.y2,
                    width = state.width,
                    height = state.height,
                    durationMs = command.durationMs,
                )
                try {
                    adapter.virtualTouch(
                        buildTouchArgs(
                            displayId = state.displayId,
                            method = 6,
                            x = plan.pixelX1,
                            y = plan.pixelY1,
                            width = state.width,
                            height = state.height,
                            captureSession = state.session,
                            inputGeneration = inputGeneration,
                        ),
                    )
                    val startMs = adapter.nowMonoMs()
                    for (step in plan.moveSteps) {
                        val remaining = (startMs + step.targetElapsedMs) - adapter.nowMonoMs()
                        if (remaining > 0L) adapter.sleepMs(remaining)
                        adapter.virtualTouch(
                            buildTouchArgs(
                                displayId = state.displayId,
                                method = 7,
                                x = step.x,
                                y = step.y,
                                width = state.width,
                                height = state.height,
                                captureSession = state.session,
                                inputGeneration = inputGeneration,
                            ),
                        )
                    }
                    adapter.virtualTouch(
                        buildTouchArgs(
                            displayId = state.displayId,
                            method = 8,
                            x = plan.pixelX2,
                            y = plan.pixelY2,
                            width = state.width,
                            height = state.height,
                            captureSession = state.session,
                            inputGeneration = inputGeneration,
                        ),
                    )
                    FallbackInputResponse(
                        ok = true,
                        accepted = true,
                        code = CODE_OK,
                        message = "Dispatched swipe (${plan.pixelX1}, ${plan.pixelY1}) -> (${plan.pixelX2}, ${plan.pixelY2}) in ${plan.durationMs}ms on virtual display ${state.displayId}",
                        backend = BACKEND_VIRTUAL_SHIZUKU,
                        displayId = state.displayId,
                        foregroundPackage = fgPkg,
                        pixelX1 = plan.pixelX1,
                        pixelY1 = plan.pixelY1,
                        pixelX2 = plan.pixelX2,
                        pixelY2 = plan.pixelY2,
                        durationMs = plan.durationMs,
                        steps = plan.moveSteps.size,
                        width = state.width,
                        height = state.height,
                    )
                } catch (error: Exception) {
                    runCatching { adapter.virtualCancelTouches() }
                    virtualDispatchError(error, state.displayId, fgPkg)
                }
            }
            FallbackInputCommand.Back -> {
                try {
                    adapter.virtualPressKey(state.session, inputGeneration, KEYCODE_BACK)
                    FallbackInputResponse(
                        ok = true,
                        accepted = true,
                        code = CODE_OK,
                        message = "Dispatched KEYCODE_BACK on virtual display ${state.displayId}",
                        backend = BACKEND_VIRTUAL_SHIZUKU,
                        displayId = state.displayId,
                        foregroundPackage = fgPkg,
                        keyCode = KEYCODE_BACK,
                    )
                } catch (error: Exception) {
                    virtualDispatchError(error, state.displayId, fgPkg)
                }
            }
        }
    }

    private fun dispatchLocalShizuku(
        command: FallbackInputCommand,
        owner: CaptureOwnerRecord,
        adapter: FallbackInputBackendAdapter,
    ): FallbackInputResponse {
        if (adapter.isVirtualOwner()) {
            return FallbackInputResponse(
                ok = false,
                accepted = false,
                code = CODE_VIRTUAL_DISPLAY_UNAVAILABLE,
                message = "Virtual display owns capture; refusing default-display Shizuku input",
                backend = BACKEND_VIRTUAL_SHIZUKU,
            )
        }
        if (owner.displayId != 0) {
            return FallbackInputResponse(
                ok = false,
                accepted = false,
                code = CODE_UNSAFE_INPUT_CONTEXT,
                message = "Local Shizuku requires display 0 (active owner displayId=${owner.displayId})",
                backend = BACKEND_LOCAL_SHIZUKU,
                displayId = owner.displayId,
            )
        }

        val state = adapter.queryLocalShizukuState()
        val fgPkg = state.foregroundPackage.trim().ifEmpty { null }

        if (!state.active) {
            return unsafeContext(
                message = state.error.ifBlank { "Local Shizuku capture is not active" },
                backend = BACKEND_LOCAL_SHIZUKU,
                foregroundPackage = fgPkg,
            )
        }
        if (!state.screenInteractive || state.screenLocked) {
            return unsafeContext(
                message = "Default display is off or locked; refusing fallback input",
                backend = BACKEND_LOCAL_SHIZUKU,
                foregroundPackage = fgPkg,
            )
        }
        if (state.guardState == ForegroundAppGuardState.PAUSED_LOCKED ||
            state.guardState == ForegroundAppGuardState.PAUSED_FOREIGN_APP
        ) {
            return unsafeContext(
                message = "Foreground app guard blocked input (${state.guardState.name})",
                backend = BACKEND_LOCAL_SHIZUKU,
                foregroundPackage = fgPkg,
            )
        }
        if (!OverlayVisibilityPolicy.isFgoPackage(state.foregroundPackage)) {
            return unsafeContext(
                message = "Foreground app '${state.foregroundPackage}' is not FGO; refusing default-display fallback input",
                backend = BACKEND_LOCAL_SHIZUKU,
                foregroundPackage = fgPkg,
            )
        }
        if (state.secureBlocked) {
            return unsafeContext(
                message = "Default display is showing FLAG_SECURE content; refusing fallback input",
                backend = BACKEND_LOCAL_SHIZUKU,
                foregroundPackage = fgPkg,
            )
        }
        if (!state.geometryMatched || !state.inputReady || state.width <= 0 || state.height <= 0 ||
            state.session < 0 || state.session != owner.session
        ) {
            return unsafeContext(
                message = state.error.ifBlank { "Local Shizuku display geometry or capture session is not ready for input" },
                backend = BACKEND_LOCAL_SHIZUKU,
                foregroundPackage = fgPkg,
            )
        }

        val inputGeneration = adapter.activeInputGeneration(state.session)
        if (inputGeneration <= 0L) {
            return unsafeContext(
                message = "Local Shizuku input generation is unavailable for session ${state.session}",
                backend = BACKEND_LOCAL_SHIZUKU,
                foregroundPackage = fgPkg,
            )
        }

        return when (command) {
            is FallbackInputCommand.Tap -> {
                val px = FallbackInputGeometry.normalizedToPixel(command.x, state.width)
                val py = FallbackInputGeometry.normalizedToPixel(command.y, state.height)
                try {
                    adapter.localShizukuTouch(
                        buildTouchArgs(
                            displayId = 0,
                            method = 6,
                            x = px,
                            y = py,
                            width = state.width,
                            height = state.height,
                            captureSession = state.session,
                            inputGeneration = inputGeneration,
                        ),
                    )
                    adapter.sleepMs(FallbackInputGeometry.TAP_HOLD_MS)
                    adapter.localShizukuTouch(
                        buildTouchArgs(
                            displayId = 0,
                            method = 8,
                            x = px,
                            y = py,
                            width = state.width,
                            height = state.height,
                            captureSession = state.session,
                            inputGeneration = inputGeneration,
                        ),
                    )
                    FallbackInputResponse(
                        ok = true,
                        accepted = true,
                        code = CODE_OK,
                        message = "Dispatched tap ($px, $py) via local Shizuku",
                        backend = BACKEND_LOCAL_SHIZUKU,
                        displayId = 0,
                        foregroundPackage = fgPkg,
                        pixelX = px,
                        pixelY = py,
                        width = state.width,
                        height = state.height,
                    )
                } catch (error: Exception) {
                    runCatching { adapter.localShizukuCancelTouches() }
                    localShizukuDispatchError(error, fgPkg)
                }
            }
            is FallbackInputCommand.Swipe -> {
                val plan = FallbackInputGeometry.planSwipe(
                    x1 = command.x1,
                    y1 = command.y1,
                    x2 = command.x2,
                    y2 = command.y2,
                    width = state.width,
                    height = state.height,
                    durationMs = command.durationMs,
                )
                try {
                    adapter.localShizukuTouch(
                        buildTouchArgs(
                            displayId = 0,
                            method = 6,
                            x = plan.pixelX1,
                            y = plan.pixelY1,
                            width = state.width,
                            height = state.height,
                            captureSession = state.session,
                            inputGeneration = inputGeneration,
                        ),
                    )
                    val startMs = adapter.nowMonoMs()
                    for (step in plan.moveSteps) {
                        val remaining = (startMs + step.targetElapsedMs) - adapter.nowMonoMs()
                        if (remaining > 0L) adapter.sleepMs(remaining)
                        adapter.localShizukuTouch(
                            buildTouchArgs(
                                displayId = 0,
                                method = 7,
                                x = step.x,
                                y = step.y,
                                width = state.width,
                                height = state.height,
                                captureSession = state.session,
                                inputGeneration = inputGeneration,
                            ),
                        )
                    }
                    adapter.localShizukuTouch(
                        buildTouchArgs(
                            displayId = 0,
                            method = 8,
                            x = plan.pixelX2,
                            y = plan.pixelY2,
                            width = state.width,
                            height = state.height,
                            captureSession = state.session,
                            inputGeneration = inputGeneration,
                        ),
                    )
                    FallbackInputResponse(
                        ok = true,
                        accepted = true,
                        code = CODE_OK,
                        message = "Dispatched swipe (${plan.pixelX1}, ${plan.pixelY1}) -> (${plan.pixelX2}, ${plan.pixelY2}) in ${plan.durationMs}ms via local Shizuku",
                        backend = BACKEND_LOCAL_SHIZUKU,
                        displayId = 0,
                        foregroundPackage = fgPkg,
                        pixelX1 = plan.pixelX1,
                        pixelY1 = plan.pixelY1,
                        pixelX2 = plan.pixelX2,
                        pixelY2 = plan.pixelY2,
                        durationMs = plan.durationMs,
                        steps = plan.moveSteps.size,
                        width = state.width,
                        height = state.height,
                    )
                } catch (error: Exception) {
                    runCatching { adapter.localShizukuCancelTouches() }
                    localShizukuDispatchError(error, fgPkg)
                }
            }
            FallbackInputCommand.Back -> {
                try {
                    adapter.localShizukuPressKey(state.session, inputGeneration, KEYCODE_BACK)
                    FallbackInputResponse(
                        ok = true,
                        accepted = true,
                        code = CODE_OK,
                        message = "Dispatched KEYCODE_BACK via local Shizuku",
                        backend = BACKEND_LOCAL_SHIZUKU,
                        displayId = 0,
                        foregroundPackage = fgPkg,
                        keyCode = KEYCODE_BACK,
                    )
                } catch (error: Exception) {
                    localShizukuDispatchError(error, fgPkg)
                }
            }
        }
    }

    private fun dispatchLocalAccessibility(
        command: FallbackInputCommand,
        owner: CaptureOwnerRecord,
        adapter: FallbackInputBackendAdapter,
    ): FallbackInputResponse {
        if (adapter.isVirtualOwner()) {
            return FallbackInputResponse(
                ok = false,
                accepted = false,
                code = CODE_VIRTUAL_DISPLAY_UNAVAILABLE,
                message = "Virtual display owns capture; refusing default-display accessibility input",
                backend = BACKEND_VIRTUAL_SHIZUKU,
            )
        }
        if (owner.displayId != 0) {
            return FallbackInputResponse(
                ok = false,
                accepted = false,
                code = CODE_UNSAFE_INPUT_CONTEXT,
                message = "Local accessibility requires display 0 (active owner displayId=${owner.displayId})",
                backend = BACKEND_LOCAL_ACCESSIBILITY,
                displayId = owner.displayId,
            )
        }

        val state = adapter.queryLocalAccessibilityState()
        val fgPkg = state.foregroundPackage.trim().ifEmpty { null }

        if (!state.screenInteractive || state.keyguardLocked) {
            return unsafeContext(
                message = "Default display is off or keyguard is locked; refusing accessibility fallback input",
                backend = BACKEND_LOCAL_ACCESSIBILITY,
                foregroundPackage = fgPkg,
            )
        }
        if (!state.serviceAvailable) {
            return unsafeContext(
                message = "FGAA local accessibility input service is not active",
                backend = BACKEND_LOCAL_ACCESSIBILITY,
                foregroundPackage = fgPkg,
            )
        }
        if (!OverlayVisibilityPolicy.isFgoPackage(state.foregroundPackage)) {
            return unsafeContext(
                message = "Foreground app '${state.foregroundPackage}' is not FGO; refusing accessibility fallback input",
                backend = BACKEND_LOCAL_ACCESSIBILITY,
                foregroundPackage = fgPkg,
            )
        }
        if (!state.captureActive || state.session < 0 || state.session != owner.session ||
            state.width <= 0 || state.height <= 0
        ) {
            return unsafeContext(
                message = "Local screen capture session is not active or geometry is invalid",
                backend = BACKEND_LOCAL_ACCESSIBILITY,
                foregroundPackage = fgPkg,
            )
        }
        val validation = state.geometryValidation
        if (validation is GeometryValidation.Rejected) {
            return unsafeContext(
                message = validation.reason,
                backend = BACKEND_LOCAL_ACCESSIBILITY,
                foregroundPackage = fgPkg,
            )
        }

        return when (command) {
            is FallbackInputCommand.Tap -> {
                val px = FallbackInputGeometry.normalizedToPixel(command.x, state.width)
                val py = FallbackInputGeometry.normalizedToPixel(command.y, state.height)
                val args = LocalGestureArgs().apply {
                    displayId = 0
                    width = state.width
                    height = state.height
                    x = px
                    y = py
                    endX = px
                    endY = py
                    durationMs = FallbackInputGeometry.TAP_HOLD_MS.toInt()
                }
                val error = adapter.localAccessibilityGesture(args)
                if (error == null) {
                    FallbackInputResponse(
                        ok = true,
                        accepted = true,
                        code = CODE_OK,
                        message = "Dispatched tap ($px, $py) via local accessibility",
                        backend = BACKEND_LOCAL_ACCESSIBILITY,
                        displayId = 0,
                        foregroundPackage = fgPkg,
                        pixelX = px,
                        pixelY = py,
                        width = state.width,
                        height = state.height,
                    )
                } else {
                    FallbackInputResponse(
                        ok = false,
                        accepted = false,
                        code = CODE_DISPATCH_FAILED,
                        message = error,
                        backend = BACKEND_LOCAL_ACCESSIBILITY,
                        displayId = 0,
                        foregroundPackage = fgPkg,
                    )
                }
            }
            is FallbackInputCommand.Swipe -> {
                val px1 = FallbackInputGeometry.normalizedToPixel(command.x1, state.width)
                val py1 = FallbackInputGeometry.normalizedToPixel(command.y1, state.height)
                val px2 = FallbackInputGeometry.normalizedToPixel(command.x2, state.width)
                val py2 = FallbackInputGeometry.normalizedToPixel(command.y2, state.height)
                val args = LocalGestureArgs().apply {
                    displayId = 0
                    width = state.width
                    height = state.height
                    x = px1
                    y = py1
                    endX = px2
                    endY = py2
                    durationMs = command.durationMs
                }
                val error = adapter.localAccessibilityGesture(args)
                if (error == null) {
                    FallbackInputResponse(
                        ok = true,
                        accepted = true,
                        code = CODE_OK,
                        message = "Dispatched swipe ($px1, $py1) -> ($px2, $py2) in ${command.durationMs}ms via local accessibility",
                        backend = BACKEND_LOCAL_ACCESSIBILITY,
                        displayId = 0,
                        foregroundPackage = fgPkg,
                        pixelX1 = px1,
                        pixelY1 = py1,
                        pixelX2 = px2,
                        pixelY2 = py2,
                        durationMs = command.durationMs,
                        width = state.width,
                        height = state.height,
                    )
                } else {
                    FallbackInputResponse(
                        ok = false,
                        accepted = false,
                        code = CODE_DISPATCH_FAILED,
                        message = error,
                        backend = BACKEND_LOCAL_ACCESSIBILITY,
                        displayId = 0,
                        foregroundPackage = fgPkg,
                    )
                }
            }
            FallbackInputCommand.Back -> {
                val error = adapter.localAccessibilityBack()
                if (error == null) {
                    FallbackInputResponse(
                        ok = true,
                        accepted = true,
                        code = CODE_OK,
                        message = "Dispatched GLOBAL_ACTION_BACK via local accessibility",
                        backend = BACKEND_LOCAL_ACCESSIBILITY,
                        displayId = 0,
                        foregroundPackage = fgPkg,
                        keyCode = KEYCODE_BACK,
                    )
                } else {
                    FallbackInputResponse(
                        ok = false,
                        accepted = false,
                        code = CODE_DISPATCH_FAILED,
                        message = error,
                        backend = BACKEND_LOCAL_ACCESSIBILITY,
                        displayId = 0,
                        foregroundPackage = fgPkg,
                    )
                }
            }
        }
    }

    private fun buildTouchArgs(
        displayId: Int,
        method: Int,
        x: Int,
        y: Int,
        width: Int,
        height: Int,
        captureSession: Int,
        inputGeneration: Long,
    ): LocalTouchArgs = LocalTouchArgs().apply {
        this.displayId = displayId
        this.method = method
        this.contact = 0
        this.x = x
        this.y = y
        this.width = width
        this.height = height
        this.captureSession = captureSession
        this.inputGeneration = inputGeneration
        this.requiresCapture = true
    }

    private fun unsafeContext(
        message: String,
        backend: String,
        foregroundPackage: String?,
    ): FallbackInputResponse = FallbackInputResponse(
        ok = false,
        accepted = false,
        code = CODE_UNSAFE_INPUT_CONTEXT,
        message = message,
        backend = backend,
        displayId = 0,
        foregroundPackage = foregroundPackage,
    )

    private fun virtualDispatchError(
        error: Exception,
        displayId: Int,
        foregroundPackage: String?,
    ): FallbackInputResponse {
        val msg = error.message ?: error.javaClass.simpleName
        val lower = msg.lowercase()
        val unavailable = lower.contains("stopped") ||
            lower.contains("disconnected") ||
            lower.contains("session changed") ||
            lower.contains("awaiting") ||
            lower.contains("fresh virtual display frame") ||
            lower.contains("not connected")
        return FallbackInputResponse(
            ok = false,
            accepted = false,
            code = if (unavailable) CODE_VIRTUAL_DISPLAY_UNAVAILABLE else CODE_DISPATCH_FAILED,
            message = msg,
            backend = BACKEND_VIRTUAL_SHIZUKU,
            displayId = displayId,
            foregroundPackage = foregroundPackage,
        )
    }

    private fun localShizukuDispatchError(
        error: Exception,
        foregroundPackage: String?,
    ): FallbackInputResponse {
        val msg = error.message ?: error.javaClass.simpleName
        val unsafe = msg.contains("SCREEN_LOCKED", ignoreCase = true) ||
            msg.contains("UNSAFE_FOREGROUND_APP", ignoreCase = true) ||
            msg.contains("Foreground app guard", ignoreCase = true)
        return FallbackInputResponse(
            ok = false,
            accepted = false,
            code = if (unsafe) CODE_UNSAFE_INPUT_CONTEXT else CODE_DISPATCH_FAILED,
            message = msg,
            backend = BACKEND_LOCAL_SHIZUKU,
            displayId = 0,
            foregroundPackage = foregroundPackage,
        )
    }
}

/** Live Android implementation of [FallbackInputBackendAdapter] used by [NativeFgaBridge]. */
internal class AndroidFallbackInputBackendAdapter(
    private val contextProvider: () -> Context?,
    private val generationProvider: (Int) -> Long,
) : FallbackInputBackendAdapter {
    private val mainHandler = Handler(Looper.getMainLooper())

    override fun activeOwnerRecord(): CaptureOwnerRecord = CaptureOwnerTracker.activeOwnerRecord()

    override fun isVirtualOwner(): Boolean = CaptureOwnerTracker.isVirtualOwner()

    override fun activeInputGeneration(captureSession: Int): Long = generationProvider(captureSession)

    override fun nowMonoMs(): Long = SystemClock.elapsedRealtime()

    override fun sleepMs(durationMs: Long) {
        if (durationMs > 0L) Thread.sleep(durationMs)
    }

    override fun queryVirtualShizukuState(): FallbackVirtualShizukuState {
        val active = VirtualNativeCapture.active()
        val status = VirtualNativeCapture.status()
        return FallbackVirtualShizukuState(
            active = active && status.optBoolean("active", false),
            session = status.optInt("session", -1),
            displayId = status.optInt("display_id", -1),
            width = status.optInt("width", 0),
            height = status.optInt("height", 0),
            awaitingFreshFrame = status.optBoolean("awaitingFreshFrame", true),
            gamePackage = VirtualNativeCapture.currentGamePackage(),
            error = status.optString("error", ""),
        )
    }

    override fun virtualTouch(args: LocalTouchArgs) {
        VirtualNativeCapture.touch(args)
    }

    override fun virtualCancelTouches() {
        VirtualNativeCapture.cancelActiveTouches()
    }

    override fun virtualPressKey(captureSession: Int, inputGeneration: Long, keyCode: Int) {
        VirtualNativeCapture.pressKey(captureSession, inputGeneration, keyCode)
    }

    override fun queryLocalShizukuState(): FallbackLocalShizukuState {
        val snap = LocalShizukuCapture.refreshLiveSafetySnapshot()
        return FallbackLocalShizukuState(
            active = snap.active,
            session = snap.session,
            width = snap.width,
            height = snap.height,
            screenInteractive = snap.screenInteractive,
            screenLocked = snap.screenLocked,
            foregroundPackage = snap.foregroundPackage,
            guardState = snap.guardState,
            inputReady = snap.inputReady,
            secureBlocked = snap.secureBlocked,
            geometryMatched = snap.geometryMatched,
            error = snap.error,
        )
    }

    override fun localShizukuTouch(args: LocalTouchArgs) {
        LocalShizukuCapture.touch(args)
    }

    override fun localShizukuCancelTouches() {
        LocalShizukuCapture.cancelActiveTouches()
    }

    override fun localShizukuPressKey(captureSession: Int, inputGeneration: Long, keyCode: Int) {
        LocalShizukuCapture.pressKey(captureSession, inputGeneration, keyCode)
    }

    override fun queryLocalAccessibilityState(): FallbackLocalAccessibilityState {
        val ctx = contextProvider()
        val powerManager = ctx?.getSystemService(PowerManager::class.java)
        val keyguardManager = ctx?.getSystemService(KeyguardManager::class.java)
        val screenInteractive = powerManager?.isInteractive ?: false
        val keyguardLocked = keyguardManager?.isKeyguardLocked ?: true
        val service = LocalInputService.instance
        val fgPkg = RunControlsCoordinator.currentForegroundPackage()
        val captureActive = LocalCaptureService.instance != null
        val captureStatus = if (captureActive) LocalCaptureService.status() else null
        val session = captureStatus?.optInt("session", -1) ?: -1

        if (service == null || !captureActive || session < 0) {
            return FallbackLocalAccessibilityState(
                screenInteractive = screenInteractive,
                keyguardLocked = keyguardLocked,
                serviceAvailable = service != null,
                captureActive = captureActive,
                session = session,
                width = 0,
                height = 0,
                foregroundPackage = fgPkg,
                geometryValidation = GeometryValidation.Rejected("Screen capture or accessibility service is not ready"),
            )
        }

        val metrics = runCatching { service.dimensions() }.getOrNull()
        val rotation = runCatching { service.rotation() }.getOrNull()
        if (metrics == null || rotation == null || metrics.widthPixels <= 0 || metrics.heightPixels <= 0) {
            return FallbackLocalAccessibilityState(
                screenInteractive = screenInteractive,
                keyguardLocked = keyguardLocked,
                serviceAvailable = true,
                captureActive = true,
                session = session,
                width = 0,
                height = 0,
                foregroundPackage = fgPkg,
                geometryValidation = GeometryValidation.Rejected("Default display geometry unavailable"),
            )
        }

        val validation = LocalCaptureService.validateInput(
            captureSession = session,
            displayId = 0,
            width = metrics.widthPixels,
            height = metrics.heightPixels,
            orientation = rotation,
        )
        return FallbackLocalAccessibilityState(
            screenInteractive = screenInteractive,
            keyguardLocked = keyguardLocked,
            serviceAvailable = true,
            captureActive = true,
            session = session,
            width = metrics.widthPixels,
            height = metrics.heightPixels,
            foregroundPackage = fgPkg,
            geometryValidation = validation,
        )
    }

    override fun localAccessibilityGesture(args: LocalGestureArgs): String? {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            return "Fallback accessibility gesture must not run on Android main thread"
        }
        val service = LocalInputService.instance
            ?: return "FGAA local accessibility input service is not connected"
        val latch = CountDownLatch(1)
        var failure: String? = null
        service.gesture(args) { error ->
            failure = error
            latch.countDown()
        }
        val timeoutMs = args.durationMs.toLong() + 4_000L
        if (!latch.await(timeoutMs, TimeUnit.MILLISECONDS)) {
            return "Local accessibility gesture timed out after ${timeoutMs}ms"
        }
        return failure
    }

    override fun localAccessibilityBack(): String? {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            val service = LocalInputService.instance
                ?: return "FGAA local accessibility input service is not connected"
            return if (service.performGlobalAction(AccessibilityService.GLOBAL_ACTION_BACK)) {
                null
            } else {
                "Android rejected AccessibilityService.GLOBAL_ACTION_BACK"
            }
        }
        val latch = CountDownLatch(1)
        var failure: String? = null
        mainHandler.post {
            try {
                val service = LocalInputService.instance
                if (service == null) {
                    failure = "FGAA local accessibility input service is not connected"
                } else if (!service.performGlobalAction(AccessibilityService.GLOBAL_ACTION_BACK)) {
                    failure = "Android rejected AccessibilityService.GLOBAL_ACTION_BACK"
                }
            } catch (error: Exception) {
                failure = error.message ?: error.javaClass.simpleName
            } finally {
                latch.countDown()
            }
        }
        if (!latch.await(3_000L, TimeUnit.MILLISECONDS)) {
            return "Timed out dispatching AccessibilityService.GLOBAL_ACTION_BACK"
        }
        return failure
    }
}
