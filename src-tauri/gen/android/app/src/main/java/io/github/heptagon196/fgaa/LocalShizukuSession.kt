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
import org.json.JSONObject
import rikka.shizuku.Shizuku
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * Manages the Shizuku UserService binder connection for [LocalShizukuService].
 * Never silently falls back to accessibility or MediaProjection on Binder death.
 */
object LocalShizukuSession {
    private val processSession = java.util.UUID.randomUUID().toString()
    private val main = Handler(Looper.getMainLooper())
    private val connectLock = Any()

    @Volatile private var epoch = 0
    @Volatile private var state = "disconnected"
    @Volatile private var error = ""
    @Volatile private var remote: ILocalShizukuService? = null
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
            .version(1)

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
                        main.post {
                            if (token == epoch) {
                                remote = service
                                state = "connected"
                                completeOnce(identity, null)
                            } else {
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

    fun stopCapture(generation: Long): JSONObject = JSONObject(call { it.stopCapture(generation) })

    fun status(): JSONObject = JSONObject(call { it.status() })

    fun frame(generation: Long): VirtualFrame = call { service ->
        ParcelFileDescriptor.AutoCloseInputStream(service.frame(generation)).use {
            VirtualFrame.read(it, generation)
        }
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

    fun grantOwnOverlayPermission(): JSONObject = JSONObject(call { it.grantOwnOverlayPermission() })
}
