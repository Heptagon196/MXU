package io.github.heptagon196.fgaa

import org.junit.Assert.*
import org.junit.Test

class VirtualDisplayCreationPolicyTest {
    private val android14Trusted = VirtualDisplayCapabilities(
        sdkInt = 34,
        hasTrustedDisplayPermission = true,
        trustedFlag = 1 shl 10,
        ownFocusFlag = 1 shl 14,
        stealTopFocusDisabledFlag = 1 shl 16,
    )

    @Test
    fun android14ConfirmedIndependentFocusSucceedsWithoutRetry() {
        val phases = mutableListOf<VirtualDisplayFocusMode>()
        val attemptedFlags = mutableListOf<Int>()
        var tempReleases = 0

        val result = VirtualDisplayCreationPolicy.create(
            capabilities = android14Trusted,
            onPhase = { phases.add(it) },
            createAttempt = { flags ->
                attemptedFlags.add(flags)
                "vd-1" to 42
            },
            verifyFocus = { FocusVerification.CONFIRMED },
            releaseDisplay = {},
            releaseAttemptResources = { tempReleases++ },
        )

        assertEquals(listOf(VirtualDisplayFocusMode.REQUESTED, VirtualDisplayFocusMode.CONFIRMED), phases)
        assertEquals(1, attemptedFlags.size)
        assertEquals(VirtualDisplayCreationPolicy.preferredFlags(android14Trusted), attemptedFlags[0])
        assertEquals(VirtualDisplayFocusMode.REQUESTED, result.requestedMode)
        assertEquals(VirtualDisplayFocusMode.CONFIRMED, result.focusMode)
        assertFalse(result.retriedWithCompatibleFlags)
        assertEquals(42, result.displayId)
        assertEquals(0, tempReleases)
    }

    @Test
    fun android14DistinguishesUnconfirmedWhenDisplayFlagsCannotBeVerified() {
        val result = VirtualDisplayCreationPolicy.create(
            capabilities = android14Trusted,
            createAttempt = { "vd-unconfirmed" to 19 },
            verifyFocus = { FocusVerification.UNCONFIRMED },
            releaseDisplay = {},
            releaseAttemptResources = {},
        )

        assertEquals(VirtualDisplayFocusMode.REQUESTED, result.requestedMode)
        assertEquals(VirtualDisplayFocusMode.UNCONFIRMED, result.focusMode)
        assertFalse(result.retriedWithCompatibleFlags)
        assertEquals("independent_focus_unconfirmed", result.reason)
    }

    @Test
    fun permissionRejectionReleasesTempResourcesAndRetriesOnceWithCompatibleFlags() {
        val events = mutableListOf<String>()
        val attemptedFlags = mutableListOf<Int>()
        var attempt = 0

        val result = VirtualDisplayCreationPolicy.create(
            capabilities = android14Trusted,
            onPhase = { events.add("phase:${it.name}") },
            createAttempt = { flags ->
                attempt++
                attemptedFlags.add(flags)
                events.add("create:$attempt")
                if (attempt == 1) {
                    throw SecurityException("Requires ADD_TRUSTED_DISPLAY for OWN_FOCUS")
                }
                "vd-compat" to 27
            },
            verifyFocus = { FocusVerification.CONFIRMED },
            releaseDisplay = { events.add("releaseDisplay:$it") },
            releaseAttemptResources = { events.add("releaseTemp") },
        )

        assertEquals(2, attemptedFlags.size)
        assertEquals(VirtualDisplayCreationPolicy.preferredFlags(android14Trusted), attemptedFlags[0])
        assertEquals(VirtualDisplayCreationPolicy.compatibleFlags(), attemptedFlags[1])
        assertEquals(
            listOf("phase:REQUESTED", "create:1", "releaseTemp", "phase:COMPATIBLE", "create:2"),
            events,
        )
        assertEquals(VirtualDisplayFocusMode.REQUESTED, result.requestedMode)
        assertEquals(VirtualDisplayFocusMode.COMPATIBLE, result.focusMode)
        assertTrue(result.retriedWithCompatibleFlags)
        assertTrue(result.reason.contains("SecurityException"))
        assertEquals(27, result.displayId)
    }

    @Test
    fun compatibleRetryFailsOnlyOnceAndDoesNotLoop() {
        var attempts = 0
        var tempReleases = 0
        val err = assertThrows(IllegalStateException::class.java) {
            VirtualDisplayCreationPolicy.create<String>(
                capabilities = android14Trusted,
                createAttempt = {
                    attempts++
                    if (attempts == 1) throw SecurityException("denied optional flag")
                    throw IllegalStateException("surface rejected on retry")
                },
                verifyFocus = { FocusVerification.CONFIRMED },
                releaseDisplay = {},
                releaseAttemptResources = { tempReleases++ },
            )
        }

        assertEquals(2, attempts)
        assertEquals(2, tempReleases)
        assertTrue(err.cause is IllegalStateException)
        assertEquals("surface rejected on retry", err.cause?.message)
        assertEquals(1, err.cause?.suppressed?.size)
        assertTrue(err.cause?.suppressed?.get(0) is SecurityException)
    }

    @Test
    fun nonPermissionFailureDoesNotRetryAndPreservesOriginalCause() {
        val original = IllegalArgumentException("width must be positive")
        var attempts = 0
        var tempReleases = 0

        val err = assertThrows(IllegalStateException::class.java) {
            VirtualDisplayCreationPolicy.create<String>(
                capabilities = android14Trusted,
                createAttempt = {
                    attempts++
                    throw original
                },
                verifyFocus = { FocusVerification.CONFIRMED },
                releaseDisplay = {},
                releaseAttemptResources = { tempReleases++ },
            )
        }

        assertEquals(1, attempts)
        assertEquals(1, tempReleases)
        assertSame(original, err.cause)
    }

    @Test
    fun androidBelow14OrMissingPermissionUsesExplicitCompatibleFlagsDirectly() {
        val below14 = android14Trusted.copy(sdkInt = 33)
        val noPerm = android14Trusted.copy(hasTrustedDisplayPermission = false)

        for ((caps, expectedReason) in listOf(
            below14 to "android_below_14",
            noPerm to "missing_trusted_display_permission",
        )) {
            val attemptedFlags = mutableListOf<Int>()
            val result = VirtualDisplayCreationPolicy.create(
                capabilities = caps,
                createAttempt = { flags ->
                    attemptedFlags.add(flags)
                    "vd" to 11
                },
                verifyFocus = { FocusVerification.CONFIRMED },
                releaseDisplay = {},
                releaseAttemptResources = {},
            )
            assertEquals(listOf(VirtualDisplayCreationPolicy.compatibleFlags()), attemptedFlags)
            assertEquals(VirtualDisplayFocusMode.COMPATIBLE, result.requestedMode)
            assertEquals(VirtualDisplayFocusMode.COMPATIBLE, result.focusMode)
            assertFalse(result.retriedWithCompatibleFlags)
            assertEquals(expectedReason, result.reason)
        }
    }

    @Test
    fun explicitCompatibleOnlyUsesCompatibleFlagsEvenOnAndroid14Trusted() {
        val attemptedFlags = mutableListOf<Int>()
        val result = VirtualDisplayCreationPolicy.create(
            capabilities = android14Trusted,
            compatibleOnly = true,
            createAttempt = { flags ->
                attemptedFlags.add(flags)
                "vd-compat" to 19
            },
            verifyFocus = { FocusVerification.CONFIRMED },
            releaseDisplay = {},
            releaseAttemptResources = {},
        )
        assertEquals(listOf(VirtualDisplayCreationPolicy.compatibleFlags()), attemptedFlags)
        assertEquals(VirtualDisplayFocusMode.COMPATIBLE, result.requestedMode)
        assertEquals(VirtualDisplayFocusMode.COMPATIBLE, result.focusMode)
        assertFalse(result.retriedWithCompatibleFlags)
        assertEquals("compatible_mode_requested", result.reason)
    }

    @Test
    fun refusesMainScreenDisplayIdFallbackOnBothPreferredAndCompatiblePaths() {
        var releasedDisplay: String? = null
        var tempReleases = 0
        val err = assertThrows(IllegalStateException::class.java) {
            VirtualDisplayCreationPolicy.create(
                capabilities = android14Trusted,
                createAttempt = { "default-display-leak" to 0 },
                verifyFocus = { FocusVerification.CONFIRMED },
                releaseDisplay = { releasedDisplay = it },
                releaseAttemptResources = { tempReleases++ },
            )
        }
        assertTrue(err.message.orEmpty().contains("main-screen fallback") || err.cause?.message.orEmpty().contains("main-screen fallback"))
        assertEquals("default-display-leak", releasedDisplay)
        assertTrue(tempReleases >= 1)
    }

    @Test
    fun verifyDisplayFlagsDistinguishesConfirmedUnconfirmedAndDowngraded() {
        val fTrusted = 1 shl 7
        val fOwnFocus = 1 shl 11
        val fStealDisabled = 1 shl 12

        assertEquals(
            FocusVerification.CONFIRMED,
            VirtualDisplayCreationPolicy.verifyDisplayFlags(
                fTrusted or fOwnFocus or fStealDisabled,
                fTrusted, fOwnFocus, fStealDisabled, true, true,
            ),
        )
        assertEquals(
            FocusVerification.UNCONFIRMED,
            VirtualDisplayCreationPolicy.verifyDisplayFlags(
                fTrusted, // partial: trusted set, ownFocus missing
                fTrusted, fOwnFocus, fStealDisabled, true, true,
            ),
        )
        assertEquals(
            FocusVerification.UNCONFIRMED,
            VirtualDisplayCreationPolicy.verifyDisplayFlags(
                null,
                fTrusted, fOwnFocus, fStealDisabled, true, true,
            ),
        )
        assertEquals(
            FocusVerification.DOWNGRADED_TO_COMPATIBLE,
            VirtualDisplayCreationPolicy.verifyDisplayFlags(
                0,
                fTrusted, fOwnFocus, fStealDisabled, true, true,
            ),
        )
    }

    @Test
    fun verifyDisplayFlagsHandlesSingleRequestedOptionalFlagWhenStripped() {
        val fTrusted = 1 shl 7
        val fOwnFocus = 1 shl 11
        val fStealDisabled = 1 shl 12

        // Only OWN_FOCUS requested; system stripped all flags -> must be DOWNGRADED_TO_COMPATIBLE
        assertEquals(
            FocusVerification.DOWNGRADED_TO_COMPATIBLE,
            VirtualDisplayCreationPolicy.verifyDisplayFlags(
                actualDisplayFlags = 0,
                displayTrustedFlag = fTrusted,
                displayOwnFocusFlag = fOwnFocus,
                displayStealTopFocusDisabledFlag = 0,
                requestedOwnFocus = true,
                requestedStealTopFocusDisabled = false,
            ),
        )
        // Only OWN_FOCUS requested; both TRUSTED and OWN_FOCUS present -> CONFIRMED
        assertEquals(
            FocusVerification.CONFIRMED,
            VirtualDisplayCreationPolicy.verifyDisplayFlags(
                actualDisplayFlags = fTrusted or fOwnFocus,
                displayTrustedFlag = fTrusted,
                displayOwnFocusFlag = fOwnFocus,
                displayStealTopFocusDisabledFlag = 0,
                requestedOwnFocus = true,
                requestedStealTopFocusDisabled = false,
            ),
        )
        // Only OWN_FOCUS requested; TRUSTED present but OWN_FOCUS missing -> UNCONFIRMED
        assertEquals(
            FocusVerification.UNCONFIRMED,
            VirtualDisplayCreationPolicy.verifyDisplayFlags(
                actualDisplayFlags = fTrusted,
                displayTrustedFlag = fTrusted,
                displayOwnFocusFlag = fOwnFocus,
                displayStealTopFocusDisabledFlag = 0,
                requestedOwnFocus = true,
                requestedStealTopFocusDisabled = false,
            ),
        )
        // Only STEAL_TOP_FOCUS_DISABLED requested; all stripped -> DOWNGRADED_TO_COMPATIBLE
        assertEquals(
            FocusVerification.DOWNGRADED_TO_COMPATIBLE,
            VirtualDisplayCreationPolicy.verifyDisplayFlags(
                actualDisplayFlags = 0,
                displayTrustedFlag = fTrusted,
                displayOwnFocusFlag = 0,
                displayStealTopFocusDisabledFlag = fStealDisabled,
                requestedOwnFocus = false,
                requestedStealTopFocusDisabled = true,
            ),
        )
    }
}
