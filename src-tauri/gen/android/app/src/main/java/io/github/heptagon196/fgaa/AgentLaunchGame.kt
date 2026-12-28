package io.github.heptagon196.fgaa

import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.hardware.display.DisplayManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.DisplayMetrics
import android.view.Display
import io.github.fate_grand_automata.scripts.enums.GameServers
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.math.floor
import kotlin.math.sqrt
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import rikka.shizuku.Shizuku

internal data class AgentLaunchGameRequest(
    val requestedMode: String,
    val requestedBackend: String = AgentLaunchGameOrchestrator.BACKEND_AUTO,
    val server: String?,
    val packageName: String?,
    val forceRecreate: Boolean = false,
)

internal sealed class AgentLaunchGameParseResult {
    data class Valid(val request: AgentLaunchGameRequest) : AgentLaunchGameParseResult()
    data class Invalid(
        val code: String,
        val message: String,
        val requestedMode: String,
    ) : AgentLaunchGameParseResult()
}

internal data class LaunchShizukuStatus(
    val available: Boolean,
    val supported: Boolean,
    val granted: Boolean,
) {
    val ready: Boolean get() = available && supported && granted
}

internal data class LaunchDisplayMetrics(
    val width: Int,
    val height: Int,
    val densityDpi: Int,
)

internal data class LaunchVirtualSessionState(
    val connection: String,
    val displayId: Int = -1,
    val generation: Long = 0L,
    val width: Int = 0,
    val height: Int = 0,
    val frames: Long = 0L,
    val gamePackage: String = "",
    val gameTaskState: String = "",
    val inputFaulted: Boolean = false,
    val error: String = "",
)

internal data class LaunchVirtualCaptureState(
    val active: Boolean,
    val draining: Boolean = false,
    val session: Int = -1,
    val displayId: Int = -1,
    val generation: Long = 0L,
    val width: Int = 0,
    val height: Int = 0,
    val awaitingFreshFrame: Boolean = false,
    val gamePackage: String = "",
    val gameTaskState: String = "",
    val inputFaulted: Boolean = false,
    val error: String = "",
)

internal data class LaunchLocalShizukuState(
    val active: Boolean,
    val draining: Boolean = false,
    val session: Int = -1,
    val width: Int = 0,
    val height: Int = 0,
    val overlayGranted: Boolean = false,
    val foregroundPackage: String = "",
    val error: String = "",
)

internal data class LaunchLocalAccessibilityState(
    val accessibilityReady: Boolean,
    val captureReady: Boolean,
    val captureActiveOrRequested: Boolean = captureReady,
    val session: Int = -1,
    val width: Int = 0,
    val height: Int = 0,
    val foregroundPackage: String = "",
    val fault: String = "",
)

internal data class AgentLaunchGameResponse(
    val ok: Boolean,
    val accepted: Boolean,
    val code: String,
    val message: String,
    val requestedMode: String,
    val effectiveMode: String? = null,
    val backend: String? = null,
    val reused: Boolean = false,
    val overlayShown: Boolean = false,
    val packageName: String? = null,
    val server: String? = null,
    val displayId: Int? = null,
    val captureSession: Int? = null,
    val width: Int? = null,
    val height: Int? = null,
    val missingPermissions: List<String> = emptyList(),
) {
    fun toJsonString(): String = buildJsonObject {
        put("ok", ok)
        put("accepted", accepted)
        put("code", code)
        put("message", message)
        put("requestedMode", requestedMode)
        effectiveMode?.let { put("effectiveMode", it) }
        backend?.let { put("backend", it) }
        put("reused", reused)
        put("overlayShown", overlayShown)
        packageName?.let { put("packageName", it) }
        server?.let { put("server", it) }
        displayId?.let { put("displayId", it) }
        captureSession?.let { put("captureSession", it) }
        width?.let { put("width", it) }
        height?.let { put("height", it) }
        putJsonArray("missingPermissions") {
            missingPermissions.forEach { add(JsonPrimitive(it)) }
        }
    }.toString()
}

internal interface AgentLaunchGameAdapter {
    fun androidSdkInt(): Int
    fun nowMonoMs(): Long
    fun sleepMs(durationMs: Long)

    fun isTaskRunning(): Boolean
    fun isPackageInstalled(packageName: String): Boolean
    fun installedFgoPackages(): List<String>
    fun savedOverlayServer(): String

    fun queryShizukuStatus(): LaunchShizukuStatus
    fun isOverlayPermissionGranted(): Boolean
    fun grantOverlayViaShizuku(): Boolean

    fun defaultDisplayLandscapeMetrics(): LaunchDisplayMetrics

    fun queryVirtualCaptureState(): LaunchVirtualCaptureState
    fun isVirtualSessionActive(): Boolean
    fun virtualConnect()
    fun queryVirtualSessionStatus(): LaunchVirtualSessionState
    fun virtualCreate(width: Int, height: Int, densityDpi: Int, compatibleOnly: Boolean): LaunchVirtualSessionState
    fun virtualLaunchGame(generation: Long, packageName: String): LaunchVirtualSessionState
    fun virtualCaptureStart(generation: Long): LaunchVirtualCaptureState
    fun virtualDisconnect()

    fun queryLocalShizukuState(): LaunchLocalShizukuState
    fun startLocalShizukuCapture(
        preferredTier: Int,
        foregroundAppGuardEnabled: Boolean,
        targetPackage: String,
    ): LaunchLocalShizukuState
    fun setLocalShizukuTargetPackage(targetPackage: String)
    fun stopLocalShizukuCapture()
    fun localShizukuLaunchGame(packageName: String)

    fun queryLocalAccessibilityState(): LaunchLocalAccessibilityState
    fun stopLocalCapture()

    fun updateLocalShizukuOverlayState(active: Boolean, overlayGranted: Boolean)
    fun updateLocalAccessibilityOverlayState(active: Boolean)
    fun refreshRunControls()

    fun startActivityLaunchGame(packageName: String)
}

internal object AgentLaunchGameParser {
    private val VALID_MODES = setOf(
        AgentLaunchGameOrchestrator.MODE_AUTO,
        AgentLaunchGameOrchestrator.MODE_VIRTUAL,
        AgentLaunchGameOrchestrator.MODE_OVERLAY,
        "floating",
    )

    private val VALID_BACKENDS = setOf(
        AgentLaunchGameOrchestrator.BACKEND_AUTO,
        AgentLaunchGameOrchestrator.BACKEND_VIRTUAL_SHIZUKU,
        AgentLaunchGameOrchestrator.BACKEND_LOCAL_SHIZUKU,
        AgentLaunchGameOrchestrator.BACKEND_LOCAL_ACCESSIBILITY,
    )

    fun parse(payload: String): AgentLaunchGameParseResult {
        val root = if (payload.isBlank()) {
            JsonObject(emptyMap())
        } else {
            try {
                Json.parseToJsonElement(payload) as? JsonObject
                    ?: return AgentLaunchGameParseResult.Invalid(
                        code = AgentLaunchGameOrchestrator.CODE_LAUNCH_FAILED,
                        message = "Launch-game payload must be a JSON object",
                        requestedMode = AgentLaunchGameOrchestrator.MODE_AUTO,
                    )
            } catch (error: Exception) {
                return AgentLaunchGameParseResult.Invalid(
                    code = AgentLaunchGameOrchestrator.CODE_LAUNCH_FAILED,
                    message = "Invalid launch-game JSON: ${error.message ?: error.javaClass.simpleName}",
                    requestedMode = AgentLaunchGameOrchestrator.MODE_AUTO,
                )
            }
        }

        val modeElement = root["mode"]
        val requestedMode = when {
            modeElement == null || modeElement is JsonNull -> AgentLaunchGameOrchestrator.MODE_AUTO
            modeElement is JsonPrimitive && modeElement.isString -> {
                val raw = modeElement.content.trim().lowercase()
                when {
                    raw.isEmpty() -> AgentLaunchGameOrchestrator.MODE_AUTO
                    raw == "floating" -> AgentLaunchGameOrchestrator.MODE_OVERLAY
                    raw in VALID_MODES -> raw
                    else -> return AgentLaunchGameParseResult.Invalid(
                        code = AgentLaunchGameOrchestrator.CODE_INVALID_MODE,
                        message = "Unsupported launch mode '${modeElement.content.trim()}' (expected auto, virtual, overlay, or floating)",
                        requestedMode = modeElement.content.trim(),
                    )
                }
            }
            else -> return AgentLaunchGameParseResult.Invalid(
                code = AgentLaunchGameOrchestrator.CODE_INVALID_MODE,
                message = "Field 'mode' must be a string (auto, virtual, overlay, or floating)",
                requestedMode = AgentLaunchGameOrchestrator.MODE_AUTO,
            )
        }

        val backendElement = root["backend"]
        val requestedBackend = when {
            backendElement == null || backendElement is JsonNull -> AgentLaunchGameOrchestrator.BACKEND_AUTO
            backendElement is JsonPrimitive && backendElement.isString -> {
                val raw = backendElement.content.trim().lowercase()
                when {
                    raw.isEmpty() -> AgentLaunchGameOrchestrator.BACKEND_AUTO
                    raw in VALID_BACKENDS -> raw
                    else -> return AgentLaunchGameParseResult.Invalid(
                        code = AgentLaunchGameOrchestrator.CODE_INVALID_BACKEND,
                        message = "Unsupported launch backend '${backendElement.content.trim()}' (expected auto, virtual_shizuku, local_shizuku, or local_accessibility)",
                        requestedMode = requestedMode,
                    )
                }
            }
            else -> return AgentLaunchGameParseResult.Invalid(
                code = AgentLaunchGameOrchestrator.CODE_INVALID_BACKEND,
                message = "Field 'backend' must be a string (auto, virtual_shizuku, local_shizuku, or local_accessibility)",
                requestedMode = requestedMode,
            )
        }

        val contradictory =
            (requestedMode == AgentLaunchGameOrchestrator.MODE_VIRTUAL &&
                (requestedBackend == AgentLaunchGameOrchestrator.BACKEND_LOCAL_SHIZUKU ||
                    requestedBackend == AgentLaunchGameOrchestrator.BACKEND_LOCAL_ACCESSIBILITY)) ||
            (requestedMode == AgentLaunchGameOrchestrator.MODE_OVERLAY &&
                requestedBackend == AgentLaunchGameOrchestrator.BACKEND_VIRTUAL_SHIZUKU)
        if (contradictory) {
            return AgentLaunchGameParseResult.Invalid(
                code = AgentLaunchGameOrchestrator.CODE_INVALID_BACKEND,
                message = "Launch backend '$requestedBackend' contradicts mode '$requestedMode'",
                requestedMode = requestedMode,
            )
        }

        val packageElement = root["packageName"]
        val packageName = when {
            packageElement == null || packageElement is JsonNull -> null
            packageElement is JsonPrimitive && packageElement.isString -> {
                val trimmed = packageElement.content.trim()
                if (trimmed.isEmpty()) {
                    null
                } else if (!GameServers.packageNames.containsKey(trimmed)) {
                    return AgentLaunchGameParseResult.Invalid(
                        code = AgentLaunchGameOrchestrator.CODE_INVALID_GAME_PACKAGE,
                        message = "Unsupported package '$trimmed'; only official FGO packages are allowed",
                        requestedMode = requestedMode,
                    )
                } else {
                    trimmed
                }
            }
            else -> return AgentLaunchGameParseResult.Invalid(
                code = AgentLaunchGameOrchestrator.CODE_INVALID_GAME_PACKAGE,
                message = "Field 'packageName' must be a string",
                requestedMode = requestedMode,
            )
        }

        val serverElement = root["server"]
        val server = when {
            serverElement == null || serverElement is JsonNull -> null
            serverElement is JsonPrimitive && serverElement.isString -> {
                val trimmed = serverElement.content.trim()
                if (trimmed.isEmpty()) {
                    null
                } else if (AgentLaunchGameOrchestrator.resolveCandidateServers(trimmed) == null) {
                    return AgentLaunchGameParseResult.Invalid(
                        code = AgentLaunchGameOrchestrator.CODE_INVALID_GAME_PACKAGE,
                        message = "Unsupported FGO server or region '$trimmed'",
                        requestedMode = requestedMode,
                    )
                } else {
                    trimmed
                }
            }
            else -> return AgentLaunchGameParseResult.Invalid(
                code = AgentLaunchGameOrchestrator.CODE_INVALID_GAME_PACKAGE,
                message = "Field 'server' must be a string",
                requestedMode = requestedMode,
            )
        }

        val forceRecreateElement = root["forceRecreate"]
        val forceRecreate = when {
            forceRecreateElement == null || forceRecreateElement is JsonNull -> false
            forceRecreateElement is JsonPrimitive && !forceRecreateElement.isString && forceRecreateElement.booleanOrNull != null ->
                forceRecreateElement.booleanOrNull!!
            else -> return AgentLaunchGameParseResult.Invalid(
                code = AgentLaunchGameOrchestrator.CODE_LAUNCH_FAILED,
                message = "Field 'forceRecreate' must be a boolean",
                requestedMode = requestedMode,
            )
        }

        return AgentLaunchGameParseResult.Valid(
            AgentLaunchGameRequest(
                requestedMode = requestedMode,
                requestedBackend = requestedBackend,
                server = server,
                packageName = packageName,
                forceRecreate = forceRecreate,
            ),
        )
    }
}

/**
 * Pure JVM-testable orchestrator for External Agent FGO Auto-Launch (`auto` | `virtual` | `overlay`).
 */
internal object AgentLaunchGameOrchestrator {
    const val CODE_OK = "OK"
    const val CODE_INVALID_MODE = "INVALID_MODE"
    const val CODE_INVALID_BACKEND = "INVALID_BACKEND"
    const val CODE_INVALID_GAME_PACKAGE = "INVALID_GAME_PACKAGE"
    const val CODE_GAME_NOT_INSTALLED = "GAME_NOT_INSTALLED"
    const val CODE_TASK_RUNNING = "TASK_RUNNING"
    const val CODE_VIRTUAL_DISPLAY_UNAVAILABLE = "VIRTUAL_DISPLAY_UNAVAILABLE"
    const val CODE_MISSING_PERMISSIONS = "MISSING_PERMISSIONS"
    const val CODE_LAUNCH_FAILED = "LAUNCH_FAILED"

    const val MODE_AUTO = "auto"
    const val MODE_VIRTUAL = "virtual"
    const val MODE_OVERLAY = "overlay"

    const val BACKEND_AUTO = "auto"
    const val BACKEND_VIRTUAL_SHIZUKU = "virtual_shizuku"
    const val BACKEND_LOCAL_SHIZUKU = "local_shizuku"
    const val BACKEND_LOCAL_ACCESSIBILITY = "local_accessibility"

    const val PERM_SHIZUKU = "shizuku"
    const val PERM_OVERLAY = "overlay"
    const val PERM_SCREEN_CAPTURE = "screen_capture"
    const val PERM_ACCESSIBILITY = "accessibility"

    const val VIRTUAL_CONNECT_TIMEOUT_MS = 15_000L
    const val VIRTUAL_FRAMES_TIMEOUT_MS = 10_000L
    const val VIRTUAL_POLL_INTERVAL_MS = 250L
    const val DRAIN_WAIT_TIMEOUT_MS = 3_000L
    const val DRAIN_POLL_INTERVAL_MS = 50L
    const val DEFAULT_VIRTUAL_WIDTH = 1280
    const val DEFAULT_VIRTUAL_HEIGHT = 720

    private val ALIVE_GAME_TASK_STATES = setOf(
        GameTaskState.ON_TARGET_DISPLAY.name,
        GameTaskState.LOGIN_SDK_ACTIVE.name,
        GameTaskState.LAUNCHING.name,
        GameTaskState.MIGRATING.name,
    )

    internal fun resolveCandidateServers(serverInput: String): List<String>? {
        val normalized = serverInput.trim().lowercase().replace('_', ' ').replace(Regex("\\s+"), " ")
        return when (normalized) {
            "cn" -> listOf("Cn")
            "jp" -> listOf("Jp", "Jp BFGO")
            "jp bfgo" -> listOf("Jp BFGO")
            "en", "na" -> listOf("En", "En BFGO")
            "en bfgo", "na bfgo" -> listOf("En BFGO")
            "tw" -> listOf("Tw")
            "kr" -> listOf("Kr")
            else -> null
        }
    }

    internal fun serverForPackage(packageName: String): String =
        GameServers.packageNames[packageName]?.serialize()
            ?: OverlayVisibilityPolicy.inferServerFromPackage(packageName)
            ?: "Cn"

    internal fun isVirtualGameTaskAlive(gamePackage: String, gameTaskState: String): Boolean {
        if (gamePackage.isBlank()) return false
        val state = gameTaskState.trim().uppercase()
        if (state.isEmpty()) return true
        return state in ALIVE_GAME_TASK_STATES
    }

    internal fun defaultVirtualDisplayMetrics(rawDensityDpi: Int): LaunchDisplayMetrics {
        val density = (if (rawDensityDpi > 0) rawDensityDpi else 240).coerceIn(120, 480)
        return LaunchDisplayMetrics(
            width = DEFAULT_VIRTUAL_WIDTH,
            height = DEFAULT_VIRTUAL_HEIGHT,
            densityDpi = density,
        )
    }

    internal fun clampVirtualDisplayMetrics(rawWidth: Int, rawHeight: Int, rawDensityDpi: Int): LaunchDisplayMetrics {
        val density = (if (rawDensityDpi > 0) rawDensityDpi else 240).coerceIn(120, 480)
        if (rawWidth <= 0 || rawHeight <= 0) {
            return LaunchDisplayMetrics(width = 1280, height = 720, densityDpi = density)
        }
        var width = maxOf(rawWidth, rawHeight)
        var height = minOf(rawWidth, rawHeight)
        if (!VirtualFrame.validDimensions(width, height)) {
            val maxPixels = 4_194_304.0
            val scale = minOf(
                4096.0 / width.toDouble(),
                sqrt(maxPixels / (width.toDouble() * height.toDouble())),
            ).coerceAtMost(1.0)
            width = (floor(width * scale).toInt() and 1.inv()).coerceIn(320, 4096)
            height = (floor(height * scale).toInt() and 1.inv()).coerceIn(320, 4096)
            if (!VirtualFrame.validDimensions(width, height)) {
                width = 1280
                height = 720
            }
        }
        return LaunchDisplayMetrics(width = width, height = height, densityDpi = density)
    }

    fun launchJson(payload: String, adapter: AgentLaunchGameAdapter): String =
        launch(payload, adapter).toJsonString()

    fun launch(payload: String, adapter: AgentLaunchGameAdapter): AgentLaunchGameResponse {
        val request = when (val parsed = AgentLaunchGameParser.parse(payload)) {
            is AgentLaunchGameParseResult.Invalid -> return AgentLaunchGameResponse(
                ok = false,
                accepted = false,
                code = parsed.code,
                message = parsed.message,
                requestedMode = parsed.requestedMode,
            )
            is AgentLaunchGameParseResult.Valid -> parsed.request
        }

        // 1. Resolve target FGO package and server (strict 15-package whitelist).
        val (resolvedPkg, resolvedServer) = resolveTargetGame(request, adapter)
            ?: return gameNotInstalledResponse(request)

        // 2. Running task safety: never interrupt an active task or switch display mid-task.
        if (adapter.isTaskRunning()) {
            return handleRunningTask(request, resolvedPkg, resolvedServer, adapter)
        }

        // 3. Dispatch according to explicit backend (if set) or requested mode.
        val response = when (request.requestedBackend) {
            BACKEND_VIRTUAL_SHIZUKU -> runVirtualPath(
                requestedMode = request.requestedMode,
                packageName = resolvedPkg,
                server = resolvedServer,
                adapter = adapter,
                allowFallback = false,
                forceRecreate = request.forceRecreate,
            )
            BACKEND_LOCAL_SHIZUKU -> runExplicitLocalShizukuPath(
                requestedMode = request.requestedMode,
                packageName = resolvedPkg,
                server = resolvedServer,
                adapter = adapter,
            )
            BACKEND_LOCAL_ACCESSIBILITY -> runExplicitLocalAccessibilityPath(
                requestedMode = request.requestedMode,
                packageName = resolvedPkg,
                server = resolvedServer,
                adapter = adapter,
            )
            else -> when (request.requestedMode) {
                MODE_VIRTUAL -> runVirtualPath(
                    requestedMode = MODE_VIRTUAL,
                    packageName = resolvedPkg,
                    server = resolvedServer,
                    adapter = adapter,
                    allowFallback = false,
                    forceRecreate = request.forceRecreate,
                )
                MODE_OVERLAY -> runOverlayPath(
                    requestedMode = MODE_OVERLAY,
                    packageName = resolvedPkg,
                    server = resolvedServer,
                    adapter = adapter,
                    virtualFallbackReason = null,
                )
                else -> runAutoPath(
                    packageName = resolvedPkg,
                    server = resolvedServer,
                    adapter = adapter,
                    forceRecreate = request.forceRecreate,
                )
            }
        }
        FgaaLog.i(
            "AgentLaunchGame result ok=${response.ok} code=${response.code} mode=${request.requestedMode} reqBackend=${request.requestedBackend} backend=${response.backend ?: "none"} pkg=$resolvedPkg",
        )
        return response
    }

    private fun resolveTargetGame(
        request: AgentLaunchGameRequest,
        adapter: AgentLaunchGameAdapter,
    ): Pair<String, String>? {
        val explicitPkg = request.packageName
        if (explicitPkg != null) {
            if (!GameServers.packageNames.containsKey(explicitPkg)) return null
            if (!adapter.isPackageInstalled(explicitPkg)) return null
            return explicitPkg to serverForPackage(explicitPkg)
        }

        val installed = adapter.installedFgoPackages()
            .filter { GameServers.packageNames.containsKey(it) }
        if (installed.isEmpty()) return null

        val explicitServer = request.server
        if (explicitServer != null) {
            val candidates = resolveCandidateServers(explicitServer) ?: return null
            for (candidate in candidates) {
                val matched = installed.firstOrNull { serverForPackage(it) == candidate }
                if (matched != null) return matched to serverForPackage(matched)
            }
            return null
        }

        val savedServer = adapter.savedOverlayServer().trim()
        if (savedServer.isNotEmpty()) {
            val matchedSaved = installed.firstOrNull { serverForPackage(it) == savedServer }
            if (matchedSaved != null) return matchedSaved to serverForPackage(matchedSaved)
        }

        val firstInstalled = installed.first()
        return firstInstalled to serverForPackage(firstInstalled)
    }

    private fun gameNotInstalledResponse(request: AgentLaunchGameRequest): AgentLaunchGameResponse {
        val explicitPkg = request.packageName
        val explicitServer = request.server
        val resolvedServer = explicitPkg?.let { serverForPackage(it) }
            ?: explicitServer?.let { resolveCandidateServers(it)?.firstOrNull() }
        val message = when {
            explicitPkg != null -> "FGO package '$explicitPkg' is not installed on this device"
            explicitServer != null -> "No installed FGO package found for server '$explicitServer'"
            else -> "No supported FGO game package is installed on this device"
        }
        return AgentLaunchGameResponse(
            ok = false,
            accepted = false,
            code = CODE_GAME_NOT_INSTALLED,
            message = message,
            requestedMode = request.requestedMode,
            packageName = explicitPkg,
            server = resolvedServer,
        )
    }

    private fun handleRunningTask(
        request: AgentLaunchGameRequest,
        packageName: String,
        server: String,
        adapter: AgentLaunchGameAdapter,
    ): AgentLaunchGameResponse {
        if (request.forceRecreate) {
            return AgentLaunchGameResponse(
                ok = false,
                accepted = false,
                code = CODE_TASK_RUNNING,
                message = "An automation task is currently running; stop it before force-recreating the display",
                requestedMode = request.requestedMode,
                packageName = packageName,
                server = server,
            )
        }
        val virtual = adapter.queryVirtualCaptureState()
        if (virtual.active && !virtual.draining && virtual.displayId > 0 && virtual.session >= 0) {
            val backendMatches = request.requestedBackend == BACKEND_AUTO ||
                request.requestedBackend == BACKEND_VIRTUAL_SHIZUKU
            val modeMatches = (request.requestedMode == MODE_AUTO || request.requestedMode == MODE_VIRTUAL) && backendMatches
            val samePackage = virtual.gamePackage.trim() == packageName &&
                isVirtualGameTaskAlive(virtual.gamePackage, virtual.gameTaskState)
            if (modeMatches && samePackage) {
                return AgentLaunchGameResponse(
                    ok = true,
                    accepted = true,
                    code = CODE_OK,
                    message = "Reusing running virtual display session for $packageName",
                    requestedMode = request.requestedMode,
                    effectiveMode = MODE_VIRTUAL,
                    backend = BACKEND_VIRTUAL_SHIZUKU,
                    reused = true,
                    overlayShown = false,
                    packageName = packageName,
                    server = server,
                    displayId = virtual.displayId,
                    captureSession = virtual.session,
                    width = virtual.width,
                    height = virtual.height,
                )
            }
            return AgentLaunchGameResponse(
                ok = false,
                accepted = false,
                code = CODE_TASK_RUNNING,
                message = if (!backendMatches) {
                    "An automation task is currently running on backend '$BACKEND_VIRTUAL_SHIZUKU'; stop it before switching to '${request.requestedBackend}'"
                } else if (!modeMatches) {
                    "An automation task is currently running on the virtual display; stop it before switching to overlay mode"
                } else {
                    "An automation task is already running on the virtual display for '${virtual.gamePackage}'; stop it before switching to '$packageName'"
                },
                requestedMode = request.requestedMode,
                effectiveMode = MODE_VIRTUAL,
                backend = BACKEND_VIRTUAL_SHIZUKU,
                packageName = packageName,
                server = server,
                displayId = virtual.displayId,
                captureSession = virtual.session,
                width = virtual.width,
                height = virtual.height,
            )
        }

        val localShizuku = adapter.queryLocalShizukuState()
        if (localShizuku.active && !localShizuku.draining && localShizuku.session >= 0) {
            val backendMatches = request.requestedBackend == BACKEND_AUTO ||
                request.requestedBackend == BACKEND_LOCAL_SHIZUKU
            val modeMatches = (request.requestedMode == MODE_AUTO || request.requestedMode == MODE_OVERLAY) && backendMatches
            val samePackage = localShizuku.foregroundPackage.trim() == packageName
            val a11yReady = adapter.queryLocalAccessibilityState().accessibilityReady
            if (modeMatches && samePackage) {
                return AgentLaunchGameResponse(
                    ok = true,
                    accepted = true,
                    code = CODE_OK,
                    message = "Reusing running local Shizuku overlay session for $packageName",
                    requestedMode = request.requestedMode,
                    effectiveMode = MODE_OVERLAY,
                    backend = BACKEND_LOCAL_SHIZUKU,
                    reused = true,
                    overlayShown = localShizuku.overlayGranted || a11yReady,
                    packageName = packageName,
                    server = server,
                    displayId = 0,
                    captureSession = localShizuku.session,
                    width = localShizuku.width,
                    height = localShizuku.height,
                )
            }
            return AgentLaunchGameResponse(
                ok = false,
                accepted = false,
                code = CODE_TASK_RUNNING,
                message = if (!backendMatches) {
                    "An automation task is currently running on backend '$BACKEND_LOCAL_SHIZUKU'; stop it before switching to '${request.requestedBackend}'"
                } else if (!modeMatches) {
                    "An automation task is currently running on the main display; stop it before switching to virtual display mode"
                } else {
                    "An automation task is already running on the main display; stop it before launching '$packageName'"
                },
                requestedMode = request.requestedMode,
                effectiveMode = MODE_OVERLAY,
                backend = BACKEND_LOCAL_SHIZUKU,
                packageName = packageName,
                server = server,
                displayId = 0,
                captureSession = localShizuku.session,
                width = localShizuku.width,
                height = localShizuku.height,
            )
        }

        val a11y = adapter.queryLocalAccessibilityState()
        if (a11y.accessibilityReady && a11y.captureReady && a11y.session >= 0) {
            val backendMatches = request.requestedBackend == BACKEND_AUTO ||
                request.requestedBackend == BACKEND_LOCAL_ACCESSIBILITY
            val modeMatches = (request.requestedMode == MODE_AUTO || request.requestedMode == MODE_OVERLAY) && backendMatches
            val samePackage = a11y.foregroundPackage.trim() == packageName
            if (modeMatches && samePackage) {
                return AgentLaunchGameResponse(
                    ok = true,
                    accepted = true,
                    code = CODE_OK,
                    message = "Reusing running local accessibility overlay session for $packageName",
                    requestedMode = request.requestedMode,
                    effectiveMode = MODE_OVERLAY,
                    backend = BACKEND_LOCAL_ACCESSIBILITY,
                    reused = true,
                    overlayShown = true,
                    packageName = packageName,
                    server = server,
                    displayId = 0,
                    captureSession = a11y.session,
                    width = a11y.width,
                    height = a11y.height,
                )
            }
            return AgentLaunchGameResponse(
                ok = false,
                accepted = false,
                code = CODE_TASK_RUNNING,
                message = if (!backendMatches) {
                    "An automation task is currently running on backend '$BACKEND_LOCAL_ACCESSIBILITY'; stop it before switching to '${request.requestedBackend}'"
                } else if (!modeMatches) {
                    "An automation task is currently running on the main display; stop it before switching to virtual display mode"
                } else {
                    "An automation task is already running on the main display; stop it before launching '$packageName'"
                },
                requestedMode = request.requestedMode,
                effectiveMode = MODE_OVERLAY,
                backend = BACKEND_LOCAL_ACCESSIBILITY,
                packageName = packageName,
                server = server,
                displayId = 0,
                captureSession = a11y.session,
                width = a11y.width,
                height = a11y.height,
            )
        }

        return AgentLaunchGameResponse(
            ok = false,
            accepted = false,
            code = CODE_TASK_RUNNING,
            message = "An automation task is currently running; stop it before launching or switching games",
            requestedMode = request.requestedMode,
            packageName = packageName,
            server = server,
        )
    }

    private fun runAutoPath(
        packageName: String,
        server: String,
        adapter: AgentLaunchGameAdapter,
        forceRecreate: Boolean = false,
    ): AgentLaunchGameResponse {
        val virtualAttempt = runVirtualPath(
            requestedMode = MODE_AUTO,
            packageName = packageName,
            server = server,
            adapter = adapter,
            allowFallback = true,
            forceRecreate = forceRecreate,
        )
        if (virtualAttempt.ok) return virtualAttempt
        return runOverlayPath(
            requestedMode = MODE_AUTO,
            packageName = packageName,
            server = server,
            adapter = adapter,
            virtualFallbackReason = virtualAttempt.message,
        )
    }

    private fun runVirtualPath(
        requestedMode: String,
        packageName: String,
        server: String,
        adapter: AgentLaunchGameAdapter,
        allowFallback: Boolean,
        forceRecreate: Boolean = false,
    ): AgentLaunchGameResponse {
        // Step 1: Check active virtual display for fast idempotent reuse (or package switch while idle).
        // If `forceRecreate` is requested OR existing virtual input is faulted/uncertain, disconnect and cold-create.
        val existingVirtual = adapter.queryVirtualCaptureState()
        val existingInputBroken = existingVirtual.inputFaulted ||
            existingVirtual.error.contains("uncertain", ignoreCase = true)
        if (forceRecreate || existingInputBroken) {
            if (existingVirtual.active || existingVirtual.draining || adapter.isVirtualSessionActive()) {
                runCatching { adapter.virtualDisconnect() }
                waitUntil(adapter, DRAIN_WAIT_TIMEOUT_MS, DRAIN_POLL_INTERVAL_MS) {
                    val snap = adapter.queryVirtualCaptureState()
                    !snap.active && !snap.draining && !adapter.isVirtualSessionActive()
                }
            }
        } else if (existingVirtual.active &&
            !existingVirtual.draining &&
            existingVirtual.session >= 0 &&
            existingVirtual.displayId > 0 &&
            existingVirtual.width > 0 &&
            existingVirtual.height > 0 &&
            !existingVirtual.awaitingFreshFrame
        ) {
            val samePkg = existingVirtual.gamePackage.trim() == packageName
            val alive = isVirtualGameTaskAlive(existingVirtual.gamePackage, existingVirtual.gameTaskState)
            if (samePkg && alive) {
                return AgentLaunchGameResponse(
                    ok = true,
                    accepted = true,
                    code = CODE_OK,
                    message = "Reusing active background virtual display for $packageName",
                    requestedMode = requestedMode,
                    effectiveMode = MODE_VIRTUAL,
                    backend = BACKEND_VIRTUAL_SHIZUKU,
                    reused = true,
                    overlayShown = false,
                    packageName = packageName,
                    server = server,
                    displayId = existingVirtual.displayId,
                    captureSession = existingVirtual.session,
                    width = existingVirtual.width,
                    height = existingVirtual.height,
                )
            }
            if (existingVirtual.generation > 0L) {
                val switched = runCatching {
                    adapter.virtualLaunchGame(existingVirtual.generation, packageName)
                    waitForVirtualFrames(adapter)
                    adapter.queryVirtualCaptureState()
                }
                val afterSwitch = switched.getOrNull()
                if (afterSwitch != null &&
                    afterSwitch.active &&
                    afterSwitch.session >= 0 &&
                    afterSwitch.displayId > 0 &&
                    afterSwitch.width > 0 &&
                    afterSwitch.height > 0
                ) {
                    return AgentLaunchGameResponse(
                        ok = true,
                        accepted = true,
                        code = CODE_OK,
                        message = "Launched $packageName on existing background virtual display",
                        requestedMode = requestedMode,
                        effectiveMode = MODE_VIRTUAL,
                        backend = BACKEND_VIRTUAL_SHIZUKU,
                        reused = false,
                        overlayShown = false,
                        packageName = packageName,
                        server = server,
                        displayId = afterSwitch.displayId,
                        captureSession = afterSwitch.session,
                        width = afterSwitch.width,
                        height = afterSwitch.height,
                    )
                }
                // Existing virtual display was broken; disconnect cleanly before retrying or failing.
                runCatching { adapter.virtualDisconnect() }
                waitUntil(adapter, DRAIN_WAIT_TIMEOUT_MS, DRAIN_POLL_INTERVAL_MS) {
                    !adapter.queryVirtualCaptureState().draining
                }
            }
        }

        // Step 2: Validate SDK & Shizuku prerequisites for virtual display cold start.
        if (adapter.androidSdkInt() < 26) {
            return AgentLaunchGameResponse(
                ok = false,
                accepted = false,
                code = CODE_VIRTUAL_DISPLAY_UNAVAILABLE,
                message = "Background virtual display requires Android 8.0 (API 26) or newer",
                requestedMode = requestedMode,
                packageName = packageName,
                server = server,
            )
        }
        val shizuku = adapter.queryShizukuStatus()
        if (!shizuku.ready) {
            val detail = when {
                !shizuku.available -> "Shizuku service is not running"
                !shizuku.supported -> "Shizuku version 13 or newer is required"
                else -> "Shizuku permission has not been granted to FGAA"
            }
            return AgentLaunchGameResponse(
                ok = false,
                accepted = false,
                code = CODE_MISSING_PERMISSIONS,
                message = "$detail; grant Shizuku permission to use background virtual display mode",
                requestedMode = requestedMode,
                packageName = packageName,
                server = server,
                missingPermissions = listOf(PERM_SHIZUKU),
            )
        }

        // Step 3: Cleanly stop any idle conflicting display-0 capture so NativeFrameBridge.begin() succeeds.
        val localShizuku = adapter.queryLocalShizukuState()
        if (localShizuku.active || localShizuku.draining) {
            runCatching { adapter.stopLocalShizukuCapture() }
            waitUntil(adapter, DRAIN_WAIT_TIMEOUT_MS, DRAIN_POLL_INTERVAL_MS) {
                val state = adapter.queryLocalShizukuState()
                !state.active && !state.draining
            }
        }
        val localA11y = adapter.queryLocalAccessibilityState()
        if (localA11y.captureActiveOrRequested) {
            runCatching { adapter.stopLocalCapture() }
            waitUntil(adapter, DRAIN_WAIT_TIMEOUT_MS, DRAIN_POLL_INTERVAL_MS) {
                !adapter.queryLocalAccessibilityState().captureActiveOrRequested
            }
        }
        if (adapter.queryVirtualCaptureState().draining) {
            waitUntil(adapter, DRAIN_WAIT_TIMEOUT_MS, DRAIN_POLL_INTERVAL_MS) {
                !adapter.queryVirtualCaptureState().draining
            }
        }

        // Step 4: Connect virtual service -> create display -> launch FGO -> wait frames -> start capture.
        var connectedOrStarted = false
        try {
            adapter.virtualConnect()
            connectedOrStarted = true

            val connectedState = waitForVirtualConnected(adapter)
            var displayState = connectedState
            if (displayState.displayId > 0 &&
                (displayState.inputFaulted || displayState.error.contains("uncertain", ignoreCase = true))
            ) {
                runCatching { adapter.virtualDisconnect() }
                waitUntil(adapter, DRAIN_WAIT_TIMEOUT_MS, DRAIN_POLL_INTERVAL_MS) {
                    !adapter.queryVirtualCaptureState().draining && !adapter.isVirtualSessionActive()
                }
                adapter.virtualConnect()
                displayState = waitForVirtualConnected(adapter)
            }
            if (displayState.displayId < 0 || displayState.generation <= 0L) {
                val metrics = adapter.defaultDisplayLandscapeMetrics()
                // Item 2b: Default virtual display resolution is 1280x720 while preserving device
                // densityDpi so Unity task migration never recreates/terminates FGO.
                val resolved = defaultVirtualDisplayMetrics(metrics.densityDpi)
                displayState = adapter.virtualCreate(
                    width = resolved.width,
                    height = resolved.height,
                    densityDpi = resolved.densityDpi,
                    compatibleOnly = false,
                )
            }
            check(displayState.displayId > 0 && displayState.generation > 0L) {
                displayState.error.ifBlank { "Unable to create background virtual display" }
            }

            val generation = displayState.generation
            adapter.virtualLaunchGame(generation, packageName)
            waitForVirtualFrames(adapter)

            val captureStatus = adapter.virtualCaptureStart(generation)
            check(
                captureStatus.active &&
                    captureStatus.session >= 0 &&
                    captureStatus.displayId > 0 &&
                    captureStatus.width > 0 &&
                    captureStatus.height > 0,
            ) {
                captureStatus.error.ifBlank { "Background virtual capture did not become active" }
            }

            return AgentLaunchGameResponse(
                ok = true,
                accepted = true,
                code = CODE_OK,
                message = "Launched $packageName on background virtual display ${captureStatus.displayId}",
                requestedMode = requestedMode,
                effectiveMode = MODE_VIRTUAL,
                backend = BACKEND_VIRTUAL_SHIZUKU,
                reused = false,
                overlayShown = false,
                packageName = packageName,
                server = server,
                displayId = captureStatus.displayId,
                captureSession = captureStatus.session,
                width = captureStatus.width,
                height = captureStatus.height,
            )
        } catch (error: Exception) {
            if (connectedOrStarted) {
                runCatching { adapter.virtualDisconnect() }
                waitUntil(adapter, DRAIN_WAIT_TIMEOUT_MS, DRAIN_POLL_INTERVAL_MS) {
                    !adapter.queryVirtualCaptureState().draining
                }
            }
            val reason = error.message?.takeIf { it.isNotBlank() }
                ?: "Background virtual display launch failed"
            val recheckShizuku = adapter.queryShizukuStatus()
            val lostShizuku = !recheckShizuku.ready
            return AgentLaunchGameResponse(
                ok = false,
                accepted = false,
                code = if (!allowFallback && lostShizuku) CODE_MISSING_PERMISSIONS else CODE_VIRTUAL_DISPLAY_UNAVAILABLE,
                message = reason,
                requestedMode = requestedMode,
                packageName = packageName,
                server = server,
                missingPermissions = if (lostShizuku) listOf(PERM_SHIZUKU) else emptyList(),
            )
        }
    }

    private fun runExplicitLocalShizukuPath(
        requestedMode: String,
        packageName: String,
        server: String,
        adapter: AgentLaunchGameAdapter,
    ): AgentLaunchGameResponse {
        // Stop idle virtual and local accessibility capture cleanly so display 0 can acquire NativeFrameBridge.
        val virtual = adapter.queryVirtualCaptureState()
        if (virtual.active || virtual.draining || adapter.isVirtualSessionActive()) {
            runCatching { adapter.virtualDisconnect() }
            waitUntil(adapter, DRAIN_WAIT_TIMEOUT_MS, DRAIN_POLL_INTERVAL_MS) {
                val snap = adapter.queryVirtualCaptureState()
                !snap.active && !snap.draining && !adapter.isVirtualSessionActive()
            }
        }
        val localA11yBefore = adapter.queryLocalAccessibilityState()
        if (localA11yBefore.captureActiveOrRequested) {
            runCatching { adapter.stopLocalCapture() }
            waitUntil(adapter, DRAIN_WAIT_TIMEOUT_MS, DRAIN_POLL_INTERVAL_MS) {
                !adapter.queryLocalAccessibilityState().captureActiveOrRequested
            }
        }

        val sdkInt = adapter.androidSdkInt()
        val shizuku = adapter.queryShizukuStatus()
        if (sdkInt < 26 || !shizuku.ready) {
            val detail = when {
                sdkInt < 26 -> "Local Shizuku capture requires Android 8.0 (API 26) or newer"
                !shizuku.available -> "Shizuku service is not running"
                !shizuku.supported -> "Shizuku version 13 or newer is required"
                else -> "Shizuku permission has not been granted to FGAA"
            }
            return AgentLaunchGameResponse(
                ok = false,
                accepted = false,
                code = CODE_MISSING_PERMISSIONS,
                message = "$detail; grant Shizuku permission to use explicit local_shizuku backend",
                requestedMode = requestedMode,
                effectiveMode = MODE_OVERLAY,
                backend = BACKEND_LOCAL_SHIZUKU,
                packageName = packageName,
                server = server,
                missingPermissions = listOf(PERM_SHIZUKU),
            )
        }

        var overlayGranted = adapter.isOverlayPermissionGranted()
        if (!overlayGranted) {
            runCatching { adapter.grantOverlayViaShizuku() }
            overlayGranted = adapter.isOverlayPermissionGranted()
        }

        return try {
            var localState = adapter.queryLocalShizukuState()
            if (localState.draining) {
                waitUntil(adapter, DRAIN_WAIT_TIMEOUT_MS, DRAIN_POLL_INTERVAL_MS) {
                    !adapter.queryLocalShizukuState().draining
                }
                localState = adapter.queryLocalShizukuState()
            }

            val captureReused: Boolean
            if (localState.active &&
                localState.session >= 0 &&
                localState.width > 0 &&
                localState.height > 0
            ) {
                captureReused = true
                adapter.setLocalShizukuTargetPackage(packageName)
            } else {
                captureReused = false
                localState = adapter.startLocalShizukuCapture(
                    preferredTier = 0,
                    foregroundAppGuardEnabled = true,
                    targetPackage = packageName,
                )
            }

            check(localState.active && localState.session >= 0 && localState.width > 0 && localState.height > 0) {
                localState.error.ifBlank { "Local Shizuku capture failed to become active" }
            }

            overlayGranted = adapter.isOverlayPermissionGranted()
            adapter.updateLocalShizukuOverlayState(active = true, overlayGranted = overlayGranted)
            adapter.refreshRunControls()
            val accessibilityReady = adapter.queryLocalAccessibilityState().accessibilityReady
            val overlayShown = overlayGranted || accessibilityReady

            val alreadyForeground = localState.foregroundPackage.trim() == packageName
            if (!alreadyForeground) {
                val launchedViaShizuku = runCatching { adapter.localShizukuLaunchGame(packageName) }
                if (launchedViaShizuku.isFailure) {
                    val fallbackActivity = runCatching { adapter.startActivityLaunchGame(packageName) }
                    if (fallbackActivity.isFailure) {
                        val err = fallbackActivity.exceptionOrNull()?.message
                            ?: launchedViaShizuku.exceptionOrNull()?.message
                            ?: "Unable to launch $packageName on main display"
                        return AgentLaunchGameResponse(
                            ok = false,
                            accepted = false,
                            code = CODE_LAUNCH_FAILED,
                            message = err,
                            requestedMode = requestedMode,
                            effectiveMode = MODE_OVERLAY,
                            backend = BACKEND_LOCAL_SHIZUKU,
                            overlayShown = overlayShown,
                            packageName = packageName,
                            server = server,
                            displayId = 0,
                            captureSession = localState.session,
                            width = localState.width,
                            height = localState.height,
                        )
                    }
                }
            }

            val reused = captureReused && alreadyForeground
            AgentLaunchGameResponse(
                ok = true,
                accepted = true,
                code = CODE_OK,
                message = if (reused) {
                    "Reusing active floating overlay and foreground $packageName"
                } else {
                    "Launched $packageName on main display with Local Shizuku floating overlay"
                },
                requestedMode = requestedMode,
                effectiveMode = MODE_OVERLAY,
                backend = BACKEND_LOCAL_SHIZUKU,
                reused = reused,
                overlayShown = overlayShown,
                packageName = packageName,
                server = server,
                displayId = 0,
                captureSession = localState.session,
                width = localState.width,
                height = localState.height,
            )
        } catch (shizukuFailure: Exception) {
            // Explicit local_shizuku NEVER silently falls back to local_accessibility.
            val stillShizukuReady = adapter.androidSdkInt() >= 26 && adapter.queryShizukuStatus().ready
            if (!stillShizukuReady) {
                AgentLaunchGameResponse(
                    ok = false,
                    accepted = false,
                    code = CODE_MISSING_PERMISSIONS,
                    message = shizukuFailure.message?.takeIf { it.isNotBlank() }
                        ?: "Shizuku permission is no longer ready for explicit local_shizuku backend",
                    requestedMode = requestedMode,
                    effectiveMode = MODE_OVERLAY,
                    backend = BACKEND_LOCAL_SHIZUKU,
                    packageName = packageName,
                    server = server,
                    missingPermissions = listOf(PERM_SHIZUKU),
                )
            } else {
                AgentLaunchGameResponse(
                    ok = false,
                    accepted = false,
                    code = CODE_LAUNCH_FAILED,
                    message = shizukuFailure.message?.takeIf { it.isNotBlank() }
                        ?: "Unable to start Local Shizuku overlay mode",
                    requestedMode = requestedMode,
                    effectiveMode = MODE_OVERLAY,
                    backend = BACKEND_LOCAL_SHIZUKU,
                    packageName = packageName,
                    server = server,
                )
            }
        }
    }

    private fun runExplicitLocalAccessibilityPath(
        requestedMode: String,
        packageName: String,
        server: String,
        adapter: AgentLaunchGameAdapter,
    ): AgentLaunchGameResponse {
        // Stop idle virtual display AND idle local_shizuku capture; NEVER touch or fall back to Shizuku.
        val virtual = adapter.queryVirtualCaptureState()
        if (virtual.active || virtual.draining || adapter.isVirtualSessionActive()) {
            runCatching { adapter.virtualDisconnect() }
            waitUntil(adapter, DRAIN_WAIT_TIMEOUT_MS, DRAIN_POLL_INTERVAL_MS) {
                val snap = adapter.queryVirtualCaptureState()
                !snap.active && !snap.draining && !adapter.isVirtualSessionActive()
            }
        }
        val localShizuku = adapter.queryLocalShizukuState()
        if (localShizuku.active || localShizuku.draining) {
            runCatching { adapter.stopLocalShizukuCapture() }
            waitUntil(adapter, DRAIN_WAIT_TIMEOUT_MS, DRAIN_POLL_INTERVAL_MS) {
                val state = adapter.queryLocalShizukuState()
                !state.active && !state.draining
            }
        }

        val a11y = adapter.queryLocalAccessibilityState()
        if (!a11y.accessibilityReady || !a11y.captureReady) {
            val missing = buildList {
                if (!a11y.accessibilityReady) add(PERM_ACCESSIBILITY)
                if (!a11y.captureReady) add(PERM_SCREEN_CAPTURE)
            }
            return AgentLaunchGameResponse(
                ok = false,
                accepted = false,
                code = CODE_MISSING_PERMISSIONS,
                message = "Missing required permissions for local_accessibility backend (${missing.joinToString(", ")}). Enable FGAA Accessibility Service and grant Screen Capture locally.",
                requestedMode = requestedMode,
                effectiveMode = MODE_OVERLAY,
                backend = BACKEND_LOCAL_ACCESSIBILITY,
                packageName = packageName,
                server = server,
                missingPermissions = missing,
            )
        }

        return launchViaLocalAccessibility(
            requestedMode = requestedMode,
            packageName = packageName,
            server = server,
            a11y = a11y,
            adapter = adapter,
            virtualFallbackReason = null,
        )
    }

    private fun runOverlayPath(
        requestedMode: String,
        packageName: String,
        server: String,
        adapter: AgentLaunchGameAdapter,
        virtualFallbackReason: String?,
    ): AgentLaunchGameResponse {
        // If an idle virtual display is currently active, disconnect it cleanly so display 0 can acquire NativeFrameBridge.
        val virtual = adapter.queryVirtualCaptureState()
        if (virtual.active || virtual.draining || adapter.isVirtualSessionActive()) {
            runCatching { adapter.virtualDisconnect() }
            waitUntil(adapter, DRAIN_WAIT_TIMEOUT_MS, DRAIN_POLL_INTERVAL_MS) {
                val snap = adapter.queryVirtualCaptureState()
                !snap.active && !snap.draining
            }
        }

        val sdkInt = adapter.androidSdkInt()
        val shizuku = adapter.queryShizukuStatus()
        val shizukuReady = sdkInt >= 26 && shizuku.ready

        // Path A: Shizuku granted -> LocalShizukuCapture + overlay permission + privileged display-0 launch.
        if (shizukuReady) {
            val localA11yBefore = adapter.queryLocalAccessibilityState()
            if (localA11yBefore.captureActiveOrRequested) {
                runCatching { adapter.stopLocalCapture() }
                waitUntil(adapter, DRAIN_WAIT_TIMEOUT_MS, DRAIN_POLL_INTERVAL_MS) {
                    !adapter.queryLocalAccessibilityState().captureActiveOrRequested
                }
            }

            var overlayGranted = adapter.isOverlayPermissionGranted()
            if (!overlayGranted) {
                runCatching { adapter.grantOverlayViaShizuku() }
                overlayGranted = adapter.isOverlayPermissionGranted()
            }

            try {
                var localState = adapter.queryLocalShizukuState()
                if (localState.draining) {
                    waitUntil(adapter, DRAIN_WAIT_TIMEOUT_MS, DRAIN_POLL_INTERVAL_MS) {
                        !adapter.queryLocalShizukuState().draining
                    }
                    localState = adapter.queryLocalShizukuState()
                }

                val captureReused: Boolean
                if (localState.active &&
                    localState.session >= 0 &&
                    localState.width > 0 &&
                    localState.height > 0
                ) {
                    captureReused = true
                    adapter.setLocalShizukuTargetPackage(packageName)
                } else {
                    captureReused = false
                    localState = adapter.startLocalShizukuCapture(
                        preferredTier = 0,
                        foregroundAppGuardEnabled = true,
                        targetPackage = packageName,
                    )
                }

                check(localState.active && localState.session >= 0 && localState.width > 0 && localState.height > 0) {
                    localState.error.ifBlank { "Local Shizuku capture failed to become active" }
                }

                overlayGranted = adapter.isOverlayPermissionGranted()
                adapter.updateLocalShizukuOverlayState(active = true, overlayGranted = overlayGranted)
                adapter.refreshRunControls()
                val accessibilityReady = adapter.queryLocalAccessibilityState().accessibilityReady
                val overlayShown = overlayGranted || accessibilityReady

                val alreadyForeground = localState.foregroundPackage.trim() == packageName
                if (!alreadyForeground) {
                    val launchedViaShizuku = runCatching {
                        adapter.localShizukuLaunchGame(packageName)
                    }
                    if (launchedViaShizuku.isFailure) {
                        val fallbackActivity = runCatching {
                            adapter.startActivityLaunchGame(packageName)
                        }
                        if (fallbackActivity.isFailure) {
                            val err = fallbackActivity.exceptionOrNull()?.message
                                ?: launchedViaShizuku.exceptionOrNull()?.message
                                ?: "Unable to launch $packageName on main display"
                            return AgentLaunchGameResponse(
                                ok = false,
                                accepted = false,
                                code = CODE_LAUNCH_FAILED,
                                message = err,
                                requestedMode = requestedMode,
                                effectiveMode = MODE_OVERLAY,
                                backend = BACKEND_LOCAL_SHIZUKU,
                                overlayShown = overlayShown,
                                packageName = packageName,
                                server = server,
                                displayId = 0,
                                captureSession = localState.session,
                                width = localState.width,
                                height = localState.height,
                            )
                        }
                    }
                }

                val reused = captureReused && alreadyForeground
                val message = when {
                    reused -> "Reusing active floating overlay and foreground $packageName"
                    virtualFallbackReason != null ->
                        "Background virtual display unavailable; launched $packageName on main display with floating overlay"
                    else -> "Launched $packageName on main display with Local Shizuku floating overlay"
                }
                return AgentLaunchGameResponse(
                    ok = true,
                    accepted = true,
                    code = CODE_OK,
                    message = message,
                    requestedMode = requestedMode,
                    effectiveMode = MODE_OVERLAY,
                    backend = BACKEND_LOCAL_SHIZUKU,
                    reused = reused,
                    overlayShown = overlayShown,
                    packageName = packageName,
                    server = server,
                    displayId = 0,
                    captureSession = localState.session,
                    width = localState.width,
                    height = localState.height,
                )
            } catch (shizukuFailure: Exception) {
                // If Shizuku failed unexpectedly, allow Path B if Accessibility + MediaProjection are already ready.
                val a11yFallback = adapter.queryLocalAccessibilityState()
                if (a11yFallback.accessibilityReady && a11yFallback.captureReady) {
                    return launchViaLocalAccessibility(
                        requestedMode = requestedMode,
                        packageName = packageName,
                        server = server,
                        a11y = a11yFallback,
                        adapter = adapter,
                        virtualFallbackReason = virtualFallbackReason,
                    )
                }
                val stillShizukuReady = adapter.androidSdkInt() >= 26 && adapter.queryShizukuStatus().ready
                return if (!stillShizukuReady) {
                    missingPermissionsOverlayResponse(
                        requestedMode = requestedMode,
                        packageName = packageName,
                        server = server,
                        shizukuReady = false,
                        a11y = a11yFallback,
                        overlayGranted = adapter.isOverlayPermissionGranted(),
                        extraReason = shizukuFailure.message,
                    )
                } else {
                    AgentLaunchGameResponse(
                        ok = false,
                        accepted = false,
                        code = CODE_LAUNCH_FAILED,
                        message = shizukuFailure.message?.takeIf { it.isNotBlank() }
                            ?: "Unable to start Local Shizuku overlay mode",
                        requestedMode = requestedMode,
                        effectiveMode = MODE_OVERLAY,
                        backend = BACKEND_LOCAL_SHIZUKU,
                        packageName = packageName,
                        server = server,
                    )
                }
            }
        }

        // Path B: Shizuku unavailable -> Local Accessibility + active MediaProjection capture.
        val a11y = adapter.queryLocalAccessibilityState()
        if (a11y.accessibilityReady && a11y.captureReady) {
            return launchViaLocalAccessibility(
                requestedMode = requestedMode,
                packageName = packageName,
                server = server,
                a11y = a11y,
                adapter = adapter,
                virtualFallbackReason = virtualFallbackReason,
            )
        }

        return missingPermissionsOverlayResponse(
            requestedMode = requestedMode,
            packageName = packageName,
            server = server,
            shizukuReady = shizukuReady,
            a11y = a11y,
            overlayGranted = adapter.isOverlayPermissionGranted(),
            extraReason = null,
        )
    }

    private fun launchViaLocalAccessibility(
        requestedMode: String,
        packageName: String,
        server: String,
        a11y: LaunchLocalAccessibilityState,
        adapter: AgentLaunchGameAdapter,
        virtualFallbackReason: String?,
    ): AgentLaunchGameResponse {
        adapter.updateLocalAccessibilityOverlayState(active = true)
        adapter.refreshRunControls()
        val alreadyForeground = a11y.foregroundPackage.trim() == packageName
        if (!alreadyForeground) {
            val started = runCatching { adapter.startActivityLaunchGame(packageName) }
            if (started.isFailure) {
                return AgentLaunchGameResponse(
                    ok = false,
                    accepted = false,
                    code = CODE_LAUNCH_FAILED,
                    message = started.exceptionOrNull()?.message
                        ?: "Unable to launch $packageName via Android launcher intent",
                    requestedMode = requestedMode,
                    effectiveMode = MODE_OVERLAY,
                    backend = BACKEND_LOCAL_ACCESSIBILITY,
                    overlayShown = true,
                    packageName = packageName,
                    server = server,
                    displayId = 0,
                    captureSession = a11y.session,
                    width = a11y.width,
                    height = a11y.height,
                )
            }
        }
        val message = when {
            alreadyForeground -> "Reusing active accessibility overlay and foreground $packageName"
            virtualFallbackReason != null ->
                "Shizuku unavailable; launched $packageName on main display with accessibility floating overlay"
            else -> "Launched $packageName on main display with accessibility floating overlay"
        }
        return AgentLaunchGameResponse(
            ok = true,
            accepted = true,
            code = CODE_OK,
            message = message,
            requestedMode = requestedMode,
            effectiveMode = MODE_OVERLAY,
            backend = BACKEND_LOCAL_ACCESSIBILITY,
            reused = alreadyForeground,
            overlayShown = true,
            packageName = packageName,
            server = server,
            displayId = 0,
            captureSession = a11y.session,
            width = a11y.width,
            height = a11y.height,
        )
    }

    private fun missingPermissionsOverlayResponse(
        requestedMode: String,
        packageName: String,
        server: String,
        shizukuReady: Boolean,
        a11y: LaunchLocalAccessibilityState,
        overlayGranted: Boolean,
        extraReason: String?,
    ): AgentLaunchGameResponse {
        val missing = buildList {
            if (!shizukuReady) add(PERM_SHIZUKU)
            if (!a11y.accessibilityReady) add(PERM_ACCESSIBILITY)
            if (!a11y.captureReady) add(PERM_SCREEN_CAPTURE)
            if (!overlayGranted && !a11y.accessibilityReady) add(PERM_OVERLAY)
        }
        val hint = buildString {
            if (!extraReason.isNullOrBlank()) {
                append(extraReason)
                append(". ")
            }
            append("Missing required Android permissions (${missing.joinToString(", ")}). ")
            append("Grant Shizuku 13+ permission for automatic launch, or enable FGAA Accessibility Service and start Screen Capture.")
        }
        return AgentLaunchGameResponse(
            ok = false,
            accepted = false,
            code = CODE_MISSING_PERMISSIONS,
            message = hint,
            requestedMode = requestedMode,
            packageName = packageName,
            server = server,
            missingPermissions = missing,
        )
    }

    private fun waitForVirtualConnected(adapter: AgentLaunchGameAdapter): LaunchVirtualSessionState {
        val deadline = adapter.nowMonoMs() + VIRTUAL_CONNECT_TIMEOUT_MS
        while (true) {
            val status = adapter.queryVirtualSessionStatus()
            if (status.connection == "connected") {
                return status
            }
            if (status.connection == "disconnected" && status.error.isNotBlank()) {
                error(status.error)
            }
            if (adapter.nowMonoMs() >= deadline) {
                error(status.error.ifBlank { "Timed out waiting for Shizuku virtual display service connection" })
            }
            adapter.sleepMs(VIRTUAL_POLL_INTERVAL_MS)
        }
    }

    private fun waitForVirtualFrames(adapter: AgentLaunchGameAdapter) {
        val deadline = adapter.nowMonoMs() + VIRTUAL_FRAMES_TIMEOUT_MS
        while (true) {
            val status = adapter.queryVirtualSessionStatus()
            if (status.connection != "connected") {
                error(status.error.ifBlank { "Virtual display service disconnected while waiting for game frames" })
            }
            if (status.displayId < 0) {
                error(status.error.ifBlank { "Virtual display was released while waiting for game frames" })
            }
            if (status.frames > 0L) {
                return
            }
            if (adapter.nowMonoMs() >= deadline) {
                error(status.error.ifBlank { "Timed out waiting for first frame from background virtual display" })
            }
            adapter.sleepMs(VIRTUAL_POLL_INTERVAL_MS)
        }
    }

    private fun waitUntil(
        adapter: AgentLaunchGameAdapter,
        timeoutMs: Long,
        pollIntervalMs: Long,
        predicate: () -> Boolean,
    ): Boolean {
        val deadline = adapter.nowMonoMs() + timeoutMs
        while (true) {
            if (predicate()) return true
            if (adapter.nowMonoMs() >= deadline) return false
            adapter.sleepMs(pollIntervalMs)
        }
    }
}

/** Concrete Android runtime adapter wired to `NativeFgaBridge.launchGameDirectJson`. */
internal class AndroidLaunchGameAdapter(
    private val contextProvider: () -> Context?,
) : AgentLaunchGameAdapter {
    private val mainHandler = Handler(Looper.getMainLooper())

    private fun requireContext(): Context =
        contextProvider() ?: error("FGA Android bridge is not initialized")

    private fun <T> runOnMainSync(timeoutMs: Long = 5_000L, block: () -> T): T {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            return block()
        }
        val latch = CountDownLatch(1)
        var result: T? = null
        var failure: Throwable? = null
        mainHandler.post {
            try {
                result = block()
            } catch (error: Throwable) {
                failure = error
            } finally {
                latch.countDown()
            }
        }
        if (!latch.await(timeoutMs, TimeUnit.MILLISECONDS)) {
            error("Timed out waiting for Android main thread")
        }
        failure?.let {
            if (it is RuntimeException) throw it
            throw IllegalStateException(it.message ?: it.javaClass.simpleName, it)
        }
        @Suppress("UNCHECKED_CAST")
        return result as T
    }

    override fun androidSdkInt(): Int = Build.VERSION.SDK_INT

    override fun nowMonoMs(): Long = SystemClock.elapsedRealtime()

    override fun sleepMs(durationMs: Long) {
        if (durationMs > 0L) {
            Thread.sleep(durationMs)
        }
    }

    override fun isTaskRunning(): Boolean = NativeFgaBridge.isRunning()

    override fun isPackageInstalled(packageName: String): Boolean {
        if (!GameServers.packageNames.containsKey(packageName)) return false
        val pm = requireContext().packageManager
        return runCatching { pm.getLaunchIntentForPackage(packageName) != null }.getOrDefault(false)
    }

    override fun installedFgoPackages(): List<String> {
        val pm = requireContext().packageManager
        return GameServers.packageNames.keys.filter { pkg ->
            runCatching { pm.getLaunchIntentForPackage(pkg) != null }.getOrDefault(false)
        }
    }

    override fun savedOverlayServer(): String =
        runCatching { CurrentPageLauncher.getServer(requireContext()) }.getOrDefault("Cn")

    override fun queryShizukuStatus(): LaunchShizukuStatus {
        val available = runCatching { Shizuku.pingBinder() }.getOrDefault(false)
        val version = if (available) runCatching { Shizuku.getVersion() }.getOrDefault(0) else 0
        val supported = available && version >= 13
        val granted = supported && runCatching {
            Shizuku.checkSelfPermission() == PackageManager.PERMISSION_GRANTED
        }.getOrDefault(false)
        return LaunchShizukuStatus(
            available = available,
            supported = supported,
            granted = granted,
        )
    }

    override fun isOverlayPermissionGranted(): Boolean =
        LocalShizukuCapture.isOverlayPermissionGranted(requireContext())

    override fun grantOverlayViaShizuku(): Boolean {
        val ctx = requireContext()
        if (LocalShizukuCapture.isOverlayPermissionGranted(ctx)) return true
        val wasConnected = LocalShizukuSession.isConnected()
        runCatching {
            if (!wasConnected) {
                LocalShizukuSession.connectAndWait(ctx)
            }
            LocalShizukuSession.grantOwnOverlayPermission()
        }
        var granted = LocalShizukuCapture.isOverlayPermissionGranted(ctx)
        if (!granted) {
            runCatching { Thread.sleep(100L) }
            granted = LocalShizukuCapture.isOverlayPermissionGranted(ctx)
        }
        return granted
    }

    @Suppress("DEPRECATION")
    override fun defaultDisplayLandscapeMetrics(): LaunchDisplayMetrics {
        val ctx = requireContext()
        val dm = ctx.getSystemService(DisplayManager::class.java)
        val display = dm?.getDisplay(Display.DEFAULT_DISPLAY)
        val metrics = DisplayMetrics()
        if (display != null) {
            display.getRealMetrics(metrics)
        } else {
            metrics.setTo(ctx.resources.displayMetrics)
        }
        return AgentLaunchGameOrchestrator.clampVirtualDisplayMetrics(
            rawWidth = metrics.widthPixels,
            rawHeight = metrics.heightPixels,
            rawDensityDpi = metrics.densityDpi,
        )
    }

    override fun queryVirtualCaptureState(): LaunchVirtualCaptureState {
        val cap = VirtualNativeCapture.status()
        val active = cap.optBoolean("active", false)
        val draining = cap.optBoolean("draining", false)
        val sessionJson = if ((active || VirtualDisplaySession.isActive()) && Looper.myLooper() != Looper.getMainLooper()) {
            runCatching { VirtualDisplaySession.status() }.getOrNull()
        } else {
            null
        }
        val displayJson = sessionJson?.optJSONObject("display")
        val gamePkg = displayJson?.optString("gamePackage").orEmpty()
            .ifBlank { VirtualNativeCapture.currentGamePackage() }
        val taskState = displayJson?.optString("gameTaskState").orEmpty()
            .ifBlank { cap.optString("gameTaskState", "") }
        val inputFaulted = cap.optBoolean("inputFaulted", false) ||
            (displayJson?.optBoolean("inputFaulted", false) == true)
        val combinedError = cap.optString("error", "").ifBlank {
            sessionJson?.optString("error", "").orEmpty().ifBlank {
                displayJson?.optString("error", "").orEmpty()
            }
        }
        return LaunchVirtualCaptureState(
            active = active,
            draining = draining,
            session = cap.optInt("session", -1),
            displayId = cap.optInt("display_id", -1),
            generation = displayJson?.optLong("generation", 0L) ?: 0L,
            width = cap.optInt("width", 0),
            height = cap.optInt("height", 0),
            awaitingFreshFrame = cap.optBoolean("awaitingFreshFrame", false),
            gamePackage = gamePkg,
            gameTaskState = taskState,
            inputFaulted = inputFaulted,
            error = combinedError,
        )
    }

    override fun isVirtualSessionActive(): Boolean = VirtualDisplaySession.isActive()

    override fun virtualConnect() {
        val ctx = requireContext()
        runOnMainSync(5_000L) {
            VirtualDisplaySession.connect(ctx)
        }
    }

    override fun queryVirtualSessionStatus(): LaunchVirtualSessionState {
        val status = VirtualDisplaySession.status()
        val display = status.optJSONObject("display")
        return LaunchVirtualSessionState(
            connection = status.optString("connection", "disconnected"),
            displayId = display?.optInt("displayId", -1) ?: -1,
            generation = display?.optLong("generation", 0L) ?: 0L,
            width = display?.optInt("width", 0) ?: 0,
            height = display?.optInt("height", 0) ?: 0,
            frames = display?.optLong("frames", 0L) ?: 0L,
            gamePackage = display?.optString("gamePackage", "") ?: "",
            gameTaskState = display?.optString("gameTaskState", "") ?: "",
            inputFaulted = display?.optBoolean("inputFaulted", false) == true || status.optBoolean("inputFaulted", false),
            error = status.optString("error", "").ifBlank { display?.optString("error", "") ?: "" },
        )
    }

    override fun virtualCreate(
        width: Int,
        height: Int,
        densityDpi: Int,
        compatibleOnly: Boolean,
    ): LaunchVirtualSessionState {
        val created = VirtualDisplaySession.create(width, height, densityDpi, compatibleOnly)
        val display = created.optJSONObject("display")
        return LaunchVirtualSessionState(
            connection = created.optString("connection", "connected"),
            displayId = display?.optInt("displayId", -1) ?: -1,
            generation = display?.optLong("generation", 0L) ?: 0L,
            width = display?.optInt("width", width) ?: width,
            height = display?.optInt("height", height) ?: height,
            frames = display?.optLong("frames", 0L) ?: 0L,
            gamePackage = display?.optString("gamePackage", "") ?: "",
            gameTaskState = display?.optString("gameTaskState", "") ?: "",
            inputFaulted = display?.optBoolean("inputFaulted", false) == true || created.optBoolean("inputFaulted", false),
            error = created.optString("error", ""),
        )
    }

    override fun virtualLaunchGame(generation: Long, packageName: String): LaunchVirtualSessionState {
        val launched = VirtualDisplaySession.launchGame(generation, packageName)
        val display = launched.optJSONObject("display")
        return LaunchVirtualSessionState(
            connection = launched.optString("connection", "connected"),
            displayId = display?.optInt("displayId", -1) ?: -1,
            generation = display?.optLong("generation", generation) ?: generation,
            width = display?.optInt("width", 0) ?: 0,
            height = display?.optInt("height", 0) ?: 0,
            frames = display?.optLong("frames", 0L) ?: 0L,
            gamePackage = display?.optString("gamePackage", packageName) ?: packageName,
            gameTaskState = display?.optString("gameTaskState", "") ?: "",
            inputFaulted = display?.optBoolean("inputFaulted", false) == true || launched.optBoolean("inputFaulted", false),
            error = launched.optString("error", ""),
        )
    }

    override fun virtualCaptureStart(generation: Long): LaunchVirtualCaptureState {
        val cap = VirtualNativeCapture.start(generation)
        return LaunchVirtualCaptureState(
            active = cap.optBoolean("active", false),
            draining = cap.optBoolean("draining", false),
            session = cap.optInt("session", -1),
            displayId = cap.optInt("display_id", -1),
            generation = generation,
            width = cap.optInt("width", 0),
            height = cap.optInt("height", 0),
            awaitingFreshFrame = cap.optBoolean("awaitingFreshFrame", false),
            gamePackage = VirtualNativeCapture.currentGamePackage(),
            gameTaskState = cap.optString("gameTaskState", ""),
            inputFaulted = cap.optBoolean("inputFaulted", false),
            error = cap.optString("error", ""),
        )
    }

    override fun virtualDisconnect() {
        runOnMainSync(5_000L) {
            VirtualDisplaySession.disconnect()
        }
    }

    override fun queryLocalShizukuState(): LaunchLocalShizukuState {
        val ctx = requireContext()
        val status = LocalShizukuCapture.status(ctx)
        val liveFg = if (status.optBoolean("active", false) && LocalShizukuSession.isConnected()) {
            runCatching { LocalShizukuSession.status().optString("foregroundPkg", "") }
                .getOrDefault("")
                .ifBlank { LocalShizukuCapture.currentForegroundPackage() }
        } else {
            LocalShizukuCapture.currentForegroundPackage()
        }
        return LaunchLocalShizukuState(
            active = status.optBoolean("active", false),
            draining = status.optBoolean("draining", false),
            session = status.optInt("session", -1),
            width = status.optInt("width", 0),
            height = status.optInt("height", 0),
            overlayGranted = status.optBoolean("overlayGranted", false),
            foregroundPackage = liveFg,
            error = status.optString("error", ""),
        )
    }

    override fun startLocalShizukuCapture(
        preferredTier: Int,
        foregroundAppGuardEnabled: Boolean,
        targetPackage: String,
    ): LaunchLocalShizukuState {
        val ctx = requireContext()
        val started = LocalShizukuCapture.start(
            context = ctx,
            preferredTier = preferredTier,
            foregroundAppGuardEnabled = foregroundAppGuardEnabled,
            targetPackage = targetPackage,
        )
        return LaunchLocalShizukuState(
            active = started.optBoolean("active", false),
            draining = started.optBoolean("draining", false),
            session = started.optInt("session", -1),
            width = started.optInt("width", 0),
            height = started.optInt("height", 0),
            overlayGranted = started.optBoolean("overlayGranted", false),
            foregroundPackage = LocalShizukuCapture.currentForegroundPackage(),
            error = started.optString("error", ""),
        )
    }

    override fun setLocalShizukuTargetPackage(targetPackage: String) {
        LocalShizukuCapture.setTargetPackage(targetPackage)
    }

    override fun stopLocalShizukuCapture() {
        LocalShizukuCapture.stop()
    }

    override fun localShizukuLaunchGame(packageName: String) {
        LocalShizukuCapture.launchGame(packageName)
    }

    override fun queryLocalAccessibilityState(): LaunchLocalAccessibilityState {
        val (a11yReady, fault) = runCatching {
            runOnMainSync(2_000L) {
                val service = LocalInputService.instance
                if (service == null) {
                    false to ""
                } else {
                    val health = service.health()
                    val f = health.optString("fault", "")
                    f.isEmpty() to f
                }
            }
        }.getOrDefault(false to "Unable to query accessibility service")

        val captureInstance = LocalCaptureService.instance
        val captureRequested = LocalCaptureService.requested
        val capStatus = LocalCaptureService.status()
        val session = capStatus.optInt("session", -1)
        val width = capStatus.optInt("width", 0)
        val height = capStatus.optInt("height", 0)
        val captureReady = captureInstance != null && !captureRequested && session >= 0 && width > 0 && height > 0
        return LaunchLocalAccessibilityState(
            accessibilityReady = a11yReady,
            captureReady = captureReady,
            captureActiveOrRequested = captureInstance != null || captureRequested,
            session = session,
            width = width,
            height = height,
            foregroundPackage = RunControlsCoordinator.currentForegroundPackage(),
            fault = fault,
        )
    }

    override fun stopLocalCapture() {
        runOnMainSync(5_000L) {
            LocalCaptureService.cancel()
        }
    }

    override fun updateLocalShizukuOverlayState(active: Boolean, overlayGranted: Boolean) {
        RunControlsCoordinator.updateLocalShizukuOverlayState(active = active, overlayGranted = overlayGranted)
    }

    override fun updateLocalAccessibilityOverlayState(active: Boolean) {
        RunControlsCoordinator.updateLocalAccessibilityOverlayState(active = active)
    }

    override fun refreshRunControls() {
        RunControlsCoordinator.refresh()
    }

    override fun startActivityLaunchGame(packageName: String) {
        require(GameServers.packageNames.containsKey(packageName)) {
            "Unsupported game package: $packageName"
        }
        val ctx = requireContext()
        val intent = checkNotNull(ctx.packageManager.getLaunchIntentForPackage(packageName)) {
            "FGO package '$packageName' is not installed"
        }
        intent.flags = (intent.flags and Intent.FLAG_ACTIVITY_MULTIPLE_TASK.inv()) or Intent.FLAG_ACTIVITY_NEW_TASK
        ctx.startActivity(intent)
    }
}
