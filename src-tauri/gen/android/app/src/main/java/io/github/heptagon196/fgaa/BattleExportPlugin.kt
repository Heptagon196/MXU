package io.github.heptagon196.fgaa

import android.app.Activity
import android.content.Intent
import android.provider.DocumentsContract
import androidx.activity.result.ActivityResult
import app.tauri.annotation.ActivityCallback
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSArray
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin

@InvokeArg
class BattleExportFile { var name: String = ""; var content: String = "" }
@InvokeArg
class BattleExportArgs { var files: Array<BattleExportFile> = emptyArray() }

/** Export to a user-selected SAF tree; no persistent broad storage grant is needed. */
@TauriPlugin
class BattleExportPlugin(private val activity: Activity) : Plugin(activity) {
    @Command
    fun exportFiles(invoke: Invoke) {
        try {
            startActivityForResult(invoke, Intent(Intent.ACTION_OPEN_DOCUMENT_TREE).apply {
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
            }, "directoryResult")
        } catch (error: Exception) { invoke.reject(error.message) }
    }

    @ActivityCallback
    fun directoryResult(invoke: Invoke, result: ActivityResult) {
        if (result.resultCode == Activity.RESULT_CANCELED) {
            invoke.resolve(JSObject().put("saved", 0).put("failed", JSArray()).put("cancelled", true))
            return
        }
        val tree = result.data?.data
        if (result.resultCode != Activity.RESULT_OK || tree == null) {
            invoke.reject("No export directory selected")
            return
        }
        val files = try { invoke.parseArgs(BattleExportArgs::class.java).files }
            catch (error: Exception) { invoke.reject(error.message); return }
        Thread {
            try {
                val resolver = activity.contentResolver
                val parent = DocumentsContract.buildDocumentUriUsingTree(tree, DocumentsContract.getTreeDocumentId(tree))
                var saved = 0
                val failed = JSArray()
                for (file in files) {
                    var created: android.net.Uri? = null
                    try {
                        // createDocument creates a new document, including when its display name exists.
                        created = DocumentsContract.createDocument(resolver, parent, "application/octet-stream", file.name)
                            ?: error("Could not create document")
                        (resolver.openOutputStream(created, "w") ?: error("Could not open document")).use {
                            it.write(file.content.toByteArray(Charsets.UTF_8))
                            it.flush()
                        }
                        saved += 1
                    } catch (error: Exception) {
                        created?.let { runCatching { DocumentsContract.deleteDocument(resolver, it) } }
                        failed.put(file.name)
                    }
                }
                invoke.resolve(JSObject().put("saved", saved).put("failed", failed).put("cancelled", false))
            } catch (error: Exception) { invoke.reject(error.message) }
        }.start()
    }
}
