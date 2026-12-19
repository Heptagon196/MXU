package io.github.heptagon196.fgaa

import android.graphics.Bitmap
import android.net.Uri
import android.provider.DocumentsContract as Documents
import androidx.test.platform.app.InstrumentationRegistry
import io.github.lib_automata.Pattern
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.OutputStream
import java.lang.reflect.Proxy

/** Explicitly run after granting the disposable test tree through the system picker. */
class DocumentStorageProviderTest {
    @Test fun realProviderReplacesScreenshotAndKeepsItOnEncodingFailure() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val selected = FgaStorageLocation.selected(context)
        assumeTrue("Requires the explicitly granted disposable test tree",
            selected != null && Documents.getTreeDocumentId(selected) == "primary:codex-saf-replace-20261026")
        val tree = checkNotNull(selected)
        check(Documents.getTreeDocumentId(tree) == "primary:codex-saf-replace-20261026") { "Only the disposable test tree is allowed" }
        val resolver = context.contentResolver
        fun children(parent: Uri): Map<String, Uri> = checkNotNull(resolver.query(
            Documents.buildChildDocumentsUriUsingTree(tree, Documents.getDocumentId(parent)),
            arrayOf(Documents.Document.COLUMN_DISPLAY_NAME, Documents.Document.COLUMN_DOCUMENT_ID), null, null, null,
        )).use { cursor -> buildMap { while (cursor.moveToNext()) put(cursor.getString(0), Documents.buildDocumentUriUsingTree(tree, cursor.getString(1))) } }
        val rootDocument = Documents.buildDocumentUriUsingTree(tree, Documents.getTreeDocumentId(tree))
        check(children(rootDocument).isEmpty()) { "Test directory must be empty" }
        val local = File(context.cacheDir, "document-provider-${System.nanoTime()}")
        assertTrue(local.mkdirs())
        var closes = 0
        fun png(color: Int): ByteArray = Bitmap.createBitmap(2, 2, Bitmap.Config.ARGB_8888).let { bitmap ->
            try { bitmap.eraseColor(color); ByteArrayOutputStream().use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it); it.toByteArray() } }
            finally { bitmap.recycle() }
        }
        fun pattern(bytes: ByteArray, fail: Boolean = false) = Proxy.newProxyInstance(Pattern::class.java.classLoader, arrayOf(Pattern::class.java)) { _, method, args ->
            when (method.name) {
                "save" -> { (args!![0] as OutputStream).write(bytes); if (fail) error("injected encoder failure"); null }
                "close" -> { closes++; null }
                else -> error("Unexpected call: ${method.name}")
            }
        } as Pattern
        try {
            val storage = DocumentRunStorage(resolver, tree, local.toPath())
            val old = png(0xff000000.toInt())
            val replacement = png(0xffffffff.toInt())
            storage.dump("same.png", pattern(old))
            val dump = checkNotNull(children(rootDocument)["dump"])
            fun saved() = checkNotNull(resolver.openInputStream(checkNotNull(children(dump)["same.png"]))).use { it.readBytes() }
            assertArrayEquals(old, saved())
            storage.dump("same.png", pattern(replacement))
            assertArrayEquals(replacement, saved())
            try { storage.dump("same.png", pattern(old, true)); fail("Expected encoding failure") }
            catch (error: IllegalStateException) { assertEquals("injected encoder failure", error.message) }
            assertArrayEquals(replacement, saved())
            assertEquals(setOf("same.png"), children(dump).keys)
            assertTrue(local.listFiles()!!.isEmpty())
            assertEquals(3, closes)
        } finally { local.deleteRecursively() }
    }
}
