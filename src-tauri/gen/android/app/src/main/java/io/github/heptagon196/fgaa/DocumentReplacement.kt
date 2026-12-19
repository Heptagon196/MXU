package io.github.heptagon196.fgaa

import java.util.UUID

/** Documents providers do not promise atomic replacement. Keep the old document until publication. */
internal interface ReplacementDocuments<T> {
    fun create(name: String): T
    fun find(name: String): T?
    fun name(document: T): String
    fun rename(document: T, name: String): T
    fun delete(document: T)
}

internal fun <T : Any> replaceDocument(documents: ReplacementDocuments<T>, name: String, write: (T) -> Unit) {
    val token = UUID.randomUUID().toString()
    var staged: T? = documents.create(".fgaa-$token.pending")
    var backup: T? = null
    var published = false
    try {
        write(checkNotNull(staged))
        val old = documents.find(name)
        if (old != null) {
            backup = documents.rename(old, ".fgaa-$token.backup")
            check(documents.name(checkNotNull(backup)) == ".fgaa-$token.backup") { "Provider changed the backup filename" }
        }
        staged = documents.rename(checkNotNull(staged), name)
        check(documents.name(checkNotNull(staged)) == name) { "Provider changed the screenshot filename" }
        published = true
        // A deletion error leaves the complete new image and recoverable old backup.
        backup?.let { documents.delete(it) }
    } catch (error: Exception) {
        if (!published) {
            staged?.let { try { documents.delete(it) } catch (cleanup: Exception) { error.addSuppressed(cleanup) } }
            backup?.let {
                try {
                    val restored = documents.rename(it, name)
                    check(documents.name(restored) == name) { "Provider changed the restored filename" }
                } catch (restore: Exception) {
                    error.addSuppressed(IllegalStateException("Previous screenshot retained in backup: $it", restore))
                }
            }
        }
        throw error
    }
}
