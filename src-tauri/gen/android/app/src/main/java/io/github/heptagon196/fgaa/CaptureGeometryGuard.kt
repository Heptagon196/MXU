package io.github.heptagon196.fgaa

/**
 * Reuse key for an Android capture/input controller.
 * Any change in captureSession, displayId, width, height, or orientation invalidates controller reuse.
 */
data class ControllerSessionKey(
    val captureSession: Int,
    val displayId: Int,
    val width: Int,
    val height: Int,
    val orientation: Int,
) {
    fun isValid(): Boolean = captureSession >= 0 && displayId >= 0 && width > 0 && height > 0 && orientation in 0..3

    fun matches(other: ControllerSessionKey?): Boolean = other != null && this == other
}

/** Validated frame observation bound to a specific geometry key and epoch. */
data class FrameObservation(
    val key: ControllerSessionKey,
    val geometryEpoch: Long,
    val frameSequence: Long,
    val capturedAtMs: Long,
    val foregroundApp: String? = null,
)

/** Result of notifying the guard of a geometry, rotation, fold, or capture-size change. */
data class GeometryChangeDirective(
    val changed: Boolean,
    val cancelTouchesOnDisplayId: Int?,
    val discardPendingGestures: Boolean,
    val requireFreshFrame: Boolean,
    val previousKey: ControllerSessionKey?,
    val geometryEpoch: Long,
)

/** Validation result for controller reuse or input dispatch. */
sealed class GeometryValidation {
    object Allowed : GeometryValidation()
    data class Rejected(val reason: String, val cancelTouchesOnDisplayId: Int? = null, val discardPendingGestures: Boolean = false) : GeometryValidation()
}

/**
 * Pure state machine protecting against rotation, fold, capture-size, and foreground-app changes:
 * - Keys controller reuse on (captureSession, displayId, width, height, orientation).
 * - On mid-touch change, directs immediate cancellation of active touches on that display and
 *   discarding of pending gestures.
 * - Requires a fresh post-rebuild frame (matching current geometryEpoch & key) before any new input.
 * - Never dispatches buffered taps to a new foreground app.
 */
class CaptureGeometryGuard {
    var activeKey: ControllerSessionKey? = null
        private set
    var geometryEpoch: Long = 0L
        private set
    var awaitingFreshFrame: Boolean = true
        private set
    var latestObservation: FrameObservation? = null
        private set
    var pinnedForegroundApp: String? = null
        private set
    var activeTouchDisplayId: Int? = null
        private set
    var activeTouchCount: Int = 0
        private set
    var pendingGestureCount: Int = 0
        private set

    fun startSession(key: ControllerSessionKey, pinnedForegroundApp: String? = null): Long {
        require(key.isValid()) { "Invalid controller session key: $key" }
        geometryEpoch++
        activeKey = key
        this.pinnedForegroundApp = pinnedForegroundApp
        awaitingFreshFrame = true
        latestObservation = null
        activeTouchDisplayId = null
        activeTouchCount = 0
        pendingGestureCount = 0
        return geometryEpoch
    }

    fun pinForegroundApp(packageName: String?) {
        pinnedForegroundApp = packageName
    }

    fun updateTouchState(displayId: Int?, activeContacts: Int, pendingGestures: Int) {
        activeTouchDisplayId = if (activeContacts > 0 || pendingGestures > 0) displayId else null
        activeTouchCount = activeContacts.coerceAtLeast(0)
        pendingGestureCount = pendingGestures.coerceAtLeast(0)
    }

    /**
     * Handle a rotation, fold, or capture-size change.
     * When the key changes, invalidates the previous observation, requires a fresh post-rebuild frame,
     * and instructs the runtime to cancel active touches on that display & discard pending gestures.
     */
    fun onGeometryChanged(newKey: ControllerSessionKey): GeometryChangeDirective {
        require(newKey.isValid()) { "Invalid replacement geometry key: $newKey" }
        val prev = activeKey
        if (prev == newKey) {
            return GeometryChangeDirective(
                changed = false,
                cancelTouchesOnDisplayId = null,
                discardPendingGestures = false,
                requireFreshFrame = awaitingFreshFrame,
                previousKey = prev,
                geometryEpoch = geometryEpoch,
            )
        }
        val touchDisplay = activeTouchDisplayId ?: prev?.displayId
        val hadPendingOrActive = activeTouchCount > 0 || pendingGestureCount > 0
        geometryEpoch++
        activeKey = newKey
        awaitingFreshFrame = true
        latestObservation = null
        activeTouchDisplayId = null
        activeTouchCount = 0
        pendingGestureCount = 0
        return GeometryChangeDirective(
            changed = true,
            cancelTouchesOnDisplayId = if (prev != null || hadPendingOrActive) touchDisplay else null,
            discardPendingGestures = true,
            requireFreshFrame = true,
            previousKey = prev,
            geometryEpoch = geometryEpoch,
        )
    }

    /**
     * Notify that the foreground application changed on the captured display.
     * Invalidates current observation so buffered taps are never dispatched to the new foreground app.
     */
    fun onForegroundAppChanged(observedForegroundApp: String?): GeometryChangeDirective {
        val pinned = pinnedForegroundApp
        val prev = activeKey
        if (pinned == null || observedForegroundApp == null || observedForegroundApp == pinned) {
            return GeometryChangeDirective(
                changed = false,
                cancelTouchesOnDisplayId = null,
                discardPendingGestures = false,
                requireFreshFrame = awaitingFreshFrame,
                previousKey = prev,
                geometryEpoch = geometryEpoch,
            )
        }
        geometryEpoch++
        awaitingFreshFrame = true
        latestObservation = null
        val touchDisplay = activeTouchDisplayId ?: prev?.displayId
        activeTouchDisplayId = null
        activeTouchCount = 0
        pendingGestureCount = 0
        return GeometryChangeDirective(
            changed = true,
            cancelTouchesOnDisplayId = touchDisplay,
            discardPendingGestures = true,
            requireFreshFrame = true,
            previousKey = prev,
            geometryEpoch = geometryEpoch,
        )
    }

    /**
     * Accept a newly captured frame ONLY if it belongs to the current key and current geometryEpoch.
     * Stale pre-rebuild frames are rejected and cannot clear awaitingFreshFrame.
     */
    fun onFrameCaptured(
        key: ControllerSessionKey,
        frameEpoch: Long,
        frameSequence: Long,
        capturedAtMs: Long,
        foregroundApp: String? = null,
    ): Boolean {
        val current = activeKey ?: return false
        if (frameEpoch != geometryEpoch || current != key || frameSequence <= 0L) {
            return false
        }
        if (pinnedForegroundApp != null && foregroundApp != null && foregroundApp != pinnedForegroundApp) {
            return false
        }
        awaitingFreshFrame = false
        latestObservation = FrameObservation(key, frameEpoch, frameSequence, capturedAtMs, foregroundApp)
        return true
    }

    /** Check whether an existing controller instance keyed on [requestedKey] may be reused. */
    fun validateControllerReuse(requestedKey: ControllerSessionKey): GeometryValidation {
        val current = activeKey
            ?: return GeometryValidation.Rejected("Capture session is inactive")
        if (!current.matches(requestedKey)) {
            return GeometryValidation.Rejected(
                "Controller reuse rejected: geometry/session changed",
                cancelTouchesOnDisplayId = current.displayId,
                discardPendingGestures = true,
            )
        }
        if (awaitingFreshFrame || latestObservation == null) {
            return GeometryValidation.Rejected("Waiting for a fresh frame after display rebuild")
        }
        return GeometryValidation.Allowed
    }

    /**
     * Re-verify observation validity right before dispatching input.
     * Rejects mismatched session/display/dimensions/orientation, missing post-rebuild frame,
     * or foreground app changes.
     */
    fun validateInput(
        captureSession: Int,
        displayId: Int,
        width: Int,
        height: Int,
        orientation: Int? = null,
        observedEpoch: Long? = null,
        observedForegroundApp: String? = null,
    ): GeometryValidation {
        val current = activeKey
            ?: return GeometryValidation.Rejected("Capture session is stopped")
        if (current.captureSession != captureSession) {
            return GeometryValidation.Rejected("Capture session changed", current.displayId, true)
        }
        if (current.displayId != displayId) {
            return GeometryValidation.Rejected("Touch display does not match active capture", current.displayId, true)
        }
        if (current.width != width || current.height != height) {
            return GeometryValidation.Rejected("Display dimensions changed; capture a new frame", current.displayId, true)
        }
        if (orientation != null && current.orientation != orientation) {
            return GeometryValidation.Rejected("Display orientation changed; capture a new frame", current.displayId, true)
        }
        if (observedEpoch != null && observedEpoch != geometryEpoch) {
            return GeometryValidation.Rejected("Display geometry changed; buffered tap discarded", current.displayId, true)
        }
        if (pinnedForegroundApp != null && observedForegroundApp != null && observedForegroundApp != pinnedForegroundApp) {
            return GeometryValidation.Rejected(
                "Foreground application changed to $observedForegroundApp; buffered tap discarded",
                current.displayId,
                true,
            )
        }
        if (awaitingFreshFrame || latestObservation == null) {
            return GeometryValidation.Rejected("Waiting for a fresh post-rebuild frame before input", current.displayId, true)
        }
        if (latestObservation?.geometryEpoch != geometryEpoch) {
            return GeometryValidation.Rejected("Latest observation is stale after rebuild", current.displayId, true)
        }
        return GeometryValidation.Allowed
    }

    fun stop(): GeometryChangeDirective {
        val prev = activeKey
        val touchDisplay = activeTouchDisplayId ?: prev?.displayId
        geometryEpoch++
        activeKey = null
        awaitingFreshFrame = true
        latestObservation = null
        pinnedForegroundApp = null
        activeTouchDisplayId = null
        activeTouchCount = 0
        pendingGestureCount = 0
        return GeometryChangeDirective(
            changed = prev != null,
            cancelTouchesOnDisplayId = touchDisplay,
            discardPendingGestures = true,
            requireFreshFrame = true,
            previousKey = prev,
            geometryEpoch = geometryEpoch,
        )
    }
}
