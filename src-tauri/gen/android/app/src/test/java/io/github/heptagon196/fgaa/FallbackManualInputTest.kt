package io.github.heptagon196.fgaa

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.*
import org.junit.Test

class FallbackManualInputTest {

    private class FakeBackendAdapter : FallbackInputBackendAdapter {
        var owner: CaptureOwnerRecord = CaptureOwnerRecord()
        var virtualOwner: Boolean = false
        var generation: Long = 42L
        var monoClockMs: Long = 1_000L
        val sleeps = mutableListOf<Long>()

        var virtualState = FallbackVirtualShizukuState(
            active = true,
            session = 7,
            displayId = 2,
            width = 1920,
            height = 1080,
            awaitingFreshFrame = false,
            gamePackage = "com.bilibili.fatego",
        )
        val virtualTouches = mutableListOf<LocalTouchArgs>()
        var virtualCancelCalls = 0
        val virtualKeyPresses = mutableListOf<Triple<Int, Long, Int>>()
        var virtualTouchFailureOnCall: Int? = null
        var virtualPressKeyError: Exception? = null

        var localShizukuState = FallbackLocalShizukuState(
            active = true,
            session = 11,
            width = 2400,
            height = 1080,
            screenInteractive = true,
            screenLocked = false,
            foregroundPackage = "com.bilibili.fatego",
            guardState = ForegroundAppGuardState.MATCHED,
            inputReady = true,
            secureBlocked = false,
            geometryMatched = true,
        )
        val localShizukuTouches = mutableListOf<LocalTouchArgs>()
        var localShizukuCancelCalls = 0
        val localShizukuKeyPresses = mutableListOf<Triple<Int, Long, Int>>()
        var localShizukuTouchFailureOnCall: Int? = null
        var localShizukuPressKeyError: Exception? = null

        var localA11yState = FallbackLocalAccessibilityState(
            screenInteractive = true,
            keyguardLocked = false,
            serviceAvailable = true,
            captureActive = true,
            session = 15,
            width = 2400,
            height = 1080,
            foregroundPackage = "com.aniplex.fategrandorder",
            geometryValidation = GeometryValidation.Allowed,
        )
        val localA11yGestures = mutableListOf<LocalGestureArgs>()
        var localA11yBackCalls = 0
        var localA11yGestureError: String? = null
        var localA11yBackError: String? = null

        override fun activeOwnerRecord(): CaptureOwnerRecord = owner
        override fun isVirtualOwner(): Boolean = virtualOwner
        override fun activeInputGeneration(captureSession: Int): Long = generation
        override fun nowMonoMs(): Long = monoClockMs
        override fun sleepMs(durationMs: Long) {
            sleeps.add(durationMs)
            monoClockMs += durationMs
        }

        override fun queryVirtualShizukuState(): FallbackVirtualShizukuState = virtualState
        override fun virtualTouch(args: LocalTouchArgs) {
            val callIndex = virtualTouches.size + 1
            if (virtualTouchFailureOnCall == callIndex) {
                throw IllegalStateException("Injected virtual touch failure at call $callIndex")
            }
            virtualTouches.add(args)
        }
        override fun virtualCancelTouches() { virtualCancelCalls++ }
        override fun virtualPressKey(captureSession: Int, inputGeneration: Long, keyCode: Int) {
            virtualPressKeyError?.let { throw it }
            virtualKeyPresses.add(Triple(captureSession, inputGeneration, keyCode))
        }

        override fun queryLocalShizukuState(): FallbackLocalShizukuState = localShizukuState
        override fun localShizukuTouch(args: LocalTouchArgs) {
            val callIndex = localShizukuTouches.size + 1
            if (localShizukuTouchFailureOnCall == callIndex) {
                throw IllegalStateException("Injected local Shizuku touch failure at call $callIndex")
            }
            localShizukuTouches.add(args)
        }
        override fun localShizukuCancelTouches() { localShizukuCancelCalls++ }
        override fun localShizukuPressKey(captureSession: Int, inputGeneration: Long, keyCode: Int) {
            localShizukuPressKeyError?.let { throw it }
            localShizukuKeyPresses.add(Triple(captureSession, inputGeneration, keyCode))
        }

        override fun queryLocalAccessibilityState(): FallbackLocalAccessibilityState = localA11yState
        override fun localAccessibilityGesture(args: LocalGestureArgs): String? {
            localA11yGestures.add(args)
            return localA11yGestureError
        }
        override fun localAccessibilityBack(): String? {
            localA11yBackCalls++
            return localA11yBackError
        }
    }

    // -------------------------------------------------------------------------
    // 1. Input Validation & Coordinate Clamping
    // -------------------------------------------------------------------------

    @Test
    fun parserValidatesTapSwipeBackAndRejectsMalformedOrOutOfRangePayloads() {
        val tap = FallbackInputParser.parse("""{"kind":"tap","x":0.5,"y":0.25}""")
        assertEquals(FallbackInputParseResult.Valid(FallbackInputCommand.Tap(0.5, 0.25)), tap)

        val swipeDefault = FallbackInputParser.parse("""{"kind":"swipe","x1":0.1,"y1":0.2,"x2":0.8,"y2":0.9}""")
        assertEquals(
            FallbackInputParseResult.Valid(FallbackInputCommand.Swipe(0.1, 0.2, 0.8, 0.9, 300)),
            swipeDefault,
        )

        val swipeExplicit = FallbackInputParser.parse("""{"kind":"swipe","x1":0,"y1":1,"x2":1,"y2":0,"durationMs":1500}""")
        assertEquals(
            FallbackInputParseResult.Valid(FallbackInputCommand.Swipe(0.0, 1.0, 1.0, 0.0, 1500)),
            swipeExplicit,
        )

        val back = FallbackInputParser.parse("""{"kind":"back"}""")
        assertEquals(FallbackInputParseResult.Valid(FallbackInputCommand.Back), back)

        val invalidPayloads = listOf(
            "not json",
            "[]",
            "{}",
            """{"kind":"home"}""",
            """{"kind":"tap","x":-0.01,"y":0.5}""",
            """{"kind":"tap","x":1.01,"y":0.5}""",
            """{"kind":"tap","x":"0.5","y":0.5}""",
            """{"kind":"tap","x":true,"y":0.5}""",
            """{"kind":"tap","x":0.5}""",
            """{"kind":"swipe","x1":0.1,"y1":0.2,"x2":0.8,"y2":0.9,"durationMs":49}""",
            """{"kind":"swipe","x1":0.1,"y1":0.2,"x2":0.8,"y2":0.9,"durationMs":3001}""",
            """{"kind":"swipe","x1":0.1,"y1":0.2,"x2":0.8,"y2":0.9,"durationMs":300.5}""",
            """{"kind":"swipe","x1":0.1,"y1":0.2,"x2":0.8,"y2":0.9,"durationMs":"300"}""",
        )
        for (bad in invalidPayloads) {
            assertTrue("Expected invalid for $bad", FallbackInputParser.parse(bad) is FallbackInputParseResult.Invalid)
        }
    }

    @Test
    fun geometryClampsNormalizedCoordinatesToValidPixelBounds() {
        assertEquals(0, FallbackInputGeometry.normalizedToPixel(0.0, 1920))
        assertEquals(1919, FallbackInputGeometry.normalizedToPixel(1.0, 1920))
        assertEquals(0, FallbackInputGeometry.normalizedToPixel(0.0, 1))
        assertEquals(0, FallbackInputGeometry.normalizedToPixel(1.0, 1))

        val plan = FallbackInputGeometry.planSwipe(0.0, 0.0, 1.0, 1.0, width = 1280, height = 720, durationMs = 300)
        assertEquals(0, plan.pixelX1)
        assertEquals(0, plan.pixelY1)
        assertEquals(1279, plan.pixelX2)
        assertEquals(719, plan.pixelY2)
        assertTrue(plan.moveSteps.size in FallbackInputGeometry.MIN_SWIPE_STEPS..FallbackInputGeometry.MAX_SWIPE_STEPS)
        assertEquals(1279, plan.moveSteps.last().x)
        assertEquals(719, plan.moveSteps.last().y)
        assertEquals(300L, plan.moveSteps.last().targetElapsedMs)
    }

    // -------------------------------------------------------------------------
    // 2. Invariant 1 & 2: Fail Closed When No Owner & Strict Virtual No-Fallback
    // -------------------------------------------------------------------------

    @Test
    fun failsClosedWhenNoActiveCaptureOwnerExists() {
        val adapter = FakeBackendAdapter()
        val resp = FallbackManualInputDispatcher.dispatch("""{"kind":"tap","x":0.5,"y":0.5}""", adapter)
        assertFalse(resp.ok)
        assertFalse(resp.accepted)
        assertEquals(FallbackManualInputDispatcher.CODE_UNSAFE_INPUT_CONTEXT, resp.code)
        assertTrue(adapter.virtualTouches.isEmpty())
        assertTrue(adapter.localShizukuTouches.isEmpty())
        assertTrue(adapter.localA11yGestures.isEmpty())
    }

    @Test
    fun strictVirtualNoFallbackRejectsWhenVirtualDisplayUnavailableOrDraining() {
        // Case A: Active owner is VIRTUAL_SHIZUKU but capture stopped -> VIRTUAL_DISPLAY_UNAVAILABLE, zero display-0 touches!
        val adapterA = FakeBackendAdapter().apply {
            owner = CaptureOwnerRecord(CaptureBackendKind.VIRTUAL_SHIZUKU, session = 7, displayId = 2)
            virtualOwner = true
            virtualState = virtualState.copy(active = false)
        }
        val respA = FallbackManualInputDispatcher.dispatch("""{"kind":"tap","x":0.5,"y":0.5}""", adapterA)
        assertFalse(respA.ok)
        assertEquals(FallbackManualInputDispatcher.CODE_VIRTUAL_DISPLAY_UNAVAILABLE, respA.code)
        assertEquals(FallbackManualInputDispatcher.BACKEND_VIRTUAL_SHIZUKU, respA.backend)
        assertTrue(adapterA.localShizukuTouches.isEmpty())
        assertTrue(adapterA.localA11yGestures.isEmpty())

        // Case B: Draining virtual display (activeOwner = NONE, isVirtualOwner = true) -> NEVER touches display 0!
        val adapterB = FakeBackendAdapter().apply {
            owner = CaptureOwnerRecord()
            virtualOwner = true
        }
        val respB = FallbackManualInputDispatcher.dispatch("""{"kind":"back"}""", adapterB)
        assertFalse(respB.ok)
        assertEquals(FallbackManualInputDispatcher.CODE_VIRTUAL_DISPLAY_UNAVAILABLE, respB.code)
        assertTrue(adapterB.localShizukuKeyPresses.isEmpty())
        assertEquals(0, adapterB.localA11yBackCalls)

        // Case C: Invalid virtual displayId == 0 or zero geometry -> VIRTUAL_DISPLAY_UNAVAILABLE.
        val adapterC = FakeBackendAdapter().apply {
            owner = CaptureOwnerRecord(CaptureBackendKind.VIRTUAL_SHIZUKU, session = 7, displayId = 2)
            virtualOwner = true
            virtualState = virtualState.copy(displayId = 0)
        }
        val respC = FallbackManualInputDispatcher.dispatch("""{"kind":"tap","x":0.5,"y":0.5}""", adapterC)
        assertFalse(respC.ok)
        assertEquals(FallbackManualInputDispatcher.CODE_VIRTUAL_DISPLAY_UNAVAILABLE, respC.code)
        assertTrue(adapterC.virtualTouches.isEmpty())
    }

    // -------------------------------------------------------------------------
    // 3. Invariant 3: VIRTUAL_SHIZUKU Tap / Swipe / Back & Zero Count Limit
    // -------------------------------------------------------------------------

    @Test
    fun virtualShizukuDispatchesTapSwipeBackAndCancelsTouchesOnMidSwipeFailure() {
        val adapter = FakeBackendAdapter().apply {
            owner = CaptureOwnerRecord(CaptureBackendKind.VIRTUAL_SHIZUKU, session = 7, displayId = 2)
            virtualOwner = true
        }

        // Tap -> DOWN + 40ms hold + UP with pixel diagnostics in JSON.
        val tapJson = FallbackManualInputDispatcher.dispatchJson("""{"kind":"tap","x":0.5,"y":0.5}""", adapter)
        val parsedTap = Json.parseToJsonElement(tapJson).jsonObject
        assertTrue(parsedTap["ok"]!!.jsonPrimitive.boolean)
        assertTrue(parsedTap["accepted"]!!.jsonPrimitive.boolean)
        assertEquals("OK", parsedTap["code"]!!.jsonPrimitive.content)
        assertEquals("virtual_shizuku", parsedTap["backend"]!!.jsonPrimitive.content)
        assertEquals(2, parsedTap["displayId"]!!.jsonPrimitive.int)
        assertEquals("com.bilibili.fatego", parsedTap["foregroundPackage"]!!.jsonPrimitive.content)
        assertEquals(960, parsedTap["pixelX"]!!.jsonPrimitive.int)
        assertEquals(540, parsedTap["pixelY"]!!.jsonPrimitive.int)
        assertEquals(2, adapter.virtualTouches.size)
        assertEquals(6, adapter.virtualTouches[0].method)
        assertEquals(8, adapter.virtualTouches[1].method)
        assertEquals(2, adapter.virtualTouches[0].displayId)
        assertEquals(42L, adapter.virtualTouches[0].inputGeneration)
        assertEquals(listOf(40L), adapter.sleeps)

        // Swipe -> DOWN + MOVE steps + UP.
        adapter.virtualTouches.clear()
        val swipeResp = FallbackManualInputDispatcher.dispatch(
            """{"kind":"swipe","x1":0.2,"y1":0.8,"x2":0.8,"y2":0.2,"durationMs":200}""",
            adapter,
        )
        assertTrue(swipeResp.ok)
        assertEquals(FallbackManualInputDispatcher.CODE_OK, swipeResp.code)
        assertEquals(6, adapter.virtualTouches.first().method)
        assertEquals(8, adapter.virtualTouches.last().method)
        assertTrue(adapter.virtualTouches.drop(1).dropLast(1).all { it.method == 7 })

        // Back -> pressKey(session=7, generation=42, keyCode=4).
        val backResp = FallbackManualInputDispatcher.dispatch("""{"kind":"back"}""", adapter)
        assertTrue(backResp.ok)
        assertEquals(4, backResp.keyCode)
        assertEquals(listOf(Triple(7, 42L, 4)), adapter.virtualKeyPresses)

        // Mid-swipe failure cancels active touches cleanly so no finger stays stuck.
        adapter.virtualTouches.clear()
        adapter.virtualTouchFailureOnCall = 3
        val failResp = FallbackManualInputDispatcher.dispatch(
            """{"kind":"swipe","x1":0.1,"y1":0.1,"x2":0.9,"y2":0.9,"durationMs":200}""",
            adapter,
        )
        assertFalse(failResp.ok)
        assertEquals(FallbackManualInputDispatcher.CODE_DISPATCH_FAILED, failResp.code)
        assertEquals(1, adapter.virtualCancelCalls)
    }

    @Test
    fun noCountBudgetLimitEnforcedAcrossManyConsecutiveDispatches() {
        val adapter = FakeBackendAdapter().apply {
            owner = CaptureOwnerRecord(CaptureBackendKind.VIRTUAL_SHIZUKU, session = 7, displayId = 2)
            virtualOwner = true
        }
        repeat(100) { idx ->
            val resp = FallbackManualInputDispatcher.dispatch("""{"kind":"tap","x":0.5,"y":0.5}""", adapter)
            assertTrue("Expected dispatch #$idx to succeed with no count cap", resp.ok)
        }
        assertEquals(200, adapter.virtualTouches.size)
    }

    // -------------------------------------------------------------------------
    // 4. Invariant 4: LOCAL_SHIZUKU Safety Gates & Dispatch
    // -------------------------------------------------------------------------

    @Test
    fun localShizukuEnforcesScreenInteractiveKeyguardGuardAndFgoForegroundPackage() {
        val adapter = FakeBackendAdapter().apply {
            owner = CaptureOwnerRecord(CaptureBackendKind.LOCAL_SHIZUKU, session = 11, displayId = 0)
            virtualOwner = false
        }

        // Foreign app rejected even when guardState == DISABLED or MATCHED!
        adapter.localShizukuState = adapter.localShizukuState.copy(
            foregroundPackage = "com.tencent.mm",
            guardState = ForegroundAppGuardState.MATCHED,
        )
        val foreignResp = FallbackManualInputDispatcher.dispatch("""{"kind":"tap","x":0.5,"y":0.5}""", adapter)
        assertFalse(foreignResp.ok)
        assertEquals(FallbackManualInputDispatcher.CODE_UNSAFE_INPUT_CONTEXT, foreignResp.code)
        assertEquals("com.tencent.mm", foreignResp.foregroundPackage)
        assertTrue(adapter.localShizukuTouches.isEmpty())

        // Screen off rejected.
        adapter.localShizukuState = adapter.localShizukuState.copy(
            foregroundPackage = "com.bilibili.fatego",
            screenInteractive = false,
        )
        assertEquals(
            FallbackManualInputDispatcher.CODE_UNSAFE_INPUT_CONTEXT,
            FallbackManualInputDispatcher.dispatch("""{"kind":"back"}""", adapter).code,
        )

        // Keyguard locked rejected.
        adapter.localShizukuState = adapter.localShizukuState.copy(
            screenInteractive = true,
            screenLocked = true,
        )
        assertEquals(
            FallbackManualInputDispatcher.CODE_UNSAFE_INPUT_CONTEXT,
            FallbackManualInputDispatcher.dispatch("""{"kind":"tap","x":0.5,"y":0.5}""", adapter).code,
        )

        // Guard PAUSED_FOREIGN_APP rejected.
        adapter.localShizukuState = adapter.localShizukuState.copy(
            screenLocked = false,
            guardState = ForegroundAppGuardState.PAUSED_FOREIGN_APP,
        )
        assertEquals(
            FallbackManualInputDispatcher.CODE_UNSAFE_INPUT_CONTEXT,
            FallbackManualInputDispatcher.dispatch("""{"kind":"tap","x":0.5,"y":0.5}""", adapter).code,
        )

        // Safe FGO foreground + interactive + unlocked + MATCHED -> succeeds for tap, swipe, back!
        adapter.localShizukuState = adapter.localShizukuState.copy(
            guardState = ForegroundAppGuardState.MATCHED,
        )
        val okTap = FallbackManualInputDispatcher.dispatch("""{"kind":"tap","x":0.25,"y":0.75}""", adapter)
        assertTrue(okTap.ok)
        assertEquals(FallbackManualInputDispatcher.BACKEND_LOCAL_SHIZUKU, okTap.backend)
        assertEquals(0, okTap.displayId)
        assertEquals(2, adapter.localShizukuTouches.size)

        val okBack = FallbackManualInputDispatcher.dispatch("""{"kind":"back"}""", adapter)
        assertTrue(okBack.ok)
        assertEquals(4, okBack.keyCode)
        assertEquals(listOf(Triple(11, 42L, 4)), adapter.localShizukuKeyPresses)
    }

    // -------------------------------------------------------------------------
    // 5. Invariant 5: LOCAL_ACCESSIBILITY Safety Gates & Dispatch
    // -------------------------------------------------------------------------

    @Test
    fun localAccessibilityEnforcesAllSafetyGatesAndDispatchesGesturesAndGlobalBack() {
        val adapter = FakeBackendAdapter().apply {
            owner = CaptureOwnerRecord(CaptureBackendKind.LOCAL_ACCESSIBILITY, session = 15, displayId = 0)
            virtualOwner = false
        }

        // Keyguard locked -> UNSAFE_INPUT_CONTEXT.
        adapter.localA11yState = adapter.localA11yState.copy(keyguardLocked = true)
        assertEquals(
            FallbackManualInputDispatcher.CODE_UNSAFE_INPUT_CONTEXT,
            FallbackManualInputDispatcher.dispatch("""{"kind":"tap","x":0.5,"y":0.5}""", adapter).code,
        )

        // Non-FGO foreground -> UNSAFE_INPUT_CONTEXT.
        adapter.localA11yState = adapter.localA11yState.copy(
            keyguardLocked = false,
            foregroundPackage = "com.android.settings",
        )
        assertEquals(
            FallbackManualInputDispatcher.CODE_UNSAFE_INPUT_CONTEXT,
            FallbackManualInputDispatcher.dispatch("""{"kind":"back"}""", adapter).code,
        )

        // Geometry validation rejected -> UNSAFE_INPUT_CONTEXT.
        adapter.localA11yState = adapter.localA11yState.copy(
            foregroundPackage = "com.aniplex.fategrandorder",
            geometryValidation = GeometryValidation.Rejected("Awaiting fresh frame after rotation"),
        )
        assertEquals(
            FallbackManualInputDispatcher.CODE_UNSAFE_INPUT_CONTEXT,
            FallbackManualInputDispatcher.dispatch("""{"kind":"tap","x":0.5,"y":0.5}""", adapter).code,
        )

        // Service unavailable -> UNSAFE_INPUT_CONTEXT.
        adapter.localA11yState = adapter.localA11yState.copy(
            geometryValidation = GeometryValidation.Allowed,
            serviceAvailable = false,
        )
        assertEquals(
            FallbackManualInputDispatcher.CODE_UNSAFE_INPUT_CONTEXT,
            FallbackManualInputDispatcher.dispatch("""{"kind":"tap","x":0.5,"y":0.5}""", adapter).code,
        )

        // All gates satisfied -> tap, swipe, and GLOBAL_ACTION_BACK succeed!
        adapter.localA11yState = adapter.localA11yState.copy(serviceAvailable = true)
        val tapResp = FallbackManualInputDispatcher.dispatch("""{"kind":"tap","x":0.5,"y":0.5}""", adapter)
        assertTrue(tapResp.ok)
        assertEquals(FallbackManualInputDispatcher.BACKEND_LOCAL_ACCESSIBILITY, tapResp.backend)
        assertEquals(1, adapter.localA11yGestures.size)
        assertEquals(1200, adapter.localA11yGestures[0].x)
        assertEquals(540, adapter.localA11yGestures[0].y)
        assertEquals(1200, adapter.localA11yGestures[0].endX)
        assertEquals(540, adapter.localA11yGestures[0].endY)
        assertEquals(40, adapter.localA11yGestures[0].durationMs)

        val swipeResp = FallbackManualInputDispatcher.dispatch(
            """{"kind":"swipe","x1":0.1,"y1":0.2,"x2":0.9,"y2":0.8,"durationMs":450}""",
            adapter,
        )
        assertTrue(swipeResp.ok)
        assertEquals(2, adapter.localA11yGestures.size)
        assertEquals(450, adapter.localA11yGestures[1].durationMs)

        val backResp = FallbackManualInputDispatcher.dispatch("""{"kind":"back"}""", adapter)
        assertTrue(backResp.ok)
        assertEquals(4, backResp.keyCode)
        assertEquals(1, adapter.localA11yBackCalls)
    }
}
