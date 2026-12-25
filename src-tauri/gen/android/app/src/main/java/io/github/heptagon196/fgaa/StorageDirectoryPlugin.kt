package io.github.heptagon196.fgaa

import android.app.Activity
import android.content.Intent
import android.util.Base64
import androidx.activity.result.ActivityResult
import app.tauri.annotation.*
import app.tauri.plugin.*
import io.github.fate_grand_automata.SupportImageKind
import java.io.File

@InvokeArg
class StorageOperationArgs { var operation: String = ""; var kind: String = ""; var name: String = ""; var data: String = ""; var server: String = "" }

@TauriPlugin
class StorageDirectoryPlugin(private val activity: Activity) : Plugin(activity) {
    @Command fun choose(invoke: Invoke) {
        try {
            check(!NativeFgaBridge.isRunning()) { "Stop the running task first" }
            startActivityForResult(invoke, Intent(Intent.ACTION_OPEN_DOCUMENT_TREE).apply {
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION)
            }, "directoryResult")
        } catch (error: Exception) { invoke.reject(error.message) }
    }

    @ActivityCallback fun directoryResult(invoke: Invoke, result: ActivityResult) {
        if (result.resultCode == Activity.RESULT_CANCELED) { invoke.resolve(JSObject().put("changed", false)); return }
        Thread {
            try {
                check(result.resultCode == Activity.RESULT_OK) { "Directory selection failed" }
                val tree = checkNotNull(result.data?.data)
                FgaStorageLocation.change(activity, tree)
                invoke.resolve(JSObject().put("changed", true))
            } catch (error: Exception) { invoke.reject(error.message) }
        }.start()
    }

    @Command fun reset(invoke: Invoke) {
        Thread {
            try { FgaStorageLocation.change(activity, null); invoke.resolve(JSObject().put("changed", true)) }
            catch (error: Exception) { invoke.reject(error.message) }
        }.start()
    }

    @Command fun operation(invoke: Invoke) {
        val args = invoke.parseArgs(StorageOperationArgs::class.java)
        Thread {
            try {
                synchronized(FgaStorageLocation.lock) {
                    val serverScope = args.server.trim().ifEmpty { null }
                    val storage = FgaStorageLocation.documentStorage(activity)
                    if (storage == null) {
                        if (args.operation == "extract") {
                            val copied = extractBundledSupportToPrivateStorage(serverScope)
                            invoke.resolve(JSObject().put("active", true).put("value", copied))
                            return@Thread
                        }
                        invoke.resolve(JSObject().put("active", false)); return@Thread
                    }
                    fun kind() = when (args.kind) {
                        "servant" -> SupportImageKind.Servant
                        "ce" -> SupportImageKind.CE
                        "friend" -> SupportImageKind.Friend
                        else -> error("Invalid support kind")
                    }
                    val value: Any? = when (args.operation) {
                        "list" -> JSArray.from(storage.list(kind(), serverScope).toTypedArray())
                        "files" -> JSArray.from(storage.imageFiles(kind(), serverScope).toTypedArray())
                        "preview" -> "data:image/png;base64," + Base64.encodeToString(storage.preview(kind(), args.name, serverScope), Base64.NO_WRAP)
                        "import" -> {
                            require(args.data.length <= 4 * 1024 * 1024 * 4 / 3 + 4) { "Image is too large" }
                            storage.importImage(kind(), args.name, Base64.decode(args.data, Base64.DEFAULT), server = serverScope); true
                        }
                        "info" -> JSObject()
                            .put("dataDirectory", FgaStorageLocation.selected(activity).toString())
                            .put("configurationDirectory", File(activity.applicationInfo.dataDir, "data/fgaa").path)
                            .put("servants", storage.list(SupportImageKind.Servant, serverScope).size)
                            .put("ces", storage.list(SupportImageKind.CE, serverScope).size)
                            .put("friends", storage.list(SupportImageKind.Friend, serverScope).size)
                        "extract" -> {
                            val loader = io.github.fgaa.host.JvmStorageProvider::class.java
                            val names = checkNotNull(loader.getResourceAsStream("/fga/support-images.txt")).bufferedReader().use { it.readLines().filter(String::isNotBlank) }
                            var copied = 0
                            for (path in names) {
                                val prefix = path.substringBefore('/')
                                val imageKind = when (prefix) { "servant" -> SupportImageKind.Servant; "ce" -> SupportImageKind.CE; "friend" -> SupportImageKind.Friend; else -> error("Invalid bundled image") }
                                val bytes = checkNotNull(loader.getResourceAsStream("/fga/assets/Support/$path")).use { it.readBytes() }
                                if (storage.importImage(imageKind, path.substringAfter('/'), bytes, true, server = serverScope)) copied++
                            }
                            storage.createNoMediaFile()
                            copied
                        }
                        "battleTraceStats" -> {
                            val summary = storage.battleTraceStats()
                            JSObject()
                                .put("traceFileCount", summary.traceFileCount)
                                .put("screenshotCount", summary.screenshotCount)
                                .put("totalBytes", summary.totalBytes)
                                .put("directory", summary.directory)
                                .put("usingCustomDirectory", true)
                        }
                        "clearBattleTrace" -> {
                            val (deletedFiles, freedBytes) = storage.clearBattleTrace()
                            JSObject()
                                .put("deletedFiles", deletedFiles)
                                .put("freedBytes", freedBytes)
                        }
                        else -> error("Unknown storage operation")
                    }
                    invoke.resolve(JSObject().put("active", true).put("value", value))
                }
            } catch (error: Exception) { invoke.reject(error.message) }
        }.start()
    }

    private fun extractBundledSupportToPrivateStorage(serverScope: String?): Int {
        val loader = io.github.fgaa.host.JvmStorageProvider::class.java
        val names = checkNotNull(loader.getResourceAsStream("/fga/support-images.txt"))
            .bufferedReader().use { it.readLines().filter(String::isNotBlank) }
        val baseDir = File(activity.applicationInfo.dataDir, "data/fga/support")
        val targetRoot = if (serverScope != null) File(baseDir, serverScope) else baseDir
        var copied = 0
        for (path in names) {
            if (!path.endsWith(".png") || path.contains("..")) continue
            val dest = File(targetRoot, path)
            if (dest.exists()) continue
            dest.parentFile?.mkdirs()
            val bytes = checkNotNull(loader.getResourceAsStream("/fga/assets/Support/$path")) {
                "Missing bundled support image: $path"
            }.use { it.readBytes() }
            dest.writeBytes(bytes)
            copied++
        }
        baseDir.mkdirs()
        val nomedia = File(baseDir, ".nomedia")
        if (!nomedia.exists()) nomedia.createNewFile()
        return copied
    }
}
