package io.github.heptagon196.fgaa

import android.app.Activity
import android.content.Context
import android.os.Handler
import android.os.Looper
import android.view.View
import android.webkit.WebView
import java.lang.ref.WeakReference
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * Pure JVM-testable scheduler for proactive battle-mode gentle memory trimming (Item 1).
 *
 * When an automated native battle task is running AND (`MainActivity` is stopped/backgrounded OR
 * `ScreensaverRuntime` black-screen is active) continuously for [trimDelayMs] (default `20_000 ms`),
 * fires ONE idempotent gentle trim per background/screensaver stretch:
 * 1. Rust idle Chaldea cache eviction (`RawLookupCache`, `AI_PLANNER_DATASET_CACHE`, `INDEX_STORE`,
 *    `CORE_SECTION_BYTES_STORE`)
 * 2. `AvatarVisionService.evictNonBattlePartitions()` (NEVER evicting active battle SHViT-S1 ONNX)
 * 3. `WebView.clearCache(false)` (RAM-only cache)
 *
 * Any return to foreground (with screensaver inactive) or battle stop cancels the pending timer
 * immediately and resets stretch idempotency so the next stretch can trim cleanly.
 */
internal class BattleMemoryTrimScheduler(
    private val trimDelayMs: Long = DEFAULT_TRIM_DELAY_MS,
    private val scheduleDelayed: (delayMs: Long, action: Runnable) -> Unit,
    private val cancelScheduled: (action: Runnable) -> Unit,
    private val onTriggerProactiveTrim: () -> Unit,
) {
    init {
        require(trimDelayMs >= 0L) { "trimDelayMs must be non-negative" }
    }

    private val lock = Any()
    private var destroyed = false
    private var battleRunning = false
    private var activityInBackground = false
    private var screensaverActive = false
    private var trimmedInCurrentStretch = false
    private var pendingTrim: Runnable? = null

    val hasPendingTrim: Boolean
        get() = synchronized(lock) { pendingTrim != null }

    val hasTrimmedInCurrentStretch: Boolean
        get() = synchronized(lock) { trimmedInCurrentStretch }

    fun updateState(
        battleRunning: Boolean = this.battleRunning,
        activityInBackground: Boolean = this.activityInBackground,
        screensaverActive: Boolean = this.screensaverActive,
    ) {
        synchronized(lock) {
            if (destroyed) return
            this.battleRunning = battleRunning
            this.activityInBackground = activityInBackground
            this.screensaverActive = screensaverActive
            reconcileLocked()
        }
    }

    fun onDestroy() {
        synchronized(lock) {
            destroyed = true
            cancelPendingLocked()
        }
    }

    private fun isEligibleLocked(): Boolean =
        !destroyed && battleRunning && (activityInBackground || screensaverActive)

    private fun reconcileLocked() {
        if (!isEligibleLocked()) {
            cancelPendingLocked()
            trimmedInCurrentStretch = false
            return
        }
        if (trimmedInCurrentStretch || pendingTrim != null) return
        val task = object : Runnable {
            override fun run() {
                val shouldRun = synchronized(lock) {
                    if (pendingTrim !== this) return@synchronized false
                    pendingTrim = null
                    if (!isEligibleLocked() || trimmedInCurrentStretch) {
                        return@synchronized false
                    }
                    trimmedInCurrentStretch = true
                    true
                }
                if (shouldRun) {
                    onTriggerProactiveTrim()
                }
            }
        }
        pendingTrim = task
        scheduleDelayed(trimDelayMs, task)
    }

    private fun cancelPendingLocked() {
        val pending = pendingTrim ?: return
        pendingTrim = null
        cancelScheduled(pending)
    }

    companion object {
        const val DEFAULT_TRIM_DELAY_MS = 20_000L
    }
}

/** Reclaim mode used by [WebViewReclaimScheduler] during long unattended Android farming (Item 6). */
enum class WebViewReclaimMode(val wireName: String) {
    NONE("none"),
    BACKGROUND_FINISH("background_finish"),
    SCREENSAVER_BLANK("screensaver_blank"),
}

/** Action chosen when Android Chromium terminates WebView's sandboxed renderer process. */
internal enum class RenderProcessGoneAction {
    /**
     * Finish `MainActivity` cleanly (same lifecycle path as Case A `background_finish`), preserving
     * active background/foreground battle services & overlay instead of letting Chromium SIGTRAP the app.
     */
    FINISH_ACTIVITY_PRESERVE_SERVICES,
    /** Recreate foreground `MainActivity` with a fresh WebView when no background service owns the lifecycle. */
    RECREATE_ACTIVITY,
}

/** Pure JVM-testable policy for handling `WebViewClient.onRenderProcessGone` on low-RAM Android devices. */
internal object RenderProcessGonePolicy {
    fun decide(
        activityInBackground: Boolean,
        battleRunning: Boolean,
        hasForegroundServiceAlive: Boolean,
    ): RenderProcessGoneAction =
        if (activityInBackground || battleRunning || hasForegroundServiceAlive) {
            RenderProcessGoneAction.FINISH_ACTIVITY_PRESERVE_SERVICES
        } else {
            RenderProcessGoneAction.RECREATE_ACTIVITY
        }
}

/** Snapshot of Item 6 WebView reclaim settings, active guard, and runtime status. */
data class WebViewReclaimStatus(
    val enabled: Boolean,
    val blocked: Boolean,
    val reason: String,
    val reclaimed: Boolean,
    val mode: WebViewReclaimMode,
    val reclaimCount: Int,
    val restoredFromReclaim: Boolean,
    val delayMs: Long,
) {
    fun toJson(): JsonObject = buildJsonObject {
        put("enabled", enabled)
        put("blocked", blocked)
        put("reason", reason)
        put("reclaimed", reclaimed)
        put("mode", mode.wireName)
        put("reclaimCount", reclaimCount)
        put("restoredFromReclaim", restoredFromReclaim)
        put("delayMs", delayMs)
    }

    fun toJsonString(): String = toJson().toString()
}

/** Live safety-guard inputs polled when arming and before firing [WebViewReclaimScheduler]. */
internal data class WebViewReclaimEnvironment(
    val battleRunning: Boolean,
    val activityAttached: Boolean,
    val activityInBackground: Boolean,
    val screensaverActive: Boolean,
    val hasForegroundServiceAlive: Boolean,
    val detecting: Boolean,
    val workbenchOpen: Boolean,
    val previewOrRecordingActive: Boolean,
)

/**
 * Pure JVM-testable scheduler for long-farming Android WebView reclaim & seamless rebuild (Item 6).
 *
 * Supports two verified safe mechanisms on Tauri 2.9.5 / Wry 0.53.5 / Tao 0.34.5:
 * - **Case A ([WebViewReclaimMode.BACKGROUND_FINISH])**: When `MainActivity` is stopped in background
 *   while a native battle runs and a foreground service keeps the process alive, notify Rust
 *   (`notifyWebViewLifecycle(false, true)`) and call `MainActivity.finish()` (NOT `finishAndRemoveTask`),
 *   then detach + `WebView.destroy()` after `super.onDestroy()`. Rebuilds seamlessly via fresh
 *   `MainActivity.onCreate()` when user returns via launcher, notification, Recents, or overlay.
 * - **Case B ([WebViewReclaimMode.SCREENSAVER_BLANK])**: When Independent Display black-screen
 *   screensaver is active (`MainActivity` stays foreground), save the current URL, notify Rust
 *   (`notifyWebViewLifecycle(false, true)`), navigate `RustWebView` to `about:blank` + clear history
 *   + clear RAM cache + pause + hide. Immediately restores visibility + resume + `loadUrl(savedUrl)`
 *   on screensaver wake (or defers reload until next `onActivityForeground()` if screensaver exited
 *   because the user switched away from FGAA).
 *
 * Strict safety guards prevent reclaim whenever disabled, frontend reports dirty editor / active AI
 * streaming, preview or recording is active, detection is running, or overlay workbench is open.
 */
internal class WebViewReclaimScheduler(
    private val reclaimDelayMs: Long = DEFAULT_RECLAIM_DELAY_MS,
    private val scheduleDelayed: (delayMs: Long, action: Runnable) -> Unit,
    private val cancelScheduled: (action: Runnable) -> Unit,
    private val readEnvironment: () -> WebViewReclaimEnvironment,
    private val executeBackgroundFinishReclaim: (reclaimCount: Int) -> Boolean,
    private val executeScreensaverBlankReclaim: (reclaimCount: Int) -> String?,
    private val executeScreensaverRestore: (restoreUrl: String, reclaimCount: Int) -> Unit,
) {
    init {
        require(reclaimDelayMs >= 0L) { "reclaimDelayMs must be non-negative" }
    }

    private val lock = Any()
    private var enabled: Boolean = true
    private var frontendBlocked: Boolean = false
    private var blockReason: String = ""
    private var reclaimed: Boolean = false
    private var mode: WebViewReclaimMode = WebViewReclaimMode.NONE
    private var reclaimCount: Int = 0
    private var restoredFromReclaim: Boolean = false
    private var savedScreensaverUrl: String? = null
    private var pendingForegroundRestoreUrl: String? = null
    private var pendingReclaim: Runnable? = null

    val hasPendingReclaim: Boolean
        get() = synchronized(lock) { pendingReclaim != null }

    val isScreensaverBlankReclaimed: Boolean
        get() = synchronized(lock) {
            (reclaimed && mode == WebViewReclaimMode.SCREENSAVER_BLANK) ||
                pendingForegroundRestoreUrl != null
        }

    fun status(): WebViewReclaimStatus = synchronized(lock) {
        WebViewReclaimStatus(
            enabled = enabled,
            blocked = frontendBlocked,
            reason = blockReason,
            reclaimed = reclaimed,
            mode = mode,
            reclaimCount = reclaimCount,
            restoredFromReclaim = restoredFromReclaim,
            delayMs = reclaimDelayMs,
        )
    }

    fun setEnabled(value: Boolean): WebViewReclaimStatus {
        synchronized(lock) {
            enabled = value
            if (!value) {
                cancelPendingLocked()
            } else {
                reconcileLocked()
            }
            return statusLocked()
        }
    }

    fun setFrontendBlocked(blocked: Boolean, reason: String?): WebViewReclaimStatus {
        synchronized(lock) {
            frontendBlocked = blocked
            blockReason = if (blocked) reason?.trim().orEmpty() else ""
            if (blocked) {
                cancelPendingLocked()
            } else {
                reconcileLocked()
            }
            return statusLocked()
        }
    }

    fun onActivityCreated(): Boolean {
        return synchronized(lock) {
            cancelPendingLocked()
            savedScreensaverUrl = null
            pendingForegroundRestoreUrl = null
            val wasBackgroundReclaimed = reclaimed && mode == WebViewReclaimMode.BACKGROUND_FINISH
            if (wasBackgroundReclaimed) {
                reclaimed = false
                mode = WebViewReclaimMode.NONE
                restoredFromReclaim = true
            }
            wasBackgroundReclaimed
        }
    }

    fun onActivityForeground() {
        var restoreUrl: String? = null
        var count = 0
        synchronized(lock) {
            cancelPendingLocked()
            val pending = pendingForegroundRestoreUrl
            if (pending != null) {
                pendingForegroundRestoreUrl = null
                savedScreensaverUrl = null
                reclaimed = false
                mode = WebViewReclaimMode.NONE
                restoredFromReclaim = true
                restoreUrl = pending
                count = reclaimCount
            } else if (reclaimed && mode == WebViewReclaimMode.SCREENSAVER_BLANK) {
                val env = readEnvironment()
                if (!env.screensaverActive) {
                    val url = savedScreensaverUrl ?: DEFAULT_TAURI_URL
                    savedScreensaverUrl = null
                    reclaimed = false
                    mode = WebViewReclaimMode.NONE
                    restoredFromReclaim = true
                    restoreUrl = url
                    count = reclaimCount
                }
            } else {
                reconcileLocked()
            }
        }
        restoreUrl?.let { executeScreensaverRestore(it, count) }
    }

    fun onScreensaverChanged(
        active: Boolean,
        reason: ScreensaverExitReason = ScreensaverExitReason.NONE,
    ) {
        var restoreUrl: String? = null
        var count = 0
        synchronized(lock) {
            if (!active && reclaimed && mode == WebViewReclaimMode.SCREENSAVER_BLANK) {
                val url = savedScreensaverUrl ?: DEFAULT_TAURI_URL
                savedScreensaverUrl = null
                reclaimed = false
                mode = WebViewReclaimMode.NONE
                if (reason == ScreensaverExitReason.ACTIVITY_DESTROYED) {
                    // Activity is tearing down; skip restore completely.
                    pendingForegroundRestoreUrl = null
                } else {
                    val env = readEnvironment()
                    val leavingForeground = !env.activityAttached ||
                        env.activityInBackground ||
                        reason == ScreensaverExitReason.ACTIVITY_PAUSED ||
                        reason == ScreensaverExitReason.APP_SWITCHED
                    if (leavingForeground) {
                        // Screensaver ended because user pressed Home or switched away from FGAA
                        // (onPause fires BEFORE onStop): defer URL reload until next onActivityForeground()
                        // so we never reload WebView into the background.
                        pendingForegroundRestoreUrl = url
                    } else {
                        restoredFromReclaim = true
                        restoreUrl = url
                        count = reclaimCount
                    }
                }
            }
            reconcileLocked()
        }
        restoreUrl?.let { executeScreensaverRestore(it, count) }
    }

    fun onActivityDestroyed() {
        synchronized(lock) {
            cancelPendingLocked()
            savedScreensaverUrl = null
            pendingForegroundRestoreUrl = null
            if (reclaimed && mode == WebViewReclaimMode.SCREENSAVER_BLANK) {
                reclaimed = false
                mode = WebViewReclaimMode.NONE
            }
        }
    }

    /**
     * Records a renderer-process termination handled via [RenderProcessGoneAction.FINISH_ACTIVITY_PRESERVE_SERVICES]
     * so the next `MainActivity.onCreate()` logs a seamless restore from background finish.
     */
    fun onRenderProcessGoneFinishedActivity() {
        synchronized(lock) {
            cancelPendingLocked()
            savedScreensaverUrl = null
            pendingForegroundRestoreUrl = null
            reclaimed = true
            mode = WebViewReclaimMode.BACKGROUND_FINISH
            reclaimCount++
            restoredFromReclaim = false
        }
    }

    fun reconcile() {
        synchronized(lock) {
            reconcileLocked()
        }
    }

    private fun statusLocked(): WebViewReclaimStatus = WebViewReclaimStatus(
        enabled = enabled,
        blocked = frontendBlocked,
        reason = blockReason,
        reclaimed = reclaimed,
        mode = mode,
        reclaimCount = reclaimCount,
        restoredFromReclaim = restoredFromReclaim,
        delayMs = reclaimDelayMs,
    )

    private fun evaluateTargetModeLocked(env: WebViewReclaimEnvironment): WebViewReclaimMode {
        if (!enabled || frontendBlocked || reclaimed || pendingForegroundRestoreUrl != null) {
            return WebViewReclaimMode.NONE
        }
        if (!env.battleRunning || !env.activityAttached) {
            return WebViewReclaimMode.NONE
        }
        if (env.detecting || env.workbenchOpen || env.previewOrRecordingActive) {
            return WebViewReclaimMode.NONE
        }
        return when {
            env.screensaverActive && !env.activityInBackground -> WebViewReclaimMode.SCREENSAVER_BLANK
            env.activityInBackground && !env.screensaverActive && env.hasForegroundServiceAlive ->
                WebViewReclaimMode.BACKGROUND_FINISH
            else -> WebViewReclaimMode.NONE
        }
    }

    private fun reconcileLocked() {
        val targetMode = evaluateTargetModeLocked(readEnvironment())
        if (targetMode == WebViewReclaimMode.NONE) {
            cancelPendingLocked()
            return
        }
        if (pendingReclaim != null) return
        val task = object : Runnable {
            override fun run() {
                val (fireMode, nextCount) = synchronized(lock) {
                    if (pendingReclaim !== this) return@synchronized (WebViewReclaimMode.NONE to 0)
                    pendingReclaim = null
                    val liveMode = evaluateTargetModeLocked(readEnvironment())
                    if (liveMode == WebViewReclaimMode.NONE) {
                        return@synchronized (WebViewReclaimMode.NONE to 0)
                    }
                    liveMode to (reclaimCount + 1)
                }
                when (fireMode) {
                    WebViewReclaimMode.BACKGROUND_FINISH -> {
                        val succeeded = runCatching { executeBackgroundFinishReclaim(nextCount) }.getOrDefault(false)
                        if (succeeded) {
                            synchronized(lock) {
                                reclaimed = true
                                mode = WebViewReclaimMode.BACKGROUND_FINISH
                                reclaimCount = nextCount
                                restoredFromReclaim = false
                            }
                        }
                    }
                    WebViewReclaimMode.SCREENSAVER_BLANK -> {
                        val savedUrl = runCatching { executeScreensaverBlankReclaim(nextCount) }.getOrNull()
                        if (savedUrl != null) {
                            synchronized(lock) {
                                reclaimed = true
                                mode = WebViewReclaimMode.SCREENSAVER_BLANK
                                reclaimCount = nextCount
                                restoredFromReclaim = false
                                savedScreensaverUrl = savedUrl
                            }
                        }
                    }
                    WebViewReclaimMode.NONE -> Unit
                }
            }
        }
        pendingReclaim = task
        scheduleDelayed(reclaimDelayMs, task)
    }

    private fun cancelPendingLocked() {
        val pending = pendingReclaim ?: return
        pendingReclaim = null
        cancelScheduled(pending)
    }

    companion object {
        const val DEFAULT_RECLAIM_DELAY_MS = 60_000L
        const val DEFAULT_TAURI_URL = "http://tauri.localhost/"
        const val SYSPROP_RECLAIM_ON_LONG_RUN = "fgaa.webview.reclaimOnLongRun"
        const val SYSPROP_RECLAIM_DELAY_MS = "fgaa.webview.reclaimDelayMs"

        internal fun resolveEnabledSetting(
            persistedEnabled: Boolean,
            sysPropValue: String?,
        ): Boolean {
            val trimmed = sysPropValue?.trim().orEmpty()
            return when {
                trimmed.equals("false", ignoreCase = true) || trimmed == "0" -> false
                trimmed.equals("true", ignoreCase = true) || trimmed == "1" -> true
                else -> persistedEnabled
            }
        }

        internal fun resolveDelayMs(sysPropValue: String?): Long {
            val parsed = sysPropValue?.trim()?.toLongOrNull() ?: return DEFAULT_RECLAIM_DELAY_MS
            return parsed.coerceIn(5_000L, 600_000L)
        }
    }
}

/** Result of executing one proactive battle memory trim pass (Item 1 + P2-7). */
internal data class ProactiveBattleTrimOutcome(
    val rustEvicted: Boolean,
    val nonBattleVisionEvicted: Int,
    val idleVisionEvicted: Int,
    val ocrEvicted: Int,
    val heapPurged: Boolean,
) {
    fun summaryLog(): String = buildString {
        append("ProactiveBattleMemoryTrim rustEvicted=").append(rustEvicted)
        append(" nonBattleVisionEvicted=").append(nonBattleVisionEvicted)
        if (idleVisionEvicted > 0) {
            append(" idleVisionEvicted=").append(idleVisionEvicted)
        }
        append(" ocrEvicted=").append(ocrEvicted)
        append(" heapPurged=").append(heapPurged)
    }
}

/**
 * Pure JVM-testable execution sequence for `ProactiveBattleMemoryTrim`:
 * 1. Rust idle Chaldea cache trim
 * 2. `AvatarVisionService.evictNonBattlePartitions()` while battle is running, or
 *    `AvatarVisionService.evictIdleSharedCache()` when idle
 * 3. `io.github.fgaa.host.MaaOcrService.evictIdleOcrRuntime()` (reflective no-op if absent)
 * 4. Optional `WebView.clearCache(false)` (RAM-only)
 * 5. `NativeFgaBridge.purgeNativeHeap()` (`mallopt(M_PURGE_ALL)`) so Scudo returns freed dirty pages
 */
internal object ProactiveBattleTrimExecutor {
    fun run(
        isTaskRunning: () -> Boolean,
        trimRust: () -> Boolean,
        evictNonBattleVision: () -> Int,
        evictIdleVision: () -> Int,
        evictIdleOcr: () -> Int,
        clearWebViewRamCache: (() -> Unit)?,
        purgeNativeHeap: () -> Boolean,
    ): ProactiveBattleTrimOutcome {
        val rustEvicted = runCatching { trimRust() }.getOrDefault(false)
        val nonBattleVisionEvicted: Int
        val idleVisionEvicted: Int
        if (runCatching { isTaskRunning() }.getOrDefault(true)) {
            nonBattleVisionEvicted = runCatching { evictNonBattleVision() }.getOrDefault(0)
            idleVisionEvicted = 0
        } else {
            nonBattleVisionEvicted = 0
            idleVisionEvicted = runCatching { evictIdleVision() }.getOrDefault(0)
        }
        val ocrEvicted = runCatching { evictIdleOcr() }.getOrDefault(0)
        clearWebViewRamCache?.let { clearCache ->
            runCatching { clearCache() }
        }
        val heapPurged = runCatching { purgeNativeHeap() }.getOrDefault(false)
        return ProactiveBattleTrimOutcome(
            rustEvicted = rustEvicted,
            nonBattleVisionEvicted = nonBattleVisionEvicted,
            idleVisionEvicted = idleVisionEvicted,
            ocrEvicted = ocrEvicted,
            heapPurged = heapPurged,
        )
    }

    /**
     * Reflectively invokes `io.github.fgaa.host.MaaOcrService.evictIdleOcrRuntime()`.
     * Supports both `@JvmStatic` static methods and Kotlin `Companion` instance methods; returns `0`
     * cleanly if the class or method is absent.
     */
    fun invokeReflectiveStaticInt(
        className: String,
        methodName: String,
        classLoader: ClassLoader? = ProactiveBattleTrimExecutor::class.java.classLoader,
    ): Int = try {
        val targetClass = if (classLoader != null) {
            Class.forName(className, false, classLoader)
        } else {
            Class.forName(className)
        }
        val staticResult = try {
            val staticMethod = targetClass.getMethod(methodName)
            coerceEvictCount(staticMethod.invoke(null))
        } catch (_: NoSuchMethodException) {
            null
        }
        if (staticResult != null) {
            staticResult
        } else {
            val companion = targetClass.getField("Companion").get(null)
            val companionMethod = companion.javaClass.getMethod(methodName)
            coerceEvictCount(companionMethod.invoke(companion))
        }
    } catch (_: NoSuchMethodException) {
        0
    } catch (_: NoSuchFieldException) {
        0
    } catch (_: ClassNotFoundException) {
        0
    } catch (_: LinkageError) {
        0
    } catch (_: Throwable) {
        0
    }

    private fun coerceEvictCount(value: Any?): Int = when (value) {
        is Int -> value
        is Number -> value.toInt()
        is Boolean -> if (value) 1 else 0
        else -> 0
    }
}

/**
 * Process-wide Android coordinator binding [BattleMemoryTrimScheduler] (Item 1) and
 * [WebViewReclaimScheduler] (Item 6) to [MainActivity], [ScreensaverRuntime], [NativeFgaBridge],
 * capture preview/recording guards, and [AndroidRuntimePlugin].
 */
internal object BattleMemoryLifecycleRuntime {
    private const val PREFS_NAME = "fgaa-runtime-memory"
    private const val KEY_RECLAIM_ENABLED = "reclaimWebViewDuringLongFarming"

    private val mainHandler = Handler(Looper.getMainLooper())
    @Volatile private var appContext: Context? = null
    @Volatile private var hostActivityRef: WeakReference<Activity>? = null
    @Volatile private var hostWebViewRef: WeakReference<WebView>? = null
    @Volatile private var lastKnownAppUrl: String = WebViewReclaimScheduler.DEFAULT_TAURI_URL
    @Volatile private var activityInBackground: Boolean = false
    @Volatile private var screensaverActive: Boolean = false
    @Volatile private var battleRunning: Boolean = false
    @Volatile private var prefsLoaded: Boolean = false
    @Volatile private var suppressNextScreensaverWakeJs: Boolean = false

    private fun currentHostActivity(): Activity? = hostActivityRef?.get()
    private fun currentHostWebView(): WebView? = hostWebViewRef?.get()

    private val trimScheduler = BattleMemoryTrimScheduler(
        trimDelayMs = BattleMemoryTrimScheduler.DEFAULT_TRIM_DELAY_MS,
        scheduleDelayed = { delayMs, action -> mainHandler.postDelayed(action, delayMs) },
        cancelScheduled = { action -> mainHandler.removeCallbacks(action) },
        onTriggerProactiveTrim = {
            FgaaLog.i("Proactive battle memory trim triggered (bg=$activityInBackground screensaver=$screensaverActive)")
            NativeFgaBridge.onProactiveBattleMemoryTrim(
                onClearWebViewRamCache = {
                    mainHandler.post {
                        runCatching { currentHostWebView()?.clearCache(false) }
                    }
                },
            )
        },
    )

    private val reclaimScheduler = WebViewReclaimScheduler(
        reclaimDelayMs = WebViewReclaimScheduler.resolveDelayMs(
            System.getProperty(WebViewReclaimScheduler.SYSPROP_RECLAIM_DELAY_MS),
        ),
        scheduleDelayed = { delayMs, action -> mainHandler.postDelayed(action, delayMs) },
        cancelScheduled = { action -> mainHandler.removeCallbacks(action) },
        readEnvironment = ::snapshotEnvironment,
        executeBackgroundFinishReclaim = ::performBackgroundFinishReclaim,
        executeScreensaverBlankReclaim = ::performScreensaverBlankReclaim,
        executeScreensaverRestore = ::performScreensaverRestore,
    )

    val isScreensaverBlankReclaimed: Boolean
        get() = reclaimScheduler.isScreensaverBlankReclaimed

    fun shouldDispatchScreensaverWakeJs(currentUrl: String?): Boolean {
        if (suppressNextScreensaverWakeJs) {
            suppressNextScreensaverWakeJs = false
            return false
        }
        if (reclaimScheduler.isScreensaverBlankReclaimed) return false
        val url = currentUrl?.trim().orEmpty()
        return url.isNotEmpty() && !url.equals("about:blank", ignoreCase = true)
    }

    fun ensureInitialized(context: Context) {
        val ctx = context.applicationContext
        appContext = ctx
        if (!prefsLoaded) {
            prefsLoaded = true
            val persisted = runCatching {
                ctx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                    .getBoolean(KEY_RECLAIM_ENABLED, true)
            }.getOrDefault(true)
            val effective = WebViewReclaimScheduler.resolveEnabledSetting(
                persistedEnabled = persisted,
                sysPropValue = System.getProperty(WebViewReclaimScheduler.SYSPROP_RECLAIM_ON_LONG_RUN),
            )
            reclaimScheduler.setEnabled(effective)
        }
    }

    fun onActivityCreated(activity: Activity) {
        ensureInitialized(activity)
        hostActivityRef = WeakReference(activity)
        activityInBackground = false
        val restored = reclaimScheduler.onActivityCreated()
        if (restored) {
            val status = reclaimScheduler.status()
            FgaaLog.i("WebView restored (mode=background_finish, reclaimCount=${status.reclaimCount})")
        }
        syncSchedulers()
    }

    fun onWebViewAttached(webView: WebView) {
        hostWebViewRef = WeakReference(webView)
        captureValidUrl(webView.url)
    }

    fun onActivityForeground(activity: Activity) {
        if (currentHostActivity() !== activity) hostActivityRef = WeakReference(activity)
        activityInBackground = false
        captureValidUrl(currentHostWebView()?.url)
        reclaimScheduler.onActivityForeground()
        syncSchedulers()
    }

    fun onActivityStopped(activity: Activity, isChangingConfigurations: Boolean, isFinishing: Boolean) {
        if (currentHostActivity() !== activity) return
        if (isChangingConfigurations || isFinishing) {
            activityInBackground = false
        } else {
            captureValidUrl(currentHostWebView()?.url)
            activityInBackground = true
        }
        syncSchedulers()
    }

    fun onActivityDestroyed(activity: Activity, webView: WebView? = null) {
        val currentActivity = currentHostActivity()
        if (webView != null && (currentHostWebView() === webView || currentHostWebView() == null)) {
            hostWebViewRef = null
        }
        if (currentActivity === activity || currentActivity == null) {
            hostActivityRef = null
            hostWebViewRef = null
            activityInBackground = false
            reclaimScheduler.onActivityDestroyed()
            syncSchedulers()
        }
    }

    /**
     * Handles `WebViewClient.onRenderProcessGone` (e.g. `lmkd` killing `sandboxed_process0` on a
     * 4 GB device while FGO is foreground) so Chromium NEVER triggers `SIGTRAP` and kills active
     * battle foreground services. Always returns `true`.
     */
    fun onRenderProcessGone(
        activity: Activity,
        webView: WebView,
        didCrash: Boolean,
        rendererPriorityAtExit: Int,
    ): Boolean {
        val env = snapshotEnvironment()
        val action = RenderProcessGonePolicy.decide(
            activityInBackground = env.activityInBackground,
            battleRunning = env.battleRunning,
            hasForegroundServiceAlive = env.hasForegroundServiceAlive,
        )
        FgaaLog.i(
            "WebView render process gone didCrash=$didCrash priority=$rendererPriorityAtExit action=${action.name} bg=${env.activityInBackground} battle=${env.battleRunning} fgs=${env.hasForegroundServiceAlive}",
        )
        NativeFgaBridge.notifyWebViewLifecycleSafe(attached = false, reclaimIntentional = true)
        runCatching {
            (webView.parent as? android.view.ViewGroup)?.removeView(webView)
            webView.stopLoading()
            webView.onPause()
            webView.clearCache(false)
        }
        if (!activity.isFinishing && !activity.isDestroyed) {
            when (action) {
                RenderProcessGoneAction.FINISH_ACTIVITY_PRESERVE_SERVICES -> {
                    reclaimScheduler.onRenderProcessGoneFinishedActivity()
                    activity.finish()
                }
                RenderProcessGoneAction.RECREATE_ACTIVITY -> {
                    activity.recreate()
                }
            }
        }
        return true
    }

    fun onScreensaverChanged(
        active: Boolean,
        reason: ScreensaverExitReason = ScreensaverExitReason.NONE,
    ) {
        screensaverActive = active
        if (active) {
            suppressNextScreensaverWakeJs = false
            captureValidUrl(currentHostWebView()?.url)
        }
        reclaimScheduler.onScreensaverChanged(active, reason)
        syncSchedulers()
    }

    fun onBattleStateChanged(running: Boolean) {
        battleRunning = running
        syncSchedulers()
    }

    fun onGuardStateChanged() {
        reclaimScheduler.reconcile()
    }

    fun statusJson(context: Context? = null): JsonObject {
        context?.let(::ensureInitialized)
        return reclaimScheduler.status().toJson()
    }

    fun setEnabled(context: Context, enabled: Boolean): JsonObject {
        ensureInitialized(context)
        runCatching {
            context.applicationContext
                .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .edit()
                .putBoolean(KEY_RECLAIM_ENABLED, enabled)
                .apply()
        }
        val effective = WebViewReclaimScheduler.resolveEnabledSetting(
            persistedEnabled = enabled,
            sysPropValue = System.getProperty(WebViewReclaimScheduler.SYSPROP_RECLAIM_ON_LONG_RUN),
        )
        return reclaimScheduler.setEnabled(effective).toJson()
    }

    fun setFrontendBlocked(context: Context, blocked: Boolean, reason: String?): JsonObject {
        ensureInitialized(context)
        return reclaimScheduler.setFrontendBlocked(blocked, reason).toJson()
    }

    private fun syncSchedulers() {
        trimScheduler.updateState(
            battleRunning = battleRunning,
            activityInBackground = activityInBackground,
            screensaverActive = screensaverActive,
        )
        reclaimScheduler.reconcile()
    }

    private fun captureValidUrl(url: String?) {
        val trimmed = url?.trim().orEmpty()
        if (trimmed.isNotEmpty() && !trimmed.equals("about:blank", ignoreCase = true)) {
            lastKnownAppUrl = trimmed
        }
    }

    private fun snapshotEnvironment(): WebViewReclaimEnvironment {
        val activity = currentHostActivity()
        val attached = activity != null && !activity.isFinishing && !activity.isDestroyed
        val fgServiceAlive = LocalShizukuSessionService.instance != null ||
            LocalCaptureService.instance != null ||
            VirtualDisplaySession.isActive() ||
            VirtualNativeCapture.active()
        val detecting = RunControlsCoordinator.isDetecting() || NativeFgaBridge.isDetecting()
        val workbenchOpen = RunControlsCoordinator.isWorkbenchInteractive()
        val previewOrRecording = NativeFgaBridge.isRecordingActive() ||
            LocalShizukuCapture.isPreviewActive() ||
            VirtualNativeCapture.isPreviewActive() ||
            LocalCaptureService.isPreviewActive()
        return WebViewReclaimEnvironment(
            battleRunning = battleRunning,
            activityAttached = attached,
            activityInBackground = activityInBackground,
            screensaverActive = screensaverActive,
            hasForegroundServiceAlive = fgServiceAlive,
            detecting = detecting,
            workbenchOpen = workbenchOpen,
            previewOrRecordingActive = previewOrRecording,
        )
    }

    private fun performBackgroundFinishReclaim(reclaimCount: Int): Boolean {
        val activity = currentHostActivity() ?: return false
        if (activity.isFinishing || activity.isDestroyed) return false
        FgaaLog.i(
            "WebView reclaimed (mode=background_finish, afterMs=${reclaimScheduler.status().delayMs}, count=$reclaimCount)",
        )
        // Notify Rust BEFORE finish() so Rust suppresses app.emit()/webview.eval() before wry::MainPipe tears down.
        NativeFgaBridge.notifyWebViewLifecycleSafe(attached = false, reclaimIntentional = true)
        val webView = currentHostWebView()
        runCatching {
            webView?.stopLoading()
            webView?.onPause()
            webView?.clearCache(false)
        }
        activity.finish()
        return true
    }

    private fun performScreensaverBlankReclaim(reclaimCount: Int): String? {
        val activity = currentHostActivity() ?: return null
        val webView = currentHostWebView() ?: return null
        if (activity.isFinishing || activity.isDestroyed) return null
        captureValidUrl(webView.url)
        val restoreUrl = lastKnownAppUrl.ifBlank { WebViewReclaimScheduler.DEFAULT_TAURI_URL }
        FgaaLog.i(
            "WebView reclaimed (mode=screensaver_blank, afterMs=${reclaimScheduler.status().delayMs}, count=$reclaimCount, url=$restoreUrl)",
        )
        NativeFgaBridge.notifyWebViewLifecycleSafe(attached = false, reclaimIntentional = true)
        runCatching {
            webView.stopLoading()
            webView.loadUrl("about:blank")
            webView.clearHistory()
            webView.clearCache(false)
            webView.onPause()
            webView.visibility = View.GONE
        }.onFailure { error ->
            android.util.Log.w("FGAA", "Screensaver WebView blank reclaim failed", error)
            NativeFgaBridge.notifyWebViewLifecycleSafe(attached = true, reclaimIntentional = false)
            return null
        }
        return restoreUrl
    }

    private fun performScreensaverRestore(restoreUrl: String, reclaimCount: Int) {
        val webView = currentHostWebView() ?: return
        suppressNextScreensaverWakeJs = true
        FgaaLog.i("WebView restored (mode=screensaver_blank, url=$restoreUrl, reclaimCount=$reclaimCount)")
        NativeFgaBridge.notifyWebViewLifecycleSafe(attached = true, reclaimIntentional = false)
        runCatching {
            webView.visibility = View.VISIBLE
            webView.onResume()
            webView.loadUrl(restoreUrl)
        }.onFailure { error ->
            android.util.Log.w("FGAA", "Screensaver WebView restore failed", error)
        }
    }
}
