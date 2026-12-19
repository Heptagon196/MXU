package io.github.heptagon196.fgaa

/** JNI identity: null is unknown, empty is external, otherwise a native capture lease. */
internal object NativeTaskReadiness {
    fun check(identity: LongArray?, accessibilityAvailable: Boolean) {
        checkNotNull(identity) { "Task controller identity unavailable; reconnect before starting" }
        if (identity.isEmpty()) return // External controller owns its input permissions.
        check(identity.size == 5 && identity[0] >= 0 && identity[1] > 0 &&
            identity[2] >= 0 && identity[3] > 0 && identity[4] > 0) {
            "Task capture identity invalid; reconnect before starting"
        }
        check(identity[2] != 0L || accessibilityAvailable) {
            "Accessibility input permission unavailable; reconnect before starting"
        }
    }
}
