package io.github.heptagon196.fgaa

import android.os.Handler
import android.os.ParcelFileDescriptor
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

/** One bounded transfer. Closing the read end must not strand the service writer. */
internal class VirtualFrameTransfer(
    private val frame: VirtualFrame,
    private val handler: Handler,
    private val timeoutMs: Long = 5000,
    private val executor: ExecutorService = sharedExecutor,
    private val finished: (VirtualFrameTransfer) -> Unit,
) {
    private val pipe = ParcelFileDescriptor.createReliablePipe()
    val input: ParcelFileDescriptor get() = pipe[0]
    val bgr: ByteArray get() = frame.bgr
    fun references(bytes: ByteArray): Boolean = frame.bgr === bytes
    private val output = pipe[1]
    private val timeout = Runnable { cancel("Virtual frame transfer timed out") }

    fun start() {
        handler.postDelayed(timeout, timeoutMs)
        try {
            executor.execute {
                try {
                    ParcelFileDescriptor.AutoCloseOutputStream(output).use { frame.write(it) }
                } catch (_: java.io.IOException) {
                    /* Reader cancellation and display release close the pipe. */
                } finally {
                    handler.removeCallbacks(timeout)
                    runCatching { output.close() }
                    finished(this)
                }
            }
        } catch (rejected: Throwable) {
            handler.removeCallbacks(timeout)
            runCatching { output.close() }
            finished(this)
            throw rejected
        }
    }

    fun cancel(reason: String) { runCatching { output.closeWithError(reason) } }

    companion object {
        fun newTransferExecutor(name: String): ExecutorService =
            Executors.newSingleThreadExecutor { runnable ->
                Thread(runnable, name).apply { isDaemon = true }
            }

        private val sharedExecutor: ExecutorService by lazy {
            newTransferExecutor("FGAA virtual frame")
        }
    }
}
