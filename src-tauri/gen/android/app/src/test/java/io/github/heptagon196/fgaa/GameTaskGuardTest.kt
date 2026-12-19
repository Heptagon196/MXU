package io.github.heptagon196.fgaa

import org.junit.Assert.*
import org.junit.Test

class GameTaskGuardTest {
    private val pkg = "com.bilibili.fatego"
    private val mainCls = "jp.delightworks.Fgo.player.AndroidPlugin"

    private fun mainTask(taskId: Int, displayId: Int) = ObservedTask(
        taskId = taskId,
        displayId = displayId,
        basePackage = pkg,
        baseClass = mainCls,
        topPackage = pkg,
        topClass = mainCls,
        numActivities = 1,
    )

    private fun loginOverlayTask(taskId: Int, displayId: Int) = ObservedTask(
        taskId = taskId,
        displayId = displayId,
        basePackage = pkg,
        baseClass = mainCls,
        topPackage = pkg,
        topClass = "com.bsgamesdk.android.activity.LoginActivity",
        numActivities = 2,
    )

    @Test
    fun registersBeforeLaunchAndPinsTaskOnTargetDisplay() {
        val guard = GameTaskGuard()
        guard.registerBeforeLaunch(pkg, displayId = 15, generation = 3L, nowMs = 1000L)
        assertEquals(GameTaskState.LAUNCHING, guard.state)
        assertEquals(pkg, guard.registration?.packageName)
        assertEquals(15, guard.registration?.displayId)
        assertEquals(3L, guard.registration?.generation)

        val decision = guard.inspect(listOf(mainTask(101, 15)), 3L, 15, 1500L)
        assertTrue(decision is GameTaskDecision.AllowInput)
        assertEquals(GameTaskState.ON_TARGET_DISPLAY, decision.state)
        assertEquals(101, guard.confirmedTaskId)
    }

    @Test
    fun distinguishesMainWindowLoginSdkTrampolineAndNestedTasks() {
        val trampoline = ObservedTask(99, 0, pkg, "com.bilibili.fatego.EmptyClass", pkg, "com.bilibili.fatego.EmptyClass", 1)
        val nestedInOther = ObservedTask(105, 0, "com.android.launcher3", "Launcher", pkg, mainCls, 2)
        val intraNested = ObservedTask(106, 15, pkg, mainCls, pkg, "com.bilibili.fatego.SettingsDialogActivity", 2)

        assertEquals(GameTaskClassification.MAIN_WINDOW, GameTaskGuard.classify(mainTask(101, 15), pkg))
        assertEquals(GameTaskClassification.LOGIN_SDK_OVERLAY, GameTaskGuard.classify(loginOverlayTask(101, 15), pkg))
        assertEquals(GameTaskClassification.LAUNCHER_TRAMPOLINE, GameTaskGuard.classify(trampoline, pkg))
        assertEquals(GameTaskClassification.NESTED_OR_AUXILIARY, GameTaskGuard.classify(nestedInOther, pkg))
        assertEquals(GameTaskClassification.NESTED_OR_AUXILIARY, GameTaskGuard.classify(intraNested, pkg))
    }

    @Test
    fun driftBlocksInputAndMigratesConfirmedMainWindowBackSafely() {
        val guard = GameTaskGuard()
        guard.registerBeforeLaunch(pkg, displayId = 15, generation = 2L, nowMs = 1000L)
        assertTrue(guard.inspect(listOf(mainTask(101, 15)), 2L, 15, 1200L) is GameTaskDecision.AllowInput)

        // Task drifts to main screen (display 0)
        val drifted = guard.inspect(listOf(mainTask(101, 0)), 2L, 15, 1700L)
        assertTrue(drifted is GameTaskDecision.BlockInputAndMigrate)
        val migrate = drifted as GameTaskDecision.BlockInputAndMigrate
        assertEquals(101, migrate.taskId)
        assertEquals(0, migrate.fromDisplayId)
        assertEquals(15, migrate.toDisplayId)
        assertNull(guard.recordMigrationOutcome(succeeded = true))

        // Task returns to display 15 with same taskId -> input allowed again
        val recovered = guard.inspect(listOf(mainTask(101, 15)), 2L, 15, 2100L)
        assertTrue(recovered is GameTaskDecision.AllowInput)
        assertEquals(GameTaskState.ON_TARGET_DISPLAY, recovered.state)
    }

    @Test
    fun loginSdkOnTargetDisplayAllowedWhileDriftedLoginSdkBlocksAndEventuallyStops() {
        val guard = GameTaskGuard(loginDriftGraceMs = 3000L)
        guard.registerBeforeLaunch(pkg, displayId = 15, generation = 2L, nowMs = 1000L)
        assertTrue(guard.inspect(listOf(mainTask(101, 15)), 2L, 15, 1100L) is GameTaskDecision.AllowInput)

        // Login SDK overlay on target display is allowed (not misclassified as drift)
        val onTarget = guard.inspect(listOf(loginOverlayTask(101, 15)), 2L, 15, 1500L)
        assertTrue(onTarget is GameTaskDecision.AllowInput)
        assertEquals(GameTaskState.LOGIN_SDK_ACTIVE, onTarget.state)

        // Login SDK overlay drifts to display 0 -> block input, do NOT force-migrate
        val driftedWait = guard.inspect(listOf(loginOverlayTask(101, 0)), 2L, 15, 2000L)
        assertTrue(driftedWait is GameTaskDecision.BlockInputWait)
        assertEquals(GameTaskState.DRIFTED_INPUT_BLOCKED, driftedWait.state)

        // Still drifted past grace -> stops safely
        val driftedStop = guard.inspect(listOf(loginOverlayTask(101, 0)), 2L, 15, 5200L)
        assertTrue(driftedStop is GameTaskDecision.StopSession)
        assertEquals(GameTaskState.STOPPED_MIGRATION_FAILED, driftedStop.state)
    }

    @Test
    fun stopsWithoutRestartingWhenTaskRestartsOrChangesIdentity() {
        val guard = GameTaskGuard()
        guard.registerBeforeLaunch(pkg, displayId = 15, generation = 2L, nowMs = 1000L)
        assertTrue(guard.inspect(listOf(mainTask(101, 15)), 2L, 15, 1200L) is GameTaskDecision.AllowInput)

        // Migration ran, and task restarted with a new taskId (202 instead of 101)
        val drifted = guard.inspect(listOf(mainTask(101, 0)), 2L, 15, 1700L)
        assertTrue(drifted is GameTaskDecision.BlockInputAndMigrate)
        guard.recordMigrationOutcome(succeeded = true)

        val restarted = guard.inspect(listOf(mainTask(202, 15)), 2L, 15, 2100L)
        assertTrue(restarted is GameTaskDecision.StopSession)
        assertEquals(GameTaskState.STOPPED_RESTARTED, restarted.state)
    }

    @Test
    fun stopsImmediatelyWhenTaskDisappearsAfterMigrationOrExceedsMissingGrace() {
        val guard = GameTaskGuard(missingGraceMs = 5000L)
        guard.registerBeforeLaunch(pkg, displayId = 15, generation = 2L, nowMs = 1000L)
        assertTrue(guard.inspect(listOf(mainTask(101, 15)), 2L, 15, 1200L) is GameTaskDecision.AllowInput)

        // Normal disappearance waits during grace while blocking input, then stops with exit/disappear reason
        val missingSoon = guard.inspect(emptyList(), 2L, 15, 2000L)
        assertTrue(missingSoon is GameTaskDecision.BlockInputWait)
        val missingExpired = guard.inspect(emptyList(), 2L, 15, 7000L)
        assertTrue(missingExpired is GameTaskDecision.StopSession)
        assertEquals(GameTaskState.STOPPED_MISSING, missingExpired.state)
        assertTrue((missingExpired as GameTaskDecision.StopSession).reason.contains("exited or disappeared", ignoreCase = true))

        // Disappearing right after migration stops immediately without waiting grace
        val postMigrateGuard = GameTaskGuard(missingGraceMs = 5000L)
        postMigrateGuard.registerBeforeLaunch(pkg, displayId = 15, generation = 3L, nowMs = 1000L)
        postMigrateGuard.inspect(listOf(mainTask(101, 15)), 3L, 15, 1200L)
        postMigrateGuard.inspect(listOf(mainTask(101, 0)), 3L, 15, 1500L)
        postMigrateGuard.recordMigrationOutcome(succeeded = true)
        val vanished = postMigrateGuard.inspect(emptyList(), 3L, 15, 1700L)
        assertTrue(vanished is GameTaskDecision.StopSession)
        assertEquals(GameTaskState.STOPPED_MISSING, vanished.state)
    }

    @Test
    fun stopsSafelyOnAmbiguousMultipleTasksNestedTaskOrMigrationLoopBudgetExhausted() {
        // Multiple non-trampoline tasks for same package -> ambiguous
        val ambiguousGuard = GameTaskGuard()
        ambiguousGuard.registerBeforeLaunch(pkg, displayId = 15, generation = 1L, nowMs = 0L)
        val multi = ambiguousGuard.inspect(listOf(mainTask(101, 15), mainTask(102, 0)), 1L, 15, 500L)
        assertTrue(multi is GameTaskDecision.StopSession)
        assertEquals(GameTaskState.STOPPED_AMBIGUOUS, multi.state)

        // Game nested inside another app's task -> ambiguous
        val nestedGuard = GameTaskGuard()
        nestedGuard.registerBeforeLaunch(pkg, displayId = 15, generation = 1L, nowMs = 0L)
        val nested = nestedGuard.inspect(
            listOf(ObservedTask(300, 0, "com.other.app", "OtherMain", pkg, mainCls, 2)),
            1L, 15, 500L,
        )
        assertTrue(nested is GameTaskDecision.StopSession)
        assertEquals(GameTaskState.STOPPED_AMBIGUOUS, nested.state)

        // Repeated drift exceeding budget -> stops instead of looping
        val loopGuard = GameTaskGuard(maxMigrationAttempts = 2)
        loopGuard.registerBeforeLaunch(pkg, displayId = 15, generation = 1L, nowMs = 0L)
        loopGuard.inspect(listOf(mainTask(101, 15)), 1L, 15, 100L)
        repeat(2) { i ->
            assertTrue(loopGuard.inspect(listOf(mainTask(101, 0)), 1L, 15, 500L + i * 1000L) is GameTaskDecision.BlockInputAndMigrate)
            loopGuard.recordMigrationOutcome(true)
            assertTrue(loopGuard.inspect(listOf(mainTask(101, 15)), 1L, 15, 700L + i * 1000L) is GameTaskDecision.AllowInput)
        }
        val thirdDrift = loopGuard.inspect(listOf(mainTask(101, 0)), 1L, 15, 3000L)
        assertTrue(thirdDrift is GameTaskDecision.StopSession)
        assertEquals(GameTaskState.STOPPED_MIGRATION_FAILED, thirdDrift.state)
    }

    @Test
    fun jpAndNaAniplexPackagesDoNotMisclassifyNestedActivitiesAsLoginSdk() {
        for (aniplexPkg in listOf("com.aniplex.fategrandorder", "com.aniplex.fategrandorder.en")) {
            val main = ObservedTask(
                taskId = 50,
                displayId = 15,
                basePackage = aniplexPkg,
                baseClass = "jp.delightworks.Fgo.player.AndroidPlugin",
                topPackage = aniplexPkg,
                topClass = "jp.delightworks.Fgo.player.AndroidPlugin",
                numActivities = 1,
            )
            val nested = ObservedTask(
                taskId = 50,
                displayId = 15,
                basePackage = aniplexPkg,
                baseClass = "jp.delightworks.Fgo.player.AndroidPlugin",
                topPackage = aniplexPkg,
                topClass = "jp.delightworks.Fgo.player.BillingDialogActivity",
                numActivities = 2,
            )
            val realSdkLogin = ObservedTask(
                taskId = 50,
                displayId = 15,
                basePackage = aniplexPkg,
                baseClass = "jp.delightworks.Fgo.player.AndroidPlugin",
                topPackage = "com.google.android.gms",
                topClass = "com.google.android.gms.auth.api.signin.internal.SignInHubActivity",
                numActivities = 2,
            )
            assertEquals(GameTaskClassification.MAIN_WINDOW, GameTaskGuard.classify(main, aniplexPkg))
            assertEquals(GameTaskClassification.NESTED_OR_AUXILIARY, GameTaskGuard.classify(nested, aniplexPkg))
            assertEquals(GameTaskClassification.LOGIN_SDK_OVERLAY, GameTaskGuard.classify(realSdkLogin, aniplexPkg))
        }
    }
}
