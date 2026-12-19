package io.github.heptagon196.fgaa

import android.os.Handler
import android.os.ParcelFileDescriptor

/** One bounded transfer. Closing the read end must not strand the service writer. */
internal class VirtualFrameTransfer(
    private val frame: VirtualFrame,
    private val handler: Handler,
    private val timeoutMs: Long = 5000,
    private val finished: (VirtualFrameTransfer) -> Unit,
) {
    private val pipe = ParcelFileDescriptor.createReliablePipe()
    val input: ParcelFileDescriptor get() = pipe[0]
    private val output = pipe[1]
    private val timeout = Runnable { cancel("Virtual frame transfer timed out") }

    fun start() {
        handler.postDelayed(timeout, timeoutMs)
        Thread({
            try { ParcelFileDescriptor.AutoCloseOutputStream(output).use { frame.write(it) } }
            catch (_: java.io.IOException) { /* Reader cancellation and display release close the pipe. */ }
            finally {
                handler.removeCallbacks(timeout)
                runCatching { output.close() }
                finished(this)
            }
        }, "FGAA virtual frame").start()
    }

    fun cancel(reason: String) { runCatching { output.closeWithError(reason) } }
}
