package io.github.heptagon196.fgaa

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

    private val OWNER_OVERLAY_CLASS_KEYWORDS = listOf(
        "dialog",
        "alert",
        "popup",
        "linearlayout",
        "framelayout",
        "relativelayout",
        "constraintlayout",
        "viewgroup",
        "dropdown",
        "listview",
        "overlay",
        "toast",
    )

    private val IME_PACKAGE_SEGMENT_REGEX = Regex("(^|[._-])ime([._-]|$)", RegexOption.IGNORE_CASE)
    private val IME_CLASS_SEGMENT_REGEX = Regex("(^|[._$])ime([._$]|$)", RegexOption.IGNORE_CASE)
    private val IME_CLASS_CAMEL_REGEX = Regex("(^|[^A-Z])Ime([A-Z0-9_$]|$)")

    val KNOWN_FGO_PACKAGES: Set<String> = buildSet {
        addAll(io.github.fate_grand_automata.scripts.enums.GameServers.packageNames.keys)
        addAll(
            listOf(
                "com.bilibili.fatego",
                "com.bilibili.fatego.sharejoy",
                "com.bilibili.fgo.mi",
                "com.bilibili.fgo.uc",
                "com.bilibili.fgo.vivo",
                "com.bilibili.fgo.m4399",
                "com.tencent.tmgp.fgo",
                "com.bilibili.uo.fatego",
                "com.aniplex.fategrandorder",
                "io.rayshift.betterfgo",
                "com.aniplex.fategrandorder.en",
                "io.rayshift.betterfgo.en",
                "com.komoe.fgomycard",
                "com.xiaomeng.fategrandorder",
                "com.netmarble.fgok",
            ),
        )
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
    ): Boolean {
        val pkg = packageName?.trim().orEmpty()
        if (pkg.isEmpty()) return true
        val cls = className?.trim().orEmpty()
        val lowerPkg = pkg.lowercase()
        val lowerCls = cls.lowercase()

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
        // but DO ignore our own floating overlays/dialogs/popups shown on top of FGO.
        if (pkg == ownerPackage) {
            if (lowerCls.contains("activity")) return false
            if (OWNER_OVERLAY_CLASS_KEYWORDS.any { lowerCls.contains(it) }) return true
        }

        return false
    }

    /**
     * Picks the top foreground package on `Display.DEFAULT_DISPLAY` (displayId = 0) from running tasks.
     * Filters out empty tasks, prefers explicit default-display visible tasks, and skips PiP/freeform
     * mini-windows when a fullscreen/split task is visible underneath.
     */
    fun selectDefaultDisplayForegroundPackage(tasks: List<ObservedTask>): String {
        val candidates = tasks.filter { task ->
            task.numActivities > 0 &&
                (!task.topPackage.isNullOrBlank() || !task.basePackage.isNullOrBlank())
        }
        val explicitDefault = candidates.filter { it.displayId == 0 }
        val pool = if (explicitDefault.isNotEmpty()) {
            explicitDefault
        } else {
            candidates.filter { it.displayId < 0 }
        }
        if (pool.isEmpty()) return ""

        val visiblePool = pool.filter { it.isVisible != false }.ifEmpty { pool }
        val preferred = visiblePool.firstOrNull {
            it.windowingMode != WINDOWING_MODE_PINNED && it.windowingMode != WINDOWING_MODE_FREEFORM
        } ?: visiblePool.first()

        return (preferred.topPackage?.takeIf { it.isNotBlank() } ?: preferred.basePackage.orEmpty()).trim()
    }
}
