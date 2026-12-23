pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}

dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        mavenCentral()
        // sherpa-onnx has no Maven Central or JitPack AAR; third_party/fetch-sherpa.sh fills this folder.
        maven {
            url = uri("third_party/m2")
            content { includeGroup("com.k2fsa.sherpa") }
        }
    }
}

rootProject.name = "peersflow-mobile"

include(":app", ":wire", ":net", ":data", ":voice", ":ui-main", ":ui-aux", ":services", ":live", ":wake")
