package com.misteo.mxu

import app.tauri.plugin.JSObject

/** One producer feeds Maa's process-global frame ABI. Blocking IPC never runs on the UI thread. */
object VirtualNativeCapture {
    private data class Producer(val session: Int, val lease: VirtualDisplayLease, val width: Int, val height: Int)
    private val lock = Any()
    private val inputLock = Any()
    @Volatile private var producer: Producer? = null
    private var revision = 0L
    private var starting = false
    private var draining = false
    private var error = ""

    fun start(generation: Long): JSObject {
        val token = synchronized(lock) {
            check(producer == null && !starting && !draining) { "Stop the current virtual capture before starting another" }
            starting = true; error = ""; ++revision
        }
        try {
            val lease = VirtualDisplaySession.captureLease(generation)
            val first = lease.frame()
            val owner = synchronized(lock) {
                check(token == revision && starting) { "Virtual capture start cancelled" }
                val session = NativeFrameBridge.begin(lease.displayId)
                check(session >= 0) { "Stop the current capture before starting another" }
                try {
                    check(NativeFrameBridge.publish(session, first.width, first.height, first.bgr)) { "Unable to publish virtual frame" }
                    Producer(session, lease, first.width, first.height).also { producer = it; starting = false }
                } catch (failure: Exception) { NativeFrameBridge.clear(session); throw failure }
            }
            Thread({
                try {
                    while (producer === owner) {
                        Thread.sleep(100)
                        if (producer !== owner) break
                        val frame = owner.lease.frame()
                        check(frame.width == owner.width && frame.height == owner.height) { "Virtual display dimensions changed" }
                        synchronized(lock) {
                            if (producer === owner) check(NativeFrameBridge.publish(owner.session, frame.width, frame.height, frame.bgr)) {
                                "Virtual capture session changed"
                            }
                        }
                    }
                } catch (failure: Exception) { synchronized(lock) {
                    if (producer === owner) { error = failure.message ?: "Virtual capture failed"; stop() }
                } }
            }, "FGAA virtual frame pump").start()
            return status()
        } catch (failure: Exception) {
            synchronized(lock) { if (token == revision) { starting = false; error = failure.message ?: "Virtual capture failed" } }
            throw failure
        }
    }

    fun stopForDisplay(generation: Long) { synchronized(lock) {
        if (producer?.lease?.generation == generation || starting) stop()
    } }
    fun stop(): JSObject {
        synchronized(lock) {
            revision++; starting = false
            val previous = producer
            producer = null
            if (previous != null) {
                NativeFrameBridge.clear(previous.session)
                draining = true
                Thread({
                    synchronized(inputLock) { runCatching { previous.lease.cancel() }.onFailure {
                        android.util.Log.w("FGAA", "Virtual capture touch cleanup failed", it)
                    } }
                    synchronized(lock) { draining = false }
                }, "FGAA virtual capture stop").start()
            }
        }
        return status()
    }
    fun status(): JSObject = synchronized(lock) {
        val current = producer
        JSObject().put("active", current != null).put("requesting", starting).put("draining", draining)
            .put("session", current?.session ?: -1).put("display_id", current?.lease?.displayId ?: -1)
            .put("width", current?.width ?: 0).put("height", current?.height ?: 0).put("error", error)
    }
    fun active(): Boolean = producer != null
    fun touch(args: LocalTouchArgs) = synchronized(inputLock) {
        val current = checkNotNull(producer) { "Virtual capture is stopped" }
        check(args.captureSession == current.session && NativeFrameBridge.authorized(current.session, args.inputGeneration)) {
            "Virtual input permission revoked"
        }
        current.lease.touch(args)
    }
    fun releaseTouches(generation: Long) = synchronized(inputLock) {
        if (NativeFrameBridge.releaseRequired(generation)) producer?.lease?.cancel()
        Unit
    }
    fun startGame(args: NativeStartGameArgs) = synchronized(inputLock) {
        val current = checkNotNull(producer) { "Virtual capture is stopped" }
        check(args.displayId == current.lease.displayId && args.captureSession == current.session &&
            NativeFrameBridge.authorized(current.session, args.inputGeneration)) { "Virtual input permission revoked" }
        current.lease.startGame(args.packageName)
    }
}
