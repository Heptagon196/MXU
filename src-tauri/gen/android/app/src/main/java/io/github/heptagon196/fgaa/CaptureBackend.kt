package io.github.heptagon196.fgaa

import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** Fresh frame acquisition result returned by [NativeFgaBridge.acquireFreshFrameDirectJson] (API-01). */
internal data class FreshFrameMetadata(
    val ok: Boolean,
    val frameSequence: Long = 0L,
    val capturedAtMs: Long = 0L,
    val ageMs: Long = 0L,
    val displayId: Int = -1,
    val captureBackend: String? = null,
    val changed: Boolean = false,
    val error: String? = null,
) {
    fun toJsonString(): String = buildJsonObject {
        put("ok", ok)
        if (ok) {
            put("frameSequence", frameSequence)
            put("capturedAtMs", capturedAtMs)
            put("ageMs", ageMs)
            put("displayId", displayId)
            if (captureBackend != null) put("captureBackend", captureBackend) else put("captureBackend", JsonNull)
            put("changed", changed)
        } else {
            put("error", error ?: "no_active_capture")
        }
    }.toString()
}

/** Active Android capture/input producer holding or draining NativeFrameBridge. */
enum class CaptureBackendKind {
    NONE,
    LOCAL_ACCESSIBILITY,
    LOCAL_SHIZUKU,
    VIRTUAL_SHIZUKU,
}

/** Snapshot of which backend, capture session, and display own the native frame/input bridge. */
data class CaptureOwnerRecord(
    val backend: CaptureBackendKind = CaptureBackendKind.NONE,
    val session: Int = -1,
    val displayId: Int = -1,
) {
    val isActive: Boolean get() = backend != CaptureBackendKind.NONE && session >= 0 && displayId >= 0
}

/**
 * Tracks active and draining NativeFrameBridge ownership across all three Android backends so
 * delayed touch releases and late touch events never cross displays or backends.
 */
internal object CaptureOwnerTracker {
    private val lock = Any()
    @Volatile private var active: CaptureOwnerRecord = CaptureOwnerRecord()
    @Volatile private var draining: CaptureOwnerRecord = CaptureOwnerRecord()

    fun recordOwner(backend: CaptureBackendKind, session: Int, displayId: Int) = synchronized(lock) {
        val record = CaptureOwnerRecord(backend, session, displayId)
        active = record
        // Once a new producer takes ownership, any older draining owner is superseded.
        draining = CaptureOwnerRecord()
    }

    /** Legacy display-only overload preserved for existing unit tests. */
    fun recordOwner(displayId: Int) {
        val backend = when {
            displayId > 0 -> CaptureBackendKind.VIRTUAL_SHIZUKU
            displayId == 0 -> CaptureBackendKind.LOCAL_ACCESSIBILITY
            else -> CaptureBackendKind.NONE
        }
        val session = if (backend == CaptureBackendKind.NONE) -1 else 1
        recordOwner(backend, session, displayId)
    }

    /**
     * Transition an active owner to draining when its capture stops or rebuilds.
     * Retaining draining ownership ensures delayed releaseNativeTouches(generation) calls
     * target the departing backend rather than falling through to another display/backend.
     */
    fun markDraining(backend: CaptureBackendKind, session: Int, displayId: Int) = synchronized(lock) {
        val current = active
        if (current.backend == backend && current.session == session) {
            draining = current
            active = CaptureOwnerRecord()
        } else if (active.backend == CaptureBackendKind.NONE) {
            draining = CaptureOwnerRecord(backend, session, displayId)
        }
    }

    fun activeOwnerRecord(): CaptureOwnerRecord = active

    fun drainingOwnerRecord(): CaptureOwnerRecord = draining

    fun currentBackend(): CaptureBackendKind = active.backend

    fun effectiveBackendForRelease(): CaptureBackendKind =
        if (active.backend != CaptureBackendKind.NONE) active.backend else draining.backend

    fun isOwner(backend: CaptureBackendKind, session: Int): Boolean {
        val current = active
        return current.backend == backend && current.session == session && session >= 0
    }

    fun isVirtualOwner(): Boolean = effectiveBackendForRelease() == CaptureBackendKind.VIRTUAL_SHIZUKU

    fun isLocalShizukuOwner(): Boolean = effectiveBackendForRelease() == CaptureBackendKind.LOCAL_SHIZUKU

    fun isLocalAccessibilityOwner(): Boolean = effectiveBackendForRelease() == CaptureBackendKind.LOCAL_ACCESSIBILITY

    fun reset() = synchronized(lock) {
        active = CaptureOwnerRecord()
        draining = CaptureOwnerRecord()
    }
}
