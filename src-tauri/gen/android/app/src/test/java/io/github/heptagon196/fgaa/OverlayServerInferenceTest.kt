package io.github.heptagon196.fgaa

import io.github.fate_grand_automata.scripts.enums.GameServers
import io.github.heptagon196.fgaa.overlay.BackdropTapGuard
import io.github.heptagon196.fgaa.overlay.OverlayWindowInsets
import io.github.heptagon196.fgaa.overlay.OverlayWorkbenchLayout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class OverlayServerInferenceTest {
    @Test
    fun infersExpectedServerForAllKnownFgoPackages() {
        val expected = mapOf(
            "com.bilibili.fatego" to "Cn",
            "com.bilibili.fatego.sharejoy" to "Cn",
            "com.bilibili.fgo.mi" to "Cn",
            "com.bilibili.fgo.uc" to "Cn",
            "com.bilibili.fgo.vivo" to "Cn",
            "com.bilibili.fgo.m4399" to "Cn",
            "com.tencent.tmgp.fgo" to "Cn",
            "com.bilibili.uo.fatego" to "Cn",
            "com.aniplex.fategrandorder" to "Jp",
            "io.rayshift.betterfgo" to "Jp BFGO",
            "com.aniplex.fategrandorder.en" to "En",
            "io.rayshift.betterfgo.en" to "En BFGO",
            "com.komoe.fgomycard" to "Tw",
            "com.xiaomeng.fategrandorder" to "Tw",
            "com.netmarble.fgok" to "Kr",
        )
        for ((pkg, server) in expected) {
            assertEquals("Package $pkg", server, OverlayVisibilityPolicy.inferServerFromPackage(pkg))
        }

        for (pkg in OverlayVisibilityPolicy.KNOWN_FGO_PACKAGES) {
            val inferred = OverlayVisibilityPolicy.inferServerFromPackage(pkg)
            assertNotNull("Expected inferred server for $pkg", inferred)
            assertTrue(
                "Inferred server $inferred for $pkg should be supported",
                inferred in CurrentPageLauncher.SUPPORTED_SERVERS,
            )
        }
        for ((pkg, gs) in GameServers.packageNames) {
            assertEquals(gs.serialize(), OverlayVisibilityPolicy.inferServerFromPackage(pkg))
        }
    }

    @Test
    fun returnsNullForNonFgoOrBlankPackages() {
        assertNull(OverlayVisibilityPolicy.inferServerFromPackage(null))
        assertNull(OverlayVisibilityPolicy.inferServerFromPackage(""))
        assertNull(OverlayVisibilityPolicy.inferServerFromPackage("   "))
        assertNull(OverlayVisibilityPolicy.inferServerFromPackage(OverlayVisibilityPolicy.OWNER_PACKAGE))
        assertNull(OverlayVisibilityPolicy.inferServerFromPackage("com.android.settings"))
        assertNull(OverlayVisibilityPolicy.inferServerFromPackage("com.miui.home"))
    }

    @Test
    fun resolvesOverlayServerWithStrictPriorityChain() {
        val fromForeground = OverlayVisibilityPolicy.resolveOverlayServer(
            foregroundPackage = "com.aniplex.fategrandorder",
            activeServer = "Cn",
            savedServer = "En",
        )
        assertEquals("Jp", fromForeground.server)
        assertTrue(fromForeground.autoDetected)

        val fromActive = OverlayVisibilityPolicy.resolveOverlayServer(
            foregroundPackage = "com.miui.home",
            activeServer = "En BFGO",
            savedServer = "Cn",
        )
        assertEquals("En BFGO", fromActive.server)
        assertFalse(fromActive.autoDetected)

        val fromSaved = OverlayVisibilityPolicy.resolveOverlayServer(
            foregroundPackage = "",
            activeServer = "UnknownServer",
            savedServer = "Tw",
        )
        assertEquals("Tw", fromSaved.server)
        assertFalse(fromSaved.autoDetected)

        val fallback = OverlayVisibilityPolicy.resolveOverlayServer(
            foregroundPackage = null,
            activeServer = null,
            savedServer = "Invalid",
        )
        assertEquals("Cn", fallback.server)
        assertFalse(fallback.autoDetected)
    }

    @Test
    fun customOverlayDialogWindowEventIsIgnoredByAccessibilityFilter() {
        val owner = OverlayVisibilityPolicy.OWNER_PACKAGE
        assertTrue(
            OverlayVisibilityPolicy.shouldIgnoreAccessibilityWindowEvent(
                ownerPackage = owner,
                packageName = owner,
                className = "$owner.overlay.OverlayDialog",
            ),
        )
        assertTrue(
            OverlayVisibilityPolicy.shouldIgnoreAccessibilityWindowEvent(
                ownerPackage = owner,
                packageName = owner,
                className = "$owner.OverlayDialog",
            ),
        )
        assertFalse(
            OverlayVisibilityPolicy.shouldIgnoreAccessibilityWindowEvent(
                ownerPackage = owner,
                packageName = owner,
                className = "$owner.MainActivity",
            ),
        )
    }

    @Test
    fun launcherPolicyRemembersTabPreselectsPresetPinsRecentBattleAndSkipsSingleMatch() {
        assertEquals(0, OverlayLauncherPolicy.resolveInitialTab("presets", canDetect = true, presetCount = 0))
        assertEquals(1, OverlayLauncherPolicy.resolveInitialTab("presets", canDetect = true, presetCount = 2))
        assertEquals(0, OverlayLauncherPolicy.resolveInitialTab("currentPage", canDetect = true, presetCount = 2))
        assertEquals(0, OverlayLauncherPolicy.resolveInitialTab(null, canDetect = true, presetCount = 2))
        assertEquals(1, OverlayLauncherPolicy.resolveInitialTab("currentPage", canDetect = false, presetCount = 2))

        assertEquals(-1, OverlayLauncherPolicy.selectInitialPresetIndex(emptyList(), "p1"))
        assertEquals(1, OverlayLauncherPolicy.selectInitialPresetIndex(listOf("p0", "p1", "p2"), "p1"))
        assertEquals(0, OverlayLauncherPolicy.selectInitialPresetIndex(listOf("p0", "p1"), "deleted"))

        val ordered = OverlayLauncherPolicy.orderBattleConfigsWithRecentFirst(
            items = listOf("cfg-a", "cfg-b", "cfg-c"),
            lastConfigId = "cfg-c",
            idOf = { it },
        )
        assertEquals(listOf("cfg-c", "cfg-a", "cfg-b"), ordered)

        assertTrue(OverlayLauncherPolicy.shouldSkipSingleMatchPicker("Lottery", 1))
        assertFalse(OverlayLauncherPolicy.shouldSkipSingleMatchPicker("Battle", 2))
        assertFalse(OverlayLauncherPolicy.shouldSkipSingleMatchPicker("Battle", 0))
        assertFalse(OverlayLauncherPolicy.shouldSkipSingleMatchPicker(null, 1))
    }

    @Test
    fun launcherPolicyUsesAuthoritativeScriptStopReasonsAndOrientationSpecificPositions() {
        // Normal engine completion reasons (including run_limit, material_limit, ce_limit, fp_limit, lottery_currency_exhausted)
        val normalReasons = listOf(
            null, "", "user_requested", "stop_after_run", "completed", "cancelled",
            "native_stop_active_task", "run_limit", "material_limit", "ce_limit",
            "fp_limit", "lottery_currency_exhausted", "launcher_detected", "limit_reached",
        )
        for (reason in normalReasons) {
            assertFalse("Expected normal stop reason '$reason'", OverlayLauncherPolicy.isAbnormalStopReason(reason))
        }
        assertFalse(OverlayLauncherPolicy.isAbnormalStopReason("anything_custom", status = "completed"))
        assertFalse(OverlayLauncherPolicy.isAbnormalStopReason("anything_custom", status = "stopped"))

        // Abnormal / attention / failed stop reasons surface dismissible notice card
        assertTrue(OverlayLauncherPolicy.isAbnormalStopReason("inventory_full", status = "attention"))
        assertTrue(OverlayLauncherPolicy.isAbnormalStopReason("ap_exhausted", status = "attention"))
        assertTrue(OverlayLauncherPolicy.isAbnormalStopReason("conditional_battle_paused", status = "attention"))
        assertTrue(OverlayLauncherPolicy.isAbnormalStopReason("execution_error", status = "failed"))
        assertTrue(OverlayLauncherPolicy.isAbnormalStopReason("Capture stream disconnected"))

        // Orientation-partitioned position keys (Astra P2 #20)
        assertEquals("x_land", OverlayPositionPolicy.keyX(2400, 1080))
        assertEquals("y_land", OverlayPositionPolicy.keyY(2400, 1080))
        assertEquals("x_port", OverlayPositionPolicy.keyX(1080, 2400))
        assertEquals("y_port", OverlayPositionPolicy.keyY(1080, 2400))

        val savedRightRestingX = 2268
        val screenWidth = 2400
        assertEquals(1860, OverlayLauncherPolicy.computeOverlayAnchorX(savedRightRestingX, viewWidth = 540, screenWidth = screenWidth))
        assertEquals(2268, OverlayLauncherPolicy.computeOverlayAnchorX(savedRightRestingX, viewWidth = 120, screenWidth = screenWidth))
        assertEquals(880, OverlayPositionPolicy.clampY(1000, viewHeight = 200, screenHeight = 1080))
    }

    @Test
    fun accessibilityFilterIgnoresOwnerDecorViewAndPhoneWindowWhileTrackingMainActivity() {
        val owner = OverlayVisibilityPolicy.OWNER_PACKAGE
        assertTrue(
            OverlayVisibilityPolicy.shouldIgnoreAccessibilityWindowEvent(
                ownerPackage = owner,
                packageName = owner,
                className = "com.android.internal.policy.DecorView",
            ),
        )
        assertTrue(
            OverlayVisibilityPolicy.shouldIgnoreAccessibilityWindowEvent(
                ownerPackage = owner,
                packageName = owner,
                className = "com.android.internal.policy.PhoneWindow\$DecorView",
            ),
        )
        assertFalse(
            OverlayVisibilityPolicy.shouldIgnoreAccessibilityWindowEvent(
                ownerPackage = owner,
                packageName = owner,
                className = "$owner.MainActivity",
            ),
        )
    }

    @Test
    fun workbenchLayoutAdaptsToImeInsetsCutoutsAndCompactHeightThreshold() {
        // Typical landscape phone: 844x390dp @ 3.0 density (2532x1170px) -> compactDensity = true (< 400dp)
        val phone844 = OverlayWorkbenchLayout.compute(screenWidthPx = 2532, screenHeightPx = 1170, density = 3.0f)
        assertTrue(phone844.isLandscape)
        assertTrue("Expected compact density when height < 400dp", phone844.compactDensity)
        assertTrue(phone844.cardWidthPx >= (540 * 3.0f).toInt())
        assertTrue(phone844.cardWidthPx <= (740 * 3.0f).toInt() + 1)
        assertTrue(phone844.cardHeightPx <= 1170)

        // Same 844x390dp landscape phone WITH 180dp IME + 48dp left display cutout (Astra P1 #15)
        val imeInsets = OverlayWindowInsets(leftPx = 144, topPx = 0, rightPx = 0, bottomPx = 0, imeBottomPx = 540)
        val withIme = OverlayWorkbenchLayout.compute(
            screenWidthPx = 2532,
            screenHeightPx = 1170,
            density = 3.0f,
            insets = imeInsets,
        )
        assertTrue(withIme.isLandscape)
        assertTrue(withIme.compactDensity)
        // Card MUST strictly fit inside available height (1170 - 540 = 630px) so header & Start CTA never clip!
        assertTrue(
            "Expected cardHeightPx (${withIme.cardHeightPx}) <= availableHeightPx (${withIme.availableHeightPx})",
            withIme.cardHeightPx <= withIme.availableHeightPx,
        )
        assertTrue(withIme.cardWidthPx <= withIme.availableWidthPx)

        // Taller tablet landscape: 1280x800dp @ 2.0 density -> compactDensity = false (>= 400dp)
        val tablet = OverlayWorkbenchLayout.compute(screenWidthPx = 2560, screenHeightPx = 1600, density = 2.0f)
        assertTrue(tablet.isLandscape)
        assertFalse(tablet.compactDensity)

        // Portrait phone fallback: 1080x2400 @ 2.75 density
        val portrait = OverlayWorkbenchLayout.compute(screenWidthPx = 1080, screenHeightPx = 2400, density = 2.75f)
        assertFalse(portrait.isLandscape)
        assertEquals(portrait.cardWidthPx, portrait.leftPaneWidthPx)
        assertEquals(portrait.cardWidthPx, portrait.rightPaneWidthPx)
        assertTrue(portrait.cardWidthPx <= 1080)
    }

    @Test
    fun backdropTapGuardEnforcesOpenGracePointerIdTouchSlopAndMultiTouchRejection() {
        val shownAt = 10_000L
        assertFalse(OverlayWorkbenchLayout.shouldDismissOnBackdropTap(shownAt, downUptimeMs = 10_050L, upUptimeMs = 10_400L))
        assertFalse(OverlayWorkbenchLayout.shouldDismissOnBackdropTap(shownAt, downUptimeMs = 10_349L, upUptimeMs = 10_380L))
        assertFalse(OverlayWorkbenchLayout.shouldDismissOnBackdropTap(shownAt, downUptimeMs = -1L, upUptimeMs = 11_000L))
        assertTrue(OverlayWorkbenchLayout.shouldDismissOnBackdropTap(shownAt, downUptimeMs = 10_350L, upUptimeMs = 10_390L))

        val guard = BackdropTapGuard(touchSlopPx = 24f)

        // 1. Valid clean backdrop tap after 350ms grace -> dismisses
        guard.onDown(pointerId = 0, x = 50f, y = 50f, insideCard = false, shownAtUptimeMs = shownAt, nowUptimeMs = 10_500L, dismissAllowed = true)
        guard.onMove(pointerId = 0, x = 58f, y = 55f) // within 24px slop
        assertTrue(guard.onUp(pointerId = 0, x = 58f, y = 55f, insideCard = false, shownAtUptimeMs = shownAt, nowUptimeMs = 10_540L, dismissAllowed = true))

        // 2. Drag exceeding touchSlop -> MUST NOT dismiss
        guard.onDown(pointerId = 0, x = 50f, y = 50f, insideCard = false, shownAtUptimeMs = shownAt, nowUptimeMs = 11_000L, dismissAllowed = true)
        guard.onMove(pointerId = 0, x = 100f, y = 50f) // 50px > 24px slop
        assertFalse(guard.onUp(pointerId = 0, x = 100f, y = 50f, insideCard = false, shownAtUptimeMs = shownAt, nowUptimeMs = 11_050L, dismissAllowed = true))

        // 3. Multi-touch (secondary finger down) -> MUST NOT dismiss
        guard.onDown(pointerId = 0, x = 50f, y = 50f, insideCard = false, shownAtUptimeMs = shownAt, nowUptimeMs = 12_000L, dismissAllowed = true)
        guard.onPointerDown()
        assertFalse(guard.onUp(pointerId = 0, x = 50f, y = 50f, insideCard = false, shownAtUptimeMs = shownAt, nowUptimeMs = 12_040L, dismissAllowed = true))

        // 4. Mismatched pointerId on UP -> MUST NOT dismiss
        guard.onDown(pointerId = 0, x = 50f, y = 50f, insideCard = false, shownAtUptimeMs = shownAt, nowUptimeMs = 13_000L, dismissAllowed = true)
        assertFalse(guard.onUp(pointerId = 1, x = 50f, y = 50f, insideCard = false, shownAtUptimeMs = shownAt, nowUptimeMs = 13_040L, dismissAllowed = true))
    }

    @Test
    fun autoDetectSelectionNeverSilentlyFallsBackToFpWhenBattleEmptyOrModeUnsupported() {
        // Astra P1 #11: server with ONLY utility templates (no Battle configs!)
        val utilitiesOnly = listOf(
            "Jp/FP/default" to "FP",
            "Jp/Lottery/default" to "Lottery",
        )
        val presets = listOf("p1", "p2")

        // 1. Battle detected when Battle configs are empty -> selectedTemplateId MUST be null (NEVER FP!)
        val emptyBattle = OverlayLauncherPolicy.resolveAutoDetectWorkbenchSelection(
            detectedMode = "Battle",
            lastTab = OverlayLauncherPolicy.TAB_CURRENT_PAGE,
            canDetect = true,
            orderedTemplates = utilitiesOnly,
            presetIds = presets,
            lastPresetId = "p2",
        )
        assertEquals(0, emptyBattle.tabIndex)
        assertNull("Must NOT silently fall back to FP when Battle configs empty", emptyBattle.selectedTemplateId)
        assertEquals(OverlayDetectionOrigin.FALLBACK_BATTLE, emptyBattle.detectionOrigin)

        // 2. Timeout when Battle configs are empty -> selectedTemplateId MUST be null (NEVER FP!)
        val emptyTimeout = OverlayLauncherPolicy.resolveAutoDetectWorkbenchSelection(
            detectedMode = null,
            lastTab = OverlayLauncherPolicy.TAB_CURRENT_PAGE,
            canDetect = true,
            orderedTemplates = utilitiesOnly,
            presetIds = emptyList(),
            lastPresetId = null,
            detectionOriginHint = OverlayDetectionOrigin.TIMED_OUT,
        )
        assertNull(emptyTimeout.selectedTemplateId)
        assertEquals(OverlayDetectionOrigin.TIMED_OUT, emptyTimeout.detectionOrigin)

        // 3. Unsupported mode from upstream AutoDetect (e.g. "Skill") -> UNSUPPORTED_MODE, null selection!
        val fullTemplates = listOf("Cn/Battle/recent" to "Battle") + utilitiesOnly
        val unsupported = OverlayLauncherPolicy.resolveAutoDetectWorkbenchSelection(
            detectedMode = "Skill",
            lastTab = OverlayLauncherPolicy.TAB_PRESETS,
            canDetect = true,
            orderedTemplates = fullTemplates,
            presetIds = presets,
            lastPresetId = "p2",
        )
        assertEquals(0, unsupported.tabIndex)
        assertNull(unsupported.selectedTemplateId)
        assertEquals(OverlayDetectionOrigin.UNSUPPORTED_MODE, unsupported.detectionOrigin)
        assertEquals("Skill", unsupported.unsupportedMode)

        // 4. Specific utility mode detected -> EXPLICIT_MODE & selects Lottery directly
        val utilSel = OverlayLauncherPolicy.resolveAutoDetectWorkbenchSelection(
            detectedMode = "Lottery",
            lastTab = OverlayLauncherPolicy.TAB_PRESETS,
            canDetect = true,
            orderedTemplates = fullTemplates,
            presetIds = presets,
            lastPresetId = "p2",
        )
        assertEquals(0, utilSel.tabIndex)
        assertEquals("Jp/Lottery/default", utilSel.selectedTemplateId)
        assertEquals(OverlayDetectionOrigin.EXPLICIT_MODE, utilSel.detectionOrigin)

        // 5. Missing utility template (e.g. PresentBox not in templates) -> UNSUPPORTED_MODE, null selection!
        val missingUtil = OverlayLauncherPolicy.resolveAutoDetectWorkbenchSelection(
            detectedMode = "PresentBox",
            lastTab = OverlayLauncherPolicy.TAB_CURRENT_PAGE,
            canDetect = true,
            orderedTemplates = fullTemplates,
            presetIds = presets,
            lastPresetId = "p2",
        )
        assertNull(missingUtil.selectedTemplateId)
        assertEquals(OverlayDetectionOrigin.UNSUPPORTED_MODE, missingUtil.detectionOrigin)
        assertEquals("PresentBox", missingUtil.unsupportedMode)

        // 6. Battle detected with Battle configs present -> selects pinned recent Battle & FALLBACK_BATTLE origin
        val battleWithPresets = OverlayLauncherPolicy.resolveAutoDetectWorkbenchSelection(
            detectedMode = "Battle",
            lastTab = OverlayLauncherPolicy.TAB_PRESETS,
            canDetect = true,
            orderedTemplates = fullTemplates,
            presetIds = presets,
            lastPresetId = "p2",
        )
        assertEquals(1, battleWithPresets.tabIndex)
        assertEquals(1, battleWithPresets.selectedPresetIndex)
        assertEquals("Cn/Battle/recent", battleWithPresets.selectedTemplateId)
        assertEquals(OverlayDetectionOrigin.FALLBACK_BATTLE, battleWithPresets.detectionOrigin)
    }
}
