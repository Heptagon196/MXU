package io.github.heptagon196.fgaa

/** Snapshot of an Android running task inspected via ActivityManager / ActivityTaskManager. */
data class ObservedTask(
    val taskId: Int,
    val displayId: Int,
    val basePackage: String?,
    val baseClass: String?,
    val topPackage: String?,
    val topClass: String?,
    val numActivities: Int,
    val isVisible: Boolean? = null,
    val windowingMode: Int = 0,
    val isFocused: Boolean? = null,
    val activityType: Int = 0,
)

/** Classification of a task relative to the registered target game package. */
enum class GameTaskClassification {
    MAIN_WINDOW,
    LOGIN_SDK_OVERLAY,
    NESTED_OR_AUXILIARY,
    LAUNCHER_TRAMPOLINE,
    OTHER,
}

/** Explicit lifecycle state of the registered game task on the independent display. */
enum class GameTaskState {
    UNREGISTERED,
    LAUNCHING,
    ON_TARGET_DISPLAY,
    LOGIN_SDK_ACTIVE,
    DRIFTED_INPUT_BLOCKED,
    MIGRATING,
    STOPPED_MISSING,
    STOPPED_RESTARTED,
    STOPPED_AMBIGUOUS,
    STOPPED_MIGRATION_FAILED,
}

/** Registration captured BEFORE launching the game. */
data class GameSessionRegistration(
    val packageName: String,
    val displayId: Int,
    val generation: Long,
    val registeredAtMs: Long,
)

/** Actionable outcome from inspecting running tasks against the registered session. */
sealed class GameTaskDecision {
    abstract val state: GameTaskState

    data class AllowInput(
        override val state: GameTaskState,
        val taskId: Int,
        val classification: GameTaskClassification,
    ) : GameTaskDecision()

    data class BlockInputWait(
        override val state: GameTaskState,
        val reason: String,
    ) : GameTaskDecision()

    data class BlockInputAndMigrate(
        override val state: GameTaskState,
        val taskId: Int,
        val fromDisplayId: Int,
        val toDisplayId: Int,
        val reason: String,
    ) : GameTaskDecision()

    data class StopSession(
        override val state: GameTaskState,
        val reason: String,
    ) : GameTaskDecision()
}

/**
 * Pure state machine guarding independent-display game task identity and drift:
 * - Records target package, displayId, and session generation BEFORE launch.
 * - Verifies target task display BEFORE sending input.
 * - Distinguishes main game window, login SDK overlay, launcher trampoline, and nested tasks.
 * - Blocks input immediately on drift and attempts safe migration back by pinned taskId.
 * - Stops (never loop-restarting) if task disappears, restarts (taskId changes), drifts past budget,
 *   or task identity is ambiguous.
 */
class GameTaskGuard(
    private val missingGraceMs: Long = 5000L,
    private val launchGraceMs: Long = 10000L,
    private val loginDriftGraceMs: Long = 5000L,
    private val maxMigrationAttempts: Int = 3,
) {
    var registration: GameSessionRegistration? = null
        private set
    var confirmedTaskId: Int? = null
        private set
    var state: GameTaskState = GameTaskState.UNREGISTERED
        private set
    var migrationAttempts: Int = 0
        private set
    var lastReason: String = ""
        private set

    private var missingSinceMs: Long? = null
    private var loginDriftSinceMs: Long? = null
    private var awaitingPostMigrationConfirm: Boolean = false

    val isRegistered: Boolean get() = registration != null

    fun reset() {
        registration = null
        confirmedTaskId = null
        state = GameTaskState.UNREGISTERED
        migrationAttempts = 0
        lastReason = ""
        missingSinceMs = null
        loginDriftSinceMs = null
        awaitingPostMigrationConfirm = false
    }

    fun registerBeforeLaunch(packageName: String, displayId: Int, generation: Long, nowMs: Long) {
        require(packageName.isNotBlank()) { "Target game package must not be blank" }
        require(displayId > 0) { "Target display must be a non-default virtual display" }
        require(generation > 0) { "Session generation must be positive" }
        reset()
        registration = GameSessionRegistration(packageName, displayId, generation, nowMs)
        state = GameTaskState.LAUNCHING
        lastReason = "Registered game launch before start"
    }

    /** Record the result of an attempted task migration. Never loops or relaunches on failure. */
    fun recordMigrationOutcome(succeeded: Boolean, failureReason: String = ""): GameTaskDecision.StopSession? {
        if (succeeded) {
            awaitingPostMigrationConfirm = true
            state = GameTaskState.MIGRATING
            lastReason = "Migrated game task back to independent display; awaiting verification"
            return null
        }
        state = GameTaskState.STOPPED_MIGRATION_FAILED
        lastReason = failureReason.ifBlank { "Unable to migrate game task back to independent display; stopping without restart" }
        return GameTaskDecision.StopSession(state, lastReason)
    }

    fun inspect(
        tasks: List<ObservedTask>,
        currentGeneration: Long,
        currentDisplayId: Int,
        nowMs: Long,
    ): GameTaskDecision {
        val reg = registration ?: return GameTaskDecision.AllowInput(
            GameTaskState.UNREGISTERED,
            -1,
            GameTaskClassification.OTHER,
        )
        if (reg.generation != currentGeneration || reg.displayId != currentDisplayId) {
            state = GameTaskState.STOPPED_AMBIGUOUS
            lastReason = "Game task session changed; stopping input"
            return GameTaskDecision.StopSession(state, lastReason)
        }
        if (state == GameTaskState.STOPPED_MISSING ||
            state == GameTaskState.STOPPED_RESTARTED ||
            state == GameTaskState.STOPPED_AMBIGUOUS ||
            state == GameTaskState.STOPPED_MIGRATION_FAILED
        ) {
            return GameTaskDecision.StopSession(state, lastReason.ifBlank { "Game session already stopped" })
        }

        val classified = tasks.mapNotNull { task ->
            val kind = classify(task, reg.packageName)
            if (kind == GameTaskClassification.OTHER || kind == GameTaskClassification.LAUNCHER_TRAMPOLINE) {
                null
            } else {
                task to kind
            }
        }

        if (classified.isEmpty()) {
            loginDriftSinceMs = null
            if (awaitingPostMigrationConfirm) {
                state = GameTaskState.STOPPED_MISSING
                lastReason = "Game exited or disappeared after migration; stopping without restart"
                return GameTaskDecision.StopSession(state, lastReason)
            }
            val grace = if (confirmedTaskId == null) launchGraceMs else missingGraceMs
            val since = missingSinceMs ?: nowMs.also { missingSinceMs = it }
            if (nowMs - since >= grace) {
                state = GameTaskState.STOPPED_MISSING
                lastReason = "Game exited or disappeared from the independent display; reconnect to launch it again"
                return GameTaskDecision.StopSession(state, lastReason)
            }
            state = if (confirmedTaskId == null) GameTaskState.LAUNCHING else GameTaskState.DRIFTED_INPUT_BLOCKED
            lastReason = "Game task temporarily absent from independent display"
            return GameTaskDecision.BlockInputWait(state, lastReason)
        }

        missingSinceMs = null

        // Ambiguous identity: multiple non-trampoline tasks associated with target package.
        if (classified.size > 1) {
            state = GameTaskState.STOPPED_AMBIGUOUS
            lastReason = "Ambiguous game task identity (${classified.size} tasks for ${reg.packageName}); stopping safely"
            return GameTaskDecision.StopSession(state, lastReason)
        }

        val (task, kind) = classified[0]

        // Task nested inside another package's task is unsafe to migrate or trust.
        if (kind == GameTaskClassification.NESTED_OR_AUXILIARY && task.basePackage != reg.packageName) {
            state = GameTaskState.STOPPED_AMBIGUOUS
            lastReason = "Game activity is nested inside another task (${task.basePackage}); stopping safely"
            return GameTaskDecision.StopSession(state, lastReason)
        }

        // Detect task restart / identity change (including restart triggered by migration).
        val pinned = confirmedTaskId
        if (pinned != null && task.taskId != pinned) {
            state = GameTaskState.STOPPED_RESTARTED
            lastReason = "Game task restarted or changed identity (expected task $pinned, observed ${task.taskId}); stopping without relaunch"
            return GameTaskDecision.StopSession(state, lastReason)
        }

        // On the registered independent display!
        if (task.displayId == reg.displayId) {
            loginDriftSinceMs = null
            awaitingPostMigrationConfirm = false
            if (confirmedTaskId == null) {
                confirmedTaskId = task.taskId
            }
            state = if (kind == GameTaskClassification.LOGIN_SDK_OVERLAY) {
                GameTaskState.LOGIN_SDK_ACTIVE
            } else {
                GameTaskState.ON_TARGET_DISPLAY
            }
            lastReason = ""
            return GameTaskDecision.AllowInput(state, task.taskId, kind)
        }

        // Task drifted off the registered display -> block input immediately!
        if (awaitingPostMigrationConfirm) {
            // Migration ran, yet the task is still off the target display.
            state = GameTaskState.STOPPED_MIGRATION_FAILED
            lastReason = "Game task remained on display ${task.displayId} after migration; stopping without restart"
            return GameTaskDecision.StopSession(state, lastReason)
        }

        // Login SDK overlay on another display: do NOT force-migrate while SDK overlay is on top,
        // block input and wait briefly for it to return or stop safely if it stays drifted.
        if (kind == GameTaskClassification.LOGIN_SDK_OVERLAY) {
            val since = loginDriftSinceMs ?: nowMs.also { loginDriftSinceMs = it }
            if (nowMs - since >= loginDriftGraceMs) {
                state = GameTaskState.STOPPED_MIGRATION_FAILED
                lastReason = "Game login SDK remained off the independent display (display ${task.displayId}); stopping safely"
                return GameTaskDecision.StopSession(state, lastReason)
            }
            state = GameTaskState.DRIFTED_INPUT_BLOCKED
            lastReason = "Game login SDK overlay is on display ${task.displayId}; input blocked"
            return GameTaskDecision.BlockInputWait(state, lastReason)
        }

        // Intra-package nested/auxiliary activity on another display: unsafe to force-migrate
        // while a secondary activity sits on top of the main window.
        if (kind == GameTaskClassification.NESTED_OR_AUXILIARY) {
            val since = loginDriftSinceMs ?: nowMs.also { loginDriftSinceMs = it }
            if (nowMs - since >= loginDriftGraceMs) {
                state = GameTaskState.STOPPED_AMBIGUOUS
                lastReason = "Nested game activity remained on display ${task.displayId}; stopping safely"
                return GameTaskDecision.StopSession(state, lastReason)
            }
            state = GameTaskState.DRIFTED_INPUT_BLOCKED
            lastReason = "Nested game activity drifted to display ${task.displayId}; input blocked"
            return GameTaskDecision.BlockInputWait(state, lastReason)
        }

        // MAIN_WINDOW drifted to another display: block input and attempt safe migration back.
        loginDriftSinceMs = null
        if (migrationAttempts >= maxMigrationAttempts) {
            state = GameTaskState.STOPPED_MIGRATION_FAILED
            lastReason = "Game task repeatedly drifted off the independent display ($migrationAttempts migrations); stopping without restart"
            return GameTaskDecision.StopSession(state, lastReason)
        }
        migrationAttempts++
        state = GameTaskState.DRIFTED_INPUT_BLOCKED
        lastReason = "Game task ${task.taskId} drifted to display ${task.displayId}; blocking input and migrating back"
        return GameTaskDecision.BlockInputAndMigrate(
            state = state,
            taskId = task.taskId,
            fromDisplayId = task.displayId,
            toDisplayId = reg.displayId,
            reason = lastReason,
        )
    }

    companion object {
        private val TRAMPOLINE_CLASSES = setOf(
            "com.bilibili.fatego.EmptyClass",
        )
        private val LOGIN_SDK_KEYWORDS = listOf(
            "bsgamesdk",
            "bilibili.sdk",
            "login",
            "oauth",
            "auth",
            "account",
            "geetest",
            "captcha",
            "passport",
            "webview",
            "sdk",
        )

        fun isLoginSdkActivity(topPackage: String?, topClass: String?): Boolean {
            val combined = "${topPackage.orEmpty()}/${topClass.orEmpty()}".lowercase()
            return LOGIN_SDK_KEYWORDS.any { combined.contains(it) }
        }

        fun classify(task: ObservedTask, targetPackage: String): GameTaskClassification {
            val baseMatches = task.basePackage == targetPackage
            val topMatches = task.topPackage == targetPackage
            if (!baseMatches && !topMatches) return GameTaskClassification.OTHER
            if (task.numActivities <= 0 || task.topClass.isNullOrBlank()) return GameTaskClassification.OTHER
            if (baseMatches && task.baseClass in TRAMPOLINE_CLASSES) {
                return GameTaskClassification.LAUNCHER_TRAMPOLINE
            }
            if (!baseMatches && topMatches) {
                return GameTaskClassification.NESTED_OR_AUXILIARY
            }
            // baseMatches == true
            if (topMatches && task.topClass == task.baseClass && task.numActivities == 1) {
                return GameTaskClassification.MAIN_WINDOW
            }
            if (isLoginSdkActivity(task.topPackage, task.topClass)) {
                return GameTaskClassification.LOGIN_SDK_OVERLAY
            }
            return GameTaskClassification.NESTED_OR_AUXILIARY
        }
    }
}
