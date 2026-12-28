package io.github.heptagon196.fgaa

import org.opencv.core.Core

/**
 * Pure JVM-testable coordinator that centralizes App-process `libopencv_java4.so` loading and
 * `Core.setNumThreads(...)` capping to prevent OpenCV's `parallel_for_` pool from spawning
 * N-1 worker threads (e.g. 7 workers on 8-core Android SoCs) that burn kernel futex contention.
 *
 * Thread-safety & idempotency invariants:
 * - [ensureLoaded] loads `opencv_java4` at most once and applies `Core.setNumThreads(configured)`
 *   under the same lock BEFORE returning `true`, so no caller can invoke `cvtColor`/`matchTemplate`
 *   on an uncapped pool.
 * - [ensureThreadCapApplied] applies `Core.setNumThreads(configured)` idempotently even if
 *   `engine/host` (`HostOpenCv.load()`) already loaded `opencv_java4` before `CapturePixels` ran,
 *   WITHOUT eagerly loading the 15-20 MiB `.so` if OpenCV has not yet been loaded.
 * - Both entry points catch `Throwable` / `LinkageError` safely for JVM unit tests without native `.so`.
 */
internal class OpenCvRuntimeCoordinator(
    private val loadLibrary: () -> Unit = { System.loadLibrary(AndroidOpenCvRuntime.NATIVE_LIBRARY_NAME) },
    private val readSysprop: (String) -> String? = { key -> System.getProperty(key) },
    private val setNumThreads: (Int) -> Unit = { threads -> Core.setNumThreads(threads) },
    private val getNumThreads: () -> Int = { Core.getNumThreads() },
    private val logInfo: (String) -> Unit = { message ->
        runCatching { android.util.Log.i(AndroidOpenCvRuntime.LOG_TAG, message) }
    },
    private val logWarn: (String, Throwable) -> Unit = { message, error ->
        runCatching { android.util.Log.w(AndroidOpenCvRuntime.LOG_TAG, message, error) }
    },
) {
    private val lock = Any()

    @Volatile private var libraryLoaded = false
    @Volatile private var loadFailed = false
    @Volatile private var threadCapApplied = false
    @Volatile private var capFailedAfterLoad = false
    @Volatile private var appliedConfiguredThreads = 0
    @Volatile private var appliedActualThreads = 0
    private var capFailureLogged = false

    val isLoaded: Boolean get() = libraryLoaded
    val isThreadCapApplied: Boolean get() = threadCapApplied
    val configuredThreads: Int get() = appliedConfiguredThreads
    val actualThreads: Int get() = appliedActualThreads

    /**
     * Loads `libopencv_java4.so` (if not already loaded) and immediately caps its `parallel_for_`
     * thread pool before returning `true`. Returns `false` safely when native OpenCV is unavailable.
     */
    fun ensureLoaded(): Boolean {
        if (libraryLoaded && (threadCapApplied || capFailedAfterLoad)) return true
        if (loadFailed) return false
        return synchronized(lock) {
            if (libraryLoaded && (threadCapApplied || capFailedAfterLoad)) return@synchronized true
            if (loadFailed) return@synchronized false
            if (!libraryLoaded) {
                try {
                    loadLibrary()
                    libraryLoaded = true
                } catch (_: Throwable) {
                    loadFailed = true
                    return@synchronized false
                }
            }
            applyThreadCapLocked(alreadyLoaded = true)
            true
        }
    }

    /**
     * Idempotently applies `Core.setNumThreads(...)` when `opencv_java4` is already loaded in the
     * process (for example via `engine/host` `HostOpenCv.load()`). Does NOT load the native library
     * if it is not yet present and never throws when native symbols are unavailable.
     */
    fun ensureThreadCapApplied(): Boolean {
        if (threadCapApplied) return true
        return synchronized(lock) {
            if (threadCapApplied) return@synchronized true
            applyThreadCapLocked(alreadyLoaded = libraryLoaded)
        }
    }

    private fun applyThreadCapLocked(alreadyLoaded: Boolean): Boolean {
        if (threadCapApplied) return true
        val configured = AndroidOpenCvRuntime.resolveConfiguredThreads(
            readSysprop(AndroidOpenCvRuntime.SYSPROP_NUM_THREADS),
        )
        return try {
            setNumThreads(configured)
            val actual = try {
                getNumThreads()
            } catch (_: Throwable) {
                -1
            }
            libraryLoaded = true
            loadFailed = false
            capFailedAfterLoad = false
            appliedConfiguredThreads = configured
            appliedActualThreads = actual
            threadCapApplied = true
            logInfo("OpenCV initialized numThreads=$actual (configured=$configured)")
            true
        } catch (error: Throwable) {
            if (alreadyLoaded) {
                capFailedAfterLoad = true
                if (!capFailureLogged) {
                    capFailureLogged = true
                    logWarn("Failed to apply OpenCV numThreads=$configured", error)
                }
            }
            false
        }
    }
}

/**
 * Process-wide Android App OpenCV runtime loader and thread-pool cap.
 *
 * IMPORTANT: Call ONLY inside the Android App process (`CapturePixels.bgrAppFast`,
 * `CapturePixels.isNativeOpenCvAvailable`, `NativeFgaBridge`). Shizuku `app_process` UserServices
 * (`LocalShizukuService`, `VirtualDisplayService`) MUST remain completely OpenCV-free.
 */
internal object AndroidOpenCvRuntime {
    const val NATIVE_LIBRARY_NAME = "opencv_java4"
    const val SYSPROP_NUM_THREADS = "fgaa.opencv.numThreads"
    const val DEFAULT_NUM_THREADS = 2
    const val MIN_NUM_THREADS = 1
    const val MAX_NUM_THREADS = 8
    const val LOG_TAG = "FGAA"

    private val coordinator = OpenCvRuntimeCoordinator()

    val isLoaded: Boolean get() = coordinator.isLoaded
    val isThreadCapApplied: Boolean get() = coordinator.isThreadCapApplied

    /**
     * Resolves the OpenCV `parallel_for_` thread cap from optional JVM property [SYSPROP_NUM_THREADS].
     * Valid positive integers are clamped to `[MIN_NUM_THREADS, MAX_NUM_THREADS]` (`1..8`);
     * missing, blank, non-numeric, zero, or negative values fall back to [DEFAULT_NUM_THREADS] (`2`).
     */
    fun resolveConfiguredThreads(rawValue: String? = System.getProperty(SYSPROP_NUM_THREADS)): Int {
        val parsed = rawValue?.trim()?.toIntOrNull()
        return if (parsed == null || parsed <= 0) {
            DEFAULT_NUM_THREADS
        } else {
            parsed.coerceIn(MIN_NUM_THREADS, MAX_NUM_THREADS)
        }
    }

    /** Loads `opencv_java4` (if needed) and applies the Android thread-pool cap idempotently. */
    fun ensureLoaded(): Boolean = coordinator.ensureLoaded()

    /** Applies the Android thread-pool cap idempotently if `opencv_java4` is already loaded. */
    fun ensureThreadCapApplied(): Boolean = coordinator.ensureThreadCapApplied()
}
