package io.github.heptagon196.fgaa

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * Shell/system-only (`android.permission.DUMP`) diagnostic receiver for deterministic Android 16
 * physical-device acceptance testing of the headless Pi V8 runtime — including scenarios where
 * `MainActivity` has been destroyed (`appWebView = null`) while foreground services stay alive.
 *
 * Safety invariants:
 * - Manifest-protected by `android.permission.DUMP` (unavailable to third-party apps).
 * - Only permits `simulationMode = true` recovery triggers (zero real touches onto FGO).
 * - Loopback provider registration is restricted in Rust to `http://127.0.0.1` / `http://localhost`.
 */
class HeadlessPiVerificationReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (!BuildConfig.DEBUG) return
        if (intent.action != ACTION_VERIFY) return
        val pendingResult = goAsync()
        val appCtx = context.applicationContext
        val cmd = intent.getStringExtra("cmd").orEmpty().trim()
        val tag = intent.getStringExtra("tag").orEmpty().ifBlank { "default" }

        Thread({
            try {
                NativeFgaBridge.install(appCtx)
                BackgroundPiRecoveryManager.initialize(appCtx)
                val response = when (cmd) {
                    "probe" -> HeadlessPiSandbox.probeCapabilities(appCtx).toJson().toString()
                    "status" -> BackgroundPiRecoveryManager.statusJson(appCtx).toString()
                    "register_loopback_provider" -> {
                        val pid = intent.getStringExtra("providerId").orEmpty().ifBlank { "local-verify-mock" }
                        require(pid.startsWith("local-verify-")) {
                            "Verification providerId must start with 'local-verify-'"
                        }
                        val payload = buildJsonObject {
                            put("action", "register")
                            put("providerId", pid)
                            put("baseUrl", intent.getStringExtra("baseUrl").orEmpty())
                            put("model", intent.getStringExtra("model").orEmpty().ifBlank { "mock-pi-recovery" })
                            put("apiKey", intent.getStringExtra("apiKey").orEmpty().ifBlank { "sk-verify-host-only-secret" })
                        }.toString()
                        NativeFgaBridge.aiRegisterLoopbackTestProvider(payload)
                    }
                    "remove_loopback_provider" -> {
                        val pid = intent.getStringExtra("providerId").orEmpty().ifBlank { "local-verify-mock" }
                        require(pid.startsWith("local-verify-")) {
                            "Verification providerId must start with 'local-verify-'"
                        }
                        val payload = buildJsonObject {
                            put("action", "remove")
                            put("providerId", pid)
                        }.toString()
                        NativeFgaBridge.aiRegisterLoopbackTestProvider(payload)
                    }
                    "start_local_shizuku" -> {
                        LocalShizukuCapture.start(
                            context = appCtx,
                            preferredTier = intent.getIntExtra("preferredTier", 0),
                            foregroundAppGuardEnabled = intent.getBooleanExtra("foregroundGuard", false),
                            targetPackage = intent.getStringExtra("targetPackage").orEmpty(),
                        ).toString()
                    }
                    "stop_local_shizuku" -> LocalShizukuCapture.stop().toString()
                    "start_virtual_session", "create_virtual_display" -> {
                        val mainHandler = android.os.Handler(android.os.Looper.getMainLooper())
                        val connectLatch = java.util.concurrent.CountDownLatch(1)
                        var connectError: Throwable? = null
                        mainHandler.post {
                            try {
                                VirtualDisplaySession.connect(appCtx)
                            } catch (t: Throwable) {
                                connectError = t
                            } finally {
                                connectLatch.countDown()
                            }
                        }
                        check(connectLatch.await(5, java.util.concurrent.TimeUnit.SECONDS)) {
                            "Timed out posting VirtualDisplaySession.connect"
                        }
                        connectError?.let { throw it }
                        val deadline = android.os.SystemClock.elapsedRealtime() + 8_000L
                        while (android.os.SystemClock.elapsedRealtime() < deadline) {
                            val st = VirtualDisplaySession.status()
                            val state = st.optString("connection", "")
                            if (state == "connected") break
                            if (state == "disconnected") {
                                error(st.optString("error").ifEmpty { "Virtual service failed to connect" })
                            }
                            Thread.sleep(100L)
                        }
                        val created = VirtualDisplaySession.create(
                            width = intent.getIntExtra("width", 1280),
                            height = intent.getIntExtra("height", 720),
                            density = intent.getIntExtra("density", 240),
                            compatibleOnly = intent.getBooleanExtra("compatibleOnly", false),
                        )
                        val displayObj = created.getJSONObject("display")
                        val gen = displayObj.getLong("generation")
                        val displayId = displayObj.optInt("displayId", -1)
                        if (cmd == "create_virtual_display") {
                            buildJsonObject {
                                put("generation", gen)
                                put("displayId", displayId)
                                put("focusMode", displayObj.optString("focusMode", created.optString("focusMode")))
                            }.toString()
                        } else {
                            val cap = VirtualNativeCapture.start(gen)
                            buildJsonObject {
                                put("generation", gen)
                                put("displayId", cap.optInt("display_id", displayId))
                                put("active", cap.optBoolean("active", false))
                                put("focusMode", displayObj.optString("focusMode", created.optString("focusMode")))
                            }.toString()
                        }
                    }
                    "start_virtual_capture" -> {
                        val gen = intent.getLongExtra("generation", -1L)
                        val cap = VirtualNativeCapture.start(gen)
                        buildJsonObject {
                            put("generation", gen)
                            put("displayId", cap.optInt("display_id", -1))
                            put("active", cap.optBoolean("active", false))
                            put("width", cap.optInt("width", 0))
                            put("height", cap.optInt("height", 0))
                        }.toString()
                    }
                    "stop_virtual_session" -> {
                        VirtualNativeCapture.stop()
                        val mainHandler = android.os.Handler(android.os.Looper.getMainLooper())
                        val latch = java.util.concurrent.CountDownLatch(1)
                        var result = "{}"
                        mainHandler.post {
                            try {
                                result = VirtualDisplaySession.disconnect().toString()
                            } finally {
                                latch.countDown()
                            }
                        }
                        latch.await(5, java.util.concurrent.TimeUnit.SECONDS)
                        result
                    }
                    "accept_simulated_task" -> {
                        val runId = intent.getStringExtra("runId")?.takeIf { it.isNotBlank() }
                        val label = intent.getStringExtra("label").orEmpty().ifBlank { "HeadlessPiVerifyTask" }
                        val authEpoch = NativeTaskSupervisorRuntime.nextAuthorizedSessionEpoch()
                        val accepted = NativeTaskSupervisorRuntime.supervisor.acceptTask(
                            instanceId = intent.getStringExtra("instanceId").orEmpty().ifBlank { "verify-inst" },
                            nativeTaskId = intent.getLongExtra("nativeTaskId", 9001L),
                            taskLabel = label,
                            authorizedSessionEpoch = authEpoch,
                            budget = TaskBudget(maxRuns = 3, remainingRuns = 3),
                            initialPhase = "battle",
                            initialStepSummary = "Wave 1 Turn 1",
                            requestedRunId = runId,
                        )
                        NativeTaskSupervisorRuntime.supervisor.markRunning(
                            accepted.runEpoch,
                            phase = "battle",
                            stepSummary = "Wave 1 Turn 1",
                        )
                        NativeTaskSupervisorRuntime.supervisor.snapshot().toJson().toString()
                    }
                    "complete_simulated_task" -> {
                        val snap = NativeTaskSupervisorRuntime.supervisor.snapshot()
                        val ok = if (snap.isBusy) {
                            NativeTaskSupervisorRuntime.supervisor.completeTask(
                                runEpoch = snap.runEpoch,
                                terminalState = SupervisedTaskState.COMPLETED,
                                reason = intent.getStringExtra("reason").orEmpty().ifBlank { "verify_done" },
                                preserveConnection = true,
                            )
                        } else {
                            false
                        }
                        buildJsonObject {
                            put("completed", ok)
                            put("supervisor", NativeTaskSupervisorRuntime.supervisor.snapshot().toJson())
                        }.toString()
                    }
                    "trigger_recovery" -> {
                        val pid = intent.getStringExtra("providerId").orEmpty().ifBlank { "local-verify-mock" }
                        require(pid.startsWith("local-verify-")) {
                            "Verification trigger_recovery only permits 'local-verify-*' providerId"
                        }
                        val req = BackgroundPiRecoveryRequest(
                            incidentId = intent.getStringExtra("incidentId").orEmpty(),
                            incidentSummary = intent.getStringExtra("incidentSummary").orEmpty()
                                .ifBlank { "Network retry popup blocking battle progress" },
                            providerId = pid,
                            model = intent.getStringExtra("model").orEmpty().ifBlank { "mock-pi-recovery" },
                            maxSteps = intent.getIntExtra("maxSteps", 12),
                            maxClicks = intent.getIntExtra("maxClicks", 2),
                            simulationMode = true, // Strictly simulation-only in verification receiver
                            delayMs = intent.getLongExtra("delayMs", 0L),
                        )
                        BackgroundPiRecoveryManager.triggerRecovery(appCtx, req).toString()
                    }
                    "cancel_recovery" -> {
                        val reason = intent.getStringExtra("reason").orEmpty().ifBlank { "notification_stop_task" }
                        val viaSupervisor = intent.getBooleanExtra("viaSupervisor", true)
                        if (viaSupervisor) {
                            val snap = NativeTaskSupervisorRuntime.requestCancel(reason)
                            buildJsonObject {
                                put("viaSupervisor", true)
                                put("supervisor", snap.toJson())
                                put("sandboxActive", BackgroundPiRecoveryManager.isRecoveryActive())
                            }.toString()
                        } else {
                            BackgroundPiRecoveryManager.cancelActiveRecovery(reason).toString()
                        }
                    }
                    "notify_stop_task" -> {
                        // Exercises the exact same PendingIntent action as the foreground notification "stop-task" button.
                        val serviceName = intent.getStringExtra("service").orEmpty().ifBlank { "local_shizuku" }
                        val serviceIntent = when (serviceName) {
                            "virtual" -> Intent(appCtx, VirtualSessionService::class.java).setAction("stop-task")
                            "local_capture" -> Intent(appCtx, LocalCaptureService::class.java).setAction("stop-task")
                            else -> Intent(appCtx, LocalShizukuSessionService::class.java).setAction("stop-task")
                        }
                        appCtx.startService(serviceIntent)
                        buildJsonObject {
                            put("dispatched", true)
                            put("service", serviceName)
                            put("action", "stop-task")
                        }.toString()
                    }
                    else -> buildJsonObject { put("error", "Unknown verify cmd: $cmd") }.toString()
                }
                if (response.length <= 2400) {
                    Log.i(TAG, "VERIFY_RES tag=$tag cmd=$cmd payload=$response")
                } else {
                    val chunkSize = 2400
                    val total = (response.length + chunkSize - 1) / chunkSize
                    for (i in 0 until total) {
                        val start = i * chunkSize
                        val end = minOf(response.length, start + chunkSize)
                        val chunk = response.substring(start, end)
                        Log.i(TAG, "VERIFY_CHUNK tag=$tag cmd=$cmd idx=$i/$total data=$chunk")
                    }
                    Log.i(TAG, "VERIFY_CHUNK_END tag=$tag cmd=$cmd total=$total")
                }
            } catch (error: Throwable) {
                Log.e(TAG, "VERIFY_ERR tag=$tag cmd=$cmd error=${error.message}", error)
            } finally {
                pendingResult.finish()
            }
        }, "FGAA-Pi-Verify-$cmd").start()
    }

    companion object {
        const val ACTION_VERIFY = "io.github.heptagon196.fgaa.action.HEADLESS_PI_VERIFY"
        private const val TAG = "FGAA_PI"
    }
}
