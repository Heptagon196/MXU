package io.github.heptagon196.fgaa

import android.os.Handler
import android.os.HandlerThread
import android.os.ParcelFileDescriptor
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

@RunWith(AndroidJUnit4::class)
class VirtualFrameTransferTest {
    private val frame get() = VirtualFrame(1, 1, 1280, 720, ByteArray(1280 * 720 * 3) { (it % 251).toByte() })

    private fun withTransfer(timeoutMs: Long = 5000, action: (VirtualFrameTransfer, CountDownLatch, VirtualFrame) -> Unit) {
        val worker = HandlerThread("FGAA pipe test").apply { start() }
        val done = CountDownLatch(1)
        val snapshot = frame
        val transfer = VirtualFrameTransfer(snapshot, Handler(worker.looper), timeoutMs) { done.countDown() }
        try {
            transfer.start()
            action(transfer, done, snapshot)
        } finally {
            transfer.input.close()
            transfer.cancel("Test cleanup")
            assertTrue("Writer survived cleanup", done.await(2, TimeUnit.SECONDS))
            worker.quitSafely()
            worker.join(2000)
        }
    }

    @Test fun completeFrameRoundTrips() = withTransfer { transfer, done, snapshot ->
        val result = ParcelFileDescriptor.AutoCloseInputStream(transfer.input).use { VirtualFrame.read(it, 1) }
        assertArrayEquals(snapshot.bgr, result.bgr)
        assertTrue(done.await(2, TimeUnit.SECONDS))
    }

    @Test fun readerCloseReleasesWriter() = withTransfer { transfer, done, _ ->
        assertFalse(done.await(100, TimeUnit.MILLISECONDS))
        transfer.input.close()
        assertTrue("Reader close did not release writer", done.await(2, TimeUnit.SECONDS))
    }

    @Test fun displayReleaseCancelsBlockedWriter() = withTransfer { transfer, done, _ ->
        assertFalse(done.await(100, TimeUnit.MILLISECONDS))
        transfer.cancel("Virtual display released")
        assertTrue("Cancellation did not release writer", done.await(2, TimeUnit.SECONDS))
    }

    @Test fun nonReadingClientCannotExhaustWriterSlots() = withTransfer(300) { _, done, _ ->
        assertTrue("Deadline did not release writer", done.await(2, TimeUnit.SECONDS))
    }
}
