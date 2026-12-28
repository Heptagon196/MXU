package io.github.heptagon196.fgaa

import android.app.Activity
import android.content.pm.ActivityInfo
import android.content.res.Configuration
import android.view.View
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin

@InvokeArg
class DisplayLeaseArgs { var token: Int = 0 }

@InvokeArg
class CutoutArgs { var avoid: Boolean? = null }

@InvokeArg
class OverlayBurnInArgs {
    var enabled: Boolean? = null
    var edgeTuck: Boolean? = null
}

/** Restore only this editor's display changes; ignore stale releases. */
@TauriPlugin
class SkillDisplayPlugin(private val activity: Activity) : Plugin(activity) {
    @Command
    fun cutout(invoke: Invoke) {
        val args = invoke.parseArgs(CutoutArgs::class.java)
        activity.runOnUiThread {
            val host = activity as MainActivity
            args.avoid?.let(host::setAvoidDisplayCutout)
            invoke.resolve(JSObject().put("avoid", host.avoidDisplayCutout()))
        }
    }

    @Command
    fun overlayBurnIn(invoke: Invoke) {
        val args = invoke.parseArgs(OverlayBurnInArgs::class.java)
        activity.runOnUiThread {
            val appCtx = activity.applicationContext
            val mutated = args.enabled != null || args.edgeTuck != null
            val current = if (mutated) {
                OverlayBurnInPrefs.update(appCtx, enabled = args.enabled, edgeTuck = args.edgeTuck)
            } else {
                OverlayBurnInPrefs.current(appCtx)
            }
            if (mutated) {
                RunControlsCoordinator.refresh()
            }
            invoke.resolve(
                JSObject()
                    .put("enabled", current.enabled)
                    .put("edgeTuck", current.edgeTuck),
            )
        }
    }
    private data class Previous(val orientation: Int, val layoutOrientation: Int, val behavior: Int,
                                val statusVisible: Boolean, val navigationVisible: Boolean)
    private var previous: Previous? = null
    private var pendingPolicy: Int? = null
    private var restoreListener: View.OnLayoutChangeListener? = null
    private var restoreTimeout: Runnable? = null
    private var generation = 0
    private val controller get() = WindowCompat.getInsetsController(activity.window, activity.window.decorView)

    @Command
    fun enter(invoke: Invoke) {
        activity.runOnUiThread {
            try {
                if (previous == null) {
                    finishOrientationRestore()
                    val insets = ViewCompat.getRootWindowInsets(activity.window.decorView)
                    previous = Previous(activity.requestedOrientation, activity.resources.configuration.orientation, controller.systemBarsBehavior,
                        insets?.isVisible(WindowInsetsCompat.Type.statusBars()) ?: true,
                        insets?.isVisible(WindowInsetsCompat.Type.navigationBars()) ?: true)
                }
                generation += 1
                activity.requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
                immerse()
                invoke.resolve(JSObject().put("token", generation))
            } catch (error: Exception) {
                restore()
                invoke.reject(error.message)
            }
        }
    }

    @Command
    fun leave(invoke: Invoke) {
        val token = invoke.parseArgs(DisplayLeaseArgs::class.java).token
        activity.runOnUiThread {
            if (token == generation) restore()
            invoke.resolve()
        }
    }

    private fun immerse() {
        controller.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        controller.hide(WindowInsetsCompat.Type.systemBars())
    }

    private fun finishOrientationRestore() {
        val view = activity.window.decorView
        restoreListener?.let(view::removeOnLayoutChangeListener)
        restoreTimeout?.let(view::removeCallbacks)
        restoreListener = null
        restoreTimeout = null
        pendingPolicy?.let { activity.requestedOrientation = it }
        pendingPolicy = null
    }

    private fun restore(destroying: Boolean = false) {
        val saved = previous ?: return
        previous = null
        if (!destroying && activity.resources.configuration.orientation != saved.layoutOrientation &&
            saved.layoutOrientation in listOf(Configuration.ORIENTATION_PORTRAIT, Configuration.ORIENTATION_LANDSCAPE)) {
            // Restore the visible orientation before returning ownership to the
            // original sensor/user policy. UNSPECIFIED alone can retain the
            // editor's landscape on displays with externally controlled rotation.
            pendingPolicy = saved.orientation
            val view = activity.window.decorView
            val restoreGeneration = generation
            val finish = Runnable {
                if (generation == restoreGeneration && previous == null) finishOrientationRestore()
            }
            restoreListener = View.OnLayoutChangeListener { _, _, _, _, _, _, _, _, _ ->
                if (activity.resources.configuration.orientation == saved.layoutOrientation) {
                    view.post(finish)
                }
            }.also(view::addOnLayoutChangeListener)
            restoreTimeout = finish.also { view.postDelayed(it, 1500) }
            activity.requestedOrientation = if (saved.layoutOrientation == Configuration.ORIENTATION_PORTRAIT)
                ActivityInfo.SCREEN_ORIENTATION_PORTRAIT else ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE
        } else activity.requestedOrientation = saved.orientation
        controller.systemBarsBehavior = saved.behavior
        if (saved.statusVisible) controller.show(WindowInsetsCompat.Type.statusBars())
        else controller.hide(WindowInsetsCompat.Type.statusBars())
        if (saved.navigationVisible) controller.show(WindowInsetsCompat.Type.navigationBars())
        else controller.hide(WindowInsetsCompat.Type.navigationBars())
    }

    override fun onResume() { if (previous != null) immerse() }
    override fun onDestroy() { finishOrientationRestore(); restore(destroying = true) }
}
