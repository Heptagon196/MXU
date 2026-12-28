package io.github.heptagon196.fgaa

import io.github.heptagon196.fgaa.OverlayVisibilityPolicy.ObservedA11yWindow
import org.junit.Assert.*
import org.junit.Test

class OverlayForegroundRegressionTest {
    private val game = "com.bilibili.fatego"
    private val home = "com.miui.home"
    private val fgo = ObservedA11yWindow(
        10, 1, isFocused = true, isActive = true, packageName = game, widthPx = 2400, heightPx = 1080,
    )
    private val launcher = fgo.copy(id = 11, layer = 2, packageName = home)
    private val pill = fgo.copy(id = 12, type = 4, packageName = null, isFocused = false, isActive = false)

    @Test
    fun taskInvalidationDuringSlowQueryRejectsStaleAnswerButNeverSuppressesLock() {
        val requests = ForegroundWatchRequests()
        val original = requests.revision
        assertTrue(requests.accepts(original, true, false))
        repeat(20) { requests.invalidate() }
        assertFalse(requests.accepts(original, true, false))
        assertTrue(requests.accepts(original, false, false))
        assertTrue(requests.accepts(original, true, true))
        val current = requests.revision
        assertTrue(requests.accepts(current, true, false))
        requests.invalidate()
        assertFalse(requests.accepts(current, true, false))
    }

    @Test
    fun attachmentTracksRecreatedGameWindowAndRejectsStaleInput() {
        val tracker = AccessibilityForegroundTracker()
        fun target() = OverlayVisibilityPolicy.attachmentWindowId(
            34, tracker.confirmedWindow, tracker.currentPackage, 2400, 1080,
        )
        tracker.onWindowStateChanged(game, "Unity", 10, true, true, 0, listOf(fgo), 500)
        assertEquals(10, target())
        val next = fgo.copy(id = 77)
        assertFalse(tracker.onWindowsChanged(listOf(next)).shouldUpdate)
        assertEquals(77, target())
        val stale = tracker.onWindowStateChanged(home, "Launcher", 11, true, true, 0, listOf(launcher), 300)
        assertTrue(stale.recheck)
        assertEquals(77, target())
        tracker.onWindowsChanged(listOf(pill))
        assertEquals(77, target())
        tracker.onWindowsChanged(listOf(launcher))
        assertNull(target())
        tracker.reset()
        assertNull(tracker.confirmedWindow)
        tracker.onWindowStateChanged(game, "Unity", 10, true, true, 0, emptyList(), 100)
        assertNull(target())
    }

    @Test
    fun attachmentRequiresSupportedSdkAndMatchingScreenCoordinates() {
        fun target(w: ObservedA11yWindow, sdk: Int = 34) =
            OverlayVisibilityPolicy.attachmentWindowId(sdk, w, game, 2400, 1080)
        assertNull(target(fgo, 33))
        assertEquals(10, target(fgo, 36))
        for (w in listOf(fgo.copy(leftPx = 30), fgo.copy(topPx = 2), fgo.copy(widthPx = 1200),
            fgo.copy(heightPx = 0), fgo.copy(displayId = 2), fgo.copy(isInPictureInPicture = true),
            fgo.copy(id = -1), fgo.copy(packageName = home), pill)) {
            assertNull(target(w))
        }
    }

    @Test
    fun delayedExitDuringRotationDoesNotHideThePill() {
        for (previous in listOf(home, "com.tencent.mobileqq", OverlayVisibilityPolicy.OWNER_PACKAGE)) {
            for (windows in listOf(emptyList(), listOf(pill), listOf(fgo.copy(id = 99, packageName = null)))) {
                for (id in listOf(11, -1)) {
                    val tracker = AccessibilityForegroundTracker()
                    tracker.onWindowsChanged(listOf(launcher.copy(packageName = previous)))
                    tracker.onWindowStateChanged(game, "UnityActivity", 10, true, null, 0, listOf(fgo))
                    val delayed = tracker.onWindowStateChanged(previous, "MainActivity", id, true, true, 0, windows)
                    assertEquals("$previous / $windows / $id", game, delayed.resolvedPackage)
                    assertFalse(delayed.shouldUpdate)
                    assertEquals(game, tracker.onWindowsChanged(listOf(pill, fgo)).resolvedPackage)
                    assertEquals(home, tracker.onWindowsChanged(listOf(launcher)).resolvedPackage)
                }
            }
        }
    }

    @Test
    fun focusWinsOverHigherActiveWindowEvenIfRotatingWindowHasNoBoundsYet() {
        for (width in listOf(2400, 0)) {
            val tracker = AccessibilityForegroundTracker()
            val active = launcher.copy(isFocused = false)
            val focused = fgo.copy(isActive = false, widthPx = width)
            assertEquals(game, tracker.onWindowsChanged(listOf(active, focused)).resolvedPackage)
            assertEquals(home, tracker.onWindowsChanged(listOf(launcher, fgo.copy(isFocused = false))).resolvedPackage)
        }
    }

    @Test
    fun nonDefaultAndPipEventsNeverShowAndStaleEventsCannotPoisonWindowIds() {
        val tracker = AccessibilityForegroundTracker()
        for (window in listOf(fgo.copy(displayId = 5), fgo.copy(isInPictureInPicture = true))) {
            val event = tracker.onWindowStateChanged(game, "UnityActivity", 10, true, null, 0, listOf(window))
            assertEquals("", event.resolvedPackage)
        }
        tracker.onWindowsChanged(listOf(fgo))
        tracker.onWindowStateChanged(home, "Launcher", fgo.id, true, null, 0, listOf(fgo))
        assertEquals(game, tracker.onWindowsChanged(listOf(fgo.copy(packageName = null))).resolvedPackage)
        assertEquals(home, tracker.onWindowsChanged(listOf(launcher.copy(id = fgo.id))).resolvedPackage)
    }

    @Test
    fun repeatedUnknownWindowsCannotExtendGraceOrHideAfterRecovery() {
        var now = 0L
        val tracker = AccessibilityForegroundTracker(clockMs = { now })
        tracker.onWindowsChanged(listOf(fgo))
        val first = tracker.onWindowStateChanged(home, "Launcher", 11, true, null, 0, emptyList())
        assertTrue(first.recheck)
        now = 600
        assertEquals(game, tracker.onWindowsChanged(listOf(pill)).resolvedPackage)
        val fadingLauncher = launcher.copy(isFocused = false, isActive = false)
        assertEquals(game, tracker.onWindowsChanged(listOf(fadingLauncher)).resolvedPackage)
        now = 899
        assertEquals(game, tracker.onWindowStateChanged(home, "Launcher", 11, true, null).resolvedPackage)
        now = 900
        val expired = tracker.onWindowsChanged(emptyList())
        assertTrue(expired.shouldUpdate)
        assertEquals("", expired.resolvedPackage)
        tracker.onWindowsChanged(listOf(fgo))
        tracker.onWindowsChanged(emptyList())
        now += 800
        assertEquals(game, tracker.onWindowsChanged(listOf(fgo)).resolvedPackage)
        now += 200
        assertEquals(game, tracker.onWindowsChanged(emptyList()).resolvedPackage)
        val recents = pill.copy(type = 3, title = "Recents", isFocused = true)
        assertEquals("com.android.systemui", tracker.onWindowsChanged(listOf(recents, fgo)).resolvedPackage)
        tracker.reset()
        assertEquals("", tracker.onWindowsChanged(listOf(fgo.copy(packageName = null))).resolvedPackage)
    }

    @Test
    fun shizukuOrdersPushAndPollAndNeverHoldsAcrossPowerOrRealAppChanges() {
        val tracker = ShizukuForegroundTracker()
        fun sample(time: Long, pkg: String, on: Boolean = true, locked: Boolean = false) =
            tracker.observe(time * 1_000_000, pkg, on, locked, "")
        assertEquals(game, sample(100, game))
        assertNull(sample(90, home))
        assertEquals(game, sample(110, ""))
        assertEquals(game, sample(900, ""))
        assertEquals("", sample(1010, ""))
        assertEquals(game, sample(1100, game))
        assertEquals(home, sample(1110, home))
        assertNull(sample(1105, game))
        assertEquals(game, sample(1200, game))
        assertEquals("", sample(1210, game, locked = true))
        assertNull(sample(1205, game))
        assertEquals("", sample(1220, ""))
        assertEquals(game, sample(1230, game))
        assertEquals("", sample(1240, game, on = false))
        assertEquals("", sample(1250, ""))
    }

    @Test
    fun slowShizukuPollCannotOverwriteNewerWatcherSample() {
        val cache = ForegroundPackageCache(ttlMs = 400)
        val result = cache.getOrRefresh(1000) {
            cache.record(game, 1010)
            home
        }
        assertEquals(game, result)
        cache.record(home, 1005)
        assertEquals(game, cache.getOrRefresh(1008) { home })
        assertEquals(game, cache.getOrRefresh(1020) { error("unexpected reload") })
    }

    @Test
    fun shizukuDoesNotSelectInvisibleOrFloatingOnlyGameTasks() {
        val task = ObservedTask(5, 0, game, "Unity", game, "Unity", 1, isVisible = true, windowingMode = 1)
        for (invalid in listOf(task.copy(isVisible = false), task.copy(windowingMode = 2), task.copy(windowingMode = 5))) {
            assertEquals("", OverlayVisibilityPolicy.selectDefaultDisplayForegroundPackage(listOf(invalid), invalid))
        }
        val visibleHome = task.copy(taskId = 6, topPackage = home, isFocused = true)
        val focusedGame = task.copy(isFocused = true)
        assertEquals(game, OverlayVisibilityPolicy.selectDefaultDisplayForegroundPackage(
            listOf(visibleHome.copy(isVisible = false), focusedGame), visibleHome,
        ))
        assertEquals(home, OverlayVisibilityPolicy.selectDefaultDisplayForegroundPackage(
            listOf(focusedGame.copy(isVisible = false), visibleHome), focusedGame,
        ))
        assertEquals(home, OverlayVisibilityPolicy.selectDefaultDisplayForegroundPackage(
            listOf(visibleHome), task.copy(isVisible = false),
        ))
    }
}
