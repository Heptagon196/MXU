package com.misteo.mxu

import android.content.ComponentName
import android.content.Context
import android.content.ServiceConnection
import android.content.pm.PackageManager
import android.os.Binder
import android.os.DeadObjectException
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import app.tauri.plugin.JSObject
import org.json.JSONObject
import rikka.shizuku.Shizuku

/** Main-thread connection lifecycle; blocking Binder calls run on worker threads. */
object VirtualDisplaySession {
    private val processSession = java.util.UUID.randomUUID().toString()
    private val main = Handler(Looper.getMainLooper())
    @Volatile private var epoch = 0
    @Volatile private var state = "disconnected"
    @Volatile private var error = ""
    @Volatile private var phase = "idle"
    @Volatile private var remote: IVirtualDisplayService? = null
    private var args: Shizuku.UserServiceArgs? = null
    private var connection: ServiceConnection? = null
    private var owner: Binder? = null
    private var listening = false

    fun connect(context: Context): JSObject {
        if (android.os.Build.VERSION.SDK_INT < 26) error("Independent displays require Android 8.0 or newer; use current-screen mode")
        check(Shizuku.pingBinder() && Shizuku.getVersion() >= 13 &&
            Shizuku.checkSelfPermission() == PackageManager.PERMISSION_GRANTED) { "Shizuku 13+ permission is required" }
        if (state == "connected" || state == "connecting") return localStatus()
        if (!listening) {
            listening = true
            Shizuku.addBinderDeadListener { main.post { disconnect() } }
        }
        val token = ++epoch
        state = "connecting"; error = ""; phase = "binding"
        val lease = Binder(); owner = lease
        val serviceArgs = Shizuku.UserServiceArgs(ComponentName(context.packageName, VirtualDisplayService::class.java.name))
            .daemon(true).processNameSuffix("fgaa_virtual_$token").tag("fgaa_virtual_${processSession}_$token").version(1)
        val callback = object : ServiceConnection {
            override fun onServiceConnected(name: ComponentName, binder: IBinder) {
                if (token != epoch) return
                phase = "attaching"
                Thread({
                    try {
                        val service = IVirtualDisplayService.Stub.asInterface(binder)
                        val identity = JSONObject(service.attach(lease))
                        check(identity.getInt("protocol") == 1 && identity.getInt("uid") in listOf(0, 2000)) { "Unexpected virtual service identity" }
                        main.post { if (token == epoch) { remote = service; state = "connected"; phase = "ready" } }
                    } catch (failure: Exception) { main.post { if (token == epoch) {
                        disconnect(); error = failure.message ?: "Unable to attach virtual service"
                    } } }
                }, "FGAA virtual attach").start()
            }
            override fun onServiceDisconnected(name: ComponentName) {
                if (token == epoch) { disconnect(); error = "Virtual service disconnected" }
            }
        }
        args = serviceArgs; connection = callback
        try {
            VirtualSessionService.start(context, token)
            Shizuku.bindUserService(serviceArgs, callback)
        }
        catch (failure: Exception) { disconnect(); throw failure }
        main.postDelayed({ if (token == epoch && state == "connecting") {
            val incompletePhase = phase
            disconnect(); error = "Virtual service connection timed out ($incompletePhase)"
        } }, 15000)
        return localStatus()
    }
    fun disconnect(): JSObject {
        VirtualNativeCapture.stop()
        VirtualSessionService.stop()
        epoch++
        val oldRemote = remote; remote = null
        val oldArgs = args; val oldConnection = connection
        args = null; connection = null; owner = null; state = "disconnected"; error = ""; phase = "idle"
        if (oldArgs != null && oldConnection != null) runCatching { Shizuku.unbindUserService(oldArgs, oldConnection, true) }
        if (oldRemote != null) Thread({ runCatching { oldRemote.destroy() } }, "FGAA virtual shutdown").start()
        return localStatus()
    }
    fun foregroundFailed(token: Int, message: String) {
        if (token == epoch) { disconnect(); error = message }
    }
    private fun localStatus() = JSObject().put("connection", state).put("error", error).put("phase", phase)

    // Worker only. Reject results from a connection that was replaced during the call.
    private fun call(action: (IVirtualDisplayService) -> String): JSObject {
        val token = epoch
        if (!Shizuku.pingBinder() || Shizuku.checkSelfPermission() != PackageManager.PERMISSION_GRANTED) {
            main.post { if (token == epoch) disconnect() }
            error("Shizuku permission is no longer available")
        }
        val service = checkNotNull(remote) { "Virtual service is not connected" }
        val response = try {
            action(service)
        } catch (failure: DeadObjectException) {
            val message = "Virtual service disconnected; reconnect before continuing"
            main.post {
                if (token == epoch && service === remote) {
                    disconnect()
                    error = message
                }
            }
            // Binder death may arrive before ServiceConnection.onServiceDisconnected.
            // DeadObjectException has no message on some Android versions.
            throw IllegalStateException(message, failure)
        }
        val data = JSONObject(response)
        check(token == epoch && service === remote) { "Virtual service session changed" }
        return localStatus().put("error", data.optString("error").ifEmpty { error }).put("display", data)
    }
    fun status(): JSObject = if (remote == null) localStatus() else call { it.status() }
    fun create(width: Int, height: Int, density: Int): JSObject = call { it.createDisplay(width, height, density) }
    fun launchGame(generation: Long, packageName: String): JSObject = call { it.launchGame(generation, packageName) }
    fun release(generation: Long): JSObject = call {
        val result = it.releaseDisplay(generation)
        VirtualNativeCapture.stopForDisplay(generation)
        result
    }
    fun touch(generation: Long, args: LocalTouchArgs): JSObject = call {
        it.touch(generation, args.method, args.contact, args.x, args.y, args.width, args.height)
    }
    fun cancelTouches(generation: Long): JSObject = call { it.cancelTouches(generation) }
    fun frame(generation: Long): VirtualFrame {
        return captureLease(generation).frame()
    }
    fun captureLease(generation: Long): VirtualDisplayLease {
        val token = epoch
        check(Shizuku.pingBinder() && Shizuku.checkSelfPermission() == PackageManager.PERMISSION_GRANTED) {
            "Shizuku permission is no longer available"
        }
        val service = checkNotNull(remote) { "Virtual service is not connected" }
        return VirtualDisplayLease(service, generation) {
            check(token == epoch && service === remote && Shizuku.pingBinder() &&
                Shizuku.checkSelfPermission() == PackageManager.PERMISSION_GRANTED) { "Virtual service session changed" }
        }
    }
}
