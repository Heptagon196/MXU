package io.github.heptagon196.fgaa

import android.content.Context
import com.sun.jna.Pointer
import io.github.fgaa.host.FgaRunAction
import io.github.fgaa.host.MaaActionDispatcher
import io.github.fgaa.host.MaaRuntime
import java.io.File
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put

/** Called synchronously on Maa's worker; never post a borrowed context to the UI thread. */
object NativeFgaBridge {
    init { System.loadLibrary("mxu_lib") }
    private lateinit var nativeDirectory: File
    @Volatile private var maaLibraryDirectory: File? = null
    @Volatile private var avatarVisionDirectory: String? = null
    private lateinit var applicationContext: Context
    private val running = AtomicBoolean(false)
    @Volatile private var activeInstance: String? = null
    @Volatile var lastTaskPhase: String = "idle"; private set
    @Volatile var lastStopReason: String = ""; private set
    private class ActiveControl(val instanceId: String, val taskId: Long, val action: FgaRunAction) {
        @Volatile var paused = false
        @Volatile var pending = false
        @Volatile var overlayHidden = false
    }
    @Volatile private var activeControl: ActiveControl? = null
    fun setPaused(instanceId: String, taskId: Long, paused: Boolean): Boolean {
        val current = activeControl ?: return false
        if (current.instanceId != instanceId || !current.action.setPaused(taskId, paused)) return false
        RunControlsCoordinator.refresh()
        return true
    }
    fun pauseActiveTaskForGuard(): Boolean {
        val current = activeControl ?: return false
        if (current.paused) return true
        return setPaused(current.instanceId, current.taskId, true)
    }
    fun isPaused() = activeControl?.paused == true
    fun isOverlayHidden() = activeControl?.overlayHidden == true
    fun setStopAfterRun(instanceId: String, taskId: Long, enabled: Boolean): Boolean {
        val current = activeControl ?: return false
        return current.instanceId == instanceId && current.action.setStopAfterRun(taskId, enabled)
    }
    fun isPausePending() = activeControl?.pending == true
    fun togglePause() {
        val current = activeControl ?: return
        if (current.pending) return
        current.pending = true
        if (!setPaused(current.instanceId, current.taskId, !current.paused)) current.pending = false
        RunControlsCoordinator.refresh()
        android.os.Handler(android.os.Looper.getMainLooper()).postDelayed({
            if (activeControl === current && current.pending) {
                current.pending = false
                RunControlsCoordinator.refresh()
            }
        }, 10000)
    }
    private var installed = false
    private fun effectiveMaaDirectory(): File =
        maaLibraryDirectory?.takeIf { File(it, "libMaaFramework.so").isFile } ?: nativeDirectory

    @Suppress("unused")
    fun setMaaLibraryDirectory(path: String): String = try {
        val dir = File(path.trim())
        check(dir.isDirectory && File(dir, "libMaaFramework.so").isFile) {
            "Invalid MaaFramework component directory: $path"
        }
        maaLibraryDirectory = dir
        ""
    } catch (error: Exception) {
        error.message ?: error.javaClass.simpleName
    }

    @Suppress("unused")
    fun setAvatarVisionDirectory(path: String): String = try {
        val trimmed = path.trim()
        avatarVisionDirectory = trimmed.ifEmpty { null }
        if (trimmed.isNotEmpty()) {
            System.setProperty("fgaa.avatarVisionDir", trimmed)
        } else {
            System.clearProperty("fgaa.avatarVisionDir")
        }
        ""
    } catch (error: Exception) {
        error.message ?: error.javaClass.simpleName
    }

    private fun syncAvatarVisionSystemProperties() {
        val effective = try {
            effectiveAvatarVisionDir()?.trim()?.takeIf { it.isNotEmpty() }
        } catch (_: Throwable) {
            null
        } ?: avatarVisionDirectory
        if (effective != null) {
            avatarVisionDirectory = effective
            System.setProperty("fgaa.avatarVisionDir", effective)
        } else {
            System.clearProperty("fgaa.avatarVisionDir")
        }
        val bundled = try {
            bundledAvatarVisionDir()?.trim()?.takeIf { it.isNotEmpty() }
        } catch (_: Throwable) {
            null
        }
        if (bundled != null) {
            System.setProperty("fgaa.avatarVisionBundledDir", bundled)
        } else {
            System.clearProperty("fgaa.avatarVisionBundledDir")
        }
    }

    @Suppress("unused")
    fun readBundledResource(path: String): ByteArray? {
        if (!path.startsWith("/fga/") || path.contains("..") || path.contains('\\')) return null
        return NativeFgaBridge::class.java.getResourceAsStream(path)?.use { it.readBytes() }
    }

    private val dispatcher by lazy {
        val dir = effectiveMaaDirectory()
        MaaRuntime(dir) // Validate the pinned ABI before accepting tasks.
        MaaActionDispatcher(dir)
    }
    private val gameAreaRecognition by lazy { io.github.fgaa.host.MaaGameAreaRecognition(effectiveMaaDirectory()) }
    private val gameAreaCallback by lazy {
        gameAreaRecognition.callback { android.util.Log.e("FGAA", "Game-area recognition failed", it) }
    }
    @Suppress("unused") // Resource registration from Rust; callback retained for the application lifetime.
    fun registerGameRecognition(resource: Long): Boolean = gameAreaRecognition.register(resource, gameAreaCallback)
    external fun recordingIdentity(instanceId: String): LongArray?
    private external fun bind(): Boolean
    private external fun emit(instanceId: String, line: String)
    private external fun requestStop(instanceId: String)
    external fun launcherPresets(): String?
    external fun overlayTask(): String?
    external fun stopOverlayTask(instance: String, taskId: Long)
    external fun launchPreset(revision: Long, id: String): String?
    external fun detectPage(revision: Long, server: String): String?
    external fun pollDetection(instance: String, taskId: Long, cancel: Boolean): String?
    external fun launchCurrentPage(revision: Long, id: String, options: String): String?
    external fun aiProxyChat(requestJson: String): String
    external fun aiProxyCancel(requestId: String): Boolean
    external fun aiRegisterLoopbackTestProvider(payloadJson: String): String
    external fun activeInputGeneration(session: Int): Long
    external fun effectiveAvatarVisionDir(): String?
    external fun bundledAvatarVisionDir(): String?
    private val detectionResults = OverlayDetectionResults()
    fun detectionResult(taskId: Long): String? = detectionResults.get(taskId)

    internal fun stopActiveTaskDirect() { activeInstance?.let(::requestStop) }
    fun stopActiveTask() { NativeTaskSupervisorRuntime.requestCancel("native_stop_active_task") }
    fun isRunning() = running.get()

    /**
     * Direct JNI preview-cadence nudge from Rust (`screenshot_service` / `maa_core`) so
     * `LOCAL_SHIZUKU` idle `实时截图 • LIVE` streams and manual refreshes pump fresh frames
     * continuously without wasting CPU/battery when no preview is open.
     */
    @Suppress("unused")
    fun bumpLocalShizukuPreview(durationMs: Long) {
        LocalShizukuCapture.bumpPreviewWindow(durationMs)
    }

    /**
     * Headless process-survival check invoked from Rust when `MainActivity` is destroyed.
     * Never depends on `MainActivity` or `WebView`.
     */
    @Suppress("unused")
    fun hasActiveBackgroundSession(): Boolean =
        running.get() ||
            BackgroundPiRecoveryManager.isRecoveryActive() ||
            NativeTaskSupervisorRuntime.supervisor.snapshot().isBusy ||
            VirtualDisplaySession.isActive() ||
            VirtualNativeCapture.active() ||
            LocalShizukuSession.isActive() ||
            LocalShizukuCapture.active() ||
            LocalCaptureService.instance != null

    /** Direct JNI capability probe for Rust `fgaa_ai_runtime_capabilities`. */
    @Suppress("unused")
    fun probeHeadlessPiCapabilitiesJson(): String = try {
        check(::applicationContext.isInitialized) { "FGA Android bridge is not initialized" }
        HeadlessPiSandbox.probeCapabilities(applicationContext).toJson().toString()
    } catch (error: Exception) {
        buildJsonObject {
            put("ready", false)
            put("reason", "android_javascriptengine_probe_error:${error.javaClass.simpleName}")
            put("sandboxSupported", false)
            put("bundleAssetPresent", false)
            put("bundleBytes", 0L)
            put("piCoreVersion", "1.10.0")
        }.toString()
    }

    /** Direct JNI query for background Pi recovery status & persisted records (works without WebView). */
    @Suppress("unused")
    fun headlessPiRecoveryStatusJson(): String = try {
        check(::applicationContext.isInitialized) { "FGA Android bridge is not initialized" }
        BackgroundPiRecoveryManager.statusJson(applicationContext).toString()
    } catch (error: Exception) {
        buildJsonObject { put("error", error.message ?: error.javaClass.simpleName) }.toString()
    }

    /** Direct JNI trigger for on-demand background Pi recovery session. */
    @Suppress("unused")
    fun triggerHeadlessPiRecoveryJson(payload: String): String = try {
        check(::applicationContext.isInitialized) { "FGA Android bridge is not initialized" }
        val req = BackgroundPiRecoveryManager.parseTriggerRequest(payload)
        BackgroundPiRecoveryManager.triggerRecovery(applicationContext, req).toString()
    } catch (error: Exception) {
        buildJsonObject {
            put("accepted", false)
            put("error", error.message ?: error.javaClass.simpleName)
        }.toString()
    }

    /** Direct JNI cancel for active background Pi recovery session. */
    @Suppress("unused")
    fun cancelHeadlessPiRecoveryJson(reason: String): String = try {
        BackgroundPiRecoveryManager.cancelActiveRecovery(reason.ifBlank { "user_requested" }).toString()
    } catch (error: Exception) {
        buildJsonObject {
            put("cancelled", false)
            put("error", error.message ?: error.javaClass.simpleName)
        }.toString()
    }

    /**
     * Direct JNI isolated offscreen hidden WebView reader for Rust `fgaa_web_tools`.
     * Runs strictly offscreen against `applicationContext` with zero foreground UI interference.
     */
    @Suppress("unused")
    fun fetchIsolatedWebViewJson(payload: String): String = try {
        check(::applicationContext.isInitialized) { "FGA Android bridge is not initialized" }
        IsolatedWebViewReader.fetchJson(applicationContext, payload)
    } catch (error: Exception) {
        IsolatedWebViewReader.buildResultJson(
            ok = false,
            error = error.message ?: error.javaClass.simpleName,
        )
    }

    /**
     * Direct JNI controller-config resolution bypassing `MainActivity` / `wry::MAIN_PIPE` so
     * overlay launches after rotation and background sessions can resolve/rebind without WebView.
     * Returns `{ library_path, session, width, height, display_id, orientation, backend }`
     * or `{ "error": "..." }` in exclusive order:
     * `VirtualNativeCapture -> LocalShizukuCapture -> LocalCaptureService + LocalInputService`.
     */
    @Suppress("unused")
    fun nativeControllerConfigJson(): String = try {
        check(installed && ::nativeDirectory.isInitialized && ::applicationContext.isInitialized) {
            "FGA Android bridge is not initialized"
        }
        resolveNativeControllerConfig(applicationContext, nativeDirectory.absolutePath).toString()
    } catch (error: Exception) {
        org.json.JSONObject()
            .put("error", error.message ?: error.javaClass.simpleName)
            .toString()
    }

    internal fun resolveNativeControllerConfig(
        context: Context,
        nativeLibDir: String,
    ): org.json.JSONObject {
        val libPath = "$nativeLibDir/libmxu_lib.so"
        if (VirtualNativeCapture.active()) {
            val virtualStatus = VirtualNativeCapture.status()
            check(!virtualStatus.optBoolean("awaitingFreshFrame", false)) {
                "Waiting for a fresh virtual display frame before connecting"
            }
            return org.json.JSONObject(virtualStatus.toString())
                .put("library_path", libPath)
                .put("backend", CaptureBackendKind.VIRTUAL_SHIZUKU.name)
        }
        if (LocalShizukuCapture.active()) {
            val localShizuku = LocalShizukuCapture.status(context)
            val session = localShizuku.getInt("session")
            val width = localShizuku.getInt("width")
            val height = localShizuku.getInt("height")
            val orientation = localShizuku.optInt("rotation", 0)
            check(session >= 0 && width > 0 && height > 0) {
                "Waiting for a fresh local Shizuku frame before connecting"
            }
            check(LocalShizukuCapture.isInputReady(session)) {
                localShizuku.optString("error").ifEmpty { "Local Shizuku session is not ready for input" }
            }
            return org.json.JSONObject()
                .put("library_path", libPath)
                .put("session", session)
                .put("width", width)
                .put("height", height)
                .put("display_id", 0)
                .put("orientation", orientation)
                .put("backend", CaptureBackendKind.LOCAL_SHIZUKU.name)
        }
        fun resolveLocalAccessibility(): org.json.JSONObject {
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
            return org.json.JSONObject()
                .put("library_path", libPath)
                .put("session", session)
                .put("width", frame.width)
                .put("height", frame.height)
                .put("display_id", 0)
                .put("orientation", orientation)
                .put("backend", CaptureBackendKind.LOCAL_ACCESSIBILITY.name)
        }
        return if (android.os.Looper.myLooper() == android.os.Looper.getMainLooper()) {
            resolveLocalAccessibility()
        } else {
            val latch = java.util.concurrent.CountDownLatch(1)
            var result: org.json.JSONObject? = null
            var failure: Throwable? = null
            android.os.Handler(android.os.Looper.getMainLooper()).post {
                try {
                    result = resolveLocalAccessibility()
                } catch (error: Throwable) {
                    failure = error
                } finally {
                    latch.countDown()
                }
            }
            if (!latch.await(2, java.util.concurrent.TimeUnit.SECONDS)) {
                error("Timed out resolving local accessibility controller config")
            }
            failure?.let {
                if (it is RuntimeException) throw it
                throw IllegalStateException(it.message ?: it.javaClass.simpleName, it)
            }
            result ?: error("Local accessibility controller config unavailable")
        }
    }

    /**
     * Direct JNI touch dispatch bypassing `MainActivity` / `wry::MAIN_PIPE` so background Maa runs
     * keep working even after `MainActivity.onDestroy()`. Returns empty string on success or error text.
     */
    @Suppress("unused")
    fun nativeTouchJson(payload: String): String = try {
        val json = org.json.JSONObject(payload)
        val args = LocalTouchArgs().apply {
            displayId = json.optInt("displayId", 0)
            method = json.optInt("method", 6)
            contact = json.optInt("contact", 0)
            x = json.optInt("x", 0)
            y = json.optInt("y", 0)
            width = json.optInt("width", 0)
            height = json.optInt("height", 0)
            captureSession = json.optInt("captureSession", -1)
            inputGeneration = json.optLong("inputGeneration", 0L)
            requiresCapture = true
        }
        if (args.displayId > 0) {
            VirtualNativeCapture.touch(args)
            ""
        } else {
            val owner = CaptureOwnerTracker.activeOwnerRecord()
            when {
                owner.backend == CaptureBackendKind.LOCAL_SHIZUKU -> {
                    LocalShizukuCapture.touch(args)
                    ""
                }
                owner.backend == CaptureBackendKind.VIRTUAL_SHIZUKU -> {
                    "Refusing default-display touch while virtual display owns capture"
                }
                else -> {
                    val service = LocalInputService.instance
                        ?: return "Enable FGAA local input in Android accessibility settings"
                    if (args.captureSession < 0 || args.inputGeneration <= 0L) {
                        return "Native controller input permission is missing"
                    }
                    val latch = java.util.concurrent.CountDownLatch(1)
                    var failure: String? = null
                    service.touch(args) { error ->
                        failure = error
                        latch.countDown()
                    }
                    if (!latch.await(5, java.util.concurrent.TimeUnit.SECONDS)) {
                        "Local touch dispatch timed out"
                    } else {
                        failure.orEmpty()
                    }
                }
            }
        }
    } catch (error: Exception) {
        error.message ?: error.javaClass.simpleName
    }

    /**
     * Direct JNI game-launch dispatch bypassing `MainActivity` / `wry::MAIN_PIPE`.
     * Returns empty string on success or error text.
     */
    @Suppress("unused")
    fun nativeStartGameJson(payload: String): String = try {
        val json = org.json.JSONObject(payload)
        val args = NativeStartGameArgs().apply {
            captureSession = json.optInt("captureSession", -1)
            inputGeneration = json.optLong("inputGeneration", 0L)
            displayId = json.optInt("displayId", -1)
            packageName = json.optString("packageName", "")
        }
        if (!io.github.fate_grand_automata.scripts.enums.GameServers.packageNames.containsKey(args.packageName)) {
            "Unsupported game package"
        } else if (args.displayId > 0) {
            VirtualNativeCapture.startGame(args)
            ""
        } else {
            check(args.displayId == 0 && NativeFrameBridge.authorized(args.captureSession, args.inputGeneration)) {
                "Native input permission was revoked"
            }
            val owner = CaptureOwnerTracker.activeOwnerRecord()
            val expectedSession = when (owner.backend) {
                CaptureBackendKind.LOCAL_SHIZUKU -> LocalShizukuCapture.currentSession()
                else -> LocalCaptureService.status().getInt("session")
            }
            check(expectedSession == args.captureSession) {
                "Capture session changed"
            }
            val intent = checkNotNull(applicationContext.packageManager.getLaunchIntentForPackage(args.packageName)) {
                "FGO is not installed"
            }
            applicationContext.startActivity(intent.addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK))
            ""
        }
    } catch (error: Exception) {
        error.message ?: error.javaClass.simpleName
    }

    /**
     * Direct JNI touch-release dispatch bypassing `MainActivity` / `wry::MAIN_PIPE`.
     * Returns empty string on success or error text.
     */
    @Suppress("unused")
    fun releaseNativeTouchesDirect(generation: Long): String = try {
        if (VirtualNativeCapture.active() || VirtualNativeCapture.isDraining() || CaptureOwnerTracker.isVirtualOwner()) {
            VirtualNativeCapture.releaseTouches(generation)
            ""
        } else if (LocalShizukuCapture.active() || LocalShizukuCapture.isDraining() || CaptureOwnerTracker.isLocalShizukuOwner()) {
            LocalShizukuCapture.releaseTouches(generation)
            ""
        } else if (!NativeFrameBridge.releaseRequired(generation)) {
            ""
        } else {
            val service = LocalInputService.instance
            if (service == null) {
                ""
            } else {
                val latch = java.util.concurrent.CountDownLatch(1)
                var failure: String? = null
                android.os.Handler(android.os.Looper.getMainLooper()).post {
                    if (!NativeFrameBridge.releaseRequired(generation)) {
                        latch.countDown()
                    } else {
                        service.releaseWhenIdle(allowed = { NativeFrameBridge.releaseRequired(generation) }) { error ->
                            failure = error
                            latch.countDown()
                        }
                    }
                }
                if (!latch.await(5, java.util.concurrent.TimeUnit.SECONDS)) {
                    "Local touch release timed out"
                } else {
                    failure.orEmpty()
                }
            }
        }
    } catch (error: Exception) {
        error.message ?: error.javaClass.simpleName
    }

    @Synchronized fun install(context: Context) {
        if (installed) return
        nativeDirectory = File(context.applicationInfo.nativeLibraryDir)
        applicationContext = context.applicationContext
        NativeTaskSupervisorRuntime.nativeStopHandler = { instanceId ->
            if (instanceId.isNotEmpty()) requestStop(instanceId) else stopActiveTaskDirect()
        }
        BackgroundPiRecoveryManager.initialize(applicationContext)
        check(bind()) { "Could not initialize the FGA native bridge" }
        syncAvatarVisionSystemProperties()
        installed = true
    }

    @Suppress("unused") // Invoked by Rust JNI on the original Maa callback thread.
    fun run(instanceId: String, context: Long, taskId: Long, node: String,
            name: String, parameter: String, recognitionId: Long): Boolean {
        if (context == 0L || !running.compareAndSet(false, true)) return false
        syncAvatarVisionSystemProperties()
        LocalShizukuCapture.wakePumpIfActive()
        activeInstance = instanceId
        lastTaskPhase = "running"
        lastStopReason = ""
        var runEpoch = 0L
        var supervisorFinalized = false
        try {
            val parsed = NativeTaskEventAdapter.parseRunParameters(parameter, node, name)
            val detection = parsed.isDetection
            val authEpoch = NativeTaskSupervisorRuntime.nextAuthorizedSessionEpoch()
            val accepted = NativeTaskSupervisorRuntime.supervisor.acceptTask(
                instanceId = instanceId,
                nativeTaskId = taskId,
                taskLabel = parsed.taskLabel,
                authorizedSessionEpoch = authEpoch,
                budget = parsed.budget,
                initialPhase = "running",
                initialStepSummary = parsed.taskLabel,
            )
            runEpoch = accepted.runEpoch
            NativeTaskSupervisorRuntime.supervisor.markRunning(runEpoch, phase = "running", stepSummary = parsed.taskLabel)
            RunControlsCoordinator.refresh()
            // A task can be queued before input permission is revoked and enter
            // this callback afterwards. Publish activeInstance first so a
            // subsequent service teardown cancels us; then validate input.
            // Shizuku backends (LOCAL_SHIZUKU and VIRTUAL_SHIZUKU) do not require accessibility.
            val action = FgaRunAction({
                // Run inside MaaFgaRunner's initialization boundary so rejection
                // emits its ordered failed terminal event and stops the queue.
                val identity = recordingIdentity(instanceId)
                val session = if (identity != null && identity.size == 5) identity[0].toInt() else -1
                NativeTaskReadiness.check(
                    identity = identity,
                    backend = CaptureOwnerTracker.currentBackend(),
                    accessibilityAvailable = LocalInputService.instance != null,
                    localShizukuReady = session >= 0 && LocalShizukuCapture.isInputReady(session),
                    virtualShizukuReady = VirtualNativeCapture.active(),
                )
                FgaStorageLocation.forRun(applicationContext)
            }, true, startRecording = { _, storage ->
                val directory = storage.recordingDirectory()
                val source = NativeRecordingSource.factory(instanceId)
                io.github.fgaa.host.RecordingWorker.start(source = source, sink = { width, height, fps ->
                    AndroidVideoRecording(directory, width, height, fps)
                })
            }, maaDirectory = effectiveMaaDirectory()) { event ->
                val eventName = (event["event"] as? JsonPrimitive)?.contentOrNull.orEmpty()
                val payload = event["payload"] as? JsonObject
                if (detection && eventName == "finished") {
                    detectionResults.put(taskId, event.toString())
                }
                if (eventName == "overlayVisibility") {
                    activeControl?.let { current ->
                        val nativeId = (event["nativeTaskId"] as? JsonPrimitive)?.contentOrNull
                        if (nativeId == current.taskId.toString()) {
                            current.overlayHidden = (payload?.get("hidden") as? JsonPrimitive)?.contentOrNull == "true"
                            RunControlsCoordinator.refresh()
                        }
                    }
                }
                val applied = NativeTaskEventAdapter.applyEvent(NativeTaskSupervisorRuntime.supervisor, runEpoch, event)
                if (applied.finalized) {
                    supervisorFinalized = true
                }
                applied.lastTaskPhase?.let { lastTaskPhase = it }
                applied.lastStopReason?.let { lastStopReason = it }
                applied.pausedState?.let { isPaused ->
                    activeControl?.let { current ->
                        current.paused = isPaused
                        current.pending = false
                    }
                    RunControlsCoordinator.refresh()
                }
                emit(instanceId, event.toString())
            }
            activeControl = ActiveControl(instanceId, taskId, action)
            return dispatcher.callback("FGAA_RUN", action::execute) { _, error ->
                emit(instanceId, buildJsonObject {
                    put("protocol", 1); put("event", "agentError")
                    put("action", "FGAA_RUN"); put("message", error.message.orEmpty().take(4096))
                }.toString())
            }.invoke(Pointer(context), taskId, node, name, parameter, recognitionId, null, null).toInt() != 0
        } finally {
            if (runEpoch > 0L && !supervisorFinalized) {
                val snap = NativeTaskSupervisorRuntime.supervisor.snapshot()
                val terminalState = if (snap.cancelRequested) SupervisedTaskState.STOPPED else SupervisedTaskState.FAILED
                NativeTaskSupervisorRuntime.supervisor.completeTask(
                    runEpoch = runEpoch,
                    terminalState = terminalState,
                    reason = lastStopReason.ifEmpty { snap.cancelReason },
                    preserveConnection = true,
                )
            }
            activeControl = null
            activeInstance = null; running.set(false)
            ScreensaverRuntime.onTaskEnded()
            RunControlsCoordinator.refresh()
        }
    }
}




