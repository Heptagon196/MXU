package io.github.heptagon196.fgaa

import android.content.Context
import android.content.ContextWrapper
import org.junit.After
import org.junit.Assert.*
import org.junit.Test

class LocalShizukuModeTest {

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
            onHide = { hideCount++ },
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

    // -------------------------------------------------------------------------
    // 4. Dual Floating Button Mutual Exclusion
    // -------------------------------------------------------------------------

    @Test
    fun singleFloatingButtonGuaranteeHandsOffBetweenAccessibilityAndLocalShizuku() {
        val state = OverlayCoordinatorState<String>()
        val a11yHost = "AccessibilityOverlayHost"
        val svcHost = "ServiceOverlayHost"

        // 1. Accessibility service comes online first.
        val t1 = state.setAccessibilityHost(a11yHost)
        assertTrue(t1.changed)
        assertEquals(a11yHost, t1.nextHost)
        assertEquals(OverlayHostType.ACCESSIBILITY_OVERLAY, t1.nextType)

        // 2. LocalShizukuSessionService registers AND LOCAL_SHIZUKU becomes active with overlay granted.
        state.setServiceHost(svcHost)
        val t2 = state.setLocalShizukuState(active = true, overlayGranted = true)
        assertTrue(t2.changed)
        assertEquals(a11yHost, t2.previousHost)
        assertEquals(svcHost, t2.nextHost)
        assertEquals(OverlayHostType.APPLICATION_OVERLAY, t2.nextType)

        // 3. LOCAL_SHIZUKU stops -> smoothly hands back to AccessibilityOverlayHost (never two buttons).
        val t3 = state.setLocalShizukuState(active = false, overlayGranted = true)
        assertTrue(t3.changed)
        assertEquals(svcHost, t3.previousHost)
        assertEquals(a11yHost, t3.nextHost)
        assertEquals(OverlayHostType.ACCESSIBILITY_OVERLAY, t3.nextType)

        // 4. LOCAL_SHIZUKU starts WITHOUT overlay permission granted -> keeps AccessibilityOverlayHost.
        val t4 = state.setLocalShizukuState(active = true, overlayGranted = false)
        assertFalse(t4.changed)
        assertEquals(a11yHost, state.activeHost)
        assertEquals(OverlayHostType.ACCESSIBILITY_OVERLAY, state.activeHostType)

        // 5. User later grants overlay permission -> switches to ServiceOverlayHost.
        val t5 = state.setOverlayPermissionGranted(true)
        assertTrue(t5.changed)
        assertEquals(svcHost, t5.nextHost)
        assertEquals(OverlayHostType.APPLICATION_OVERLAY, t5.nextType)

        // 6. Both unregistered -> NONE.
        state.setAccessibilityHost(null)
        val t6 = state.setServiceHost(null)
        assertTrue(t6.changed)
        assertNull(t6.nextHost)
        assertEquals(OverlayHostType.NONE, t6.nextType)
    }

    // -------------------------------------------------------------------------
    // 5. Foreground App & Lockscreen Safety Guard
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
}
