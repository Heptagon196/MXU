package io.github.heptagon196.fgaa

import java.io.ByteArrayOutputStream
import java.io.IOException
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.nio.file.Path
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test

class AndroidResourceRepairManagerTest {
    private lateinit var tempRoot: Path
    private lateinit var userDataRoot: Path
    private lateinit var resourcesRoot: Path
    private lateinit var baselineUserDigests: Map<String, String>

    @Before
    fun setUp() {
        tempRoot = Files.createTempDirectory("fgaa-m5-repair-")
        userDataRoot = tempRoot.resolve("user-data")
        resourcesRoot = tempRoot.resolve("automation-resources")
        Files.createDirectories(userDataRoot)
        Files.createDirectories(resourcesRoot)

        // Seed every protected user-data category and record baseline SHA-256 digests.
        val seeded = mapOf(
            "configs/app.json" to "{\"theme\":\"dark\"}",
            "battle-library/battle-library.json" to "{\"version\":1,\"entries\":[{\"id\":\"lotto\"}]}",
            "inventory/servants.json" to "{\"105600\":{\"lv\":120}}",
            "prefs/settings.json" to "{\"server\":\"Cn\"}",
            "user/profile.json" to "{\"name\":\"Master\"}",
            "data/fgaa/global-settings.json" to "{\"version\":1}",
            "data/fga/support/castoria.png" to "PNG_USER_SUPPORT_TEMPLATE_BYTES",
            "shared_prefs/fgaa-data-storage.xml" to "<map><string name=\"k\">v</string></map>",
        )
        val digests = LinkedHashMap<String, String>()
        for ((rel, content) in seeded) {
            val file = userDataRoot.resolve(rel)
            Files.createDirectories(file.parent)
            val bytes = content.toByteArray(StandardCharsets.UTF_8)
            Files.write(file, bytes)
            digests[rel] = StorageBoundaryPolicy.sha256Hex(bytes)
        }
        baselineUserDigests = digests
    }

    @After
    fun tearDown() {
        if (Files.exists(tempRoot)) {
            Files.walk(tempRoot).sorted(Comparator.reverseOrder()).forEach {
                runCatching { Files.deleteIfExists(it) }
            }
        }
    }

    private fun assertAllUserDataPreservedByteForByte() {
        for ((rel, expectedSha) in baselineUserDigests) {
            val file = userDataRoot.resolve(rel)
            assertTrue("Protected user file missing: $rel", Files.isRegularFile(file))
            val actualSha = StorageBoundaryPolicy.sha256Hex(Files.readAllBytes(file))
            assertEquals("Protected user file mutated: $rel", expectedSha, actualSha)
        }
    }

    private fun buildZipBundle(
        version: String,
        files: Map<String, ByteArray>,
        schemaVersion: Int = 1,
        minAppVersion: String = "1.0.0",
        maxAppVersion: String? = null,
        abi: String = "arm64-v8a",
        manifestFilesOverride: Map<String, String>? = null,
        symlinkPaths: Set<String> = emptySet(),
        extraDirectoryEntries: List<String> = emptyList(),
    ): ByteArray {
        val manifestFiles = manifestFilesOverride ?: files.mapValues { StorageBoundaryPolicy.sha256Hex(it.value) }
        val manifest = ResourceBundleManifest(
            schemaVersion = schemaVersion,
            version = version,
            minAppVersion = minAppVersion,
            maxAppVersion = maxAppVersion,
            abi = abi,
            files = manifestFiles,
        )
        val out = ByteArrayOutputStream()
        ZipOutputStream(out).use { zos ->
            zos.putNextEntry(ZipEntry(ZipResourceBundleSource.MANIFEST_ENTRY))
            zos.write(manifest.toJson().toString().toByteArray(StandardCharsets.UTF_8))
            zos.closeEntry()
            for (dir in extraDirectoryEntries) {
                zos.putNextEntry(ZipEntry(if (dir.endsWith("/")) dir else "$dir/"))
                zos.closeEntry()
            }
            for ((path, data) in files) {
                val entry = ZipEntry(path)
                if (path in symlinkPaths) {
                    // Explicit FG symlink marker (S_IFLNK = 0xA000)
                    entry.extra = byteArrayOf(0x46, 0x47, 0xA0.toByte(), 0x00)
                }
                zos.putNextEntry(entry)
                zos.write(data)
                zos.closeEntry()
            }
        }
        return out.toByteArray()
    }

    private fun v1Files() = mapOf(
        "navigation/manifest.json" to "{\"schemaVersion\":1,\"v\":\"1.0.0\"}".toByteArray(),
        "maa-resource/interface.json" to "{\"interface\":\"v1\"}".toByteArray(),
        "ocr/model.bin" to "OCR_V1_BYTES".toByteArray(),
        "support-templates/castoria.png" to "SUPPORT_V1_PNG".toByteArray(),
    )

    private fun v2Files() = mapOf(
        "navigation/manifest.json" to "{\"schemaVersion\":1,\"v\":\"1.1.0\"}".toByteArray(),
        "maa-resource/interface.json" to "{\"interface\":\"v2\"}".toByteArray(),
        "ocr/model.bin" to "OCR_V2_BYTES".toByteArray(),
        "support-templates/castoria.png" to "SUPPORT_V2_PNG".toByteArray(),
    )

    @Test
    fun overwriteInstallAndSameVersionReExtractRepairPreserveUserDataByteForByte() {
        val manager = AndroidResourceRepairManager(
            resourcesRoot = resourcesRoot,
            userDataRoot = userDataRoot,
            currentAppVersion = "1.2.0",
            currentAbi = "arm64-v8a",
            isTaskRunning = { false },
        )

        // 1. Fresh install v1.0.0
        val v1Zip = buildZipBundle("1.0.0", v1Files())
        val first = manager.repairOrInstall(ZipResourceBundleSource { v1Zip })
        assertTrue(first is ResourceRepairResult.Succeeded)
        assertEquals("1.0.0", manager.currentPointer()?.activeVersion)
        assertNull(manager.currentPointer()?.previousGoodVersion)
        assertTrue(manager.verifyActiveIntegrity())

        // 2. Overwrite upgrade to v1.1.0 -> retains v1.0.0 as previousGoodVersion
        val v2Zip = buildZipBundle("1.1.0", v2Files())
        val second = manager.repairOrInstall(ZipResourceBundleSource { v2Zip })
        assertTrue(second is ResourceRepairResult.Succeeded)
        assertEquals("installed_version", second.code)
        assertEquals("1.1.0", manager.currentPointer()?.activeVersion)
        assertEquals("1.0.0", manager.currentPointer()?.previousGoodVersion)
        assertTrue(manager.verifyActiveIntegrity())

        // 3. Corrupt an active v1.1.0 file on disk, then run same-version re-extract repair
        val activeDir = manager.activeResourceDir()!!
        Files.write(activeDir.resolve("ocr/model.bin"), "CORRUPTED_ON_DISK".toByteArray())
        assertFalse(manager.verifyActiveIntegrity())

        val repaired = manager.repairOrInstall(ZipResourceBundleSource { v2Zip })
        assertTrue(repaired is ResourceRepairResult.Succeeded)
        assertEquals("repaired_same_version", repaired.code)
        assertEquals("1.1.0", manager.currentPointer()?.activeVersion)
        // Same-version repair preserves prior distinct good version (1.0.0), not the corrupted copy.
        assertEquals("1.0.0", manager.currentPointer()?.previousGoodVersion)
        assertTrue(manager.verifyActiveIntegrity())
        assertEquals(
            "OCR_V2_BYTES",
            String(Files.readAllBytes(manager.activeResourceDir()!!.resolve("ocr/model.bin")), StandardCharsets.UTF_8),
        )
        assertAllUserDataPreservedByteForByte()
    }

    @Test
    fun interruptedDownloadDiskFullCorruptBundleAndDigestMismatchLeaveActiveVersionAndUserDataIntact() {
        val writeCounter = AtomicInteger(0)
        val failOnWriteNumber = AtomicInteger(-1)
        val manager = AndroidResourceRepairManager(
            resourcesRoot = resourcesRoot,
            userDataRoot = userDataRoot,
            currentAppVersion = "1.2.0",
            currentAbi = "arm64-v8a",
            isTaskRunning = { false },
            fileWriter = { target, bytes ->
                val count = writeCounter.incrementAndGet()
                if (count == failOnWriteNumber.get()) {
                    throw IOException("No space left on device")
                }
                AndroidResourceRepairManager.defaultAtomicFileWrite(target, bytes)
            },
        )

        // Seed good v1.0.0
        val v1Zip = buildZipBundle("1.0.0", v1Files())
        assertTrue(manager.repairOrInstall(ZipResourceBundleSource { v1Zip }) is ResourceRepairResult.Succeeded)

        // 1. Interrupted download mid-stream
        val interrupted = manager.repairOrInstall(object : ResourceBundleSource {
            override fun readManifestJson(): String =
                ResourceBundleManifest(1, "1.1.0", "1.0.0", null, "arm64-v8a", v2Files().mapValues { StorageBoundaryPolicy.sha256Hex(it.value) }).toJson().toString()
            override fun streamEntries(onEntry: (String, Boolean, ByteArray) -> Unit) {
                val firstEntry = v2Files().entries.first()
                onEntry(firstEntry.key, false, firstEntry.value)
                throw IOException("Connection reset by peer during download")
            }
        })
        assertTrue(interrupted is ResourceRepairResult.Failed)
        assertEquals("io_or_download_interrupted", interrupted.code)
        assertEquals("1.0.0", manager.currentPointer()?.activeVersion)
        assertTrue(manager.verifyActiveIntegrity())

        // 2. Simulated disk-full on the 2nd staged file write of v1.1.0
        writeCounter.set(0)
        failOnWriteNumber.set(2)
        val v2Zip = buildZipBundle("1.1.0", v2Files())
        val diskFull = manager.repairOrInstall(ZipResourceBundleSource { v2Zip })
        failOnWriteNumber.set(-1)
        assertTrue(diskFull is ResourceRepairResult.Failed)
        assertEquals("disk_full", diskFull.code)
        assertEquals("1.0.0", manager.currentPointer()?.activeVersion)
        assertTrue(manager.verifyActiveIntegrity())

        // 3. Corrupt / truncated archive bytes
        val corrupt = manager.repairOrInstall(ZipResourceBundleSource { byteArrayOf(0x50, 0x4B, 0x03, 0x04, 0x00) })
        assertTrue(corrupt is ResourceRepairResult.Failed)
        assertEquals("corrupt_bundle", corrupt.code)
        assertEquals("1.0.0", manager.currentPointer()?.activeVersion)

        // 4. SHA-256 digest mismatch
        val tamperedManifest = v2Files().mapValues { StorageBoundaryPolicy.sha256Hex(it.value) }.toMutableMap()
        tamperedManifest["ocr/model.bin"] = "0".repeat(64)
        val badDigestZip = buildZipBundle("1.1.0", v2Files(), manifestFilesOverride = tamperedManifest)
        val mismatch = manager.repairOrInstall(ZipResourceBundleSource { badDigestZip })
        assertTrue(mismatch is ResourceRepairResult.Failed)
        assertEquals("digest_mismatch", mismatch.code)
        assertEquals("1.0.0", manager.currentPointer()?.activeVersion)
        assertTrue(manager.verifyActiveIntegrity())

        // Staging directory must have no leftover partial extractions
        val stagingRoot = resourcesRoot.resolve(".staging")
        if (Files.isDirectory(stagingRoot)) {
            Files.list(stagingRoot).use { assertEquals(0L, it.count()) }
        }
        assertAllUserDataPreservedByteForByte()
    }

    @Test
    fun rejectsUserDataOverlapPathTraversalSymlinksAndDisjointRootViolations() {
        // Overlapping roots rejected in constructor
        assertThrows(IllegalArgumentException::class.java) {
            AndroidResourceRepairManager(userDataRoot.resolve("nested"), userDataRoot, "1.2.0", "arm64-v8a", { false })
        }

        val manager = AndroidResourceRepairManager(
            resourcesRoot = resourcesRoot,
            userDataRoot = userDataRoot,
            currentAppVersion = "1.2.0",
            currentAbi = "arm64-v8a",
            isTaskRunning = { false },
        )
        assertTrue(manager.repairOrInstall(ZipResourceBundleSource { buildZipBundle("1.0.0", v1Files()) }) is ResourceRepairResult.Succeeded)

        val evilPaths = listOf(
            "configs/app.json",
            "battle-library/battle-library.json",
            "inventory/servants.json",
            "prefs/settings.json",
            "user/profile.json",
            "data/fgaa/global-settings.json",
            "shared_prefs/fgaa-data-storage.xml",
            "../user-data/configs/app.json",
            "navigation/../../user-data/configs/app.json",
            "navigation\\..\\configs\\app.json",
            "C:/Windows/evil.txt",
            "/etc/passwd",
        )
        for (evil in evilPaths) {
            val badZip = buildZipBundle("1.2.0", mapOf(evil to "OVERWRITE".toByteArray()))
            val result = manager.repairOrInstall(ZipResourceBundleSource { badZip })
            assertTrue("Path '$evil' must be rejected", result is ResourceRepairResult.Failed)
            assertEquals("Path '$evil' should fail security check", "security_policy_rejected", result.code)
        }

        // Symlink entry rejected
        val symlinkZip = buildZipBundle(
            "1.2.0",
            mapOf("navigation/link.json" to "target".toByteArray()),
            symlinkPaths = setOf("navigation/link.json"),
        )
        val symlinkRes = manager.repairOrInstall(ZipResourceBundleSource { symlinkZip })
        assertTrue(symlinkRes is ResourceRepairResult.Failed)
        assertEquals("security_policy_rejected", symlinkRes.code)

        // Unsafe directory entry rejected even if empty
        val badDirZip = buildZipBundle(
            "1.2.0",
            v2Files(),
            extraDirectoryEntries = listOf("../configs/"),
        )
        val badDirRes = manager.repairOrInstall(ZipResourceBundleSource { badDirZip })
        assertTrue(badDirRes is ResourceRepairResult.Failed)
        assertEquals("security_policy_rejected", badDirRes.code)

        assertEquals("1.0.0", manager.currentPointer()?.activeVersion)
        assertAllUserDataPreservedByteForByte()
    }

    @Test
    fun blocksRepairAndRollbackWhileTaskIsRunningAndSupportsVerifiedAtomicRollback() {
        val taskRunning = AtomicBoolean(false)
        val manager = AndroidResourceRepairManager(
            resourcesRoot = resourcesRoot,
            userDataRoot = userDataRoot,
            currentAppVersion = "1.2.0",
            currentAbi = "arm64-v8a",
            isTaskRunning = { taskRunning.get() },
        )

        val v1Zip = buildZipBundle("1.0.0", v1Files())
        val v2Zip = buildZipBundle("1.1.0", v2Files())
        assertTrue(manager.repairOrInstall(ZipResourceBundleSource { v1Zip }) is ResourceRepairResult.Succeeded)
        assertTrue(manager.repairOrInstall(ZipResourceBundleSource { v2Zip }) is ResourceRepairResult.Succeeded)

        // Active task blocks BOTH repair and rollback
        taskRunning.set(true)
        val blockedRepair = manager.repairOrInstall(ZipResourceBundleSource { v1Zip })
        assertTrue(blockedRepair is ResourceRepairResult.Blocked)
        assertEquals("task_running_repair_blocked", blockedRepair.code)

        val blockedRollback = manager.rollback()
        assertTrue(blockedRollback is ResourceRepairResult.Blocked)
        assertEquals("task_running_repair_blocked", blockedRollback.code)
        assertEquals("1.1.0", manager.currentPointer()?.activeVersion)

        // Stop task -> rollback succeeds after re-verifying v1.0.0 digests
        taskRunning.set(false)
        val rolledBack = manager.rollback()
        assertTrue(rolledBack is ResourceRepairResult.Succeeded)
        assertEquals("rolled_back", rolledBack.code)
        assertEquals("1.0.0", manager.currentPointer()?.activeVersion)
        assertTrue(manager.verifyActiveIntegrity())

        // Upgrade again to v1.1.0, tamper with retained v1.0.0 on disk -> rollback must refuse cleanly!
        assertTrue(manager.repairOrInstall(ZipResourceBundleSource { v2Zip }) is ResourceRepairResult.Succeeded)
        val prevDirName = manager.currentPointer()!!.previousGoodInstallDir!!
        Files.write(resourcesRoot.resolve("versions").resolve(prevDirName).resolve("ocr/model.bin"), "TAMPERED".toByteArray())
        val refusedRollback = manager.rollback()
        assertTrue(refusedRollback is ResourceRepairResult.Failed)
        assertEquals("rollback_verification_failed", refusedRollback.code)
        assertEquals("1.1.0", manager.currentPointer()?.activeVersion)
        assertTrue(manager.verifyActiveIntegrity())

        // Incompatible ABI / app version / schema version rejected cleanly
        val wrongAbi = manager.repairOrInstall(ZipResourceBundleSource { buildZipBundle("1.2.0", v2Files(), abi = "x86_64") })
        assertEquals("abi_mismatch", wrongAbi.code)
        val newerAppRequired = manager.repairOrInstall(ZipResourceBundleSource { buildZipBundle("1.2.0", v2Files(), minAppVersion = "2.0.0") })
        assertEquals("app_version_incompatible", newerAppRequired.code)
        val badSchema = manager.repairOrInstall(ZipResourceBundleSource { buildZipBundle("1.2.0", v2Files(), schemaVersion = 99) })
        assertEquals("unsupported_schema_version", badSchema.code)

        assertAllUserDataPreservedByteForByte()
    }
}
