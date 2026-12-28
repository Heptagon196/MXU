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
import android.os.ParcelFileDescriptor
import android.view.Surface
import org.json.JSONObject
import rikka.shizuku.Shizuku
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * Manages the Shizuku UserService binder connection for [LocalShizukuService].
 * Enforces bidirectional `linkToDeath` (both Shizuku->App and App->Shizuku) and never silently
 * falls back to accessibility or MediaProjection on Binder death.
 */
object LocalShizukuSession {
    private val processSession = java.util.UUID.randomUUID().toString()
    private val main = Handler(Looper.getMainLooper())
    private val connectLock = Any()

    @Volatile private var epoch = 0
    @Volatile private var state = "disconnected"
    @Volatile private var error = ""
    @Volatile private var remote: ILocalShizukuService? = null
    private var remoteBinder: IBinder? = null
    private var remoteDeath: IBinder.DeathRecipient? = null
    private var args: Shizuku.UserServiceArgs? = null
    private var connection: ServiceConnection? = null
    private var owner: Binder? = null
    private var listening = false
    private var onDisconnectedCallback: ((String) -> Unit)? = null

    fun setDisconnectListener(listener: (String) -> Unit) {
        onDisconnectedCallback = listener
    }

    fun isActive(): Boolean = state == "connected" || state == "connecting" || remote != null

    fun isConnected(): Boolean = state == "connected" && remote != null

    fun lastError(): String = error

    /**
     * Connects to [LocalShizukuService] and blocks on a worker thread until attached or timed out.
     * Must NOT be called on the Android main thread.
     */
    fun connectAndWait(context: Context, timeoutMs: Long = 15_000L): JSONObject {
        check(Looper.myLooper() != Looper.getMainLooper()) {
            "LocalShizukuSession.connectAndWait must run on a worker thread"
        }
        if (Build.VERSION.SDK_INT < 26) {
            error("Local Shizuku mode requires Android 8.0 or newer")
        }
        check(
            Shizuku.pingBinder() &&
                Shizuku.getVersion() >= 13 &&
                Shizuku.checkSelfPermission() == PackageManager.PERMISSION_GRANTED,
        ) {
            "Shizuku 13+ permission is required"
        }

        remote?.let { existing ->
            if (state == "connected" && existing.asBinder().isBinderAlive) {
                return JSONObject(call { it.status() })
            }
        }

        val latch = CountDownLatch(1)
        var failureMessage: String? = null
        var identitySnapshot: JSONObject? = null

        main.post {
            try {
                startBindOnMain(context.applicationContext) { identity, failure ->
                    identitySnapshot = identity
                    failureMessage = failure
                    latch.countDown()
                }
            } catch (e: Exception) {
                failureMessage = e.message ?: "Unable to bind local Shizuku service"
                latch.countDown()
            }
        }

        if (!latch.await(timeoutMs, TimeUnit.MILLISECONDS)) {
            main.post { disconnectInternal("Local Shizuku service connection timed out") }
            error("Local Shizuku service connection timed out")
        }
        failureMessage?.let { error(it) }
        return identitySnapshot ?: error("Local Shizuku service did not return identity")
    }

    private fun startBindOnMain(
        appContext: Context,
        onReady: (JSONObject?, String?) -> Unit,
    ) {
        if (!listening) {
            listening = true
            Shizuku.addBinderDeadListener {
                main.post {
                    if (state != "disconnected") {
                        disconnectInternal("Shizuku service stopped; reconnect to continue")
                    }
                }
            }
        }
        val token = ++epoch
        state = "connecting"
        error = ""
        val lease = Binder()
        owner = lease
        val serviceArgs = Shizuku.UserServiceArgs(
            ComponentName(appContext.packageName, LocalShizukuService::class.java.name),
        )
            .daemon(true)
            .processNameSuffix("fgaa_local_shizuku_$token")
            .tag("fgaa_local_shizuku_${processSession}_$token")
            .version(6) // Task-stack invalidations, generation-stamped foreground observations, and mirror idle surface detach.

        var completed = false
        fun completeOnce(identity: JSONObject?, failure: String?) {
            synchronized(connectLock) {
                if (completed) return
                completed = true
            }
            onReady(identity, failure)
        }

        val callback = object : ServiceConnection {
            override fun onServiceConnected(name: ComponentName, binder: IBinder) {
                if (token != epoch) {
                    completeOnce(null, "Local Shizuku connection superseded")
                    return
                }
                Thread({
                    try {
                        val service = ILocalShizukuService.Stub.asInterface(binder)
                        val identity = JSONObject(service.attach(lease))
                        val protocol = identity.optInt("protocol", -1)
                        val uid = identity.optInt("uid", -1)
                        check(protocol == 1 && uid in listOf(0, 2000)) {
                            "Unexpected local Shizuku service identity (protocol=$protocol, uid=$uid)"
                        }
                        val recipient = IBinder.DeathRecipient {
                            main.post {
                                if (token == epoch && remoteBinder === binder) {
                                    disconnectInternal("Local Shizuku service process died; reconnect to continue")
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
                                completeOnce(identity, null)
                            } else {
                                runCatching { binder.unlinkToDeath(recipient, 0) }
                                runCatching { service.destroy() }
                                completeOnce(null, "Local Shizuku connection cancelled")
                            }
                        }
                    } catch (failure: Exception) {
                        val message = failure.message ?: "Unable to attach local Shizuku service"
                        main.post {
                            if (token == epoch) disconnectInternal(message)
                            completeOnce(null, message)
                        }
                    }
                }, "FGAA local shizuku attach").start()
            }

            override fun onServiceDisconnected(name: ComponentName) {
                if (token == epoch) {
                    val message = "Local Shizuku service disconnected"
                    disconnectInternal(message)
                    completeOnce(null, message)
                }
            }
        }
        args = serviceArgs
        connection = callback
        try {
            Shizuku.bindUserService(serviceArgs, callback)
        } catch (failure: Exception) {
            val message = failure.message ?: "Unable to bind local Shizuku service"
            disconnectInternal(message)
            completeOnce(null, message)
        }
    }

    fun disconnect(reason: String = "") {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            disconnectInternal(reason)
        } else {
            val latch = CountDownLatch(1)
            main.post {
                try {
                    disconnectInternal(reason)
                } finally {
                    latch.countDown()
                }
            }
            latch.await(2, TimeUnit.SECONDS)
        }
    }

    private fun disconnectInternal(reason: String) {
        val wasActive = state != "disconnected" || remote != null
        epoch++
        val oldRemote = remote
        remote = null
        val oldBinder = remoteBinder
        val oldDeath = remoteDeath
        remoteBinder = null
        remoteDeath = null
        if (oldBinder != null && oldDeath != null) {
            runCatching { oldBinder.unlinkToDeath(oldDeath, 0) }
        }
        val oldArgs = args
        val oldConnection = connection
        args = null
        connection = null
        owner = null
        state = "disconnected"
        error = reason
        if (oldArgs != null && oldConnection != null) {
            runCatching { Shizuku.unbindUserService(oldArgs, oldConnection, true) }
        }
        if (oldRemote != null) {
            Thread({ runCatching { oldRemote.destroy() } }, "FGAA local shizuku shutdown").start()
        }
        if (wasActive && reason.isNotEmpty()) {
            onDisconnectedCallback?.invoke(reason)
        }
    }

    private fun <T> call(action: (ILocalShizukuService) -> T): T {
        val token = epoch
        if (!Shizuku.pingBinder() || Shizuku.checkSelfPermission() != PackageManager.PERMISSION_GRANTED) {
            val msg = "Shizuku permission is no longer available"
            main.post { if (token == epoch) disconnectInternal(msg) }
            error(msg)
        }
        val service = checkNotNull(remote) { "Local Shizuku service is not connected" }
        return try {
            val result = action(service)
            check(token == epoch && service === remote) { "Local Shizuku service session changed" }
            result
        } catch (dead: DeadObjectException) {
            val msg = "Local Shizuku service disconnected; reconnect before continuing"
            main.post { if (token == epoch && service === remote) disconnectInternal(msg) }
            throw IllegalStateException(msg, dead)
        }
    }

    fun startCapture(preferredTier: Int): JSONObject = JSONObject(call { it.startCapture(preferredTier) })

    fun startCaptureWithSurface(
        preferredTier: Int,
        surface: Surface,
        captureWidth: Int,
        captureHeight: Int,
    ): JSONObject = JSONObject(call { it.startCaptureWithSurface(preferredTier, surface, captureWidth, captureHeight) })

    fun updateCaptureSurface(
        generation: Long,
        surface: Surface?,
        captureWidth: Int,
        captureHeight: Int,
    ): JSONObject = JSONObject(call { it.updateCaptureSurface(generation, surface, captureWidth, captureHeight) })

    fun setMirrorSurfaceAttached(
        generation: Long,
        attached: Boolean,
        surface: Surface?,
    ): JSONObject = JSONObject(call { it.setMirrorSurfaceAttached(generation, attached, surface) })

    fun stopCapture(generation: Long): JSONObject = JSONObject(call { it.stopCapture(generation) })

    fun status(): JSONObject = JSONObject(call { it.status() })

    fun frame(generation: Long, reusable: ByteArray? = null): VirtualFrame = call { service ->
        ParcelFileDescriptor.AutoCloseInputStream(service.frame(generation)).use {
            VirtualFrame.read(it, generation, reusable)
        }
    }

    /**
     * Single Binder RTT combining status snapshot + static-sequence check + conditional pipe transfer.
     * Returns `(null, status)` when the frame sequence is unchanged (zero pipe transfer).
     */
    fun frameIfChanged(
        generation: Long,
        lastSequence: Long,
        reusable: ByteArray? = null,
    ): Pair<VirtualFrame?, JSONObject> = call { service ->
        val outStatus = arrayOfNulls<String>(1)
        val pfd = service.frameIfChanged(generation, lastSequence, outStatus)
        val frame = pfd?.let { descriptor ->
            ParcelFileDescriptor.AutoCloseInputStream(descriptor).use {
                VirtualFrame.read(it, generation, reusable)
            }
        }
        val statusJson = outStatus[0]?.takeIf { it.isNotBlank() }?.let(::JSONObject)
            ?: JSONObject(service.status())
        frame to statusJson
    }

    fun touch(generation: Long, args: LocalTouchArgs): JSONObject = JSONObject(
        call { service ->
            service.touch(
                generation,
                args.method,
                args.contact,
                args.x,
                args.y,
                args.width,
                args.height,
            )
        },
    )

    fun cancelTouches(generation: Long): JSONObject = JSONObject(call { it.cancelTouches(generation) })

    fun pressKey(generation: Long, keyCode: Int): JSONObject = JSONObject(call { it.pressKey(generation, keyCode) })

    fun grantOwnOverlayPermission(): JSONObject = JSONObject(call { it.grantOwnOverlayPermission() })

    fun launchGame(packageName: String): JSONObject = JSONObject(call { it.launchGame(packageName) })

    fun setForegroundObserver(observer: ILocalShizukuForegroundObserver?, targetPackage: String) {
        call { it.setForegroundObserver(observer, targetPackage) }
    }
}
