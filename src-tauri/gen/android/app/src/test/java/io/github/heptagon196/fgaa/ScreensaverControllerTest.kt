package io.github.heptagon196.fgaa

import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.*
import org.junit.Test

class ScreensaverControllerTest {
    private class FakeWindowAdapter(
        var brightness: Float = 0.75f,
        var keepScreenOn: Boolean = false,
        var failApply: Boolean = false,
    ) : ScreensaverWindowAdapter {
        var overlayVisible = false
        var applyCount = 0
        var restoreCount = 0
        var previewRefreshCount = 0

        override fun captureWindowState(): WindowVisualState =
            WindowVisualState(screenBrightness = brightness, keepScreenOn = keepScreenOn)

        override fun applyScreensaverWindow(dimBrightness: Float, keepScreenOn: Boolean) {
            if (failApply) throw IllegalStateException("window detached")
            applyCount++
            brightness = dimBrightness
            this.keepScreenOn = keepScreenOn
        }

        override fun restoreWindowState(state: WindowVisualState) {
            restoreCount++
            brightness = state.screenBrightness
            keepScreenOn = state.keepScreenOn
        }

        override fun setBlackOverlayVisible(visible: Boolean) {
            overlayVisible = visible
        }

        override fun requestImmediatePreviewRefresh() {
            previewRefreshCount++
        }
    }

    @Test
    fun activatesOnlyWhenVirtualDisplayRunningMainActivityVisibleAndNoFault() {
        val controller = ScreensaverController(dimBrightness = 0.02f)
        val adapter = FakeWindowAdapter(brightness = 0.65f, keepScreenOn = false)

        assertFalse(controller.activate(ScreensaverEligibility(virtualDisplayRunning = false, mainActivityVisible = true), adapter))
        assertFalse(controller.activate(ScreensaverEligibility(virtualDisplayRunning = true, mainActivityVisible = false), adapter))
        assertFalse(controller.activate(ScreensaverEligibility(virtualDisplayRunning = true, mainActivityVisible = true, hasActiveFault = true), adapter))
        assertFalse(controller.isActive())
        assertEquals(0, adapter.applyCount)

        val eligible = ScreensaverEligibility(virtualDisplayRunning = true, mainActivityVisible = true)
        assertTrue(controller.activate(eligible, adapter))
        assertTrue(controller.isActive())
        assertTrue(controller.isUiPreviewPaused())
        assertTrue(adapter.overlayVisible)
        assertEquals(0.02f, adapter.brightness, 0.0001f)
        assertTrue(adapter.keepScreenOn)

        // Idempotent second activation must NOT overwrite saved brightness (0.65f) with 0.02f!
        assertTrue(controller.activate(eligible, adapter))
        assertEquals(1, adapter.applyCount)
        assertEquals(0.65f, controller.snapshot(eligible).savedState?.screenBrightness!!, 0.0001f)
        assertTrue(controller.snapshot(eligible).nativeCaptureUninterrupted)
        val snapJson = controller.snapshot(eligible).toJson()
        assertTrue(snapJson["active"]!!.jsonPrimitive.boolean)
        assertTrue(snapJson["uiPreviewPaused"]!!.jsonPrimitive.boolean)
        assertTrue(snapJson["nativeCaptureUninterrupted"]!!.jsonPrimitive.boolean)
    }

    @Test
    fun restoresPriorBrightnessOverlayAndLivePreviewIdempotentlyOnEveryExitTrigger() {
        val eligible = ScreensaverEligibility(virtualDisplayRunning = true, mainActivityVisible = true)
        val triggers: List<Pair<ScreensaverExitReason, (ScreensaverController, FakeWindowAdapter) -> Boolean>> = listOf(
            ScreensaverExitReason.USER_WAKE to { c, a -> c.onUserWake(a) },
            ScreensaverExitReason.ACTIVITY_PAUSED to { c, a -> c.onActivityPaused(a) },
            ScreensaverExitReason.APP_SWITCHED to { c, a -> c.onAppSwitched(a) },
            ScreensaverExitReason.ERROR_OR_FAULT to { c, a -> c.onErrorOrFault(a) },
            ScreensaverExitReason.VIRTUAL_DISPLAY_STOPPED to { c, a -> c.onVirtualDisplayStopped(a) },
            ScreensaverExitReason.TASK_ENDED to { c, a -> c.onTaskEnded(a) },
            ScreensaverExitReason.ACTIVITY_DESTROYED to { c, a -> c.onActivityDestroyed(a) },
        )

        for ((expectedReason, trigger) in triggers) {
            val controller = ScreensaverController(dimBrightness = 0.01f)
            val adapter = FakeWindowAdapter(brightness = 0.8f, keepScreenOn = false)
            assertTrue(controller.activate(eligible, adapter))

            assertTrue("Expected exit for $expectedReason", trigger(controller, adapter))
            assertFalse(controller.isActive())
            assertFalse(controller.isUiPreviewPaused())
            assertFalse(adapter.overlayVisible)
            assertEquals(0.8f, adapter.brightness, 0.0001f)
            assertFalse(adapter.keepScreenOn)
            assertEquals(1, adapter.restoreCount)
            assertEquals(1, adapter.previewRefreshCount)
            assertEquals(expectedReason, controller.snapshot(eligible).lastExitReason)
            assertTrue(controller.consumePreviewRefreshFlag())
            assertFalse(controller.consumePreviewRefreshFlag())

            // Idempotent second exit does NOT double-restore.
            assertFalse(trigger(controller, adapter))
            assertEquals(1, adapter.restoreCount)
        }
    }

    @Test
    fun rollsBackWindowStateWhenActivationFails() {
        val controller = ScreensaverController(dimBrightness = 0.01f)
        val adapter = FakeWindowAdapter(brightness = 0.55f, keepScreenOn = true, failApply = true)
        val eligible = ScreensaverEligibility(virtualDisplayRunning = true, mainActivityVisible = true)

        assertThrows(IllegalStateException::class.java) {
            controller.activate(eligible, adapter)
        }
        assertFalse(controller.isActive())
        assertFalse(adapter.overlayVisible)
        assertEquals(0.55f, adapter.brightness, 0.0001f)
        assertTrue(adapter.keepScreenOn)
    }
}
