package io.github.heptagon196.fgaa

import android.content.ComponentName
import android.content.Context
import android.content.ServiceConnection
import android.content.pm.PackageManager
import android.os.Binder
import android.os.Build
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
    @Volatile private var healthState = CaptureHealthState.DISCONNECTED
    @Volatile private var recoveryAction = CaptureRecoveryAction.NONE
    @Volatile private var remote: IVirtualDisplayService? = null
    private var remoteBinder: IBinder? = null
    private var remoteDeath: IBinder.DeathRecipient? = null
    private var args: Shizuku.UserServiceArgs? = null
    private var connection: ServiceConnection? = null
    private var owner: Binder? = null
    private var listening = false

    fun connect(context: Context): JSObject {
        if (Build.VERSION.SDK_INT < 26) error("Independent displays require Android 8.0 or newer; use current-screen mode")
        check(Shizuku.pingBinder() && Shizuku.getVersion() >= 13 &&
            Shizuku.checkSelfPermission() == PackageManager.PERMISSION_GRANTED) { "Shizuku 13+ permission is required" }
        if (state == "connected" || state == "connecting") return localStatus()
        if (!listening) {
            listening = true
            Shizuku.addBinderDeadListener {
                main.post {
                    if (state != "disconnected") {
                        disconnectInternal(
                            reason = "Shizuku permission or service disconnected; reconnect before continuing",
                            health = CaptureHealthState.PERMISSION_DISCONNECTED,
                            recovery = CaptureRecoveryAction.REGRANT_PERMISSION,
                        )
                    }
                }
            }
        }
        val token = ++epoch
        state = "connecting"; error = ""; phase = "binding"
        healthState = CaptureHealthState.WAITING_FIRST_FRAME
        recoveryAction = CaptureRecoveryAction.NONE
        val lease = Binder(); owner = lease
        val serviceArgs = Shizuku.UserServiceArgs(ComponentName(context.packageName, VirtualDisplayService::class.java.name))
            .daemon(true).processNameSuffix("fgaa_virtual_$token").tag("fgaa_virtual_${processSession}_$token").version(2)
        val callback = object : ServiceConnection {
            override fun onServiceConnected(name: ComponentName, binder: IBinder) {
                if (token != epoch) return
                phase = "attaching"
                Thread({
                    try {
                        val service = IVirtualDisplayService.Stub.asInterface(binder)
                        val identity = JSONObject(service.attach(lease))
                        check(identity.getInt("protocol") == 1 && identity.getInt("uid") in listOf(0, 2000)) { "Unexpected virtual service identity" }
                        val recipient = IBinder.DeathRecipient {
                            main.post {
                                if (token == epoch && remoteBinder === binder) {
                                    disconnectInternal(
                                        reason = "Virtual display service process died; reconnect before continuing",
                                        health = CaptureHealthState.DISCONNECTED,
                                        recovery = CaptureRecoveryAction.RECONNECT_SERVICE,
                                    )
                                }
                            }
                        }
                        runCatching { binder.linkToDeath(recipient, 0) }
                        main.post {
                            if (token == epoch) {
                                remote = service
                                remoteBinder = binder
                                remoteDeath = recipient
                                state = "connected"
                                phase = "ready"
                                healthState = CaptureHealthState.WAITING_FIRST_FRAME
                                recoveryAction = CaptureRecoveryAction.NONE
                            } else {
                                runCatching { binder.unlinkToDeath(recipient, 0) }
                                runCatching { service.destroy() }
                            }
                        }
                    } catch (failure: Exception) {
                        main.post {
                            if (token == epoch) {
                                disconnectInternal(
                                    reason = failure.message ?: "Unable to attach virtual service",
                                    health = CaptureHealthState.DISCONNECTED,
                                    recovery = CaptureRecoveryAction.RECONNECT_SERVICE,
                                )
                            }
                        }
                    }
                }, "FGAA virtual attach").start()
            }
            override fun onServiceDisconnected(name: ComponentName) {
                if (token == epoch) {
                    disconnectInternal(
                        reason = "Virtual service disconnected",
                        health = CaptureHealthState.DISCONNECTED,
                        recovery = CaptureRecoveryAction.RECONNECT_SERVICE,
                    )
                }
            }
        }
        args = serviceArgs; connection = callback
        try {
            VirtualSessionService.start(context, token)
            Shizuku.bindUserService(serviceArgs, callback)
        } catch (failure: Exception) {
            disconnectInternal(
                reason = failure.message ?: "Unable to bind virtual service",
                health = CaptureHealthState.PERMISSION_DISCONNECTED,
                recovery = CaptureRecoveryAction.REGRANT_PERMISSION,
            )
            throw failure
        }
        main.postDelayed({
            if (token == epoch && state == "connecting") {
                val incompletePhase = phase
                disconnectInternal(
                    reason = "Virtual service connection timed out ($incompletePhase)",
                    health = CaptureHealthState.DISCONNECTED,
                    recovery = CaptureRecoveryAction.RECONNECT_SERVICE,
                )
            }
        }, 15000)
        return localStatus()
    }

    fun disconnect(): JSObject = disconnectInternal(
        reason = "",
        health = CaptureHealthState.DISCONNECTED,
        recovery = CaptureRecoveryAction.NONE,
    )

    private fun disconnectInternal(
        reason: String,
        health: CaptureHealthState,
        recovery: CaptureRecoveryAction,
    ): JSObject {
        if (reason.isNotEmpty()) {
            ScreensaverRuntime.onErrorOrFault()
            NativeTaskSupervisorRuntime.onCaptureOrPermissionLost(
                cause = reason,
                recoveryNote = "Virtual display session interrupted: $reason",
            )
        } else {
            ScreensaverRuntime.onVirtualDisplayStopped()
        }
        VirtualNativeCapture.stop()
        VirtualSessionService.stop()
        epoch++
        val oldRemote = remote; remote = null
        val oldBinder = remoteBinder
        val oldDeath = remoteDeath
        remoteBinder = null; remoteDeath = null
        if (oldBinder != null && oldDeath != null) {
            runCatching { oldBinder.unlinkToDeath(oldDeath, 0) }
        }
        val oldArgs = args; val oldConnection = connection
        args = null; connection = null; owner = null
        state = "disconnected"
        error = reason
        phase = "idle"
        healthState = health
        recoveryAction = recovery
        if (oldArgs != null && oldConnection != null) runCatching { Shizuku.unbindUserService(oldArgs, oldConnection, true) }
        if (oldRemote != null) Thread({ runCatching { oldRemote.destroy() } }, "FGAA virtual shutdown").start()
        return localStatus()
    }

    fun foregroundFailed(token: Int, message: String) {
        if (token == epoch) {
            disconnectInternal(
                reason = message,
                health = CaptureHealthState.DISCONNECTED,
                recovery = CaptureRecoveryAction.RECONNECT_SERVICE,
            )
        }
    }

    private fun localStatus() = JSObject()
        .put("connection", state)
        .put("error", error)
        .put("phase", phase)
        .put("healthState", healthState.name)
        .put("recoveryAction", recoveryAction.name)
        .put("inputFaulted", false)

    // Worker only. Reject results from a connection that was replaced during the call.
    private fun call(action: (IVirtualDisplayService) -> String): JSObject {
        val token = epoch
        if (!Shizuku.pingBinder() || Shizuku.checkSelfPermission() != PackageManager.PERMISSION_GRANTED) {
            main.post {
                if (token == epoch) {
                    disconnectInternal(
                        reason = "Shizuku permission is no longer available",
                        health = CaptureHealthState.PERMISSION_DISCONNECTED,
                        recovery = CaptureRecoveryAction.REGRANT_PERMISSION,
                    )
                }
            }
            error("Shizuku permission is no longer available")
        }
        val service = checkNotNull(remote) { "Virtual service is not connected" }
        val response = try {
            action(service)
        } catch (failure: DeadObjectException) {
            val message = "Virtual service disconnected; reconnect before continuing"
            main.post {
                if (token == epoch && service === remote) {
                    disconnectInternal(
                        reason = message,
                        health = CaptureHealthState.DISCONNECTED,
                        recovery = CaptureRecoveryAction.RECONNECT_SERVICE,
                    )
                }
            }
            // Binder death may arrive before ServiceConnection.onServiceDisconnected.
            // DeadObjectException has no message on some Android versions.
            throw IllegalStateException(message, failure)
        }
        val data = JSONObject(response)
        check(token == epoch && service === remote) { "Virtual service session changed" }
        val status = localStatus()
            .put("error", data.optString("error").ifEmpty { error })
            .put("display", data)
        val displayHealth = data.optString("healthState")
        if (displayHealth.isNotEmpty()) status.put("healthState", displayHealth)
        val displayRecovery = data.optString("recoveryAction")
        if (displayRecovery.isNotEmpty()) status.put("recoveryAction", displayRecovery)
        if (data.has("lastFrameAtMs")) status.put("lastFrameAtMs", data.optLong("lastFrameAtMs", 0L))
        if (data.has("lastFrameWallMs")) status.put("lastFrameWallMs", data.optLong("lastFrameWallMs", 0L))
        if (data.has("frameAgeMs")) status.put("frameAgeMs", data.optLong("frameAgeMs", -1L))
        if (data.has("focusMode")) status.put("focusMode", data.optString("focusMode"))
        if (data.has("inputFaulted")) status.put("inputFaulted", data.optBoolean("inputFaulted", false))
        return status
    }

    fun isActive(): Boolean = state == "connected" || state == "connecting" || remote != null
    fun status(): JSObject = if (remote == null) localStatus() else call { it.status() }
    fun create(width: Int, height: Int, density: Int, compatibleOnly: Boolean = false): JSObject = call {
        if (compatibleOnly) it.createDisplayWithMode(width, height, density, true)
        else it.createDisplay(width, height, density)
    }
    fun launchGame(generation: Long, packageName: String): JSObject = call { it.launchGame(generation, packageName) }
    fun release(generation: Long): JSObject = call {
        val result = it.releaseDisplay(generation)
        VirtualNativeCapture.stopForDisplay(generation)
        result
    }
    fun touch(generation: Long, args: LocalTouchArgs): JSObject = call {
        it.touch(generation, args.method, args.contact, args.x, args.y, args.width, args.height)
    }
    fun pressKey(generation: Long, keyCode: Int): JSObject = call { it.pressKey(generation, keyCode) }
    fun cancelTouches(generation: Long): JSObject = call { it.cancelTouches(generation) }
    fun frame(generation: Long): VirtualFrame =
        VirtualNativeCapture.latestFrameForGeneration(generation) ?: captureLease(generation).frame()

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
