package io.github.heptagon196.fgaa

import android.net.Uri
import androidx.test.platform.app.InstrumentationRegistry
import io.github.lib_automata.Pattern
import org.junit.Assert.*
import org.junit.Test
import java.io.File
import java.io.OutputStream
import java.lang.reflect.Proxy

class DocumentStorageFailureTest {
    @Test fun encoderFailureNeverReachesProviderAndCleansStagingAndPatterns() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val root = File(context.cacheDir, "document-failure-${System.nanoTime()}")
        assertTrue(root.mkdirs())
        var closes = 0
        fun broken() = Proxy.newProxyInstance(Pattern::class.java.classLoader, arrayOf(Pattern::class.java)) { _, method, args ->
            when (method.name) {
                "save" -> { (args!![0] as OutputStream).write(byteArrayOf(7)); error("injected encoding failure") }
                "close" -> { closes++; null }
                else -> error("Unexpected call: ${method.name}")
            }
        } as Pattern
        try {
            // No provider exists at this authority: touching it before encoding would change the error.
            val storage = DocumentRunStorage(context.contentResolver,
                Uri.parse("content://io.github.heptagon196.fgaa.missing.provider/tree/test"), root.toPath())
            for (operation in listOf<() -> Unit>(
                { storage.dump("same.png", broken()) },
                { storage.dropScreenshot(listOf(broken(), broken())) },
            )) {
                try { operation(); fail("Expected encoding failure") }
                catch (error: IllegalStateException) { assertEquals("injected encoding failure", error.message) }
                assertTrue("Staged screenshot leaked", root.listFiles()!!.isEmpty())
            }
            assertEquals(3, closes)
        } finally { root.deleteRecursively() }
    }
}
