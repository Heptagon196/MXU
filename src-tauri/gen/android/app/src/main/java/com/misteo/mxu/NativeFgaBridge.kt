package com.misteo.mxu

import android.content.Context
import com.sun.jna.Pointer
import io.github.fgaa.host.FgaRunAction
import io.github.fgaa.host.MaaActionDispatcher
import io.github.fgaa.host.MaaRuntime
import java.io.File
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

/** Called synchronously on Maa's worker; never post a borrowed context to the UI thread. */
object NativeFgaBridge {
    init { System.loadLibrary("mxu_lib") }
    private lateinit var nativeDirectory: File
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
    private val dispatcher by lazy {
        MaaRuntime(nativeDirectory) // Validate the pinned ABI before accepting tasks.
        MaaActionDispatcher(nativeDirectory)
    }
    private val gameAreaRecognition by lazy { io.github.fgaa.host.MaaGameAreaRecognition(nativeDirectory) }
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

    fun stopActiveTask() { activeInstance?.let(::requestStop) }
    fun isRunning() = running.get()

    @Synchronized fun install(context: Context) {
        if (installed) return
        nativeDirectory = File(context.applicationInfo.nativeLibraryDir)
        applicationContext = context.applicationContext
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
        val detection = runCatching {
            kotlinx.serialization.json.Json.parseToJsonElement(parameter).jsonObject["mode"]?.jsonPrimitive?.content == "Detect"
        }.getOrDefault(false)
        LocalInputService.instance?.refreshRunControls()
        try {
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
                if (detection && event["event"]?.jsonPrimitive?.content == "finished") {
                    detectionResults.put(taskId, event.toString())
                }
                if (event["event"]?.jsonPrimitive?.content == "overlayVisibility") {
                    activeControl?.let { current ->
                        if (event["nativeTaskId"]?.jsonPrimitive?.content == current.taskId.toString()) {
                            current.overlayHidden = event["payload"]?.jsonObject?.get("hidden")?.jsonPrimitive?.content == "true"
                            LocalInputService.instance?.refreshRunControls()
                        }
                    }
                }
                if (event["event"]?.jsonPrimitive?.content == "finished") {
                    val status = event["payload"]?.jsonObject?.get("status")?.jsonPrimitive?.content.orEmpty()
                    val reason = event["payload"]?.jsonObject?.get("details")?.jsonObject?.get("message")?.jsonPrimitive?.content.orEmpty()
                    lastTaskPhase = status.ifEmpty { "finished" }
                    lastStopReason = DiagnosticsSanitizer.sanitizeText(reason)
                }
                if (event["event"]?.jsonPrimitive?.content == "runState") {
                    activeControl?.let { current ->
                        current.paused = event["payload"]?.jsonObject?.get("state")?.jsonPrimitive?.content == "paused"
                        current.pending = false
                    }
                    lastTaskPhase = event["payload"]?.jsonObject?.get("state")?.jsonPrimitive?.content ?: lastTaskPhase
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
            activeControl = null
            activeInstance = null; running.set(false)
            ScreensaverRuntime.onTaskEnded()
            LocalInputService.instance?.refreshRunControls()
        }
    }
}




