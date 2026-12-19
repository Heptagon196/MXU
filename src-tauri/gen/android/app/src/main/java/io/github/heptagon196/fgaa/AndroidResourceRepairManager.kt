package io.github.heptagon196.fgaa

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import kotlinx.serialization.json.put
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.nio.ByteBuffer
import java.nio.channels.FileChannel
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.StandardCopyOption
import java.nio.file.StandardOpenOption
import java.security.MessageDigest
import java.util.UUID
import java.util.zip.ZipEntry
import java.util.zip.ZipInputStream

/** Semantic version comparator supporting major.minor.patch with optional pre-release/build suffix. */
object SemVer {
    private val REGEX = Regex("^(\\d+)(?:\\.(\\d+))?(?:\\.(\\d+))?(?:-([0-9A-Za-z.-]+))?(?:\\+.*)?$")

    fun parse(raw: String): Parsed? {
        val m = REGEX.matchEntire(raw.trim()) ?: return null
        val major = m.groupValues[1].toLongOrNull() ?: return null
        val minor = m.groupValues[2].ifEmpty { "0" }.toLongOrNull() ?: return null
        val patch = m.groupValues[3].ifEmpty { "0" }.toLongOrNull() ?: return null
        val pre = m.groupValues[4].ifEmpty { null }
        return Parsed(major, minor, patch, pre)
    }

    fun compare(a: String, b: String): Int {
        val pa = parse(a) ?: throw IllegalArgumentException("Invalid semantic version: $a")
        val pb = parse(b) ?: throw IllegalArgumentException("Invalid semantic version: $b")
        return pa.compareTo(pb)
    }

    data class Parsed(val major: Long, val minor: Long, val patch: Long, val preRelease: String?) : Comparable<Parsed> {
        override fun compareTo(other: Parsed): Int {
            major.compareTo(other.major).let { if (it != 0) return it }
            minor.compareTo(other.minor).let { if (it != 0) return it }
            patch.compareTo(other.patch).let { if (it != 0) return it }
            return when {
                preRelease == null && other.preRelease == null -> 0
                preRelease == null -> 1
                other.preRelease == null -> -1
                else -> preRelease.compareTo(other.preRelease)
            }
        }
    }
}

/**
 * Enforces strict separation between protected user-data roots and replaceable automation-resource roots.
 */
object StorageBoundaryPolicy {
    /** User-data roots that resource repair/update operations may NEVER write to or delete. */
    val PROTECTED_USER_ROOTS: Set<String> = setOf(
        "configs",
        "config",
        "battle-library",
        "inventory",
        "prefs",
        "shared_prefs",
        "user",
        "data",
    )

    /** Replaceable automation-resource subtrees permitted inside a verified resource bundle. */
    val REPLACEABLE_RESOURCE_ROOTS: Set<String> = setOf(
        "navigation",
        "maa-resource",
        "ocr",
        "support-templates",
    )

    private val SAFE_VERSION_SEGMENT = Regex("^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
    private val SHA256_HEX = Regex("^[0-9a-f]{64}$")

    fun isSafeVersionSegment(version: String): Boolean =
        SAFE_VERSION_SEGMENT.matches(version) && !version.contains("..")

    fun isValidSha256(hex: String): Boolean = SHA256_HEX.matches(hex.lowercase())

    fun sha256Hex(bytes: ByteArray): String =
        MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

    /**
     * Validate a relative resource bundle path BEFORE extraction:
     * - Rejects empty paths, backslashes, drive prefixes, NUL/control chars, absolute paths, `.` / `..`.
     * - Rejects ANY path overlapping [PROTECTED_USER_ROOTS].
     * - Requires the top-level segment to be in [REPLACEABLE_RESOURCE_ROOTS].
     */
    fun validateBundleRelativePath(rawPath: String): Result<String> {
        if (rawPath.isEmpty()) return Result.failure(IllegalArgumentException("Empty resource path"))
        if (rawPath.contains('\\') || rawPath.contains(':') || rawPath.any { it.code < 32 }) {
            return Result.failure(SecurityException("Unsafe characters in resource path: $rawPath"))
        }
        if (rawPath.startsWith('/')) {
            return Result.failure(SecurityException("Absolute resource path rejected: $rawPath"))
        }
        val segments = rawPath.split('/')
        if (segments.size < 2) {
            return Result.failure(SecurityException("Resource entry must reside inside an allowed resource subtree: $rawPath"))
        }
        for (segment in segments) {
            if (segment.isEmpty() || segment == "." || segment == "..") {
                return Result.failure(SecurityException("Path traversal or empty segment rejected: $rawPath"))
            }
        }
        val rootSegment = segments[0].lowercase()
        if (rootSegment in PROTECTED_USER_ROOTS) {
            return Result.failure(SecurityException("Resource bundle attempted to touch protected user-data root '$rootSegment': $rawPath"))
        }
        if (rootSegment !in REPLACEABLE_RESOURCE_ROOTS) {
            return Result.failure(SecurityException("Resource path outside replaceable resource roots '$rootSegment': $rawPath"))
        }
        return Result.success(segments.joinToString("/"))
    }

    /** Ensure [resourcesRoot] and [userDataRoot] are physically disjoint and neither is a symlink escape. */
    fun ensureDisjointRoots(resourcesRoot: Path, userDataRoot: Path) {
        val normRes = resourcesRoot.toAbsolutePath().normalize()
        val normUser = userDataRoot.toAbsolutePath().normalize()
        require(normRes != normUser && !normRes.startsWith(normUser) && !normUser.startsWith(normRes)) {
            "Replaceable resource root ($normRes) must be strictly disjoint from user-data root ($normUser)"
        }
    }

    /** Resolve [validatedRelativePath] under [baseDir] and verify no symlink escapes [baseDir]. */
    fun resolveSafeChild(baseDir: Path, validatedRelativePath: String): Path {
        val baseReal = baseDir.toRealPath()
        var current = baseDir
        for (segment in validatedRelativePath.split('/')) {
            current = current.resolve(segment)
            if (Files.exists(current) && Files.isSymbolicLink(current)) {
                throw SecurityException("Symlink rejected inside resource tree: $validatedRelativePath")
            }
        }
        val normalized = current.toAbsolutePath().normalize()
        if (!normalized.startsWith(baseReal)) {
            throw SecurityException("Resolved path escapes resource root: $validatedRelativePath")
        }
        return normalized
    }
}

/** Manifest embedded in a replaceable Android automation-resource bundle. */
data class ResourceBundleManifest(
    val schemaVersion: Int,
    val version: String,
    val minAppVersion: String,
    val maxAppVersion: String? = null,
    val abi: String,
    val files: Map<String, String>,
) {
    fun toJson(): JsonObject = buildJsonObject {
        put("schemaVersion", schemaVersion)
        put("version", version)
        put("minAppVersion", minAppVersion)
        if (maxAppVersion != null) put("maxAppVersion", maxAppVersion) else put("maxAppVersion", JsonNull)
        put("abi", abi)
        put("files", buildJsonObject {
            files.toSortedMap().forEach { (k, v) -> put(k, v.lowercase()) }
        })
    }

    companion object {
        const val SUPPORTED_SCHEMA_VERSION = 1

        fun parse(rawJson: String): ResourceBundleManifest {
            val obj = Json.parseToJsonElement(rawJson).jsonObject
            val schemaVersion = obj["schemaVersion"]?.jsonPrimitive?.int
                ?: throw IllegalArgumentException("Missing manifest schemaVersion")
            val version = obj["version"]?.jsonPrimitive?.content
                ?: throw IllegalArgumentException("Missing manifest version")
            val minAppVersion = obj["minAppVersion"]?.jsonPrimitive?.content
                ?: throw IllegalArgumentException("Missing manifest minAppVersion")
            val maxAppVersion = obj["maxAppVersion"]?.takeUnless { it is JsonNull }?.jsonPrimitive?.content
            val abi = obj["abi"]?.jsonPrimitive?.content
                ?: throw IllegalArgumentException("Missing manifest abi")
            val filesObj = obj["files"]?.jsonObject
                ?: throw IllegalArgumentException("Missing manifest files map")
            val files = LinkedHashMap<String, String>()
            for ((path, digestEl) in filesObj) {
                files[path] = digestEl.jsonPrimitive.content.lowercase()
            }
            return ResourceBundleManifest(
                schemaVersion = schemaVersion,
                version = version,
                minAppVersion = minAppVersion,
                maxAppVersion = maxAppVersion,
                abi = abi,
                files = files,
            )
        }
    }
}

/** Persisted atomic pointer to the currently active verified resource install & rollback target. */
data class ActiveResourcePointer(
    val schemaVersion: Int = 1,
    val activeVersion: String,
    val activeInstallDir: String,
    val previousGoodVersion: String? = null,
    val previousGoodInstallDir: String? = null,
    val updatedAtWallMs: Long,
) {
    fun toJson(): JsonObject = buildJsonObject {
        put("schemaVersion", schemaVersion)
        put("activeVersion", activeVersion)
        put("activeInstallDir", activeInstallDir)
        if (previousGoodVersion != null) put("previousGoodVersion", previousGoodVersion) else put("previousGoodVersion", JsonNull)
        if (previousGoodInstallDir != null) put("previousGoodInstallDir", previousGoodInstallDir) else put("previousGoodInstallDir", JsonNull)
        put("updatedAtWallMs", updatedAtWallMs)
    }

    companion object {
        fun parse(rawJson: String): ActiveResourcePointer {
            val obj = Json.parseToJsonElement(rawJson).jsonObject
            val schema = obj["schemaVersion"]?.jsonPrimitive?.int ?: 0
            check(schema == 1) { "Unsupported active-version pointer schema: $schema" }
            return ActiveResourcePointer(
                schemaVersion = schema,
                activeVersion = obj["activeVersion"]!!.jsonPrimitive.content,
                activeInstallDir = obj["activeInstallDir"]!!.jsonPrimitive.content,
                previousGoodVersion = obj["previousGoodVersion"]?.takeUnless { it is JsonNull }?.jsonPrimitive?.content,
                previousGoodInstallDir = obj["previousGoodInstallDir"]?.takeUnless { it is JsonNull }?.jsonPrimitive?.content,
                updatedAtWallMs = obj["updatedAtWallMs"]?.jsonPrimitive?.long ?: 0L,
            )
        }
    }
}

/** Abstract bundle reader supporting ZIP archives and deterministic test sources. */
interface ResourceBundleSource {
    /** Reads the raw bundle manifest JSON text. */
    fun readManifestJson(): String

    /**
     * Streams every non-manifest file entry in the bundle.
     * Implementations must report [isSymlink] if archive metadata indicates a symlink,
     * and invoke [onEntry] for each file so path validation runs BEFORE any disk write.
     */
    fun streamEntries(onEntry: (relativePath: String, isSymlink: Boolean, bytes: ByteArray) -> Unit)
}

/** ZIP-backed bundle source validating ZIP structure, size limits, and entry safety. */
class ZipResourceBundleSource(
    private val openBytes: () -> ByteArray,
    private val maxEntryBytes: Int = 64 * 1024 * 1024,
    private val maxTotalBytes: Long = 256L * 1024 * 1024,
) : ResourceBundleSource {
    constructor(openBytes: () -> ByteArray) : this(openBytes, 64 * 1024 * 1024, 256L * 1024 * 1024)
    companion object {
        const val MANIFEST_ENTRY = "manifest.json"
        private const val UNIX_SYMLINK_MODE = 0xA000 // S_IFLNK
    }

    private var cachedEntries: LinkedHashMap<String, Pair<Boolean, ByteArray>>? = null
    private var cachedManifest: String? = null

    private fun loadAll() {
        if (cachedEntries != null) return
        val archiveBytes = openBytes()
        if (archiveBytes.isEmpty()) throw IOException("Corrupt or empty resource archive")
        val entries = LinkedHashMap<String, Pair<Boolean, ByteArray>>()
        var manifestText: String? = null
        var totalRead = 0L
        var entryCount = 0

        ZipInputStream(ByteArrayInputStream(archiveBytes)).use { zis ->
            while (true) {
                val entry: ZipEntry = zis.nextEntry ?: break
                entryCount++
                val name = entry.name
                if (entry.isDirectory) {
                    val trimmed = name.trimEnd('/')
                    if (trimmed.isNotEmpty()) {
                        val checkTarget = if (trimmed.contains('/')) trimmed else "$trimmed/_dir"
                        StorageBoundaryPolicy.validateBundleRelativePath(checkTarget).getOrThrow()
                    }
                    zis.closeEntry()
                    continue
                }
                val isSymlink = isUnixSymlink(entry)
                val out = ByteArrayOutputStream()
                val buf = ByteArray(8192)
                var entryBytes = 0
                while (true) {
                    val read = zis.read(buf)
                    if (read < 0) break
                    entryBytes += read
                    totalRead += read
                    if (entryBytes > maxEntryBytes || totalRead > maxTotalBytes) {
                        throw SecurityException("Resource archive exceeds maximum safe size limit")
                    }
                    out.write(buf, 0, read)
                }
                zis.closeEntry()
                val payload = out.toByteArray()
                if (name == MANIFEST_ENTRY) {
                    if (manifestText != null) throw SecurityException("Duplicate manifest.json in resource archive")
                    manifestText = String(payload, StandardCharsets.UTF_8)
                } else {
                    if (name in entries) throw SecurityException("Duplicate entry in resource archive: $name")
                    entries[name] = isSymlink to payload
                }
            }
        }
        if (entryCount == 0) {
            throw IOException("Corrupt or unreadable ZIP resource archive (0 entries)")
        }
        cachedManifest = manifestText ?: throw IOException("Resource archive missing $MANIFEST_ENTRY")
        cachedEntries = entries
    }

    private fun isUnixSymlink(entry: ZipEntry): Boolean {
        val extra = entry.extra ?: return false
        // Optional explicit test marker or Unix external attributes aren't exposed via ZipEntry in stdlib,
        // so also inspect our deterministic marker header (0x4647 = "FG" symlink tag) if present.
        if (extra.size >= 4 && extra[0] == 0x46.toByte() && extra[1] == 0x47.toByte()) {
            val mode = ((extra[2].toInt() and 0xFF) shl 8) or (extra[3].toInt() and 0xFF)
            if ((mode and 0xF000) == UNIX_SYMLINK_MODE) return true
        }
        return false
    }

    override fun readManifestJson(): String {
        loadAll()
        return cachedManifest!!
    }

    override fun streamEntries(onEntry: (relativePath: String, isSymlink: Boolean, bytes: ByteArray) -> Unit) {
        loadAll()
        for ((name, pair) in cachedEntries!!) {
            onEntry(name, pair.first, pair.second)
        }
    }
}

/** Structured result for repair, install, and rollback operations. */
sealed class ResourceRepairResult {
    abstract val status: String
    abstract val code: String
    abstract val message: String
    abstract val activeVersion: String?
    abstract val previousGoodVersion: String?

    data class Succeeded(
        override val code: String,
        override val message: String,
        override val activeVersion: String,
        override val previousGoodVersion: String?,
        val verifiedFileCount: Int,
        val activeInstallPath: String,
    ) : ResourceRepairResult() {
        override val status: String = "ok"
    }

    data class Blocked(
        override val code: String,
        override val message: String,
        override val activeVersion: String?,
        override val previousGoodVersion: String?,
    ) : ResourceRepairResult() {
        override val status: String = "blocked"
    }

    data class Failed(
        override val code: String,
        override val message: String,
        override val activeVersion: String?,
        override val previousGoodVersion: String?,
    ) : ResourceRepairResult() {
        override val status: String = "failed"
    }

    fun toJson(): JsonObject = buildJsonObject {
        put("status", status)
        put("code", code)
        put("message", message)
        if (activeVersion != null) put("activeVersion", activeVersion) else put("activeVersion", JsonNull)
        if (previousGoodVersion != null) put("previousGoodVersion", previousGoodVersion) else put("previousGoodVersion", JsonNull)
        if (this@ResourceRepairResult is Succeeded) {
            put("verifiedFileCount", verifiedFileCount)
            put("activeInstallPath", activeInstallPath)
        }
    }
}

/**
 * Manages isolated staging, digest/compatibility verification, atomic switching, and rollback
 * for replaceable Android automation resources without ever touching protected user-data roots.
 */
class AndroidResourceRepairManager(
    private val resourcesRoot: Path,
    private val userDataRoot: Path,
    private val currentAppVersion: String,
    private val currentAbi: String,
    private val isTaskRunning: () -> Boolean,
    private val clockWallMs: () -> Long = { System.currentTimeMillis() },
    private val fileWriter: (Path, ByteArray) -> Unit = ::defaultAtomicFileWrite,
) {
    private val lock = Any()
    private val versionsDir: Path = resourcesRoot.resolve("versions")
    private val stagingRoot: Path = resourcesRoot.resolve(".staging")
    private val pointerFile: Path = resourcesRoot.resolve("active-version.json")

    init {
        StorageBoundaryPolicy.ensureDisjointRoots(resourcesRoot, userDataRoot)
    }

    fun currentPointer(): ActiveResourcePointer? = synchronized(lock) { readPointerLocked() }

    fun activeResourceDir(): Path? = synchronized(lock) {
        val ptr = readPointerLocked() ?: return@synchronized null
        versionsDir.resolve(ptr.activeInstallDir)
    }

    /**
     * Stage, validate, verify SHA-256 digests, and atomically switch to the resource bundle from [source].
     * Safe for fresh install, overwrite upgrade, and same-version repair re-extract.
     * Refuses execution if any automation task is running.
     */
    fun repairOrInstall(source: ResourceBundleSource): ResourceRepairResult = synchronized(lock) {
        val existing = readPointerLocked()
        if (isTaskRunning()) {
            return@synchronized ResourceRepairResult.Blocked(
                code = "task_running_repair_blocked",
                message = "Stop the running automation task before repairing or updating resources",
                activeVersion = existing?.activeVersion,
                previousGoodVersion = existing?.previousGoodVersion,
            )
        }

        if (Files.exists(resourcesRoot) && Files.isSymbolicLink(resourcesRoot)) {
            return@synchronized ResourceRepairResult.Failed(
                code = "unsafe_resource_root",
                message = "Automation resource root must not be a symbolic link",
                activeVersion = existing?.activeVersion,
                previousGoodVersion = existing?.previousGoodVersion,
            )
        }

        val stagingDir = stagingRoot.resolve("stage-${UUID.randomUUID()}")
        try {
            val manifest = ResourceBundleManifest.parse(source.readManifestJson())
            validateManifest(manifest)

            Files.createDirectories(versionsDir)
            Files.createDirectories(stagingDir)

            val seenFiles = LinkedHashMap<String, String>()
            source.streamEntries { rawPath, isSymlink, bytes ->
                if (isSymlink) {
                    throw SecurityException("Symbolic link entry rejected in resource bundle: $rawPath")
                }
                val safePath = StorageBoundaryPolicy.validateBundleRelativePath(rawPath).getOrThrow()
                val expectedDigest = manifest.files[safePath]
                    ?: throw SecurityException("Unexpected file not declared in bundle manifest: $safePath")
                val actualDigest = StorageBoundaryPolicy.sha256Hex(bytes)
                if (actualDigest != expectedDigest) {
                    throw IOException("SHA-256 digest mismatch for $safePath (expected $expectedDigest, got $actualDigest)")
                }
                val target = StorageBoundaryPolicy.resolveSafeChild(stagingDir, safePath)
                Files.createDirectories(target.parent)
                fileWriter(target, bytes)
                seenFiles[safePath] = actualDigest
            }

            if (seenFiles.size != manifest.files.size) {
                val missing = manifest.files.keys - seenFiles.keys
                throw IOException("Resource bundle is incomplete; missing files: ${missing.take(5).joinToString()}")
            }

            // Re-read staged files from disk to verify written bytes & digests match before publishing.
            verifyDirectoryAgainstManifest(stagingDir, manifest)

            // Record verified manifest inside the staged directory for future rollback/integrity checks.
            val verifiedManifestBytes = manifest.toJson().toString().toByteArray(StandardCharsets.UTF_8)
            fileWriter(stagingDir.resolve(VERIFIED_MANIFEST_FILE), verifiedManifestBytes)

            val installDirName = "${manifest.version}__${UUID.randomUUID().toString().take(8)}"
            val finalVersionDir = versionsDir.resolve(installDirName)
            movePath(stagingDir, finalVersionDir)

            val isSameVersionRepair = existing?.activeVersion == manifest.version
            val previousGoodVersion: String?
            val previousGoodInstallDir: String?
            if (existing == null) {
                previousGoodVersion = null
                previousGoodInstallDir = null
            } else if (isSameVersionRepair) {
                // Keep prior distinct good version for rollback rather than retaining a repaired/broken copy.
                previousGoodVersion = existing.previousGoodVersion
                previousGoodInstallDir = existing.previousGoodInstallDir
            } else {
                previousGoodVersion = existing.activeVersion
                previousGoodInstallDir = existing.activeInstallDir
            }

            val nextPointer = ActiveResourcePointer(
                schemaVersion = 1,
                activeVersion = manifest.version,
                activeInstallDir = installDirName,
                previousGoodVersion = previousGoodVersion,
                previousGoodInstallDir = previousGoodInstallDir,
                updatedAtWallMs = clockWallMs(),
            )
            writePointerAtomically(nextPointer)

            // Clean up any older superseded version directories except active and previousGood.
            pruneSupersededVersionsLocked(keep = setOfNotNull(nextPointer.activeInstallDir, nextPointer.previousGoodInstallDir))

            ResourceRepairResult.Succeeded(
                code = if (isSameVersionRepair) "repaired_same_version" else "installed_version",
                message = if (isSameVersionRepair) {
                    "Repaired automation resources (${manifest.version})"
                } else {
                    "Activated automation resources (${manifest.version})"
                },
                activeVersion = nextPointer.activeVersion,
                previousGoodVersion = nextPointer.previousGoodVersion,
                verifiedFileCount = manifest.files.size,
                activeInstallPath = finalVersionDir.toAbsolutePath().normalize().toString(),
            )
        } catch (error: Exception) {
            deleteRecursivelyQuietly(stagingDir)
            val code = classifyFailureCode(error)
            ResourceRepairResult.Failed(
                code = code,
                message = error.message ?: "Automation resource repair failed",
                activeVersion = existing?.activeVersion,
                previousGoodVersion = existing?.previousGoodVersion,
            )
        }
    }

    /**
     * Atomically roll back to [ActiveResourcePointer.previousGoodVersion] ONLY after re-verifying
     * all file SHA-256 digests in the retained previous version directory.
     */
    fun rollback(): ResourceRepairResult = synchronized(lock) {
        val existing = readPointerLocked()
        if (isTaskRunning()) {
            return@synchronized ResourceRepairResult.Blocked(
                code = "task_running_repair_blocked",
                message = "Stop the running automation task before rolling back resources",
                activeVersion = existing?.activeVersion,
                previousGoodVersion = existing?.previousGoodVersion,
            )
        }
        val prevVersion = existing?.previousGoodVersion
        val prevDirName = existing?.previousGoodInstallDir
        if (prevVersion.isNullOrBlank() || prevDirName.isNullOrBlank()) {
            return@synchronized ResourceRepairResult.Failed(
                code = "no_previous_good_version",
                message = "No previous verified automation resource version is available for rollback",
                activeVersion = existing?.activeVersion,
                previousGoodVersion = null,
            )
        }

        val prevDir = versionsDir.resolve(prevDirName)
        return@synchronized try {
            if (!Files.isDirectory(prevDir) || Files.isSymbolicLink(prevDir)) {
                throw IOException("Previous resource directory is missing or unsafe: $prevDirName")
            }
            val manifestFile = prevDir.resolve(VERIFIED_MANIFEST_FILE)
            if (!Files.isRegularFile(manifestFile)) {
                throw IOException("Previous resource directory is missing its verified manifest")
            }
            val manifest = ResourceBundleManifest.parse(
                String(Files.readAllBytes(manifestFile), StandardCharsets.UTF_8),
            )
            validateManifest(manifest)
            verifyDirectoryAgainstManifest(prevDir, manifest)

            val rolledBack = ActiveResourcePointer(
                schemaVersion = 1,
                activeVersion = prevVersion,
                activeInstallDir = prevDirName,
                previousGoodVersion = null,
                previousGoodInstallDir = null,
                updatedAtWallMs = clockWallMs(),
            )
            writePointerAtomically(rolledBack)
            ResourceRepairResult.Succeeded(
                code = "rolled_back",
                message = "Rolled back automation resources to $prevVersion",
                activeVersion = rolledBack.activeVersion,
                previousGoodVersion = null,
                verifiedFileCount = manifest.files.size,
                activeInstallPath = prevDir.toAbsolutePath().normalize().toString(),
            )
        } catch (error: Exception) {
            ResourceRepairResult.Failed(
                code = "rollback_verification_failed",
                message = error.message ?: "Previous resource version failed integrity verification",
                activeVersion = existing.activeVersion,
                previousGoodVersion = existing.previousGoodVersion,
            )
        }
    }

    /** Re-verify the currently active resource directory on disk. */
    fun verifyActiveIntegrity(): Boolean = synchronized(lock) {
        val ptr = readPointerLocked() ?: return@synchronized false
        val dir = versionsDir.resolve(ptr.activeInstallDir)
        val manifestFile = dir.resolve(VERIFIED_MANIFEST_FILE)
        if (!Files.isRegularFile(manifestFile)) return@synchronized false
        runCatching {
            val manifest = ResourceBundleManifest.parse(
                String(Files.readAllBytes(manifestFile), StandardCharsets.UTF_8),
            )
            verifyDirectoryAgainstManifest(dir, manifest)
            true
        }.getOrDefault(false)
    }

    private fun validateManifest(manifest: ResourceBundleManifest) {
        if (manifest.schemaVersion != ResourceBundleManifest.SUPPORTED_SCHEMA_VERSION) {
            throw IllegalArgumentException("Unsupported resource manifest schemaVersion: ${manifest.schemaVersion}")
        }
        if (!StorageBoundaryPolicy.isSafeVersionSegment(manifest.version)) {
            throw SecurityException("Unsafe resource version string: ${manifest.version}")
        }
        if (manifest.files.isEmpty()) {
            throw IllegalArgumentException("Resource manifest contains no files")
        }
        val abiOk = manifest.abi.equals(currentAbi, ignoreCase = true) ||
            manifest.abi.equals("any", ignoreCase = true) ||
            manifest.abi.equals("noarch", ignoreCase = true)
        if (!abiOk) {
            throw IllegalArgumentException("Incompatible resource bundle ABI '${manifest.abi}' for device ABI '$currentAbi'")
        }
        if (SemVer.compare(currentAppVersion, manifest.minAppVersion) < 0) {
            throw IllegalArgumentException("Resource bundle requires app >= ${manifest.minAppVersion} (current $currentAppVersion)")
        }
        if (manifest.maxAppVersion != null && SemVer.compare(currentAppVersion, manifest.maxAppVersion) > 0) {
            throw IllegalArgumentException("Resource bundle requires app <= ${manifest.maxAppVersion} (current $currentAppVersion)")
        }
        for ((path, digest) in manifest.files) {
            StorageBoundaryPolicy.validateBundleRelativePath(path).getOrThrow()
            if (!StorageBoundaryPolicy.isValidSha256(digest)) {
                throw IllegalArgumentException("Invalid SHA-256 digest in manifest for $path")
            }
        }
    }

    private fun verifyDirectoryAgainstManifest(dir: Path, manifest: ResourceBundleManifest) {
        for ((path, expectedDigest) in manifest.files) {
            val safePath = StorageBoundaryPolicy.validateBundleRelativePath(path).getOrThrow()
            val file = StorageBoundaryPolicy.resolveSafeChild(dir, safePath)
            if (!Files.isRegularFile(file)) {
                throw IOException("Missing staged/verified resource file: $safePath")
            }
            val actual = StorageBoundaryPolicy.sha256Hex(Files.readAllBytes(file))
            if (actual != expectedDigest) {
                throw IOException("Integrity check failed for $safePath (expected $expectedDigest, got $actual)")
            }
        }
    }

    private fun readPointerLocked(): ActiveResourcePointer? {
        if (!Files.isRegularFile(pointerFile)) return null
        return runCatching {
            ActiveResourcePointer.parse(String(Files.readAllBytes(pointerFile), StandardCharsets.UTF_8))
        }.getOrNull()
    }

    private fun writePointerAtomically(pointer: ActiveResourcePointer) {
        Files.createDirectories(resourcesRoot)
        val tmp = resourcesRoot.resolve(".active-version.${UUID.randomUUID()}.tmp")
        try {
            val bytes = pointer.toJson().toString().toByteArray(StandardCharsets.UTF_8)
            defaultAtomicFileWrite(tmp, bytes)
            movePath(tmp, pointerFile)
        } catch (error: Exception) {
            runCatching { Files.deleteIfExists(tmp) }
            throw error
        }
    }

    private fun pruneSupersededVersionsLocked(keep: Set<String>) {
        if (!Files.isDirectory(versionsDir)) return
        runCatching {
            Files.list(versionsDir).use { stream ->
                stream.forEach { child ->
                    val name = child.fileName?.toString() ?: return@forEach
                    if (name !in keep) {
                        deleteRecursivelyQuietly(child)
                    }
                }
            }
        }
    }

    private fun classifyFailureCode(error: Throwable): String {
        val msg = error.message?.lowercase().orEmpty()
        return when {
            error is SecurityException -> "security_policy_rejected"
            msg.contains("space") || msg.contains("disk") -> "disk_full"
            msg.contains("digest") || msg.contains("sha-256") -> "digest_mismatch"
            msg.contains("abi") -> "abi_mismatch"
            msg.contains("app >=") || msg.contains("app <=") -> "app_version_incompatible"
            msg.contains("schema") -> "unsupported_schema_version"
            msg.contains("corrupt") || msg.contains("zip") || msg.contains("eof") -> "corrupt_bundle"
            error is IOException -> "io_or_download_interrupted"
            else -> "invalid_bundle"
        }
    }

    companion object {
        private const val VERIFIED_MANIFEST_FILE = ".fgaa-verified-manifest.json"

        internal fun defaultAtomicFileWrite(target: Path, bytes: ByteArray) {
            Files.createDirectories(target.parent)
            FileChannel.open(
                target,
                StandardOpenOption.CREATE,
                StandardOpenOption.TRUNCATE_EXISTING,
                StandardOpenOption.WRITE,
            ).use { channel ->
                val buffer = ByteBuffer.wrap(bytes)
                while (buffer.hasRemaining()) {
                    channel.write(buffer)
                }
                channel.force(true)
            }
        }

        private fun movePath(source: Path, target: Path) {
            try {
                Files.move(source, target, StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
            } catch (_: Exception) {
                Files.move(source, target, StandardCopyOption.REPLACE_EXISTING)
            }
        }

        private fun deleteRecursivelyQuietly(path: Path) {
            if (!Files.exists(path) && !Files.isSymbolicLink(path)) return
            runCatching {
                if (Files.isDirectory(path) && !Files.isSymbolicLink(path)) {
                    Files.walk(path).sorted(Comparator.reverseOrder()).forEach { p ->
                        runCatching { Files.deleteIfExists(p) }
                    }
                } else {
                    Files.deleteIfExists(path)
                }
            }
        }
    }
}
