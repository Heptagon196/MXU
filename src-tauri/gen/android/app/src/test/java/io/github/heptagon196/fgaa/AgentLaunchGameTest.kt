package io.github.heptagon196.fgaa

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.*
import org.junit.Test

class AgentLaunchGameTest {

    private class FakeLaunchGameAdapter : AgentLaunchGameAdapter {
        var sdkInt: Int = 34
        var monoClockMs: Long = 1_000L
        var taskRunning: Boolean = false
        var installedPackages: MutableList<String> = mutableListOf("com.bilibili.fatego")
        var savedServer: String = "Cn"

        var shizukuStatus: LaunchShizukuStatus = LaunchShizukuStatus(
            available = true,
            supported = true,
            granted = true,
        )
        var overlayGranted: Boolean = true
        var grantOverlayResult: Boolean = true
        var landscapeMetrics: LaunchDisplayMetrics = LaunchDisplayMetrics(2400, 1080, 420)

        var virtualCaptureState: LaunchVirtualCaptureState = LaunchVirtualCaptureState(active = false)
        var virtualSessionActive: Boolean = false
        var virtualSessionState: LaunchVirtualSessionState = LaunchVirtualSessionState(connection = "disconnected")
        var virtualConnectPollsUntilConnected: Int = 1
        var virtualFramesPollsUntilReady: Int = 1
        var virtualConnectError: Exception? = null
        var virtualCreateError: Exception? = null
        var virtualLaunchError: Exception? = null
        var virtualCaptureStartError: Exception? = null
        var nextVirtualDisplayId: Int = 2
        var nextVirtualGeneration: Long = 1L
        var nextVirtualSession: Int = 3

        var localShizukuState: LaunchLocalShizukuState = LaunchLocalShizukuState(active = false)
        var localShizukuStartError: Exception? = null
        var localShizukuLaunchError: Exception? = null
        var nextLocalShizukuSession: Int = 5

        var localA11yState: LaunchLocalAccessibilityState = LaunchLocalAccessibilityState(
            accessibilityReady = false,
            captureReady = false,
        )
        var startActivityError: Exception? = null

        val callLog = mutableListOf<String>()
        private var connectPollCount = 0
        private var framePollCount = 0

        override fun androidSdkInt(): Int = sdkInt
        override fun nowMonoMs(): Long = monoClockMs
        override fun sleepMs(durationMs: Long) {
            monoClockMs += durationMs
        }

        override fun isTaskRunning(): Boolean = taskRunning
        override fun isPackageInstalled(packageName: String): Boolean = packageName in installedPackages
        override fun installedFgoPackages(): List<String> = installedPackages.toList()
        override fun savedOverlayServer(): String = savedServer

        override fun queryShizukuStatus(): LaunchShizukuStatus = shizukuStatus
        override fun isOverlayPermissionGranted(): Boolean = overlayGranted
        override fun grantOverlayViaShizuku(): Boolean {
            callLog.add("grantOverlayViaShizuku")
            if (grantOverlayResult) overlayGranted = true
            return overlayGranted
        }

        override fun defaultDisplayLandscapeMetrics(): LaunchDisplayMetrics = landscapeMetrics

        override fun queryVirtualCaptureState(): LaunchVirtualCaptureState = virtualCaptureState
        override fun isVirtualSessionActive(): Boolean = virtualSessionActive

        override fun virtualConnect() {
            callLog.add("virtualConnect")
            virtualConnectError?.let { throw it }
            virtualSessionActive = true
            connectPollCount = 0
            virtualSessionState = virtualSessionState.copy(connection = "connecting", error = "")
        }

        override fun queryVirtualSessionStatus(): LaunchVirtualSessionState {
            if (virtualSessionState.connection == "connecting") {
                connectPollCount++
                if (connectPollCount >= virtualConnectPollsUntilConnected) {
                    virtualSessionState = virtualSessionState.copy(connection = "connected")
                }
            } else if (virtualSessionState.connection == "connected" &&
                virtualSessionState.displayId > 0 &&
                virtualSessionState.gamePackage.isNotBlank() &&
                virtualSessionState.frames == 0L
            ) {
                framePollCount++
                if (framePollCount >= virtualFramesPollsUntilReady) {
                    virtualSessionState = virtualSessionState.copy(frames = 1L)
                }
            }
            return virtualSessionState
        }

        override fun virtualCreate(
            width: Int,
            height: Int,
            densityDpi: Int,
            compatibleOnly: Boolean,
        ): LaunchVirtualSessionState {
            callLog.add("virtualCreate(${width}x$height@$densityDpi)")
            virtualCreateError?.let { throw it }
            val gen = nextVirtualGeneration++
            virtualSessionState = LaunchVirtualSessionState(
                connection = "connected",
                displayId = nextVirtualDisplayId,
                generation = gen,
                width = width,
                height = height,
                frames = 0L,
            )
            return virtualSessionState
        }

        override fun virtualLaunchGame(generation: Long, packageName: String): LaunchVirtualSessionState {
            callLog.add("virtualLaunchGame($generation,$packageName)")
            virtualLaunchError?.let { throw it }
            framePollCount = 0
            virtualSessionState = virtualSessionState.copy(
                generation = generation,
                gamePackage = packageName,
                gameTaskState = GameTaskState.ON_TARGET_DISPLAY.name,
                frames = 0L,
            )
            if (virtualCaptureState.active) {
                virtualCaptureState = virtualCaptureState.copy(
                    gamePackage = packageName,
                    gameTaskState = GameTaskState.ON_TARGET_DISPLAY.name,
                )
            }
            return virtualSessionState
        }

        override fun virtualCaptureStart(generation: Long): LaunchVirtualCaptureState {
            callLog.add("virtualCaptureStart($generation)")
            virtualCaptureStartError?.let { throw it }
            virtualCaptureState = LaunchVirtualCaptureState(
                active = true,
                draining = false,
                session = nextVirtualSession++,
                displayId = virtualSessionState.displayId,
                generation = generation,
                width = virtualSessionState.width,
                height = virtualSessionState.height,
                awaitingFreshFrame = false,
                gamePackage = virtualSessionState.gamePackage,
                gameTaskState = virtualSessionState.gameTaskState,
            )
            return virtualCaptureState
        }

        override fun virtualDisconnect() {
            callLog.add("virtualDisconnect")
            virtualSessionActive = false
            virtualSessionState = LaunchVirtualSessionState(connection = "disconnected")
            virtualCaptureState = LaunchVirtualCaptureState(active = false)
        }

        override fun queryLocalShizukuState(): LaunchLocalShizukuState = localShizukuState

        override fun startLocalShizukuCapture(
            preferredTier: Int,
            foregroundAppGuardEnabled: Boolean,
            targetPackage: String,
        ): LaunchLocalShizukuState {
            callLog.add("startLocalShizukuCapture($preferredTier,$foregroundAppGuardEnabled,$targetPackage)")
            localShizukuStartError?.let { throw it }
            localShizukuState = LaunchLocalShizukuState(
                active = true,
                draining = false,
                session = nextLocalShizukuSession++,
                width = 2400,
                height = 1080,
                overlayGranted = overlayGranted,
                foregroundPackage = localShizukuState.foregroundPackage,
            )
            return localShizukuState
        }

        override fun setLocalShizukuTargetPackage(targetPackage: String) {
            callLog.add("setLocalShizukuTargetPackage($targetPackage)")
        }

        override fun stopLocalShizukuCapture() {
            callLog.add("stopLocalShizukuCapture")
            localShizukuState = LaunchLocalShizukuState(active = false)
        }

        override fun localShizukuLaunchGame(packageName: String) {
            callLog.add("localShizukuLaunchGame($packageName)")
            localShizukuLaunchError?.let { throw it }
            localShizukuState = localShizukuState.copy(foregroundPackage = packageName)
        }

        override fun queryLocalAccessibilityState(): LaunchLocalAccessibilityState = localA11yState

        override fun stopLocalCapture() {
            callLog.add("stopLocalCapture")
            localA11yState = localA11yState.copy(captureReady = false, captureActiveOrRequested = false, session = -1)
        }

        override fun updateLocalShizukuOverlayState(active: Boolean, overlayGranted: Boolean) {
            callLog.add("updateLocalShizukuOverlayState($active,$overlayGranted)")
        }

        override fun updateLocalAccessibilityOverlayState(active: Boolean) {
            callLog.add("updateLocalAccessibilityOverlayState($active)")
        }

        override fun refreshRunControls() {
            callLog.add("refreshRunControls")
        }

        override fun startActivityLaunchGame(packageName: String) {
            callLog.add("startActivityLaunchGame($packageName)")
            startActivityError?.let { throw it }
            localA11yState = localA11yState.copy(foregroundPackage = packageName)
            if (localShizukuState.active) {
                localShizukuState = localShizukuState.copy(foregroundPackage = packageName)
            }
        }
    }

    // -------------------------------------------------------------------------
    // 1. Auto mode prefers background virtual display when Shizuku is available
    // -------------------------------------------------------------------------

    @Test
    fun autoModePrefersVirtualDisplayWhenShizukuAvailable() {
        val adapter = FakeLaunchGameAdapter()
        val raw = AgentLaunchGameOrchestrator.launchJson("""{"mode":"auto"}""", adapter)
        val json = Json.parseToJsonElement(raw).jsonObject

        assertTrue(json["ok"]!!.jsonPrimitive.boolean)
        assertTrue(json["accepted"]!!.jsonPrimitive.boolean)
        assertEquals(AgentLaunchGameOrchestrator.CODE_OK, json["code"]!!.jsonPrimitive.content)
        assertEquals("auto", json["requestedMode"]!!.jsonPrimitive.content)
        assertEquals("virtual", json["effectiveMode"]!!.jsonPrimitive.content)
        assertEquals("virtual_shizuku", json["backend"]!!.jsonPrimitive.content)
        assertFalse(json["reused"]!!.jsonPrimitive.boolean)
        assertFalse(json["overlayShown"]!!.jsonPrimitive.boolean)
        assertEquals("com.bilibili.fatego", json["packageName"]!!.jsonPrimitive.content)
        assertEquals("Cn", json["server"]!!.jsonPrimitive.content)
        assertEquals(2, json["displayId"]!!.jsonPrimitive.int)
        assertEquals(3, json["captureSession"]!!.jsonPrimitive.int)
        assertEquals(1280, json["width"]!!.jsonPrimitive.int)
        assertEquals(720, json["height"]!!.jsonPrimitive.int)
        assertTrue(json["missingPermissions"]!!.jsonArray.isEmpty())

        assertEquals(
            listOf(
                "virtualConnect",
                "virtualCreate(1280x720@420)",
                "virtualLaunchGame(1,com.bilibili.fatego)",
                "virtualCaptureStart(1)",
            ),
            adapter.callLog,
        )
    }

    @Test
    fun autoModeStopsIdleLocalShizukuBeforeStartingVirtualDisplay() {
        val adapter = FakeLaunchGameAdapter().apply {
            localShizukuState = LaunchLocalShizukuState(
                active = true,
                session = 9,
                width = 2400,
                height = 1080,
                overlayGranted = true,
            )
        }
        val resp = AgentLaunchGameOrchestrator.launch("{}", adapter)

        assertTrue(resp.ok)
        assertEquals("virtual", resp.effectiveMode)
        assertEquals("virtual_shizuku", resp.backend)
        assertEquals("stopLocalShizukuCapture", adapter.callLog.first())
        assertTrue("virtualConnect" in adapter.callLog)
    }

    // -------------------------------------------------------------------------
    // 2. Auto mode falls back to overlay + launch FGO when virtual fails/unavailable
    // -------------------------------------------------------------------------

    @Test
    fun autoModeFallsBackToLocalShizukuOverlayWhenVirtualCreateFails() {
        val adapter = FakeLaunchGameAdapter().apply {
            virtualCreateError = IllegalStateException("ROM blocked virtual display creation")
            overlayGranted = false
            grantOverlayResult = true
        }
        val resp = AgentLaunchGameOrchestrator.launch("""{"mode":"auto","server":"CN"}""", adapter)

        assertTrue(resp.ok)
        assertTrue(resp.accepted)
        assertEquals(AgentLaunchGameOrchestrator.CODE_OK, resp.code)
        assertEquals("auto", resp.requestedMode)
        assertEquals("overlay", resp.effectiveMode)
        assertEquals("local_shizuku", resp.backend)
        assertTrue(resp.overlayShown)
        assertFalse(resp.reused)
        assertEquals(0, resp.displayId)
        assertEquals(5, resp.captureSession)
        assertEquals("com.bilibili.fatego", resp.packageName)
        assertEquals("Cn", resp.server)
        assertTrue(resp.missingPermissions.isEmpty())

        // Verify mid-way virtual failure disconnected cleanly before falling back to overlay.
        assertTrue("virtualDisconnect" in adapter.callLog)
        assertTrue("grantOverlayViaShizuku" in adapter.callLog)
        assertTrue("startLocalShizukuCapture(0,true,com.bilibili.fatego)" in adapter.callLog)
        assertTrue("updateLocalShizukuOverlayState(true,true)" in adapter.callLog)
        assertTrue("refreshRunControls" in adapter.callLog)
        assertTrue("localShizukuLaunchGame(com.bilibili.fatego)" in adapter.callLog)
    }

    @Test
    fun autoModeFallsBackToLocalAccessibilityOverlayWhenShizukuUnavailable() {
        val adapter = FakeLaunchGameAdapter().apply {
            shizukuStatus = LaunchShizukuStatus(available = false, supported = false, granted = false)
            localA11yState = LaunchLocalAccessibilityState(
                accessibilityReady = true,
                captureReady = true,
                session = 14,
                width = 1920,
                height = 1080,
                foregroundPackage = "io.github.heptagon196.fgaa",
            )
            installedPackages = mutableListOf("com.aniplex.fategrandorder")
            savedServer = "Jp"
        }
        val resp = AgentLaunchGameOrchestrator.launch("""{"mode":"auto"}""", adapter)

        assertTrue(resp.ok)
        assertEquals("auto", resp.requestedMode)
        assertEquals("overlay", resp.effectiveMode)
        assertEquals("local_accessibility", resp.backend)
        assertTrue(resp.overlayShown)
        assertFalse(resp.reused)
        assertEquals("com.aniplex.fategrandorder", resp.packageName)
        assertEquals("Jp", resp.server)
        assertEquals(0, resp.displayId)
        assertEquals(14, resp.captureSession)
        assertTrue("updateLocalAccessibilityOverlayState(true)" in adapter.callLog)
        assertTrue("refreshRunControls" in adapter.callLog)
        assertTrue("startActivityLaunchGame(com.aniplex.fategrandorder)" in adapter.callLog)
        assertFalse("virtualConnect" in adapter.callLog)
    }

    // -------------------------------------------------------------------------
    // 3. Explicit virtual mode NEVER falls back to overlay
    // -------------------------------------------------------------------------

    @Test
    fun virtualModeNeverFallsBackWhenShizukuMissing() {
        val adapter = FakeLaunchGameAdapter().apply {
            shizukuStatus = LaunchShizukuStatus(available = true, supported = true, granted = false)
            localA11yState = LaunchLocalAccessibilityState(
                accessibilityReady = true,
                captureReady = true,
                session = 14,
                width = 1920,
                height = 1080,
            )
        }
        val resp = AgentLaunchGameOrchestrator.launch("""{"mode":"virtual"}""", adapter)

        assertFalse(resp.ok)
        assertFalse(resp.accepted)
        assertEquals(AgentLaunchGameOrchestrator.CODE_MISSING_PERMISSIONS, resp.code)
        assertEquals("virtual", resp.requestedMode)
        assertNull(resp.effectiveMode)
        assertEquals(listOf("shizuku"), resp.missingPermissions)
        assertTrue(adapter.callLog.isEmpty())
    }

    @Test
    fun virtualModeNeverFallsBackWhenVirtualDisplayCreationFails() {
        val adapter = FakeLaunchGameAdapter().apply {
            virtualCreateError = IllegalStateException("VirtualDisplay creation rejected")
            localA11yState = LaunchLocalAccessibilityState(
                accessibilityReady = true,
                captureReady = true,
                session = 14,
                width = 1920,
                height = 1080,
            )
        }
        val resp = AgentLaunchGameOrchestrator.launch("""{"mode":"virtual"}""", adapter)

        assertFalse(resp.ok)
        assertFalse(resp.accepted)
        assertEquals(AgentLaunchGameOrchestrator.CODE_VIRTUAL_DISPLAY_UNAVAILABLE, resp.code)
        assertEquals("virtual", resp.requestedMode)
        assertNull(resp.effectiveMode)
        assertTrue("virtualDisconnect" in adapter.callLog)
        assertFalse(adapter.callLog.any { it.startsWith("startLocalShizukuCapture") })
        assertFalse(adapter.callLog.any { it.startsWith("localShizukuLaunchGame") })
        assertFalse(adapter.callLog.any { it.startsWith("startActivityLaunchGame") })
    }

    // -------------------------------------------------------------------------
    // 4. Explicit overlay (and "floating" alias) uses overlay even when virtual available
    // -------------------------------------------------------------------------

    @Test
    fun overlayModeExplicitlyDisconnectsIdleVirtualAndLaunchesOverlayEvenWhenShizukuAvailable() {
        val adapter = FakeLaunchGameAdapter().apply {
            virtualSessionActive = true
            virtualCaptureState = LaunchVirtualCaptureState(
                active = true,
                session = 3,
                displayId = 2,
                generation = 1L,
                width = 1280,
                height = 720,
                gamePackage = "com.bilibili.fatego",
                gameTaskState = GameTaskState.ON_TARGET_DISPLAY.name,
            )
        }
        val resp = AgentLaunchGameOrchestrator.launch("""{"mode":"floating"}""", adapter)

        assertTrue(resp.ok)
        assertEquals("overlay", resp.requestedMode)
        assertEquals("overlay", resp.effectiveMode)
        assertEquals("local_shizuku", resp.backend)
        assertTrue(resp.overlayShown)
        assertEquals(0, resp.displayId)
        assertEquals("virtualDisconnect", adapter.callLog.first())
        assertTrue("startLocalShizukuCapture(0,true,com.bilibili.fatego)" in adapter.callLog)
        assertTrue("localShizukuLaunchGame(com.bilibili.fatego)" in adapter.callLog)
        assertFalse("virtualConnect" in adapter.callLog)
    }

    @Test
    fun overlayModeFallsBackToStartActivityWhenLocalShizukuLaunchThrows() {
        val adapter = FakeLaunchGameAdapter().apply {
            localShizukuLaunchError = IllegalStateException("BAL fallback test")
        }
        val resp = AgentLaunchGameOrchestrator.launch("""{"mode":"overlay"}""", adapter)

        assertTrue(resp.ok)
        assertEquals("overlay", resp.effectiveMode)
        assertEquals("local_shizuku", resp.backend)
        assertTrue("localShizukuLaunchGame(com.bilibili.fatego)" in adapter.callLog)
        assertTrue("startActivityLaunchGame(com.bilibili.fatego)" in adapter.callLog)
    }

    // -------------------------------------------------------------------------
    // 5. Idempotent reuse (idle & task running) + TASK_RUNNING conflict guard
    // -------------------------------------------------------------------------

    @Test
    fun idempotentReuseWhenVirtualDisplayAlreadyActiveAndIdle() {
        val adapter = FakeLaunchGameAdapter().apply {
            virtualSessionActive = true
            virtualCaptureState = LaunchVirtualCaptureState(
                active = true,
                session = 8,
                displayId = 4,
                generation = 2L,
                width = 1920,
                height = 1080,
                gamePackage = "com.bilibili.fatego",
                gameTaskState = GameTaskState.ON_TARGET_DISPLAY.name,
            )
        }
        val resp = AgentLaunchGameOrchestrator.launch("""{"mode":"auto"}""", adapter)

        assertTrue(resp.ok)
        assertTrue(resp.reused)
        assertEquals("virtual", resp.effectiveMode)
        assertEquals("virtual_shizuku", resp.backend)
        assertEquals(4, resp.displayId)
        assertEquals(8, resp.captureSession)
        assertTrue(adapter.callLog.isEmpty())
    }

    @Test
    fun taskRunningIdempotentlyReusesMatchingModeAndPackageButRejectsMismatch() {
        val adapter = FakeLaunchGameAdapter().apply {
            taskRunning = true
            installedPackages = mutableListOf("com.bilibili.fatego", "com.aniplex.fategrandorder")
            virtualSessionActive = true
            virtualCaptureState = LaunchVirtualCaptureState(
                active = true,
                session = 8,
                displayId = 4,
                generation = 2L,
                width = 1920,
                height = 1080,
                gamePackage = "com.bilibili.fatego",
                gameTaskState = GameTaskState.ON_TARGET_DISPLAY.name,
            )
        }

        // Same mode + same package -> idempotent ok + reused=true
        val same = AgentLaunchGameOrchestrator.launch(
            """{"mode":"virtual","packageName":"com.bilibili.fatego"}""",
            adapter,
        )
        assertTrue(same.ok)
        assertTrue(same.reused)
        assertEquals("virtual", same.effectiveMode)
        assertEquals(4, same.displayId)
        assertTrue(adapter.callLog.isEmpty())

        // Different mode (overlay requested while virtual task running) -> TASK_RUNNING, never disconnects!
        val modeMismatch = AgentLaunchGameOrchestrator.launch(
            """{"mode":"overlay","packageName":"com.bilibili.fatego"}""",
            adapter,
        )
        assertFalse(modeMismatch.ok)
        assertEquals(AgentLaunchGameOrchestrator.CODE_TASK_RUNNING, modeMismatch.code)
        assertTrue(adapter.callLog.isEmpty())

        // Different FGO package while task running -> TASK_RUNNING, never switches!
        val pkgMismatch = AgentLaunchGameOrchestrator.launch(
            """{"mode":"virtual","packageName":"com.aniplex.fategrandorder"}""",
            adapter,
        )
        assertFalse(pkgMismatch.ok)
        assertEquals(AgentLaunchGameOrchestrator.CODE_TASK_RUNNING, pkgMismatch.code)
        assertTrue(adapter.callLog.isEmpty())
    }

    // -------------------------------------------------------------------------
    // 6. Strict 15-package FGO whitelist & server/region resolution
    // -------------------------------------------------------------------------

    @Test
    fun rejectsNonFgoPackageImmediatelyWithInvalidGamePackage() {
        val adapter = FakeLaunchGameAdapter()
        val resp = AgentLaunchGameOrchestrator.launch(
            """{"mode":"auto","packageName":"com.android.settings"}""",
            adapter,
        )
        assertFalse(resp.ok)
        assertFalse(resp.accepted)
        assertEquals(AgentLaunchGameOrchestrator.CODE_INVALID_GAME_PACKAGE, resp.code)
        assertTrue(adapter.callLog.isEmpty())
    }

    @Test
    fun rejectsInvalidModeAndResolvesRegionAliasesAndNotInstalledPackages() {
        val adapter = FakeLaunchGameAdapter().apply {
            installedPackages = mutableListOf("io.rayshift.betterfgo.en")
            savedServer = "Cn"
        }

        val badMode = AgentLaunchGameOrchestrator.launch("""{"mode":"headless"}""", adapter)
        assertFalse(badMode.ok)
        assertEquals(AgentLaunchGameOrchestrator.CODE_INVALID_MODE, badMode.code)

        // Region alias "NA" resolves to installed En BFGO package
        val naLaunch = AgentLaunchGameOrchestrator.launch("""{"mode":"virtual","server":"NA"}""", adapter)
        assertTrue(naLaunch.ok)
        assertEquals("io.rayshift.betterfgo.en", naLaunch.packageName)
        assertEquals("En BFGO", naLaunch.server)

        // Uninstalled FGO package -> GAME_NOT_INSTALLED
        val missingPkg = AgentLaunchGameOrchestrator.launch(
            """{"mode":"auto","packageName":"com.netmarble.fgok"}""",
            adapter,
        )
        assertFalse(missingPkg.ok)
        assertEquals(AgentLaunchGameOrchestrator.CODE_GAME_NOT_INSTALLED, missingPkg.code)
    }

    // -------------------------------------------------------------------------
    // 7. Missing permissions reporting when neither Shizuku nor Accessibility+Capture ready
    // -------------------------------------------------------------------------

    @Test
    fun reportsAccurateMissingPermissionsWhenNoBackendIsReady() {
        val adapter = FakeLaunchGameAdapter().apply {
            shizukuStatus = LaunchShizukuStatus(available = false, supported = false, granted = false)
            overlayGranted = false
            localA11yState = LaunchLocalAccessibilityState(
                accessibilityReady = false,
                captureReady = false,
            )
        }
        val resp = AgentLaunchGameOrchestrator.launch("""{"mode":"auto"}""", adapter)

        assertFalse(resp.ok)
        assertFalse(resp.accepted)
        assertEquals(AgentLaunchGameOrchestrator.CODE_MISSING_PERMISSIONS, resp.code)
        assertEquals(
            listOf("shizuku", "accessibility", "screen_capture", "overlay"),
            resp.missingPermissions,
        )
        assertTrue(resp.message.isNotBlank())

        // If accessibility IS enabled (which provides AccessibilityOverlayHost), overlay is NOT reported missing:
        adapter.localA11yState = LaunchLocalAccessibilityState(
            accessibilityReady = true,
            captureReady = false,
        )
        val partial = AgentLaunchGameOrchestrator.launch("""{"mode":"overlay"}""", adapter)
        assertFalse(partial.ok)
        assertEquals(AgentLaunchGameOrchestrator.CODE_MISSING_PERMISSIONS, partial.code)
        assertEquals(listOf("shizuku", "screen_capture"), partial.missingPermissions)
    }

    @Test
    fun clampsHighResolutionVirtualDisplayMetricsWithinValidFrameLimits() {
        val highRes = AgentLaunchGameOrchestrator.clampVirtualDisplayMetrics(1440, 3200, 560)
        assertTrue(highRes.width > highRes.height)
        assertTrue(VirtualFrame.validDimensions(highRes.width, highRes.height))
        assertEquals(480, highRes.densityDpi)

        val standard = AgentLaunchGameOrchestrator.clampVirtualDisplayMetrics(1080, 2400, 420)
        assertEquals(LaunchDisplayMetrics(2400, 1080, 420), standard)

        // Item 2b: default virtual display resolution is 1280x720 preserving device densityDpi (clamped to 120..480).
        assertEquals(LaunchDisplayMetrics(1280, 720, 420), AgentLaunchGameOrchestrator.defaultVirtualDisplayMetrics(420))
        assertEquals(LaunchDisplayMetrics(1280, 720, 480), AgentLaunchGameOrchestrator.defaultVirtualDisplayMetrics(560))
        assertEquals(LaunchDisplayMetrics(1280, 720, 240), AgentLaunchGameOrchestrator.defaultVirtualDisplayMetrics(0))
    }

    // -------------------------------------------------------------------------
    // 8. RC-11: forceRecreate & inputFaulted / uncertain auto-recreate
    // -------------------------------------------------------------------------

    @Test
    fun forceRecreateDisconnectsHealthyVirtualDisplayAndColdCreatesFreshDisplay() {
        val adapter = FakeLaunchGameAdapter().apply {
            virtualSessionActive = true
            nextVirtualDisplayId = 9
            nextVirtualGeneration = 4L
            nextVirtualSession = 12
            virtualCaptureState = LaunchVirtualCaptureState(
                active = true,
                session = 8,
                displayId = 4,
                generation = 2L,
                width = 1920,
                height = 1080,
                gamePackage = "com.bilibili.fatego",
                gameTaskState = GameTaskState.ON_TARGET_DISPLAY.name,
                inputFaulted = false,
            )
        }

        val resp = AgentLaunchGameOrchestrator.launch(
            """{"mode":"virtual","forceRecreate":true}""",
            adapter,
        )

        assertTrue(resp.ok)
        assertTrue(resp.accepted)
        assertFalse(resp.reused)
        assertEquals("virtual", resp.effectiveMode)
        assertEquals("virtual_shizuku", resp.backend)
        assertEquals(9, resp.displayId)
        assertEquals(12, resp.captureSession)
        assertEquals(
            listOf(
                "virtualDisconnect",
                "virtualConnect",
                "virtualCreate(1280x720@420)",
                "virtualLaunchGame(4,com.bilibili.fatego)",
                "virtualCaptureStart(4)",
            ),
            adapter.callLog,
        )
    }

    @Test
    fun forceRecreateRejectsWhenTaskIsRunningWithoutDisconnecting() {
        val adapter = FakeLaunchGameAdapter().apply {
            taskRunning = true
            virtualSessionActive = true
            virtualCaptureState = LaunchVirtualCaptureState(
                active = true,
                session = 8,
                displayId = 4,
                generation = 2L,
                width = 1920,
                height = 1080,
                gamePackage = "com.bilibili.fatego",
                gameTaskState = GameTaskState.ON_TARGET_DISPLAY.name,
            )
        }

        val resp = AgentLaunchGameOrchestrator.launch(
            """{"mode":"virtual","packageName":"com.bilibili.fatego","forceRecreate":true}""",
            adapter,
        )

        assertFalse(resp.ok)
        assertFalse(resp.accepted)
        assertEquals(AgentLaunchGameOrchestrator.CODE_TASK_RUNNING, resp.code)
        assertTrue(adapter.callLog.isEmpty())
    }

    @Test
    fun autoRecreatesVirtualDisplayWhenExistingInputIsFaulted() {
        val adapter = FakeLaunchGameAdapter().apply {
            virtualSessionActive = true
            nextVirtualDisplayId = 15
            nextVirtualGeneration = 7L
            nextVirtualSession = 21
            virtualCaptureState = LaunchVirtualCaptureState(
                active = true,
                session = 8,
                displayId = 4,
                generation = 2L,
                width = 1920,
                height = 1080,
                gamePackage = "com.bilibili.fatego",
                gameTaskState = GameTaskState.ON_TARGET_DISPLAY.name,
                inputFaulted = true,
            )
        }

        val resp = AgentLaunchGameOrchestrator.launch("""{"mode":"auto"}""", adapter)

        assertTrue(resp.ok)
        assertFalse(resp.reused)
        assertEquals("virtual", resp.effectiveMode)
        assertEquals(15, resp.displayId)
        assertEquals(21, resp.captureSession)
        assertEquals("virtualDisconnect", adapter.callLog.first())
        assertTrue("virtualConnect" in adapter.callLog)
        assertTrue("virtualCaptureStart(7)" in adapter.callLog)
    }

    @Test
    fun autoRecreatesVirtualDisplayWhenExistingErrorMentionsUncertain() {
        val adapter = FakeLaunchGameAdapter().apply {
            virtualSessionActive = true
            nextVirtualDisplayId = 18
            nextVirtualGeneration = 9L
            nextVirtualSession = 25
            virtualCaptureState = LaunchVirtualCaptureState(
                active = true,
                session = 8,
                displayId = 4,
                generation = 2L,
                width = 1920,
                height = 1080,
                gamePackage = "com.bilibili.fatego",
                gameTaskState = GameTaskState.ON_TARGET_DISPLAY.name,
                inputFaulted = false,
                error = "Virtual input is UNCERTAIN; release the display before reconnecting",
            )
        }

        val resp = AgentLaunchGameOrchestrator.launch("""{"mode":"virtual"}""", adapter)

        assertTrue(resp.ok)
        assertFalse(resp.reused)
        assertEquals(18, resp.displayId)
        assertEquals(25, resp.captureSession)
        assertEquals("virtualDisconnect", adapter.callLog.first())
        assertTrue("virtualCreate(1280x720@420)" in adapter.callLog)
    }

    @Test
    fun rejectsNonBooleanForceRecreateField() {
        val adapter = FakeLaunchGameAdapter()
        val resp = AgentLaunchGameOrchestrator.launch("""{"mode":"virtual","forceRecreate":"yes"}""", adapter)
        assertFalse(resp.ok)
        assertEquals(AgentLaunchGameOrchestrator.CODE_LAUNCH_FAILED, resp.code)
        assertTrue(adapter.callLog.isEmpty())
    }

    // -------------------------------------------------------------------------
    // API-06: Explicit backend selection (no silent fallback + contradiction checks)
    // -------------------------------------------------------------------------

    @Test
    fun explicitLocalAccessibilityStopsShizukuAndNeverFallsBackToShizuku() {
        val adapter = FakeLaunchGameAdapter().apply {
            // Shizuku IS granted & local_shizuku IS active, but screen_capture is NOT ready!
            shizukuStatus = LaunchShizukuStatus(available = true, supported = true, granted = true)
            localShizukuState = LaunchLocalShizukuState(active = true, session = 9, width = 2400, height = 1080)
            localA11yState = LaunchLocalAccessibilityState(accessibilityReady = true, captureReady = false)
        }

        val resp = AgentLaunchGameOrchestrator.launch(
            """{"mode":"overlay","backend":"local_accessibility"}""",
            adapter,
        )

        assertFalse(resp.ok)
        assertEquals(AgentLaunchGameOrchestrator.CODE_MISSING_PERMISSIONS, resp.code)
        assertEquals(AgentLaunchGameOrchestrator.BACKEND_LOCAL_ACCESSIBILITY, resp.backend)
        assertEquals(listOf(AgentLaunchGameOrchestrator.PERM_SCREEN_CAPTURE), resp.missingPermissions)
        assertFalse("shizuku" in resp.missingPermissions)
        assertTrue("stopLocalShizukuCapture" in adapter.callLog)
        assertFalse(adapter.callLog.any { it.startsWith("startLocalShizukuCapture") })
    }

    @Test
    fun explicitLocalAccessibilityReportsBothMissingPermissionsWithoutShizuku() {
        val adapter = FakeLaunchGameAdapter().apply {
            shizukuStatus = LaunchShizukuStatus(available = true, supported = true, granted = true)
            localA11yState = LaunchLocalAccessibilityState(accessibilityReady = false, captureReady = false)
        }

        val resp = AgentLaunchGameOrchestrator.launch(
            """{"mode":"auto","backend":"local_accessibility"}""",
            adapter,
        )

        assertFalse(resp.ok)
        assertEquals(AgentLaunchGameOrchestrator.CODE_MISSING_PERMISSIONS, resp.code)
        assertEquals(
            listOf(AgentLaunchGameOrchestrator.PERM_ACCESSIBILITY, AgentLaunchGameOrchestrator.PERM_SCREEN_CAPTURE),
            resp.missingPermissions,
        )
        assertFalse("shizuku" in resp.missingPermissions)
    }

    @Test
    fun explicitLocalAccessibilityStopsIdleVirtualAndLocalShizukuThenLaunches() {
        val adapter = FakeLaunchGameAdapter().apply {
            virtualCaptureState = LaunchVirtualCaptureState(active = true, session = 3, displayId = 2, width = 1280, height = 720)
            virtualSessionActive = true
            localShizukuState = LaunchLocalShizukuState(active = true, session = 4, width = 2400, height = 1080)
            localA11yState = LaunchLocalAccessibilityState(
                accessibilityReady = true,
                captureReady = true,
                session = 11,
                width = 2400,
                height = 1080,
            )
        }

        val resp = AgentLaunchGameOrchestrator.launch(
            """{"mode":"overlay","backend":"local_accessibility"}""",
            adapter,
        )

        assertTrue(resp.ok)
        assertEquals(AgentLaunchGameOrchestrator.MODE_OVERLAY, resp.effectiveMode)
        assertEquals(AgentLaunchGameOrchestrator.BACKEND_LOCAL_ACCESSIBILITY, resp.backend)
        assertEquals(11, resp.captureSession)
        assertTrue("virtualDisconnect" in adapter.callLog)
        assertTrue("stopLocalShizukuCapture" in adapter.callLog)
        assertTrue("startActivityLaunchGame(com.bilibili.fatego)" in adapter.callLog)
    }

    @Test
    fun explicitLocalShizukuNeverFallsBackToLocalAccessibilityWhenShizukuMissing() {
        val adapter = FakeLaunchGameAdapter().apply {
            shizukuStatus = LaunchShizukuStatus(available = true, supported = true, granted = false)
            localA11yState = LaunchLocalAccessibilityState(
                accessibilityReady = true,
                captureReady = true,
                session = 7,
                width = 2400,
                height = 1080,
            )
        }

        val resp = AgentLaunchGameOrchestrator.launch(
            """{"mode":"overlay","backend":"local_shizuku"}""",
            adapter,
        )

        assertFalse(resp.ok)
        assertEquals(AgentLaunchGameOrchestrator.CODE_MISSING_PERMISSIONS, resp.code)
        assertEquals(AgentLaunchGameOrchestrator.BACKEND_LOCAL_SHIZUKU, resp.backend)
        assertEquals(listOf(AgentLaunchGameOrchestrator.PERM_SHIZUKU), resp.missingPermissions)
        assertFalse(adapter.callLog.any { it.startsWith("updateLocalAccessibilityOverlayState") })
    }

    @Test
    fun explicitLocalShizukuNeverFallsBackToLocalAccessibilityOnStartFailure() {
        val adapter = FakeLaunchGameAdapter().apply {
            shizukuStatus = LaunchShizukuStatus(available = true, supported = true, granted = true)
            localShizukuStartError = IllegalStateException("shizuku binder crashed")
            localA11yState = LaunchLocalAccessibilityState(
                accessibilityReady = true,
                captureReady = true,
                session = 7,
                width = 2400,
                height = 1080,
            )
        }

        val resp = AgentLaunchGameOrchestrator.launch(
            """{"mode":"overlay","backend":"local_shizuku"}""",
            adapter,
        )

        assertFalse(resp.ok)
        assertEquals(AgentLaunchGameOrchestrator.CODE_LAUNCH_FAILED, resp.code)
        assertEquals(AgentLaunchGameOrchestrator.BACKEND_LOCAL_SHIZUKU, resp.backend)
        assertFalse(adapter.callLog.any { it.startsWith("updateLocalAccessibilityOverlayState") })
    }

    @Test
    fun rejectsInvalidAndContradictoryModeBackendCombinations() {
        val adapter = FakeLaunchGameAdapter()

        val unknown = AgentLaunchGameOrchestrator.launch("""{"mode":"auto","backend":"magic"}""", adapter)
        assertFalse(unknown.ok)
        assertEquals(AgentLaunchGameOrchestrator.CODE_INVALID_BACKEND, unknown.code)

        val virtualWithA11y = AgentLaunchGameOrchestrator.launch(
            """{"mode":"virtual","backend":"local_accessibility"}""",
            adapter,
        )
        assertFalse(virtualWithA11y.ok)
        assertEquals(AgentLaunchGameOrchestrator.CODE_INVALID_BACKEND, virtualWithA11y.code)

        val virtualWithLocalShizuku = AgentLaunchGameOrchestrator.launch(
            """{"mode":"virtual","backend":"local_shizuku"}""",
            adapter,
        )
        assertFalse(virtualWithLocalShizuku.ok)
        assertEquals(AgentLaunchGameOrchestrator.CODE_INVALID_BACKEND, virtualWithLocalShizuku.code)

        val overlayWithVirtual = AgentLaunchGameOrchestrator.launch(
            """{"mode":"overlay","backend":"virtual_shizuku"}""",
            adapter,
        )
        assertFalse(overlayWithVirtual.ok)
        assertEquals(AgentLaunchGameOrchestrator.CODE_INVALID_BACKEND, overlayWithVirtual.code)
        assertTrue(adapter.callLog.isEmpty())
    }

    @Test
    fun runningTaskRejectsExplicitBackendMismatchAndReusesMatchingBackend() {
        val adapter = FakeLaunchGameAdapter().apply {
            taskRunning = true
            localShizukuState = LaunchLocalShizukuState(
                active = true,
                session = 12,
                width = 2400,
                height = 1080,
                overlayGranted = true,
                foregroundPackage = "com.bilibili.fatego",
            )
        }

        val mismatched = AgentLaunchGameOrchestrator.launch(
            """{"mode":"overlay","backend":"local_accessibility"}""",
            adapter,
        )
        assertFalse(mismatched.ok)
        assertEquals(AgentLaunchGameOrchestrator.CODE_TASK_RUNNING, mismatched.code)

        val matched = AgentLaunchGameOrchestrator.launch(
            """{"mode":"overlay","backend":"local_shizuku"}""",
            adapter,
        )
        assertTrue(matched.ok)
        assertTrue(matched.reused)
        assertEquals(AgentLaunchGameOrchestrator.BACKEND_LOCAL_SHIZUKU, matched.backend)
    }
}
