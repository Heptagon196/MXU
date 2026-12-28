package io.github.heptagon196.fgaa.overlay

import android.content.Context
import android.os.Handler
import android.os.Looper
import io.github.heptagon196.fgaa.CurrentPageLauncher
import io.github.heptagon196.fgaa.LocalShizukuCapture
import io.github.heptagon196.fgaa.NativeFgaBridge
import io.github.heptagon196.fgaa.OverlayOptionsStore
import io.github.heptagon196.fgaa.RunControlsCoordinator
import java.util.UUID
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import org.json.JSONObject

/** Parsed overlay catalog loaded strictly off the Android main thread (Astra P2 #24). */
internal data class OverlayCatalogPayload(
    val raw: JSONObject,
    val revision: Long,
    val canDetect: Boolean,
    val activeServer: String?,
)

/** Outcome of submitting a current-page or saved-preset overlay launch. */
internal data class OverlayLaunchOutcome(
    val ok: Boolean,
    val sessionToken: Long,
    val launchId: String? = null,
    val taskId: Long? = null,
    val errorCode: String? = null,
    val errorDetail: String? = null,
)

/**
 * Off-main-thread coordinator for JNI catalog loading & parsing (Astra P2 #24) and
 * `launchId`-tracked task submission with session-token and foreground re-validation (Astra P1 #4 & #8).
 */
internal class OverlayLaunchCoordinator(
    private val context: Context,
    private val main: Handler = Handler(Looper.getMainLooper()),
    private val worker: ExecutorService = Executors.newSingleThreadExecutor { r ->
        Thread(r, "FGAA-OverlayLaunch").apply { isDaemon = true }
    },
) {
    @Volatile private var destroyed = false

    companion object {
        fun generateLaunchId(): String = "ovl-${UUID.randomUUID()}"
    }

    /** Loads and parses `NativeFgaBridge.launcherPresets()` off the main thread (Astra P2 #24). */
    fun loadCatalogAsync(onLoaded: (OverlayCatalogPayload) -> Unit) {
        if (destroyed) return
        runCatching {
            worker.execute {
                val raw = runCatching {
                    JSONObject(NativeFgaBridge.launcherPresets() ?: "{}")
                }.getOrElse { JSONObject() }
                val activeServer = if (raw.isNull("activeServer")) {
                    null
                } else {
                    raw.optString("activeServer", "").trim().takeIf { it.isNotEmpty() }
                }
                val payload = OverlayCatalogPayload(
                    raw = raw,
                    revision = raw.optLong("revision", 0L),
                    canDetect = raw.optBoolean("canDetect", false),
                    activeServer = activeServer,
                )
                main.post {
                    if (!destroyed) onLoaded(payload)
                }
            }
        }.onFailure {
            main.post {
                if (!destroyed) {
                    onLoaded(OverlayCatalogPayload(JSONObject(), 0L, false, null))
                }
            }
        }
    }

    /**
     * Launches a Current Page template with a unique `launchId`:
     * - Re-validates foreground visibility & server before hitting Rust.
     * - Arms [OverlayConsumptionTracker] with `(launchId, server, mode)` BEFORE invoking JNI.
     * - Persists edited options synchronously to [OverlayOptionsStore] ONLY when launch succeeds
     *   (so failed submissions never silently mutate persisted options — Astra P2 #21).
     */
    fun launchCurrentPage(
        sessionToken: Long,
        revision: Long,
        server: String,
        templateId: String,
        mode: String,
        serializedValues: String,
        persistedMap: Map<String, Any>,
        presetId: String? = null,
        onResult: (OverlayLaunchOutcome) -> Unit,
    ) {
        if (destroyed) return
        val launchId = generateLaunchId()
        val effectivePresetId = presetId?.trim()?.takeIf { it.isNotEmpty() }
            ?: CurrentPageLauncher.extractBattlePresetId(templateId = templateId, server = server, mode = mode)
        runCatching {
            worker.execute {
                if (destroyed || !RunControlsCoordinator.shouldShowForForeground() || NativeFgaBridge.isOverlayHidden()) {
                    deliver(
                        OverlayLaunchOutcome(
                            ok = false,
                            sessionToken = sessionToken,
                            launchId = launchId,
                            errorCode = "foreground_lost",
                        ),
                        onResult,
                    )
                    return@execute
                }
                val liveForegroundServer = RunControlsCoordinator.inferredForegroundServer()
                if (liveForegroundServer != null && liveForegroundServer != server) {
                    deliver(
                        OverlayLaunchOutcome(
                            ok = false,
                            sessionToken = sessionToken,
                            launchId = launchId,
                            errorCode = "server_changed",
                        ),
                        onResult,
                    )
                    return@execute
                }

                // Arm tracker strictly with unique launchId BEFORE calling Rust so even if run()
                // enters on Maa's callback thread before launchCurrentPage returns, it matches exact launchId!
                NativeFgaBridge.armCurrentPageLaunchTracking(
                    launchId = launchId,
                    server = server,
                    mode = mode,
                    presetId = effectivePresetId,
                )
                // Save baseline synchronously BEFORE run() emits early consumption events; if launch fails,
                // keep prior values intact by saving snapshot only after confirming, OR rollback on failure.
                val store = OverlayOptionsStore.shared(context)
                val previousPersisted = store.loadEffectiveRaw(server, mode, presetId = effectivePresetId)
                store.saveValues(server, mode, persistedMap, synchronous = true, presetId = effectivePresetId)

                if (LocalShizukuCapture.active()) {
                    LocalShizukuCapture.prepareForOverlayLaunch()
                }

                val reply = runCatching {
                    JSONObject(
                        NativeFgaBridge.launchCurrentPage(revision, templateId, serializedValues, launchId) ?: "{}",
                    )
                }.getOrNull()
                val launchedTaskId = reply?.takeIf { it.has("taskId") }?.optLong("taskId", -1L)?.takeIf { it >= 0L }
                if (launchedTaskId != null) {
                    NativeFgaBridge.bindCurrentPageLaunchTaskId(launchId, launchedTaskId)
                    if (mode == "Battle") {
                        CurrentPageLauncher.setLastBattleConfigId(context, templateId)
                    }
                    deliver(
                        OverlayLaunchOutcome(
                            ok = true,
                            sessionToken = sessionToken,
                            launchId = launchId,
                            taskId = launchedTaskId,
                        ),
                        onResult,
                    )
                } else {
                    NativeFgaBridge.cancelArmedCurrentPageLaunch(launchId)
                    // Rollback persisted baseline on launch failure so failed submissions never overwrite saved options (Astra P2 #21).
                    restorePreviousOptions(store, server, mode, previousPersisted, effectivePresetId)
                    val code = reply?.optString("code", "").orEmpty().ifEmpty { "launch_failed" }
                    val detail = reply?.optString("error", "").orEmpty().ifEmpty { null }
                    deliver(
                        OverlayLaunchOutcome(
                            ok = false,
                            sessionToken = sessionToken,
                            launchId = launchId,
                            errorCode = code,
                            errorDetail = detail,
                        ),
                        onResult,
                    )
                }
            }
        }.onFailure { err ->
            NativeFgaBridge.cancelArmedCurrentPageLaunch(launchId)
            deliver(
                OverlayLaunchOutcome(
                    ok = false,
                    sessionToken = sessionToken,
                    launchId = launchId,
                    errorCode = "launch_failed",
                    errorDetail = err.message,
                ),
                onResult,
            )
        }
    }

    /** Launches a saved preset off the main thread, ensuring current-page tracking is never armed. */
    fun launchPreset(
        sessionToken: Long,
        revision: Long,
        presetId: String,
        onResult: (OverlayLaunchOutcome) -> Unit,
    ) {
        if (destroyed) return
        runCatching {
            worker.execute {
                if (destroyed || !RunControlsCoordinator.shouldShowForForeground() || NativeFgaBridge.isOverlayHidden()) {
                    deliver(
                        OverlayLaunchOutcome(
                            ok = false,
                            sessionToken = sessionToken,
                            errorCode = "foreground_lost",
                        ),
                        onResult,
                    )
                    return@execute
                }
                NativeFgaBridge.cancelArmedCurrentPageLaunch()
                if (LocalShizukuCapture.active()) {
                    LocalShizukuCapture.prepareForOverlayLaunch()
                }
                val reply = runCatching {
                    JSONObject(NativeFgaBridge.launchPreset(revision, presetId) ?: "{}")
                }.getOrNull()
                val launchedTaskId = reply?.takeIf { it.has("taskId") }?.optLong("taskId", -1L)?.takeIf { it >= 0L }
                if (launchedTaskId != null) {
                    deliver(
                        OverlayLaunchOutcome(
                            ok = true,
                            sessionToken = sessionToken,
                            taskId = launchedTaskId,
                        ),
                        onResult,
                    )
                } else {
                    val code = reply?.optString("code", "").orEmpty().ifEmpty { "launch_failed" }
                    val detail = reply?.optString("error", "").orEmpty().ifEmpty { null }
                    deliver(
                        OverlayLaunchOutcome(
                            ok = false,
                            sessionToken = sessionToken,
                            errorCode = code,
                            errorDetail = detail,
                        ),
                        onResult,
                    )
                }
            }
        }.onFailure { err ->
            deliver(
                OverlayLaunchOutcome(
                    ok = false,
                    sessionToken = sessionToken,
                    errorCode = "launch_failed",
                    errorDetail = err.message,
                ),
                onResult,
            )
        }
    }

    private fun restorePreviousOptions(
        store: OverlayOptionsStore,
        server: String,
        mode: String,
        previous: kotlinx.serialization.json.JsonObject,
        presetId: String? = null,
    ) {
        val restoredMap = linkedMapOf<String, Any>()
        previous.forEach { (k, v) ->
            val prim = v as? kotlinx.serialization.json.JsonPrimitive ?: return@forEach
            if (prim.isString) {
                restoredMap[k] = prim.content
            } else {
                prim.content.toBooleanStrictOrNull()?.let { restoredMap[k] = it }
                    ?: prim.content.toLongOrNull()?.let { restoredMap[k] = it }
            }
        }
        store.saveValues(server, mode, restoredMap, synchronous = true, presetId = presetId)
    }

    private fun deliver(outcome: OverlayLaunchOutcome, onResult: (OverlayLaunchOutcome) -> Unit) {
        main.post {
            if (!destroyed) onResult(outcome)
        }
    }

    fun destroy() {
        destroyed = true
        worker.shutdown()
    }
}
