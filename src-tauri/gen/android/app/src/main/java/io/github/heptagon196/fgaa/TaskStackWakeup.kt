package io.github.heptagon196.fgaa

import android.os.Binder
import android.os.Build
import android.os.IBinder
import android.os.IInterface
import android.os.Parcel
import android.util.Log
import java.io.Closeable
import java.lang.reflect.Proxy

/** Session-local invalidations. A signal during a query or push is consumed by the next
 * iteration even when nobody was waiting on the condition variable at the time. */
internal class ForegroundWatchRequests {
    @Volatile var revision = 0L
        private set

    @Synchronized fun invalidate() { revision++ }

    fun accepts(startRevision: Long, interactive: Boolean, locked: Boolean): Boolean =
        !interactive || locked || startRevision == revision
}

/**
 * Shizuku UserService only. The platform owns the hidden ITaskStackListener wire format.
 * We only need an invalidation, so don't decode OEM/version-specific RunningTaskInfo parcels
 * or trust the display/package in a callback. The watcher queries display 0 independently.
 */
internal object TaskStackWakeup {
    private const val DESCRIPTOR = "android.app.ITaskStackListener"

    @android.annotation.SuppressLint("BlockedPrivateApi")
    fun register(wake: () -> Unit): Closeable? {
        val listener = runCatching { Class.forName(DESCRIPTOR) }.getOrNull() ?: return null
        val stub = runCatching { Class.forName("$DESCRIPTOR\$Stub") }.getOrNull()
        val codes = listOf("onTaskStackChanged", "onTaskMovedToFront", "onTaskFocusChanged",
            "onTaskDisplayChanged", "onTaskRemoved", "onTaskMovedToBack").mapNotNull { name ->
            runCatching {
                stub?.getDeclaredField("TRANSACTION_$name")?.apply { isAccessible = true }?.getInt(null)
            }.getOrNull()
        }.toSet()
        val binder = object : Binder() {
            override fun onTransact(code: Int, data: Parcel, reply: Parcel?, flags: Int): Boolean {
                if (code !in IBinder.FIRST_CALL_TRANSACTION..IBinder.LAST_CALL_TRANSACTION) {
                    return super.onTransact(code, data, reply, flags)
                }
                data.enforceInterface(DESCRIPTOR)
                if (codes.isEmpty() || code in codes) wake()
                reply?.writeNoException()
                return true
            }
        }
        val proxy = Proxy.newProxyInstance(listener.classLoader, arrayOf(listener)) { self, method, args ->
            when (method.name) {
                "asBinder" -> binder
                "equals" -> self === args?.firstOrNull()
                "hashCode" -> System.identityHashCode(self)
                "toString" -> "FGAA task observer"
                else -> { wake(); null }
            }
        } as IInterface
        binder.attachInterface(proxy, DESCRIPTOR)
        val managers = if (Build.VERSION.SDK_INT >= 29) listOf("ActivityTaskManager", "ActivityManager")
            else listOf("ActivityManager")
        for (name in managers) {
            val subscription = runCatching {
                val service = Class.forName("android.app.$name").getDeclaredMethod("getService").invoke(null)
                    ?: return@runCatching null
                val api = Class.forName("android.app.I$name")
                val remove = api.getMethod("unregisterTaskStackListener", listener)
                api.getMethod("registerTaskStackListener", listener).invoke(service, proxy)
                Closeable { runCatching { remove.invoke(service, proxy) } }
            }.getOrNull()
            if (subscription != null) {
                Log.i("FGAA", "Task stack listener registered via $name")
                return subscription
            }
        }
        return null
    }
}
