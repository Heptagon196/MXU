package io.github.heptagon196.fgaa

import android.os.ParcelFileDescriptor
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

    fun frameWithStatus(): Pair<VirtualFrame, JSONObject> {
        validate()
        val frame = ParcelFileDescriptor.AutoCloseInputStream(service.frame(generation)).use {
            VirtualFrame.read(it, generation)
        }
        val snapshot = statusSnapshot()
        return frame to snapshot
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
