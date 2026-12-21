# VISCANER WP-08.3 Production R8 / ProGuard Rules
# Preserves Capacitor 7 native plugins, CameraX, ML Kit Document Scanner & Text Recognition,
# Google Play Integrity, ONNX Runtime, and crash deobfuscation metadata.

# Keep line numbers and source attributes for Play Console crash symbolication (mapping.txt)
-keepattributes SourceFile,LineNumberTable,*Annotation*,Signature,InnerClasses,EnclosingMethod
-renamesourcefileattribute SourceFile

# Capacitor 7 Bridge, Annotations & Plugin Reflection
-keep class com.getcapacitor.** { *; }
-keep @com.getcapacitor.annotation.CapacitorPlugin class * { *; }
-keepclassmembers class * extends com.getcapacitor.Plugin {
    @com.getcapacitor.PluginMethod public *;
}
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}

# VISCANER Application & Native Capacitor Plugins
-keep class com.viciramadhan.viscaner.MainActivity { *; }
-keep class com.viciramadhan.viscaner.ads.** { *; }
-keep class com.viciramadhan.viscaner.billing.** { *; }
-keep class com.viciramadhan.viscaner.camerax.** { *; }
-keep class com.viciramadhan.viscaner.integrity.** { *; }
-keep class com.viciramadhan.viscaner.ocr.** { *; }
-keep class com.viciramadhan.viscaner.picker.** { *; }
-keep class com.viciramadhan.viscaner.restoration.** { *; }
-keep class com.viciramadhan.viscaner.scanner.** { *; }
-keep class com.viciramadhan.viscaner.share.** { *; }

# CameraX & AndroidX Camera2 Interop
-keep class androidx.camera.** { *; }
-dontwarn androidx.camera.**

# Google ML Kit Document Scanner & Bundled Latin Text Recognition
-keep class com.google.mlkit.** { *; }
-keep class com.google.android.gms.vision.** { *; }
-keep class com.google.android.gms.tasks.** { *; }
-dontwarn com.google.mlkit.**
-dontwarn com.google.android.gms.**

# Google Play Integrity API
-keep class com.google.android.play.core.integrity.** { *; }
-dontwarn com.google.android.play.core.integrity.**

# Google Play Billing Library 7.x
-keep class com.android.billingclient.** { *; }
-dontwarn com.android.billingclient.**

# Google Mobile Ads (AdMob) & User Messaging Platform (UMP)
-keep class com.google.android.gms.ads.** { *; }
-keep class com.google.android.ump.** { *; }
-dontwarn com.google.android.ump.**

# ONNX Runtime Android JNI Native Bindings
-keep class ai.onnxruntime.** { *; }
-dontwarn ai.onnxruntime.**

# Kotlin Metadata & Coroutines Reflection Safety
-keep class kotlin.Metadata { *; }
-dontwarn kotlinx.coroutines.**
-dontwarn org.apache.cordova.**

# Guava Android optional compile-time annotations (safe for R8)
-dontwarn com.google.errorprone.annotations.**
-dontwarn com.google.j2objc.annotations.**
-dontwarn javax.annotation.**
-dontwarn org.checkerframework.**
-dontwarn org.codehaus.mojo.animal_sniffer.**

