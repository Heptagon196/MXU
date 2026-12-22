package io.github.heptagon196.fgaa

/** Plan first, inject once, then commit. POINTER_UP still includes the lifted pointer. */
data class VirtualTouchPlan(val action: Int, val points: Map<Int, TouchPoint>, val next: Map<Int, TouchPoint>) {
    companion object {
        fun create(
            args: LocalTouchArgs,
            width: Int,
            height: Int,
            displayId: Int,
            active: Map<Int, TouchPoint>,
            allowDefaultDisplay: Boolean = false,
        ): VirtualTouchPlan {
            if (allowDefaultDisplay) {
                require(displayId == 0) { "Default-display input must target display 0" }
            } else {
                require(displayId > 0) { "Virtual input requires a non-default display" }
            }
            LocalTouchValidation.error(args, width, height, active, 10, displayId)?.let { throw IllegalArgumentException(it) }
            val points = active.toSortedMap().apply { put(args.contact, TouchPoint(args.x, args.y)) }
            val index = points.keys.indexOf(args.contact)
            val action = when (args.method) {
                6 -> if (active.isEmpty()) 0 else 5 or (index shl 8) // DOWN / POINTER_DOWN
                7 -> 2 // MOVE
                else -> if (active.size == 1) 1 else 6 or (index shl 8) // UP / POINTER_UP
            }
            val next = points.toSortedMap().apply { if (args.method == 8) remove(args.contact) }
            return VirtualTouchPlan(action, points, next)
        }
    }
}

/** Single MotionEvent step in a touch-cancellation sequence. */
data class VirtualTouchCancelStep(
    val action: Int,
    val points: Map<Int, TouchPoint>,
)

/**
 * Planned cancellation sequence for currently active pointers:
 * - [primary]: standard `ACTION_CANCEL` across all active pointers.
 * - [fallbackLiftSteps]: valid `ACTION_POINTER_UP` ... `ACTION_UP` lift sequence used when
 *   Android (notably API 32 `InputDispatcher`) rejects an injected `ACTION_CANCEL`.
 */
data class VirtualTouchCancelPlan(
    val primary: VirtualTouchCancelStep,
    val fallbackLiftSteps: List<VirtualTouchCancelStep>,
) {
    companion object {
        internal const val ACTION_UP = 1
        internal const val ACTION_CANCEL = 3
        internal const val ACTION_POINTER_UP = 6
        internal const val ACTION_POINTER_INDEX_SHIFT = 8

        fun build(active: Map<Int, TouchPoint>): VirtualTouchCancelPlan? {
            if (active.isEmpty()) return null
            val sorted = active.toSortedMap()
            val primary = VirtualTouchCancelStep(
                action = ACTION_CANCEL,
                points = sorted.toMap(),
            )
            val fallback = mutableListOf<VirtualTouchCancelStep>()
            val remaining = sorted.toSortedMap()
            while (remaining.isNotEmpty()) {
                val snapshot = remaining.toMap()
                if (remaining.size == 1) {
                    fallback.add(VirtualTouchCancelStep(action = ACTION_UP, points = snapshot))
                    remaining.clear()
                } else {
                    val lastIndex = remaining.size - 1
                    val lastContact = remaining.lastKey()
                    fallback.add(
                        VirtualTouchCancelStep(
                            action = ACTION_POINTER_UP or (lastIndex shl ACTION_POINTER_INDEX_SHIFT),
                            points = snapshot,
                        ),
                    )
                    remaining.remove(lastContact)
                }
            }
            return VirtualTouchCancelPlan(primary = primary, fallbackLiftSteps = fallback)
        }
    }
}

enum class VirtualTouchCancelOutcome {
    NO_ACTIVE_CONTACTS,
    CANCELLED,
    LIFTED_FALLBACK,
    ALREADY_ENDED,
    FAILED,
}

data class VirtualTouchCancelResult(
    val outcome: VirtualTouchCancelOutcome,
    val lastEventTimeMs: Long,
    val fault: Boolean,
    val failureMessage: String? = null,
)

/**
 * Pure JVM-testable cancellation executor with monotonic event-time clamping and API 32 fallback:
 * 1. Injects `ACTION_CANCEL` with `eventTime >= max(downTime, lastEventTime)`.
 * 2. If Android rejects `ACTION_CANCEL` (`false`), executes valid `ACTION_POINTER_UP`/`ACTION_UP`
 *    lift steps to cleanly release any still-held pointers.
 * 3. If both `ACTION_CANCEL` and the very first lift step are rejected (`false`) on shared
 *    default display (`allowDefaultDisplay == true`), treats the pointer stream as already ended
 *    by Android (e.g., human tap on Stop overlay or window transition) so tracked pointers clear
 *    cleanly without faulting the input controller or emitting spurious API 32 warnings.
 */
internal object VirtualTouchCancelExecutor {
    fun clampEventTime(downTimeMs: Long, lastEventTimeMs: Long, nowUptimeMs: Long): Long =
        maxOf(downTimeMs, lastEventTimeMs, nowUptimeMs)

    fun execute(
        active: Map<Int, TouchPoint>,
        allowDefaultDisplay: Boolean,
        downTimeMs: Long,
        lastEventTimeMs: Long,
        clockMs: () -> Long,
        injectStep: (step: VirtualTouchCancelStep, eventTimeMs: Long) -> Boolean,
    ): VirtualTouchCancelResult {
        val plan = VirtualTouchCancelPlan.build(active)
            ?: return VirtualTouchCancelResult(
                outcome = VirtualTouchCancelOutcome.NO_ACTIVE_CONTACTS,
                lastEventTimeMs = lastEventTimeMs,
                fault = false,
            )

        var currentEventTime = clampEventTime(downTimeMs, lastEventTimeMs, clockMs())
        if (injectStep(plan.primary, currentEventTime)) {
            return VirtualTouchCancelResult(
                outcome = VirtualTouchCancelOutcome.CANCELLED,
                lastEventTimeMs = currentEventTime,
                fault = false,
            )
        }

        var liftedSteps = 0
        for (step in plan.fallbackLiftSteps) {
            currentEventTime = clampEventTime(downTimeMs, currentEventTime, clockMs())
            if (injectStep(step, currentEventTime)) {
                liftedSteps++
            } else {
                if (liftedSteps == 0 && allowDefaultDisplay) {
                    return VirtualTouchCancelResult(
                        outcome = VirtualTouchCancelOutcome.ALREADY_ENDED,
                        lastEventTimeMs = currentEventTime,
                        fault = false,
                    )
                }
                val reason = if (liftedSteps > 0) {
                    "Android rejected virtual input mid-cancellation after releasing $liftedSteps pointer(s)"
                } else {
                    "Android rejected virtual input"
                }
                return VirtualTouchCancelResult(
                    outcome = VirtualTouchCancelOutcome.FAILED,
                    lastEventTimeMs = currentEventTime,
                    fault = true,
                    failureMessage = reason,
                )
            }
        }
        return VirtualTouchCancelResult(
            outcome = VirtualTouchCancelOutcome.LIFTED_FALLBACK,
            lastEventTimeMs = currentEventTime,
            fault = false,
        )
    }
}
