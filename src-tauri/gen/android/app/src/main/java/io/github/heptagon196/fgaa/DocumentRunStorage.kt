package io.github.heptagon196.fgaa

import android.content.ContentResolver
import android.net.Uri
import android.provider.DocumentsContract
import io.github.fate_grand_automata.SupportImageKind
import io.github.fate_grand_automata.scripts.enums.GameServer
import io.github.fgaa.host.BattleTraceSink
import io.github.fgaa.host.BattleScreenshotBudget
import io.github.fgaa.host.JvmStorageProvider
import io.github.fgaa.host.RunStorage
import io.github.fgaa.host.ScriptOutcome
import io.github.lib_automata.Pattern
import java.io.InputStream
import java.io.OutputStream
import java.nio.file.Path
import java.nio.file.Files
import java.util.Locale
import java.util.UUID

internal const val UNKNOWN_PNG_BUDGET_BYTES = 2L * 1024 * 1024
internal const val UNKNOWN_CONTEXT_BUDGET_BYTES = 16L * 1024

/**
 * Resolves byte size charged against [BattleScreenshotBudget] for a SAF screenshot artifact.
 * When a document provider omits `COLUMN_SIZE` (null / <= 0), charges a conservative estimate so
 * rolling eviction still bounds total disk usage.
 */
internal fun budgetArtifactBytes(fileName: String, reportedSize: Long): Long =
    reportedSize.takeIf { it > 0L }
        ?: if (fileName.lowercase(Locale.ROOT).endsWith(".png")) UNKNOWN_PNG_BUDGET_BYTES else UNKNOWN_CONTEXT_BUDGET_BYTES

/**
 * Pure JVM-testable helper matching SAF single-document creation and write with orphan cleanup:
 * if opening the stream or writing/flushing fails (revoked SAF permission, low storage, I/O error),
 * deletes the newly created document so zero-byte or partial orphans are never left behind.
 */
internal fun <T : Any> writeSafDocumentOrDelete(
    create: () -> T?,
    openOutput: (T) -> OutputStream?,
    delete: (T) -> Boolean,
    bytes: ByteArray,
    createErrorMessage: String,
    openErrorMessage: String,
): T {
    val handle = checkNotNull(create()) { createErrorMessage }
    try {
        checkNotNull(openOutput(handle)) { openErrorMessage }.use { output ->
            output.write(bytes)
            output.flush()
        }
        return handle
    } catch (error: Throwable) {
        runCatching { delete(handle) }
        throw error
    }
}

internal data class BattleTraceDocumentEntry(
    val name: String,
    val directory: Boolean,
    val reportedSize: Long?,
)

/**
 * Pure JVM-testable battle-trace directory summary.
 * `totalBytes` sums provider-reported non-negative sizes (reporting `0L` for entries whose provider
 * omitted `COLUMN_SIZE`, staying consistent with [DocumentRunStorage.clearBattleTrace] freed bytes),
 * while `unknownSizeFileCount` records how many matched files lacked a valid `COLUMN_SIZE`.
 */
internal fun summarizeBattleTraceEntries(
    traceEntries: List<BattleTraceDocumentEntry>,
    screenshotEntries: List<BattleTraceDocumentEntry>,
    directory: String,
): DocumentRunStorage.BattleTraceSummary {
    var traceFileCount = 0L
    var screenshotCount = 0L
    var totalBytes = 0L
    var unknownSizeFileCount = 0L
    for (entry in traceEntries) {
        if (!entry.directory && DocumentRunStorage.isBattleTraceFileName(entry.name)) {
            traceFileCount++
            val reported = entry.reportedSize
            if (reported == null || reported < 0L) {
                unknownSizeFileCount++
            } else {
                totalBytes += reported
            }
        }
    }
    for (entry in screenshotEntries) {
        if (!entry.directory && DocumentRunStorage.isBattleTraceScreenshotArtifact(entry.name)) {
            if (entry.name.lowercase(Locale.ROOT).endsWith(".png")) {
                screenshotCount++
            }
            val reported = entry.reportedSize
            if (reported == null || reported < 0L) {
                unknownSizeFileCount++
            } else {
                totalBytes += reported
            }
        }
    }
    return DocumentRunStorage.BattleTraceSummary(
        traceFileCount = traceFileCount,
        screenshotCount = screenshotCount,
        totalBytes = totalBytes,
        directory = directory,
        unknownSizeFileCount = unknownSizeFileCount,
    )
}

/** SAF-backed FGA data; temporary captures remain private and recoverable after restart. */
class DocumentRunStorage(
    private val resolver: ContentResolver,
    private val tree: Uri,
    private val temporaryRoot: Path,
    private val activeServer: String? = null,
) : RunStorage {
    private val temporary = JvmStorageProvider(temporaryRoot)
    private val root = DocumentsContract.buildDocumentUriUsingTree(tree, DocumentsContract.getTreeDocumentId(tree))
    private data class Entry(
        val name: String,
        val uri: Uri,
        val directory: Boolean,
        val reportedSize: Long? = null,
    ) {
        val size: Long get() = (reportedSize ?: 0L).coerceAtLeast(0L)
    }

    data class BattleTraceSummary(
        val traceFileCount: Long,
        val screenshotCount: Long,
        val totalBytes: Long,
        val directory: String,
        val unknownSizeFileCount: Long = 0L,
    )

    override fun forServer(server: GameServer): RunStorage =
        DocumentRunStorage(resolver, tree, temporaryRoot, server.simple)

    init { require(tree.scheme == "content" && DocumentsContract.isTreeUri(tree)) { "Expected a document tree" } }

    private fun children(directory: Uri): List<Entry> {
        val uri = DocumentsContract.buildChildDocumentsUriUsingTree(tree, DocumentsContract.getDocumentId(directory))
        val projection = arrayOf(
            DocumentsContract.Document.COLUMN_DOCUMENT_ID,
            DocumentsContract.Document.COLUMN_DISPLAY_NAME,
            DocumentsContract.Document.COLUMN_MIME_TYPE,
            DocumentsContract.Document.COLUMN_SIZE,
        )
        return checkNotNull(resolver.query(uri, projection, null, null, null)) { "Cannot read data directory" }.use { cursor ->
            buildList {
                while (cursor.moveToNext()) {
                    add(
                        Entry(
                            name = cursor.getString(1),
                            uri = DocumentsContract.buildDocumentUriUsingTree(tree, cursor.getString(0)),
                            directory = cursor.getString(2) == DocumentsContract.Document.MIME_TYPE_DIR,
                            reportedSize = if (cursor.isNull(3)) null else cursor.getLong(3),
                        ),
                    )
                }
            }
        }
    }

    /** Navigates an existing subfolder chain WITHOUT creating missing directories (read-only). */
    private fun findExistingFolder(path: String): Uri? {
        var current = root
        for (part in parts(path)) {
            val existing = children(current).find { it.name == part } ?: return null
            if (!existing.directory) return null
            current = existing.uri
        }
        return current
    }

    private fun parts(path: String): List<String> = path.split('/').also { parts ->
        require(parts.all { part -> part.isNotEmpty() && part != "." && part != ".." &&
            part.none { it < ' ' || it in "\\:*?\"<>|" } && !part.endsWith('.') && !part.endsWith(' ') }) {
            "Invalid data path"
        }
    }

    private fun folder(path: String): Uri {
        var current = root
        for (part in parts(path)) {
            val existing = children(current).find { it.name == part }
            if (existing != null) {
                check(existing.directory) { "Data folder is a file: $part" }
                current = existing.uri
            } else {
                current = checkNotNull(DocumentsContract.createDocument(resolver, current,
                    DocumentsContract.Document.MIME_TYPE_DIR, part)) { "Cannot create data folder" }
            }
        }
        return current
    }

    private fun document(path: String, mime: String): Uri {
        val segments = parts(path)
        val parent = if (segments.size == 1) root else folder(segments.dropLast(1).joinToString("/"))
        val name = segments.last()
        val existing = children(parent).find { it.name == name }
        if (existing != null) {
            check(!existing.directory) { "Data file is a folder: $name" }
            return existing.uri
        }
        return checkNotNull(DocumentsContract.createDocument(resolver, parent, mime, name)) { "Cannot create data file" }
    }

    private fun normalizeServer(server: String?): String? {
        val trimmed = server?.trim().orEmpty()
        if (trimmed.isEmpty()) return null
        return when (trimmed.lowercase(Locale.ROOT)) {
            "shared", "legacy", "all" -> null
            "cn" -> "Cn"
            "jp", "jp bfgo" -> "Jp"
            "en", "en bfgo", "na" -> "En"
            "tw" -> "Tw"
            "kr" -> "Kr"
            else -> error("Unsupported support image server: $trimmed")
        }
    }

    private fun kindPath(kind: SupportImageKind, server: String? = null): String {
        val simple = normalizeServer(server)
        val leaf = kind.name.lowercase(Locale.ROOT)
        return if (simple != null) "support/$simple/$leaf" else "support/$leaf"
    }

    private fun imagePath(kind: SupportImageKind, name: String, server: String? = null): String {
        val segments = parts(name)
        require(segments.size <= 2 && name.toByteArray(Charsets.UTF_8).size <= 240 &&
            name.endsWith(".png", true) && !name.lowercase(Locale.ROOT).contains("nomedia")) { "Invalid image name" }
        return "${kindPath(kind, server)}/$name"
    }
    fun imageFiles(kind: SupportImageKind, server: String? = null): List<String> = children(folder(kindPath(kind, server))).flatMap { entry ->
        if (entry.directory) children(entry.uri).filterNot { it.directory }.map { "${entry.name}/${it.name}" }
        else listOf(entry.name)
    }.filter { runCatching { imagePath(kind, it, server) }.isSuccess }.sorted()

    fun preview(kind: SupportImageKind, name: String, server: String? = null): ByteArray {
        val segments = parts(imagePath(kind, name, server))
        val parent = folder(segments.dropLast(1).joinToString("/"))
        val entry = children(parent).find { it.name == segments.last() && !it.directory } ?: error("Image not found")
        return checkNotNull(resolver.openInputStream(entry.uri)).use { input ->
            val output = java.io.ByteArrayOutputStream()
            val buffer = ByteArray(8192)
            while (true) {
                val count = input.read(buffer)
                if (count < 0) break
                require(output.size() + count <= 4 * 1024 * 1024) { "Image is too large" }
                output.write(buffer, 0, count)
            }
            val bytes = output.toByteArray()
            validatePng(bytes)
            bytes
        }
    }

    fun importImage(kind: SupportImageKind, name: String, bytes: ByteArray, skipExisting: Boolean = false, server: String? = null): Boolean {
        val segments = parts(imagePath(kind, name, server))
        validatePng(bytes)
        val parent = folder(segments.dropLast(1).joinToString("/"))
        if (children(parent).any { it.name == segments.last() }) {
            if (skipExisting) return false
            error("Support image already exists")
        }
        val uri = checkNotNull(DocumentsContract.createDocument(resolver, parent, "image/png", segments.last()))
        try {
            checkNotNull(resolver.openOutputStream(uri, "wt")).use { it.write(bytes); it.flush() }
        } catch (error: Exception) {
            runCatching { DocumentsContract.deleteDocument(resolver, uri) }
            throw error
        }
        return true
    }

    private fun validatePng(bytes: ByteArray) {
        require(bytes.size in 33..4 * 1024 * 1024 && bytes.take(8).toByteArray().contentEquals(byteArrayOf(-119,80,78,71,13,10,26,10))) { "Invalid PNG image" }
        val bounds = android.graphics.BitmapFactory.Options().apply { inJustDecodeBounds = true }
        android.graphics.BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
        require(bounds.outWidth in 1..2048 && bounds.outHeight in 1..2048) { "Invalid image dimensions" }
        checkNotNull(android.graphics.BitmapFactory.decodeByteArray(bytes, 0, bytes.size)) { "Invalid PNG data" }.recycle()
    }
    override val supportImageTempDir get() = temporary.supportImageTempDir
    override fun recordingDirectory(): Path = temporary.recordingDirectory()
    override fun saveNavigationEvidence(frame: io.github.fgaa.host.CapturedFrame, fingerprint: String): String =
        temporary.saveNavigationEvidence(frame, fingerprint)

    override fun publishRecording(path: Path): String {
        val parent = folder("recordings")
        val name = path.fileName.toString()
        require(name.matches(Regex("recording-[a-f0-9-]+\\.mp4"))) { "Invalid recording filename" }
        check(children(parent).none { it.name == name }) { "Recording already exists" }
        val destination = checkNotNull(DocumentsContract.createDocument(resolver, parent, "video/mp4", name)) {
            "Cannot create recording document"
        }
        try {
            checkNotNull(resolver.openOutputStream(destination, "w")).use { output ->
                Files.newInputStream(path).use { it.copyTo(output) }
            }
        } catch (error: Exception) {
            runCatching { DocumentsContract.deleteDocument(resolver, destination) }
            throw error
        }
        // Keep the private complete copy until the user removes it through the recording UI.
        return destination.toString()
    }
    override fun withSupportImageSession(outcome: ScriptOutcome) = temporary.withSupportImageSession(outcome)

    override fun writeSupportImage(kind: SupportImageKind, name: String): OutputStream =
        checkNotNull(resolver.openOutputStream(document("${kindPath(kind, activeServer)}/$name", "image/png"), "wt")) {
            "Cannot write support image"
        }

    override fun readSupportImage(kind: SupportImageKind, name: String): List<InputStream> {
        require(parts(name).size == 1) { "Support reference must be a file or group" }
        val scoped = activeServer?.let { srv ->
            children(folder(kindPath(kind, srv))).find { it.name == name }
        }
        val target = scoped
            ?: children(folder(kindPath(kind, null))).find { it.name == name }
            ?: error("Support image not found: $name")
        val entries = if (target.directory) children(target.uri).filterNot { it.name.lowercase(Locale.ROOT).contains("nomedia") }.sortedBy { it.name } else listOf(target)
        check(entries.isNotEmpty()) { "Support image group is empty" }
        val streams = mutableListOf<InputStream>()
        try {
            for (entry in entries) {
                check(!entry.directory) { "Nested support groups are unsupported" }
                streams += checkNotNull(resolver.openInputStream(entry.uri)) { "Cannot read support image" }
            }
            return streams
        } catch (error: Throwable) {
            streams.forEach { runCatching { it.close() } }
            throw error
        }
    }

    override fun list(kind: SupportImageKind): List<String> = if (activeServer != null) {
        (list(kind, activeServer) + list(kind, null)).distinct().sorted()
    } else {
        list(kind, null)
    }

    fun list(kind: SupportImageKind, server: String?): List<String> = children(folder(kindPath(kind, server)))
        .map { it.name }.filterNot { it.lowercase(Locale.ROOT).contains("nomedia") }.sorted()

    private fun uniqueName() = "${System.currentTimeMillis()}-${UUID.randomUUID()}"
    private fun save(path: String, pattern: Pattern) {
        // Encode privately first: a failed encoder must not truncate an existing dump.
        Files.createDirectories(temporaryRoot)
        val staged = Files.createTempFile(temporaryRoot, ".screenshot-", ".tmp")
        try {
            Files.newOutputStream(staged).use { pattern.save(it) }
            val segments = parts(path)
            val parent = if (segments.size == 1) root else folder(segments.dropLast(1).joinToString("/"))
            val documents = object : ReplacementDocuments<Uri> {
                override fun create(name: String) = checkNotNull(DocumentsContract.createDocument(resolver, parent, "image/png", name))
                override fun find(name: String): Uri? = children(parent).find { it.name == name }?.let {
                    check(!it.directory) { "Screenshot destination is a folder" }
                    it.uri
                }
                override fun name(document: Uri): String = checkNotNull(resolver.query(document,
                    arrayOf(DocumentsContract.Document.COLUMN_DISPLAY_NAME), null, null, null)).use {
                    check(it.moveToFirst()) { "Screenshot document disappeared" }
                    it.getString(0)
                }
                override fun rename(document: Uri, name: String) = checkNotNull(DocumentsContract.renameDocument(resolver, document, name)) {
                    "Provider cannot rename screenshot documents"
                }
                override fun delete(document: Uri) {
                    check(DocumentsContract.deleteDocument(resolver, document)) { "Cannot remove screenshot temporary document: $document" }
                }
            }
            replaceDocument(documents, segments.last()) { uri ->
                checkNotNull(resolver.openOutputStream(uri, "wt")) { "Cannot write screenshot" }.use { output ->
                    Files.newInputStream(staged).use { it.copyTo(output) }
                    output.flush()
                }
            }
        } finally { Files.deleteIfExists(staged) }
    }

    override fun dropScreenshot(patterns: List<Pattern>) {
        val batch = uniqueName()
        try { patterns.forEachIndexed { index, pattern -> save("drops/$batch.$index.png", pattern) } }
        finally { patterns.forEach { it.close() } }
    }
    override fun dropBondScreenShot(pattern: Pattern, server: GameServer) {
        pattern.use { save("bond/bond-${server.simple}-${uniqueName()}.png", it) }
    }
    override fun dump(name: String, image: Pattern) { image.use { save("dump/$name", it) } }
    override fun createNoMediaFile() {
        checkNotNull(resolver.openOutputStream(document("support/.nomedia", "application/octet-stream"), "wa")) {
            "Cannot create support media marker"
        }.close()
    }

    fun battleTraceDisplayDirectory(): String {
        val treeId = runCatching { DocumentsContract.getTreeDocumentId(tree) }.getOrNull().orEmpty()
        val readableRoot = when {
            treeId.startsWith("primary:", ignoreCase = true) -> treeId.substringAfter(':').trim('/')
            treeId.contains(':') -> treeId.replace(':', '/').trim('/')
            treeId.isNotBlank() -> treeId.trim('/')
            else -> tree.toString()
        }
        return if (readableRoot.isEmpty()) "logs/battle-trace" else "$readableRoot/logs/battle-trace"
    }

    override fun battleTraceSink(): BattleTraceSink = object : BattleTraceSink {
        private val sinkLock = Any()
        private var traceDirUri: Uri? = null
        private var screenshotsDirUri: Uri? = null
        private var cachedTraceName: String? = null
        private var cachedTraceUri: Uri? = null
        private val budget = BattleScreenshotBudget(
            list = {
                children(ensureScreenshotsDir()).filterNot { it.directory }.map {
                    // Some document providers omit COLUMN_SIZE. Charge an estimate so
                    // those trees cannot accumulate an unlimited number of pairs.
                    val size = budgetArtifactBytes(it.name, it.size)
                    BattleScreenshotBudget.Artifact(it.name, size, it.uri)
                }
            },
            delete = { uri -> DocumentsContract.deleteDocument(resolver, uri) },
        )

        private fun ensureTraceDir(): Uri = traceDirUri ?: folder("logs/battle-trace").also { traceDirUri = it }

        private fun ensureScreenshotsDir(): Uri =
            screenshotsDirUri ?: folder("logs/battle-trace/screenshots").also { screenshotsDirUri = it }

        override fun appendTraceLine(fileName: String, utf8Line: ByteArray) = synchronized(sinkLock) {
            require(isBattleTraceFileName(fileName)) { "Invalid battle trace filename: $fileName" }
            val uri = if (cachedTraceName == fileName && cachedTraceUri != null) {
                cachedTraceUri!!
            } else {
                val parent = ensureTraceDir()
                val existing = children(parent).find { it.name == fileName && !it.directory }?.uri
                val resolved = existing ?: checkNotNull(
                    DocumentsContract.createDocument(resolver, parent, "application/x-ndjson", fileName),
                ) { "Cannot create battle trace file: $fileName" }
                cachedTraceName = fileName
                cachedTraceUri = resolved
                resolved
            }
            checkNotNull(resolver.openOutputStream(uri, "wa")) { "Cannot append battle trace file" }.use { output ->
                output.write(utf8Line)
                output.flush()
            }
        }

        override fun writeScreenshotArtifact(fileName: String, mimeType: String, bytes: ByteArray) = synchronized(sinkLock) {
            require(isBattleTraceScreenshotArtifact(fileName)) { "Invalid screenshot artifact filename: $fileName" }
            val parent = ensureScreenshotsDir()
            check(budget.reserve(fileName, bytes.size)) { "Battle trace screenshot budget exhausted" }
            writeSafDocumentOrDelete(
                create = { DocumentsContract.createDocument(resolver, parent, mimeType, fileName) },
                openOutput = { uri -> resolver.openOutputStream(uri, "wt") },
                delete = { uri -> DocumentsContract.deleteDocument(resolver, uri) },
                bytes = bytes,
                createErrorMessage = "Cannot create battle trace screenshot artifact: $fileName",
                openErrorMessage = "Cannot write battle trace screenshot artifact",
            )
            Unit
        }
    }

    /**
     * Read-only battle trace stats for this SAF tree (never creates missing folders).
     * Reports exact provider-reported byte sizes (0 for entries omitting `COLUMN_SIZE`), matching
     * [clearBattleTrace] freed-byte accounting, while [BattleScreenshotBudget] independently applies
     * conservative size estimates during rolling quota enforcement.
     */
    fun battleTraceStats(): BattleTraceSummary {
        val displayDir = battleTraceDisplayDirectory()
        val traceDir = findExistingFolder("logs/battle-trace")
            ?: return BattleTraceSummary(0L, 0L, 0L, displayDir)
        val traceEntries = children(traceDir).map {
            BattleTraceDocumentEntry(name = it.name, directory = it.directory, reportedSize = it.reportedSize)
        }
        val ssDir = findExistingFolder("logs/battle-trace/screenshots")
        val screenshotEntries = if (ssDir != null) {
            children(ssDir).map {
                BattleTraceDocumentEntry(name = it.name, directory = it.directory, reportedSize = it.reportedSize)
            }
        } else {
            emptyList()
        }
        return summarizeBattleTraceEntries(traceEntries, screenshotEntries, displayDir)
    }

    /** Deletes ONLY recognized battle-trace files (`trace-*.jsonl` and screenshot `.png`/`.context.json` files). */
    fun clearBattleTrace(): Pair<Long, Long> {
        val traceDir = findExistingFolder("logs/battle-trace") ?: return 0L to 0L
        var deletedFiles = 0L
        var freedBytes = 0L
        val ssDir = findExistingFolder("logs/battle-trace/screenshots")
        if (ssDir != null) {
            for (entry in children(ssDir)) {
                if (!entry.directory && isBattleTraceScreenshotArtifact(entry.name)) {
                    if (runCatching { DocumentsContract.deleteDocument(resolver, entry.uri) }.getOrDefault(false)) {
                        deletedFiles++
                        freedBytes += entry.size
                    }
                }
            }
        }
        for (entry in children(traceDir)) {
            if (!entry.directory && isBattleTraceFileName(entry.name)) {
                if (runCatching { DocumentsContract.deleteDocument(resolver, entry.uri) }.getOrDefault(false)) {
                    deletedFiles++
                    freedBytes += entry.size
                }
            }
        }
        return deletedFiles to freedBytes
    }

    companion object {
        internal fun isBattleTraceFileName(name: String): Boolean =
            name.startsWith("trace-") && name.endsWith(".jsonl") && !name.contains('/') && !name.contains('\\')

        internal fun isBattleTraceScreenshotArtifact(name: String): Boolean {
            if (name.contains('/') || name.contains('\\')) return false
            val lower = name.lowercase(Locale.ROOT)
            return lower.endsWith(".png") || lower.endsWith(".context.json")
        }
    }
}



