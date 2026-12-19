package io.github.heptagon196.fgaa

import android.content.pm.PackageManager
import android.os.Handler
import android.os.Looper
import app.tauri.plugin.JSObject
import rikka.shizuku.Shizuku

/** Permission state only. No elevated process is started merely by viewing settings. */
object ShizukuAccess {
    private val main = Handler(Looper.getMainLooper())
    private var initialized = false
    private var nextRequest = 4300
    private var pending: Int? = null
    private var outcome = ""
    private fun initialize() {
        if (initialized) return
        initialized = true
        Shizuku.addBinderDeadListener { main.post { pending = null; outcome = "" } }
        Shizuku.addRequestPermissionResultListener { code, result -> main.post {
            if (pending == code) {
                pending = null
                outcome = if (result == PackageManager.PERMISSION_GRANTED) "" else "denied"
            }
        } }
    }
    // AndroidRuntimePlugin dispatches these calls on the main thread.
    fun status(): JSObject {
        initialize()
        val available = Shizuku.pingBinder()
        if (!available) { pending = null; outcome = "" }
        val supported = available && !Shizuku.isPreV11()
        val granted = supported && Shizuku.checkSelfPermission() == PackageManager.PERMISSION_GRANTED
        if (granted) { pending = null; outcome = "" }
        return JSObject().put("available", available).put("supported", supported)
            .put("granted", granted).put("requesting", pending != null)
            .put("canRequest", supported && !granted && !Shizuku.shouldShowRequestPermissionRationale())
            .put("uid", if (supported) Shizuku.getUid() else -1).put("outcome", outcome)
    }
    fun request(): JSObject {
        val current = status()
        check(current.getBoolean("supported")) { "Start a supported Shizuku service first" }
        if (current.getBoolean("granted") || pending != null) return current
        if (!current.getBoolean("canRequest")) { outcome = "denied"; return status() }
        val code = ++nextRequest
        pending = code; outcome = ""
        try { Shizuku.requestPermission(code) }
        catch (error: Exception) { pending = null; throw error }
        main.postDelayed({ if (pending == code) { pending = null; outcome = "timeout" } }, 30000)
        return status()
    }
}
