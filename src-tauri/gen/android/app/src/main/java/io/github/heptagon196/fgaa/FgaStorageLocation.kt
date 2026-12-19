package io.github.heptagon196.fgaa

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.DocumentsContract
import io.github.fgaa.host.JvmStorageProvider
import io.github.fgaa.host.RunStorage
import java.io.File

/** Single persisted root for both image management and new task storage instances. */
object FgaStorageLocation {
    val lock = Any()
    private const val KEY = "documentTree"
    private const val FLAGS = Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION
    private fun preferences(context: Context) = context.getSharedPreferences("fgaa-data-storage", Context.MODE_PRIVATE)
    fun localRoot(context: Context) = File(context.applicationInfo.dataDir, "data/fga").toPath()
    fun selected(context: Context): Uri? = preferences(context).getString(KEY, null)?.let(Uri::parse)

    fun documentStorage(context: Context): DocumentRunStorage? = selected(context)?.let {
        DocumentRunStorage(context.contentResolver, it, localRoot(context))
    }

    fun forRun(context: Context): RunStorage = synchronized(lock) {
        documentStorage(context) ?: JvmStorageProvider(localRoot(context))
    }

    fun change(context: Context, tree: Uri?) = synchronized(lock) {
        check(!NativeFgaBridge.isRunning()) { "Stop the running task before changing its data directory" }
        val resolver = context.contentResolver
        val previous = selected(context)
        if (tree != null) {
            require(tree.scheme == "content" && DocumentsContract.isTreeUri(tree)) { "Expected a document tree" }
            val root = DocumentsContract.buildDocumentUriUsingTree(tree, DocumentsContract.getTreeDocumentId(tree))
            val columns = arrayOf(DocumentsContract.Document.COLUMN_MIME_TYPE, DocumentsContract.Document.COLUMN_FLAGS)
            checkNotNull(resolver.query(root, columns, null, null, null)).use {
                check(it.moveToFirst() && it.getString(0) == DocumentsContract.Document.MIME_TYPE_DIR &&
                    it.getInt(1) and DocumentsContract.Document.FLAG_DIR_SUPPORTS_CREATE != 0) { "Directory is not writable" }
            }
            resolver.takePersistableUriPermission(tree, FLAGS)
        }
        if (!preferences(context).edit().apply { if (tree == null) remove(KEY) else putString(KEY, tree.toString()) }.commit()) {
            if (tree != null && tree != previous) runCatching { resolver.releasePersistableUriPermission(tree, FLAGS) }
            error("Cannot save data directory")
        }
        if (previous != null && previous != tree) runCatching { resolver.releasePersistableUriPermission(previous, FLAGS) }
    }
}
