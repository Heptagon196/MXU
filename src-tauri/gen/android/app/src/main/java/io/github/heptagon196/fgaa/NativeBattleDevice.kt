package io.github.heptagon196.fgaa

import io.github.fgaa.host.BattleDevice
import io.github.fgaa.host.CapturedFrame
import io.github.fgaa.host.DirectMatFrame
import io.github.lib_automata.Size

/** Pin one native controller lease for the entire FGA call. Never retry a failed injection via Maa. */
internal class NativeBattleDevice private constructor(
    private val owner: CaptureOwnerRecord,
    private val generation: Long,
    private val captureWidth: Int,
    private val captureHeight: Int,
    private val displayWidth: Int,
    private val displayHeight: Int,
    private val currentOwner: () -> CaptureOwnerRecord,
    private val authorized: (Int, Long) -> Boolean,
    private val read: (CaptureOwnerRecord) -> CapturedFrame,
    private val readMat: (CaptureOwnerRecord, Boolean) -> DirectMatFrame?,
    private val dispatch: (LocalTouchArgs) -> String,
    private val task: () -> SupervisedTaskSnapshot,
    private val runEpoch: Long,
) : BattleDevice {
    val backend get() = owner.backend

    /** Physical display dimensions for FGA `windowRegion`, touch validation, and touch injection (C4). */
    override val displaySize: Size = Size(displayWidth, displayHeight)

    private fun checkLease() {
        check(currentOwner() == owner && authorized(owner.session, generation)) {
            "Battle capture owner changed or input authorization revoked"
        }
    }

    override fun capture(): CapturedFrame {
        checkLease()
        val frame = read(owner)
        check(frame.width == captureWidth && frame.height == captureHeight) { "Battle capture size changed" }
        checkLease()
        return frame
    }

    override fun captureMat(color: Boolean): DirectMatFrame? {
        checkLease()
        val frame = readMat(owner, color) ?: return null
        try {
            check(frame.width == captureWidth && frame.height == captureHeight) { "Battle capture size changed" }
            check(frame.isColor == color) { "Battle capture Mat color mode mismatch" }
            checkLease()
            return frame
        } catch (error: Throwable) {
            runCatching { frame.close() }
            throw error
        }
    }

    override fun touch(phase: BattleDevice.TouchPhase, contact: Int, x: Int, y: Int) {
        checkLease()
        require(x in 0 until displayWidth && y in 0 until displayHeight && contact in 0..15)
        val state = task()
        check(state.runEpoch == runEpoch && state.authorizationValid && !state.inputFenced) {
            "Battle task authorization changed"
        }
        // A stop may have arrived while a timed press was down. Only allow its release.
        if (phase != BattleDevice.TouchPhase.UP &&
            (state.state != SupervisedTaskState.RUNNING || state.cancelRequested)) {
            throw java.util.concurrent.CancellationException("Battle input stopped")
        }
        val args = LocalTouchArgs().also {
            it.captureSession = owner.session
            it.inputGeneration = generation
            it.displayId = owner.displayId
            it.requiresCapture = true
            it.width = displayWidth
            it.height = displayHeight
            it.contact = contact
            it.x = x
            it.y = y
            it.method = when (phase) {
                BattleDevice.TouchPhase.DOWN -> 6
                BattleDevice.TouchPhase.MOVE -> 7
                BattleDevice.TouchPhase.UP -> 8
            }
        }
        val failure = dispatch(args)
        check(failure.isEmpty()) { failure }
    }

    companion object {
        fun open(
            identity: LongArray,
            runEpoch: Long,
            task: () -> SupervisedTaskSnapshot,
            enabled: Boolean = !System.getProperty("fgaa.battle.useMaaController").toBoolean(),
            currentOwner: () -> CaptureOwnerRecord = { CaptureOwnerTracker.activeOwnerRecord() },
            authorized: (Int, Long) -> Boolean = { session, generation -> NativeFrameBridge.authorized(session, generation) },
            read: (CaptureOwnerRecord) -> CapturedFrame = ::readFrame,
            readMat: (CaptureOwnerRecord, Boolean) -> DirectMatFrame? = ::readDirectMatFrame,
            dispatch: (LocalTouchArgs) -> String = { NativeFgaBridge.dispatchNativeTouch(it) },
        ): NativeBattleDevice? {
            if (!enabled || identity.isEmpty()) return null // Explicit compatibility mode or external controller.
            val owner = currentOwner()
            check((identity.size == 5 || identity.size == 7) && owner.isActive &&
                identity[0] == owner.session.toLong() &&
                identity[1] > 0 && identity[2] == owner.displayId.toLong() &&
                identity[3] in 1..Int.MAX_VALUE.toLong() && identity[4] in 1..Int.MAX_VALUE.toLong())
            val capW = identity[3].toInt()
            val capH = identity[4].toInt()
            val dispW: Int
            val dispH: Int
            if (identity.size == 7) {
                check(identity[5] in 1..Int.MAX_VALUE.toLong() && identity[6] in 1..Int.MAX_VALUE.toLong())
                dispW = identity[5].toInt()
                dispH = identity[6].toInt()
            } else {
                dispW = capW
                dispH = capH
            }
            check((owner.displayId > 0) == (owner.backend == CaptureBackendKind.VIRTUAL_SHIZUKU))
            return NativeBattleDevice(
                owner = owner,
                generation = identity[1],
                captureWidth = capW,
                captureHeight = capH,
                displayWidth = dispW,
                displayHeight = dispH,
                currentOwner = currentOwner,
                authorized = authorized,
                read = read,
                readMat = readMat,
                dispatch = dispatch,
                task = task,
                runEpoch = runEpoch,
            ).also { it.checkLease() }
        }

        private fun readDirectMatFrame(owner: CaptureOwnerRecord, color: Boolean): DirectMatFrame? =
            when (owner.backend) {
                CaptureBackendKind.LOCAL_SHIZUKU -> LocalShizukuCapture.battleMat(color)
                CaptureBackendKind.LOCAL_ACCESSIBILITY -> LocalCaptureService.battleMat(owner.session, color)
                CaptureBackendKind.VIRTUAL_SHIZUKU -> VirtualNativeCapture.battleMat(owner.session, color)
                CaptureBackendKind.NONE -> error("Battle capture unavailable")
            }

        private fun readFrame(owner: CaptureOwnerRecord): CapturedFrame {
            val frame = when (owner.backend) {
                CaptureBackendKind.LOCAL_SHIZUKU -> LocalShizukuCapture.battleFrame()
                CaptureBackendKind.LOCAL_ACCESSIBILITY -> LocalCaptureService.battleFrame(owner.session)
                CaptureBackendKind.VIRTUAL_SHIZUKU -> {
                    val virtual = VirtualNativeCapture.battleFrame(owner.session)
                    return CapturedFrame.fromBgr(virtual.width, virtual.height, virtual.bgr)
                }
                CaptureBackendKind.NONE -> error("Battle capture unavailable")
            }
            check(frame.session == owner.session) { "Battle capture session changed" }
            return CapturedFrame.fromBgr(frame.width, frame.height, frame.bgr)
        }
    }
}
