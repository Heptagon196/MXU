package io.github.heptagon196.fgaa

import android.hardware.input.InputManager
import android.content.Context
import android.os.SystemClock
import android.view.InputDevice
import android.view.InputEvent
import android.view.MotionEvent

/**
 * Used only under a Shizuku UserService lock and its shell/root identity.
 * Independent virtual displays MUST leave [allowDefaultDisplay] = false so display 0 is always rejected.
 * Default-display Shizuku service passes [allowDefaultDisplay] = true and is strictly pinned to display 0.
 */
class VirtualInput(
    context: Context,
    private val displayId: Int,
    private val width: Int,
    private val height: Int,
    private val allowDefaultDisplay: Boolean = false,
) {
    init {
        validateDisplayTarget(displayId, allowDefaultDisplay)
    }

    private var points: Map<Int, TouchPoint> = emptyMap()
    private var downTime = 0L
    private var faulted = false
    private val manager = checkNotNull(context.getSystemService(InputManager::class.java)) { "Android input service unavailable" }
    private val inject = InputManager::class.java.getMethod("injectInputEvent", InputEvent::class.java, Int::class.javaPrimitiveType)
    private val setDisplay = InputEvent::class.java.getMethod("setDisplayId", Int::class.javaPrimitiveType)
    // Match Android's `input touchscreen` device selection. Device 0 is not
    // necessarily a touchscreen (and may not exist on physical devices).
    private val touchDeviceId = InputDevice.getDeviceIds().firstOrNull {
        InputDevice.getDevice(it)?.supportsSource(InputDevice.SOURCE_TOUCHSCREEN) == true
    } ?: -1
    val contacts: Int get() = points.size

    fun touch(args: LocalTouchArgs) {
        check(!faulted) { "Virtual input is uncertain; release the display before reconnecting" }
        val plan = VirtualTouchPlan.create(args, width, height, displayId, points, allowDefaultDisplay)
        if (points.isEmpty()) downTime = SystemClock.uptimeMillis()
        try {
            // Retain every submitted contact for cancellation even if injection reports failure.
            points = plan.points
            send(plan.action, plan.points)
            points = plan.next
        } catch (failure: Exception) {
            faulted = true
            runCatching { cancel() }
            throw IllegalStateException("Virtual input injection failed", failure)
        }
    }

    fun cancel() {
        if (points.isEmpty()) return
        try { send(MotionEvent.ACTION_CANCEL, points); points = emptyMap() }
        catch (failure: Exception) { faulted = true; throw failure }
    }

    private fun send(action: Int, contacts: Map<Int, TouchPoint>) {
        validateDisplayTarget(displayId, allowDefaultDisplay)
        val properties = contacts.keys.map { id -> MotionEvent.PointerProperties().apply {
            this.id = id; toolType = MotionEvent.TOOL_TYPE_FINGER
        } }.toTypedArray()
        val releasedIndex = when (action and MotionEvent.ACTION_MASK) {
            MotionEvent.ACTION_UP -> 0
            MotionEvent.ACTION_POINTER_UP -> action shr MotionEvent.ACTION_POINTER_INDEX_SHIFT
            else -> -1
        }
        val coordinates = contacts.values.mapIndexed { index, point -> MotionEvent.PointerCoords().apply {
            x = point.x.toFloat(); y = point.y.toFloat()
            pressure = if (index == releasedIndex || action == MotionEvent.ACTION_CANCEL) 0f else 1f
            size = 1f
        } }.toTypedArray()
        val event = MotionEvent.obtain(downTime, SystemClock.uptimeMillis(), action, contacts.size,
            properties, coordinates, 0, 0, 1f, 1f, touchDeviceId, 0, InputDevice.SOURCE_TOUCHSCREEN, 0)
        try {
            setDisplay.invoke(event, displayId)
            check(inject.invoke(manager, event, 2) == true) { "Android rejected virtual input" }
        } finally { event.recycle() }
    }

    companion object {
        internal fun validateDisplayTarget(displayId: Int, allowDefaultDisplay: Boolean) {
            if (allowDefaultDisplay) {
                check(displayId == 0) { "Default-display Shizuku input must target display 0" }
            } else {
                check(displayId > 0) { "Refusing default-display virtual input" }
            }
        }
    }
}
