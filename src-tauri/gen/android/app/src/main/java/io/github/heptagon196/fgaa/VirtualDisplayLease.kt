package io.github.heptagon196.fgaa

import android.os.ParcelFileDescriptor
import android.view.Surface
import org.json.JSONObject

/** Pins the exact Binder endpoint as well as its display generation. Never follows reconnects. */
class VirtualDisplayLease(
    private val service: IVirtualDisplayService,
    val generation: Long,
    private val validate: () -> Unit,
) {
    val displayId: Int
    val initialOrientation: Int
    val focusMode: String

    init {
        val initial = statusSnapshot()
        displayId = initial.getInt("displayId")
        check(displayId > 0) { "Refusing main-screen fallback in virtual display lease" }
        initialOrientation = initial.optInt("orientation", 0)
        focusMode = initial.optString("focusMode", VirtualDisplayFocusMode.COMPATIBLE.name)
    }

    fun statusSnapshot(): JSONObject {
        validate()
        val status = JSONObject(service.status())
        check(status.getLong("generation") == generation && status.getInt("displayId") > 0) {
            status.optString("error").ifEmpty { "Virtual display session changed" }
        }
        validate()
        return status
    }

    fun attachCaptureSurface(surface: Surface): JSONObject {
        validate()
        val status = JSONObject(service.attachCaptureSurface(generation, surface))
        check(status.getLong("generation") == generation && status.getInt("displayId") == displayId) {
            status.optString("error").ifEmpty { "Virtual display session changed" }
        }
        validate()
        return status
    }

    fun detachCaptureSurface(): JSONObject {
        val status = JSONObject(service.detachCaptureSurface(generation))
        return status
    }

    /**
     * Single Binder RTT combining status + static-frame sequence check BEFORE pipe transfer (C1/C4).
     * Returns `(null, status)` when `lastSequence` is unchanged (zero pipe bytes transferred).
     */
    fun frameIfChanged(lastSequence: Long, reusable: ByteArray? = null): Pair<VirtualFrame?, JSONObject> {
        validate()
        val outStatus = arrayOfNulls<String>(1)
        val descriptor = service.frameIfChanged(generation, lastSequence, outStatus)
        val frame = descriptor?.let { pfd ->
            ParcelFileDescriptor.AutoCloseInputStream(pfd).use {
                VirtualFrame.read(it, generation, reusable)
            }
        }
        val snapshot = outStatus[0]?.takeIf { it.isNotBlank() }?.let(::JSONObject) ?: statusSnapshot()
        check(snapshot.getLong("generation") == generation && snapshot.getInt("displayId") > 0) {
            snapshot.optString("error").ifEmpty { "Virtual display session changed" }
        }
        validate()
        return frame to snapshot
    }

    fun frameWithStatus(reusable: ByteArray? = null): Pair<VirtualFrame, JSONObject> {
        val (frame, snapshot) = frameIfChanged(lastSequence = 0L, reusable = reusable)
        return checkNotNull(frame) { "Virtual display has no frame yet" } to snapshot
    }

    fun frame(): VirtualFrame = frameWithStatus().first

    fun touch(args: LocalTouchArgs) {
        validate()
        check(displayId > 0 && args.displayId == displayId) { "Virtual input display changed" }
        val response = JSONObject(
            checkNotNull(
                service.touch(
                    generation,
                    args.method,
                    args.contact,
                    args.x,
                    args.y,
                    args.width,
                    args.height,
                ),
            ) { "Virtual input returned no acknowledgement" },
        )
        check(response.getLong("generation") == generation && response.getInt("displayId") == displayId) {
            "Virtual input acknowledgement belongs to another display"
        }
        validate()
    }

    fun pressKey(keyCode: Int) {
        validate()
        check(displayId > 0) { "Virtual input display changed" }
        val response = JSONObject(
            checkNotNull(service.pressKey(generation, keyCode)) { "Virtual key input returned no acknowledgement" },
        )
        check(response.getLong("generation") == generation && response.getInt("displayId") == displayId) {
            "Virtual key input acknowledgement belongs to another display"
        }
        validate()
    }

    // Cleanup targets the pinned endpoint even after the connection is revoked.
    fun startGame(packageName: String) {
        statusSnapshot()
        service.launchGame(generation, packageName)
        validate()
    }

    fun cancel() {
        service.cancelTouches(generation)
    }
}
