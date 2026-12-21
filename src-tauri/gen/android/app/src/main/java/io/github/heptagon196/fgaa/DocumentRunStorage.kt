package io.github.heptagon196.fgaa

import android.content.ContentResolver
import android.net.Uri
import android.provider.DocumentsContract
import io.github.fate_grand_automata.SupportImageKind
import io.github.fate_grand_automata.scripts.enums.GameServer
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

/** SAF-backed FGA data; temporary captures remain private and recoverable after restart. */
class DocumentRunStorage(
    private val resolver: ContentResolver,
    private val tree: Uri,
    private val temporaryRoot: Path,
    private val activeServer: String? = null,
) : RunStorage {
    private val temporary = JvmStorageProvider(temporaryRoot)
    private val root = DocumentsContract.buildDocumentUriUsingTree(tree, DocumentsContract.getTreeDocumentId(tree))
    private data class Entry(val name: String, val uri: Uri, val directory: Boolean)

    override fun forServer(server: GameServer): RunStorage =
        DocumentRunStorage(resolver, tree, temporaryRoot, server.simple)

    init { require(tree.scheme == "content" && DocumentsContract.isTreeUri(tree)) { "Expected a document tree" } }

    private fun children(directory: Uri): List<Entry> {
        val uri = DocumentsContract.buildChildDocumentsUriUsingTree(tree, DocumentsContract.getDocumentId(directory))
        val projection = arrayOf(DocumentsContract.Document.COLUMN_DOCUMENT_ID,
            DocumentsContract.Document.COLUMN_DISPLAY_NAME, DocumentsContract.Document.COLUMN_MIME_TYPE)
        return checkNotNull(resolver.query(uri, projection, null, null, null)) { "Cannot read data directory" }.use { cursor ->
            buildList {
                while (cursor.moveToNext()) {
                    add(Entry(cursor.getString(1), DocumentsContract.buildDocumentUriUsingTree(tree, cursor.getString(0)),
                        cursor.getString(2) == DocumentsContract.Document.MIME_TYPE_DIR))
                }
            }
        }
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
}



