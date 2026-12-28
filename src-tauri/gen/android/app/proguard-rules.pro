# FGAA Android Release R8 / ProGuard keep rules.
# Preserves JNI bridges, Tauri plugin reflection, Shizuku UserService, JNA,
# OpenCV native bindings, kotlinx.serialization, and stack-trace metadata.

-keepattributes SourceFile,LineNumberTable,Signature,InnerClasses,EnclosingMethod,*Annotation*,RuntimeVisibleAnnotations,RuntimeVisibleParameterAnnotations

# --- Native / JNI methods across all classes ---
-keepclasseswithmembernames,includedescriptorclasses class * {
    native <methods>;
}

# --- FGAA JNI bridges (called from Rust and calling into Rust) ---
-keep class io.github.heptagon196.fgaa.NativeFgaBridge { *; }
-keep class io.github.heptagon196.fgaa.NativeFrameBridge { *; }

# --- AndroidX JavaScriptEngine (V8 sandbox) & Headless Pi Runtime ---
-keep class androidx.javascriptengine.** { *; }
-keep class org.chromium.android_webview.js_sandbox.** { *; }
-dontwarn org.chromium.android_webview.js_sandbox.**
-keep class io.github.heptagon196.fgaa.HeadlessPiSandbox { *; }
-keep class io.github.heptagon196.fgaa.HeadlessPiSandbox$** { *; }
-keep class io.github.heptagon196.fgaa.BackgroundPiRecoveryManager { *; }
-keep class io.github.heptagon196.fgaa.BackgroundPiRecoveryManager$** { *; }

# --- Tauri Android runtime, plugins, commands, and reflected invoke args ---
-keep class app.tauri.** { *; }
-keep @app.tauri.annotation.TauriPlugin class * { *; }
-keep @app.tauri.annotation.InvokeArg class * { *; }
-keepclassmembers class * {
    @app.tauri.annotation.Command <methods>;
}
-keep class io.github.heptagon196.fgaa.*Plugin { *; }
-keep class io.github.heptagon196.fgaa.*Plugin$** { *; }
-keep class io.github.heptagon196.fgaa.LocalGestureArgs { *; }
-keep class io.github.heptagon196.fgaa.LocalTouchArgs { *; }
-keep class io.github.heptagon196.fgaa.NativeStartGameArgs { *; }
-keep class io.github.heptagon196.fgaa.MainActivity { *; }
-keepnames class io.github.heptagon196.fgaa.overlay.OverlayDialog

# --- Shizuku UserService & AIDL binders (instantiated via reflection) ---
-keep class io.github.heptagon196.fgaa.VirtualDisplayService { *; }
-keep class io.github.heptagon196.fgaa.IVirtualDisplayService** { *; }
-keep class io.github.heptagon196.fgaa.LocalShizukuService { *; }
-keep class io.github.heptagon196.fgaa.ILocalShizukuService** { *; }
-keep class io.github.heptagon196.fgaa.ILocalShizukuForegroundObserver** { *; }
-keep class io.github.heptagon196.fgaa.LocalShizukuSessionService { *; }
-keep class rikka.shizuku.** { *; }
-keep class moe.shizuku.** { *; }

# --- JNA native interface & callbacks (used by MaaRuntime / MaaActionDispatcher) ---
-keep class com.sun.jna.** { *; }
-keep class * implements com.sun.jna.Library { *; }
-keep class * implements com.sun.jna.Callback { *; }
-keep class * extends com.sun.jna.Structure { *; }
-keepclassmembers class * extends com.sun.jna.Structure {
    public <fields>;
}

# --- OpenCV Java/JNI bindings ---
-keep class org.opencv.** { *; }
-dontwarn org.opencv.R$styleable

# --- FGA / Host runtime & kotlinx.serialization ---
-keep class io.github.fgaa.** { *; }
-keep class io.github.fate_grand_automata.** { *; }

-keep,includedescriptorclasses class **$$serializer { *; }
-keepclassmembers class * {
    *** Companion;
}
-keepclasseswithmembers class * {
    kotlinx.serialization.KSerializer serializer(...);
}
-keep @kotlinx.serialization.Serializable class * { *; }

# --- Jackson / JSON reflection used by Tauri Android plugin invoke args ---
-keep class com.fasterxml.jackson.** { *; }
-dontwarn com.fasterxml.jackson.**

# --- Optional/hidden platform APIs accessed reflectively ---
-dontwarn java.awt.**
-dontwarn javax.swing.**
-dontwarn javax.imageio.**
-dontwarn sun.misc.**
-dontwarn org.slf4j.**
-dontwarn com.sun.jna.**
