package io.github.heptagon196.fgaa

import android.app.AlertDialog
import android.content.Intent
import android.os.Handler
import android.os.Looper
import android.view.ContextThemeWrapper
import org.json.JSONObject
import java.util.concurrent.Executors

/** Native launcher stays interactive while the application's WebView is in the background. */
internal class OverlayLauncher(private val host: OverlayHost, changed: () -> Unit) {
    private val context = host.context
    private val currentPage = CurrentPageLauncher(host, changed)
    val isDetecting get() = currentPage.detecting
    fun cancelDetection() = currentPage.cancelDetection()
    private val main = Handler(Looper.getMainLooper())
    private val worker = Executors.newSingleThreadExecutor()
    private var dialog: AlertDialog? = null
    private var destroyed = false
    private var pending = false

    fun show() {
        if (destroyed || !host.isAlive() || dialog != null || pending || currentPage.active || NativeFgaBridge.isRunning()) return
        val theme = ContextThemeWrapper(context, android.R.style.Theme_DeviceDefault_Dialog_Alert)
        val data = runCatching { JSONObject(NativeFgaBridge.launcherPresets() ?: "{}") }.getOrElse { JSONObject() }
        val view = AlertDialog.Builder(theme).setTitle(R.string.overlay_mode)
            .setItems(arrayOf(context.getString(R.string.overlay_presets), context.getString(R.string.overlay_current_page))) { _, index ->
                dialog?.dismiss(); dialog = null
                if (index == 0) showPresets(data) else currentPage.show(data)
            }.setNegativeButton(android.R.string.cancel, null).create()
        view.window?.setType(host.windowType)
        dialog = view
        view.setOnDismissListener { if (dialog === view) dialog = null }
        runCatching { view.show() }.onFailure { dialog = null; android.util.Log.w("FGAA", "Unable to show modes", it) }
    }

    private fun showPresets(data: JSONObject) {
        val theme = ContextThemeWrapper(context, android.R.style.Theme_DeviceDefault_Dialog_Alert)
        val choices = data.optJSONArray("presets")
        val count = choices?.length() ?: 0
        var selected = if (count > 0) 0 else -1
        val builder = AlertDialog.Builder(theme).setTitle(R.string.overlay_presets)
            .setNegativeButton(android.R.string.cancel, null)
        if (count == 0) builder.setMessage(R.string.overlay_no_presets)
            .setPositiveButton(R.string.overlay_open_app) { _, _ ->
                runCatching {
                    context.startActivity(Intent(context, MainActivity::class.java).addFlags(
                        Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP))
                }.onFailure { android.util.Log.w("FGAA", "Unable to open launcher settings", it) }
            }
        else builder.setSingleChoiceItems(Array(count) { choices!!.getJSONObject(it).getString("label") }, 0) { _, index -> selected = index }
            .setPositiveButton(R.string.overlay_start, null)
        val view = builder.create()
        view.window?.setType(host.windowType)
        view.setOnDismissListener { if (dialog === view) dialog = null }
        dialog = view
        try { view.show() } catch (error: Exception) {
            dialog = null
            android.util.Log.w("FGAA", "Unable to show overlay launcher", error)
            return
        }
        if (count > 0) view.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
            if (pending || selected < 0) return@setOnClickListener
            pending = true
            view.setCancelable(false)
            view.getButton(AlertDialog.BUTTON_NEGATIVE).isEnabled = false
            view.getButton(AlertDialog.BUTTON_POSITIVE).isEnabled = false
            val id = choices!!.getJSONObject(selected).getString("id")
            val revision = data.getLong("revision")
            worker.execute {
                if (LocalShizukuCapture.active()) {
                    LocalShizukuCapture.prepareForOverlayLaunch()
                }
                val result = runCatching { JSONObject(NativeFgaBridge.launchPreset(revision, id) ?: "{}") }
                main.post {
                    pending = false
                    if (!destroyed) {
                        val reply = result.getOrNull()
                        if (reply?.has("taskId") == true) view.dismiss()
                        else {
                            view.dismiss()
                            android.util.Log.w("FGAA", "Overlay launch failed: ${reply?.optString("error")}", result.exceptionOrNull())
                            val message = when (reply?.optString("code")) {
                                "configuration_changed" -> R.string.overlay_configuration_changed
                                "connection_required" -> R.string.overlay_no_presets
                                else -> R.string.overlay_launch_failed_detail
                            }
                            val failure = AlertDialog.Builder(theme).setTitle(R.string.overlay_start_failed)
                                .setMessage(message)
                                .setNegativeButton(android.R.string.cancel, null)
                                .setPositiveButton(R.string.overlay_retry) { _, _ ->
                                    // AlertDialog dispatches its OnDismiss callback asynchronously.
                                    // Release our old reference before show() checks for duplicates.
                                    dialog?.dismiss()
                                    dialog = null
                                    show()
                                }.create()
                            failure.window?.setType(host.windowType)
                            dialog = failure
                            failure.setOnDismissListener { if (dialog === failure) dialog = null }
                            runCatching { failure.show() }.onFailure {
                                if (dialog === failure) dialog = null
                                android.util.Log.w("FGAA", "Unable to show launch failure", it)
                            }
                        }
                    }
                }
            }
        }
    }

    fun destroy() { destroyed = true; currentPage.destroy(); dialog?.dismiss(); dialog = null; worker.shutdown() }
}
