package io.github.heptagon196.fgaa

import org.junit.Assert.*
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.OutputStream

class DocumentRunStorageTest {
    @Test
    fun writeSafDocumentOrDeleteWritesAllBytesAndKeepsDocumentOnSuccess() {
        val written = ByteArrayOutputStream()
        val deleted = mutableListOf<String>()
        val payload = byteArrayOf(1, 2, 3, 4, 5)

        val handle = writeSafDocumentOrDelete(
            create = { "doc://rolling-20261226-120000-000_0001_w1_turn.png" },
            openOutput = { written },
            delete = { doc -> deleted.add(doc); true },
            bytes = payload,
            createErrorMessage = "create failed",
            openErrorMessage = "open failed",
        )

        assertEquals("doc://rolling-20261226-120000-000_0001_w1_turn.png", handle)
        assertArrayEquals(payload, written.toByteArray())
        assertTrue("Successful write must not delete document", deleted.isEmpty())
    }

    @Test
    fun writeSafDocumentOrDeleteRemovesOrphanWhenOpenOutputReturnsNull() {
        val deleted = mutableListOf<String>()
        val ex = assertThrows(IllegalStateException::class.java) {
            writeSafDocumentOrDelete<String>(
                create = { "doc://orphan-null-stream.png" },
                openOutput = { null },
                delete = { doc -> deleted.add(doc); true },
                bytes = byteArrayOf(9, 8, 7),
                createErrorMessage = "create failed",
                openErrorMessage = "Cannot write battle trace screenshot artifact",
            )
        }

        assertEquals("Cannot write battle trace screenshot artifact", ex.message)
        assertEquals(listOf("doc://orphan-null-stream.png"), deleted)
    }

    @Test
    fun writeSafDocumentOrDeleteRemovesOrphanOnIoExceptionDuringWriteOrFlush() {
        val deleted = mutableListOf<String>()
        val failingStream = object : OutputStream() {
            override fun write(b: Int) {
                throw IOException("ENOSPC: No space left on device")
            }

            override fun write(b: ByteArray, off: Int, len: Int) {
                throw IOException("ENOSPC: No space left on device")
            }
        }

        val ex = assertThrows(IOException::class.java) {
            writeSafDocumentOrDelete<String>(
                create = { "doc://orphan-enospc.png" },
                openOutput = { failingStream },
                delete = { doc -> deleted.add(doc); true },
                bytes = ByteArray(1024) { 0x55 },
                createErrorMessage = "create failed",
                openErrorMessage = "open failed",
            )
        }

        assertTrue(ex.message.orEmpty().contains("ENOSPC"))
        assertEquals(listOf("doc://orphan-enospc.png"), deleted)
    }

    @Test
    fun writeSafDocumentOrDeletePreservesOriginalErrorEvenIfOrphanDeleteAlsoFails() {
        var deleteAttempted = false
        val ex = assertThrows(SecurityException::class.java) {
            writeSafDocumentOrDelete<String>(
                create = { "doc://orphan-revoked.png" },
                openOutput = { throw SecurityException("SAF tree permission revoked") },
                delete = {
                    deleteAttempted = true
                    throw SecurityException("Delete also denied after revoke")
                },
                bytes = byteArrayOf(1, 2, 3),
                createErrorMessage = "create failed",
                openErrorMessage = "open failed",
            )
        }

        assertTrue("Delete cleanup must be attempted on failure", deleteAttempted)
        assertEquals("SAF tree permission revoked", ex.message)
    }

    @Test
    fun writeSafDocumentOrDeleteDoesNotCallDeleteWhenCreateFails() {
        var deleteCalled = false
        val ex = assertThrows(IllegalStateException::class.java) {
            writeSafDocumentOrDelete<String>(
                create = { null },
                openOutput = { ByteArrayOutputStream() },
                delete = { deleteCalled = true; true },
                bytes = byteArrayOf(1),
                createErrorMessage = "Cannot create artifact",
                openErrorMessage = "open failed",
            )
        }

        assertEquals("Cannot create artifact", ex.message)
        assertFalse(deleteCalled)
    }

    @Test
    fun budgetArtifactBytesUsesExactPositiveSizeAndConservativeEstimatesWhenOmitted() {
        assertEquals(54321L, budgetArtifactBytes("rolling-001.png", 54321L))
        assertEquals(1024L, budgetArtifactBytes("rolling-001.context.json", 1024L))

        assertEquals(UNKNOWN_PNG_BUDGET_BYTES, budgetArtifactBytes("rolling-001.png", 0L))
        assertEquals(UNKNOWN_PNG_BUDGET_BYTES, budgetArtifactBytes("rolling-001.PNG", -1L))
        assertEquals(UNKNOWN_CONTEXT_BUDGET_BYTES, budgetArtifactBytes("rolling-001.context.json", 0L))
        assertEquals(UNKNOWN_CONTEXT_BUDGET_BYTES, budgetArtifactBytes("rolling-001.CONTEXT.JSON", -5L))
    }

    @Test
    fun summarizeBattleTraceEntriesHandlesKnownNullAndNegativeSizesCleanly() {
        val traces = listOf(
            BattleTraceDocumentEntry("trace-20261226.jsonl", directory = false, reportedSize = 4096L),
            BattleTraceDocumentEntry("trace-20261227.jsonl", directory = false, reportedSize = null),
            BattleTraceDocumentEntry("unrelated.txt", directory = false, reportedSize = 99999L),
            BattleTraceDocumentEntry("trace-subdir.jsonl", directory = true, reportedSize = 8192L),
        )
        val screenshots = listOf(
            BattleTraceDocumentEntry("rolling-1.png", directory = false, reportedSize = 200_000L),
            BattleTraceDocumentEntry("rolling-1.context.json", directory = false, reportedSize = 1500L),
            BattleTraceDocumentEntry("rolling-2.PNG", directory = false, reportedSize = null),
            BattleTraceDocumentEntry("rolling-2.context.json", directory = false, reportedSize = -1L),
            BattleTraceDocumentEntry("rolling-3.png", directory = false, reportedSize = 0L),
            BattleTraceDocumentEntry("nested", directory = true, reportedSize = 1234L),
            BattleTraceDocumentEntry("notes.md", directory = false, reportedSize = 555L),
        )

        val summary = summarizeBattleTraceEntries(traces, screenshots, "Download/FGAA/logs/battle-trace")

        assertEquals(2L, summary.traceFileCount)
        assertEquals(3L, summary.screenshotCount)
        // Exact sum of known non-negative sizes: 4096 + 200_000 + 1500 + 0 = 205_596 (omitted/negative report 0).
        assertEquals(205_596L, summary.totalBytes)
        // 3 files omitted COLUMN_SIZE (trace-20261227.jsonl, rolling-2.PNG, rolling-2.context.json).
        assertEquals(3L, summary.unknownSizeFileCount)
        assertEquals("Download/FGAA/logs/battle-trace", summary.directory)
    }
}
