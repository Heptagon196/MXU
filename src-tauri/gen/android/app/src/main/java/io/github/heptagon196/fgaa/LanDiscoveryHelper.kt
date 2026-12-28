package io.github.heptagon196.fgaa

import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Log
import androidx.annotation.RequiresApi
import java.net.Inet4Address
import java.net.InetAddress
import java.nio.charset.StandardCharsets
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * Battery-conscious Android LAN discovery helper for P4-7 FGAA <-> FGAA pairing.
 *
 * Security & battery invariants (docs/phase4/agent-web-console-and-lan-bridge.md §7.1):
 * - Broadcasts strictly anonymous metadata ONLY:
 *   `{ deviceId, deviceName, platform, port, protocolVersion, acceptingPairRequests }`.
 *   NEVER broadcasts tokens, FGO account info, region, UID, or quest state.
 * - Acquires `WifiManager.MulticastLock` ONLY for the bounded discovery/pair window
 *   ([MIN_WINDOW_MS]..[MAX_WINDOW_MS], default [DEFAULT_WINDOW_MS]) and ALWAYS releases it
 *   automatically on timer expiry or explicit [stopWindow].
 * - Gracefully degrades to system `NsdManager` alone if `CHANGE_WIFI_MULTICAST_STATE` is not
 *   granted on the host build.
 */
internal object LanDiscoveryHelper {
    private const val TAG = "FGAA-LanDiscovery"
    const val SERVICE_TYPE = "_fgaa-agent._tcp."
    const val PROTOCOL_VERSION = 1
    const val DEFAULT_WINDOW_MS = 30_000L
    const val MIN_WINDOW_MS = 5_000L
    const val MAX_WINDOW_MS = 120_000L

    private val DEVICE_ID_REGEX = Regex("^[A-Za-z0-9_-]{1,64}$")

    data class BeaconMetadata(
        val deviceId: String,
        val deviceName: String,
        val port: Int,
        val acceptingPairRequests: Boolean,
        val platform: String = "android",
        val protocolVersion: Int = PROTOCOL_VERSION,
    )

    data class DiscoveredLanPeer(
        val deviceId: String,
        val deviceName: String,
        val platform: String,
        val host: String,
        val port: Int,
        val protocolVersion: Int,
        val acceptingPairRequests: Boolean,
        val seenAtEpochMs: Long,
    ) {
        fun toJson(): JsonObject = buildJsonObject {
            put("deviceId", deviceId)
            put("deviceName", deviceName)
            put("platform", platform)
            put("host", host)
            put("port", port)
            put("protocolVersion", protocolVersion)
            put("acceptingPairRequests", acceptingPairRequests)
            put("seenAtEpochMs", seenAtEpochMs)
        }
    }

    private val lock = Any()
    private val mainHandler = Handler(Looper.getMainLooper())
    private val resolveExecutor: ExecutorService = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "fgaa-nsd-resolve").apply { isDaemon = true }
    }

    private var nsdManager: NsdManager? = null
    private var multicastLock: WifiManager.MulticastLock? = null
    private var registrationListener: NsdManager.RegistrationListener? = null
    private var discoveryListener: NsdManager.DiscoveryListener? = null
    private var registeredServiceName: String? = null
    private var windowTimeoutRunnable: Runnable? = null

    // Tracks API 34+ ServiceInfoCallbacks so they are always unregistered on stopWindow().
    private val activeServiceInfoCallbacks = mutableListOf<Any>()

    @Volatile private var windowActive: Boolean = false
    @Volatile private var advertisingActive: Boolean = false
    @Volatile private var browsingActive: Boolean = false
    @Volatile private var multicastLockHeld: Boolean = false
    @Volatile private var expiresAtEpochMs: Long = 0L
    @Volatile private var lastError: String? = null
    @Volatile private var currentBeacon: BeaconMetadata? = null

    private val discoveredPeers = ConcurrentHashMap<String, DiscoveredLanPeer>()

    fun sanitizeDeviceName(raw: String): String {
        val cleaned = raw
            .replace(Regex("[\\p{Cntrl}]"), " ")
            .trim()
            .take(64)
        return cleaned.ifEmpty { Build.MODEL?.trim()?.take(64).orEmpty().ifEmpty { "Android FGAA" } }
    }

    fun startWindow(
        context: Context,
        beacon: BeaconMetadata?,
        browsePeers: Boolean,
        durationMs: Long = DEFAULT_WINDOW_MS,
    ): JsonObject {
        val clampedDuration = durationMs.coerceIn(MIN_WINDOW_MS, MAX_WINDOW_MS)
        val validatedBeacon = beacon?.let { b ->
            require(DEVICE_ID_REGEX.matches(b.deviceId)) { "Invalid anonymous deviceId" }
            require(b.port in 1..65535) { "Invalid port: ${b.port}" }
            b.copy(
                deviceName = sanitizeDeviceName(b.deviceName),
                platform = "android",
                protocolVersion = PROTOCOL_VERSION,
            )
        }

        val appContext = context.applicationContext
        synchronized(lock) {
            stopWindowLocked()

            val manager = appContext.getSystemService(Context.NSD_SERVICE) as? NsdManager
                ?: error("Android NsdManager is unavailable")
            nsdManager = manager
            currentBeacon = validatedBeacon
            lastError = null
            windowActive = true
            expiresAtEpochMs = System.currentTimeMillis() + clampedDuration

            acquireShortMulticastLockLocked(appContext)

            if (validatedBeacon != null) {
                startAdvertisingLocked(manager, validatedBeacon)
            }
            if (browsePeers) {
                startBrowsingLocked(manager)
            }

            val timeoutTask = Runnable {
                synchronized(lock) {
                    stopWindowLocked()
                }
            }
            windowTimeoutRunnable = timeoutTask
            mainHandler.postDelayed(timeoutTask, clampedDuration)
        }

        return statusJson()
    }

    fun stopWindow(): JsonObject {
        synchronized(lock) {
            stopWindowLocked()
        }
        return statusJson()
    }

    fun statusJson(): JsonObject {
        val peersArray: JsonArray = buildJsonArray {
            discoveredPeers.values
                .sortedByDescending { it.seenAtEpochMs }
                .forEach { add(it.toJson()) }
        }
        return buildJsonObject {
            put("ok", true)
            put("active", windowActive)
            put("advertising", advertisingActive)
            put("browsing", browsingActive)
            put("multicastLockHeld", multicastLockHeld)
            put("serviceType", SERVICE_TYPE)
            put("expiresAtEpochMs", expiresAtEpochMs)
            currentBeacon?.let { b ->
                put("deviceId", b.deviceId)
                put("deviceName", b.deviceName)
                put("port", b.port)
                put("acceptingPairRequests", b.acceptingPairRequests)
            }
            lastError?.let { put("lastError", it) }
            put("peers", peersArray)
        }
    }

    private fun acquireShortMulticastLockLocked(appContext: Context) {
        val wifi = appContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager ?: return
        runCatching {
            val lockHandle = wifi.createMulticastLock("fgaa:lan-discovery").apply {
                setReferenceCounted(false)
                acquire()
            }
            multicastLock = lockHandle
            multicastLockHeld = lockHandle.isHeld
        }.onFailure { error ->
            // Expected if CHANGE_WIFI_MULTICAST_STATE is absent; NsdManager still operates via system mdnsd.
            Log.d(TAG, "MulticastLock unavailable, continuing with NsdManager only: ${error.message}")
            multicastLock = null
            multicastLockHeld = false
        }
    }

    private fun startAdvertisingLocked(manager: NsdManager, beacon: BeaconMetadata) {
        val serviceName = "fgaa-${beacon.deviceId.take(24)}"
        val serviceInfo = NsdServiceInfo().apply {
            this.serviceName = serviceName
            this.serviceType = SERVICE_TYPE
            this.port = beacon.port
            // Strictly anonymous attributes ONLY — never include tokens, account, UID, region, or quest.
            setAttribute("deviceId", beacon.deviceId)
            setAttribute("deviceName", beacon.deviceName)
            setAttribute("platform", beacon.platform)
            setAttribute("port", beacon.port.toString())
            setAttribute("protocolVersion", beacon.protocolVersion.toString())
            setAttribute("acceptingPairRequests", beacon.acceptingPairRequests.toString())
        }

        val listener = object : NsdManager.RegistrationListener {
            override fun onServiceRegistered(info: NsdServiceInfo) {
                synchronized(lock) {
                    if (registrationListener === this) {
                        registeredServiceName = info.serviceName
                        advertisingActive = true
                    }
                }
            }

            override fun onRegistrationFailed(info: NsdServiceInfo, errorCode: Int) {
                synchronized(lock) {
                    if (registrationListener === this) {
                        advertisingActive = false
                        lastError = "nsd_register_failed:$errorCode"
                    }
                }
            }

            override fun onServiceUnregistered(info: NsdServiceInfo) {
                synchronized(lock) {
                    if (registrationListener === this) {
                        advertisingActive = false
                        registeredServiceName = null
                    }
                }
            }

            override fun onUnregistrationFailed(info: NsdServiceInfo, errorCode: Int) {
                synchronized(lock) {
                    if (registrationListener === this) {
                        advertisingActive = false
                        registeredServiceName = null
                    }
                }
            }
        }

        registrationListener = listener
        runCatching {
            manager.registerService(serviceInfo, NsdManager.PROTOCOL_DNS_SD, listener)
        }.onFailure { error ->
            registrationListener = null
            advertisingActive = false
            lastError = "nsd_register_error:${error.javaClass.simpleName}"
            Log.w(TAG, "Failed to register NSD service", error)
        }
    }

    private fun startBrowsingLocked(manager: NsdManager) {
        val listener = object : NsdManager.DiscoveryListener {
            override fun onDiscoveryStarted(regType: String) {
                synchronized(lock) {
                    if (discoveryListener === this) {
                        browsingActive = true
                    }
                }
            }

            override fun onServiceFound(serviceInfo: NsdServiceInfo) {
                if (!serviceInfo.serviceType.contains("_fgaa-agent._tcp")) return
                val ownName = synchronized(lock) { registeredServiceName }
                if (ownName != null && serviceInfo.serviceName == ownName) return
                resolveDiscoveredService(manager, serviceInfo)
            }

            override fun onServiceLost(serviceInfo: NsdServiceInfo) {
                val name = serviceInfo.serviceName ?: return
                discoveredPeers.entries.removeIf { (_, peer) ->
                    "fgaa-${peer.deviceId.take(24)}" == name || peer.deviceName == name
                }
            }

            override fun onDiscoveryStopped(serviceType: String) {
                synchronized(lock) {
                    if (discoveryListener === this) {
                        browsingActive = false
                    }
                }
            }

            override fun onStartDiscoveryFailed(serviceType: String, errorCode: Int) {
                synchronized(lock) {
                    if (discoveryListener === this) {
                        browsingActive = false
                        lastError = "nsd_discovery_start_failed:$errorCode"
                    }
                }
            }

            override fun onStopDiscoveryFailed(serviceType: String, errorCode: Int) {
                synchronized(lock) {
                    if (discoveryListener === this) {
                        browsingActive = false
                    }
                }
            }
        }

        discoveryListener = listener
        runCatching {
            manager.discoverServices(SERVICE_TYPE, NsdManager.PROTOCOL_DNS_SD, listener)
        }.onFailure { error ->
            discoveryListener = null
            browsingActive = false
            lastError = "nsd_discovery_error:${error.javaClass.simpleName}"
            Log.w(TAG, "Failed to start NSD discovery", error)
        }
    }

    @RequiresApi(34)
    private object Api34NsdResolver {
        fun register(
            manager: NsdManager,
            serviceInfo: NsdServiceInfo,
            executor: ExecutorService,
            onUpdated: (NsdServiceInfo) -> Unit,
        ): Any {
            val callback = object : NsdManager.ServiceInfoCallback {
                override fun onServiceInfoCallbackRegistrationFailed(errorCode: Int) {
                    Log.d(TAG, "ServiceInfoCallback registration failed: $errorCode")
                }

                override fun onServiceUpdated(updated: NsdServiceInfo) {
                    onUpdated(updated)
                }

                override fun onServiceLost() {
                    // Handled by DiscoveryListener.onServiceLost
                }

                override fun onServiceInfoCallbackUnregistered() {
                    // Cleanup complete
                }
            }
            manager.registerServiceInfoCallback(serviceInfo, executor, callback)
            return callback
        }

        fun unregister(manager: NsdManager, callback: Any) {
            manager.unregisterServiceInfoCallback(callback as NsdManager.ServiceInfoCallback)
        }

        fun hostAddresses(info: NsdServiceInfo): List<InetAddress> = info.hostAddresses
    }

    private fun resolveDiscoveredService(manager: NsdManager, serviceInfo: NsdServiceInfo) {
        if (Build.VERSION.SDK_INT >= 34) {
            synchronized(lock) {
                if (!windowActive) return
            }
            runCatching {
                val handle = Api34NsdResolver.register(
                    manager = manager,
                    serviceInfo = serviceInfo,
                    executor = resolveExecutor,
                    onUpdated = ::recordResolvedService,
                )
                synchronized(lock) {
                    if (windowActive) {
                        activeServiceInfoCallbacks.add(handle)
                    } else {
                        runCatching { Api34NsdResolver.unregister(manager, handle) }
                    }
                }
            }.onFailure { error ->
                Log.d(TAG, "registerServiceInfoCallback failed: ${error.message}")
            }
        } else {
            @Suppress("DEPRECATION")
            val resolveListener = object : NsdManager.ResolveListener {
                override fun onResolveFailed(info: NsdServiceInfo, errorCode: Int) {
                    Log.d(TAG, "NSD resolve failed (${info.serviceName}): $errorCode")
                }

                override fun onServiceResolved(resolved: NsdServiceInfo) {
                    recordResolvedService(resolved)
                }
            }
            @Suppress("DEPRECATION")
            runCatching {
                manager.resolveService(serviceInfo, resolveListener)
            }.onFailure { error ->
                Log.d(TAG, "NSD resolveService failed: ${error.message}")
            }
        }
    }

    private fun recordResolvedService(info: NsdServiceInfo) {
        val attrs = info.attributes.orEmpty()
        fun attr(key: String): String? =
            attrs[key]?.let { bytes -> String(bytes, StandardCharsets.UTF_8).trim() }?.takeIf { it.isNotEmpty() }

        val deviceId = attr("deviceId")?.takeIf { DEVICE_ID_REGEX.matches(it) } ?: return
        val ownDeviceId = currentBeacon?.deviceId
        if (ownDeviceId != null && ownDeviceId == deviceId) return

        val hostAddress = resolvePreferredHost(info) ?: return
        val resolvedPort = info.port.takeIf { it in 1..65535 }
            ?: attr("port")?.toIntOrNull()?.takeIf { it in 1..65535 }
            ?: return
        val deviceName = sanitizeDeviceName(attr("deviceName") ?: info.serviceName ?: deviceId)
        val platform = attr("platform")?.lowercase()?.takeIf { it in setOf("android", "windows", "macos", "linux") }
            ?: "unknown"
        val protocolVersion = attr("protocolVersion")?.toIntOrNull() ?: PROTOCOL_VERSION
        val acceptingPair = attr("acceptingPairRequests")?.equals("true", ignoreCase = true) == true

        discoveredPeers[deviceId] = DiscoveredLanPeer(
            deviceId = deviceId,
            deviceName = deviceName,
            platform = platform,
            host = hostAddress,
            port = resolvedPort,
            protocolVersion = protocolVersion,
            acceptingPairRequests = acceptingPair,
            seenAtEpochMs = System.currentTimeMillis(),
        )
    }

    private fun resolvePreferredHost(info: NsdServiceInfo): String? {
        val addresses: List<InetAddress> = if (Build.VERSION.SDK_INT >= 34) {
            Api34NsdResolver.hostAddresses(info)
        } else {
            @Suppress("DEPRECATION")
            listOfNotNull(info.host)
        }
        val preferred = addresses.firstOrNull { it is Inet4Address && !it.isLoopbackAddress }
            ?: addresses.firstOrNull { !it.isLoopbackAddress }
            ?: return null
        return preferred.hostAddress?.substringBefore('%')
    }

    private fun stopWindowLocked() {
        windowTimeoutRunnable?.let { mainHandler.removeCallbacks(it) }
        windowTimeoutRunnable = null

        val manager = nsdManager
        if (manager != null) {
            if (Build.VERSION.SDK_INT >= 34 && activeServiceInfoCallbacks.isNotEmpty()) {
                for (cb in activeServiceInfoCallbacks) {
                    runCatching {
                        Api34NsdResolver.unregister(manager, cb)
                    }
                }
            }
            activeServiceInfoCallbacks.clear()

            discoveryListener?.let { listener ->
                runCatching { manager.stopServiceDiscovery(listener) }
            }
            registrationListener?.let { listener ->
                runCatching { manager.unregisterService(listener) }
            }
        } else {
            activeServiceInfoCallbacks.clear()
        }

        discoveryListener = null
        registrationListener = null
        registeredServiceName = null
        advertisingActive = false
        browsingActive = false
        windowActive = false
        expiresAtEpochMs = 0L

        multicastLock?.let { lockHandle ->
            runCatching {
                if (lockHandle.isHeld) {
                    lockHandle.release()
                }
            }
        }
        multicastLock = null
        multicastLockHeld = false
    }
}
