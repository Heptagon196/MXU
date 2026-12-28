package io.github.heptagon196.fgaa.overlay

/**
 * Single canonical lifecycle state machine for Android floating overlay sessions (Astra Arch #31).
 *
 * Replaces scattered boolean flags (`pending`, `destroyed`, `detecting`, `cancelled`,
 * `dialogSessionToken`) with one atomic state snapshot carrying a monotonic [sessionToken]
 * and [hostGeneration].
 */
internal enum class OverlaySessionPhase {
    HIDDEN,
    IDLE,
    DETECTING,
    CANCELLING,
    EDITING,
    SUBMITTING,
    RUNNING,
    PAUSED,
    FINISHED,
}

internal data class OverlaySessionSnapshot(
    val phase: OverlaySessionPhase = OverlaySessionPhase.HIDDEN,
    val sessionToken: Long = 0L,
    val hostGeneration: Long = 0L,
    val rescanPending: Boolean = false,
    val destroyed: Boolean = false,
    val foregroundVisible: Boolean = false,
    val foregroundServer: String? = null,
) {
    val isInteractiveWorkbench: Boolean
        get() = phase == OverlaySessionPhase.EDITING || phase == OverlaySessionPhase.SUBMITTING

    val isBusyDetecting: Boolean
        get() = phase == OverlaySessionPhase.DETECTING || phase == OverlaySessionPhase.CANCELLING || rescanPending
}

internal sealed class OverlaySessionEvent {
    data class HostActivated(val hostGeneration: Long) : OverlaySessionEvent()
    data class HostDestroyed(val hostGeneration: Long) : OverlaySessionEvent()
    data class ForegroundChanged(val visible: Boolean, val inferredServer: String?) : OverlaySessionEvent()
    data class BeginDetect(val fromRescan: Boolean = false) : OverlaySessionEvent()
    data object RequestCancelDetect : OverlaySessionEvent()
    data object RequestRescan : OverlaySessionEvent()
    data class DetectionSettled(val sessionToken: Long) : OverlaySessionEvent()
    data class OpenEditingDirectly(val expectedToken: Long? = null) : OverlaySessionEvent()
    data class BeginSubmitting(val sessionToken: Long) : OverlaySessionEvent()
    data class SubmitSucceeded(val sessionToken: Long) : OverlaySessionEvent()
    data class SubmitFailed(val sessionToken: Long) : OverlaySessionEvent()
    data class DismissWorkbench(val sessionToken: Long) : OverlaySessionEvent()
    data class TaskExecutionChanged(val running: Boolean, val paused: Boolean) : OverlaySessionEvent()
}

internal data class OverlaySessionTransition(
    val previous: OverlaySessionSnapshot,
    val current: OverlaySessionSnapshot,
    val accepted: Boolean,
    val shouldCancelDetection: Boolean = false,
    val shouldDismissWorkbench: Boolean = false,
    val serverSwitched: Boolean = false,
)

internal class OverlaySessionStateMachine(
    initialHostGeneration: Long = 0L,
) {
    private val lock = Any()
    private var state = OverlaySessionSnapshot(
        phase = OverlaySessionPhase.HIDDEN,
        sessionToken = 0L,
        hostGeneration = initialHostGeneration,
    )

    fun snapshot(): OverlaySessionSnapshot = synchronized(lock) { state }

    fun dispatch(event: OverlaySessionEvent): OverlaySessionTransition = synchronized(lock) {
        val prev = state
        if (prev.destroyed && event !is OverlaySessionEvent.HostActivated) {
            return OverlaySessionTransition(prev, prev, accepted = false)
        }
        when (event) {
            is OverlaySessionEvent.HostActivated -> {
                val next = OverlaySessionSnapshot(
                    phase = if (prev.foregroundVisible) OverlaySessionPhase.IDLE else OverlaySessionPhase.HIDDEN,
                    sessionToken = prev.sessionToken + 1L,
                    hostGeneration = event.hostGeneration,
                    rescanPending = false,
                    destroyed = false,
                    foregroundVisible = prev.foregroundVisible,
                    foregroundServer = prev.foregroundServer,
                )
                state = next
                OverlaySessionTransition(
                    previous = prev,
                    current = next,
                    accepted = true,
                    shouldCancelDetection = prev.isBusyDetecting,
                    shouldDismissWorkbench = prev.isInteractiveWorkbench,
                )
            }

            is OverlaySessionEvent.HostDestroyed -> {
                val next = prev.copy(
                    phase = OverlaySessionPhase.HIDDEN,
                    sessionToken = prev.sessionToken + 1L,
                    rescanPending = false,
                    destroyed = true,
                )
                state = next
                OverlaySessionTransition(
                    previous = prev,
                    current = next,
                    accepted = true,
                    shouldCancelDetection = prev.isBusyDetecting,
                    shouldDismissWorkbench = prev.isInteractiveWorkbench,
                )
            }

            is OverlaySessionEvent.ForegroundChanged -> {
                val serverSwitched = prev.foregroundServer != null &&
                    event.inferredServer != null &&
                    prev.foregroundServer != event.inferredServer
                if (!event.visible) {
                    val keepExecution = prev.phase == OverlaySessionPhase.RUNNING || prev.phase == OverlaySessionPhase.PAUSED
                    val nextPhase = if (keepExecution) prev.phase else OverlaySessionPhase.HIDDEN
                    val invalidateSession = prev.isBusyDetecting || prev.isInteractiveWorkbench
                    val next = prev.copy(
                        phase = nextPhase,
                        sessionToken = if (invalidateSession) prev.sessionToken + 1L else prev.sessionToken,
                        rescanPending = false,
                        foregroundVisible = false,
                        foregroundServer = event.inferredServer ?: prev.foregroundServer,
                    )
                    state = next
                    OverlaySessionTransition(
                        previous = prev,
                        current = next,
                        accepted = true,
                        shouldCancelDetection = prev.isBusyDetecting,
                        shouldDismissWorkbench = prev.isInteractiveWorkbench,
                        serverSwitched = serverSwitched,
                    )
                } else {
                    val invalidateForServerSwitch = serverSwitched && (prev.isBusyDetecting || prev.isInteractiveWorkbench)
                    val nextPhase = when {
                        invalidateForServerSwitch -> OverlaySessionPhase.IDLE
                        prev.phase == OverlaySessionPhase.HIDDEN -> OverlaySessionPhase.IDLE
                        prev.phase == OverlaySessionPhase.FINISHED -> OverlaySessionPhase.IDLE
                        else -> prev.phase
                    }
                    val next = prev.copy(
                        phase = nextPhase,
                        sessionToken = if (invalidateForServerSwitch) prev.sessionToken + 1L else prev.sessionToken,
                        rescanPending = if (invalidateForServerSwitch) false else prev.rescanPending,
                        foregroundVisible = true,
                        foregroundServer = event.inferredServer ?: prev.foregroundServer,
                    )
                    state = next
                    OverlaySessionTransition(
                        previous = prev,
                        current = next,
                        accepted = true,
                        shouldCancelDetection = invalidateForServerSwitch && prev.isBusyDetecting,
                        shouldDismissWorkbench = invalidateForServerSwitch && prev.isInteractiveWorkbench,
                        serverSwitched = serverSwitched,
                    )
                }
            }

            is OverlaySessionEvent.BeginDetect -> {
                val allowed = if (event.fromRescan) {
                    prev.rescanPending && prev.phase == OverlaySessionPhase.CANCELLING
                } else {
                    (prev.phase == OverlaySessionPhase.IDLE || prev.phase == OverlaySessionPhase.FINISHED) &&
                        !prev.rescanPending
                }
                if (!allowed || !prev.foregroundVisible) {
                    return OverlaySessionTransition(prev, prev, accepted = false)
                }
                val next = prev.copy(
                    phase = OverlaySessionPhase.DETECTING,
                    sessionToken = prev.sessionToken + 1L,
                    rescanPending = false,
                )
                state = next
                OverlaySessionTransition(prev, next, accepted = true)
            }

            OverlaySessionEvent.RequestCancelDetect -> {
                if (prev.phase != OverlaySessionPhase.DETECTING) {
                    return OverlaySessionTransition(prev, prev, accepted = false)
                }
                val next = prev.copy(phase = OverlaySessionPhase.CANCELLING)
                state = next
                OverlaySessionTransition(prev, next, accepted = true, shouldCancelDetection = true)
            }

            OverlaySessionEvent.RequestRescan -> {
                // Rescan is strictly allowed only from EDITING (never during SUBMITTING or duplicate rescan).
                if (prev.phase != OverlaySessionPhase.EDITING || prev.rescanPending || !prev.foregroundVisible) {
                    return OverlaySessionTransition(prev, prev, accepted = false)
                }
                val next = prev.copy(
                    phase = OverlaySessionPhase.CANCELLING,
                    sessionToken = prev.sessionToken + 1L,
                    rescanPending = true,
                )
                state = next
                OverlaySessionTransition(
                    previous = prev,
                    current = next,
                    accepted = true,
                    shouldDismissWorkbench = true,
                )
            }

            is OverlaySessionEvent.DetectionSettled -> {
                val matchesToken = event.sessionToken == prev.sessionToken
                val inDetectPhase = prev.phase == OverlaySessionPhase.DETECTING || prev.phase == OverlaySessionPhase.CANCELLING
                if (!matchesToken || !inDetectPhase || !prev.foregroundVisible) {
                    return OverlaySessionTransition(prev, prev, accepted = false)
                }
                val next = prev.copy(
                    phase = OverlaySessionPhase.EDITING,
                    rescanPending = false,
                )
                state = next
                OverlaySessionTransition(prev, next, accepted = true)
            }

            is OverlaySessionEvent.OpenEditingDirectly -> {
                if (event.expectedToken != null && event.expectedToken != prev.sessionToken) {
                    return OverlaySessionTransition(prev, prev, accepted = false)
                }
                val canOpen = prev.phase == OverlaySessionPhase.IDLE ||
                    prev.phase == OverlaySessionPhase.FINISHED ||
                    (prev.phase == OverlaySessionPhase.CANCELLING && prev.rescanPending)
                if (!canOpen || !prev.foregroundVisible) {
                    return OverlaySessionTransition(prev, prev, accepted = false)
                }
                val next = prev.copy(
                    phase = OverlaySessionPhase.EDITING,
                    sessionToken = prev.sessionToken + 1L,
                    rescanPending = false,
                )
                state = next
                OverlaySessionTransition(prev, next, accepted = true)
            }

            is OverlaySessionEvent.BeginSubmitting -> {
                if (prev.phase != OverlaySessionPhase.EDITING ||
                    event.sessionToken != prev.sessionToken ||
                    !prev.foregroundVisible
                ) {
                    return OverlaySessionTransition(prev, prev, accepted = false)
                }
                val next = prev.copy(phase = OverlaySessionPhase.SUBMITTING)
                state = next
                OverlaySessionTransition(prev, next, accepted = true)
            }

            is OverlaySessionEvent.SubmitSucceeded -> {
                if (prev.phase != OverlaySessionPhase.SUBMITTING || event.sessionToken != prev.sessionToken) {
                    return OverlaySessionTransition(prev, prev, accepted = false)
                }
                val next = prev.copy(
                    phase = OverlaySessionPhase.RUNNING,
                    sessionToken = prev.sessionToken + 1L,
                )
                state = next
                OverlaySessionTransition(prev, next, accepted = true, shouldDismissWorkbench = true)
            }

            is OverlaySessionEvent.SubmitFailed -> {
                if (prev.phase != OverlaySessionPhase.SUBMITTING || event.sessionToken != prev.sessionToken) {
                    return OverlaySessionTransition(prev, prev, accepted = false)
                }
                // Keep workbench open in EDITING so user retains draft & sees inline error banner (Astra P2 #21).
                val next = prev.copy(
                    phase = if (prev.foregroundVisible) OverlaySessionPhase.EDITING else OverlaySessionPhase.HIDDEN,
                )
                state = next
                OverlaySessionTransition(
                    prev,
                    next,
                    accepted = true,
                    shouldDismissWorkbench = !prev.foregroundVisible,
                )
            }

            is OverlaySessionEvent.DismissWorkbench -> {
                if (event.sessionToken != prev.sessionToken || prev.phase == OverlaySessionPhase.SUBMITTING) {
                    return OverlaySessionTransition(prev, prev, accepted = false)
                }
                val next = prev.copy(
                    phase = if (prev.foregroundVisible) OverlaySessionPhase.IDLE else OverlaySessionPhase.HIDDEN,
                    sessionToken = prev.sessionToken + 1L,
                    rescanPending = false,
                )
                state = next
                OverlaySessionTransition(prev, next, accepted = true, shouldDismissWorkbench = true)
            }

            is OverlaySessionEvent.TaskExecutionChanged -> {
                // FGAA_Detect itself runs as a Maa task; never allow transient task-execution
                // notifications to clobber an active DETECTING / CANCELLING / rescanning session
                // (otherwise DetectionSettled is rejected and the workbench never opens!).
                if (prev.phase == OverlaySessionPhase.DETECTING ||
                    prev.phase == OverlaySessionPhase.CANCELLING ||
                    prev.rescanPending
                ) {
                    return OverlaySessionTransition(prev, prev, accepted = false)
                }
                val nextPhase = when {
                    event.running && event.paused -> OverlaySessionPhase.PAUSED
                    event.running -> OverlaySessionPhase.RUNNING
                    prev.phase == OverlaySessionPhase.RUNNING || prev.phase == OverlaySessionPhase.PAUSED ->
                        if (prev.foregroundVisible) OverlaySessionPhase.FINISHED else OverlaySessionPhase.HIDDEN
                    else -> prev.phase
                }
                val dismissingForExternalRun = event.running && prev.isInteractiveWorkbench
                val next = prev.copy(
                    phase = nextPhase,
                    sessionToken = if (dismissingForExternalRun) prev.sessionToken + 1L else prev.sessionToken,
                )
                state = next
                OverlaySessionTransition(
                    previous = prev,
                    current = next,
                    accepted = nextPhase != prev.phase,
                    shouldDismissWorkbench = dismissingForExternalRun,
                )
            }
        }
    }
}
