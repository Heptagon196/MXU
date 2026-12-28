package io.github.heptagon196.fgaa

import android.annotation.TargetApi
import android.graphics.Rect
import android.hardware.display.DisplayManager
import android.os.Binder
import android.view.Display
import android.view.SurfaceControl
import android.view.SurfaceControlViewHost
import android.view.View
import android.view.accessibility.AccessibilityWindowInfo
import java.io.Closeable

/** Android 14+ only. Keep the interactive surface exactly the size of the pill. A full-screen
 * surface here would intercept gestures intended for the game. Owned by RunControls on main. */
@TargetApi(34)
internal class GameWindowPill(
    private val service: LocalInputService,
    val windowId: Int,
) : Closeable {
    private var host: SurfaceControlViewHost? = null
    private var surface: SurfaceControlViewHost.SurfacePackage? = null
    private var width = 0
    private var height = 0

    @Suppress("DEPRECATION")
    fun attach(view: View, x: Int, y: Int) {
        val display = checkNotNull(service.getSystemService(DisplayManager::class.java)
            .getDisplay(Display.DEFAULT_DISPLAY))
        val parent = SurfaceControlViewHost(service.createDisplayContext(display), display, Binder())
        host = parent
        width = view.measuredWidth.coerceAtLeast(1)
        height = view.measuredHeight.coerceAtLeast(1)
        parent.setView(view, width, height)
        val pkg = checkNotNull(parent.surfacePackage)
        surface = pkg
        update(view, x, y)
        service.surfacePill = this
        service.attachAccessibilityOverlayToWindow(windowId, pkg.surfaceControl)
    }

    fun update(view: View, x: Int, y: Int) {
        val sc = checkNotNull(surface).surfaceControl
        check(sc.isValid)
        val w = view.measuredWidth.coerceAtLeast(1)
        val h = view.measuredHeight.coerceAtLeast(1)
        if (width != w || height != h) {
            checkNotNull(host).relayout(w, h)
            width = w
            height = h
        }
        SurfaceControl.Transaction().use {
            it.setPosition(sc, x.toFloat(), y.toFloat()).setLayer(sc, 1).setVisibility(sc, true).apply()
        }
    }

    // Windowless view hosts can surface as a small application window. A touch on it
    // must not make the tracker interpret the pill as FGAA's main activity.
    fun matchesPill(id: Int, pkg: String?, bounds: Rect): Boolean =
        id != windowId && pkg == service.packageName && bounds.width() == width && bounds.height() == height

    // The public attach call has no success callback. Require independent window evidence;
    // a valid local SurfaceControl alone says nothing about whether Android parented it.
    fun verified(view: View, x: Int, y: Int): Boolean {
        if (!view.isAttachedToWindow || surface?.surfaceControl?.isValid != true) return false
        val id = view.createAccessibilityNodeInfo().windowId
        val bounds = Rect()
        return service.windows.any { w ->
            if (w.displayId != Display.DEFAULT_DISPLAY || w.id == windowId || w.isFocused ||
                (w.type != AccessibilityWindowInfo.TYPE_ACCESSIBILITY_OVERLAY &&
                    w.type != AccessibilityWindowInfo.TYPE_APPLICATION)
            ) {
                return@any false
            }
            w.getBoundsInScreen(bounds)
            bounds.left == x && bounds.top == y && bounds.width() == width && bounds.height() == height &&
                (if (id >= 0) w.id == id else matchesPill(w.id, w.root?.packageName?.toString(), bounds))
        }
    }

    override fun close() {
        if (service.surfacePill === this) service.surfacePill = null
        val pkg = surface
        surface = null
        if (pkg != null) {
            runCatching {
                SurfaceControl.Transaction().use { it.reparent(pkg.surfaceControl, null).apply() }
            }
            runCatching { pkg.release() }
        }
        val parent = host
        host = null
        runCatching { parent?.release() }
    }
}
