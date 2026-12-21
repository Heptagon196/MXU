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
        LocalInputService.instance?.refreshRunControls()
        return true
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
        LocalInputService.instance?.refreshRunControls()
        android.os.Handler(android.os.Looper.getMainLooper()).postDelayed({
            if (activeControl === current && current.pending) {
                current.pending = false
                LocalInputService.instance?.refreshRunControls()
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
    private val detectionResults = OverlayDetectionResults()
    fun detectionResult(taskId: Long): String? = detectionResults.get(taskId)

    internal fun stopActiveTaskDirect() { activeInstance?.let(::requestStop) }
    fun stopActiveTask() { NativeTaskSupervisorRuntime.requestCancel("native_stop_active_task") }
    fun isRunning() = running.get()

    /**
     * Headless process-survival check invoked from Rust when `MainActivity` is destroyed.
     * Never depends on `MainActivity` or `WebView`.
     */
    @Suppress("unused")
    fun hasActiveBackgroundSession(): Boolean =
        running.get() ||
            NativeTaskSupervisorRuntime.supervisor.snapshot().isBusy ||
            VirtualDisplaySession.isActive() ||
            VirtualNativeCapture.active() ||
            LocalCaptureService.instance != null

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
        if (args.packageName != "com.bilibili.fatego") {
            "Unsupported game package"
        } else if (args.displayId > 0) {
            VirtualNativeCapture.startGame(args)
            ""
        } else {
            check(args.displayId == 0 && NativeFrameBridge.authorized(args.captureSession, args.inputGeneration)) {
                "Native input permission was revoked"
            }
            check(LocalCaptureService.status().getInt("session") == args.captureSession) {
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
        check(bind()) { "Could not initialize the FGA native bridge" }
        installed = true
    }

    @Suppress("unused") // Invoked by Rust JNI on the original Maa callback thread.
    fun run(instanceId: String, context: Long, taskId: Long, node: String,
            name: String, parameter: String, recognitionId: Long): Boolean {
        if (context == 0L || !running.compareAndSet(false, true)) return false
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
            LocalInputService.instance?.refreshRunControls()
            // A task can be queued before accessibility is revoked and enter
            // this callback afterwards. Publish activeInstance first so a
            // subsequent service teardown cancels us; then validate input.
            // Virtual-display input is owned by Shizuku, not accessibility.
            val action = FgaRunAction({
                // Run inside MaaFgaRunner's initialization boundary so rejection
                // emits its ordered failed terminal event and stops the queue.
                NativeTaskReadiness.check(recordingIdentity(instanceId), LocalInputService.instance != null)
                FgaStorageLocation.forRun(applicationContext)
            }, true, startRecording = { _, storage ->
                val directory = storage.recordingDirectory()
                val source = NativeRecordingSource.factory(instanceId)
                io.github.fgaa.host.RecordingWorker.start(source = source, sink = { width, height, fps ->
                    AndroidVideoRecording(directory, width, height, fps)
                })
            }) { event ->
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
                            LocalInputService.instance?.refreshRunControls()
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
                    LocalInputService.instance?.refreshRunControls()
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
            LocalInputService.instance?.refreshRunControls()
        }
    }
}




