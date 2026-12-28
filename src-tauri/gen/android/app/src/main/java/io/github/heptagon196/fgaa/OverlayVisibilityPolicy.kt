package io.github.heptagon196.fgaa

import io.github.fgaa.host.ScriptStopReasons

/**
 * Pure JVM-testable visibility and window-event filtering policy for Android floating controls.
 * Ensures the floating button is only shown while FGO (or an explicit non-owner target package)
 * is in the foreground and the screen is interactive and unlocked.
 */
internal object OverlayVisibilityPolicy {
    const val OWNER_PACKAGE: String = "io.github.heptagon196.fgaa"

    // WindowConfiguration constants (android.app.WindowConfiguration):
    // 2 = WINDOWING_MODE_PINNED (Picture-in-Picture), 5 = WINDOWING_MODE_FREEFORM (MIUI/HyperOS floating window)
    private const val WINDOWING_MODE_PINNED = 2
    private const val WINDOWING_MODE_FREEFORM = 5

    // ActivityType constants (android.app.WindowConfiguration):
    // 1 = STANDARD, 2 = HOME, 3 = RECENTS, 4 = ASSISTANT
    internal const val ACTIVITY_TYPE_STANDARD = 1
    internal const val ACTIVITY_TYPE_HOME = 2
    internal const val ACTIVITY_TYPE_RECENTS = 3
    internal const val ACTIVITY_TYPE_ASSISTANT = 4

    // AccessibilityEvent content change type masks (android.view.accessibility.AccessibilityEvent):
    internal const val CONTENT_CHANGE_TYPE_SUBTREE = 1 shl 0
    internal const val CONTENT_CHANGE_TYPE_TEXT = 1 shl 1
    internal const val CONTENT_CHANGE_TYPE_CONTENT_DESCRIPTION = 1 shl 2
    internal const val CONTENT_CHANGE_TYPE_PANE_TITLE = 1 shl 3
    internal const val CONTENT_CHANGE_TYPE_PANE_APPEARED = 1 shl 4
    internal const val CONTENT_CHANGE_TYPE_PANE_DISAPPEARED = 1 shl 5

    // AccessibilityWindowInfo type constants (android.view.accessibility.AccessibilityWindowInfo):
    internal const val A11Y_WINDOW_TYPE_APPLICATION = 1
    internal const val A11Y_WINDOW_TYPE_INPUT_METHOD = 2
    internal const val A11Y_WINDOW_TYPE_SYSTEM = 3
    internal const val A11Y_WINDOW_TYPE_ACCESSIBILITY_OVERLAY = 4
    internal const val A11Y_WINDOW_TYPE_SPLIT_SCREEN_DIVIDER = 5

    /**
     * System UI and OEM Game Booster / Game Space / Floating Sidebar packages whose transient
     * non-Activity overlay windows commonly appear on top of FGO right after game launch or
     * swipe transitions and must not hide FGAA's floating button.
     */
    private val TRANSIENT_SYSTEM_OR_GAME_OVERLAY_PACKAGES: Set<String> = setOf(
        "android",
        "com.android.systemui",
        "miui.systemui.plugin",
        "com.xiaomi.barrage",
        "com.xiaomi.mirror",
        "com.miui.miwallpaper",
        "com.miui.screenshot",
        "com.miui.notification",
        "com.miui.securitycenter",
        "com.miui.securityadd",
        "com.xiaomi.joyose",
        "com.miui.touchassistant",
        "com.miui.freeform",
        "com.oplus.games",
        "com.coloros.gamespace",
        "com.heytap.games",
        "com.vivo.game",
        "com.vivo.upslide",
        "com.huawei.gameassistant",
        "com.hihonor.gameassistant",
        "com.samsung.android.game.gametools",
        "com.flyme.gamecenter",
        "com.nubia.gamelauncher",
        "com.asus.gamewidget",
    )

    private val TRANSIENT_OVERLAY_CLASS_KEYWORDS = listOf(
        "antimistaketouch",
        "gesturestub",
        "secondaryhomehandle",
        "floatassistant",
        "dynamicisland",
        "shelldroptarget",
        "launcheroverlaywindow",
        "barrage",
    )

    private val SYSTEMUI_BLOCKING_CLASS_KEYWORDS = listOf(
        "keyguard",
        "bouncer",
        "recents",
    )

    private val IME_PACKAGE_SEGMENT_REGEX = Regex("(^|[._-])ime([._-]|$)", RegexOption.IGNORE_CASE)
    private val IME_CLASS_SEGMENT_REGEX = Regex("(^|[._$])ime([._$]|$)", RegexOption.IGNORE_CASE)
    private val IME_CLASS_CAMEL_REGEX = Regex("(^|[^A-Z])Ime([A-Z0-9_$]|$)")

    private val FALLBACK_PACKAGE_SERVER_MAP: Map<String, String> = mapOf(
        "com.bilibili.fatego" to "Cn",
        "com.bilibili.fatego.sharejoy" to "Cn",
        "com.bilibili.fgo.mi" to "Cn",
        "com.bilibili.fgo.uc" to "Cn",
        "com.bilibili.fgo.vivo" to "Cn",
        "com.bilibili.fgo.m4399" to "Cn",
        "com.tencent.tmgp.fgo" to "Cn",
        "com.bilibili.uo.fatego" to "Cn",
        "com.aniplex.fategrandorder" to "Jp",
        "io.rayshift.betterfgo" to "Jp BFGO",
        "com.aniplex.fategrandorder.en" to "En",
        "io.rayshift.betterfgo.en" to "En BFGO",
        "com.komoe.fgomycard" to "Tw",
        "com.xiaomeng.fategrandorder" to "Tw",
        "com.netmarble.fgok" to "Kr",
    )

    val PACKAGE_TO_SERVER: Map<String, String> = buildMap {
        putAll(FALLBACK_PACKAGE_SERVER_MAP)
        io.github.fate_grand_automata.scripts.enums.GameServers.packageNames.forEach { (pkg, server) ->
            put(pkg, server.serialize())
        }
    }

    val KNOWN_FGO_PACKAGES: Set<String> = PACKAGE_TO_SERVER.keys

    /** Result of resolving which FGA server the overlay launcher should default to. */
    data class ResolvedOverlayServer(
        val server: String,
        val autoDetected: Boolean,
    )

    /** Pure JVM-testable mapping from an Android FGO package name to an FGA server key. */
    fun inferServerFromPackage(packageName: String?): String? {
        val pkg = packageName?.trim().orEmpty()
        if (pkg.isEmpty()) return null
        return PACKAGE_TO_SERVER[pkg]
    }

    /**
     * Resolves the effective server for the overlay launcher in priority order:
     * foreground FGO package -> catalog activeServer -> saved overlay preference -> default ("Cn").
     */
    fun resolveOverlayServer(
        foregroundPackage: String?,
        activeServer: String?,
        savedServer: String?,
        supportedServers: Collection<String> = listOf("Cn", "Tw", "Jp", "Jp BFGO", "En", "En BFGO", "Kr"),
    ): ResolvedOverlayServer {
        val inferred = inferServerFromPackage(foregroundPackage)
        if (inferred != null && inferred in supportedServers) {
            return ResolvedOverlayServer(server = inferred, autoDetected = true)
        }
        val active = activeServer?.trim().orEmpty()
        if (active.isNotEmpty() && active in supportedServers) {
            return ResolvedOverlayServer(server = active, autoDetected = false)
        }
        val saved = savedServer?.trim().orEmpty()
        if (saved.isNotEmpty() && saved in supportedServers) {
            return ResolvedOverlayServer(server = saved, autoDetected = false)
        }
        return ResolvedOverlayServer(server = "Cn", autoDetected = false)
    }

    fun isFgoPackage(packageName: String?, targetPackage: String = ""): Boolean {
        val pkg = packageName?.trim().orEmpty()
        if (pkg.isEmpty()) return false
        if (pkg in KNOWN_FGO_PACKAGES) return true
        val target = targetPackage.trim()
        return target.isNotEmpty() && target != OWNER_PACKAGE && pkg == target
    }

    fun shouldShowOverlay(
        foregroundPackage: String?,
        screenInteractive: Boolean,
        screenLocked: Boolean,
        inputHidden: Boolean,
        barrierHidden: Boolean,
        bridgeOverlayHidden: Boolean,
        targetPackage: String = "",
    ): Boolean =
        screenInteractive &&
            !screenLocked &&
            !inputHidden &&
            !barrierHidden &&
            !bridgeOverlayHidden &&
            isFgoPackage(foregroundPackage, targetPackage)

    /**
     * Filters transient Accessibility `TYPE_WINDOW_STATE_CHANGED` events so closing an overlay
     * dialog, IME, Toast, or volume panel does not leave the floating button hidden over FGO.
     *
     * Never ignores FGAA Activities (e.g. `MainActivity`), FGO, launchers, or other apps.
     */
    fun shouldIgnoreAccessibilityWindowEvent(
        ownerPackage: String,
        packageName: String?,
        className: String?,
        isFullScreen: Boolean = true,
        isKnownActivity: Boolean? = null,
        contentChangeTypes: Int = 0,
    ): Boolean {
        val pkg = packageName?.trim().orEmpty()
        if (pkg.isEmpty()) return true
        val cls = className?.trim().orEmpty()
        val lowerPkg = pkg.lowercase()
        val lowerCls = cls.lowercase()

        // A disappearing pane/window (commonly fired by the outgoing Launcher or previous app
        // 300-700ms AFTER FGO resumed and gained focus) is never the new foreground app.
        if ((contentChangeTypes and CONTENT_CHANGE_TYPE_PANE_DISAPPEARED) != 0) {
            return true
        }
        // Pure in-place pane title/text/description/subtree updates without pane appearance are
        // content mutations on an existing view, not a foreground window switch.
        val nonFocusContentMask = CONTENT_CHANGE_TYPE_SUBTREE or
            CONTENT_CHANGE_TYPE_TEXT or
            CONTENT_CHANGE_TYPE_CONTENT_DESCRIPTION or
            CONTENT_CHANGE_TYPE_PANE_TITLE
        if ((contentChangeTypes and nonFocusContentMask) != 0 &&
            (contentChangeTypes and CONTENT_CHANGE_TYPE_PANE_APPEARED) == 0
        ) {
            return true
        }

        // Ignore transient Toast and VolumeDialog overlays across all packages.
        if (lowerCls.contains("toast") || lowerCls.contains("volumedialog")) {
            return true
        }

        // Ignore input methods (IME) by package or class name without false positives like "time"/"anime".
        if (lowerPkg.contains("inputmethod") ||
            lowerCls.contains("inputmethod") ||
            lowerCls.contains("softinput") ||
            IME_PACKAGE_SEGMENT_REGEX.containsMatchIn(pkg) ||
            IME_CLASS_SEGMENT_REGEX.containsMatchIn(cls) ||
            IME_CLASS_CAMEL_REGEX.containsMatchIn(cls)
        ) {
            return true
        }

        // For our own app: NEVER ignore Activities (e.g. MainActivity) so returning to FGAA hides the button,
        // but DO ignore ALL non-Activity windows (our floating pill, OverlayDialog, popups, and R8-obfuscated
        // dialog classes in Release builds!).
        if (pkg == ownerPackage) {
            if (isKnownActivity == true) return false
            return !lowerCls.contains("activity")
        }

        // Ignore transient SystemUI / Android framework windows (status bar, nav bar, gesture pill,
        // heads-up notifications, immersive hints, Dynamic Island) while still letting lockscreen
        // keyguard / recents / explicit Activities hide the floating button.
        if (lowerPkg == "com.android.systemui" || lowerPkg == "android") {
            if (isKnownActivity == true || lowerCls.contains("activity")) return false
            if (SYSTEMUI_BLOCKING_CLASS_KEYWORDS.any { lowerCls.contains(it) }) return false
            return true
        }

        // Ignore non-Activity OEM Game Turbo / Game Space / Dynamic Island / Barrage / floating dock
        // overlays that fire right after FGO launches, while still hiding on full Activity UIs.
        if (lowerPkg in TRANSIENT_SYSTEM_OR_GAME_OVERLAY_PACKAGES &&
            isKnownActivity != true &&
            !lowerCls.contains("activity")
        ) {
            return true
        }

        // Ignore known OEM transient overlay view classes on any package (e.g. com.miui.home's
        // AntiMistakeTouchView / GestureStubLeft / GestureStubRight / LauncherOverlayWindow).
        if (isKnownActivity != true &&
            !lowerCls.contains("activity") &&
            TRANSIENT_OVERLAY_CLASS_KEYWORDS.any { lowerCls.contains(it) }
        ) {
            return true
        }

        // Universal guard: ignore non-fullscreen, non-Activity overlay windows from third-party or
        // launcher packages (e.g. 1x1 accessibility helper windows like GKD, floating FPS monitors,
        // HyperOS AntiMistakeTouchView reported as FrameLayout) while still tracking freeform/split
        // Activities, Home Launcher, Recents, Lockscreen, and system permission dialogs.
        if (!isFullScreen && !isFgoPackage(pkg)) {
            if (isKnownActivity == true ||
                lowerCls.contains("activity") ||
                lowerCls.endsWith(".launcher") ||
                SYSTEMUI_BLOCKING_CLASS_KEYWORDS.any { lowerCls.contains(it) } ||
                lowerPkg.contains("permissioncontroller") ||
                lowerPkg.contains("packageinstaller")
            ) {
                return false
            }
            return true
        }

        return false
    }

    internal fun isTransientOverlayPackage(packageName: String): Boolean {
        val lower = packageName.trim().lowercase()
        if (lower.isEmpty()) return true
        if (lower in TRANSIENT_SYSTEM_OR_GAME_OVERLAY_PACKAGES) return true
        return lower.contains("inputmethod") || IME_PACKAGE_SEGMENT_REGEX.containsMatchIn(packageName)
    }

    /**
     * Pure JVM-testable snapshot of an interactive [android.view.accessibility.AccessibilityWindowInfo]
     * used to authoritatively identify the foreground application on Display 0 without being fooled
     * by delayed/outgoing `TYPE_WINDOW_STATE_CHANGED` events after switching from Home or other apps.
     */
    internal data class ObservedA11yWindow @JvmOverloads constructor(
        val id: Int,
        val type: Int,
        val displayId: Int = 0,
        val layer: Int = 0,
        val isFocused: Boolean = false,
        val isActive: Boolean = false,
        val isInPictureInPicture: Boolean = false,
        val packageName: String? = null,
        val title: String? = null,
        val widthPx: Int = 0,
        val heightPx: Int = 0,
        val leftPx: Int = 0,
        val topPx: Int = 0,
    )

    internal data class ResolvedA11yForeground(
        val activeWindowId: Int?,
        val packageName: String?,
        val isAuthoritative: Boolean,
    )

    // The pill and its self-tap guard both use absolute display pixels. Bind only to an
    // unscaled full-display game so that window-local and display coordinates coincide.
    fun attachmentWindowId(
        sdk: Int,
        window: ObservedA11yWindow?,
        confirmedPackage: String,
        screenWidth: Int,
        screenHeight: Int,
    ): Int? = window?.takeIf {
        sdk >= 34 && isFgoPackage(confirmedPackage) && it.id >= 0 &&
            (it.packageName == null || it.packageName == confirmedPackage) &&
            it.displayId == 0 && it.type == A11Y_WINDOW_TYPE_APPLICATION && !it.isInPictureInPicture &&
            it.leftPx == 0 && it.topPx == 0 && it.widthPx > 0 && it.heightPx > 0 &&
            it.widthPx == screenWidth && it.heightPx == screenHeight
    }?.id

    /**
     * Selects the authoritative foreground window on Display 0 from Accessibility interactive windows.
     *
     * - Ignores non-display-0 windows, PiP windows, IME, Accessibility overlays (including FGAA's own
     *   floating pill and workbench dialog), and non-blocking system bars/panels.
     * - Prioritizes blocking focused SystemUI windows (Recents/Keyguard/Bouncer), then focused+active
     *   non-transient application windows, then focused, then active, then the frontmost
     *   visible application window (so opening FGAA's focusable `TYPE_ACCESSIBILITY_OVERLAY` workbench
     *   dialog over FGO keeps FGO selected as the underlying application!).
     */
    fun selectDefaultDisplayA11yForeground(
        windows: List<ObservedA11yWindow>,
        windowPackages: Map<Int, String> = emptyMap(),
    ): ResolvedA11yForeground {
        if (windows.isEmpty()) {
            return ResolvedA11yForeground(activeWindowId = null, packageName = null, isAuthoritative = false)
        }
        val display0 = windows.filter { it.displayId == 0 }
        if (display0.isEmpty()) {
            return ResolvedA11yForeground(activeWindowId = null, packageName = null, isAuthoritative = false)
        }

        fun resolvedPackage(w: ObservedA11yWindow): String =
            w.packageName?.trim()?.takeIf { it.isNotEmpty() }
                ?: windowPackages[w.id]?.trim().orEmpty()

        // If a blocking SystemUI window (Recents / Keyguard / Bouncer) holds focus, report it immediately.
        val blockingSystem = display0.firstOrNull { w ->
            if (w.type != A11Y_WINDOW_TYPE_SYSTEM || !w.isFocused) return@firstOrNull false
            val lowerTitle = w.title?.trim()?.lowercase().orEmpty()
            val lowerPkg = resolvedPackage(w).lowercase()
            SYSTEMUI_BLOCKING_CLASS_KEYWORDS.any { kw -> lowerTitle.contains(kw) || lowerPkg.contains(kw) }
        }
        if (blockingSystem != null) {
            val pkg = resolvedPackage(blockingSystem).ifEmpty { "com.android.systemui" }
            return ResolvedA11yForeground(
                activeWindowId = blockingSystem.id,
                packageName = pkg,
                isAuthoritative = true,
            )
        }

        val allAppWindows = display0.filter {
            it.type == A11Y_WINDOW_TYPE_APPLICATION && !it.isInPictureInPicture
        }
        if (allAppWindows.isEmpty()) {
            return ResolvedA11yForeground(activeWindowId = null, packageName = null, isAuthoritative = false)
        }

        // During rotation the focused window can have empty bounds for a frame. An outgoing
        // launcher can still be active (last touch) and have a higher layer than the focused app.
        val nonTransientApps = allAppWindows.filterNot { w ->
            val pkg = resolvedPackage(w)
            pkg.isNotEmpty() && isTransientOverlayPackage(pkg)
        }
        val pool = nonTransientApps.ifEmpty { allAppWindows }

        val chosen = pool.filter { it.isFocused && it.isActive }.maxByOrNull { it.layer }
            ?: pool.filter { it.isFocused }.maxByOrNull { it.layer }
            ?: pool.filter { it.isActive }.maxByOrNull { it.layer }
            ?: pool.filter { it.widthPx > 0 && it.heightPx > 0 }.maxByOrNull { it.layer }
            ?: pool.maxByOrNull { it.layer }
            ?: pool.first()

        val chosenPkg = resolvedPackage(chosen).takeIf { it.isNotEmpty() }
        return ResolvedA11yForeground(
            activeWindowId = chosen.id,
            packageName = chosenPkg,
            isAuthoritative = true,
        )
    }

    private fun packageOf(task: ObservedTask): String =
        (task.topPackage?.takeIf { it.isNotBlank() } ?: task.basePackage.orEmpty()).trim()

    /**
     * Picks the top foreground package on `Display.DEFAULT_DISPLAY` (displayId = 0) from running tasks
     * and an optional authoritative [focusedTask] from `IActivityTaskManager.getFocusedRootTaskInfo()`.
     *
     * Handles OEM ROM quirks (HyperOS / ColorOS / OriginOS / OneUI) cleanly:
     * - Ignores non-display-0 tasks, empty tasks, PiP (2), and freeform mini-windows (5).
     * - Trusts a non-freeform, non-PiP [focusedTask] on display 0 unless it is a transient
     *   Game Booster / SystemUI overlay sitting above a positively visible fullscreen app.
     * - Among visible display-0 tasks, prioritizes `isFocused == true`, then positively visible
     *   (`isVisible == true`) standard app tasks over lingering visible HOME/RECENTS launcher tasks.
     * - Never skips HOME when `isVisible` is unknown (`null`) and no task is marked focused,
     *   preserving accurate hiding on the Home Screen.
     */
    fun selectDefaultDisplayForegroundPackage(
        tasks: List<ObservedTask>,
        focusedTask: ObservedTask? = null,
    ): String {
        val candidates = tasks.filter { task ->
            task.numActivities > 0 && packageOf(task).isNotEmpty()
        }
        val explicitDefault = candidates.filter { it.displayId == 0 }
        val pool = if (explicitDefault.isNotEmpty()) {
            explicitDefault
        } else {
            candidates.filter { it.displayId < 0 }
        }

        val nonOverlayPool = pool.filter {
            it.isVisible != false &&
                it.windowingMode != WINDOWING_MODE_PINNED && it.windowingMode != WINDOWING_MODE_FREEFORM
        }

        val positivelyVisibleApps = nonOverlayPool.filter {
            it.isVisible == true &&
                it.activityType != ACTIVITY_TYPE_HOME &&
                it.activityType != ACTIVITY_TYPE_RECENTS &&
                it.activityType != ACTIVITY_TYPE_ASSISTANT &&
                !isTransientOverlayPackage(packageOf(it))
        }

        // The running tasks query follows getFocusedRootTaskInfo. During a switch it can
        // already show that the former root is gone and a different app has gained focus.
        if (focusedTask != null && pool.any {
                it.isVisible == false && packageOf(it) == packageOf(focusedTask) && it.taskId == focusedTask.taskId
            }
        ) {
            nonOverlayPool.firstOrNull {
                it.isFocused == true && it.isVisible == true && !isTransientOverlayPackage(packageOf(it))
            }?.let { return packageOf(it) }
        }

        // 1. Authoritative focused root task from IActivityTaskManager (display 0, non-PiP/freeform).
        if (focusedTask != null &&
            focusedTask.displayId == 0 &&
            focusedTask.numActivities > 0 && focusedTask.isVisible != false &&
            focusedTask.isFocused != false &&
            focusedTask.windowingMode != WINDOWING_MODE_PINNED &&
            focusedTask.windowingMode != WINDOWING_MODE_FREEFORM
        ) {
            val focusedPkg = packageOf(focusedTask)
            if (focusedPkg.isNotEmpty()) {
                val transientOverlay = isTransientOverlayPackage(focusedPkg)
                if (!transientOverlay) {
                    return focusedPkg
                }
                if (positivelyVisibleApps.isNotEmpty()) {
                    return packageOf(positivelyVisibleApps.first())
                }
            }
        }

        if (nonOverlayPool.isEmpty()) return ""

        val effectivePool = nonOverlayPool.filterNot { isTransientOverlayPackage(packageOf(it)) }
            .ifEmpty { nonOverlayPool }

        // 2. Prefer explicitly focused task in running tasks (preferring non-HOME/RECENTS if multiple).
        val focusedPool = effectivePool.filter { it.isFocused == true }
        if (focusedPool.isNotEmpty()) {
            val nonHomeFocused = focusedPool.firstOrNull {
                it.activityType != ACTIVITY_TYPE_HOME && it.activityType != ACTIVITY_TYPE_RECENTS
            }
            return packageOf(nonHomeFocused ?: focusedPool.first())
        }

        // 3. When a standard app task is positively visible alongside a lingering visible Launcher/Recents task,
        // prefer the visible standard app task.
        if (positivelyVisibleApps.isNotEmpty()) {
            return packageOf(positivelyVisibleApps.first())
        }

        return packageOf(effectivePool.first())
    }
}

/** Both input modes keep the last confirmed game only through a bounded gap in evidence.
 * A real foreground change or a power/lock event bypasses this grace period. */
internal class OverlayForegroundGate {
    var confirmed = ""
        private set
    private var pendingSinceMs: Long? = null

    fun confirm(pkg: String): String {
        pendingSinceMs = null
        confirmed = pkg
        return pkg
    }

    fun pending(nowMs: Long, target: String = ""): String {
        if (!OverlayVisibilityPolicy.isFgoPackage(confirmed, target)) return confirm("")
        val since = pendingSinceMs ?: nowMs.also { pendingSinceMs = it }
        return if (nowMs - since >= 900L) confirm("") else confirmed
    }
}

/**
 * Pure JVM-testable Accessibility foreground state machine combining `TYPE_WINDOW_STATE_CHANGED`
 * events with authoritative Display-0 interactive windows (`AccessibilityService.getWindows()`).
 *
 * Prevents the classic Android/HyperOS flash-and-hide bug where switching from Home or another app
 * into FGO first delivers FGO's window event (showing the floating button) and 300-700ms later
 * delivers the outgoing Launcher/app's stopping/disappearing window event (which used to overwrite
 * `foregroundPackage` and immediately hide the floating button).
 */
internal class AccessibilityForegroundTracker(
    private val ownerPackage: String = OverlayVisibilityPolicy.OWNER_PACKAGE,
    private val maxCachedWindows: Int = 32,
    private val clockMs: () -> Long = { System.nanoTime() / 1_000_000L },
) {
    data class Decision(
        val shouldUpdate: Boolean,
        val resolvedPackage: String,
        val reason: String,
        val recheck: Boolean = false,
    )

    private val windowPackages = object : LinkedHashMap<Int, String>(maxCachedWindows, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<Int, String>?): Boolean =
            size > maxCachedWindows
    }
    private val gate = OverlayForegroundGate()
    val currentPackage: String get() = gate.confirmed
    var confirmedWindow: OverlayVisibilityPolicy.ObservedA11yWindow? = null
        private set
    private var lastEventMs = 0L

    fun reset() {
        windowPackages.clear()
        gate.confirm("")
        confirmedWindow = null
        lastEventMs = 0L
    }

    private fun commit(
        pkg: String,
        reason: String,
        recheck: Boolean = false,
        window: OverlayVisibilityPolicy.ObservedA11yWindow? = null,
    ): Decision {
        val changed = pkg != currentPackage
        if (changed || window != null) confirmedWindow = window
        gate.confirm(pkg)
        return Decision(changed, pkg, reason, recheck)
    }

    // Never let repeated outgoing events extend the grace period. Losing the foreground
    // indefinitely must eventually hide the controls even if no further events arrive.
    private fun uncertain(reason: String): Decision {
        if (!OverlayVisibilityPolicy.isFgoPackage(currentPackage)) {
            return Decision(false, currentPackage, reason, recheck = true)
        }
        if (gate.pending(clockMs()).isEmpty()) {
            confirmedWindow = null
            return Decision(true, "", "foreground_timeout")
        }
        return Decision(false, currentPackage, reason, recheck = true)
    }

    private fun isUnfocusedExit(
        resolved: OverlayVisibilityPolicy.ResolvedA11yForeground,
        windows: List<OverlayVisibilityPolicy.ObservedA11yWindow>,
    ): Boolean = OverlayVisibilityPolicy.isFgoPackage(currentPackage) &&
        resolved.packageName != currentPackage && windows.any {
            it.id == resolved.activeWindowId && !it.isFocused && !it.isActive
        }

    private fun seedWindowPackages(interactiveWindows: List<OverlayVisibilityPolicy.ObservedA11yWindow>?) {
        if (interactiveWindows.isNullOrEmpty()) return
        for (w in interactiveWindows) {
            if (w.displayId != 0 || w.type != OverlayVisibilityPolicy.A11Y_WINDOW_TYPE_APPLICATION) continue
            val pkg = w.packageName?.trim().orEmpty()
            if (w.id >= 0 && pkg.isNotEmpty()) {
                windowPackages[w.id] = pkg
            }
        }
    }

    fun onWindowStateChanged(
        eventPackage: String?,
        eventClass: String?,
        windowId: Int,
        isFullScreen: Boolean,
        isKnownActivity: Boolean?,
        contentChangeTypes: Int = 0,
        interactiveWindows: List<OverlayVisibilityPolicy.ObservedA11yWindow>? = null,
        eventTimeMs: Long = 0L,
    ): Decision {
        if (eventTimeMs in 1L until lastEventMs) return Decision(false, currentPackage, "stale_event", recheck = true)
        lastEventMs = maxOf(lastEventMs, eventTimeMs)
        seedWindowPackages(interactiveWindows)
        if (OverlayVisibilityPolicy.shouldIgnoreAccessibilityWindowEvent(
                ownerPackage = ownerPackage,
                packageName = eventPackage,
                className = eventClass,
                isFullScreen = isFullScreen,
                isKnownActivity = isKnownActivity,
                contentChangeTypes = contentChangeTypes,
            )
        ) {
            return Decision(shouldUpdate = false, resolvedPackage = currentPackage, reason = "ignored_event")
        }

        val pkg = eventPackage?.trim().orEmpty()
        val source = interactiveWindows?.firstOrNull { windowId >= 0 && it.id == windowId }
        if (source != null && (source.displayId != 0 || source.isInPictureInPicture)) {
            return Decision(false, currentPackage, "ignored_event")
        }
        val appEvent = source == null || source.type == OverlayVisibilityPolicy.A11Y_WINDOW_TYPE_APPLICATION
        // A delayed event must not poison a root-confirmed ID for the next null-root frame.
        if (appEvent && windowId >= 0 && pkg.isNotEmpty() && !windowPackages.containsKey(windowId)) {
            windowPackages[windowId] = pkg
        }

        if (!interactiveWindows.isNullOrEmpty()) {
            val resolved = OverlayVisibilityPolicy.selectDefaultDisplayA11yForeground(
                windows = interactiveWindows,
                windowPackages = windowPackages,
            )
            if (resolved.isAuthoritative) {
                if (isUnfocusedExit(resolved, interactiveWindows)) return uncertain("unfocused_exit")
                val activePkg = resolved.packageName
                if (!activePkg.isNullOrEmpty()) {
                    val reason = if (activePkg != pkg) "overridden_by_active_window" else "window_state_confirmed"
                    return commit(activePkg, reason, recheck = activePkg != pkg,
                        window = interactiveWindows.firstOrNull { it.id == resolved.activeWindowId })
                }
                val activeId = resolved.activeWindowId
                if (windowId >= 0 && activeId != null) {
                    if (windowId == activeId) {
                        windowPackages[windowId] = pkg
                        return commit(pkg, "window_id_matched", window = source)
                    }
                    // Event came from a non-active window (e.g. outgoing app stopping) while a different
                    // application window is currently active on Display 0 -> refuse to overwrite!
                    return uncertain("window_id_mismatch")
                }
            }
        }

        if (!appEvent || (OverlayVisibilityPolicy.isFgoPackage(currentPackage) && pkg != currentPackage)) {
            return uncertain("unconfirmed_exit")
        }
        return commit(pkg, "event_fallback", recheck = true)
    }

    fun onWindowsChanged(
        interactiveWindows: List<OverlayVisibilityPolicy.ObservedA11yWindow>,
    ): Decision {
        seedWindowPackages(interactiveWindows)
        val resolved = OverlayVisibilityPolicy.selectDefaultDisplayA11yForeground(
            windows = interactiveWindows,
            windowPackages = windowPackages,
        )
        if (!resolved.isAuthoritative) {
            return uncertain("no_authoritative_window")
        }
        if (isUnfocusedExit(resolved, interactiveWindows)) return uncertain("unfocused_exit")
        val activePkg = resolved.packageName?.trim().orEmpty()
        if (activePkg.isEmpty()) {
            return uncertain("active_window_pkg_unknown")
        }
        return commit(activePkg, "windows_changed",
            window = interactiveWindows.firstOrNull { it.id == resolved.activeWindowId })
    }
}

/** Shared by Binder pushes and frame/status replies under the capture lock. Only the overlay
 * may retain a game through a momentary empty task query. Input guards use the raw sample. */
internal class ShizukuForegroundTracker {
    private var latestNs = -1L
    private val gate = OverlayForegroundGate()

    fun observe(
        observedAtNs: Long,
        pkg: String,
        interactive: Boolean,
        locked: Boolean,
        target: String,
    ): String? {
        if (observedAtNs < latestNs) return null
        latestNs = observedAtNs
        return when {
            !interactive || locked -> gate.confirm("")
            pkg.isEmpty() -> gate.pending(observedAtNs / 1_000_000L, target)
            else -> gate.confirm(pkg)
        }
    }
}

/** Classification of page auto-detection certainty so UI never misleads users (Astra P1 #11). */
internal enum class OverlayDetectionOrigin {
    NONE,
    EXPLICIT_MODE,
    FALLBACK_BATTLE,
    UNSUPPORTED_MODE,
    TIMED_OUT,
    FAILED,
    CANCELLED,
}

/** Orientation-partitioned resting position policy for floating controls (Astra P2 #20). */
internal object OverlayPositionPolicy {
    fun orientationSuffix(widthPx: Int, heightPx: Int): String =
        if (widthPx > heightPx) "land" else "port"

    fun keyX(widthPx: Int, heightPx: Int): String = "x_${orientationSuffix(widthPx, heightPx)}"
    fun keyY(widthPx: Int, heightPx: Int): String = "y_${orientationSuffix(widthPx, heightPx)}"

    fun clampX(savedRestingX: Int, viewWidth: Int, screenWidth: Int): Int =
        savedRestingX.coerceIn(0, (screenWidth - viewWidth).coerceAtLeast(0))

    fun clampY(savedRestingY: Int, viewHeight: Int, screenHeight: Int): Int =
        savedRestingY.coerceIn(0, (screenHeight - viewHeight).coerceAtLeast(0))
}

/**
 * Pure JVM-testable interaction & layout helpers for the Android floating launcher and pill.
 */
internal object OverlayLauncherPolicy {
    const val TAB_CURRENT_PAGE = "currentPage"
    const val TAB_PRESETS = "presets"

    private val SPECIFIC_UTILITY_MODES = setOf(
        "FP",
        "Lottery",
        "PresentBox",
        "CEBomb",
        "ServantLevel",
        "SupportImageMaker",
    )

    /**
     * Resolves initial launcher tab index (0 = currentPage, 1 = presets).
     * Remembers last-used tab while defaulting to currentPage when presets are empty.
     */
    fun resolveInitialTab(lastTab: String?, canDetect: Boolean, presetCount: Int): Int {
        if (presetCount <= 0) return 0
        if (!canDetect) return 1
        return if (lastTab == TAB_PRESETS) 1 else 0
    }

    /** Pre-selects the most recently launched preset ID when still present; otherwise index 0. */
    fun selectInitialPresetIndex(presetIds: List<String>, lastPresetId: String?): Int {
        if (presetIds.isEmpty()) return -1
        if (lastPresetId.isNullOrBlank()) return 0
        val idx = presetIds.indexOf(lastPresetId)
        return if (idx >= 0) idx else 0
    }

    /** Pins the most recently launched battle config to index 0 while preserving remaining order. */
    fun <T> orderBattleConfigsWithRecentFirst(
        items: List<T>,
        lastConfigId: String?,
        idOf: (T) -> String,
    ): List<T> {
        if (items.size <= 1 || lastConfigId.isNullOrBlank()) return items
        val idx = items.indexOfFirst { idOf(it) == lastConfigId }
        if (idx <= 0) return items
        return buildList(items.size) {
            add(items[idx])
            for (i in items.indices) {
                if (i != idx) add(items[i])
            }
        }
    }

    /**
     * When page detection recognizes a mode with exactly 1 matching template for the active server,
     * skip the redundant 1-item config picker sheet and open its Options Sheet directly.
     */
    fun shouldSkipSingleMatchPicker(detectedMode: String?, matchingCount: Int): Boolean =
        !detectedMode.isNullOrBlank() && matchingCount == 1

    /**
     * Returns true ONLY for abnormal/error/attention stop outcomes using the authoritative
     * engine host whitelist (`io.github.fgaa.host.ScriptStopReasons`, Astra P2 #23).
     */
    fun isAbnormalStopReason(reason: String?, status: String? = null): Boolean {
        val normalizedReason = reason?.trim().orEmpty()
        val normalizedStatus = status?.trim().orEmpty()
        if (normalizedReason.isEmpty() && normalizedStatus.isEmpty()) return false
        return !ScriptStopReasons.isNormalStopReason(normalizedReason, normalizedStatus.ifEmpty { null })
    }

    /**
     * Computes visual window X while preserving the user's resting X preference.
     * Expanding the paused capsule near the right edge clamps visually on-screen without
     * mutating [savedRestingX], so collapsing back snaps cleanly to the user's resting edge.
     */
    fun computeOverlayAnchorX(savedRestingX: Int, viewWidth: Int, screenWidth: Int): Int =
        OverlayPositionPolicy.clampX(savedRestingX, viewWidth, screenWidth)

    data class AutoDetectWorkbenchSelection(
        val tabIndex: Int,
        val selectedTemplateId: String?,
        val selectedPresetIndex: Int,
        val detectedMode: String?,
        val detectionOrigin: OverlayDetectionOrigin = OverlayDetectionOrigin.NONE,
        val unsupportedMode: String? = null,
    )

    /**
     * Resolves initial workbench tab + item selection after auto-detect finishes (Astra P1 #11).
     *
     * CRITICAL SAFETY GUARANTEES:
     * - NEVER silently falls back to FP or another utility template when Battle configs are empty!
     * - NEVER silently falls back to another template when an unsupported mode (e.g. `Skill`) or
     *   missing utility template is detected!
     * - Distinguishes explicit utility recognition (`EXPLICIT_MODE`), Battle fallback suggestion
     *   (`FALLBACK_BATTLE`), unsupported mode (`UNSUPPORTED_MODE`), and timeout/failure.
     */
    fun resolveAutoDetectWorkbenchSelection(
        detectedMode: String?,
        lastTab: String?,
        canDetect: Boolean,
        orderedTemplates: List<Pair<String, String>>,
        presetIds: List<String>,
        lastPresetId: String?,
        detectionOriginHint: OverlayDetectionOrigin? = null,
    ): AutoDetectWorkbenchSelection {
        val presetIndex = selectInitialPresetIndex(presetIds, lastPresetId)
        val normalizedDetected = detectedMode?.trim()?.takeIf { it.isNotEmpty() }
        // STRICT: default Battle template ONLY — never `?: orderedTemplates.firstOrNull()`!
        val defaultBattleTemplateId = orderedTemplates.firstOrNull { it.second == "Battle" }?.first

        if (normalizedDetected != null) {
            when {
                normalizedDetected in SPECIFIC_UTILITY_MODES -> {
                    val matched = orderedTemplates.firstOrNull { it.second == normalizedDetected }?.first
                    return if (matched != null) {
                        AutoDetectWorkbenchSelection(
                            tabIndex = 0,
                            selectedTemplateId = matched,
                            selectedPresetIndex = presetIndex,
                            detectedMode = normalizedDetected,
                            detectionOrigin = OverlayDetectionOrigin.EXPLICIT_MODE,
                        )
                    } else {
                        // Missing utility template -> explicit unsupported state, Start disabled!
                        AutoDetectWorkbenchSelection(
                            tabIndex = 0,
                            selectedTemplateId = null,
                            selectedPresetIndex = presetIndex,
                            detectedMode = normalizedDetected,
                            detectionOrigin = OverlayDetectionOrigin.UNSUPPORTED_MODE,
                            unsupportedMode = normalizedDetected,
                        )
                    }
                }
                normalizedDetected == "Battle" -> {
                    val tabIndex = resolveInitialTab(lastTab, canDetect, presetIds.size)
                    return AutoDetectWorkbenchSelection(
                        tabIndex = tabIndex,
                        selectedTemplateId = defaultBattleTemplateId,
                        selectedPresetIndex = presetIndex,
                        detectedMode = "Battle",
                        detectionOrigin = detectionOriginHint ?: OverlayDetectionOrigin.FALLBACK_BATTLE,
                    )
                }
                else -> {
                    // Unsupported mode returned by upstream AutoDetect (e.g. `Skill`): do NOT silently select FP or Battle!
                    return AutoDetectWorkbenchSelection(
                        tabIndex = 0,
                        selectedTemplateId = null,
                        selectedPresetIndex = presetIndex,
                        detectedMode = normalizedDetected,
                        detectionOrigin = OverlayDetectionOrigin.UNSUPPORTED_MODE,
                        unsupportedMode = normalizedDetected,
                    )
                }
            }
        }

        val tabIndex = resolveInitialTab(lastTab, canDetect, presetIds.size)
        return AutoDetectWorkbenchSelection(
            tabIndex = tabIndex,
            selectedTemplateId = defaultBattleTemplateId,
            selectedPresetIndex = presetIndex,
            detectedMode = null,
            detectionOrigin = detectionOriginHint ?: OverlayDetectionOrigin.NONE,
        )
    }
}
