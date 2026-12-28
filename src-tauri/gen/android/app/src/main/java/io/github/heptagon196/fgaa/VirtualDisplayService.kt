package io.github.heptagon196.fgaa

import android.content.Context
import android.content.pm.PackageManager
import android.graphics.PixelFormat
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.Image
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
import android.view.Surface
import org.json.JSONObject
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference

/** Shizuku-owned process. Only this app UID may control its leased display. */
class VirtualDisplayService(private val context: Context) : IVirtualDisplayService.Stub() {
    private val ownerUid = context.applicationInfo.uid
    private var owner: IBinder? = null
    private var death: IBinder.DeathRecipient? = null
    private val worker = HandlerThread("FGAA virtual capture").apply { start() }
    private val workerHandler = Handler(worker.looper)
    private val transferExecutor = VirtualFrameTransfer.newTransferExecutor("FGAA virtual frame")
    private var display: VirtualDisplay? = null
    @Volatile private var reader: ImageReader? = null
    private var generation = 0L
    private val frames = AtomicLong(0)
    private var width = 0
    private var height = 0
    private var orientation = 0
    private var latest: VirtualFrame? = null
    private var externalSurfaceAttached = false
    private var externalCaptureSurface: Surface? = null
    private val spare = AtomicReference<ByteArray?>()
    private val writers = mutableSetOf<VirtualFrameTransfer>()
    private var input: VirtualInput? = null
    private var gamePackage: String? = null
    private var gameError = ""
    private var gameExited = false

    // M1 policy / guard components
    private val teardown = OrderedTeardownCoordinator()
    private val imageGate = LazyImageGate<Image>(teardown)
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
            if (owner == null) {
                release()
                runCatching { transferExecutor.shutdownNow() }
                worker.quitSafely()
                System.exit(0)
            }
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
                    release()
                    runCatching { transferExecutor.shutdownNow() }
                    worker.quitSafely()
                    System.exit(0)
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

    private fun convertImageToBgr(image: Image): Triple<Int, Int, ByteArray> {
        val plane = image.planes[0]
        val w = image.width
        val h = image.height
        val pixels = CapturePixels.bgr(
            buffer = plane.buffer,
            width = w,
            height = h,
            rowStride = plane.rowStride,
            pixelStride = plane.pixelStride,
            reusable = spare.getAndSet(null),
        )
        return Triple(w, h, pixels)
    }

    private fun commitConvertedFrameLocked(
        source: ImageReader,
        captureGeneration: Long,
        imageWidth: Int,
        imageHeight: Int,
        bgr: ByteArray,
    ): Boolean {
        if (!teardown.isFramePublishAllowed(captureGeneration) ||
            reader !== source ||
            generation != captureGeneration ||
            externalSurfaceAttached
        ) {
            return false
        }
        val currentDisplay = display ?: return false
        val observedRotation = runCatching { currentDisplay.display.rotation }.getOrDefault(orientation)
        if (imageWidth != width || imageHeight != height || observedRotation != orientation) {
            handleGeometryChangeLocked(currentDisplay.display.displayId, imageWidth, imageHeight, observedRotation)
            return false
        }
        val seq = frames.incrementAndGet()
        val nowMono = SystemClock.elapsedRealtime()
        val nowWall = System.currentTimeMillis()
        val key = ControllerSessionKey(captureGeneration.toInt(), currentDisplay.display.displayId, imageWidth, imageHeight, observedRotation)
        geometryGuard.onFrameCaptured(key, geometryGuard.geometryEpoch, seq, nowMono, gamePackage)
        lastFrameAtMs = nowMono
        lastFrameWallMs = nowWall
        val previous = latest
        latest = VirtualFrame(captureGeneration, seq, imageWidth, imageHeight, bgr)
        if (previous != null && writers.none { it.references(previous.bgr) }) {
            spare.set(previous.bgr)
        }
        return true
    }

    private fun createImageReader(requestWidth: Int, requestHeight: Int, captureGeneration: Long): ImageReader {
        val images = ImageReader.newInstance(requestWidth, requestHeight, PixelFormat.RGBA_8888, 2)
        // Lazy on-demand conversion (C1): only convert frame 1 to clear awaitingFreshFrame,
        // then unregister listener immediately so idle/animation compositor updates perform ZERO conversion.
        images.setOnImageAvailableListener({ source ->
            val converted = try {
                imageGate.acquireAndConvertOnDemand(
                    expectedEpoch = captureGeneration,
                    acquire = { if (reader === source) source.acquireLatestImage() else null },
                    convert = ::convertImageToBgr,
                )
            } catch (error: Exception) {
                if (reader === source) android.util.Log.w("FGAA", "Virtual capture failed", error)
                null
            } ?: return@setOnImageAvailableListener

            val committed = synchronized(this) {
                commitConvertedFrameLocked(
                    source = source,
                    captureGeneration = captureGeneration,
                    imageWidth = converted.first,
                    imageHeight = converted.second,
                    bgr = converted.third,
                )
            }
            if (committed) {
                runCatching { source.setOnImageAvailableListener(null, null) }
            }
        }, workerHandler)
        return images
    }

    /**
     * Pulls and converts any newer frame from the Shizuku-side [ImageReader] strictly OUTSIDE
     * `synchronized(this)` so [OrderedTeardownCoordinator] can never deadlock.
     */
    private fun refreshLatestFromReaderIfNeeded(expectedGeneration: Long) {
        val source = synchronized(this) {
            if (expectedGeneration == generation && !externalSurfaceAttached) reader else null
        } ?: return
        val converted = try {
            imageGate.acquireAndConvertOnDemand(
                expectedEpoch = expectedGeneration,
                acquire = { if (reader === source) source.acquireLatestImage() else null },
                convert = ::convertImageToBgr,
            )
        } catch (error: Exception) {
            if (reader === source) android.util.Log.w("FGAA", "Virtual lazy capture failed", error)
            null
        } ?: return

        synchronized(this) {
            commitConvertedFrameLocked(
                source = source,
                captureGeneration = expectedGeneration,
                imageWidth = converted.first,
                imageHeight = converted.second,
                bgr = converted.third,
            )
        }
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
        spare.set(null)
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
        externalSurfaceAttached = false
        spare.set(null)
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
            if (Process.myUid() == 0 && hasRootPackageUidMismatch(error)) {
                throw IllegalStateException(
                    "Android 12/12L rejects independent VirtualDisplay creation when Shizuku runs as root (UID 0: packageName must match the calling uid). Start Shizuku via ADB/Wireless Debugging (shell UID 2000) or switch to Local Shizuku mode.",
                    error,
                )
            }
            throw error
        }
        return describe()
    }

    private fun hasRootPackageUidMismatch(error: Throwable): Boolean {
        val visited = HashSet<Throwable>()
        var current: Throwable? = error
        while (current != null && visited.add(current)) {
            if (current is SecurityException &&
                current.message?.contains("packageName must match the calling uid", ignoreCase = true) == true
            ) {
                return true
            }
            current = current.cause
        }
        return false
    }

    /**
     * Attaches an App-process [ImageReader.getSurface] directly to the leased [VirtualDisplay] (C4),
     * eliminating Shizuku pixel conversion and BGR pipe transfer completely.
     * Takes ownership of the Binder-unparceled [surface] and deterministically releases it on
     * rejection, replacement, detach, or display teardown.
     */
    @Synchronized override fun attachCaptureSurface(expectedGeneration: Long, surface: Surface?): String {
        try {
            checkCaller()
            require(surface != null && surface.isValid) { "Capture Surface is missing or invalid" }
            check(expectedGeneration == generation && display != null && teardown.isAcceptingInput(expectedGeneration)) {
                gameError.ifEmpty { "Virtual display session changed" }
            }
        } catch (error: Throwable) {
            runCatching { surface?.release() }
            throw error
        }
        val currentDisplay = display!!
        val oldReader = reader
        val oldExternalSurface = externalCaptureSurface
        reader = null
        externalSurfaceAttached = true
        externalCaptureSurface = surface
        currentDisplay.surface = surface
        if (oldExternalSurface != null && oldExternalSurface !== surface) {
            runCatching { oldExternalSurface.release() }
        }
        runCatching { oldReader?.setOnImageAvailableListener(null, null) }
        // Close old Shizuku-side reader strictly after any in-flight image acquisition releases imageLock.
        workerHandler.post {
            imageGate.runAfterInFlightReleased {
                runCatching { oldReader?.close() }
            }
        }
        latest = null
        writers.toList().forEach { it.cancel("Switched to direct App capture surface") }
        writers.clear()
        spare.set(null)

        val nowMono = SystemClock.elapsedRealtime()
        val nowWall = System.currentTimeMillis()
        val seq = frames.incrementAndGet()
        lastFrameAtMs = nowMono
        lastFrameWallMs = nowWall
        val key = ControllerSessionKey(
            expectedGeneration.toInt(),
            currentDisplay.display.displayId,
            width,
            height,
            orientation,
        )
        geometryGuard.onFrameCaptured(key, geometryGuard.geometryEpoch, seq, nowMono, gamePackage)
        return describe()
    }

    /** Restores a lazy Shizuku-side [ImageReader] when App-side capture stops while the display lives on. */
    @Synchronized override fun detachCaptureSurface(expectedGeneration: Long): String {
        checkCaller()
        if (expectedGeneration == generation && display != null && externalSurfaceAttached &&
            teardown.isAcceptingInput(expectedGeneration)
        ) {
            val oldExternalSurface = externalCaptureSurface
            externalCaptureSurface = null
            externalSurfaceAttached = false
            val replacement = createImageReader(width, height, expectedGeneration)
            reader = replacement
            runCatching { display?.surface = replacement.surface }
            runCatching { oldExternalSurface?.release() }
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
        val hasFrameReady = latest != null || externalSurfaceAttached
        if (geometryValidation is GeometryValidation.Rejected || !hasFrameReady) {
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

    @Synchronized override fun pressKey(expectedGeneration: Long, keyCode: Int): String {
        checkCaller()
        require(keyCode > 0) { "Invalid key code: $keyCode" }
        check(expectedGeneration == generation && display != null && teardown.isAcceptingInput(expectedGeneration)) {
            gameError.ifEmpty { "Virtual display session changed" }
        }
        val currentDisplay = display!!
        val id = currentDisplay.display.displayId
        check(id > 0) { "Refusing main-screen fallback on virtual key input" }

        val observedRotation = runCatching { currentDisplay.display.rotation }.getOrDefault(orientation)
        if (observedRotation != orientation) {
            handleGeometryChangeLocked(id, width, height, observedRotation)
            error("Display orientation changed; key input cancelled")
        }
        val geometryValidation = geometryGuard.validateInput(
            captureSession = expectedGeneration.toInt(),
            displayId = id,
            width = width,
            height = height,
            orientation = observedRotation,
        )
        val hasFrameReady = latest != null || externalSurfaceAttached
        if (geometryValidation is GeometryValidation.Rejected || !hasFrameReady) {
            cancelActiveTouchesLocked()
            val reason = (geometryValidation as? GeometryValidation.Rejected)?.reason
                ?: "Waiting for a fresh virtual display frame before input"
            error(reason)
        }

        val identity = Binder.clearCallingIdentity()
        try {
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

            val controller = input ?: VirtualInput(context, id, width, height).also { input = it }
            controller.pressKey(keyCode)
        } catch (failure: ReflectiveOperationException) {
            throw IllegalStateException("Virtual input unavailable: ${failure.javaClass.name}: ${failure.message}", failure)
        } catch (failure: LinkageError) {
            throw IllegalStateException("Virtual input unavailable: ${failure.javaClass.name}: ${failure.message}", failure)
        } finally {
            Binder.restoreCallingIdentity(identity)
        }
        return describe()
    }

    override fun frame(expectedGeneration: Long): ParcelFileDescriptor =
        frameIfChanged(expectedGeneration, lastSequence = 0L, outStatus = null)
            ?: error("Virtual display has no frame yet")

    override fun frameIfChanged(
        expectedGeneration: Long,
        lastSequence: Long,
        outStatus: Array<String>?,
    ): ParcelFileDescriptor? {
        checkCaller()
        refreshLatestFromReaderIfNeeded(expectedGeneration)
        return synchronized(this) {
            check(expectedGeneration == generation && display != null && teardown.isAcceptingInput(expectedGeneration)) {
                gameError.ifEmpty { "Virtual display session changed" }
            }
            if (externalSurfaceAttached) {
                if (outStatus != null && outStatus.isNotEmpty()) outStatus[0] = describe()
                return@synchronized null
            }
            val snapshot = checkNotNull(latest) { "Virtual display has no frame yet" }
            check(snapshot.generation == expectedGeneration) { "Virtual display frame belongs to an expired session" }
            if (outStatus != null && outStatus.isNotEmpty()) {
                outStatus[0] = describe()
            }
            if (lastSequence > 0L && snapshot.sequence == lastSequence) {
                // Sequence unchanged: skip pipe creation & full BGR transfer completely (C1).
                return@synchronized null
            }
            check(writers.size < 2) { "Too many pending virtual frames" }
            val transfer = VirtualFrameTransfer(snapshot, workerHandler, executor = transferExecutor) { completed ->
                synchronized(this) {
                    writers.remove(completed)
                    if (latest?.bgr !== completed.bgr && writers.none { it.references(completed.bgr) }) {
                        spare.set(completed.bgr)
                    }
                }
            }
            writers.add(transfer)
            transfer.start()
            transfer.input
        }
    }

    private fun currentHealthReport(): CaptureHealthReport {
        val now = SystemClock.elapsedRealtime()
        val hasFrameReady = latest != null || externalSurfaceAttached
        return healthTracker.evaluate(
            nowMs = now,
            input = CaptureHealthInput(
                sessionGeneration = generation,
                permissionAlive = owner?.isBinderAlive != false,
                serviceAlive = display != null,
                gameExited = gameExited,
                gameExitReason = gameError,
                awaitingFreshFrame = geometryGuard.awaitingFreshFrame || !hasFrameReady,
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
        val hasFrameReady = latest != null || externalSurfaceAttached
        return JSONObject()
            .put("protocol", 1)
            .put("uid", Process.myUid())
            .put("pid", Process.myPid())
            .put("generation", generation)
            .put("displayId", display?.display?.displayId ?: -1)
            .put("width", width)
            .put("height", height)
            .put("orientation", orientation)
            .put("surfaceDirect", externalSurfaceAttached)
            .put("geometryEpoch", geometryGuard.geometryEpoch)
            .put("awaitingFreshFrame", geometryGuard.awaitingFreshFrame || !hasFrameReady)
            .put("frames", frames.get())
            .put("pendingFrames", writers.size)
            .put("contacts", input?.contacts ?: 0)
            .put("inputFaulted", input?.isFaulted == true)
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
        val oldExternalSurface = externalCaptureSurface
        externalCaptureSurface = null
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
                externalSurfaceAttached = false
                writers.toList().forEach { it.cancel("Virtual display released") }
                spare.set(null)
                writers.clear()
            },
            onDetachListeners = {
                // Step 2: detach ImageReader listener before waiting for in-flight images.
                oldReader?.setOnImageAvailableListener(null, null)
                imageGate.closeRetained()
            },
            // Step 3 (inside OrderedTeardownCoordinator): wait for in-flight image release.
            onCloseReaderAndDisplay = {
                // Step 4: detach surface & release VirtualDisplay BEFORE closing ImageReader /
                // releasing Binder-owned external Surface to avoid abandoned BufferQueue errors.
                runCatching { oldDisplay?.surface = null }
                runCatching { oldDisplay?.release() }
                runCatching { oldExternalSurface?.release() }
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
        runCatching { transferExecutor.shutdownNow() }
        worker.quitSafely()
        System.exit(0)
    }
}
