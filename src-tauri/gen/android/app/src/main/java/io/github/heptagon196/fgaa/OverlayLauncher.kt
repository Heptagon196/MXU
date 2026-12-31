package io.github.heptagon196.fgaa

import android.os.Handler
import android.os.Looper
import io.github.heptagon196.fgaa.overlay.OverlayCatalogPayload
import io.github.heptagon196.fgaa.overlay.OverlayDetectionResult
import io.github.heptagon196.fgaa.overlay.OverlayDetectionSession
import io.github.heptagon196.fgaa.overlay.OverlayLaunchCoordinator
import io.github.heptagon196.fgaa.overlay.OverlaySessionEvent
import io.github.heptagon196.fgaa.overlay.OverlaySessionStateMachine
import io.github.heptagon196.fgaa.overlay.OverlayWorkbenchCallbacks
import io.github.heptagon196.fgaa.overlay.OverlayWorkbenchLayout
import io.github.heptagon196.fgaa.overlay.OverlayWorkbenchRenderModel
import io.github.heptagon196.fgaa.overlay.OverlayWorkbenchRenderer
import io.github.heptagon196.fgaa.overlay.OverlayWorkbenchState
import org.json.JSONArray
import org.json.JSONObject

/** Pure JVM-testable error message resolver mapping overlay launch failure codes to concise player copy (O-P1-5). */
internal object OverlayLaunchErrorResolver {
    fun resolveMessage(errorCode: String?, strings: OverlayStrings): String = when (errorCode?.trim()) {
        "configuration_changed" -> strings.configChanged
        "connection_required" -> strings.noPresets
        "server_changed" -> strings.serverChangedError
        "foreground_lost" -> strings.foregroundLostError
        else -> strings.launchFailedDetail
    }
}

/**
 * Modular coordinator for FGAA's Landscape-first 2-Column Split-Pane Overlay Workbench.
 *
 * Delegates session lifecycle to [OverlaySessionStateMachine], auto-detection to
 * [OverlayDetectionSession], off-main-thread catalog/launch operations to [OverlayLaunchCoordinator],
 * draft preservation to [OverlayWorkbenchState], and UI rendering to [OverlayWorkbenchRenderer].
 */
internal class OverlayLauncher(
    private val host: OverlayHost,
    private val hostGeneration: Long = 0L,
    private val onControlsStateChanged: () -> Unit,
) {
    private val context = host.context
    private val main = Handler(Looper.getMainLooper())
    private val preferences = context.getSharedPreferences(PREFS_NAME, 0)

    private val sessionMachine = OverlaySessionStateMachine(initialHostGeneration = hostGeneration)
    private val workbenchState = OverlayWorkbenchState()
    private val launchCoordinator = OverlayLaunchCoordinator(context = context, main = main)
    private val detectionSession = OverlayDetectionSession(
        onStateChanged = { onControlsStateChanged() },
        onCleanupStateChanged = { cleanupInFlight ->
            workbenchState.detectionCleanupInFlight = cleanupInFlight
            activeRenderer?.refreshSubmissionReadiness()
        },
    )

    private var activeRenderer: OverlayWorkbenchRenderer? = null
    private var pendingRescanRunnable: Runnable? = null
    private var catalogLoadPending = false

    val isDetecting: Boolean
        get() = detectionSession.isDetecting || sessionMachine.snapshot().isBusyDetecting

    val isShowing: Boolean
        get() = activeRenderer != null

    fun isDetectionTaskId(taskId: Long): Boolean = detectionSession.isDetectionTaskId(taskId)

    companion object {
        private const val PREFS_NAME = "overlay-launcher"
        private const val PREF_LAST_TAB = "last_tab"
        private const val PREF_LAST_PRESET_ID = "last_preset_id"
        private val UTILITY_MODE_ORDER = listOf(
            "FP",
            "Lottery",
            "PresentBox",
            "CEBomb",
            "ServantLevel",
            "SupportImageMaker",
        )
    }

    init {
        val visible = RunControlsCoordinator.shouldShowForForeground() && !NativeFgaBridge.isOverlayHidden()
        sessionMachine.dispatch(
            OverlaySessionEvent.ForegroundChanged(
                visible = visible,
                inferredServer = RunControlsCoordinator.inferredForegroundServer(),
            ),
        )
    }

    /** Propagates foreground / lockscreen / server-switch / overlayHidden events into session lifecycle (P1 #4). */
    fun onVisibilityOrForegroundChanged(visible: Boolean, inferredServer: String?) {
        val transition = sessionMachine.dispatch(
            OverlaySessionEvent.ForegroundChanged(visible = visible, inferredServer = inferredServer),
        )
        if (transition.shouldCancelDetection) {
            cancelPendingRescan()
            catalogLoadPending = false
            detectionSession.cancelActive(deliverCallback = false)
        }
        if (transition.shouldDismissWorkbench) {
            dismissActiveRenderer("foregroundOrVisibilityChanged")
        }
        if (transition.serverSwitched && inferredServer != null) {
            workbenchState.syncServer(nextResolvedServer = inferredServer, nextForegroundServer = inferredServer)
        }
    }

    fun onTaskExecutionChanged(running: Boolean, paused: Boolean) {
        val transition = sessionMachine.dispatch(
            OverlaySessionEvent.TaskExecutionChanged(running = running, paused = paused),
        )
        if (transition.shouldDismissWorkbench) {
            dismissActiveRenderer("externalTaskStarted")
        }
    }

    /** Live-rebinds theme colors & locale strings on an already-open workbench preserving draft & focus (P2 #25). */
    fun onAppearanceChanged(appearance: OverlayAppearanceSnapshot) {
        activeRenderer?.rebindAppearance(appearance)
    }

    /** Triggered when tapping the idle floating pill: loads catalog off-main-thread, auto-detects, then opens workbench. */
    fun show() {
        val snap = sessionMachine.snapshot()
        if (snap.destroyed || !host.isAlive() || activeRenderer != null || catalogLoadPending) return
        if (!isForegroundEligible()) return
        if (NativeFgaBridge.isExecutableTaskRunning()) return
        if (snap.isBusyDetecting) {
            cancelDetectionAndOpen()
            return
        }

        // Reconcile any stale RUNNING/PAUSED phase (since isExecutableTaskRunning() is already false)
        // and ensure session machine reflects current foreground eligibility.
        sessionMachine.dispatch(OverlaySessionEvent.TaskExecutionChanged(running = false, paused = false))
        sessionMachine.dispatch(
            OverlaySessionEvent.ForegroundChanged(
                visible = true,
                inferredServer = RunControlsCoordinator.inferredForegroundServer(),
            ),
        )
        val requestToken = sessionMachine.snapshot().sessionToken
        catalogLoadPending = true
        launchCoordinator.loadCatalogAsync { catalog ->
            catalogLoadPending = false
            val curSnap = sessionMachine.snapshot()
            if (curSnap.destroyed || curSnap.sessionToken != requestToken || activeRenderer != null || !isForegroundEligible()) {
                return@loadCatalogAsync
            }
            beginDetectOrOpen(catalog, fromRescan = false)
        }
    }

    /** Tapping the pulsing pill during auto-detect cancels detection immediately and opens manually. */
    fun cancelDetectionAndOpen() {
        val snap = sessionMachine.snapshot()
        if (snap.destroyed || !host.isAlive()) return
        if (detectionSession.isDetecting) {
            sessionMachine.dispatch(OverlaySessionEvent.RequestCancelDetect)
            detectionSession.cancelActive(deliverCallback = true)
        } else if (activeRenderer == null && !snap.rescanPending) {
            show()
        }
    }

    fun cancelDetection() {
        cancelPendingRescan()
        catalogLoadPending = false
        sessionMachine.dispatch(OverlaySessionEvent.RequestCancelDetect)
        detectionSession.cancelActive(deliverCallback = false)
    }

    private fun isForegroundEligible(): Boolean =
        host.isAlive() && RunControlsCoordinator.shouldShowForForeground() && !NativeFgaBridge.isOverlayHidden()

    private fun resolveSilentServer(catalog: OverlayCatalogPayload): String =
        OverlayVisibilityPolicy.resolveOverlayServer(
            foregroundPackage = RunControlsCoordinator.currentForegroundPackage(),
            activeServer = catalog.activeServer,
            savedServer = CurrentPageLauncher.getServer(context),
            supportedServers = CurrentPageLauncher.SUPPORTED_SERVERS.toList(),
        ).server

    private fun beginDetectOrOpen(catalog: OverlayCatalogPayload, fromRescan: Boolean) {
        if (!isForegroundEligible()) return
        if (!fromRescan) {
            // Fresh open from the floating pill must always hydrate latest shared Rust/Agent options.
            workbenchState.clearAllDrafts()
        }
        val resolvedServer = resolveSilentServer(catalog)
        val fgServer = RunControlsCoordinator.inferredForegroundServer()
        workbenchState.syncServer(nextResolvedServer = resolvedServer, nextForegroundServer = fgServer)

        val serverModes = extractServerModes(catalog.raw, resolvedServer)
        if (catalog.canDetect) {
            val transition = sessionMachine.dispatch(OverlaySessionEvent.BeginDetect(fromRescan = fromRescan))
            if (!transition.accepted) return
            val sessionToken = transition.current.sessionToken
            val started = detectionSession.start(
                sessionToken = sessionToken,
                revision = catalog.revision,
                server = resolvedServer,
                availableModes = serverModes,
            ) { result ->
                val settled = sessionMachine.dispatch(OverlaySessionEvent.DetectionSettled(sessionToken))
                if (settled.accepted && isForegroundEligible()) {
                    openWorkbench(sessionToken, catalog, resolvedServer, result)
                } else {
                    android.util.Log.w(
                        "FGAA",
                        "OverlayLauncher skipped opening workbench after detect (accepted=${settled.accepted} phase=${settled.current.phase} fg=${isForegroundEligible()})",
                    )
                }
            }
            if (!started) {
                // Revert DETECTING phase so the pill can never get stuck if another attempt raced us.
                sessionMachine.dispatch(OverlaySessionEvent.DismissWorkbench(sessionToken))
                onControlsStateChanged()
            }
        } else {
            val transition = sessionMachine.dispatch(OverlaySessionEvent.OpenEditingDirectly())
            if (!transition.accepted) return
            openWorkbench(
                sessionToken = transition.current.sessionToken,
                catalog = catalog,
                resolvedServer = resolvedServer,
                detectionResult = null,
            )
        }
    }

    private fun triggerRescan() {
        if (!isForegroundEligible()) return
        val transition = sessionMachine.dispatch(OverlaySessionEvent.RequestRescan)
        if (!transition.accepted) return
        val rescanToken = transition.current.sessionToken
        dismissActiveRenderer("rescan")
        cancelPendingRescan()
        onControlsStateChanged()

        val runnable = Runnable {
            pendingRescanRunnable = null
            val curSnap = sessionMachine.snapshot()
            if (curSnap.destroyed || curSnap.sessionToken != rescanToken || !curSnap.rescanPending || !isForegroundEligible()) {
                return@Runnable
            }
            catalogLoadPending = true
            launchCoordinator.loadCatalogAsync { freshCatalog ->
                catalogLoadPending = false
                val afterLoad = sessionMachine.snapshot()
                if (afterLoad.destroyed || afterLoad.sessionToken != rescanToken || !afterLoad.rescanPending || !isForegroundEligible()) {
                    return@loadCatalogAsync
                }
                beginDetectOrOpen(freshCatalog, fromRescan = true)
            }
        }
        pendingRescanRunnable = runnable
        main.postDelayed(runnable, OverlayWorkbenchLayout.RESCAN_HIDE_SETTLE_MS)
    }

    private fun openWorkbench(
        sessionToken: Long,
        catalog: OverlayCatalogPayload,
        resolvedServer: String,
        detectionResult: OverlayDetectionResult?,
    ) {
        val snap = sessionMachine.snapshot()
        if (snap.destroyed || snap.sessionToken != sessionToken || activeRenderer != null || !isForegroundEligible()) {
            return
        }

        val appearance = OverlayAppearance.current(context)
        val presetsArray = catalog.raw.optJSONArray("presets") ?: JSONArray()
        val presetIds = List(presetsArray.length()) { presetsArray.getJSONObject(it).optString("id", "") }
        val savedLastTab = preferences.getString(PREF_LAST_TAB, null)
        val lastPresetId = preferences.getString(PREF_LAST_PRESET_ID, null)
        val lastBattleConfigId = CurrentPageLauncher.getLastBattleConfigId(context)

        val allLaunchers = catalog.raw.optJSONArray("launchers")
        val serverLaunchers = (0 until (allLaunchers?.length() ?: 0))
            .map { allLaunchers!!.getJSONObject(it) }
            .filter { it.optString("server") == resolvedServer }

        val battleConfigs = OverlayLauncherPolicy.orderBattleConfigsWithRecentFirst(
            items = serverLaunchers.filter { it.optString("mode") == "Battle" },
            lastConfigId = lastBattleConfigId,
            idOf = { it.optString("id", "") },
        )
        val utilityTemplates = serverLaunchers
            .filter { it.optString("mode") != "Battle" }
            .sortedBy { tpl ->
                val idx = UTILITY_MODE_ORDER.indexOf(tpl.optString("mode"))
                if (idx >= 0) idx else UTILITY_MODE_ORDER.size
            }
        val orderedTemplates = battleConfigs + utilityTemplates
        val templateById = orderedTemplates.associateBy { it.optString("id", "") }

        val detectedModeStr: String? = when (detectionResult) {
            is OverlayDetectionResult.ExplicitMode -> detectionResult.mode
            is OverlayDetectionResult.FallbackBattle -> "Battle"
            is OverlayDetectionResult.UnsupportedMode -> detectionResult.mode
            else -> null
        }
        val initialSelection = OverlayLauncherPolicy.resolveAutoDetectWorkbenchSelection(
            detectedMode = detectedModeStr,
            lastTab = savedLastTab,
            canDetect = catalog.canDetect,
            orderedTemplates = orderedTemplates.map { it.optString("id", "") to it.optString("mode", "") },
            presetIds = presetIds,
            lastPresetId = lastPresetId,
            detectionOriginHint = detectionResult?.origin,
        )

        workbenchState.syncServer(
            nextResolvedServer = resolvedServer,
            nextForegroundServer = RunControlsCoordinator.inferredForegroundServer(),
        )
        workbenchState.activeTab = initialSelection.tabIndex
        workbenchState.selectedTemplateId = initialSelection.selectedTemplateId
        workbenchState.selectedPresetIndex = initialSelection.selectedPresetIndex
        workbenchState.detectionOrigin = initialSelection.detectionOrigin
        workbenchState.detectedMode = initialSelection.detectedMode
        workbenchState.unsupportedMode = initialSelection.unsupportedMode
        workbenchState.inlineErrorBanner = null
        workbenchState.detectionCleanupInFlight = detectionSession.hasPendingCleanup

        val model = OverlayWorkbenchRenderModel(
            canDetect = catalog.canDetect,
            revision = catalog.revision,
            resolvedServer = resolvedServer,
            battleConfigs = battleConfigs,
            utilityTemplates = utilityTemplates,
            templateById = templateById,
            presetsArray = presetsArray,
            lastBattleConfigId = lastBattleConfigId,
            lastPresetId = lastPresetId,
            lastOutcome = NativeFgaBridge.lastExecutableRunOutcome(),
        )

        lateinit var renderer: OverlayWorkbenchRenderer
        renderer = OverlayWorkbenchRenderer(
            host = host,
            appearance = appearance,
            state = workbenchState,
            model = model,
            callbacks = object : OverlayWorkbenchCallbacks {
                override fun onTabSelected(tabIndex: Int) {
                    saveLastTab(tabIndex)
                }

                override fun onRescanRequested() {
                    triggerRescan()
                }

                override fun onOpenAppRequested() {
                    closeWorkbench(sessionToken, "openApp")
                    OverlayDialogKit.openMainApp(context)
                }

                override fun onCloseRequested(reason: String) {
                    closeWorkbench(sessionToken, reason)
                }

                override fun onDismissOutcome(runId: String) {
                    workbenchState.dismissOutcome(runId)
                }

                override fun onLaunchCurrentPage(
                    template: JSONObject,
                    serializedValues: String,
                    persistedMap: Map<String, Any>,
                ) {
                    if (!isForegroundEligible()) {
                        closeWorkbench(sessionToken, "foregroundLostBeforeSubmit")
                        return
                    }
                    val submitTx = sessionMachine.dispatch(OverlaySessionEvent.BeginSubmitting(sessionToken))
                    if (!submitTx.accepted) return
                    renderer.setSubmittingFrozen(true)

                    val mode = template.optString("mode", "")
                    val templateId = template.optString("id", "")
                    val presetId = CurrentPageLauncher.extractBattlePresetId(template)
                    launchCoordinator.launchCurrentPage(
                        sessionToken = sessionToken,
                        revision = catalog.revision,
                        server = resolvedServer,
                        templateId = templateId,
                        mode = mode,
                        serializedValues = serializedValues,
                        persistedMap = persistedMap,
                        presetId = presetId,
                    ) { outcome ->
                        if (outcome.sessionToken != sessionMachine.snapshot().sessionToken) return@launchCurrentPage
                        if (outcome.ok) {
                            saveLastTab(0)
                            workbenchState.clearDraft(resolvedServer, mode, presetId)
                            workbenchState.sqConfirmed = false
                            sessionMachine.dispatch(OverlaySessionEvent.SubmitSucceeded(sessionToken))
                            dismissActiveRenderer("launchSuccess")
                        } else {
                            val failTx = sessionMachine.dispatch(OverlaySessionEvent.SubmitFailed(sessionToken))
                            if (failTx.shouldDismissWorkbench) {
                                dismissActiveRenderer("launchFailedForegroundLost")
                            } else {
                                // Keep workbench open with user's draft intact & display inline error banner (P2 #21, O-P1-5).
                                renderer.setSubmittingFrozen(false)
                                val s = OverlayAppearance.current(context).strings
                                val detail = OverlayLaunchErrorResolver.resolveMessage(outcome.errorCode, s)
                                renderer.showInlineError(detail)
                            }
                        }
                    }
                }

                override fun onLaunchPreset(presetId: String) {
                    if (!isForegroundEligible()) {
                        closeWorkbench(sessionToken, "foregroundLostBeforeSubmit")
                        return
                    }
                    val submitTx = sessionMachine.dispatch(OverlaySessionEvent.BeginSubmitting(sessionToken))
                    if (!submitTx.accepted) return
                    renderer.setSubmittingFrozen(true)

                    launchCoordinator.launchPreset(
                        sessionToken = sessionToken,
                        revision = catalog.revision,
                        presetId = presetId,
                    ) { outcome ->
                        if (outcome.sessionToken != sessionMachine.snapshot().sessionToken) return@launchPreset
                        if (outcome.ok) {
                            preferences.edit()
                                .putString(PREF_LAST_PRESET_ID, presetId)
                                .putString(PREF_LAST_TAB, OverlayLauncherPolicy.TAB_PRESETS)
                                .apply()
                            workbenchState.serverMismatchConfirmedPresetId = null
                            sessionMachine.dispatch(OverlaySessionEvent.SubmitSucceeded(sessionToken))
                            dismissActiveRenderer("launchSuccess")
                        } else {
                            val failTx = sessionMachine.dispatch(OverlaySessionEvent.SubmitFailed(sessionToken))
                            if (failTx.shouldDismissWorkbench) {
                                dismissActiveRenderer("launchFailedForegroundLost")
                            } else {
                                renderer.setSubmittingFrozen(false)
                                val s = OverlayAppearance.current(context).strings
                                val detail = OverlayLaunchErrorResolver.resolveMessage(outcome.errorCode, s)
                                renderer.showInlineError(detail)
                            }
                        }
                    }
                }
            },
        )

        activeRenderer = renderer
        renderer.dialog.setOnDismissListener {
            if (activeRenderer === renderer) {
                activeRenderer = null
                sessionMachine.dispatch(OverlaySessionEvent.DismissWorkbench(sessionToken))
                android.util.Log.i("FGAA", "OverlayLauncher dialog dismissed (session=$sessionToken)")
            }
        }
        runCatching {
            renderer.show()
            android.util.Log.i(
                "FGAA",
                "OverlayLauncher opened workbench (session=$sessionToken origin=${initialSelection.detectionOrigin} detected=$detectedModeStr)",
            )
        }.onFailure {
            if (activeRenderer === renderer) activeRenderer = null
            sessionMachine.dispatch(OverlaySessionEvent.DismissWorkbench(sessionToken))
            android.util.Log.w("FGAA", "Unable to show overlay workbench", it)
        }
    }

    private fun saveLastTab(tabIndex: Int) {
        val value = if (tabIndex == 1) OverlayLauncherPolicy.TAB_PRESETS else OverlayLauncherPolicy.TAB_CURRENT_PAGE
        preferences.edit().putString(PREF_LAST_TAB, value).apply()
    }

    private fun closeWorkbench(sessionToken: Long, reason: String) {
        val tx = sessionMachine.dispatch(OverlaySessionEvent.DismissWorkbench(sessionToken))
        if (tx.accepted || tx.shouldDismissWorkbench) {
            dismissActiveRenderer(reason)
        }
    }

    private fun dismissActiveRenderer(reason: String) {
        val current = activeRenderer
        activeRenderer = null
        if (current != null) {
            android.util.Log.i("FGAA", "OverlayLauncher dismissDialog reason=$reason")
            current.dismissQuietly()
        }
    }

    private fun cancelPendingRescan() {
        pendingRescanRunnable?.let { main.removeCallbacks(it) }
        pendingRescanRunnable = null
    }

    private fun extractServerModes(raw: JSONObject, server: String): Set<String> {
        val launchers = raw.optJSONArray("launchers") ?: return emptySet()
        return buildSet {
            for (i in 0 until launchers.length()) {
                val item = launchers.optJSONObject(i) ?: continue
                if (item.optString("server") == server) {
                    item.optString("mode", "").trim().takeIf { it.isNotEmpty() }?.let(::add)
                }
            }
        }
    }

    fun destroy() {
        if (activeRenderer != null) {
            android.util.Log.w("FGAA", "OverlayLauncher.destroy() called while workbench dialog is visible")
        }
        cancelPendingRescan()
        catalogLoadPending = false
        sessionMachine.dispatch(OverlaySessionEvent.HostDestroyed(hostGeneration))
        detectionSession.destroy()
        launchCoordinator.destroy()
        dismissActiveRenderer("destroy")
    }
}
