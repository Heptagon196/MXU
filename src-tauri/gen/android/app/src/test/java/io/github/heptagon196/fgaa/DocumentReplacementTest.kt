package io.github.heptagon196.fgaa

import org.junit.Assert.*
import org.junit.Test

class DocumentReplacementTest {
    private class Store : ReplacementDocuments<Int> {
        val files = linkedMapOf(1 to ("same.png" to "old"))
        var next = 2
        var rejectPublish = false
        var rejectRestore = false
        var rejectBackupDelete = false
        var alterPublishName = false
        override fun create(name: String) = next++.also { files[it] = name to "" }
        override fun find(name: String) = files.entries.find { it.value.first == name }?.key
        override fun name(document: Int) = files.getValue(document).first
        override fun rename(document: Int, name: String): Int {
            if (name == "same.png" && ((document != 1 && rejectPublish) || (document == 1 && rejectRestore))) error("rename rejected")
            check(find(name) == null) { "name collision" }
            files[document] = (if (alterPublishName && document != 1 && name == "same.png") "same (1).png" else name) to files.getValue(document).second
            return document
        }
        override fun delete(document: Int) {
            if (document == 1 && rejectBackupDelete) error("delete rejected")
            files.remove(document)
        }
        fun write(document: Int) { files[document] = name(document) to "new" }
        fun oldIsIntact() { assertEquals(mapOf(1 to ("same.png" to "old")), files) }
    }
    private fun failure(action: () -> Unit): Exception {
        try { action() } catch (error: Exception) { return error }
        throw AssertionError("Expected failure")
    }
    @Test fun successfulReplacementPublishesNewAndRemovesBackup() {
        val store = Store()
        replaceDocument(store, "same.png", store::write)
        assertEquals(listOf("same.png" to "new"), store.files.values.toList())
    }
    @Test fun partialWriteFailureKeepsOldAndRemovesPartialDocument() {
        val store = Store()
        failure { replaceDocument(store, "same.png") { store.write(it); error("write failed") } }
        store.oldIsIntact()
    }
    @Test fun renameFailureRestoresOldFilename() {
        val store = Store().apply { rejectPublish = true }
        failure { replaceDocument(store, "same.png", store::write) }
        store.oldIsIntact()
    }
    @Test fun providerAdjustedFilenameIsNotReportedAsSuccess() {
        val store = Store().apply { alterPublishName = true }
        failure { replaceDocument(store, "same.png", store::write) }
        store.oldIsIntact()
    }
    @Test fun failedRestoreRetainsBackupAndReportsRecoveryFailure() {
        val store = Store().apply { rejectPublish = true; rejectRestore = true }
        val error = failure { replaceDocument(store, "same.png", store::write) }
        assertEquals(1, store.files.size)
        assertTrue(store.files.getValue(1).first.endsWith(".backup"))
        assertEquals("old", store.files.getValue(1).second)
        assertTrue(error.suppressed.single().message!!.contains("retained in backup"))
    }
    @Test fun backupCleanupFailureKeepsBothCompleteImages() {
        val store = Store().apply { rejectBackupDelete = true }
        failure { replaceDocument(store, "same.png", store::write) }
        assertEquals("new", store.files.getValue(store.find("same.png")!!).second)
        assertEquals("old", store.files.getValue(1).second)
        assertTrue(store.name(1).endsWith(".backup"))
    }
}
