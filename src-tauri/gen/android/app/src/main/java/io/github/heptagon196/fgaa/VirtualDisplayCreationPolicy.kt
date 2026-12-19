package io.github.heptagon196.fgaa

/** Focus isolation status for an independent virtual display. */
enum class VirtualDisplayFocusMode {
    /** Independent-focus flags were requested and creation/verification is in progress. */
    REQUESTED,
    /** Display flags confirmed independent focus without stealing main-screen focus. */
    CONFIRMED,
    /** Explicitly created with compatible flags (no independent focus); main-screen input may affect first tap. */
    COMPATIBLE,
    /** Requested independent-focus flags were accepted, but actual display flags could not be confirmed. */
    UNCONFIRMED,
}

/** Result of inspecting actual platform Display flags after creation. */
enum class FocusVerification {
    CONFIRMED,
    UNCONFIRMED,
    DOWNGRADED_TO_COMPATIBLE,
}

/** Platform capabilities probed before creating an independent virtual display. */
data class VirtualDisplayCapabilities(
    val sdkInt: Int,
    val hasTrustedDisplayPermission: Boolean,
    val trustedFlag: Int,
    val ownFocusFlag: Int,
    val stealTopFocusDisabledFlag: Int,
) {
    val optionalFocusFlags: Int
        get() = trustedFlag or ownFocusFlag or stealTopFocusDisabledFlag

    val canRequestIndependentFocus: Boolean
        get() = sdkInt >= 34 &&
            hasTrustedDisplayPermission &&
            trustedFlag != 0 &&
            (ownFocusFlag != 0 || stealTopFocusDisabledFlag != 0)
}

/** Outcome of creating an independent virtual display. */
data class VirtualDisplayCreationResult<T>(
    val display: T,
    val displayId: Int,
    val requestedMode: VirtualDisplayFocusMode,
    val focusMode: VirtualDisplayFocusMode,
    val flagsUsed: Int,
    val retriedWithCompatibleFlags: Boolean,
    val reason: String,
)

/**
 * Policy for creating an independent virtual display with safe permission-based downgrade:
 * - On Android 14+ with ADD_TRUSTED_DISPLAY permission, prefer independent focus + no focus stealing.
 * - If optional focus flags fail due to permission/security rejection, release temporary attempt
 *   resources and retry ONCE with explicit compatible flags.
 * - Preserve original error cause for all non-permission failures (no blind retry).
 * - Never allow fallback to default/main screen (displayId <= 0).
 */
object VirtualDisplayCreationPolicy {
    // Public DisplayManager flags + AOSP hidden SUPPORTS_TOUCH (bit 6) & DESTROY_CONTENT_ON_REMOVAL (bit 8).
    const val BASE_COMPATIBLE_FLAGS: Int =
        (1 shl 0) or // VIRTUAL_DISPLAY_FLAG_PUBLIC
            (1 shl 1) or // VIRTUAL_DISPLAY_FLAG_PRESENTATION
            (1 shl 3) or // VIRTUAL_DISPLAY_FLAG_OWN_CONTENT_ONLY
            (1 shl 6) or // VIRTUAL_DISPLAY_FLAG_SUPPORTS_TOUCH
            (1 shl 8) // VIRTUAL_DISPLAY_FLAG_DESTROY_CONTENT_ON_REMOVAL

    fun compatibleFlags(): Int = BASE_COMPATIBLE_FLAGS

    fun preferredFlags(capabilities: VirtualDisplayCapabilities): Int =
        if (capabilities.canRequestIndependentFocus) {
            BASE_COMPATIBLE_FLAGS or capabilities.optionalFocusFlags
        } else {
            BASE_COMPATIBLE_FLAGS
        }

    fun incompatibleFocusReason(capabilities: VirtualDisplayCapabilities): String = when {
        capabilities.sdkInt < 34 -> "android_below_14"
        !capabilities.hasTrustedDisplayPermission -> "missing_trusted_display_permission"
        capabilities.trustedFlag == 0 -> "trusted_flag_unavailable"
        capabilities.ownFocusFlag == 0 && capabilities.stealTopFocusDisabledFlag == 0 ->
            "independent_focus_flags_unavailable"
        else -> ""
    }

    /**
     * Returns true ONLY when the failure is a permission/security rejection of optional
     * trusted/independent-focus flags. Generic failures (invalid size, OOM, dead binder,
     * surface error) return false so the original cause is preserved without retrying.
     */
    fun isOptionalFlagPermissionRejection(error: Throwable): Boolean {
        val visited = HashSet<Throwable>()
        var current: Throwable? = error
        while (current != null && visited.add(current)) {
            if (current is SecurityException) return true
            if (current is IllegalArgumentException || current is UnsupportedOperationException) {
                val msg = current.message?.lowercase().orEmpty()
                if (msg.contains("trusted") ||
                    msg.contains("own_focus") ||
                    msg.contains("steal_top_focus") ||
                    msg.contains("virtual_display_flag") ||
                    msg.contains("permission") ||
                    msg.contains("not allowed to create")
                ) {
                    return true
                }
            }
            current = current.cause
        }
        return false
    }

    /**
     * Verify Display.getFlags() against reflected Display.FLAG_TRUSTED / FLAG_OWN_FOCUS /
     * FLAG_STEAL_TOP_FOCUS_DISABLED constants.
     */
    fun verifyDisplayFlags(
        actualDisplayFlags: Int?,
        displayTrustedFlag: Int,
        displayOwnFocusFlag: Int,
        displayStealTopFocusDisabledFlag: Int,
        requestedOwnFocus: Boolean,
        requestedStealTopFocusDisabled: Boolean,
    ): FocusVerification {
        if (actualDisplayFlags == null || displayTrustedFlag == 0) {
            return FocusVerification.UNCONFIRMED
        }
        val hasTrusted = (actualDisplayFlags and displayTrustedFlag) == displayTrustedFlag
        val canCheckOwnFocus = !requestedOwnFocus || displayOwnFocusFlag != 0
        val canCheckStealDisabled = !requestedStealTopFocusDisabled || displayStealTopFocusDisabledFlag != 0
        if (!canCheckOwnFocus || !canCheckStealDisabled) {
            return FocusVerification.UNCONFIRMED
        }
        val hasOwnFocusActual = displayOwnFocusFlag != 0 &&
            (actualDisplayFlags and displayOwnFocusFlag) == displayOwnFocusFlag
        val hasStealDisabledActual = displayStealTopFocusDisabledFlag != 0 &&
            (actualDisplayFlags and displayStealTopFocusDisabledFlag) == displayStealTopFocusDisabledFlag
        val allRequestedPresent = hasTrusted &&
            (!requestedOwnFocus || hasOwnFocusActual) &&
            (!requestedStealTopFocusDisabled || hasStealDisabledActual)
        val allRequestedAbsent = !hasTrusted &&
            (!requestedOwnFocus || !hasOwnFocusActual) &&
            (!requestedStealTopFocusDisabled || !hasStealDisabledActual)
        return when {
            allRequestedPresent -> FocusVerification.CONFIRMED
            allRequestedAbsent -> FocusVerification.DOWNGRADED_TO_COMPATIBLE
            else -> FocusVerification.UNCONFIRMED
        }
    }

    fun <T> create(
        capabilities: VirtualDisplayCapabilities,
        compatibleOnly: Boolean = false,
        onPhase: (VirtualDisplayFocusMode) -> Unit = {},
        createAttempt: (flags: Int) -> Pair<T, Int>,
        verifyFocus: (display: T) -> FocusVerification,
        releaseDisplay: (display: T) -> Unit,
        releaseAttemptResources: () -> Unit,
    ): VirtualDisplayCreationResult<T> {
        val preferIndependent = !compatibleOnly && capabilities.canRequestIndependentFocus
        if (!preferIndependent) {
            val flags = compatibleFlags()
            onPhase(VirtualDisplayFocusMode.COMPATIBLE)
            val created = try {
                createAttempt(flags)
            } catch (error: Throwable) {
                runCatching { releaseAttemptResources() }
                throw IllegalStateException("Virtual display creation failed", error)
            }
            val (display, displayId) = created
            if (displayId <= 0) {
                runCatching { releaseDisplay(display) }
                runCatching { releaseAttemptResources() }
                throw IllegalStateException("Refusing main-screen fallback: created displayId=$displayId")
            }
            return VirtualDisplayCreationResult(
                display = display,
                displayId = displayId,
                requestedMode = VirtualDisplayFocusMode.COMPATIBLE,
                focusMode = VirtualDisplayFocusMode.COMPATIBLE,
                flagsUsed = flags,
                retriedWithCompatibleFlags = false,
                reason = if (compatibleOnly) "compatible_mode_requested" else incompatibleFocusReason(capabilities),
            )
        }

        val preferred = preferredFlags(capabilities)
        onPhase(VirtualDisplayFocusMode.REQUESTED)
        val firstError: Throwable? = try {
            val (display, displayId) = createAttempt(preferred)
            if (displayId <= 0) {
                runCatching { releaseDisplay(display) }
                runCatching { releaseAttemptResources() }
                throw IllegalStateException("Refusing main-screen fallback: created displayId=$displayId")
            }
            val verification = runCatching { verifyFocus(display) }.getOrDefault(FocusVerification.UNCONFIRMED)
            val effectiveMode = when (verification) {
                FocusVerification.CONFIRMED -> VirtualDisplayFocusMode.CONFIRMED
                FocusVerification.UNCONFIRMED -> VirtualDisplayFocusMode.UNCONFIRMED
                FocusVerification.DOWNGRADED_TO_COMPATIBLE -> VirtualDisplayFocusMode.COMPATIBLE
            }
            val reason = when (verification) {
                FocusVerification.CONFIRMED -> "independent_focus_confirmed"
                FocusVerification.UNCONFIRMED -> "independent_focus_unconfirmed"
                FocusVerification.DOWNGRADED_TO_COMPATIBLE -> "system_stripped_independent_focus_flags"
            }
            onPhase(effectiveMode)
            return VirtualDisplayCreationResult(
                display = display,
                displayId = displayId,
                requestedMode = VirtualDisplayFocusMode.REQUESTED,
                focusMode = effectiveMode,
                flagsUsed = preferred,
                retriedWithCompatibleFlags = false,
                reason = reason,
            )
        } catch (error: Throwable) {
            if (!isOptionalFlagPermissionRejection(error)) {
                runCatching { releaseAttemptResources() }
                throw IllegalStateException("Virtual display creation failed", error)
            }
            error
        }

        // Permission/security rejection of optional independent-focus flags:
        // release attempt 1 temporary resources and retry ONCE with explicit compatible flags.
        releaseAttemptResources()
        val fallbackFlags = compatibleFlags()
        onPhase(VirtualDisplayFocusMode.COMPATIBLE)
        val (display, displayId) = try {
            createAttempt(fallbackFlags)
        } catch (retryError: Throwable) {
            runCatching { releaseAttemptResources() }
            if (firstError != null) retryError.addSuppressed(firstError)
            throw IllegalStateException("Virtual display compatible fallback creation failed", retryError)
        }
        if (displayId <= 0) {
            runCatching { releaseDisplay(display) }
            runCatching { releaseAttemptResources() }
            throw IllegalStateException("Refusing main-screen fallback: created displayId=$displayId")
        }
        val rejectionSummary = firstError?.let { "${it.javaClass.simpleName}: ${it.message.orEmpty()}" }
            ?: "optional_focus_flags_rejected"
        return VirtualDisplayCreationResult(
            display = display,
            displayId = displayId,
            requestedMode = VirtualDisplayFocusMode.REQUESTED,
            focusMode = VirtualDisplayFocusMode.COMPATIBLE,
            flagsUsed = fallbackFlags,
            retriedWithCompatibleFlags = true,
            reason = "downgraded_after_permission_rejection: $rejectionSummary",
        )
    }
}
