# Add project specific ProGuard rules here.
# You can control the set of applied configuration files using the
# proguardFiles setting in build.gradle.
#
# For more details, see
#   http://developer.android.com/guide/developing/tools/proguard.html

# If your project uses WebView with JS, uncomment the following
# and specify the fully qualified class name to the JavaScript interface
# class:
#-keepclassmembers class fqcn.of.javascript.interface.for.webview {
#   public *;
#}

# Uncomment this to preserve the line number information for
# debugging stack traces.
#-keepattributes SourceFile,LineNumberTable

# If you keep the line number information, uncomment this to
# hide the original source file name.
#-renamesourcefileattribute SourceFile

# Rust calls this object by JNI class/method name; JNA resolves C entry points
# from interface method names. Keep both boundaries intact in release builds.
-keep class io.github.heptagon196.fgaa.NativeFgaBridge { *; }
-keep interface io.github.fgaa.host.** extends com.sun.jna.Library { *; }
-keep interface io.github.fgaa.host.** extends com.sun.jna.Callback { *; }
-keep class io.github.heptagon196.fgaa.VirtualDisplayService { *; }
-keep class io.github.heptagon196.fgaa.IVirtualDisplayService$Stub { *; }
