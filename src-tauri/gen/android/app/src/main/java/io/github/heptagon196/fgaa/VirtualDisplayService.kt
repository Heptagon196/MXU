package io.github.heptagon196.fgaa

import android.content.Context
import android.content.pm.PackageManager
import android.graphics.PixelFormat
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.ImageReader
import android.os.Binder
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.IBinder
import android.os.ParcelFileDescriptor
import android.os.Process
import android.os.SystemClock
import android.view.Display
import org.json.JSONObject
import java.util.concurrent.atomic.AtomicLong

/** Shizuku-owned process. Only this app UID may control its leased display. */
class VirtualDisplayService(private val context: Context) : IVirtualDisplayService.Stub() {
    private val ownerUid = context.applicationInfo.uid
    private var owner: IBinder? = null
    private var death: IBinder.DeathRecipient? = null
    private val worker = HandlerThread("FGAA virtual capture").apply { start() }
    private val workerHandler = Handler(worker.looper)
    private var display: VirtualDisplay? = null
    @Volatile private var reader: ImageReader? = null
    private var generation = 0L
    private val frames = AtomicLong(0)
    private var width = 0
    private var height = 0
    private var orientation = 0
    private var latest: VirtualFrame? = null
    private val writers = mutableSetOf<VirtualFrameTransfer>()
    private var input: VirtualInput? = null
    private var gamePackage: String? = null
    private var gameError = ""
    private var gameExited = false

    // M1 policy / guard components
    private val teardown = OrderedTeardownCoordinator()
    private val gameTaskGuard = GameTaskGuard()
    private val geometryGuard = CaptureGeometryGuard()
    private val healthTracker = CaptureHealthTracker()

    private var requestedFocusMode: VirtualDisplayFocusMode = VirtualDisplayFocusMode.COMPATIBLE
    private var focusMode: VirtualDisplayFocusMode = VirtualDisplayFocusMode.COMPATIBLE
    private var focusModeReason = ""
    private var focusModeRetried = false
    private var sessionStartedAtMs = 0L
    private var lastFrameAtMs = 0L
    private var lastFrameWallMs = 0L

    private var keepGameTask: Runnable? = null

    init {
        // Our explicit owner Binder controls the lifetime, including app death.
        // Also reap a service whose client disappears before attach completes.
        workerHandler.postDelayed({ synchronized(this) {
            if (owner == null) { release(); worker.quitSafely(); System.exit(0) }
        } }, 15000)
    }

    private fun scheduleGameWatch(loopGeneration: Long) {
        keepGameTask?.let { workerHandler.removeCallbacks(it) }
        val task = object : Runnable {
            override fun run() = synchronized(this@VirtualDisplayService) {
                if (loopGeneration != generation || !teardown.isAcceptingInput(loopGeneration)) return@synchronized
                val target = display ?: return@synchronized
                if (!gameTaskGuard.isRegistered) return@synchronized
                try {
                    val now = SystemClock.elapsedRealtime()
                    val decision = evaluateGameTaskLocked(loopGeneration, target.display.displayId, now)
                    when (decision) {
                        is GameTaskDecision.AllowInput -> workerHandler.postDelayed(this, 500)
                        is GameTaskDecision.BlockInputWait -> {
                            cancelActiveTouchesLocked()
                            workerHandler.postDelayed(this, 500)
                        }
                        is GameTaskDecision.BlockInputAndMigrate -> {
                            cancelActiveTouchesLocked()
                            val migrated = attemptTaskMigrationLocked(loopGeneration, decision)
                            if (migrated) {
                                workerHandler.postDelayed(this, 500)
                            }
                        }
                        is GameTaskDecision.StopSession -> {
                            stopDueToGameFaultLocked(decision.reason)
                        }
                    }
                } catch (error: Exception) {
                    android.util.Log.e("FGAA", "Game task inspection failed", error)
                    stopDueToGameFaultLocked(error.message ?: "Game exited or disappeared from the independent display")
                }
            }
        }
        keepGameTask = task
        workerHandler.postDelayed(task, 500)
    }

    private fun evaluateGameTaskLocked(loopGeneration: Long, displayId: Int, nowMs: Long): GameTaskDecision {
        val observed = VirtualGameLauncher.inspectRunningTasks(context)
        return gameTaskGuard.inspect(observed, loopGeneration, displayId, nowMs)
    }

    private fun attemptTaskMigrationLocked(
        loopGeneration: Long,
        decision: GameTaskDecision.BlockInputAndMigrate,
    ): Boolean {
        if (loopGeneration != generation || !teardown.isAcceptingInput(loopGeneration)) return false
        val outcome = try {
            VirtualGameLauncher.moveTaskById(decision.taskId, decision.toDisplayId)
            gameTaskGuard.recordMigrationOutcome(succeeded = true)
        } catch (error: Exception) {
            android.util.Log.w("FGAA", "Safe game task migration failed", error)
            gameTaskGuard.recordMigrationOutcome(
                succeeded = false,
                failureReason = "Unable to migrate game task back to independent display: ${error.message ?: error.javaClass.simpleName}",
            )
        }
        if (outcome != null) {
            stopDueToGameFaultLocked(outcome.reason)
            return false
        }
        return true
    }

    private fun stopDueToGameFaultLocked(reason: String) {
        gameError = reason.ifBlank { "Game exited or disappeared from the independent display" }
        gameExited = true
        // Never continue automation against a frozen last frame.
        release()
    }

    private fun checkCaller(requireLease: Boolean = true) {
        check(Binder.getCallingUid() == ownerUid) { "Virtual display caller UID mismatch" }
        if (requireLease) check(owner?.isBinderAlive == true) { "Virtual display owner disconnected" }
    }

    @Synchronized override fun attach(token: IBinder): String {
        checkCaller(false)
        check(owner == null || owner == token) { "Virtual display service already leased" }
        if (owner == null) {
            val listener = IBinder.DeathRecipient { synchronized(this) {
                if (owner == token) {
                    release(); worker.quitSafely(); System.exit(0)
                }
            } }
            token.linkToDeath(listener, 0)
            owner = token; death = listener
        }
        return describe()
    }

    private fun probeCapabilities(shellContext: Context): VirtualDisplayCapabilities {
        val trusted = shellContext.checkPermission(
            "android.permission.ADD_TRUSTED_DISPLAY",
            Process.myPid(),
            Process.myUid(),
        ) == PackageManager.PERMISSION_GRANTED
        fun displayManagerFlag(name: String): Int =
            runCatching { DisplayManager::class.java.getField(name).getInt(null) }.getOrDefault(0)
        return VirtualDisplayCapabilities(
            sdkInt = Build.VERSION.SDK_INT,
            hasTrustedDisplayPermission = trusted,
            trustedFlag = displayManagerFlag("VIRTUAL_DISPLAY_FLAG_TRUSTED"),
            ownFocusFlag = displayManagerFlag("VIRTUAL_DISPLAY_FLAG_OWN_FOCUS"),
            stealTopFocusDisabledFlag = displayManagerFlag("VIRTUAL_DISPLAY_FLAG_STEAL_TOP_FOCUS_DISABLED"),
        )
    }

    private fun verifyCreatedDisplayFocus(created: VirtualDisplay, capabilities: VirtualDisplayCapabilities): FocusVerification {
        fun displayFlag(name: String): Int =
            runCatching { Display::class.java.getField(name).getInt(null) }.getOrDefault(0)
        val actualFlags = runCatching { created.display.flags }.getOrNull()
        return VirtualDisplayCreationPolicy.verifyDisplayFlags(
            actualDisplayFlags = actualFlags,
            displayTrustedFlag = displayFlag("FLAG_TRUSTED"),
            displayOwnFocusFlag = displayFlag("FLAG_OWN_FOCUS"),
            displayStealTopFocusDisabledFlag = displayFlag("FLAG_STEAL_TOP_FOCUS_DISABLED"),
            requestedOwnFocus = capabilities.ownFocusFlag != 0,
            requestedStealTopFocusDisabled = capabilities.stealTopFocusDisabledFlag != 0,
        )
    }

    private fun createImageReader(requestWidth: Int, requestHeight: Int, captureGeneration: Long): ImageReader {
        val images = ImageReader.newInstance(requestWidth, requestHeight, PixelFormat.RGBA_8888, 2)
        images.setOnImageAvailableListener({ source ->
            // Step 1: Acquire an in-flight image permit BEFORE reading ImageReader.
            // Release it BEFORE acquiring synchronized(this) so ordered teardown can never deadlock.
            if (!teardown.tryEnterImageAcquisition(captureGeneration)) return@setOnImageAvailableListener
            var framePixels: ByteArray? = null
            var imageWidth = 0
            var imageHeight = 0
            try {
                source.acquireLatestImage()?.use { image ->
                    if (reader === source) {
                        val plane = image.planes[0]
                        imageWidth = image.width
                        imageHeight = image.height
                        framePixels = CapturePixels.bgr(
                            plane.buffer,
                            imageWidth,
                            imageHeight,
                            plane.rowStride,
                            plane.pixelStride,
                        )
                    }
                }
            } catch (error: Exception) {
                if (reader === source) android.util.Log.w("FGAA", "Virtual capture failed", error)
            } finally {
                teardown.exitImageAcquisition()
            }

            val bgr = framePixels ?: return@setOnImageAvailableListener
            synchronized(this) {
                if (!teardown.isFramePublishAllowed(captureGeneration) || reader !== source || generation != captureGeneration) {
                    return@synchronized
                }
                val currentDisplay = display ?: return@synchronized
                val observedRotation = runCatching { currentDisplay.display.rotation }.getOrDefault(orientation)
                if (imageWidth != width || imageHeight != height || observedRotation != orientation) {
                    handleGeometryChangeLocked(currentDisplay.display.displayId, imageWidth, imageHeight, observedRotation)
                    return@synchronized
                }
                val seq = frames.incrementAndGet()
                val nowMono = SystemClock.elapsedRealtime()
                val nowWall = System.currentTimeMillis()
                val key = ControllerSessionKey(captureGeneration.toInt(), currentDisplay.display.displayId, imageWidth, imageHeight, observedRotation)
                geometryGuard.onFrameCaptured(key, geometryGuard.geometryEpoch, seq, nowMono, gamePackage)
                lastFrameAtMs = nowMono
                lastFrameWallMs = nowWall
                latest = VirtualFrame(captureGeneration, seq, imageWidth, imageHeight, bgr)
            }
        }, workerHandler)
        return images
    }

    private fun handleGeometryChangeLocked(displayId: Int, newWidth: Int, newHeight: Int, newRotation: Int) {
        val directive = geometryGuard.onGeometryChanged(
            ControllerSessionKey(generation.toInt(), displayId, newWidth, newHeight, newRotation),
        )
        if (!directive.changed) return
        cancelActiveTouchesLocked()
        // Drop cached VirtualInput so post-rebuild touches bind to the new dimensions.
        input = null
        latest = null
        lastFrameAtMs = 0L
        lastFrameWallMs = 0L
        sessionStartedAtMs = SystemClock.elapsedRealtime()
        width = newWidth
        height = newHeight
        orientation = newRotation
    }

    private fun cancelActiveTouchesLocked() {
        val identity = Binder.clearCallingIdentity()
        try {
            runCatching { input?.cancel() }
                .onFailure { android.util.Log.w("FGAA", "Virtual input cancellation failed", it) }
        } finally {
            Binder.restoreCallingIdentity(identity)
        }
    }

    // Shizuku uses the AOSP hidden SUPPORTS_TOUCH (bit 6) and
    // DESTROY_CONTENT_ON_REMOVAL (bit 8) flags, absent from SDK @IntDef.
    @android.annotation.SuppressLint("WrongConstant")
    @Synchronized override fun createDisplay(requestWidth: Int, requestHeight: Int, density: Int): String =
        createDisplayWithMode(requestWidth, requestHeight, density, false)

    @android.annotation.SuppressLint("WrongConstant")
    @Synchronized override fun createDisplayWithMode(
        requestWidth: Int,
        requestHeight: Int,
        density: Int,
        compatibleOnly: Boolean,
    ): String {
        checkCaller()
        require(VirtualFrame.validDimensions(requestWidth, requestHeight) &&
            density in 120..480) { "Invalid virtual display dimensions" }
        check(display == null) { "Release the current display before creating another" }
        check(generation < Long.MAX_VALUE) { "Virtual display generation exhausted" }
        generation++
        val captureGeneration = generation
        gameError = ""
        gameExited = false
        lastFrameAtMs = 0L
        lastFrameWallMs = 0L
        sessionStartedAtMs = SystemClock.elapsedRealtime()
        frames.set(0)
        teardown.activate(captureGeneration)
        healthTracker.activateSession(1, captureGeneration)

        var attemptReader: ImageReader? = null
        fun releaseAttemptResources() {
            val old = attemptReader
            attemptReader = null
            if (reader === old) reader = null
            runCatching { old?.setOnImageAvailableListener(null, null) }
            runCatching { old?.close() }
        }

        try {
            val shellContext = context.createPackageContext("com.android.shell", 0)
            val manager = DisplayManager::class.java.getDeclaredConstructor(Context::class.java).newInstance(shellContext)
            val capabilities = probeCapabilities(shellContext)
            val created = VirtualDisplayCreationPolicy.create(
                capabilities = capabilities,
                compatibleOnly = compatibleOnly,
                onPhase = { phase -> focusMode = phase },
                createAttempt = { flags ->
                    val images = createImageReader(requestWidth, requestHeight, captureGeneration)
                    attemptReader = images
                    reader = images
                    val vd = checkNotNull(
                        manager.createVirtualDisplay(
                            "FGAA background",
                            requestWidth,
                            requestHeight,
                            density,
                            images.surface,
                            flags,
                        ),
                    ) { "DisplayManager returned null VirtualDisplay" }
                    vd to vd.display.displayId
                },
                verifyFocus = { vd -> verifyCreatedDisplayFocus(vd, capabilities) },
                releaseDisplay = { vd -> runCatching { vd.release() } },
                releaseAttemptResources = ::releaseAttemptResources,
            )

            display = created.display
            width = requestWidth
            height = requestHeight
            orientation = runCatching { created.display.display.rotation }.getOrDefault(0)
            requestedFocusMode = created.requestedMode
            focusMode = created.focusMode
            focusModeReason = created.reason
            focusModeRetried = created.retriedWithCompatibleFlags
            geometryGuard.startSession(
                ControllerSessionKey(captureGeneration.toInt(), created.displayId, width, height, orientation),
            )
        } catch (error: Exception) {
            android.util.Log.e("FGAA", "Virtual display creation failed", error)
            releaseAttemptResources()
            release()
            throw error
        }
        return describe()
    }

    @Synchronized override fun releaseDisplay(expectedGeneration: Long): String {
        checkCaller()
        check(expectedGeneration == generation) { "Virtual display session changed" }
        release()
        return describe()
    }

    @Synchronized override fun status(): String {
        checkCaller()
        return describe()
    }

    @Synchronized override fun launchGame(expectedGeneration: Long, packageName: String): String {
        checkCaller()
        if (Build.VERSION.SDK_INT < 26) error("Launching on an independent display requires Android 8.0 or newer")
        check(expectedGeneration == generation && display != null && teardown.isAcceptingInput(expectedGeneration)) {
            gameError.ifEmpty { "Virtual display session changed" }
        }
        require(packageName in io.github.fate_grand_automata.scripts.enums.GameServers.packageNames ||
            (BuildConfig.DEBUG && packageName == context.packageName)) { "Unsupported game package" }
        val targetDisplayId = display!!.display.displayId
        val nowMs = SystemClock.elapsedRealtime()
        val identity = Binder.clearCallingIdentity()
        try {
            val launchContext = context.createPackageContext("com.android.shell", 0)
            if (packageName != context.packageName) {
                // Record target package, displayId, and session generation BEFORE launching.
                gamePackage = packageName
                gameError = ""
                gameExited = false
                gameTaskGuard.registerBeforeLaunch(packageName, targetDisplayId, expectedGeneration, nowMs)
                geometryGuard.pinForegroundApp(packageName)
                try {
                    VirtualGameLauncher.launchOnDisplay(launchContext, packageName, targetDisplayId, ownerUid / 100000)
                } catch (error: Exception) {
                    gameTaskGuard.reset()
                    geometryGuard.pinForegroundApp(null)
                    gamePackage = null
                    throw error
                }
                // Confirm the launched task immediately so taskId is pinned before first input.
                val initial = evaluateGameTaskLocked(expectedGeneration, targetDisplayId, SystemClock.elapsedRealtime())
                if (initial is GameTaskDecision.StopSession) {
                    stopDueToGameFaultLocked(initial.reason)
                    error(initial.reason)
                }
                scheduleGameWatch(expectedGeneration)
                return describe()
            }
            val intent = if (BuildConfig.DEBUG && packageName == context.packageName)
                android.content.Intent().setClassName(packageName, "$packageName.VirtualDisplayProbeActivity")
            else VirtualGameLauncher.intentForGame(launchContext, packageName)
                ?: error("Game is not installed or has no launcher")
            // Reuse/move the existing Unity task. MULTIPLE_TASK creates a second
            // Unity Activity in the same process and can leave its render loop frozen.
            intent.flags = (intent.flags and android.content.Intent.FLAG_ACTIVITY_MULTIPLE_TASK.inv()) or
                android.content.Intent.FLAG_ACTIVITY_NEW_TASK or android.content.Intent.FLAG_ACTIVITY_SINGLE_TOP
            val options = android.app.ActivityOptions.makeBasic().apply { launchDisplayId = targetDisplayId }
            VirtualGameLauncher.start(intent, options.toBundle(), ownerUid / 100000)
        } finally {
            Binder.restoreCallingIdentity(identity)
        }
        return describe()
    }

    @Synchronized override fun touch(
        expectedGeneration: Long,
        method: Int,
        contact: Int,
        x: Int,
        y: Int,
        requestWidth: Int,
        requestHeight: Int,
    ): String {
        checkCaller()
        check(expectedGeneration == generation && display != null && teardown.isAcceptingInput(expectedGeneration)) {
            gameError.ifEmpty { "Virtual display session changed" }
        }
        val currentDisplay = display!!
        val id = currentDisplay.display.displayId
        check(id > 0) { "Refusing main-screen fallback on virtual input" }

        // Check orientation/geometry change mid-touch before injecting anything.
        val observedRotation = runCatching { currentDisplay.display.rotation }.getOrDefault(orientation)
        if (observedRotation != orientation) {
            handleGeometryChangeLocked(id, width, height, observedRotation)
            error("Display orientation changed; touch cancelled")
        }
        if (requestWidth != width || requestHeight != height) {
            cancelActiveTouchesLocked()
            error("Display dimensions changed; touch cancelled")
        }
        val geometryValidation = geometryGuard.validateInput(
            captureSession = expectedGeneration.toInt(),
            displayId = id,
            width = requestWidth,
            height = requestHeight,
            orientation = observedRotation,
        )
        if (geometryValidation is GeometryValidation.Rejected || latest == null) {
            cancelActiveTouchesLocked()
            val reason = (geometryValidation as? GeometryValidation.Rejected)?.reason
                ?: "Waiting for a fresh virtual display frame before input"
            error(reason)
        }

        val identity = Binder.clearCallingIdentity()
        try {
            // Verify target game task is still on the registered independent display BEFORE sending input.
            if (gameTaskGuard.isRegistered) {
                val now = SystemClock.elapsedRealtime()
                when (val decision = evaluateGameTaskLocked(expectedGeneration, id, now)) {
                    is GameTaskDecision.AllowInput -> Unit
                    is GameTaskDecision.BlockInputWait -> {
                        cancelActiveTouchesLocked()
                        error(decision.reason)
                    }
                    is GameTaskDecision.BlockInputAndMigrate -> {
                        cancelActiveTouchesLocked()
                        attemptTaskMigrationLocked(expectedGeneration, decision)
                        error(decision.reason)
                    }
                    is GameTaskDecision.StopSession -> {
                        stopDueToGameFaultLocked(decision.reason)
                        error(decision.reason)
                    }
                }
            }

            val args = LocalTouchArgs().apply {
                displayId = id
                width = requestWidth
                height = requestHeight
                this.method = method
                this.contact = contact
                this.x = x
                this.y = y
            }
            val controller = input ?: VirtualInput(context, id, width, height).also { input = it }
            controller.touch(args)
            geometryGuard.updateTouchState(id, controller.contacts, 0)
        } catch (failure: ReflectiveOperationException) {
            throw IllegalStateException("Virtual input unavailable: ${failure.javaClass.name}: ${failure.message}", failure)
        } catch (failure: LinkageError) {
            throw IllegalStateException("Virtual input unavailable: ${failure.javaClass.name}: ${failure.message}", failure)
        } finally {
            Binder.restoreCallingIdentity(identity)
        }
        return describe()
    }

    @Synchronized override fun cancelTouches(expectedGeneration: Long): String {
        checkCaller()
        check(expectedGeneration == generation && display != null) { gameError.ifEmpty { "Virtual display session changed" } }
        cancelActiveTouchesLocked()
        geometryGuard.updateTouchState(display?.display?.displayId, input?.contacts ?: 0, 0)
        return describe()
    }

    @Synchronized override fun frame(expectedGeneration: Long): ParcelFileDescriptor {
        checkCaller()
        check(expectedGeneration == generation && display != null && teardown.isAcceptingInput(expectedGeneration)) {
            gameError.ifEmpty { "Virtual display session changed" }
        }
        val snapshot = checkNotNull(latest) { "Virtual display has no frame yet" }
        check(snapshot.generation == expectedGeneration) { "Virtual display frame belongs to an expired session" }
        check(writers.size < 2) { "Too many pending virtual frames" }
        val transfer = VirtualFrameTransfer(snapshot, workerHandler) { completed ->
            synchronized(this) { writers.remove(completed) }
        }
        writers.add(transfer)
        transfer.start()
        return transfer.input
    }

    private fun currentHealthReport(): CaptureHealthReport {
        val now = SystemClock.elapsedRealtime()
        return healthTracker.evaluate(
            nowMs = now,
            input = CaptureHealthInput(
                sessionGeneration = generation,
                permissionAlive = owner?.isBinderAlive != false,
                serviceAlive = display != null,
                gameExited = gameExited,
                gameExitReason = gameError,
                awaitingFreshFrame = geometryGuard.awaitingFreshFrame || latest == null,
                sessionStartedAtMs = sessionStartedAtMs,
                lastFrameSequence = frames.get(),
                lastFrameAtMs = lastFrameAtMs,
                lastFrameWallMs = lastFrameWallMs,
                liveProbeHealthy = display != null && teardown.isAcceptingInput(generation),
                consecutiveReadFailures = 0,
            ),
        )
    }

    private fun describe(): String {
        val report = currentHealthReport()
        return JSONObject()
            .put("protocol", 1)
            .put("uid", Process.myUid())
            .put("pid", Process.myPid())
            .put("generation", generation)
            .put("displayId", display?.display?.displayId ?: -1)
            .put("width", width)
            .put("height", height)
            .put("orientation", orientation)
            .put("geometryEpoch", geometryGuard.geometryEpoch)
            .put("awaitingFreshFrame", geometryGuard.awaitingFreshFrame || latest == null)
            .put("frames", frames.get())
            .put("pendingFrames", writers.size)
            .put("contacts", input?.contacts ?: 0)
            .put("requestedFocusMode", requestedFocusMode.name)
            .put("focusMode", focusMode.name)
            .put("focusModeReason", focusModeReason)
            .put("focusModeRetried", focusModeRetried)
            .put("gamePackage", gamePackage ?: "")
            .put("gameTaskState", gameTaskGuard.state.name)
            .put("gameTaskId", gameTaskGuard.confirmedTaskId ?: -1)
            .put("gameMigrationAttempts", gameTaskGuard.migrationAttempts)
            .put("lastFrameAtMs", lastFrameAtMs)
            .put("lastFrameWallMs", lastFrameWallMs)
            .put("frameAgeMs", report.frameAgeMs)
            .put("healthState", report.state.name)
            .put("recoveryAction", report.recoveryAction.name)
            .put("frameUsableForInput", report.isFrameUsableForInput)
            .put("inFlightImages", teardown.inFlightImageCount())
            .put("error", gameError)
            .toString()
    }

    private fun release() {
        val oldReader = reader
        val oldDisplay = display
        teardown.stopOrdered(
            onDisableInputAndFrames = {
                // Step 1: disable new input & frame acquisition, abort pending game watch/migration,
                // cancel active touches, clear task refs and in-flight frame transfers.
                keepGameTask?.let { workerHandler.removeCallbacks(it) }
                keepGameTask = null
                gamePackage = null
                gameTaskGuard.reset()
                geometryGuard.stop()
                cancelActiveTouchesLocked()
                input = null
                reader = null
                display = null
                latest = null
                writers.toList().forEach { it.cancel("Virtual display released") }
                writers.clear()
            },
            onDetachListeners = {
                // Step 2: detach ImageReader listener before waiting for in-flight images.
                oldReader?.setOnImageAvailableListener(null, null)
            },
            // Step 3 (inside OrderedTeardownCoordinator): wait for in-flight image release.
            onCloseReaderAndDisplay = {
                // Step 4: detach surface & release VirtualDisplay BEFORE closing ImageReader
                // to avoid abandoned BufferQueue producer errors, then reset all counters.
                runCatching { oldDisplay?.surface = null }
                runCatching { oldDisplay?.release() }
                runCatching { oldReader?.close() }
                width = 0
                height = 0
                orientation = 0
                frames.set(0)
                lastFrameAtMs = 0L
                lastFrameWallMs = 0L
            },
        )
    }

    @Synchronized override fun destroy() {
        val caller = Binder.getCallingUid()
        check(caller == ownerUid || caller == 0 || caller == 2000) { "Unauthorized service shutdown" }
        release()
        death?.let { owner?.unlinkToDeath(it, 0) }; owner = null; death = null
        worker.quitSafely()
        System.exit(0)
    }
}
