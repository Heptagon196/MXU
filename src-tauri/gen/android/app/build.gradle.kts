import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("rust")
}

val tauriProperties = Properties().apply {
    val propFile = file("tauri.properties")
    if (propFile.exists()) {
        propFile.inputStream().use { load(it) }
    }
}

val keystoreProperties = Properties().apply {
    val propFile = rootProject.file("keystore.properties")
    if (propFile.exists()) {
        propFile.inputStream().use { load(it) }
    }
}

fun signingValue(envName: String, propName: String): String? =
    System.getenv(envName)?.takeIf { it.isNotBlank() }
        ?: keystoreProperties.getProperty(propName)?.takeIf { it.isNotBlank() }

val releaseStoreFilePath = signingValue("FGAA_ANDROID_KEYSTORE_PATH", "storeFile")
val releaseStorePassword = signingValue("FGAA_ANDROID_KEYSTORE_PASSWORD", "storePassword")
val releaseKeyAlias = signingValue("FGAA_ANDROID_KEY_ALIAS", "keyAlias")
val releaseKeyPassword = signingValue("FGAA_ANDROID_KEY_PASSWORD", "keyPassword")
val hasReleaseSigning =
    releaseStoreFilePath != null &&
        releaseStorePassword != null &&
        releaseKeyAlias != null &&
        releaseKeyPassword != null

val localDevKeystore = file("../../../../../../.cache/android-release-local.keystore")

android {
    compileSdk = 36
    namespace = "io.github.heptagon196.fgaa"
    signingConfigs {
        // Share the repo-local verification keystore between debug, androidTest, and
        // `build-mxu-android-release.ps1 -LocalSigning` so local debug/release installs
        // can overwrite each other in place without uninstalling.
        if (localDevKeystore.isFile) {
            getByName("debug") {
                storeFile = localDevKeystore
                storePassword = "fgaa-local-release"
                keyAlias = "fgaa-local"
                keyPassword = "fgaa-local-release"
                enableV1Signing = true
                enableV2Signing = true
                enableV3Signing = true
            }
        }
        if (hasReleaseSigning) {
            create("release") {
                storeFile = file(releaseStoreFilePath!!)
                storePassword = releaseStorePassword
                keyAlias = releaseKeyAlias
                keyPassword = releaseKeyPassword
                enableV1Signing = true
                enableV2Signing = true
                enableV3Signing = true
            }
        }
    }
    compileOptions {
        isCoreLibraryDesugaringEnabled = true
        sourceCompatibility = JavaVersion.VERSION_1_8
        targetCompatibility = JavaVersion.VERSION_1_8
    }
    defaultConfig {
        manifestPlaceholders["usesCleartextTraffic"] = "false"
        applicationId = "io.github.heptagon196.fgaa"
        minSdk = 24
        targetSdk = 36
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
        versionCode = tauriProperties.getProperty("tauri.android.versionCode", "1").toInt()
        versionName = tauriProperties.getProperty("tauri.android.versionName", "1.0")
    }
    buildTypes {
        getByName("debug") {
            manifestPlaceholders["usesCleartextTraffic"] = "true"
            isDebuggable = true
            isJniDebuggable = true
            isMinifyEnabled = false
            packaging {
                jniLibs.keepDebugSymbols.add("*/arm64-v8a/*.so")
                jniLibs.keepDebugSymbols.add("*/armeabi-v7a/*.so")
                jniLibs.keepDebugSymbols.add("*/x86/*.so")
                jniLibs.keepDebugSymbols.add("*/x86_64/*.so")
            }
        }
        getByName("release") {
            isMinifyEnabled = true
            isShrinkResources = true
            if (hasReleaseSigning) {
                signingConfig = signingConfigs.getByName("release")
            }
            proguardFiles(
                *fileTree(".") { include("**/*.pro") }
                    .plus(getDefaultProguardFile("proguard-android-optimize.txt"))
                    .toList().toTypedArray()
            )
        }
    }
    androidResources {
        // Keep only the 5 languages supported by FGAA instead of all 80+ AppCompat/Material locales.
        localeFilters += listOf("zh-rCN", "zh-rTW", "en", "ja", "ko")
    }
    packaging { jniLibs.useLegacyPackaging = true }
    buildFeatures {
        buildConfig = true
        aidl = true
    }
}

kotlin {
    compilerOptions { jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_1_8) }
}

rust {
    rootDirRel = "../../../"
}

dependencies {
    // Shared FGA storage/recording uses java.nio.file and java.time on API 24+.
    coreLibraryDesugaring("com.android.tools:desugar_jdk_libs_nio:2.1.5")
    implementation("dev.rikka.shizuku:api:13.1.5")
    implementation("dev.rikka.shizuku:provider:13.1.5")
    implementation(fileTree("../../../../../../engine/host/build/android-runtime") {
        include("host-android-core.jar", "scripts.jar", "libautomata.jar")
    })
    implementation("com.google.dagger:hilt-core:2.60.1")
    implementation("org.jetbrains.kotlinx:kotlinx-serialization-json:1.11.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-core:1.11.0")
    implementation("net.java.dev.jna:jna:5.17.0@aar")
    implementation(files("fgaa-libs/opencv-4.11.0.jar"))
    implementation("androidx.webkit:webkit:1.14.0")
    implementation("androidx.javascriptengine:javascriptengine:1.0.0")
    implementation("androidx.concurrent:concurrent-futures:1.2.0")
    implementation("androidx.appcompat:appcompat:1.7.1")
    implementation("androidx.activity:activity-ktx:1.10.1")
    implementation("com.google.android.material:material:1.12.0")
    testImplementation("junit:junit:4.13.2")
    androidTestImplementation("androidx.test.ext:junit:1.1.4")
    androidTestImplementation("androidx.test.espresso:espresso-core:3.5.0")
}

// Resolve the generated script as a File. Lint's Kotlin FIR script resolver
// crashes on apply(from = String) (Android issue 430991549).
apply(from = file("tauri.build.gradle.kts"))

// AIDL embeds its Windows command line in a Java comment. A path segment starting
// with backslash-u is still parsed as a Unicode escape by javac, even in comments.
tasks.configureEach {
    if (name.startsWith("compile") && name.endsWith("Aidl")) doLast {
        outputs.files.asFileTree.matching { include("**/*.java") }.forEach { generated ->
            val source = generated.readText()
            val end = source.indexOf("*/")
            if (source.startsWith("/*") && end >= 0) {
                val normalized = source.substring(0, end).replace('\\', '/') + source.substring(end)
                if (normalized != source) generated.writeText(normalized)
            }
        }
    }
}
