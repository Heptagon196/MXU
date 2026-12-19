package io.github.heptagon196.fgaa

import androidx.test.platform.app.InstrumentationRegistry
import io.github.fgaa.host.JvmCvPattern
import io.github.fgaa.host.JvmImageLoader
import io.github.fgaa.host.JvmStorageProvider
import io.github.fgaa.host.MaaRuntime
import io.github.fgaa.host.RunPreferences
import io.github.fgaa.host.ScriptOutcome
import io.github.fate_grand_automata.SupportImageKind
import io.github.fate_grand_automata.scripts.Images
import io.github.fate_grand_automata.scripts.enums.MaterialEnum
import io.github.lib_automata.ColorManager
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.*
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.File

/** Runs in Android/ART with the packaged JNI libraries, without connecting a controller. */
class FgaRuntimeTest {
    @Test fun gameTaskManagementRejectsTheOrdinaryAppProcess() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val failure = assertThrows(IllegalStateException::class.java) {
            VirtualGameLauncher.moveGameTask(context, context.packageName, 0)
        }
        assertTrue(failure.message!!.contains("Shizuku root/shell process"))
        assertThrows(IllegalStateException::class.java) {
            VirtualGameLauncher.start(android.content.Intent(), android.os.Bundle(), 0)
        }
    }

    @Test fun groupedSupportStorageAndCompletionMarkerWorkInArt() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val root = File(context.cacheDir, "fga-storage-test-${System.nanoTime()}")
        assertTrue(root.mkdirs())
        try {
            val storage = JvmStorageProvider(root.toPath())
            val bytes = byteArrayOf(1, 2, 3)
            storage.writeSupportImage(SupportImageKind.Servant, "分组/图片.png").use { it.write(bytes) }
            assertEquals(listOf("分组"), storage.list(SupportImageKind.Servant))
            val streams = storage.readSupportImage(SupportImageKind.Servant, "分组")
            assertEquals(1, streams.size)
            streams.single().use { assertArrayEquals(bytes, it.readBytes()) }
            val result = storage.withSupportImageSession(ScriptOutcome("completed", "support_images_extracted"))
            val session = result.details.getValue("supportImageSession").jsonPrimitive.content
            assertEquals("1", File(root, "support-temp/$session/ready").readText())
        } finally { root.deleteRecursively() }
    }

    @Test fun maaJnaLoadsThePinnedNativeRuntime() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val runtime = MaaRuntime(File(context.applicationInfo.nativeLibraryDir))
        assertTrue(runtime.version.removePrefix("v") == "5.14.3")
    }

    @Test fun originalFgaResourcesAndOpenCvWorkInArt() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val root = File(context.cacheDir, "fga-runtime-test-${System.nanoTime()}")
        assertTrue(root.mkdirs())
        try {
            val prefs = RunPreferences(Json.parseToJsonElement(
                """{"protocol":1,"taskId":"android-load-test","mode":"FP","server":"Cn","launcher":{},"battleConfig":{},"globals":{}}"""
            ).jsonObject)
            JvmImageLoader(JvmStorageProvider(root.toPath()), prefs, ColorManager()).use { loader ->
                val image = loader[Images.BattleScreen]
                assertTrue(image.width > 0 && image.height > 0)
                val encoded = ByteArrayOutputStream().use { image.save(it); it.toByteArray() }
                JvmCvPattern(encoded.inputStream(), false).use { decoded ->
                    assertEquals(image.width, decoded.width)
                    assertEquals(image.height, decoded.height)
                }
                for (material in MaterialEnum.entries) {
                    val pattern = loader.loadMaterial(material)
                    assertTrue("Missing material $material", pattern.width > 0 && pattern.height > 0)
                }
            }
        } finally { root.deleteRecursively() }
    }
}
