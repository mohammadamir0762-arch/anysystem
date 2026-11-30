plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// Release signing: set these env vars (CI reads them from GitHub secrets) to sign
// with a stable key so phones can update in place. Without them the build is
// signed with the machine's debug key.
val keystoreFile: String? = System.getenv("ANDROID_KEYSTORE_FILE")

android {
    namespace = "app.anysystem.phone"
    compileSdk = 35

    defaultConfig {
        applicationId = "app.anysystem.phone"
        minSdk = 26
        targetSdk = 35
        versionCode = 3
        versionName = "0.1.5"
        // 64-bit ARM only: every Android phone from the last ~8 years. Keeps the APK small.
        ndk { abiFilters += listOf("arm64-v8a") }
        buildConfigField("String", "DEFAULT_SERVER", "\"wss://anysystem.onrender.com/ws\"")
    }

    signingConfigs {
        create("release") {
            if (keystoreFile != null) {
                storeFile = file(keystoreFile)
                storePassword = System.getenv("ANDROID_KEYSTORE_PASSWORD")
                keyAlias = System.getenv("ANDROID_KEY_ALIAS") ?: "anysystem"
                keyPassword = System.getenv("ANDROID_KEY_PASSWORD") ?: System.getenv("ANDROID_KEYSTORE_PASSWORD")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            signingConfig = signingConfigs.getByName(if (keystoreFile != null) "release" else "debug")
        }
    }

    buildFeatures { buildConfig = true }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }

    packaging {
        // Store native libraries compressed inside the APK (much smaller download).
        jniLibs { useLegacyPackaging = true }
        resources {
            excludes += listOf(
                "META-INF/*.version", "META-INF/*.kotlin_module", "META-INF/LICENSE*", "META-INF/NOTICE*",
                "META-INF/com.android.tools/**", "META-INF/proguard/**", "kotlin/**", "**/*.kotlin_builtins",
                "DebugProbesKt.bin",
            )
        }
    }

    dependenciesInfo {
        includeInApk = false
        includeInBundle = false
    }
}

dependencies {
    implementation("io.github.webrtc-sdk:android:144.7559.15")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
}
