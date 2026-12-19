package io.github.heptagon196.fgaa

import android.app.Activity
import android.content.Intent
import android.provider.Settings
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.annotation.InvokeArg
import androidx.core.view.WindowCompat
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin

@InvokeArg
class RecordingNameArgs { var name = "" }

@InvokeArg
class SkillValidationArgs { var command = "" }

@InvokeArg
class FgaPauseArgs { var instanceId = ""; var nativeTaskId = 0L; var paused = false }

@InvokeArg
class FgaStopAfterRunArgs { var instanceId = ""; var nativeTaskId = 0L; var enabled = false }

@InvokeArg
class SystemThemeArgs { var dark = false }

@InvokeArg
class NativeReleaseArgs { var generation = 0L }

@InvokeArg
class VirtualDisplayArgs { var width = 1280; var height = 720; var density = 160; var generation = 0L; var compatibleOnly = false }

@InvokeArg
class VirtualGameArgs { var generation = 0L; var packageName = "" }

@InvokeArg
class NativeStartGameArgs {
    var captureSession = -1; var inputGeneration = 0L; var displayId = -1; var packageName = ""
}

@InvokeArg
class VirtualTouchArgs {
    var generation = 0L; var method = 6; var contact = 0; var x = 0; var y = 0
    var width = 0; var height = 0
}

@InvokeArg
class TapTimingExperimentArgs {
    var mode = "BASELINE"
}

@InvokeArg
class DiagnosticsExportArgs {
    var includeScreenshot = false
    var resourceVersion = ""
    var taskPhase = ""
    var stopReason = ""
}

@InvokeArg
class RepairResourcesArgs {
    var bundlePath = ""
}

@InvokeArg
class CheckResourceUpdateArgs {
    var manual = false
    var updateSourceUrl = ""
    var chaldeaDataVersion = ""
    var maaRuntimeVersion = ""
}

@InvokeArg
class TaskSupervisorCancelArgs {
    var reason = "user_requested"
}

/** Native libraries are installed by Android, independently of app data/resources. */
@TauriPlugin
class AndroidRuntimePlugin(private val activity: Activity) : Plugin(activity) {
    @Command
    fun validateFgaSkill(invoke: Invoke) {
        try {
            val args = invoke.parseArgs(SkillValidationArgs::class.java)
            io.github.fgaa.host.SkillCommandValidation.validate(args.command)
            invoke.resolve(JSObject().put("valid", true))
        } catch (error: Exception) { invoke.reject(error.message) }
    }
    @Command
    fun setFgaStopAfterRun(invoke: Invoke) {
        try {
            val args = invoke.parseArgs(FgaStopAfterRunArgs::class.java)
            check(NativeFgaBridge.setStopAfterRun(args.instanceId, args.nativeTaskId, args.enabled)) {
                "FGA battle is no longer available for runtime control"
            }
            invoke.resolve()
        } catch (error: Exception) { invoke.reject(error.message) }
    }
    @Command
    fun setFgaPaused(invoke: Invoke) {
        try {
            val args = invoke.parseArgs(FgaPauseArgs::class.java)
            check(NativeFgaBridge.setPaused(args.instanceId, args.nativeTaskId, args.paused)) {
                "FGA task is no longer available for pause control"
            }
            invoke.resolve()
        } catch (error: Exception) { invoke.reject(error.message) }
    }
    @Command
    fun openRecording(invoke: Invoke) {
        try {
            val name = invoke.parseArgs(RecordingNameArgs::class.java).name
            RecordingPlaybackActivity.recordingFile(activity, name)
            activity.startActivity(Intent(activity, RecordingPlaybackActivity::class.java).putExtra("recording", name))
            invoke.resolve()
        } catch (error: Exception) { invoke.reject(error.message) }
    }    @Command
    fun virtualGames(invoke: Invoke) {
        Thread { try {
            val games = org.json.JSONArray()
            val manager = activity.packageManager
            for ((packageName, server) in io.github.fate_grand_automata.scripts.enums.GameServers.packageNames) {
                if (manager.getLaunchIntentForPackage(packageName) != null) {
                    @Suppress("DEPRECATION") val info = manager.getApplicationInfo(packageName, 0)
                    games.put(JSObject().put("packageName", packageName).put("server", server.serialize())
                        .put("label", manager.getApplicationLabel(info).toString()))
                }
            }
            invoke.resolve(JSObject().put("games", games))
        } catch (error: Exception) { invoke.reject(error.message) } }.start()
    }
    @Command
    fun virtualLaunchGame(invoke: Invoke) {
        val args = invoke.parseArgs(VirtualGameArgs::class.java)
        Thread { try {
            check(!NativeFgaBridge.isRunning()) { "Stop the running task before launching a game" }
            invoke.resolve(VirtualDisplaySession.launchGame(args.generation, args.packageName)) }
            catch (error: Exception) { invoke.reject(error.message) } }.start()
    }
    @Command
    fun virtualCaptureStart(invoke: Invoke) {
        val args = invoke.parseArgs(VirtualDisplayArgs::class.java)
        Thread { try { invoke.resolve(VirtualNativeCapture.start(args.generation)) }
            catch (error: Exception) { invoke.reject(error.message) } }.start()
    }
    @Command
    fun virtualCaptureStop(invoke: Invoke) { invoke.resolve(VirtualNativeCapture.stop()) }
    @Command
    fun virtualCaptureStatus(invoke: Invoke) { invoke.resolve(VirtualNativeCapture.status()) }
    @Command
    fun virtualConnect(invoke: Invoke) { activity.runOnUiThread {
        try {
            if (android.os.Build.VERSION.SDK_INT >= 33 && activity.checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS)
                != android.content.pm.PackageManager.PERMISSION_GRANTED)
                activity.requestPermissions(arrayOf(android.Manifest.permission.POST_NOTIFICATIONS), 30)
            invoke.resolve(VirtualDisplaySession.connect(activity.applicationContext))
        } catch (error: Exception) { invoke.reject(error.message) }
    } }
    @Command
    fun virtualDisconnect(invoke: Invoke) { activity.runOnUiThread { invoke.resolve(VirtualDisplaySession.disconnect()) } }
    @Command
    fun virtualStatus(invoke: Invoke) { Thread {
        try { invoke.resolve(VirtualDisplaySession.status()) } catch (error: Exception) { invoke.reject(error.message) }
    }.start() }
    @Command
    fun virtualCreate(invoke: Invoke) {
        val args = invoke.parseArgs(VirtualDisplayArgs::class.java)
        // Keep the device density for resolution presets too: changing density
        // during task migration can recreate Unity and terminate its process.
        if (args.density == 0) {
            val metrics = android.util.DisplayMetrics()
            @Suppress("DEPRECATION")
            activity.windowManager.defaultDisplay.getRealMetrics(metrics)
            if (args.width == 0 && args.height == 0) {
                args.width = maxOf(metrics.widthPixels, metrics.heightPixels)
                args.height = minOf(metrics.widthPixels, metrics.heightPixels)
            }
            args.density = metrics.densityDpi
        }
        Thread { try { invoke.resolve(VirtualDisplaySession.create(args.width, args.height, args.density, args.compatibleOnly)) }
            catch (error: Exception) { invoke.reject(error.message) } }.start()
    }
    @Command
    fun virtualTouch(invoke: Invoke) {
        val request = invoke.parseArgs(VirtualTouchArgs::class.java)
        val args = LocalTouchArgs().apply {
            method = request.method; contact = request.contact; x = request.x; y = request.y
            width = request.width; height = request.height
        }
        Thread { try { invoke.resolve(VirtualDisplaySession.touch(request.generation, args)) }
            catch (error: Exception) { invoke.reject(error.message) } }.start()
    }
    @Command
    fun virtualCancelTouches(invoke: Invoke) {
        val args = invoke.parseArgs(VirtualDisplayArgs::class.java)
        Thread { try { invoke.resolve(VirtualDisplaySession.cancelTouches(args.generation)) }
            catch (error: Exception) { invoke.reject(error.message) } }.start()
    }
    @Command
    fun virtualFrame(invoke: Invoke) {
        val args = invoke.parseArgs(VirtualDisplayArgs::class.java)
        Thread { try {
            val frame = VirtualDisplaySession.frame(args.generation)
            val crc = java.util.zip.CRC32().apply { update(frame.bgr) }
            val center = (frame.height / 2 * frame.width + frame.width / 2) * 3
            invoke.resolve(JSObject().put("generation", frame.generation).put("sequence", frame.sequence)
                .put("width", frame.width).put("height", frame.height).put("bytes", frame.bgr.size)
                .put("crc32", crc.value).put("centerBgr", org.json.JSONArray((0..2).map { frame.bgr[center + it].toInt() and 255 })))
        } catch (error: Exception) { invoke.reject(error.message) } }.start()
    }
    @Command
    fun virtualRelease(invoke: Invoke) {
        val args = invoke.parseArgs(VirtualDisplayArgs::class.java)
        Thread { try { invoke.resolve(VirtualDisplaySession.release(args.generation)) }
            catch (error: Exception) { invoke.reject(error.message) } }.start()
    }
    @Command
    fun shizukuStatus(invoke: Invoke) { activity.runOnUiThread {
        try { invoke.resolve(ShizukuAccess.status()) } catch (error: Exception) { invoke.reject(error.message) }
    } }
    @Command
    fun shizukuRequest(invoke: Invoke) { activity.runOnUiThread {
        try { invoke.resolve(ShizukuAccess.request()) } catch (error: Exception) { invoke.reject(error.message) }
    } }
    override fun load(webView: android.webkit.WebView) {
        NativeFgaBridge.install(activity.applicationContext)
    }
    @Command
    fun systemTheme(invoke: Invoke) {
        val args = invoke.parseArgs(SystemThemeArgs::class.java)
        activity.runOnUiThread {
            try {
                val bars = WindowCompat.getInsetsController(activity.window, activity.window.decorView)
                bars.isAppearanceLightStatusBars = !args.dark
                bars.isAppearanceLightNavigationBars = !args.dark
                invoke.resolve()
            } catch (error: Exception) { invoke.reject(error.message) }
        }
    }
    @Command
    fun captureStatus(invoke: Invoke) { invoke.resolve(LocalCaptureService.status()) }

    @Command
    fun capturePreview(invoke: Invoke) {
        Thread {
            try {
                val frame = LocalCaptureService.latestFrame()
                val colors = IntArray(frame.width * frame.height) { i ->
                    val offset = i * 3
                    (0xff shl 24) or ((frame.bgr[offset + 2].toInt() and 255) shl 16) or
                        ((frame.bgr[offset + 1].toInt() and 255) shl 8) or (frame.bgr[offset].toInt() and 255)
                }
                val bitmap = android.graphics.Bitmap.createBitmap(colors, frame.width, frame.height, android.graphics.Bitmap.Config.ARGB_8888)
                val bytes = java.io.ByteArrayOutputStream()
                try { bitmap.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, bytes) }
                finally { bitmap.recycle() }
                invoke.resolve(JSObject().put("width", frame.width).put("height", frame.height)
                    .put("png", android.util.Base64.encodeToString(bytes.toByteArray(), android.util.Base64.NO_WRAP)))
            } catch (error: Exception) { invoke.reject(error.message) }
        }.start()
    }

    @Command
    fun startCapture(invoke: Invoke) {
        activity.runOnUiThread {
            if (LocalCaptureService.begin()) {
                try { activity.startActivity(Intent(activity, CapturePermissionActivity::class.java)
                    .putExtra("requestId", LocalCaptureService.requestId)) }
                catch (error: Exception) { LocalCaptureService.fail(error.message ?: "Unable to request capture") }
            }
            invoke.resolve(LocalCaptureService.status())
        }
    }

    @Command
    fun stopCapture(invoke: Invoke) {
        activity.runOnUiThread { LocalCaptureService.cancel(); invoke.resolve(LocalCaptureService.status()) }
    }

    @Command
    fun nativeControllerConfig(invoke: Invoke) {
        activity.runOnUiThread {
            try {
                if (VirtualNativeCapture.active()) {
                    val virtualStatus = VirtualNativeCapture.status()
                    check(!virtualStatus.optBoolean("awaitingFreshFrame", false)) {
                        "Waiting for a fresh virtual display frame before connecting"
                    }
                    invoke.resolve(virtualStatus.put("library_path", activity.applicationInfo.nativeLibraryDir + "/libmxu_lib.so"))
                    return@runOnUiThread
                }
                val service = LocalInputService.instance ?: error("Enable FGAA local input first")
                val health = service.health()
                check(!health.getBoolean("pending") && health.getInt("heldContacts") == 0 && health.getString("fault").isEmpty()) {
                    "Release pending or uncertain input before connecting"
                }
                val captureStatus = LocalCaptureService.status()
                val session = captureStatus.getInt("session")
                val frame = LocalCaptureService.latestFrame()
                val size = service.dimensions()
                val orientation = service.rotation()
                check(frame.width == size.widthPixels && frame.height == size.heightPixels) { "Display dimensions changed" }
                val validation = LocalCaptureService.validateInput(session, 0, frame.width, frame.height, orientation)
                if (validation is GeometryValidation.Rejected) error(validation.reason)
                invoke.resolve(JSObject().put("library_path", activity.applicationInfo.nativeLibraryDir + "/libmxu_lib.so")
                    .put("session", session)
                    .put("width", frame.width).put("height", frame.height).put("display_id", 0)
                    .put("orientation", orientation))
            } catch (error: Exception) { invoke.reject(error.message) }
        }
    }
    @Command
    fun libraryDirectory(invoke: Invoke) {
        invoke.resolve(JSObject().put("path", activity.applicationInfo.nativeLibraryDir))
    }
    @Command
    fun inputStatus(invoke: Invoke) {
        activity.runOnUiThread {
        try {
            val service = LocalInputService.instance
            val dimensions = service?.dimensions()
            invoke.resolve((service?.health() ?: JSObject()).put("enabled", service != null).put("displayId", 0)
                .put("width", dimensions?.widthPixels ?: 0).put("height", dimensions?.heightPixels ?: 0))
        } catch (error: Exception) { invoke.reject(error.message) }
        }
    }
    @Command
    fun touch(invoke: Invoke) {
        val service = LocalInputService.instance
        if (service == null) { invoke.reject("Enable FGAA local input in Android accessibility settings"); return }
        service.touch(invoke.parseArgs(LocalTouchArgs::class.java)) { error ->
            if (error == null) invoke.resolve() else invoke.reject(error)
        }
    }
    @Command
    fun nativeTouch(invoke: Invoke) {
        val args = invoke.parseArgs(LocalTouchArgs::class.java).apply { requiresCapture = true }
        if (args.displayId > 0) {
            Thread { try { VirtualNativeCapture.touch(args); invoke.resolve() }
                catch (error: Exception) { invoke.reject(error.message) } }.start()
            return
        }
        val service = LocalInputService.instance
        if (service == null) { invoke.reject("Enable FGAA local input in Android accessibility settings"); return }
        if (args.captureSession < 0 || args.inputGeneration <= 0) { invoke.reject("Native controller input permission is missing"); return }
        service.touch(args) { error -> if (error == null) invoke.resolve() else invoke.reject(error) }
    }
    @Command
    fun nativeStartGame(invoke: Invoke) {
        val args = invoke.parseArgs(NativeStartGameArgs::class.java)
        if (args.packageName != "com.bilibili.fatego") { invoke.reject("Unsupported game package"); return }
        if (args.displayId > 0) {
            Thread { try { VirtualNativeCapture.startGame(args); invoke.resolve() }
                catch (error: Exception) { invoke.reject(error.message) } }.start()
            return
        }
        activity.runOnUiThread {
            try {
                check(args.displayId == 0 && NativeFrameBridge.authorized(args.captureSession, args.inputGeneration)) {
                    "Native input permission was revoked"
                }
                check(LocalCaptureService.status().getInt("session") == args.captureSession) { "Capture session changed" }
                val intent = checkNotNull(activity.packageManager.getLaunchIntentForPackage(args.packageName)) { "FGO is not installed" }
                activity.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                invoke.resolve()
            } catch (error: Exception) { invoke.reject(error.message) }
        }
    }
    @Command
    fun releaseNativeTouches(invoke: Invoke) {
        val args = invoke.parseArgs(NativeReleaseArgs::class.java)
        // Never fall through to LocalInputService on display 0 if virtual capture owns or
        // just stopped/drained this native input generation.
        if (VirtualNativeCapture.active() || VirtualNativeCapture.isDraining() || CaptureOwnerTracker.isVirtualOwner()) {
            Thread { try { VirtualNativeCapture.releaseTouches(args.generation); invoke.resolve() }
                catch (error: Exception) { invoke.reject(error.message) } }.start()
            return
        }
        activity.runOnUiThread {
            // A delayed cleanup from an older controller must not release a new owner's touches.
            if (!NativeFrameBridge.releaseRequired(args.generation)) { invoke.resolve(); return@runOnUiThread }
            val service = LocalInputService.instance
            if (service == null) { invoke.resolve(); return@runOnUiThread }
            service.releaseWhenIdle(allowed = { NativeFrameBridge.releaseRequired(args.generation) }) {
                error -> if (error == null) invoke.resolve() else invoke.reject(error)
            }
        }
    }
    @Command
    fun releaseTouches(invoke: Invoke) {
        val service = LocalInputService.instance
        if (service == null) { invoke.reject("Local input service is disconnected"); return }
        service.releaseWhenIdle { error -> if (error == null) invoke.resolve() else invoke.reject(error) }
    }
    @Command
    fun openInputSettings(invoke: Invoke) {
        activity.runOnUiThread {
            try { activity.startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)); invoke.resolve() }
            catch (error: Exception) { invoke.reject(error.message) }
        }
    }
    @Command
    fun gesture(invoke: Invoke) {
        val service = LocalInputService.instance
        if (service == null) { invoke.reject("Enable FGAA local input in Android accessibility settings"); return }
        service.gesture(invoke.parseArgs(LocalGestureArgs::class.java)) { error ->
            if (error == null) invoke.resolve() else invoke.reject(error)
        }
    }

    @Command
    fun tapTelemetryStatus(invoke: Invoke) {
        try {
            invoke.resolve(JSObject(TapRuntimeTelemetry.collector.summary().toJson().toString()))
        } catch (error: Exception) {
            invoke.reject(error.message)
        }
    }

    @Command
    fun setTapTimingExperiment(invoke: Invoke) {
        try {
            val args = invoke.parseArgs(TapTimingExperimentArgs::class.java)
            val mode = TapTimingMode.valueOf(args.mode.trim().uppercase())
            TapRuntimeTelemetry.collector.setExperimentMode(mode)
            invoke.resolve(JSObject(TapRuntimeTelemetry.collector.summary().toJson().toString()))
        } catch (error: Exception) {
            invoke.reject(error.message ?: "Unsupported tap timing experiment mode")
        }
    }

    @Command
    fun resetTapTelemetry(invoke: Invoke) {
        try {
            TapRuntimeTelemetry.collector.reset()
            invoke.resolve(JSObject(TapRuntimeTelemetry.collector.summary().toJson().toString()))
        } catch (error: Exception) {
            invoke.reject(error.message)
        }
    }

    @Command
    fun screensaverStatus(invoke: Invoke) {
        activity.runOnUiThread {
            try {
                invoke.resolve(JSObject(ScreensaverRuntime.statusJson().toString()))
            } catch (error: Exception) {
                invoke.reject(error.message)
            }
        }
    }

    @Command
    fun screensaverStart(invoke: Invoke) {
        activity.runOnUiThread {
            try {
                val snapshot = ScreensaverRuntime.activate(activity)
                invoke.resolve(JSObject(snapshot.toJson().toString()))
            } catch (error: Exception) {
                invoke.reject(error.message)
            }
        }
    }

    @Command
    fun screensaverStop(invoke: Invoke) {
        activity.runOnUiThread {
            try {
                val snapshot = ScreensaverRuntime.deactivate(ScreensaverExitReason.USER_WAKE)
                invoke.resolve(JSObject(snapshot.toJson().toString()))
            } catch (error: Exception) {
                invoke.reject(error.message)
            }
        }
    }

    @Command
    fun exportDiagnostics(invoke: Invoke) {
        val args = invoke.parseArgs(DiagnosticsExportArgs::class.java)
        Thread {
            try {
                val virtualCapture = VirtualNativeCapture.status()
                val localCapture = LocalCaptureService.status()
                val virtualService = runCatching { VirtualDisplaySession.status() }.getOrNull()
                val virtualDisplay = virtualService?.optJSONObject("display")
                val virtualCaptureActive = virtualCapture.optBoolean("active", false)
                val usingVirtual = virtualCaptureActive ||
                    (virtualDisplay != null && virtualDisplay.optInt("displayId", -1) > 0)
                val usingLocal = !usingVirtual && localCapture.optBoolean("active", false)

                val authorizationMode = when {
                    usingVirtual -> "shizuku_virtual_display"
                    usingLocal -> "media_projection_accessibility"
                    LocalInputService.instance != null -> "accessibility_only"
                    else -> "none"
                }

                val focusModeName = virtualDisplay?.optString("focusMode")
                    ?.ifEmpty { virtualCapture.optString("focusMode") }
                    ?: virtualCapture.optString("focusMode")
                val requestedFocusModeName = virtualDisplay?.optString("requestedFocusMode").orEmpty()
                val focusMode = runCatching { VirtualDisplayFocusMode.valueOf(focusModeName) }.getOrNull()
                val requestedFocusMode = runCatching { VirtualDisplayFocusMode.valueOf(requestedFocusModeName) }.getOrNull()

                val healthSource = when {
                    virtualCaptureActive -> virtualCapture
                    usingVirtual && virtualDisplay != null -> virtualDisplay
                    else -> localCapture
                }
                val healthState = runCatching {
                    CaptureHealthState.valueOf(healthSource.optString("healthState"))
                }.getOrDefault(CaptureHealthState.DISCONNECTED)
                val recoveryAction = runCatching {
                    CaptureRecoveryAction.valueOf(healthSource.optString("recoveryAction"))
                }.getOrDefault(CaptureRecoveryAction.NONE)

                val screenshot = if (args.includeScreenshot) {
                    buildOptionalDiagnosticsScreenshot(usingVirtual, virtualDisplay?.optLong("generation", 0L) ?: 0L)
                } else {
                    null
                }

                val resolvedDisplayId = if (usingVirtual) {
                    virtualCapture.optInt("display_id", -1).takeIf { it > 0 }
                        ?: virtualDisplay?.optInt("displayId", -1) ?: -1
                } else if (usingLocal) {
                    0
                } else {
                    -1
                }
                val resolvedGameTaskState = virtualCapture.optString("gameTaskState")
                    .ifEmpty { virtualDisplay?.optString("gameTaskState").orEmpty() }

                val input = AndroidDiagnosticsInput(
                    exportedAtWallMs = System.currentTimeMillis(),
                    appVersionName = BuildConfig.VERSION_NAME,
                    appVersionCode = BuildConfig.VERSION_CODE,
                    resourceVersion = args.resourceVersion,
                    abi = android.os.Build.SUPPORTED_ABIS.firstOrNull().orEmpty(),
                    androidSdkInt = android.os.Build.VERSION.SDK_INT,
                    androidRelease = android.os.Build.VERSION.RELEASE.orEmpty(),
                    authorizationMode = authorizationMode,
                    focusMode = focusMode,
                    requestedFocusMode = requestedFocusMode,
                    focusModeReason = virtualDisplay?.optString("focusModeReason").orEmpty(),
                    displayId = resolvedDisplayId,
                    captureWidth = healthSource.optInt("width", 0),
                    captureHeight = healthSource.optInt("height", 0),
                    captureOrientation = healthSource.optInt("orientation", 0),
                    lastFrameAtMs = healthSource.optLong("lastFrameAtMs", 0L),
                    lastFrameWallMs = healthSource.optLong("lastFrameWallMs", 0L),
                    frameAgeMs = healthSource.optLong("frameAgeMs", -1L),
                    healthState = healthState,
                    recoveryAction = recoveryAction,
                    gameTaskState = resolvedGameTaskState,
                    taskPhase = args.taskPhase.ifBlank { NativeFgaBridge.lastTaskPhase },
                    stopReason = args.stopReason.ifBlank { NativeFgaBridge.lastStopReason.ifBlank { healthSource.optString("error") } },
                    screensaverActive = ScreensaverRuntime.controller.isActive(),
                    tapTelemetry = TapRuntimeTelemetry.collector.summary(),
                    includeScreenshot = args.includeScreenshot,
                    screenshot = screenshot,
                )
                val payload = AndroidDiagnosticsExporter.buildJson(input)
                invoke.resolve(JSObject(payload.toString()))
            } catch (error: Exception) {
                invoke.reject(error.message ?: "Unable to export diagnostics")
            }
        }.start()
    }

    private fun resourceRepairManager(): AndroidResourceRepairManager {
        val dataDir = java.io.File(activity.applicationInfo.dataDir).toPath()
        return AndroidResourceRepairManager(
            resourcesRoot = dataDir.resolve("automation-resources"),
            userDataRoot = dataDir.resolve("data"),
            currentAppVersion = BuildConfig.VERSION_NAME,
            currentAbi = android.os.Build.SUPPORTED_ABIS.firstOrNull().orEmpty().ifEmpty { "arm64-v8a" },
            isTaskRunning = { NativeFgaBridge.isRunning() },
        )
    }

    @Suppress("DEPRECATION")
    private fun apkSigningFingerprint(): String = runCatching {
        val pm = activity.packageManager
        val pkgName = activity.packageName
        val certs: Array<android.content.pm.Signature>? = if (android.os.Build.VERSION.SDK_INT >= 28) {
            val info = pm.getPackageInfo(pkgName, android.content.pm.PackageManager.GET_SIGNING_CERTIFICATES)
            info.signingInfo?.let { if (it.hasMultipleSigners()) it.apkContentsSigners else it.signingCertificateHistory }
        } else {
            pm.getPackageInfo(pkgName, android.content.pm.PackageManager.GET_SIGNATURES).signatures
        }
        val first = certs?.firstOrNull()?.toByteArray() ?: return@runCatching ""
        StorageBoundaryPolicy.sha256Hex(first)
    }.getOrDefault("")

    private fun currentComponentVersions(
        chaldeaDataVersion: String = "",
        maaRuntimeVersion: String = "",
    ): AndroidComponentVersions {
        val manager = resourceRepairManager()
        val activeResVersion = manager.currentPointer()?.activeVersion.orEmpty()
        return AndroidComponentVersions(
            apkVersion = BuildConfig.VERSION_NAME,
            apkVersionCode = BuildConfig.VERSION_CODE,
            abi = android.os.Build.SUPPORTED_ABIS.firstOrNull().orEmpty(),
            signingFingerprint = apkSigningFingerprint(),
            maaRuntimeVersion = maaRuntimeVersion,
            automationResourceVersion = activeResVersion,
            chaldeaDataVersion = chaldeaDataVersion,
        )
    }

    @Command
    fun componentVersions(invoke: Invoke) {
        Thread {
            try {
                val versions = currentComponentVersions()
                invoke.resolve(JSObject(versions.toJson().toString()))
            } catch (error: Exception) {
                invoke.reject(error.message ?: "Unable to read component versions")
            }
        }.start()
    }

    @Command
    fun repairAutomationResources(invoke: Invoke) {
        val args = invoke.parseArgs(RepairResourcesArgs::class.java)
        Thread {
            try {
                val manager = resourceRepairManager()
                if (NativeFgaBridge.isRunning()) {
                    val existing = manager.currentPointer()
                    val blocked = ResourceRepairResult.Blocked(
                        code = "task_running_repair_blocked",
                        message = "Stop the running automation task before repairing or updating resources",
                        activeVersion = existing?.activeVersion,
                        previousGoodVersion = existing?.previousGoodVersion,
                    )
                    invoke.resolve(JSObject(blocked.toJson().toString()))
                    return@Thread
                }
                val bundleFile = java.io.File(args.bundlePath)
                require(args.bundlePath.isNotBlank() && bundleFile.isFile) {
                    "Automation resource repair bundle is missing"
                }
                val source = ZipResourceBundleSource(openBytes = { bundleFile.readBytes() })
                val result = manager.repairOrInstall(source)
                invoke.resolve(JSObject(result.toJson().toString()))
            } catch (error: Exception) {
                invoke.reject(error.message ?: "Unable to repair automation resources")
            }
        }.start()
    }

    @Command
    fun rollbackAutomationResources(invoke: Invoke) {
        Thread {
            try {
                val result = resourceRepairManager().rollback()
                invoke.resolve(JSObject(result.toJson().toString()))
            } catch (error: Exception) {
                invoke.reject(error.message ?: "Unable to roll back automation resources")
            }
        }.start()
    }

    @Command
    fun checkAutomationResourceUpdate(invoke: Invoke) {
        val args = invoke.parseArgs(CheckResourceUpdateArgs::class.java)
        Thread {
            try {
                val local = currentComponentVersions(
                    chaldeaDataVersion = args.chaldeaDataVersion,
                    maaRuntimeVersion = args.maaRuntimeVersion,
                )
                val source = UpdateSourceConfig(manifestUrl = args.updateSourceUrl.ifBlank { null })
                val result = if (args.manual) {
                    AndroidComponentVersionRegistry.checkManually(source, local)
                } else {
                    AndroidComponentVersionRegistry.checkOnStartup(source, local)
                }
                invoke.resolve(JSObject(result.toJson().toString()))
            } catch (error: Exception) {
                invoke.reject(error.message ?: "Unable to check automation resource updates")
            }
        }.start()
    }

    @Command
    fun taskSupervisorStatus(invoke: Invoke) {
        try {
            val snapshot = NativeTaskSupervisorRuntime.supervisor.restoreRecoverySnapshot()
            invoke.resolve(JSObject(snapshot.toJson().toString()))
        } catch (error: Exception) {
            invoke.reject(error.message ?: "Unable to read native task supervisor status")
        }
    }

    @Command
    fun taskSupervisorCancel(invoke: Invoke) {
        try {
            val args = invoke.parseArgs(TaskSupervisorCancelArgs::class.java)
            val snapshot = NativeTaskSupervisorRuntime.requestCancel(args.reason.ifBlank { "user_requested" })
            invoke.resolve(JSObject(snapshot.toJson().toString()))
        } catch (error: Exception) {
            invoke.reject(error.message ?: "Unable to cancel supervised task")
        }
    }

    private fun buildOptionalDiagnosticsScreenshot(
        usingVirtual: Boolean,
        virtualGeneration: Long,
    ): DiagnosticsScreenshotAttachment? = runCatching {
        val (w, h, bgr) = if (usingVirtual && virtualGeneration > 0L) {
            val frame = VirtualDisplaySession.frame(virtualGeneration)
            Triple(frame.width, frame.height, frame.bgr)
        } else {
            val frame = LocalCaptureService.latestFrame()
            Triple(frame.width, frame.height, frame.bgr)
        }
        val colors = IntArray(w * h) { i ->
            val offset = i * 3
            (0xff shl 24) or ((bgr[offset + 2].toInt() and 255) shl 16) or
                ((bgr[offset + 1].toInt() and 255) shl 8) or (bgr[offset].toInt() and 255)
        }
        val bitmap = android.graphics.Bitmap.createBitmap(colors, w, h, android.graphics.Bitmap.Config.ARGB_8888)
        val out = java.io.ByteArrayOutputStream()
        try {
            bitmap.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, out)
        } finally {
            bitmap.recycle()
        }
        val pngBytes = out.toByteArray()
        val digest = java.security.MessageDigest.getInstance("SHA-256").digest(pngBytes)
            .joinToString("") { "%02x".format(it) }
        DiagnosticsScreenshotAttachment(
            width = w,
            height = h,
            mimeType = "image/png",
            byteLength = pngBytes.size,
            sha256 = digest,
            base64Data = android.util.Base64.encodeToString(pngBytes, android.util.Base64.NO_WRAP),
        )
    }.getOrNull()
}

