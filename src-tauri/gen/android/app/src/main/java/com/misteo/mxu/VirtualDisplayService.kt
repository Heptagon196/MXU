package com.misteo.mxu

import android.content.Context
import android.graphics.PixelFormat
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.ImageReader
import android.os.Binder
import android.os.Handler
import android.os.HandlerThread
import android.os.IBinder
import android.os.Process
import android.os.ParcelFileDescriptor
import org.json.JSONObject
import java.util.concurrent.atomic.AtomicLong

/** Shizuku-owned process. Only this app UID may control its leased display. */
class VirtualDisplayService(private val context: Context) : IVirtualDisplayService.Stub() {
    private val ownerUid = context.applicationInfo.uid
    private var owner: IBinder? = null
    private var death: IBinder.DeathRecipient? = null
    private val worker = HandlerThread("FGAA virtual capture").apply { start() }
    private var display: VirtualDisplay? = null
    @Volatile private var reader: ImageReader? = null
    private var generation = 0L
    private val frames = AtomicLong(0)
    private var width = 0
    private var height = 0
    private var latest: VirtualFrame? = null
    private val writers = mutableSetOf<VirtualFrameTransfer>()
    private var input: VirtualInput? = null
    private val gameHandler = Handler(worker.looper)
    private var gamePackage: String? = null
    private var gameMissingSince: Long? = null
    private var gameError = ""
    init {
        // Our explicit owner Binder controls the lifetime, including app death.
        // Also reap a service whose client disappears before attach completes.
        gameHandler.postDelayed({ synchronized(this) {
            if (owner == null) { release(); worker.quitSafely(); System.exit(0) }
        } }, 15000)
    }
    private val keepGameOnDisplay = object : Runnable {
        override fun run() = synchronized(this@VirtualDisplayService) {
            val target = display ?: return@synchronized
            val packageName = gamePackage ?: return@synchronized
            try {
                // Login SDK activities may reparent the entire game task to the
                // main display. Retain the leased task without relaunching it.
                val present = VirtualGameLauncher.moveGameTask(context, packageName, target.display.displayId) ||
                    VirtualGameLauncher.hasGameTaskOnDisplay(context, packageName, target.display.displayId)
                if (present) gameMissingSince = null
                else {
                    val now = android.os.SystemClock.elapsedRealtime()
                    val since = gameMissingSince ?: now.also { gameMissingSince = it }
                    check(now - since < 5000) { "Game exited or disappeared from the independent display; reconnect to launch it again" }
                }
                gameHandler.postDelayed(this, 500)
            } catch (error: Exception) {
                android.util.Log.e("FGAA", "Game task left its leased display", error)
                gameError = error.message ?: "Game exited the independent display"
                // Never continue automation against a frozen last frame.
                release()
            }
        }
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
    // Shizuku uses the AOSP hidden SUPPORTS_TOUCH (bit 6) and
    // DESTROY_CONTENT_ON_REMOVAL (bit 8) flags, absent from SDK @IntDef.
    @android.annotation.SuppressLint("WrongConstant")
    @Synchronized override fun createDisplay(requestWidth: Int, requestHeight: Int, density: Int): String {
        checkCaller()
        require(VirtualFrame.validDimensions(requestWidth, requestHeight) &&
            density in 120..480) { "Invalid virtual display dimensions" }
        check(display == null) { "Release the current display before creating another" }
        check(generation < Long.MAX_VALUE) { "Virtual display generation exhausted" }
        generation++
        gameError = ""
        val images = ImageReader.newInstance(requestWidth, requestHeight, PixelFormat.RGBA_8888, 2)
        reader = images; frames.set(0)
        val captureGeneration = generation
        images.setOnImageAvailableListener({ source ->
            try { source.acquireLatestImage()?.use { image ->
                if (reader === source) {
                    val plane = image.planes[0]
                    val bgr = CapturePixels.bgr(plane.buffer, requestWidth, requestHeight, plane.rowStride, plane.pixelStride)
                    synchronized(this) {
                        if (reader === source && generation == captureGeneration) {
                            latest = VirtualFrame(generation, frames.incrementAndGet(), requestWidth, requestHeight, bgr)
                        }
                    }
                }
            } }
            catch (error: Exception) { if (reader === source) android.util.Log.w("FGAA", "Virtual capture failed", error) }
        }, Handler(worker.looper))
        try {
            val shellContext = context.createPackageContext("com.android.shell", 0)
            val manager = DisplayManager::class.java.getDeclaredConstructor(Context::class.java).newInstance(shellContext)
            var flags = DisplayManager.VIRTUAL_DISPLAY_FLAG_PUBLIC or DisplayManager.VIRTUAL_DISPLAY_FLAG_PRESENTATION or
                DisplayManager.VIRTUAL_DISPLAY_FLAG_OWN_CONTENT_ONLY or (1 shl 6) or (1 shl 8)
            // Older Android shell identities cannot create trusted displays. Field
            // availability alone does not imply permission to use these flags.
            val trusted = shellContext.checkPermission("android.permission.ADD_TRUSTED_DISPLAY",
                Process.myPid(), Process.myUid()) == android.content.pm.PackageManager.PERMISSION_GRANTED
            if (trusted) {
                // Newer Android can keep Unity focused independently of the main app.
                for (name in arrayOf("VIRTUAL_DISPLAY_FLAG_TRUSTED", "VIRTUAL_DISPLAY_FLAG_OWN_FOCUS",
                    "VIRTUAL_DISPLAY_FLAG_STEAL_TOP_FOCUS_DISABLED")) {
                    flags = flags or runCatching { DisplayManager::class.java.getField(name).getInt(null) }.getOrDefault(0)
                }
            }
            display = checkNotNull(manager.createVirtualDisplay("FGAA background", requestWidth, requestHeight, density, images.surface, flags))
            width = requestWidth; height = requestHeight
        } catch (error: Exception) {
            android.util.Log.e("FGAA", "Virtual display creation failed", error)
            release()
            throw IllegalStateException("Virtual display creation failed", error)
        }
        return describe()
    }
    @Synchronized override fun releaseDisplay(expectedGeneration: Long): String {
        checkCaller()
        check(expectedGeneration == generation) { "Virtual display session changed" }
        release()
        return describe()
    }
    @Synchronized override fun status(): String { checkCaller(); return describe() }
    @Synchronized override fun launchGame(expectedGeneration: Long, packageName: String): String {
        checkCaller()
        if (android.os.Build.VERSION.SDK_INT < 26) error("Launching on an independent display requires Android 8.0 or newer")
        check(expectedGeneration == generation && display != null) { gameError.ifEmpty { "Virtual display session changed" } }
        require(packageName in io.github.fate_grand_automata.scripts.enums.GameServers.packageNames ||
            (BuildConfig.DEBUG && packageName == context.packageName)) { "Unsupported game package" }
        val identity = Binder.clearCallingIdentity()
        try {
            val launchContext = context.createPackageContext("com.android.shell", 0)
            if (packageName != context.packageName) {
                VirtualGameLauncher.launchOnDisplay(launchContext, packageName, display!!.display.displayId, ownerUid / 100000)
                gamePackage = packageName
                gameHandler.removeCallbacks(keepGameOnDisplay)
                gameHandler.postDelayed(keepGameOnDisplay, 500)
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
            val options = android.app.ActivityOptions.makeBasic().apply { launchDisplayId = display!!.display.displayId }
            VirtualGameLauncher.start(intent, options.toBundle(), ownerUid / 100000)
        } finally { Binder.restoreCallingIdentity(identity) }
        return describe()
    }
    @Synchronized override fun touch(expectedGeneration: Long, method: Int, contact: Int, x: Int, y: Int, requestWidth: Int, requestHeight: Int): String {
        checkCaller()
        check(expectedGeneration == generation && display != null) { gameError.ifEmpty { "Virtual display session changed" } }
        val id = display!!.display.displayId
        val args = LocalTouchArgs().apply {
            displayId = id; width = requestWidth; height = requestHeight
            this.method = method; this.contact = contact; this.x = x; this.y = y
        }
        val identity = Binder.clearCallingIdentity()
        try {
            val controller = input ?: VirtualInput(context, id, width, height).also { input = it }
            controller.touch(args)
        } catch (failure: ReflectiveOperationException) {
            throw IllegalStateException("Virtual input unavailable: ${failure.javaClass.name}: ${failure.message}", failure)
        } catch (failure: LinkageError) {
            throw IllegalStateException("Virtual input unavailable: ${failure.javaClass.name}: ${failure.message}", failure)
        } finally { Binder.restoreCallingIdentity(identity) }
        return describe()
    }
    @Synchronized override fun cancelTouches(expectedGeneration: Long): String {
        checkCaller()
        check(expectedGeneration == generation && display != null) { gameError.ifEmpty { "Virtual display session changed" } }
        val identity = Binder.clearCallingIdentity()
        try { input?.cancel() } finally { Binder.restoreCallingIdentity(identity) }
        return describe()
    }
    @Synchronized override fun frame(expectedGeneration: Long): ParcelFileDescriptor {
        checkCaller()
        check(expectedGeneration == generation && display != null) { gameError.ifEmpty { "Virtual display session changed" } }
        val snapshot = checkNotNull(latest) { "Virtual display has no frame yet" }
        check(writers.size < 2) { "Too many pending virtual frames" }
        val transfer = VirtualFrameTransfer(snapshot, Handler(worker.looper)) { completed ->
            synchronized(this) { writers.remove(completed) }
        }
        writers.add(transfer)
        transfer.start()
        return transfer.input
    }
    private fun describe() = JSONObject().put("protocol", 1).put("uid", Process.myUid()).put("pid", Process.myPid())
        .put("generation", generation).put("displayId", display?.display?.displayId ?: -1)
        .put("width", width).put("height", height).put("frames", frames.get()).put("pendingFrames", writers.size)
        .put("contacts", input?.contacts ?: 0).put("error", gameError).toString()
    private fun release() {
        gamePackage = null
        gameMissingSince = null
        gameHandler.removeCallbacks(keepGameOnDisplay)
        val identity = Binder.clearCallingIdentity()
        try { runCatching { input?.cancel() }.onFailure { android.util.Log.w("FGAA", "Virtual input cancellation failed", it) } }
        finally { input = null; Binder.restoreCallingIdentity(identity) }
        val oldReader = reader; reader = null
        latest = null
        writers.forEach { it.cancel("Virtual display released") }
        display?.release(); display = null
        oldReader?.close(); width = 0; height = 0; frames.set(0)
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
