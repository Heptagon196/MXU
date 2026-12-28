package io.github.heptagon196.fgaa

import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import org.junit.Assert.*
import org.junit.Test

class BattleMemoryLifecycleTest {

    // -------------------------------------------------------------------------
    // Item 1: Proactive battle-mode gentle memory trim (20s background/screensaver)
    // -------------------------------------------------------------------------

    @Test
    fun proactiveBattleTrimSchedulesAt20sIdempotentlyAndCancelsOnForegroundOrBattleStop() {
        var scheduledDelay = -1L
        var pendingTask: Runnable? = null
        var trimCalls = 0

        val scheduler = BattleMemoryTrimScheduler(
            trimDelayMs = BattleMemoryTrimScheduler.DEFAULT_TRIM_DELAY_MS,
            scheduleDelayed = { delayMs, action ->
                scheduledDelay = delayMs
                pendingTask = action
            },
            cancelScheduled = { action ->
                if (pendingTask === action) pendingTask = null
            },
            onTriggerProactiveTrim = { trimCalls++ },
        )

        // Foreground active battle (no screensaver) -> must NOT arm trim.
        scheduler.updateState(battleRunning = true, activityInBackground = false, screensaverActive = false)
        assertFalse(scheduler.hasPendingTrim)
        assertNull(pendingTask)

        // Backgrounded while idle (no battle running) -> must NOT arm trim.
        scheduler.updateState(battleRunning = false, activityInBackground = true, screensaverActive = false)
        assertFalse(scheduler.hasPendingTrim)

        // Battle starts while backgrounded -> arms 20s timer.
        scheduler.updateState(battleRunning = true, activityInBackground = true, screensaverActive = false)
        assertTrue(scheduler.hasPendingTrim)
        assertEquals(20_000L, scheduledDelay)
        assertNotNull(pendingTask)

        // User returns to foreground BEFORE 20s -> cancels immediately, 0 trims fired.
        val cancelledTask = pendingTask!!
        scheduler.updateState(battleRunning = true, activityInBackground = false, screensaverActive = false)
        assertFalse(scheduler.hasPendingTrim)
        assertNull(pendingTask)
        cancelledTask.run() // stale timer firing late must be a no-op!
        assertEquals(0, trimCalls)

        // Backgrounded again with battle running -> fires ONCE after 20s (idempotent per stretch).
        scheduler.updateState(battleRunning = true, activityInBackground = true, screensaverActive = false)
        assertNotNull(pendingTask)
        pendingTask!!.run()
        assertEquals(1, trimCalls)
        assertTrue(scheduler.hasTrimmedInCurrentStretch)
        assertFalse(scheduler.hasPendingTrim)

        // Repeated state updates inside the same background stretch do NOT re-schedule!
        scheduler.updateState(battleRunning = true, activityInBackground = true, screensaverActive = false)
        assertFalse(scheduler.hasPendingTrim)
        assertEquals(1, trimCalls)

        // Returning to foreground resets stretch so screensaver stretch later trims once again.
        scheduler.updateState(battleRunning = true, activityInBackground = false, screensaverActive = false)
        assertFalse(scheduler.hasTrimmedInCurrentStretch)

        // Screensaver active while foreground + battle running -> arms and trims once.
        scheduler.updateState(battleRunning = true, activityInBackground = false, screensaverActive = true)
        assertTrue(scheduler.hasPendingTrim)
        assertEquals(20_000L, scheduledDelay)
        pendingTask!!.run()
        assertEquals(2, trimCalls)

        // Battle stop resets stretch and cancels any pending trim.
        scheduler.updateState(battleRunning = false, activityInBackground = false, screensaverActive = true)
        assertFalse(scheduler.hasTrimmedInCurrentStretch)
        assertFalse(scheduler.hasPendingTrim)

        // Battle restarts under screensaver, then stops before timer fires -> cancelled.
        scheduler.updateState(battleRunning = true, activityInBackground = false, screensaverActive = true)
        val stoppedTask = pendingTask!!
        scheduler.updateState(battleRunning = false, activityInBackground = false, screensaverActive = true)
        stoppedTask.run()
        assertEquals(2, trimCalls)

        // Destroy cancels pending timer and blocks future arming.
        scheduler.updateState(battleRunning = true, activityInBackground = true, screensaverActive = false)
        val destroyedTask = pendingTask!!
        scheduler.onDestroy()
        destroyedTask.run()
        scheduler.updateState(battleRunning = true, activityInBackground = true, screensaverActive = false)
        assertEquals(2, trimCalls)
    }

    // -------------------------------------------------------------------------
    // Item 2a: Screensaver black-screen linked to WebView pause/hide & immediate wake restore
    // -------------------------------------------------------------------------

    @Test
    fun webViewLifecyclePausesAndHidesDuringScreensaverAndRestoresImmediatelyOnWake() {
        var pendingTask: Runnable? = null
        var scheduledDelay = -1L
        var pausedCalls = 0
        var resumedCalls = 0
        var hideCalls = 0
        var showCalls = 0

        val lifecycle = MainActivityWebViewLifecycle(
            flushDelayMs = 250L,
            scheduleDelayed = { delay, action ->
                scheduledDelay = delay
                pendingTask = action
            },
            cancelScheduled = { action ->
                if (pendingTask === action) pendingTask = null
            },
            pauseWebView = { pausedCalls++ },
            resumeWebView = { resumedCalls++ },
            clearWebViewRamCache = {},
            hideWebView = { hideCalls++ },
            showWebView = { showCalls++ },
        )

        lifecycle.onForeground()
        assertFalse(lifecycle.isWebViewPaused)
        assertFalse(lifecycle.isWebViewHidden)

        // Screensaver activates while foreground -> schedules 250ms flush delay before pause + hide.
        lifecycle.onScreensaverChanged(true)
        assertEquals(250L, scheduledDelay)
        assertNotNull(pendingTask)
        assertEquals(0, pausedCalls)
        assertEquals(0, hideCalls)

        // Wake BEFORE 250ms flush delay -> cancels pending pause/hide with zero churn.
        lifecycle.onScreensaverChanged(false)
        assertNull(pendingTask)
        assertEquals(0, pausedCalls)
        assertEquals(0, hideCalls)
        assertEquals(0, showCalls)
        assertEquals(0, resumedCalls)

        // Screensaver activates and 250ms flush timer completes -> pauses AND hides WebView.
        lifecycle.onScreensaverChanged(true)
        pendingTask!!.run()
        assertTrue(lifecycle.isWebViewPaused)
        assertTrue(lifecycle.isWebViewHidden)
        assertEquals(1, pausedCalls)
        assertEquals(1, hideCalls)

        // Screensaver deactivates (user wake / fault / stop) -> IMMEDIATELY restores visibility & resumes!
        lifecycle.onScreensaverChanged(false)
        assertFalse(lifecycle.isWebViewHidden)
        assertFalse(lifecycle.isWebViewPaused)
        assertEquals(1, showCalls)
        assertEquals(1, resumedCalls)

        // Screensaver deactivated via ACTIVITY_PAUSED (onPause runs BEFORE onStop!):
        // restores WebView visibility immediately without prematurely calling resumeWebView(),
        // keeping WebView paused until the user actually returns to foreground.
        lifecycle.onScreensaverChanged(true)
        pendingTask!!.run()
        assertTrue(lifecycle.isWebViewPaused)
        assertTrue(lifecycle.isWebViewHidden)
        lifecycle.onScreensaverChanged(false, ScreensaverExitReason.ACTIVITY_PAUSED)
        assertFalse(lifecycle.isWebViewHidden)
        assertEquals(2, showCalls)
        assertTrue("Should stay paused during ACTIVITY_PAUSED before onStop", lifecycle.isWebViewPaused)
        assertEquals(1, resumedCalls)
        lifecycle.onStop(isChangingConfigurations = false, isFinishing = false)
        lifecycle.onForeground()
        assertFalse(lifecycle.isWebViewPaused)
        assertEquals(2, resumedCalls)
    }

    @Test
    fun screensaverControllerNotifiesStateListenersOnActivateAndEveryExitReason() {
        val controller = ScreensaverController(dimBrightness = 0.01f)
        val events = mutableListOf<Pair<Boolean, ScreensaverExitReason>>()
        val listener: (Boolean, ScreensaverExitReason) -> Unit = { active, reason ->
            events.add(active to reason)
        }
        controller.addStateListener(listener)

        val adapter = object : ScreensaverWindowAdapter {
            override fun captureWindowState() = WindowVisualState(0.5f, false)
            override fun applyScreensaverWindow(dimBrightness: Float, keepScreenOn: Boolean) {}
            override fun restoreWindowState(state: WindowVisualState) {}
            override fun setBlackOverlayVisible(visible: Boolean) {}
            override fun requestImmediatePreviewRefresh() {}
        }
        val eligible = ScreensaverEligibility(virtualDisplayRunning = true, mainActivityVisible = true)

        assertTrue(controller.activate(eligible, adapter))
        // Idempotent second activate must NOT fire a duplicate listener callback!
        assertTrue(controller.activate(eligible, adapter))
        assertTrue(controller.onUserWake(adapter))
        // Idempotent second wake must NOT fire a duplicate listener callback!
        assertFalse(controller.onUserWake(adapter))

        assertTrue(controller.activate(eligible, adapter))
        assertTrue(controller.onErrorOrFault(adapter))

        assertEquals(
            listOf(
                true to ScreensaverExitReason.NONE,
                false to ScreensaverExitReason.USER_WAKE,
                true to ScreensaverExitReason.NONE,
                false to ScreensaverExitReason.ERROR_OR_FAULT,
            ),
            events,
        )

        controller.removeStateListener(listener)
        assertTrue(controller.activate(eligible, adapter))
        assertTrue(controller.onTaskEnded(adapter))
        assertEquals(4, events.size)
    }

    // -------------------------------------------------------------------------
    // Item 4: Relaxed idle statusOnly 300ms -> 800ms heartbeat
    // -------------------------------------------------------------------------

    @Test
    fun cadenceRelaxesIdleStatusOnlyTo800msOnlyWhenEventObserverAndSurfaceDirectAreHealthy() {
        val cadence = LocalShizukuPreviewCadence()

        // Demand-only battle with healthy foreground observer + surfaceDirect -> 800ms!
        assertEquals(
            BattleFrameRequests.RELAXED_STATUS_INTERVAL_MS,
            cadence.pollIntervalMs(
                taskRunning = true,
                detecting = false,
                nowMonoMs = 1_000L,
                demandOnly = true,
                relaxedStatusOnly = true,
            ),
        )
        assertEquals(800L, BattleFrameRequests.RELAXED_STATUS_INTERVAL_MS)

        // Demand-only battle when foreground observer failed / polling fallback -> stays at 300ms!
        assertEquals(
            BattleFrameRequests.STATUS_INTERVAL_MS,
            cadence.pollIntervalMs(
                taskRunning = true,
                detecting = false,
                nowMonoMs = 1_000L,
                demandOnly = true,
                relaxedStatusOnly = false,
            ),
        )
        assertEquals(300L, BattleFrameRequests.STATUS_INTERVAL_MS)

        // Detection or live preview STILL immediately switches to 100ms fast cadence!
        assertEquals(
            LocalShizukuPreviewCadence.ACTIVE_POLL_INTERVAL_MS,
            cadence.pollIntervalMs(
                taskRunning = true,
                detecting = true,
                nowMonoMs = 1_000L,
                demandOnly = true,
                relaxedStatusOnly = true,
            ),
        )
        cadence.setExternalWindow(1_000L, 5_000L)
        assertEquals(
            LocalShizukuPreviewCadence.ACTIVE_POLL_INTERVAL_MS,
            cadence.pollIntervalMs(
                taskRunning = true,
                detecting = false,
                nowMonoMs = 1_500L,
                demandOnly = true,
                relaxedStatusOnly = true,
            ),
        )
        // Ending external preview immediately resumes 800ms relaxed heartbeat.
        cadence.setExternalWindow(1_600L, 0L)
        assertEquals(
            800L,
            cadence.pollIntervalMs(
                taskRunning = true,
                detecting = false,
                nowMonoMs = 1_600L,
                demandOnly = true,
                relaxedStatusOnly = true,
            ),
        )
    }

    // -------------------------------------------------------------------------
    // Item 6: Long-farming WebView reclaim & seamless rebuild (Case A, Case B, all guards)
    // -------------------------------------------------------------------------

    private data class ReclaimHarness(
        var env: WebViewReclaimEnvironment = WebViewReclaimEnvironment(
            battleRunning = true,
            activityAttached = true,
            activityInBackground = true,
            screensaverActive = false,
            hasForegroundServiceAlive = true,
            detecting = false,
            workbenchOpen = false,
            previewOrRecordingActive = false,
        ),
        var scheduledDelay: Long = -1L,
        var pendingTask: Runnable? = null,
        var bgFinishCalls: Int = 0,
        var blankReclaimCalls: Int = 0,
        val restoredUrls: MutableList<String> = mutableListOf(),
        var savedUrl: String = "http://tauri.localhost/#/battle",
    ) {
        val scheduler = WebViewReclaimScheduler(
            reclaimDelayMs = WebViewReclaimScheduler.DEFAULT_RECLAIM_DELAY_MS,
            scheduleDelayed = { delayMs, action ->
                scheduledDelay = delayMs
                pendingTask = action
            },
            cancelScheduled = { action ->
                if (pendingTask === action) pendingTask = null
            },
            readEnvironment = { env },
            executeBackgroundFinishReclaim = {
                bgFinishCalls++
                true
            },
            executeScreensaverBlankReclaim = {
                blankReclaimCalls++
                savedUrl
            },
            executeScreensaverRestore = { url, _ ->
                restoredUrls.add(url)
            },
        )
    }

    @Test
    fun item6CaseABackgroundFinishReclaimsAt60sAndMarksRestoredOnActivityRecreate() {
        val h = ReclaimHarness()
        val initial = h.scheduler.status()
        assertTrue(initial.enabled)
        assertFalse(initial.blocked)
        assertFalse(initial.reclaimed)
        assertEquals(WebViewReclaimMode.NONE, initial.mode)
        assertEquals(60_000L, initial.delayMs)

        // Arm background Case A timer.
        h.scheduler.reconcile()
        assertTrue(h.scheduler.hasPendingReclaim)
        assertEquals(60_000L, h.scheduledDelay)

        // Timer fires -> Case A background_finish runs!
        h.pendingTask!!.run()
        assertEquals(1, h.bgFinishCalls)
        assertEquals(0, h.blankReclaimCalls)
        val afterReclaim = h.scheduler.status()
        assertTrue(afterReclaim.reclaimed)
        assertEquals(WebViewReclaimMode.BACKGROUND_FINISH, afterReclaim.mode)
        assertEquals(1, afterReclaim.reclaimCount)
        assertFalse(afterReclaim.restoredFromReclaim)

        // MainActivity.onDestroy() preserves reclaimed=true for BACKGROUND_FINISH so recreate knows it restored!
        h.env = h.env.copy(activityAttached = false)
        h.scheduler.onActivityDestroyed()
        assertTrue(h.scheduler.status().reclaimed)

        // User taps launcher / notification / overlay -> fresh MainActivity.onCreate()!
        h.env = h.env.copy(activityAttached = true, activityInBackground = false)
        assertTrue(h.scheduler.onActivityCreated())
        val afterRestore = h.scheduler.status()
        assertFalse(afterRestore.reclaimed)
        assertEquals(WebViewReclaimMode.NONE, afterRestore.mode)
        assertEquals(1, afterRestore.reclaimCount)
        assertTrue(afterRestore.restoredFromReclaim)

        val json = afterRestore.toJson()
        assertTrue(json["enabled"]!!.jsonPrimitive.boolean)
        assertFalse(json["reclaimed"]!!.jsonPrimitive.boolean)
        assertEquals("none", json["mode"]!!.jsonPrimitive.content)
        assertEquals(1, json["reclaimCount"]!!.jsonPrimitive.int)
        assertTrue(json["restoredFromReclaim"]!!.jsonPrimitive.boolean)
        assertEquals(60_000L, json["delayMs"]!!.jsonPrimitive.long)
    }

    @Test
    fun item6CaseBScreensaverBlankReclaimsAndRestoresImmediatelyOrDefersIfBackgrounded() {
        val h = ReclaimHarness(
            env = WebViewReclaimEnvironment(
                battleRunning = true,
                activityAttached = true,
                activityInBackground = false,
                screensaverActive = true,
                hasForegroundServiceAlive = true,
                detecting = false,
                workbenchOpen = false,
                previewOrRecordingActive = false,
            ),
        )

        // Arm Case B screensaver_blank timer.
        h.scheduler.reconcile()
        assertTrue(h.scheduler.hasPendingReclaim)
        assertEquals(60_000L, h.scheduledDelay)

        h.pendingTask!!.run()
        assertEquals(0, h.bgFinishCalls)
        assertEquals(1, h.blankReclaimCalls)
        assertTrue(h.scheduler.isScreensaverBlankReclaimed)
        assertEquals(WebViewReclaimMode.SCREENSAVER_BLANK, h.scheduler.status().mode)

        // Case B-1: User taps black screen to wake while foreground -> restores URL immediately!
        h.env = h.env.copy(screensaverActive = false)
        h.scheduler.onScreensaverChanged(false)
        assertEquals(listOf("http://tauri.localhost/#/battle"), h.restoredUrls)
        assertFalse(h.scheduler.status().reclaimed)
        assertTrue(h.scheduler.status().restoredFromReclaim)

        // Case B-2: User presses Home / switches app during screensaver:
        // Android fires onPause() -> ACTIVITY_PAUSED BEFORE onStop() (so activityInBackground is STILL false!).
        // MUST defer URL reload until next onActivityForeground() instead of reloading into background!
        h.savedUrl = "http://tauri.localhost/#/home"
        h.env = h.env.copy(screensaverActive = true, activityInBackground = false)
        h.scheduler.onScreensaverChanged(true)
        h.pendingTask!!.run()
        assertEquals(2, h.blankReclaimCalls)
        assertEquals(2, h.scheduler.status().reclaimCount)

        h.env = h.env.copy(screensaverActive = false, activityInBackground = false)
        h.scheduler.onScreensaverChanged(false, ScreensaverExitReason.ACTIVITY_PAUSED)
        // Must NOT reload during onPause() into the background!
        assertEquals(1, h.restoredUrls.size)
        assertTrue("Deferred restore keeps blank flag active until foreground", h.scheduler.isScreensaverBlankReclaimed)

        // Activity stops in background, then user returns to foreground -> deferred URL reload runs IMMEDIATELY!
        h.env = h.env.copy(activityInBackground = true)
        h.scheduler.reconcile()
        assertEquals(1, h.restoredUrls.size)
        h.env = h.env.copy(activityInBackground = false)
        h.scheduler.onActivityForeground()
        assertEquals(listOf("http://tauri.localhost/#/battle", "http://tauri.localhost/#/home"), h.restoredUrls)
        assertFalse(h.scheduler.isScreensaverBlankReclaimed)
        assertTrue(h.scheduler.status().restoredFromReclaim)

        // Case B-3: APP_SWITCHED while activityInBackground == false also defers cleanly until foreground.
        h.savedUrl = "http://tauri.localhost/#/switch"
        h.env = h.env.copy(screensaverActive = true, activityInBackground = false)
        h.scheduler.onScreensaverChanged(true)
        h.pendingTask!!.run()
        h.env = h.env.copy(screensaverActive = false, activityInBackground = false)
        h.scheduler.onScreensaverChanged(false, ScreensaverExitReason.APP_SWITCHED)
        assertEquals(2, h.restoredUrls.size)
        assertTrue(h.scheduler.isScreensaverBlankReclaimed)
        h.scheduler.onActivityForeground()
        assertEquals(3, h.restoredUrls.size)
        assertEquals("http://tauri.localhost/#/switch", h.restoredUrls.last())

        // Case B-4: ACTIVITY_DESTROYED skips restore completely (zero reload calls, zero pending restore).
        h.savedUrl = "http://tauri.localhost/#/dead"
        h.env = h.env.copy(screensaverActive = true, activityInBackground = false)
        h.scheduler.onScreensaverChanged(true)
        h.pendingTask!!.run()
        h.env = h.env.copy(screensaverActive = false, activityAttached = false)
        h.scheduler.onScreensaverChanged(false, ScreensaverExitReason.ACTIVITY_DESTROYED)
        assertEquals(3, h.restoredUrls.size)
        assertFalse(h.scheduler.isScreensaverBlankReclaimed)
    }

    @Test
    fun item6SafetyGuardsBlockAndCancelReclaimAcrossEveryProtectedState() {
        val h = ReclaimHarness()

        // 1. Frontend dirty editor / AI streaming guard cancels pending timer and blocks re-arming.
        h.scheduler.reconcile()
        assertTrue(h.scheduler.hasPendingReclaim)
        val blockedStatus = h.scheduler.setFrontendBlocked(true, "dirty_editor")
        assertTrue(blockedStatus.blocked)
        assertEquals("dirty_editor", blockedStatus.reason)
        assertFalse(h.scheduler.hasPendingReclaim)
        h.scheduler.reconcile()
        assertFalse(h.scheduler.hasPendingReclaim)

        // Clearing frontend guard allows re-arming.
        val unblocked = h.scheduler.setFrontendBlocked(false, null)
        assertFalse(unblocked.blocked)
        assertEquals("", unblocked.reason)
        assertTrue(h.scheduler.hasPendingReclaim)

        // 2. User disabling setting cancels immediately and blocks re-arming.
        assertFalse(h.scheduler.setEnabled(false).enabled)
        assertFalse(h.scheduler.hasPendingReclaim)
        assertTrue(h.scheduler.setEnabled(true).enabled)
        assertTrue(h.scheduler.hasPendingReclaim)

        // 3. No foreground service alive -> MUST NOT finish Activity in background!
        h.env = h.env.copy(hasForegroundServiceAlive = false)
        h.scheduler.reconcile()
        assertFalse(h.scheduler.hasPendingReclaim)
        h.env = h.env.copy(hasForegroundServiceAlive = true)

        // 4. Detection active -> blocks & cancels.
        h.env = h.env.copy(detecting = true)
        h.scheduler.reconcile()
        assertFalse(h.scheduler.hasPendingReclaim)
        h.env = h.env.copy(detecting = false)

        // 5. Overlay workbench open -> blocks & cancels.
        h.env = h.env.copy(workbenchOpen = true)
        h.scheduler.reconcile()
        assertFalse(h.scheduler.hasPendingReclaim)
        h.env = h.env.copy(workbenchOpen = false)

        // 6. Preview or recording active -> blocks & cancels.
        h.env = h.env.copy(previewOrRecordingActive = true)
        h.scheduler.reconcile()
        assertFalse(h.scheduler.hasPendingReclaim)
        h.env = h.env.copy(previewOrRecordingActive = false)

        // 7. Battle stopped -> blocks & cancels.
        h.env = h.env.copy(battleRunning = false)
        h.scheduler.reconcile()
        assertFalse(h.scheduler.hasPendingReclaim)
        h.env = h.env.copy(battleRunning = true)

        // 8. Re-check at fire time: guard flipping true right before timer executes refuses reclaim!
        h.scheduler.reconcile()
        val task = h.pendingTask!!
        h.env = h.env.copy(previewOrRecordingActive = true)
        task.run()
        assertEquals(0, h.bgFinishCalls)
        assertEquals(0, h.blankReclaimCalls)
        assertFalse(h.scheduler.status().reclaimed)

        // 9. Sysprop resolution rules.
        assertFalse(WebViewReclaimScheduler.resolveEnabledSetting(persistedEnabled = true, sysPropValue = "false"))
        assertFalse(WebViewReclaimScheduler.resolveEnabledSetting(persistedEnabled = true, sysPropValue = "0"))
        assertTrue(WebViewReclaimScheduler.resolveEnabledSetting(persistedEnabled = false, sysPropValue = "true"))
        assertTrue(WebViewReclaimScheduler.resolveEnabledSetting(persistedEnabled = false, sysPropValue = "1"))
        assertTrue(WebViewReclaimScheduler.resolveEnabledSetting(persistedEnabled = true, sysPropValue = null))
        assertFalse(WebViewReclaimScheduler.resolveEnabledSetting(persistedEnabled = false, sysPropValue = ""))
    }

    @Test
    fun renderProcessGonePolicyPreservesServicesAndRecordsSeamlessRestore() {
        // Foreground idle with no FGS -> recreate Activity so UI recovers without crashing.
        assertEquals(
            RenderProcessGoneAction.RECREATE_ACTIVITY,
            RenderProcessGonePolicy.decide(
                activityInBackground = false,
                battleRunning = false,
                hasForegroundServiceAlive = false,
            ),
        )
        // Backgrounded, battle running, or any FGS alive -> finish Activity cleanly to preserve services!
        assertEquals(
            RenderProcessGoneAction.FINISH_ACTIVITY_PRESERVE_SERVICES,
            RenderProcessGonePolicy.decide(
                activityInBackground = true,
                battleRunning = false,
                hasForegroundServiceAlive = false,
            ),
        )
        assertEquals(
            RenderProcessGoneAction.FINISH_ACTIVITY_PRESERVE_SERVICES,
            RenderProcessGonePolicy.decide(
                activityInBackground = false,
                battleRunning = true,
                hasForegroundServiceAlive = true,
            ),
        )
        assertEquals(
            RenderProcessGoneAction.FINISH_ACTIVITY_PRESERVE_SERVICES,
            RenderProcessGonePolicy.decide(
                activityInBackground = false,
                battleRunning = false,
                hasForegroundServiceAlive = true,
            ),
        )

        // Recording finish-on-renderer-gone marks BACKGROUND_FINISH so next onActivityCreated() restores cleanly.
        val scheduler = WebViewReclaimScheduler(
            reclaimDelayMs = 60_000L,
            scheduleDelayed = { _, _ -> },
            cancelScheduled = {},
            readEnvironment = {
                WebViewReclaimEnvironment(
                    battleRunning = true,
                    activityAttached = true,
                    activityInBackground = true,
                    screensaverActive = false,
                    hasForegroundServiceAlive = true,
                    detecting = false,
                    workbenchOpen = false,
                    previewOrRecordingActive = false,
                )
            },
            executeBackgroundFinishReclaim = { true },
            executeScreensaverBlankReclaim = { null },
            executeScreensaverRestore = { _, _ -> },
        )
        scheduler.onRenderProcessGoneFinishedActivity()
        assertTrue(scheduler.status().reclaimed)
        assertEquals(WebViewReclaimMode.BACKGROUND_FINISH, scheduler.status().mode)
        assertEquals(1, scheduler.status().reclaimCount)
        assertTrue(scheduler.onActivityCreated())
        assertFalse(scheduler.status().reclaimed)
        assertTrue(scheduler.status().restoredFromReclaim)
    }

    @Test
    fun webViewLifecycleClearsRamCacheOnRunningLowAndRunningCritical() {
        var clearCalls = 0
        val lifecycle = MainActivityWebViewLifecycle(
            scheduleDelayed = { _, _ -> },
            cancelScheduled = {},
            pauseWebView = {},
            resumeWebView = {},
            clearWebViewRamCache = { clearCalls++ },
        )
        lifecycle.onTrimMemory(AndroidMemoryPressurePolicy.TRIM_MEMORY_RUNNING_MODERATE)
        assertEquals(0, clearCalls)
        lifecycle.onTrimMemory(AndroidMemoryPressurePolicy.TRIM_MEMORY_UI_HIDDEN)
        assertEquals(0, clearCalls)
        lifecycle.onTrimMemory(AndroidMemoryPressurePolicy.TRIM_MEMORY_RUNNING_LOW)
        assertEquals(1, clearCalls)
        lifecycle.onTrimMemory(AndroidMemoryPressurePolicy.TRIM_MEMORY_RUNNING_CRITICAL)
        assertEquals(2, clearCalls)
        lifecycle.onTrimMemory(AndroidMemoryPressurePolicy.TRIM_MEMORY_BACKGROUND)
        assertEquals(3, clearCalls)
    }
}
