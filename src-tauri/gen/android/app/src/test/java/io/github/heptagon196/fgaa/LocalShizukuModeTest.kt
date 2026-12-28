package io.github.heptagon196.fgaa

import android.content.Context
import android.content.ContextWrapper
import org.junit.After
import org.junit.Assert.*
import org.junit.Test

class LocalShizukuModeTest {
    @Test
    fun longWaitsBackOffButDetectionAndPreviewRemainFast() {
        val cadence = LocalShizukuPreviewCadence()
        assertEquals(100L, cadence.pollIntervalMs(true, false, 1000))
        assertEquals(300L, cadence.pollIntervalMs(true, false, 4000))
        assertEquals(100L, cadence.pollIntervalMs(true, true, 4100))
        cadence.setExternalWindow(4200, 1000)
        assertEquals(100L, cadence.pollIntervalMs(true, false, 4300))
        assertEquals(300L, cadence.pollIntervalMs(true, false, 5300))
        assertTrue(cadence.onInteraction(5310))
        assertEquals(100L, cadence.pollIntervalMs(true, false, 5320))
        assertFalse(cadence.onInteraction(5330))
        assertEquals(500L, cadence.pollIntervalMs(false, false, 5400))
        assertEquals(100L, cadence.pollIntervalMs(true, false, 5500))
    }

    @Test
    fun mirrorConvertsOnlyLatestOnDemandAndClosesEveryImage() {
        var closed = 0
        var converted = 0
        class Sample(val id: Int) : AutoCloseable {
            override fun close() { closed++ }
        }
        val mirror = LatestMirrorImage<Sample>()
        repeat(60) { index ->
            mirror.offer(Sample(index))
            if (index % 10 == 9) {
                assertTrue(mirror.pending)
                assertEquals(index, mirror.consume { converted++; it.id })
                assertNull(mirror.consume { converted++; it.id })
            }
        }
        assertEquals(6, converted)
        assertEquals(60, closed)
        mirror.offer(Sample(60))
        mirror.close()
        assertFalse(mirror.pending)
        assertEquals(61, closed)
    }


    @After
    fun cleanupOwnerTracker() {
        CaptureOwnerTracker.reset()
    }

    private fun allocateStubContext(): Context {
        val unsafeClass = Class.forName("sun.misc.Unsafe")
        val theUnsafe = unsafeClass.getDeclaredField("theUnsafe").apply { isAccessible = true }.get(null)
        val allocateInstance = unsafeClass.getMethod("allocateInstance", Class::class.java)
        return allocateInstance.invoke(theUnsafe, ContextWrapper::class.java) as Context
    }

    // -------------------------------------------------------------------------
    // 1. Isolation & Anti-Mis-Tap Boundaries
    // -------------------------------------------------------------------------

    @Test
    fun virtualInputRejectsDefaultDisplayWhenNotExplicitlyAllowed() {
        val ctx = allocateStubContext()
        val exDefault = assertThrows(IllegalStateException::class.java) {
            VirtualInput(ctx, displayId = 0, width = 1080, height = 1920, allowDefaultDisplay = false)
        }
        assertTrue(exDefault.message.orEmpty().contains("default-display", ignoreCase = true))

        val exDefaultImplicit = assertThrows(IllegalStateException::class.java) {
            VirtualInput(ctx, displayId = 0, width = 1080, height = 1920)
        }
        assertTrue(exDefaultImplicit.message.orEmpty().contains("default-display", ignoreCase = true))

        val exNonZero = assertThrows(IllegalStateException::class.java) {
            VirtualInput(ctx, displayId = 5, width = 1080, height = 1920, allowDefaultDisplay = true)
        }
        assertTrue(exNonZero.message.orEmpty().contains("display 0", ignoreCase = true))
    }

    @Test
    fun virtualInputValidateDisplayTargetAndVirtualTouchPlanIsolation() {
        // Independent virtual display MUST reject displayId == 0.
        assertThrows(IllegalStateException::class.java) {
            VirtualInput.validateDisplayTarget(displayId = 0, allowDefaultDisplay = false)
        }
        assertThrows(IllegalStateException::class.java) {
            VirtualInput.validateDisplayTarget(displayId = -1, allowDefaultDisplay = false)
        }
        // Independent virtual display allows displayId > 0.
        VirtualInput.validateDisplayTarget(displayId = 12, allowDefaultDisplay = false)

        // Default-display Shizuku input allows ONLY displayId == 0 and rejects any secondary display.
        VirtualInput.validateDisplayTarget(displayId = 0, allowDefaultDisplay = true)
        assertThrows(IllegalStateException::class.java) {
            VirtualInput.validateDisplayTarget(displayId = 12, allowDefaultDisplay = true)
        }

        // VirtualTouchPlan respects allowDefaultDisplay strictly.
        val defaultArgs = LocalTouchArgs().apply {
            displayId = 0; width = 1080; height = 1920; method = 6; contact = 0; x = 100; y = 200
        }
        assertThrows(IllegalArgumentException::class.java) {
            VirtualTouchPlan.create(defaultArgs, 1080, 1920, 0, emptyMap(), allowDefaultDisplay = false)
        }
        val localPlan = VirtualTouchPlan.create(defaultArgs, 1080, 1920, 0, emptyMap(), allowDefaultDisplay = true)
        assertEquals(0, localPlan.action)
        assertEquals(TouchPoint(100, 200), localPlan.next[0])

        val secondaryArgs = LocalTouchArgs().apply {
            displayId = 5; width = 1080; height = 1920; method = 6; contact = 0; x = 100; y = 200
        }
        assertThrows(IllegalArgumentException::class.java) {
            VirtualTouchPlan.create(secondaryArgs, 1080, 1920, 5, emptyMap(), allowDefaultDisplay = true)
        }
    }

    @Test
    fun captureOwnerTrackerTracksBackendSessionDisplayAndDrainingWithoutCrossingBackends() {
        CaptureOwnerTracker.reset()
        assertEquals(CaptureBackendKind.NONE, CaptureOwnerTracker.currentBackend())

        // Start LOCAL_SHIZUKU on display 0, session 10
        CaptureOwnerTracker.recordOwner(CaptureBackendKind.LOCAL_SHIZUKU, session = 10, displayId = 0)
        assertTrue(CaptureOwnerTracker.isOwner(CaptureBackendKind.LOCAL_SHIZUKU, 10))
        assertFalse(CaptureOwnerTracker.isOwner(CaptureBackendKind.LOCAL_SHIZUKU, 9))
        assertFalse(CaptureOwnerTracker.isOwner(CaptureBackendKind.LOCAL_ACCESSIBILITY, 10))
        assertTrue(CaptureOwnerTracker.isLocalShizukuOwner())
        assertFalse(CaptureOwnerTracker.isVirtualOwner())

        // Stop LOCAL_SHIZUKU -> draining ownership stays LOCAL_SHIZUKU so delayed release never crosses to accessibility.
        CaptureOwnerTracker.markDraining(CaptureBackendKind.LOCAL_SHIZUKU, session = 10, displayId = 0)
        assertEquals(CaptureBackendKind.NONE, CaptureOwnerTracker.currentBackend())
        assertFalse(CaptureOwnerTracker.isOwner(CaptureBackendKind.LOCAL_SHIZUKU, 10))
        assertEquals(CaptureBackendKind.LOCAL_SHIZUKU, CaptureOwnerTracker.effectiveBackendForRelease())
        assertTrue(CaptureOwnerTracker.isLocalShizukuOwner())
        assertFalse(CaptureOwnerTracker.isLocalAccessibilityOwner())

        // Switch to VIRTUAL_SHIZUKU on display 25, session 11 -> old session 10 is rejected.
        CaptureOwnerTracker.recordOwner(CaptureBackendKind.VIRTUAL_SHIZUKU, session = 11, displayId = 25)
        assertFalse(CaptureOwnerTracker.isOwner(CaptureBackendKind.LOCAL_SHIZUKU, 10))
        assertTrue(CaptureOwnerTracker.isOwner(CaptureBackendKind.VIRTUAL_SHIZUKU, 11))
        assertTrue(CaptureOwnerTracker.isVirtualOwner())
        assertFalse(CaptureOwnerTracker.isLocalShizukuOwner())

        // Switch to LOCAL_ACCESSIBILITY on display 0, session 12 -> virtual session 11 is rejected.
        CaptureOwnerTracker.markDraining(CaptureBackendKind.VIRTUAL_SHIZUKU, session = 11, displayId = 25)
        assertTrue(CaptureOwnerTracker.isVirtualOwner())
        CaptureOwnerTracker.recordOwner(CaptureBackendKind.LOCAL_ACCESSIBILITY, session = 12, displayId = 0)
        assertTrue(CaptureOwnerTracker.isLocalAccessibilityOwner())
        assertFalse(CaptureOwnerTracker.isVirtualOwner())
        assertFalse(CaptureOwnerTracker.isOwner(CaptureBackendKind.VIRTUAL_SHIZUKU, 11))
    }

    // -------------------------------------------------------------------------
    // 2. 3-Tier Capture Fallback & Resource Cleanup
    // -------------------------------------------------------------------------

    private class FakeTierDriver(
        override val tier: LocalShizukuCaptureTier,
        override val isEventDriven: Boolean = false,
        private val onStart: () -> Unit = {},
        private val onCapture: (Int, Int) -> GrabbedFrame,
    ) : DefaultDisplayTierDriver {
        var startCalls = 0
        var releaseCalls = 0

        override fun start(width: Int, height: Int, densityDpi: Int, rotation: Int) {
            startCalls++
            onStart()
        }

        override fun captureFrame(expectedWidth: Int, expectedHeight: Int): GrabbedFrame =
            onCapture(expectedWidth, expectedHeight)

        override fun release() {
            releaseCalls++
        }
    }

    private fun validFrame(w: Int, h: Int): GrabbedFrame =
        GrabbedFrame(width = w, height = h, bgr = ByteArray(w * h * 3) { 0x42 })

    @Test
    fun tierFallbackCleansUpTemporaryResourcesAndStepsDownFromTier1ToTier2ToTier3() {
        val t1 = FakeTierDriver(
            tier = LocalShizukuCaptureTier.MIRROR_SURFACE,
            isEventDriven = true,
            onStart = { throw SecurityException("Mirroring blocked by ROM") },
            onCapture = { w, h -> validFrame(w, h) },
        )
        val t2 = FakeTierDriver(
            tier = LocalShizukuCaptureTier.SYSTEM_SCREEN_CAPTURE,
            onStart = { throw NoSuchMethodError("ScreenCapture.captureDisplay signature changed") },
            onCapture = { w, h -> validFrame(w, h) },
        )
        val t3 = FakeTierDriver(
            tier = LocalShizukuCaptureTier.SCREENCAP_RAW,
            onCapture = { w, h -> validFrame(w, h) },
        )

        val orchestrator = LocalCaptureTierOrchestrator(listOf(t1, t2, t3))
        val result = orchestrator.start(preferredTier = 0, width = 640, height = 360, densityDpi = 320, rotation = 0)

        assertEquals(LocalShizukuCaptureTier.SCREENCAP_RAW, result.tier)
        assertEquals(LocalShizukuCaptureTier.SCREENCAP_RAW, orchestrator.activeTier)
        assertEquals(1, t1.startCalls)
        assertEquals(1, t1.releaseCalls) // Tier 1 temporary resources cleaned up before moving on.
        assertEquals(1, t2.startCalls)
        assertEquals(1, t2.releaseCalls) // Tier 2 temporary resources cleaned up before moving on.
        assertEquals(1, t3.startCalls)
        assertEquals(0, t3.releaseCalls)
        assertEquals(2, result.fallbackReasons.size)
        assertEquals(640 * 360 * 3, result.firstFrame.bgr.size)
    }

    @Test
    fun tier1InvalidFirstFrameTriggersCleanupAndFallbackToTier2() {
        val t1 = FakeTierDriver(
            tier = LocalShizukuCaptureTier.MIRROR_SURFACE,
            onCapture = { _, _ -> GrabbedFrame(width = 100, height = 100, bgr = ByteArray(100 * 100 * 3)) },
        )
        val t2 = FakeTierDriver(
            tier = LocalShizukuCaptureTier.SYSTEM_SCREEN_CAPTURE,
            onCapture = { w, h -> validFrame(w, h) },
        )
        val orchestrator = LocalCaptureTierOrchestrator(listOf(t1, t2))
        val result = orchestrator.start(preferredTier = 0, width = 640, height = 360, densityDpi = 320, rotation = 0)

        assertEquals(LocalShizukuCaptureTier.SYSTEM_SCREEN_CAPTURE, result.tier)
        assertEquals(1, t1.releaseCalls)
        assertEquals(1, t2.startCalls)
    }

    @Test
    fun allTiersFailingReportsClearErrorAndNeverPseudoSucceeds() {
        val t1 = FakeTierDriver(LocalShizukuCaptureTier.MIRROR_SURFACE, onStart = { throw SecurityException("no mirror") }, onCapture = { w, h -> validFrame(w, h) })
        val t2 = FakeTierDriver(LocalShizukuCaptureTier.SYSTEM_SCREEN_CAPTURE, onStart = { throw NoSuchMethodError("no captureDisplay") }, onCapture = { w, h -> validFrame(w, h) })
        val t3 = FakeTierDriver(LocalShizukuCaptureTier.SCREENCAP_RAW, onCapture = { _, _ -> error("screencap exited 1") })

        val orchestrator = LocalCaptureTierOrchestrator(listOf(t1, t2, t3))
        val ex = assertThrows(IllegalStateException::class.java) {
            orchestrator.start(preferredTier = 0, width = 640, height = 360, densityDpi = 320, rotation = 0)
        }
        assertEquals(LocalShizukuCaptureTier.NONE, orchestrator.activeTier)
        assertNull(orchestrator.activeDriver)
        assertTrue(ex.message.orEmpty().contains("MIRROR_SURFACE"))
        assertTrue(ex.message.orEmpty().contains("SYSTEM_SCREEN_CAPTURE"))
        assertTrue(ex.message.orEmpty().contains("SCREENCAP_RAW"))
        assertEquals(1, t1.releaseCalls)
        assertEquals(1, t2.releaseCalls)
        assertEquals(1, t3.releaseCalls)
    }

    @Test
    fun flagSecureErrorDoesNotTriggerFallbackLoop() {
        val t1 = FakeTierDriver(
            tier = LocalShizukuCaptureTier.MIRROR_SURFACE,
            onCapture = { _, _ -> throw SecureSurfaceException("FLAG_SECURE banking screen") },
        )
        val t2 = FakeTierDriver(
            tier = LocalShizukuCaptureTier.SYSTEM_SCREEN_CAPTURE,
            onCapture = { w, h -> validFrame(w, h) },
        )
        val orchestrator = LocalCaptureTierOrchestrator(listOf(t1, t2))
        assertThrows(SecureSurfaceException::class.java) {
            orchestrator.start(preferredTier = 0, width = 640, height = 360, densityDpi = 320, rotation = 0)
        }
        assertEquals(1, t1.releaseCalls)
        assertEquals(0, t2.startCalls) // Never looped into lower tier on FLAG_SECURE.
    }

    // -------------------------------------------------------------------------
    // 3. Anti-Self-Tap Barrier
    // -------------------------------------------------------------------------

    @Test
    fun antiSelfTapHidesAndWaitsOnOverlapHasZeroDelayOutsideAndRestoresAfterAllContactsLift() {
        var hideCount = 0
        var restoreCount = 0
        val sleepDurations = mutableListOf<Long>()
        var pendingRestoreAction: (() -> Unit)? = null
        var scheduledRestoreDelay: Long = -1L

        val barrier = AntiSelfTapBarrier(
            hideWaitMs = 90L,
            restoreDelayMs = 100L,
            onHide = {
                hideCount++
                true
            },
            onSleep = { ms -> sleepDurations.add(ms) },
            onScheduleRestore = { delayMs, action ->
                scheduledRestoreDelay = delayMs
                pendingRestoreAction = action
            },
            onCancelScheduledRestore = {
                pendingRestoreAction = null
            },
            onRestore = { restoreCount++ },
        )

        val bounds = OverlayBounds(left = 100, top = 200, right = 180, bottom = 260)
        val marginPx = 12 // e.g. 4dp at 3.0 density

        // Non-overlapping tap -> zero wait, no hide.
        val outside = barrier.beforeTouch(method = 6, x = 500, y = 500, bounds = bounds, marginPx = marginPx)
        assertFalse(outside.overlapped)
        assertFalse(outside.triggeredHide)
        assertEquals(0L, outside.waitMs)
        assertEquals(0, hideCount)
        assertTrue(sleepDurations.isEmpty())

        // Overlapping within 4dp margin (x = 90 is within [100-12, 180+12]) -> hides and waits 90ms.
        val overlappingDown = barrier.beforeTouch(method = 6, x = 90, y = 210, bounds = bounds, marginPx = marginPx)
        assertTrue(overlappingDown.overlapped)
        assertTrue(overlappingDown.triggeredHide)
        assertEquals(90L, overlappingDown.waitMs)
        assertEquals(1, hideCount)
        assertEquals(listOf(90L), sleepDurations)
        assertTrue(barrier.isHiddenForTouch)

        // Subsequent TOUCH_MOVE while already hidden -> NO duplicate hide or sleep.
        val overlappingMove = barrier.beforeTouch(method = 7, x = 120, y = 230, bounds = bounds, marginPx = marginPx)
        assertFalse(overlappingMove.triggeredHide)
        assertEquals(0L, overlappingMove.waitMs)
        assertEquals(1, hideCount)
        assertEquals(1, sleepDurations.size)

        // Multi-touch: first finger lifts, 1 contact still held -> must NOT schedule restore yet.
        barrier.onContactsUpdated(activeContacts = 1)
        assertNull(pendingRestoreAction)
        assertEquals(0, restoreCount)
        assertTrue(barrier.isHiddenForTouch)

        // Last finger lifts -> schedules restore with 100ms delay.
        barrier.onContactsUpdated(activeContacts = 0)
        assertEquals(100L, scheduledRestoreDelay)
        assertNotNull(pendingRestoreAction)
        assertEquals(0, restoreCount)

        // Executing scheduled restore restores the floating button.
        pendingRestoreAction!!.invoke()
        assertEquals(1, restoreCount)
        assertFalse(barrier.isHiddenForTouch)
    }

    @Test
    fun antiSelfTapBarrierBlocksWorkbenchCoversAllOverlayRegionsRefuses500msMainThreadStallAndBindsGeneration() {
        // 1. Workbench interactive -> HARD BLOCKS display-0 touch immediately (Astra P1 #5).
        val sleepLog = mutableListOf<Long>()
        val restoredGenerations = mutableListOf<Long>()
        var scheduledRestore: (() -> Unit)? = null
        val singleMainThread = java.util.concurrent.Executors.newSingleThreadExecutor()

        try {
            // Fault injection: simulate main thread blocked for 500ms while barrier awaits 250ms timeout!
            val blockEntered = java.util.concurrent.CountDownLatch(1)
            val releaseMain = java.util.concurrent.CountDownLatch(1)

            var forceBlockedMain = false
            val barrier = AntiSelfTapBarrier(
                hideWaitMs = 90L,
                restoreDelayMs = 100L,
                onHide = {
                    if (!forceBlockedMain) {
                        true
                    } else {
                        AntiSelfTapBarrier.hideSynchronouslyWithTimeout(
                            timeoutMs = AntiSelfTapBarrier.HIDE_SYNC_TIMEOUT_MS,
                            isMainThread = false,
                            postToMain = { runnable ->
                                singleMainThread.execute(runnable)
                                true
                            },
                            hideAction = { true },
                        )
                    }
                },
                onSleep = { ms -> sleepLog.add(ms) },
                onScheduleRestore = { _, action -> scheduledRestore = action },
                onCancelScheduledRestore = { scheduledRestore = null },
                onRestore = { gen -> restoredGenerations.add(gen) },
            )

            val panelBounds = OverlayBounds(left = 20, top = 100, right = 120, bottom = 180)
            val remoteBadgeBounds = OverlayBounds(left = 1800, top = 20, right = 2100, bottom = 80)

            // Workbench open -> blocked even when touch is far away from panel & badge!
            val workbenchDecision = barrier.beforeTouch(
                method = 6,
                x = 900,
                y = 500,
                overlayRegions = listOf(panelBounds, remoteBadgeBounds),
                marginPx = 12,
                workbenchInteractive = true,
            )
            assertTrue(workbenchDecision.blocked)
            assertEquals(AntiSelfTapBarrier.REASON_WORKBENCH_INTERACTIVE, workbenchDecision.blockReason)
            assertFalse(barrier.isHiddenForTouch)

            // 2. 500ms main-thread block fault injection -> hideSynchronouslyWithTimeout times out at 250ms & refuses touch!
            forceBlockedMain = true
            singleMainThread.execute {
                blockEntered.countDown()
                runCatching { releaseMain.await(500, java.util.concurrent.TimeUnit.MILLISECONDS) }
            }
            assertTrue(blockEntered.await(2, java.util.concurrent.TimeUnit.SECONDS))
            val t0 = System.nanoTime()
            val timedOutDecision = barrier.beforeTouch(
                method = 6,
                x = 1850,
                y = 50, // overlaps RemoteSessionBadgeOverlay!
                overlayRegions = listOf(panelBounds, remoteBadgeBounds),
                marginPx = 12,
                workbenchInteractive = false,
            )
            val elapsedMs = (System.nanoTime() - t0) / 1_000_000L
            releaseMain.countDown()

            assertTrue("Expected timeout refusal when main thread stalls 500ms", timedOutDecision.blocked)
            assertEquals(AntiSelfTapBarrier.REASON_HIDE_TIMEOUT, timedOutDecision.blockReason)
            assertEquals(0L, timedOutDecision.waitMs)
            assertFalse("Failed hide must NOT mark overlay as hidden", barrier.isHiddenForTouch)
            assertTrue("Expected wait near 250ms timeout (actual=${elapsedMs}ms)", elapsedMs >= 200L)

            // 3. Normal overlap with RemoteSessionBadgeOverlay succeeds & binds restore to generation!
            forceBlockedMain = false
            val badgeOverlap = barrier.beforeTouch(
                method = 6,
                x = 1900,
                y = 40,
                overlayRegions = listOf(panelBounds, remoteBadgeBounds),
                marginPx = 12,
                workbenchInteractive = false,
            )
            assertFalse(badgeOverlap.blocked)
            assertTrue(badgeOverlap.overlapped)
            assertTrue(badgeOverlap.triggeredHide)
            assertEquals(90L, badgeOverlap.waitMs)
            assertTrue(barrier.isHiddenForTouch)

            barrier.onContactsUpdated(0)
            val staleRestore = scheduledRestore
            assertNotNull(staleRestore)

            // Host switches before scheduled restore runs -> generation advances; stale restore MUST be ignored!
            barrier.reset(nextGeneration = barrier.generation + 1L)
            staleRestore!!.invoke()
            assertTrue("Stale restore from prior host generation must NOT run", restoredGenerations.isEmpty())
        } finally {
            singleMainThread.shutdownNow()
        }
    }

    @Test
    fun atomicDualHostTransitionMatrixNeverLeaksOrSkipsDestroyAcrossAllSixScenarios() {
        // Astra P1 #3: full combined transition matrix on OverlayCoordinatorState + OverlayCoordinatorDriver.
        data class FakeHost(val name: String, var alive: Boolean = true)
        data class FakeControls(val host: FakeHost, val generation: Long, var workbenchOpen: Boolean = false, var destroyed: Boolean = false)

        val state = OverlayCoordinatorState<FakeHost>()
        val created = mutableListOf<FakeControls>()
        val destroyed = mutableListOf<FakeControls>()
        var clearedToNoneCount = 0
        val generationsObserved = mutableListOf<Long>()

        val driver = OverlayCoordinatorDriver<FakeHost, FakeControls>(
            isHostAlive = { it.alive },
            onBeforeSwitch = { gen -> generationsObserved.add(gen) },
            onDestroyInstance = { ctrl ->
                ctrl.workbenchOpen = false
                ctrl.destroyed = true
                destroyed.add(ctrl)
            },
            onCreateInstance = { host, gen ->
                // Invariant: at most ONE live non-destroyed controls instance at any instant!
                assertTrue("Previous controls must be destroyed BEFORE creating replacement", created.all { it.destroyed })
                FakeControls(host, gen).also { created.add(it) }
            },
            onRefreshInstance = {},
            onClearedToNone = { clearedToNoneCount++ },
        )

        val a11yHost = FakeHost("Accessibility")
        val svcHost = FakeHost("ShizukuService")

        // Scenario 1: Accessibility active -> switch to Shizuku Service (atomic registerServiceHost)
        driver.applyTransition(state.registerAccessibilityHost(a11yHost))
        driver.applyTransition(state.setLocalAccessibilityCaptureActive(true))
        assertSame(a11yHost, driver.activeHost)
        assertEquals(1, created.size)
        val firstA11yCtrl = driver.activeInstance!!

        // Open workbench before switching to Shizuku (Scenario 6: host switch while workbench open!)
        firstA11yCtrl.workbenchOpen = true
        driver.applyTransition(state.registerServiceHost(svcHost, overlayGranted = true))
        driver.applyTransition(state.setLocalShizukuState(active = true, overlayGranted = true))
        assertTrue("Old Accessibility controls & workbench MUST be destroyed on switch to Shizuku", firstA11yCtrl.destroyed)
        assertFalse(firstA11yCtrl.workbenchOpen)
        assertSame(svcHost, driver.activeHost)
        val svcCtrl = driver.activeInstance!!
        assertEquals(2, created.size)

        // Scenario 5: Duplicate register of the SAME Service host -> MUST NOT recreate or destroy!
        val dupApplied = driver.applyTransition(state.registerServiceHost(svcHost, overlayGranted = true))
        assertFalse("Duplicate register of same active host must be a no-op", dupApplied)
        assertSame(svcCtrl, driver.activeInstance)
        assertFalse(svcCtrl.destroyed)
        assertEquals(2, created.size)

        // Scenario 3: Shizuku overlay permission revoked while Accessibility host online -> falls back to Accessibility!
        driver.applyTransition(state.setOverlayPermissionGranted(false))
        assertTrue("Shizuku controls MUST be destroyed when overlay permission revoked", svcCtrl.destroyed)
        assertSame(a11yHost, driver.activeHost)
        val fallbackA11yCtrl = driver.activeInstance!!
        assertEquals(3, created.size)

        // Re-grant permission -> switches back to Shizuku Service!
        driver.applyTransition(state.setOverlayPermissionGranted(true))
        assertTrue(fallbackA11yCtrl.destroyed)
        assertSame(svcHost, driver.activeHost)
        val svcCtrl2 = driver.activeInstance!!

        // Scenario 4 (the EXACT bug Astra #3 found!): Service directly destroyed via unregisterServiceHost
        // while localAccessibilityCaptureActive = false -> MUST atomically reconcile & destroy svcCtrl2!
        driver.applyTransition(state.setLocalAccessibilityCaptureActive(false))
        val unregTx = state.unregisterServiceHost(svcHost)!!
        assertTrue("Atomic unregisterServiceHost must report changed=true", unregTx.changed)
        assertEquals(OverlayHostType.NONE, unregTx.nextType)
        driver.applyTransition(unregTx)
        assertTrue("Old Service RunControls MUST be destroyed on Service onDestroy!", svcCtrl2.destroyed)
        assertNull(driver.activeHost)
        assertNull(driver.activeInstance)
        assertEquals(1, clearedToNoneCount)

        // Scenario 2: Shizuku -> Accessibility handoff when Service dies while Accessibility capture IS active
        driver.applyTransition(state.setLocalAccessibilityCaptureActive(true))
        val a11yAgain = driver.activeInstance!!
        assertSame(a11yHost, driver.activeHost)
        driver.applyTransition(state.registerServiceHost(svcHost, overlayGranted = true))
        driver.applyTransition(state.setLocalShizukuState(active = true, overlayGranted = true))
        assertTrue(a11yAgain.destroyed)
        val svcCtrl3 = driver.activeInstance!!
        driver.applyTransition(state.unregisterServiceHost(svcHost)!!)
        assertTrue(svcCtrl3.destroyed)
        assertSame(a11yHost, driver.activeHost)
        assertFalse(driver.activeInstance!!.destroyed)

        // Verify generations strictly increased on every transition
        assertTrue(generationsObserved.zipWithNext().all { (a, b) -> b > a })
    }

    // -------------------------------------------------------------------------
    // 4. Dual Floating Button Mutual Exclusion
    // -------------------------------------------------------------------------

    @Test
    fun singleFloatingButtonGuaranteeHandsOffBetweenAccessibilityAndLocalShizuku() {
        val state = OverlayCoordinatorState<String>()
        val a11yHost = "AccessibilityOverlayHost"
        val svcHost = "ServiceOverlayHost"

        // 1. Accessibility service comes online WITHOUT active local capture -> MUST stay NONE.
        val t1 = state.setAccessibilityHost(a11yHost)
        assertFalse(t1.changed)
        assertNull(t1.nextHost)
        assertEquals(OverlayHostType.NONE, t1.nextType)

        // 2. Local accessibility capture starts -> activates ACCESSIBILITY_OVERLAY.
        val t2 = state.setLocalAccessibilityCaptureActive(true)
        assertTrue(t2.changed)
        assertNull(t2.previousHost)
        assertEquals(a11yHost, t2.nextHost)
        assertEquals(OverlayHostType.ACCESSIBILITY_OVERLAY, t2.nextType)

        // 3. Local accessibility capture stops -> MUST return to NONE even though a11yHost stays registered.
        val t3 = state.setLocalAccessibilityCaptureActive(false)
        assertTrue(t3.changed)
        assertEquals(a11yHost, t3.previousHost)
        assertNull(t3.nextHost)
        assertEquals(OverlayHostType.NONE, t3.nextType)

        // 4. LocalShizukuSessionService registers AND LOCAL_SHIZUKU becomes active with overlay granted.
        val t4a = state.setServiceHost(svcHost)
        assertFalse(t4a.changed)
        assertEquals(OverlayHostType.NONE, state.activeHostType)
        val t4b = state.setLocalShizukuState(active = true, overlayGranted = true)
        assertTrue(t4b.changed)
        assertNull(t4b.previousHost)
        assertEquals(svcHost, t4b.nextHost)
        assertEquals(OverlayHostType.APPLICATION_OVERLAY, t4b.nextType)

        // 5. LOCAL_SHIZUKU stops while a11yHost is STILL online (but local capture inactive) -> MUST return to NONE (never linger!).
        val t5 = state.setLocalShizukuState(active = false, overlayGranted = true)
        assertTrue(t5.changed)
        assertEquals(svcHost, t5.previousHost)
        assertNull(t5.nextHost)
        assertEquals(OverlayHostType.NONE, t5.nextType)

        // 6. LOCAL_SHIZUKU starts WITHOUT overlay permission granted while a11yHost is online -> fallback to ACCESSIBILITY_OVERLAY.
        val t6 = state.setLocalShizukuState(active = true, overlayGranted = false)
        assertTrue(t6.changed)
        assertEquals(a11yHost, t6.nextHost)
        assertEquals(OverlayHostType.ACCESSIBILITY_OVERLAY, t6.nextType)

        // 7. User later grants overlay permission -> seamlessly hands off from a11yHost to svcHost (never two buttons).
        val t7 = state.setOverlayPermissionGranted(true)
        assertTrue(t7.changed)
        assertEquals(a11yHost, t7.previousHost)
        assertEquals(svcHost, t7.nextHost)
        assertEquals(OverlayHostType.APPLICATION_OVERLAY, t7.nextType)

        // 8. LOCAL_SHIZUKU disconnects again -> back to NONE.
        val t8 = state.setLocalShizukuState(active = false, overlayGranted = true)
        assertTrue(t8.changed)
        assertEquals(svcHost, t8.previousHost)
        assertNull(t8.nextHost)
        assertEquals(OverlayHostType.NONE, t8.nextType)
    }

    // -------------------------------------------------------------------------
    // 5. Overlay Visibility Policy & Accessibility Window Event Filtering
    // -------------------------------------------------------------------------

    @Test
    fun overlayVisibilityPolicyShowsOnlyForFgoWhenInteractiveUnlockedAndNotHidden() {
        val nonFgoPackages = listOf(
            null,
            "",
            "   ",
            OverlayVisibilityPolicy.OWNER_PACKAGE,
            "com.miui.home",
            "com.google.android.apps.nexuslauncher",
            "com.tencent.mm",
            "com.android.settings",
            "com.android.systemui",
        )
        for (pkg in nonFgoPackages) {
            assertFalse(
                "Expected non-FGO package '$pkg' to hide overlay",
                OverlayVisibilityPolicy.shouldShowOverlay(
                    foregroundPackage = pkg,
                    screenInteractive = true,
                    screenLocked = false,
                    inputHidden = false,
                    barrierHidden = false,
                    bridgeOverlayHidden = false,
                ),
            )
        }

        val allKnownFgoPackages = listOf(
            "com.bilibili.fatego",
            "com.bilibili.fatego.sharejoy",
            "com.bilibili.fgo.mi",
            "com.bilibili.fgo.uc",
            "com.bilibili.fgo.vivo",
            "com.bilibili.fgo.m4399",
            "com.tencent.tmgp.fgo",
            "com.bilibili.uo.fatego",
            "com.aniplex.fategrandorder",
            "io.rayshift.betterfgo",
            "com.aniplex.fategrandorder.en",
            "io.rayshift.betterfgo.en",
            "com.komoe.fgomycard",
            "com.xiaomeng.fategrandorder",
            "com.netmarble.fgok",
        )
        for (pkg in allKnownFgoPackages) {
            assertTrue(
                "Expected FGO package '$pkg' to be recognized",
                OverlayVisibilityPolicy.isFgoPackage(pkg),
            )
            assertTrue(
                "Expected FGO package '$pkg' to show overlay when interactive & unlocked",
                OverlayVisibilityPolicy.shouldShowOverlay(
                    foregroundPackage = pkg,
                    screenInteractive = true,
                    screenLocked = false,
                    inputHidden = false,
                    barrierHidden = false,
                    bridgeOverlayHidden = false,
                ),
            )
        }

        // Custom targetPackage allowed for non-owner packages, rejected for FGAA itself.
        assertTrue(
            OverlayVisibilityPolicy.shouldShowOverlay(
                foregroundPackage = "com.custom.fgo.clone",
                screenInteractive = true,
                screenLocked = false,
                inputHidden = false,
                barrierHidden = false,
                bridgeOverlayHidden = false,
                targetPackage = "com.custom.fgo.clone",
            ),
        )
        assertFalse(
            OverlayVisibilityPolicy.isFgoPackage(
                packageName = OverlayVisibilityPolicy.OWNER_PACKAGE,
                targetPackage = OverlayVisibilityPolicy.OWNER_PACKAGE,
            ),
        )

        // Screen off, lockscreen, or any temporary hide flag suppresses overlay even over FGO.
        assertFalse(
            OverlayVisibilityPolicy.shouldShowOverlay(
                foregroundPackage = "com.bilibili.fatego",
                screenInteractive = false,
                screenLocked = false,
                inputHidden = false,
                barrierHidden = false,
                bridgeOverlayHidden = false,
            ),
        )
        assertFalse(
            OverlayVisibilityPolicy.shouldShowOverlay(
                foregroundPackage = "com.bilibili.fatego",
                screenInteractive = true,
                screenLocked = true,
                inputHidden = false,
                barrierHidden = false,
                bridgeOverlayHidden = false,
            ),
        )
        assertFalse(
            OverlayVisibilityPolicy.shouldShowOverlay(
                foregroundPackage = "com.bilibili.fatego",
                screenInteractive = true,
                screenLocked = false,
                inputHidden = true,
                barrierHidden = false,
                bridgeOverlayHidden = false,
            ),
        )
        assertFalse(
            OverlayVisibilityPolicy.shouldShowOverlay(
                foregroundPackage = "com.bilibili.fatego",
                screenInteractive = true,
                screenLocked = false,
                inputHidden = false,
                barrierHidden = true,
                bridgeOverlayHidden = false,
            ),
        )
        assertFalse(
            OverlayVisibilityPolicy.shouldShowOverlay(
                foregroundPackage = "com.bilibili.fatego",
                screenInteractive = true,
                screenLocked = false,
                inputHidden = false,
                barrierHidden = false,
                bridgeOverlayHidden = true,
            ),
        )
    }

    @Test
    fun accessibilityWindowEventFilterIgnoresTransientOverlaysAndImeButTracksAppSwitches() {
        val owner = OverlayVisibilityPolicy.OWNER_PACKAGE

        // Ignored: empty package, own floating overlays/dialogs/popups, IME, Toast, VolumeDialog.
        assertTrue(OverlayVisibilityPolicy.shouldIgnoreAccessibilityWindowEvent(owner, "", "android.widget.FrameLayout"))
        assertTrue(OverlayVisibilityPolicy.shouldIgnoreAccessibilityWindowEvent(owner, null, null))
        assertTrue(OverlayVisibilityPolicy.shouldIgnoreAccessibilityWindowEvent(owner, owner, "android.app.AlertDialog"))
        assertTrue(OverlayVisibilityPolicy.shouldIgnoreAccessibilityWindowEvent(owner, owner, "android.widget.LinearLayout"))
        assertTrue(OverlayVisibilityPolicy.shouldIgnoreAccessibilityWindowEvent(owner, owner, "android.widget.FrameLayout"))
        assertTrue(OverlayVisibilityPolicy.shouldIgnoreAccessibilityWindowEvent(owner, owner, "android.widget.PopupWindow\$PopupDecorView"))
        assertTrue(OverlayVisibilityPolicy.shouldIgnoreAccessibilityWindowEvent(owner, "com.google.android.inputmethod.latin", "android.inputmethodservice.SoftInputWindow"))
        assertTrue(OverlayVisibilityPolicy.shouldIgnoreAccessibilityWindowEvent(owner, "com.xiaomi.ime", "com.xiaomi.ime.InputView"))
        assertTrue(OverlayVisibilityPolicy.shouldIgnoreAccessibilityWindowEvent(owner, "com.example.keyboard", "com.example.SoftImeWindow"))
        assertTrue(OverlayVisibilityPolicy.shouldIgnoreAccessibilityWindowEvent(owner, "android", "android.widget.Toast\$TN"))
        assertTrue(OverlayVisibilityPolicy.shouldIgnoreAccessibilityWindowEvent(owner, "com.android.systemui", "com.android.systemui.volume.VolumeDialogImpl\$CustomDialog"))

        // Ignored: R8-obfuscated owner overlay classes, transient SystemUI overlays, and OEM Game Turbo/Space banners.
        assertTrue(OverlayVisibilityPolicy.shouldIgnoreAccessibilityWindowEvent(owner, owner, "x.a"))
        assertTrue(OverlayVisibilityPolicy.shouldIgnoreAccessibilityWindowEvent(owner, "com.android.systemui", "android.widget.FrameLayout"))
        assertTrue(OverlayVisibilityPolicy.shouldIgnoreAccessibilityWindowEvent(owner, "com.android.systemui", "com.android.systemui.statusbar.phone.StatusBarWindowView"))
        assertTrue(OverlayVisibilityPolicy.shouldIgnoreAccessibilityWindowEvent(owner, "com.miui.securitycenter", "android.widget.FrameLayout"))
        assertTrue(OverlayVisibilityPolicy.shouldIgnoreAccessibilityWindowEvent(owner, "com.xiaomi.joyose", "android.view.View"))
        assertTrue(OverlayVisibilityPolicy.shouldIgnoreAccessibilityWindowEvent(owner, "com.oplus.games", "android.widget.LinearLayout"))
        assertTrue(OverlayVisibilityPolicy.shouldIgnoreAccessibilityWindowEvent(owner, "com.vivo.game", "android.widget.FrameLayout"))
        assertTrue(OverlayVisibilityPolicy.shouldIgnoreAccessibilityWindowEvent(owner, "com.samsung.android.game.gametools", "android.widget.FrameLayout"))

        // NOT ignored: FGAA Activities, Keyguard lockscreen, OEM full Activity UIs, FGO, Launcher, WeChat, Settings.
        assertFalse(OverlayVisibilityPolicy.shouldIgnoreAccessibilityWindowEvent(owner, owner, "$owner.MainActivity"))
        assertFalse(OverlayVisibilityPolicy.shouldIgnoreAccessibilityWindowEvent(owner, owner, "$owner.CapturePermissionActivity"))
        assertFalse(OverlayVisibilityPolicy.shouldIgnoreAccessibilityWindowEvent(owner, "com.android.systemui", "com.android.systemui.keyguard.KeyguardViewMediator"))
        assertFalse(OverlayVisibilityPolicy.shouldIgnoreAccessibilityWindowEvent(owner, "com.miui.securitycenter", "com.miui.securityscan.MainActivity"))
        assertFalse(OverlayVisibilityPolicy.shouldIgnoreAccessibilityWindowEvent(owner, "com.bilibili.fatego", "com.unity3d.player.UnityPlayerActivity"))
        assertFalse(OverlayVisibilityPolicy.shouldIgnoreAccessibilityWindowEvent(owner, "com.miui.home", "com.miui.home.launcher.Launcher"))
        assertFalse(OverlayVisibilityPolicy.shouldIgnoreAccessibilityWindowEvent(owner, "com.tencent.mm", "com.tencent.mm.ui.LauncherUI"))
        assertFalse(OverlayVisibilityPolicy.shouldIgnoreAccessibilityWindowEvent(owner, "com.android.settings", "com.android.settings.Settings"))
        assertFalse(OverlayVisibilityPolicy.shouldIgnoreAccessibilityWindowEvent(owner, "com.miui.time", "com.miui.time.MainActivity"))
        assertFalse(OverlayVisibilityPolicy.shouldIgnoreAccessibilityWindowEvent(owner, "com.anime.player", "com.anime.player.PlayerActivity"))
    }

    @Test
    fun defaultDisplayForegroundSelectionSkipsVirtualEmptyAndFloatingTasks() {
        val tasks = listOf(
            // Virtual display task should be ignored for display 0
            ObservedTask(taskId = 1, displayId = 5, basePackage = "com.aniplex.fategrandorder", baseClass = "Main", topPackage = "com.aniplex.fategrandorder", topClass = "Main", numActivities = 1, isVisible = true, windowingMode = 1),
            // Empty task on display 0 should be ignored
            ObservedTask(taskId = 2, displayId = 0, basePackage = "com.miui.home", baseClass = "Launcher", topPackage = "com.miui.home", topClass = "Launcher", numActivities = 0, isVisible = true, windowingMode = 1),
            // MIUI freeform floating mini-window on top of FGO should be skipped in favor of visible fullscreen FGO
            ObservedTask(taskId = 3, displayId = 0, basePackage = "com.tencent.mm", baseClass = "Chat", topPackage = "com.tencent.mm", topClass = "Chat", numActivities = 1, isVisible = true, windowingMode = 5),
            // PiP window should also be skipped
            ObservedTask(taskId = 4, displayId = 0, basePackage = "tv.danmaku.bili", baseClass = "Pip", topPackage = "tv.danmaku.bili", topClass = "Pip", numActivities = 1, isVisible = true, windowingMode = 2),
            // Actual fullscreen visible FGO task
            ObservedTask(taskId = 5, displayId = 0, basePackage = "com.bilibili.fatego", baseClass = "Unity", topPackage = "com.bilibili.fatego", topClass = "Unity", numActivities = 1, isVisible = true, windowingMode = 1),
        )
        assertEquals("com.bilibili.fatego", OverlayVisibilityPolicy.selectDefaultDisplayForegroundPackage(tasks))

        // When user switches to FGAA fullscreen, it immediately reports FGAA.
        val inFgaa = listOf(
            ObservedTask(taskId = 10, displayId = 0, basePackage = OverlayVisibilityPolicy.OWNER_PACKAGE, baseClass = "MainActivity", topPackage = OverlayVisibilityPolicy.OWNER_PACKAGE, topClass = "MainActivity", numActivities = 1, isVisible = true, windowingMode = 1),
            ObservedTask(taskId = 5, displayId = 0, basePackage = "com.bilibili.fatego", baseClass = "Unity", topPackage = "com.bilibili.fatego", topClass = "Unity", numActivities = 1, isVisible = false, windowingMode = 1),
        )
        assertEquals(OverlayVisibilityPolicy.OWNER_PACKAGE, OverlayVisibilityPolicy.selectDefaultDisplayForegroundPackage(inFgaa))

        // OEM quirk: Launcher (HOME) stays visible=true in getRunningTasks ahead of focused fullscreen FGO -> MUST pick FGO!
        val homeAheadOfFgo = listOf(
            ObservedTask(taskId = 2, displayId = 0, basePackage = "com.miui.home", baseClass = "Launcher", topPackage = "com.miui.home", topClass = "Launcher", numActivities = 1, isVisible = true, windowingMode = 1, isFocused = false, activityType = OverlayVisibilityPolicy.ACTIVITY_TYPE_HOME),
            ObservedTask(taskId = 5, displayId = 0, basePackage = "com.bilibili.fatego", baseClass = "Unity", topPackage = "com.bilibili.fatego", topClass = "Unity", numActivities = 1, isVisible = true, windowingMode = 1, isFocused = true, activityType = OverlayVisibilityPolicy.ACTIVITY_TYPE_STANDARD),
        )
        assertEquals("com.bilibili.fatego", OverlayVisibilityPolicy.selectDefaultDisplayForegroundPackage(homeAheadOfFgo))

        // Authoritative focusedTask from getFocusedRootTaskInfo() wins even if tasks list puts Launcher first.
        val focusedFgo = ObservedTask(taskId = 5, displayId = 0, basePackage = "com.bilibili.fatego", baseClass = "Unity", topPackage = "com.bilibili.fatego", topClass = "Unity", numActivities = 1, isVisible = true, windowingMode = 1, isFocused = true, activityType = OverlayVisibilityPolicy.ACTIVITY_TYPE_STANDARD)
        assertEquals("com.bilibili.fatego", OverlayVisibilityPolicy.selectDefaultDisplayForegroundPackage(homeAheadOfFgo, focusedTask = focusedFgo))

        // Transient OEM Game Space / Game Turbo overlay claiming focus/visibility above visible FGO -> still returns FGO!
        val gameSpaceFocused = ObservedTask(taskId = 8, displayId = 0, basePackage = "com.oplus.games", baseClass = "Overlay", topPackage = "com.oplus.games", topClass = "Overlay", numActivities = 1, isVisible = true, windowingMode = 1, isFocused = true)
        val gameSpaceOverFgo = listOf(gameSpaceFocused, focusedFgo.copy(isFocused = false))
        assertEquals("com.bilibili.fatego", OverlayVisibilityPolicy.selectDefaultDisplayForegroundPackage(gameSpaceOverFgo, focusedTask = gameSpaceFocused))

        // Actually on Home Screen (FGO is NOT visible, or isVisible unknown/null with no focus) -> MUST return Launcher so button hides!
        val trulyOnHome = listOf(
            ObservedTask(taskId = 2, displayId = 0, basePackage = "com.miui.home", baseClass = "Launcher", topPackage = "com.miui.home", topClass = "Launcher", numActivities = 1, isVisible = true, windowingMode = 1, isFocused = true, activityType = OverlayVisibilityPolicy.ACTIVITY_TYPE_HOME),
            ObservedTask(taskId = 5, displayId = 0, basePackage = "com.bilibili.fatego", baseClass = "Unity", topPackage = "com.bilibili.fatego", topClass = "Unity", numActivities = 1, isVisible = false, windowingMode = 1, isFocused = false, activityType = OverlayVisibilityPolicy.ACTIVITY_TYPE_STANDARD),
        )
        assertEquals("com.miui.home", OverlayVisibilityPolicy.selectDefaultDisplayForegroundPackage(trulyOnHome))

        val homeWhenVisibilityUnknown = listOf(
            ObservedTask(taskId = 2, displayId = 0, basePackage = "com.oppo.launcher", baseClass = "Launcher", topPackage = "com.oppo.launcher", topClass = "Launcher", numActivities = 1, isVisible = null, windowingMode = 1, isFocused = null, activityType = OverlayVisibilityPolicy.ACTIVITY_TYPE_HOME),
            ObservedTask(taskId = 5, displayId = 0, basePackage = "com.bilibili.fatego", baseClass = "Unity", topPackage = "com.bilibili.fatego", topClass = "Unity", numActivities = 1, isVisible = null, windowingMode = 1, isFocused = null, activityType = OverlayVisibilityPolicy.ACTIVITY_TYPE_STANDARD),
        )
        assertEquals("com.oppo.launcher", OverlayVisibilityPolicy.selectDefaultDisplayForegroundPackage(homeWhenVisibilityUnknown))
    }

    // -------------------------------------------------------------------------
    // 6. Foreground App & Lockscreen Safety Guard
    // -------------------------------------------------------------------------

    @Test
    fun foregroundAppGuardProtectsLockscreenAndForeignAppsWhileAllowingGameAndSystemOverlays() {
        val guard = ForegroundAppGuard(
            ownerPackage = "io.github.heptagon196.fgaa",
            knownGamePackages = setOf("com.bilibili.fatego", "com.aniplex.fategrandorder"),
        )
        guard.configure(enabled = true, targetPackage = "")

        // Screen off or keyguard locked ALWAYS pauses locked.
        assertEquals(
            ForegroundAppGuardState.PAUSED_LOCKED,
            guard.evaluate(screenInteractive = false, screenLocked = false, foregroundPackage = "com.bilibili.fatego", taskRunning = true),
        )
        assertEquals(
            ForegroundAppGuardState.PAUSED_LOCKED,
            guard.evaluate(screenInteractive = true, screenLocked = true, foregroundPackage = "com.bilibili.fatego", taskRunning = false),
        )

        // Target game, FGAA itself, and SystemUI are MATCHED while running.
        assertEquals(
            ForegroundAppGuardState.MATCHED,
            guard.evaluate(true, false, "com.bilibili.fatego", taskRunning = true),
        )
        assertEquals(
            ForegroundAppGuardState.MATCHED,
            guard.evaluate(true, false, "io.github.heptagon196.fgaa", taskRunning = true),
        )
        assertEquals(
            ForegroundAppGuardState.MATCHED,
            guard.evaluate(true, false, "com.android.systemui", taskRunning = true),
        )

        // Foreign app while task running -> PAUSED_FOREIGN_APP.
        assertEquals(
            ForegroundAppGuardState.PAUSED_FOREIGN_APP,
            guard.evaluate(true, false, "com.example.chatapp", taskRunning = true),
        )
        // Foreign app while idle (no task running) -> MATCHED (does not block launching).
        assertEquals(
            ForegroundAppGuardState.MATCHED,
            guard.evaluate(true, false, "com.example.chatapp", taskRunning = false),
        )

        // Disabling guard allows foreign app (but lockscreen STILL returns PAUSED_LOCKED).
        guard.configure(enabled = false, targetPackage = "")
        assertEquals(
            ForegroundAppGuardState.DISABLED,
            guard.evaluate(true, false, "com.example.chatapp", taskRunning = true),
        )
        assertEquals(
            ForegroundAppGuardState.PAUSED_LOCKED,
            guard.evaluate(false, true, "com.example.chatapp", taskRunning = true),
        )
    }

    // -------------------------------------------------------------------------
    // 7. Recoverable Display Rotation Frame Error Classification
    // -------------------------------------------------------------------------

    @Test
    fun recoverableRotationFrameErrorMatchesTransientRotationErrorsOnly() {
        assertTrue(isRecoverableRotationFrameError("Remote error: Default display geometry changed"))
        assertTrue(isRecoverableRotationFrameError("Display geometry or orientation changed; touch cancelled"))
        assertTrue(isRecoverableRotationFrameError("Display DIMENSIONS CHANGED; touch cancelled"))
        assertTrue(isRecoverableRotationFrameError("Local Shizuku has no frame yet"))

        assertFalse(isRecoverableRotationFrameError("Shizuku service stopped"))
        assertFalse(isRecoverableRotationFrameError("Local Shizuku owner disconnected"))
        assertFalse(isRecoverableRotationFrameError("Local Shizuku capture session changed"))
        assertFalse(isRecoverableRotationFrameError("Shizuku permission is no longer available"))
        assertFalse(isRecoverableRotationFrameError(""))
        assertFalse(isRecoverableRotationFrameError("   "))
        assertFalse(isRecoverableRotationFrameError(null))
    }

    // -------------------------------------------------------------------------
    // 8. Adaptive Preview Cadence (Bug #2: LOCAL_SHIZUKU Idle Live Screenshot)
    // -------------------------------------------------------------------------

    @Test
    fun previewCadenceWakesOnExternalLiveScreenshotAndReturnsToIdleImmediatelyOnUnsubscribe() {
        val cadence = LocalShizukuPreviewCadence()

        // Idle default: 500ms lightweight heartbeat, no frame pipe work.
        assertFalse(cadence.isPreviewActive(nowMonoMs = 1_000L))
        assertFalse(cadence.isHighCadence(taskRunning = false, detecting = false, nowMonoMs = 1_000L))
        assertEquals(
            LocalShizukuPreviewCadence.IDLE_POLL_INTERVAL_MS,
            cadence.pollIntervalMs(taskRunning = false, detecting = false, nowMonoMs = 1_000L),
        )

        // Opening 实时截图 • LIVE nudges external window -> transitions idle -> active and wakes pump immediately.
        assertTrue(cadence.setExternalWindow(nowMonoMs = 1_000L, durationMs = 5_000L))
        assertTrue(cadence.isPreviewActive(nowMonoMs = 1_000L))
        assertTrue(cadence.isHighCadence(taskRunning = false, detecting = false, nowMonoMs = 5_999L))
        assertEquals(
            LocalShizukuPreviewCadence.ACTIVE_POLL_INTERVAL_MS,
            cadence.pollIntervalMs(taskRunning = false, detecting = false, nowMonoMs = 2_000L),
        )

        // Periodic capture_loop ticks while already active extend the deadline WITHOUT waking early (no busy-spin).
        assertFalse(cadence.setExternalWindow(nowMonoMs = 3_000L, durationMs = 5_000L))
        assertTrue(cadence.isHighCadence(taskRunning = false, detecting = false, nowMonoMs = 7_999L))

        // Natural expiry without further ticks drops cleanly back to 500ms idle polling.
        assertFalse(cadence.isHighCadence(taskRunning = false, detecting = false, nowMonoMs = 8_000L))
        assertEquals(
            LocalShizukuPreviewCadence.IDLE_POLL_INTERVAL_MS,
            cadence.pollIntervalMs(taskRunning = false, detecting = false, nowMonoMs = 8_000L),
        )

        // Re-subscribing wakes immediately again; unsubscribing (durationMs <= 0) drops back to idle immediately.
        assertTrue(cadence.setExternalWindow(nowMonoMs = 10_000L, durationMs = 5_000L))
        assertTrue(cadence.isPreviewActive(nowMonoMs = 10_000L))
        assertFalse(cadence.setExternalWindow(nowMonoMs = 10_200L, durationMs = 0L))
        assertFalse(cadence.isPreviewActive(nowMonoMs = 10_200L))
        assertEquals(
            LocalShizukuPreviewCadence.IDLE_POLL_INTERVAL_MS,
            cadence.pollIntervalMs(taskRunning = false, detecting = false, nowMonoMs = 10_200L),
        )
    }

    @Test
    fun previewCadenceSeparatesLocalAndExternalWindowsClampsDurationAndHonorsTaskState() {
        val cadence = LocalShizukuPreviewCadence()

        // Clamp extremely small/large durations to [MIN_PREVIEW_WINDOW_MS..MAX_PREVIEW_WINDOW_MS].
        assertTrue(cadence.setExternalWindow(nowMonoMs = 1_000L, durationMs = 50L))
        assertTrue(cadence.isPreviewActive(nowMonoMs = 1_999L))
        assertFalse(cadence.isPreviewActive(nowMonoMs = 2_000L))

        assertTrue(cadence.setExternalWindow(nowMonoMs = 5_000L, durationMs = 999_999L))
        assertTrue(cadence.isPreviewActive(nowMonoMs = 19_999L))
        assertFalse(cadence.isPreviewActive(nowMonoMs = 20_000L))

        // Clearing external preview (0ms) must NOT cancel an in-flight local overlay refresh bump.
        assertTrue(cadence.bumpLocal(nowMonoMs = 25_000L, durationMs = 5_000L))
        assertFalse(cadence.setExternalWindow(nowMonoMs = 25_100L, durationMs = 5_000L))
        assertFalse(cadence.setExternalWindow(nowMonoMs = 25_200L, durationMs = 0L))
        assertTrue(cadence.isPreviewActive(nowMonoMs = 29_999L))
        assertFalse(cadence.isPreviewActive(nowMonoMs = 30_000L))

        // Task running or page detection forces active 100ms cadence even when preview is inactive.
        assertTrue(cadence.isHighCadence(taskRunning = true, detecting = false, nowMonoMs = 40_000L))
        assertTrue(cadence.isHighCadence(taskRunning = false, detecting = true, nowMonoMs = 40_000L))

        // reset() clears both local and external deadlines (used on LocalShizukuCapture.stop).
        cadence.bumpLocal(nowMonoMs = 50_000L)
        cadence.setExternalWindow(nowMonoMs = 50_000L, durationMs = 5_000L)
        cadence.reset()
        assertFalse(cadence.isPreviewActive(nowMonoMs = 50_000L))
    }

    // -------------------------------------------------------------------------
    // 9. API 32 Default-Display Touch Cancellation (Bug #4b)
    // -------------------------------------------------------------------------

    @Test
    fun defaultDisplayCancelUsesFallbackLiftOnApi32RejectAndClearsAlreadyEndedWithoutFaulting() {
        val singleContact = mapOf(0 to TouchPoint(960, 540))

        // Case A: API 32 rejects ACTION_CANCEL, accepts ACTION_UP fallback -> active pointer lifted cleanly.
        val api32Actions = mutableListOf<Pair<Int, Long>>()
        var nowMs = 1_050L
        val lifted = VirtualTouchCancelExecutor.execute(
            active = singleContact,
            allowDefaultDisplay = true,
            downTimeMs = 1_000L,
            lastEventTimeMs = 1_020L,
            clockMs = { nowMs.also { nowMs += 10L } },
            injectStep = { step, eventTime ->
                api32Actions.add(step.action to eventTime)
                step.action != VirtualTouchCancelPlan.ACTION_CANCEL
            },
        )
        assertEquals(VirtualTouchCancelOutcome.LIFTED_FALLBACK, lifted.outcome)
        assertFalse(lifted.fault)
        assertNull(lifted.failureMessage)
        assertEquals(
            listOf(
                VirtualTouchCancelPlan.ACTION_CANCEL to 1_050L,
                VirtualTouchCancelPlan.ACTION_UP to 1_060L,
            ),
            api32Actions,
        )

        // Case B: Both ACTION_CANCEL and ACTION_UP rejected on display 0 (stream already ended by user tapping Stop)
        // -> ALREADY_ENDED, zero fault, zero spurious warning.
        val ended = VirtualTouchCancelExecutor.execute(
            active = singleContact,
            allowDefaultDisplay = true,
            downTimeMs = 1_000L,
            lastEventTimeMs = 1_020L,
            clockMs = { 1_080L },
            injectStep = { _, _ -> false },
        )
        assertEquals(VirtualTouchCancelOutcome.ALREADY_ENDED, ended.outcome)
        assertFalse(ended.fault)
        assertNull(ended.failureMessage)

        // Case C: Real partial multi-touch failure (POINTER_UP succeeded proving live stream, then ACTION_UP failed)
        // MUST still fault and report failure even on default display.
        val multiContacts = mapOf(0 to TouchPoint(100, 200), 1 to TouchPoint(300, 400))
        val partial = VirtualTouchCancelExecutor.execute(
            active = multiContacts,
            allowDefaultDisplay = true,
            downTimeMs = 2_000L,
            lastEventTimeMs = 2_010L,
            clockMs = { 2_050L },
            injectStep = { step, _ ->
                // Reject ACTION_CANCEL, accept POINTER_UP(1), reject final ACTION_UP.
                (step.action and 0xff) == VirtualTouchCancelPlan.ACTION_POINTER_UP
            },
        )
        assertEquals(VirtualTouchCancelOutcome.FAILED, partial.outcome)
        assertTrue(partial.fault)
        assertTrue(partial.failureMessage.orEmpty().contains("mid-cancellation"))
    }

    // -------------------------------------------------------------------------
    // 10. Rotation-Rebind Geometry Sync & Multi-Hop Overlay Visibility
    // -------------------------------------------------------------------------

    @Test
    fun shouldSyncGeometryBeforeControllerResolveDetectsRotationAndMissingFrames() {
        val portraitKey = ControllerSessionKey(
            captureSession = 1,
            displayId = 0,
            width = 1080,
            height = 2400,
            orientation = 0,
        )
        val landscapeKey = ControllerSessionKey(
            captureSession = 2,
            displayId = 0,
            width = 2400,
            height = 1080,
            orientation = 1,
        )

        // Settled matching geometry with published frame -> zero redundant frame sync.
        assertFalse(
            shouldSyncGeometryBeforeControllerResolve(
                currentKey = portraitKey,
                observedWidth = 1080,
                observedHeight = 2400,
                observedRotation = 0,
                hasLatestFrame = true,
                awaitingFreshFrame = false,
            ),
        )

        // Portrait -> Landscape rotation (switching from FGAA to FGO) -> must sync.
        assertTrue(
            shouldSyncGeometryBeforeControllerResolve(
                currentKey = portraitKey,
                observedWidth = 2400,
                observedHeight = 1080,
                observedRotation = 1,
                hasLatestFrame = true,
                awaitingFreshFrame = false,
            ),
        )

        // Landscape -> Portrait return (switching from FGO back to FGAA) -> must sync.
        assertTrue(
            shouldSyncGeometryBeforeControllerResolve(
                currentKey = landscapeKey,
                observedWidth = 1080,
                observedHeight = 2400,
                observedRotation = 0,
                hasLatestFrame = true,
                awaitingFreshFrame = false,
            ),
        )

        // 180-degree rotation keeping width/height identical -> must sync.
        assertTrue(
            shouldSyncGeometryBeforeControllerResolve(
                currentKey = landscapeKey,
                observedWidth = 2400,
                observedHeight = 1080,
                observedRotation = 3,
                hasLatestFrame = true,
                awaitingFreshFrame = false,
            ),
        )

        // Same dimensions after invalidateSessionForRotationLocked (missing frame or awaitingFreshFrame) -> must sync.
        assertTrue(
            shouldSyncGeometryBeforeControllerResolve(
                currentKey = portraitKey,
                observedWidth = 1080,
                observedHeight = 2400,
                observedRotation = 0,
                hasLatestFrame = false,
                awaitingFreshFrame = false,
            ),
        )
        assertTrue(
            shouldSyncGeometryBeforeControllerResolve(
                currentKey = portraitKey,
                observedWidth = 1080,
                observedHeight = 2400,
                observedRotation = 0,
                hasLatestFrame = true,
                awaitingFreshFrame = true,
            ),
        )

        // Invalid observed dimensions while already settled -> do not force spurious sync.
        assertFalse(
            shouldSyncGeometryBeforeControllerResolve(
                currentKey = portraitKey,
                observedWidth = 0,
                observedHeight = 0,
                observedRotation = 0,
                hasLatestFrame = true,
                awaitingFreshFrame = false,
            ),
        )
    }

    @Test
    fun roundTripFgaaFgoFgaaFgoPreservesOverlayHostRotatesGeometryAndReshowsFloatingControls() {
        val shizukuCoordinator = OverlayCoordinatorState<String>()
        shizukuCoordinator.setServiceHost("ServiceOverlayHost")
        shizukuCoordinator.setLocalShizukuState(active = true, overlayGranted = true)
        assertEquals(OverlayHostType.APPLICATION_OVERLAY, shizukuCoordinator.activeHostType)

        val a11yCoordinator = OverlayCoordinatorState<String>()
        a11yCoordinator.setAccessibilityHost("AccessibilityOverlayHost")
        a11yCoordinator.setLocalAccessibilityCaptureActive(true)
        assertEquals(OverlayHostType.ACCESSIBILITY_OVERLAY, a11yCoordinator.activeHostType)

        val guard = CaptureGeometryGuard()
        val s1Portrait = ControllerSessionKey(captureSession = 1, displayId = 0, width = 1080, height = 2400, orientation = 0)
        val e1 = guard.startSession(s1Portrait)
        assertTrue(guard.onFrameCaptured(s1Portrait, e1, frameSequence = 1L, capturedAtMs = 100L))
        assertFalse(guard.awaitingFreshFrame)

        // 1. Portrait FGAA -> overlay hidden
        assertFalse(
            OverlayVisibilityPolicy.shouldShowOverlay(
                foregroundPackage = OverlayVisibilityPolicy.OWNER_PACKAGE,
                screenInteractive = true,
                screenLocked = false,
                inputHidden = false,
                barrierHidden = false,
                bridgeOverlayHidden = false,
            ),
        )

        // 2. Switch to Landscape FGO -> session rotates to s2, overlay shows
        val s2Landscape = ControllerSessionKey(captureSession = 2, displayId = 0, width = 2400, height = 1080, orientation = 1)
        val d2 = guard.onGeometryChanged(s2Landscape)
        assertTrue(guard.awaitingFreshFrame)
        assertTrue(guard.validateInput(captureSession = 1, displayId = 0, width = 1080, height = 2400) is GeometryValidation.Rejected)
        assertTrue(guard.onFrameCaptured(s2Landscape, d2.geometryEpoch, frameSequence = 2L, capturedAtMs = 200L))
        assertFalse(guard.awaitingFreshFrame)
        assertTrue(guard.validateInput(captureSession = 2, displayId = 0, width = 2400, height = 1080) is GeometryValidation.Allowed)
        assertTrue(
            OverlayVisibilityPolicy.shouldShowOverlay(
                foregroundPackage = "com.bilibili.fatego",
                screenInteractive = true,
                screenLocked = false,
                inputHidden = false,
                barrierHidden = false,
                bridgeOverlayHidden = false,
            ),
        )

        // 3. Switch back to Portrait FGAA -> session rotates to s3, hosts stay alive, overlay hides
        val s3Portrait = ControllerSessionKey(captureSession = 3, displayId = 0, width = 1080, height = 2400, orientation = 0)
        val d3 = guard.onGeometryChanged(s3Portrait)
        assertTrue(guard.awaitingFreshFrame)
        assertTrue(guard.onFrameCaptured(s3Portrait, d3.geometryEpoch, frameSequence = 3L, capturedAtMs = 300L))
        assertFalse(guard.awaitingFreshFrame)
        assertTrue(guard.validateInput(captureSession = 3, displayId = 0, width = 1080, height = 2400) is GeometryValidation.Allowed)
        assertTrue(guard.validateInput(captureSession = 1, displayId = 0, width = 1080, height = 2400) is GeometryValidation.Rejected)
        assertEquals(OverlayHostType.APPLICATION_OVERLAY, shizukuCoordinator.activeHostType)
        assertEquals(OverlayHostType.ACCESSIBILITY_OVERLAY, a11yCoordinator.activeHostType)
        assertFalse(
            OverlayVisibilityPolicy.shouldShowOverlay(
                foregroundPackage = OverlayVisibilityPolicy.OWNER_PACKAGE,
                screenInteractive = true,
                screenLocked = false,
                inputHidden = false,
                barrierHidden = false,
                bridgeOverlayHidden = false,
            ),
        )

        // 4. Switch a 2nd time to Landscape FGO -> session rotates to s4, overlay re-shows immediately
        val s4Landscape = ControllerSessionKey(captureSession = 4, displayId = 0, width = 2400, height = 1080, orientation = 1)
        val d4 = guard.onGeometryChanged(s4Landscape)
        assertTrue(guard.onFrameCaptured(s4Landscape, d4.geometryEpoch, frameSequence = 4L, capturedAtMs = 400L))
        assertTrue(guard.validateInput(captureSession = 4, displayId = 0, width = 2400, height = 1080) is GeometryValidation.Allowed)
        assertEquals(OverlayHostType.APPLICATION_OVERLAY, shizukuCoordinator.activeHostType)
        assertEquals(OverlayHostType.ACCESSIBILITY_OVERLAY, a11yCoordinator.activeHostType)
        assertTrue(
            OverlayVisibilityPolicy.shouldShowOverlay(
                foregroundPackage = "com.bilibili.fatego",
                screenInteractive = true,
                screenLocked = false,
                inputHidden = false,
                barrierHidden = false,
                bridgeOverlayHidden = false,
            ),
        )
    }

    // -------------------------------------------------------------------------
    // 11. P0 Capture Hardening: ForegroundPackageCache TTL & Invalidation
    // -------------------------------------------------------------------------

    @Test
    fun foregroundPackageCacheThrottlesWithinTtlRefreshesAfterExpiryAndRespectsInvalidation() {
        val cache = ForegroundPackageCache(ttlMs = LocalShizukuService.FOREGROUND_PKG_CACHE_MS)
        var loaderCalls = 0
        var livePkg = "com.bilibili.fatego"

        // First read invokes Binder loader.
        assertEquals("com.bilibili.fatego", cache.getOrRefresh(1_000L) { loaderCalls++; livePkg })
        assertEquals(1, loaderCalls)

        // Rapid 100ms polls inside 400ms TTL reuse cached value without invoking loader.
        livePkg = "com.tencent.mm"
        assertEquals("com.bilibili.fatego", cache.getOrRefresh(1_100L) { loaderCalls++; livePkg })
        assertEquals("com.bilibili.fatego", cache.getOrRefresh(1_200L) { loaderCalls++; livePkg })
        assertEquals("com.bilibili.fatego", cache.getOrRefresh(1_399L) { loaderCalls++; livePkg })
        assertEquals(1, loaderCalls)

        // At TTL boundary (now - updated == 400ms), loader refreshes live foreground package.
        assertEquals("com.tencent.mm", cache.getOrRefresh(1_400L) { loaderCalls++; livePkg })
        assertEquals(2, loaderCalls)

        // Explicit invalidate (startCapture / stopCapture / releaseStateLocked / launchGame) forces live reload.
        livePkg = "com.aniplex.fategrandorder"
        cache.invalidate()
        assertEquals("com.aniplex.fategrandorder", cache.getOrRefresh(1_450L) { loaderCalls++; livePkg })
        assertEquals(3, loaderCalls)

        // Direct record (from live pressKey read) updates cache immediately for subsequent status polls.
        cache.record("com.bilibili.fatego", 1_500L)
        livePkg = "com.miui.home"
        assertEquals("com.bilibili.fatego", cache.getOrRefresh(1_700L) { loaderCalls++; livePkg })
        assertEquals(3, loaderCalls)

        // Invalidation occurring WHILE a slow Binder read is in flight must not cache the stale result.
        val staleDuringRace = cache.getOrRefresh(2_200L) {
            loaderCalls++
            cache.invalidate()
            "com.stale.app"
        }
        assertEquals("com.stale.app", staleDuringRace)
        assertEquals(4, loaderCalls)
        livePkg = "com.bilibili.fatego"
        assertEquals("com.bilibili.fatego", cache.getOrRefresh(2_210L) { loaderCalls++; livePkg })
        assertEquals(5, loaderCalls)
    }

    // -------------------------------------------------------------------------
    // 12. P0 Capture Hardening: Tier 1 MIRROR_SURFACE Post-FLAG_SECURE Recovery
    // -------------------------------------------------------------------------

    @Test
    fun tier1MirrorDoesNotFalselyDowngradeAfterFlagSecureClearsOntoStaticScreen() {
        class FakeImage(val tag: Int) : AutoCloseable {
            var closed = false
            override fun close() { closed = true }
        }

        val channel = MirrorFrameChannel<FakeImage>(firstFrameTimeoutMs = 200L, postStartupWaitMs = 5L)
        var injectSecureOnce = false

        val tier1 = object : DefaultDisplayTierDriver {
            override val tier = LocalShizukuCaptureTier.MIRROR_SURFACE
            override val isEventDriven = true
            var releaseCalls = 0

            override fun start(width: Int, height: Int, densityDpi: Int, rotation: Int) {
                channel.open()
                // Initial compositor frame arrives right after mirror setup.
                channel.offer(FakeImage(1))
            }

            override fun captureFrame(expectedWidth: Int, expectedHeight: Int): GrabbedFrame {
                if (injectSecureOnce) {
                    injectSecureOnce = false
                    throw SecureSurfaceException("FLAG_SECURE password dialog")
                }
                return channel.acquire { img ->
                    GrabbedFrame(
                        width = expectedWidth,
                        height = expectedHeight,
                        bgr = ByteArray(expectedWidth * expectedHeight * 3) { img.tag.toByte() },
                    )
                }
            }

            override fun release() {
                releaseCalls++
                channel.close()
            }
        }
        val tier2 = FakeTierDriver(
            tier = LocalShizukuCaptureTier.SYSTEM_SCREEN_CAPTURE,
            onCapture = { w, h -> validFrame(w, h) },
        )

        val orchestrator = LocalCaptureTierOrchestrator(listOf(tier1, tier2))
        val started = orchestrator.start(preferredTier = 0, width = 640, height = 360, densityDpi = 320, rotation = 0)
        assertEquals(LocalShizukuCaptureTier.MIRROR_SURFACE, started.tier)
        assertEquals(LocalShizukuCaptureTier.MIRROR_SURFACE, orchestrator.activeTier)
        assertTrue(channel.hasDeliveredFirstFrame)

        // 1. FLAG_SECURE window appears (clears LocalShizukuService.latest = null on service side).
        injectSecureOnce = true
        assertThrows(SecureSurfaceException::class.java) {
            orchestrator.captureNextFrame(640, 360)
        }
        assertEquals(LocalShizukuCaptureTier.MIRROR_SURFACE, orchestrator.activeTier)
        assertEquals(0, orchestrator.consecutiveFailureCount)
        assertEquals(0, tier2.startCalls)

        // 2. Display returns to a static non-secure frame with NO new ImageReader callback for 10 polls.
        //    Must throw non-degrading NoNewMirrorFrameException and NEVER downgrade to Tier 2!
        repeat(10) {
            assertThrows(NoNewMirrorFrameException::class.java) {
                orchestrator.captureNextFrame(640, 360)
            }
            assertEquals(LocalShizukuCaptureTier.MIRROR_SURFACE, orchestrator.activeTier)
            assertEquals(0, orchestrator.consecutiveFailureCount)
            assertEquals(0, tier1.releaseCalls)
            assertEquals(0, tier2.startCalls)
        }

        // 3. Next compositor frame arrives -> Tier 1 recovers seamlessly on the very next poll!
        val recoveryImage = FakeImage(7)
        assertTrue(channel.offer(recoveryImage))
        val recovered = orchestrator.captureNextFrame(640, 360)
        assertEquals(LocalShizukuCaptureTier.MIRROR_SURFACE, orchestrator.activeTier)
        assertEquals(7.toByte(), recovered.bgr[0])
        assertTrue(recoveryImage.closed)
        assertEquals(0, tier2.startCalls)
    }

    @Test
    fun tier1StartupTimeoutAndRealConsecutiveFaultsStillFallBackToTier2() {
        class FakeImage : AutoCloseable {
            var closed = false
            override fun close() { closed = true }
        }

        // Case A: Initial startup never produces a first frame -> degrades to Tier 2.
        val startupChannel = MirrorFrameChannel<FakeImage>(firstFrameTimeoutMs = 15L, postStartupWaitMs = 5L)
        val silentTier1 = FakeTierDriver(
            tier = LocalShizukuCaptureTier.MIRROR_SURFACE,
            isEventDriven = true,
            onStart = { startupChannel.open() },
            onCapture = { w, h -> startupChannel.acquire { validFrame(w, h) } },
        )
        val tier2Fallback = FakeTierDriver(
            tier = LocalShizukuCaptureTier.SYSTEM_SCREEN_CAPTURE,
            onCapture = { w, h -> validFrame(w, h) },
        )
        val startOrchestrator = LocalCaptureTierOrchestrator(listOf(silentTier1, tier2Fallback))
        val activated = startOrchestrator.start(preferredTier = 0, width = 640, height = 360, densityDpi = 320, rotation = 0)
        assertEquals(LocalShizukuCaptureTier.SYSTEM_SCREEN_CAPTURE, activated.tier)
        assertEquals(1, silentTier1.releaseCalls)
        assertEquals(1, tier2Fallback.startCalls)

        // Case B: After startup, real consecutive driver faults (not NoNewMirrorFrameException) still fall back on 3rd error.
        var shouldFail = false
        val faultyTier1 = FakeTierDriver(
            tier = LocalShizukuCaptureTier.MIRROR_SURFACE,
            isEventDriven = true,
            onCapture = { w, h ->
                if (shouldFail) throw IllegalStateException("Mirror ImageReader died")
                validFrame(w, h)
            },
        )
        val tier2Recovery = FakeTierDriver(
            tier = LocalShizukuCaptureTier.SYSTEM_SCREEN_CAPTURE,
            onCapture = { w, h -> validFrame(w, h) },
        )
        val runtimeOrchestrator = LocalCaptureTierOrchestrator(listOf(faultyTier1, tier2Recovery))
        assertEquals(
            LocalShizukuCaptureTier.MIRROR_SURFACE,
            runtimeOrchestrator.start(preferredTier = 0, width = 640, height = 360, densityDpi = 320, rotation = 0).tier,
        )
        shouldFail = true
        assertThrows(IllegalStateException::class.java) { runtimeOrchestrator.captureNextFrame(640, 360) }
        assertEquals(1, runtimeOrchestrator.consecutiveFailureCount)
        assertThrows(IllegalStateException::class.java) { runtimeOrchestrator.captureNextFrame(640, 360) }
        assertEquals(2, runtimeOrchestrator.consecutiveFailureCount)
        // 3rd consecutive real fault triggers fallback to Tier 2 and returns Tier 2's first frame.
        val fallbackFrame = runtimeOrchestrator.captureNextFrame(640, 360)
        assertEquals(640 * 360 * 3, fallbackFrame.bgr.size)
        assertEquals(LocalShizukuCaptureTier.SYSTEM_SCREEN_CAPTURE, runtimeOrchestrator.activeTier)
        assertEquals(1, faultyTier1.releaseCalls)
        assertEquals(1, tier2Recovery.startCalls)
    }

    @Test
    fun mirrorFrameChannelCloseWakesWaiterAndClosesRetainedImages() {
        class TrackedImage : AutoCloseable {
            var closed = false
            override fun close() { closed = true }
        }

        val channel = MirrorFrameChannel<TrackedImage>(firstFrameTimeoutMs = 5_000L, postStartupWaitMs = 5_000L)
        channel.open()

        val first = TrackedImage()
        val second = TrackedImage()
        assertTrue(channel.offer(first))
        assertTrue(channel.offer(second))
        assertTrue("Replaced image must be closed immediately", first.closed)
        assertFalse(second.closed)

        channel.close()
        assertTrue("Retained image must be closed on channel.close()", second.closed)

        val rejected = TrackedImage()
        assertFalse("Offer on closed channel must return false and close image", channel.offer(rejected))
        assertTrue(rejected.closed)
    }

    @Test
    fun foregroundPushPolicyWakesFrozenHostOnFgoEntryAndStaysSilentOutsideFgo() {
        val policy = LocalShizukuForegroundPushPolicy(
            unsettledRetryIntervalMs = 800L,
            maxUnsettledRetries = 3,
            clientStaleThresholdMs = 2_000L,
            frozenWakeCooldownMs = 2_500L,
        )
        val home = LocalShizukuForegroundSnapshot("com.miui.home", screenInteractive = true, screenLocked = false)
        val fgo = LocalShizukuForegroundSnapshot("com.bilibili.fatego", screenInteractive = true, screenLocked = false)
        val fgoLocked = LocalShizukuForegroundSnapshot("com.bilibili.fatego", screenInteractive = true, screenLocked = true)

        // 1. Initial Home snapshot pushes once, then stays completely silent even if client stops polling (frozen).
        val d1 = policy.evaluate(nowMonoMs = 1_000L, current = home, targetPackage = "", lastClientPollMonoMs = 1_000L)
        assertTrue(d1.shouldPush)
        assertEquals(LocalShizukuForegroundPushPolicy.Reason.STATE_CHANGED, d1.reason)
        policy.recordPushResult(nowMonoMs = 1_000L, pushed = home, settled = true)

        val dHomeIdle = policy.evaluate(nowMonoMs = 20_000L, current = home, targetPackage = "", lastClientPollMonoMs = 1_000L)
        assertFalse("Must not wake host app while on Home screen", dHomeIdle.shouldPush)

        // 2. User opens FGO from Home while host app is frozen -> immediate STATE_CHANGED push!
        val dEnterFgo = policy.evaluate(nowMonoMs = 20_350L, current = fgo, targetPackage = "", lastClientPollMonoMs = 1_000L)
        assertTrue(dEnterFgo.shouldPush)
        assertEquals(LocalShizukuForegroundPushPolicy.Reason.STATE_CHANGED, dEnterFgo.reason)

        // Suppose first push raced with rotation / LM freeze and overlay did not attach yet (settled = false).
        policy.recordPushResult(nowMonoMs = 20_350L, pushed = fgo, settled = false)
        assertFalse(
            "Too soon for unsettled retry",
            policy.evaluate(nowMonoMs = 20_700L, current = fgo, targetPackage = "", lastClientPollMonoMs = 20_350L).shouldPush,
        )
        val dRetry = policy.evaluate(nowMonoMs = 21_150L, current = fgo, targetPackage = "", lastClientPollMonoMs = 20_350L)
        assertTrue(dRetry.shouldPush)
        assertEquals(LocalShizukuForegroundPushPolicy.Reason.OVERLAY_UNSETTLED_RETRY, dRetry.reason)

        // Retry succeeds and overlay attaches (settled = true).
        policy.recordPushResult(nowMonoMs = 21_150L, pushed = fgo, settled = true)
        // While host app is healthy and polling every 500ms, ZERO redundant pushes are sent!
        assertFalse(
            policy.evaluate(nowMonoMs = 22_000L, current = fgo, targetPackage = "", lastClientPollMonoMs = 21_800L).shouldPush,
        )
        assertFalse(
            policy.evaluate(nowMonoMs = 24_000L, current = fgo, targetPackage = "", lastClientPollMonoMs = 23_700L).shouldPush,
        )

        // 3. HyperOS IM Game FZ freezes the host app while FGO is foreground -> client poll goes stale (>= 2000ms)!
        val dStaleWake = policy.evaluate(nowMonoMs = 26_000L, current = fgo, targetPackage = "", lastClientPollMonoMs = 23_700L)
        assertTrue(dStaleWake.shouldPush)
        assertEquals(LocalShizukuForegroundPushPolicy.Reason.CLIENT_STALE_WAKE, dStaleWake.reason)
        policy.recordPushResult(nowMonoMs = 26_000L, pushed = fgo, settled = true)

        // Respects frozenWakeCooldownMs before waking again.
        assertFalse(
            policy.evaluate(nowMonoMs = 27_500L, current = fgo, targetPackage = "", lastClientPollMonoMs = 23_700L).shouldPush,
        )
        val dSecondWake = policy.evaluate(nowMonoMs = 28_600L, current = fgo, targetPackage = "", lastClientPollMonoMs = 23_700L)
        assertTrue(dSecondWake.shouldPush)
        assertEquals(LocalShizukuForegroundPushPolicy.Reason.CLIENT_STALE_WAKE, dSecondWake.reason)

        // 4. Locking screen over FGO pushes once to hide overlay, then stays silent while locked.
        val dLock = policy.evaluate(nowMonoMs = 29_000L, current = fgoLocked, targetPackage = "", lastClientPollMonoMs = 23_700L)
        assertTrue(dLock.shouldPush)
        assertEquals(LocalShizukuForegroundPushPolicy.Reason.STATE_CHANGED, dLock.reason)
        policy.recordPushResult(nowMonoMs = 29_000L, pushed = fgoLocked, settled = true)
        assertFalse(
            policy.evaluate(nowMonoMs = 40_000L, current = fgoLocked, targetPackage = "", lastClientPollMonoMs = 23_700L).shouldPush,
        )
    }

    @Test
    fun accessibilityFilterIgnoresHyperOsGameOverlaysAndThirdPartyFloatingWidgetsWithoutHidingRealSwitches() {
        val owner = OverlayVisibilityPolicy.OWNER_PACKAGE

        // Real HyperOS 4.0 transient windows observed over FGO:
        assertTrue(
            OverlayVisibilityPolicy.shouldIgnoreAccessibilityWindowEvent(
                ownerPackage = owner,
                packageName = "com.xiaomi.barrage",
                className = "android.widget.FrameLayout",
                isFullScreen = false,
                isKnownActivity = false,
            ),
        )
        assertTrue(
            OverlayVisibilityPolicy.shouldIgnoreAccessibilityWindowEvent(
                ownerPackage = owner,
                packageName = "miui.systemui.plugin",
                className = "com.android.systemui.statusbar.DynamicIslandWindow",
                isFullScreen = false,
                isKnownActivity = false,
            ),
        )
        assertTrue(
            OverlayVisibilityPolicy.shouldIgnoreAccessibilityWindowEvent(
                ownerPackage = owner,
                packageName = "com.miui.home",
                className = "com.miui.home.recents.views.AntiMistakeTouchView",
                isFullScreen = false,
                isKnownActivity = false,
            ),
        )
        assertTrue(
            OverlayVisibilityPolicy.shouldIgnoreAccessibilityWindowEvent(
                ownerPackage = owner,
                packageName = "com.miui.home",
                className = "com.miui.home.recents.GestureStubView",
                isFullScreen = true,
                isKnownActivity = false,
            ),
        )
        assertTrue(
            OverlayVisibilityPolicy.shouldIgnoreAccessibilityWindowEvent(
                ownerPackage = owner,
                packageName = "com.miui.home",
                className = "android.widget.FrameLayout",
                isFullScreen = false,
                isKnownActivity = false,
            ),
        )
        // Third-party 1x1 accessibility helper / floating widget overlay (e.g. GKD):
        assertTrue(
            OverlayVisibilityPolicy.shouldIgnoreAccessibilityWindowEvent(
                ownerPackage = owner,
                packageName = "li.songe.gkd",
                className = "android.widget.FrameLayout",
                isFullScreen = false,
                isKnownActivity = false,
            ),
        )

        // MUST NOT ignore real Home Launcher, Recents, freeform Activities, or permission dialogs!
        assertFalse(
            OverlayVisibilityPolicy.shouldIgnoreAccessibilityWindowEvent(
                ownerPackage = owner,
                packageName = "com.miui.home",
                className = "com.miui.home.launcher.Launcher",
                isFullScreen = true,
                isKnownActivity = true,
            ),
        )
        assertFalse(
            OverlayVisibilityPolicy.shouldIgnoreAccessibilityWindowEvent(
                ownerPackage = owner,
                packageName = "com.tencent.mobileqq",
                className = "com.tencent.mobileqq.activity.ChatActivity",
                isFullScreen = false,
                isKnownActivity = true,
            ),
        )
        assertFalse(
            OverlayVisibilityPolicy.shouldIgnoreAccessibilityWindowEvent(
                ownerPackage = owner,
                packageName = "com.google.android.permissioncontroller",
                className = "android.widget.FrameLayout",
                isFullScreen = false,
                isKnownActivity = false,
            ),
        )
        assertFalse(
            OverlayVisibilityPolicy.shouldIgnoreAccessibilityWindowEvent(
                ownerPackage = owner,
                packageName = "com.bilibili.fatego",
                className = "com.bilibili.fatego.UnityPlayerNativeActivity",
                isFullScreen = false,
                isKnownActivity = false,
            ),
        )

        // Disappearing pane / in-place pane title updates from outgoing apps must ALWAYS be ignored!
        assertTrue(
            OverlayVisibilityPolicy.shouldIgnoreAccessibilityWindowEvent(
                ownerPackage = owner,
                packageName = "com.miui.home",
                className = "com.miui.home.launcher.Launcher",
                isFullScreen = true,
                isKnownActivity = true,
                contentChangeTypes = OverlayVisibilityPolicy.CONTENT_CHANGE_TYPE_PANE_DISAPPEARED,
            ),
        )
        assertTrue(
            OverlayVisibilityPolicy.shouldIgnoreAccessibilityWindowEvent(
                ownerPackage = owner,
                packageName = "com.tencent.mobileqq",
                className = "com.tencent.mobileqq.activity.SplashActivity",
                isFullScreen = true,
                isKnownActivity = true,
                contentChangeTypes = OverlayVisibilityPolicy.CONTENT_CHANGE_TYPE_PANE_TITLE,
            ),
        )
        assertFalse(
            OverlayVisibilityPolicy.shouldIgnoreAccessibilityWindowEvent(
                ownerPackage = owner,
                packageName = "com.miui.home",
                className = "com.miui.home.launcher.Launcher",
                isFullScreen = true,
                isKnownActivity = true,
                contentChangeTypes = OverlayVisibilityPolicy.CONTENT_CHANGE_TYPE_PANE_APPEARED,
            ),
        )
    }

    @Test
    fun accessibilityForegroundTrackerBlocksDelayedOutgoingAppEventsAfterSwitchingFromHomeOrOtherAppToFgo() {
        val tracker = AccessibilityForegroundTracker()

        val fgoWindow = OverlayVisibilityPolicy.ObservedA11yWindow(
            id = 1393,
            type = OverlayVisibilityPolicy.A11Y_WINDOW_TYPE_APPLICATION,
            displayId = 0,
            layer = 0,
            isFocused = true,
            isActive = true,
            packageName = "com.bilibili.fatego",
            title = "命运-冠位指定",
            widthPx = 2400,
            heightPx = 1080,
        )
        val fgaaPillWindow = OverlayVisibilityPolicy.ObservedA11yWindow(
            id = 1442,
            type = OverlayVisibilityPolicy.A11Y_WINDOW_TYPE_ACCESSIBILITY_OVERLAY,
            displayId = 0,
            layer = 1,
            isFocused = false,
            isActive = false,
            widthPx = 180,
            heightPx = 118,
        )
        val launcherWindow = OverlayVisibilityPolicy.ObservedA11yWindow(
            id = 13,
            type = OverlayVisibilityPolicy.A11Y_WINDOW_TYPE_APPLICATION,
            displayId = 0,
            layer = 0,
            isFocused = true,
            isActive = true,
            packageName = "com.miui.home",
            title = "系统桌面",
            widthPx = 1080,
            heightPx = 2400,
        )
        val qqWindow = OverlayVisibilityPolicy.ObservedA11yWindow(
            id = 888,
            type = OverlayVisibilityPolicy.A11Y_WINDOW_TYPE_APPLICATION,
            displayId = 0,
            layer = 0,
            isFocused = true,
            isActive = true,
            packageName = "com.tencent.mobileqq",
            title = "QQ",
            widthPx = 1080,
            heightPx = 2400,
        )

        // 1. Start on Home screen -> hidden.
        val onHome = tracker.onWindowsChanged(listOf(launcherWindow))
        assertTrue(onHome.shouldUpdate)
        assertEquals("com.miui.home", onHome.resolvedPackage)

        // 2. Switch Home -> FGO: FGO gains focus and floating button shows.
        val enterFgo = tracker.onWindowStateChanged(
            eventPackage = "com.bilibili.fatego",
            eventClass = "com.bilibili.fatego.UnityPlayerNativeActivity",
            windowId = 1393,
            isFullScreen = true,
            isKnownActivity = true,
            interactiveWindows = listOf(fgaaPillWindow, fgoWindow),
        )
        assertTrue(enterFgo.shouldUpdate)
        assertEquals("com.bilibili.fatego", enterFgo.resolvedPackage)

        // 3. 600ms later (after portrait->landscape rotation), outgoing Launcher / PersonalAssistant /
        // QuickSearchBox fires delayed TYPE_WINDOW_STATE_CHANGED with full-screen Activity class!
        // Because getWindows() still has FGO (1393) as the active Display-0 application window,
        // the stale event MUST NOT overwrite foregroundPackage or hide the floating button!
        val staleLauncherEvent = tracker.onWindowStateChanged(
            eventPackage = "com.miui.home",
            eventClass = "com.miui.home.launcher.Launcher",
            windowId = 13,
            isFullScreen = true,
            isKnownActivity = true,
            interactiveWindows = listOf(fgaaPillWindow, fgoWindow),
        )
        assertFalse(staleLauncherEvent.shouldUpdate)
        assertEquals("com.bilibili.fatego", staleLauncherEvent.resolvedPackage)
        assertEquals("overridden_by_active_window", staleLauncherEvent.reason)
        assertEquals("com.bilibili.fatego", tracker.currentPackage)

        // 4. Even when active window's root packageName is temporarily null (e.g. Unity surface frame),
        // cached windowId (1393) AND windowId mismatch STILL reject outgoing QQ/Launcher events!
        val fgoWindowNullRoot = fgoWindow.copy(packageName = null)
        val staleQqEvent = tracker.onWindowStateChanged(
            eventPackage = "com.tencent.mobileqq",
            eventClass = "com.tencent.mobileqq.activity.SplashActivity",
            windowId = 888,
            isFullScreen = true,
            isKnownActivity = true,
            interactiveWindows = listOf(fgaaPillWindow, fgoWindowNullRoot),
        )
        assertFalse(staleQqEvent.shouldUpdate)
        assertEquals("com.bilibili.fatego", staleQqEvent.resolvedPackage)

        // 5. Opening FGAA's focusable workbench dialog (TYPE_ACCESSIBILITY_OVERLAY, focused=true)
        // makes FGO temporarily focused=false/active=false -> MUST keep FGO selected so workbench stays open!
        val workbenchWindow = OverlayVisibilityPolicy.ObservedA11yWindow(
            id = 1445,
            type = OverlayVisibilityPolicy.A11Y_WINDOW_TYPE_ACCESSIBILITY_OVERLAY,
            displayId = 0,
            layer = 2,
            isFocused = true,
            isActive = true,
            widthPx = 1600,
            heightPx = 900,
        )
        val workbenchOpen = tracker.onWindowsChanged(
            listOf(workbenchWindow, fgoWindow.copy(isFocused = false, isActive = false)),
        )
        assertFalse(workbenchOpen.shouldUpdate)
        assertEquals("com.bilibili.fatego", workbenchOpen.resolvedPackage)

        // 6. User genuinely switches from FGO to QQ -> MUST update immediately and hide floating button!
        val switchToQq = tracker.onWindowsChanged(listOf(qqWindow))
        assertTrue(switchToQq.shouldUpdate)
        assertEquals("com.tencent.mobileqq", switchToQq.resolvedPackage)

        // 7. Race case: FGO's TYPE_WINDOW_STATE_CHANGED arrives 10ms BEFORE getWindows() updates from QQ -> FGO,
        // then TYPE_WINDOWS_CHANGED updates getWindows() with null root -> cached windowId 1393 resolves FGO!
        val fgoEarlyEvent = tracker.onWindowStateChanged(
            eventPackage = "com.bilibili.fatego",
            eventClass = "com.bilibili.fatego.UnityPlayerNativeActivity",
            windowId = 1393,
            isFullScreen = true,
            isKnownActivity = true,
            interactiveWindows = listOf(qqWindow),
        )
        assertEquals("overridden_by_active_window", fgoEarlyEvent.reason)
        assertEquals("com.tencent.mobileqq", tracker.currentPackage)
        val fgoWindowsUpdated = tracker.onWindowsChanged(listOf(fgoWindowNullRoot))
        assertTrue(fgoWindowsUpdated.shouldUpdate)
        assertEquals("com.bilibili.fatego", fgoWindowsUpdated.resolvedPackage)

        // 8. Brand-new tracker where active window root is null and windowId wasn't cached yet:
        // stale event with mismatched windowId MUST NOT overwrite currentPackage.
        val coldTracker = AccessibilityForegroundTracker()
        val fgoUnknownRoot = fgoWindow.copy(id = 2001, packageName = null)
        val matched = coldTracker.onWindowStateChanged(
            eventPackage = "com.bilibili.fatego",
            eventClass = "com.bilibili.fatego.UnityPlayerNativeActivity",
            windowId = 2001,
            isFullScreen = true,
            isKnownActivity = true,
            interactiveWindows = listOf(fgoUnknownRoot),
        )
        assertTrue(matched.shouldUpdate)
        assertEquals("com.bilibili.fatego", matched.resolvedPackage)
        val mismatched = coldTracker.onWindowStateChanged(
            eventPackage = "com.android.settings",
            eventClass = "com.android.settings.SubSettings",
            windowId = 999,
            isFullScreen = true,
            isKnownActivity = true,
            interactiveWindows = listOf(fgoUnknownRoot.copy(id = 2002)),
        )
        assertFalse(mismatched.shouldUpdate)
        assertEquals("window_id_mismatch", mismatched.reason)
        assertEquals("com.bilibili.fatego", coldTracker.currentPackage)
    }
}
