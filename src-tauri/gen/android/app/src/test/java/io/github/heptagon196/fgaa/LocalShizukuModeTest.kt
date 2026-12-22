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

        // NOT ignored: FGAA Activities, FGO, Launcher, WeChat, Settings, and non-IME apps with "ime" in a word.
        assertFalse(OverlayVisibilityPolicy.shouldIgnoreAccessibilityWindowEvent(owner, owner, "$owner.MainActivity"))
        assertFalse(OverlayVisibilityPolicy.shouldIgnoreAccessibilityWindowEvent(owner, owner, "$owner.CapturePermissionActivity"))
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
}
