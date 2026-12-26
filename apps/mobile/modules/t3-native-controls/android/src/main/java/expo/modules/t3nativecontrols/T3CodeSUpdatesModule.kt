package expo.modules.t3nativecontrols

import android.content.Context
import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.io.ByteArrayOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.concurrent.atomic.AtomicBoolean
import java.util.zip.ZipFile
import org.json.JSONObject

class T3CodeSUpdatesModule : Module() {
  private val downloading = AtomicBoolean(false)
  private fun context() = appContext.reactContext ?: error("The app is not active.")
  private fun directory() = File(context().cacheDir, "t3s-updates").apply { mkdirs() }
  private fun prefs() = context().getSharedPreferences("t3s-updates", Context.MODE_PRIVATE)
  private fun nativeAbi() = when (System.getProperty("os.arch")) {
    "aarch64", "arm64" -> "arm64-v8a"
    "x86_64", "amd64" -> "x86_64"
    "i686", "x86" -> "x86"
    else -> Build.SUPPORTED_ABIS.first()
  }

  override fun definition() = ModuleDefinition {
    Name("T3CodeSUpdates")
    Events("downloadProgress")

    Function("configuration") {
      val installed = installedPackage()
      mapOf("versionCode" to version(installed), "versionName" to installed.versionName,
        "sdk" to Build.VERSION.SDK_INT, "abis" to listOf(nativeAbi()),
        "source" to prefs().getString("source", ""))
    }
    AsyncFunction("setSource") { source: String ->
      requireHttps(source)
      check(!downloading.get()) { "An update is downloading." }
      check(prefs().edit().putString("source", source).commit()) { "Could not save update source." }
    }
    AsyncFunction("readManifest") { source: String ->
      val connection = connect(source)
      try {
        connection.inputStream.use { input ->
          val output = ByteArrayOutputStream()
          val buffer = ByteArray(8192)
          while (true) {
            val count = input.read(buffer)
            if (count == -1) break
            require(output.size() + count <= 131072) { "Update manifest is too large." }
            output.write(buffer, 0, count)
          }
          output.toString("UTF-8")
        }
      } finally { connection.disconnect() }
    }
    AsyncFunction("download") { url: String, size: Double, sha256: String, versionCode: Double ->
      check(downloading.compareAndSet(false, true)) { "An update is already downloading." }
      try {
        require(size > 0 && size <= 512L * 1024 * 1024 && size == size.toLong().toDouble())
        require(versionCode > 0 && versionCode <= Int.MAX_VALUE && versionCode == versionCode.toLong().toDouble())
        require(sha256.matches(Regex("[a-fA-F0-9]{64}"))) { "Invalid APK checksum." }
        val dir = directory()
        val target = File(dir, "update.apk")
        val partial = File(dir, "update.part")
        val metadata = JSONObject().put("size", size.toLong()).put("sha256", sha256).put("versionCode", versionCode.toLong())
        File(dir, "ready.json").delete()
        target.delete()
        partial.delete()
        require(dir.usableSpace > size.toLong() + 32L * 1024 * 1024) { "Not enough space to download the update." }
        val connection = connect(url)
        try {
          connection.inputStream.use { input -> partial.outputStream().use { output ->
            val buffer = ByteArray(128 * 1024)
            var received = 0L
            var lastPercent = -1
            while (true) {
              val count = input.read(buffer)
              if (count == -1) break
              received += count
              require(received <= size.toLong()) { "APK size does not match the update manifest." }
              output.write(buffer, 0, count)
              val percent = (received * 100 / size.toLong()).toInt()
              if (percent != lastPercent) {
                lastPercent = percent
                sendEvent("downloadProgress", mapOf("percent" to percent))
              }
            }
          } }
          verify(partial, metadata)
          check(partial.renameTo(target)) { "Could not save the downloaded update." }
          File(dir, "ready.json").writeText(metadata.toString())
        } finally {
          connection.disconnect()
          partial.delete()
        }
      } finally { downloading.set(false) }
    }
    AsyncFunction("verifyReady") {
      verify(File(directory(), "update.apk"), JSONObject(File(directory(), "ready.json").readText()))
    }
    AsyncFunction("install") {
      check(!downloading.get()) { "An update is downloading." }
      val activity = appContext.currentActivity ?: error("The app is not active.")
      val file = File(directory(), "update.apk")
      check(file.isFile && File(directory(), "ready.json").isFile) { "Download the update first." }
      if (Build.VERSION.SDK_INT >= 26 && !activity.packageManager.canRequestPackageInstalls()) {
        activity.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${activity.packageName}")))
        "permission"
      } else {
        val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.t3s.updates", file)
        activity.startActivity(Intent(Intent.ACTION_VIEW).apply {
          setDataAndType(uri, "application/vnd.android.package-archive")
          addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        })
        "installer"
      }
    }.runOnQueue(Queues.MAIN)
  }

  @Suppress("DEPRECATION")
  private fun installedPackage(): PackageInfo = context().packageManager.getPackageInfo(context().packageName, signingFlags())
  private fun signingFlags() = if (Build.VERSION.SDK_INT >= 28) PackageManager.GET_SIGNING_CERTIFICATES else PackageManager.GET_SIGNATURES
  @Suppress("DEPRECATION")
  private fun version(info: PackageInfo) = if (Build.VERSION.SDK_INT >= 28) info.longVersionCode else info.versionCode.toLong()
  @Suppress("DEPRECATION")
  private fun signers(info: PackageInfo): Set<String> =
    (if (Build.VERSION.SDK_INT >= 28) info.signingInfo?.apkContentsSigners else info.signatures)
      ?.map { digest(it.toByteArray()) }?.toSet() ?: emptySet()

  @Suppress("DEPRECATION")
  private fun verify(file: File, metadata: JSONObject) {
    require(file.isFile && file.length() == metadata.getLong("size")) { "APK size does not match the update manifest." }
    val hash = MessageDigest.getInstance("SHA-256")
    file.inputStream().use { input ->
      val buffer = ByteArray(128 * 1024)
      while (true) {
        val count = input.read(buffer)
        if (count == -1) break
        hash.update(buffer, 0, count)
      }
    }
    require(hex(hash.digest()).equals(metadata.getString("sha256"), true)) { "APK checksum verification failed. Download it again." }
    val candidate = context().packageManager.getPackageArchiveInfo(file.absolutePath, signingFlags())
      ?: error("The update is not a valid APK.")
    val installed = installedPackage()
    require(candidate.packageName == "top.xinytech.t3codes.mobile" && candidate.packageName == installed.packageName) { "This APK is not T3 Code S." }
    require(version(candidate) == metadata.getLong("versionCode") && version(candidate) > version(installed)) { "The APK version does not match or is not newer." }
    require(candidate.versionName?.matches(Regex("\\d+\\.\\d+\\.\\d+-s\\.[1-9]\\d*")) == true) { "Invalid T3 Code S APK version." }
    val certificates = signers(candidate)
    require(certificates.isNotEmpty() && certificates == signers(installed)) { "The APK signing certificate does not match the installed app." }
    ZipFile(file).use { zip ->
      require(zip.entries().asSequence().any { it.name.startsWith("lib/${nativeAbi()}/") && it.name.endsWith(".so") }) { "This APK does not support the installed app architecture." }
    }
    if (Build.VERSION.SDK_INT >= 24) require((candidate.applicationInfo?.minSdkVersion ?: 1000) <= Build.VERSION.SDK_INT) { "This APK requires a newer Android version." }
  }

  private fun requireHttps(source: String): URL {
    val url = URL(source)
    require(url.protocol == "https" && url.host.isNotBlank() && url.userInfo == null && url.ref == null) { "Updates require HTTPS URLs without credentials or fragments." }
    return url
  }
  private fun connect(source: String): HttpURLConnection {
    var url = requireHttps(source)
    repeat(6) {
      val connection = (url.openConnection() as HttpURLConnection).apply {
        connectTimeout = 30000
        readTimeout = 60000
        instanceFollowRedirects = false
        setRequestProperty("Accept-Encoding", "identity")
        setRequestProperty("User-Agent", "T3-Code-S-Android")
      }
      try {
        val code = connection.responseCode
        if (code in listOf(301, 302, 303, 307, 308)) {
          val location = connection.getHeaderField("Location") ?: error("Missing update redirect.")
          url = requireHttps(URL(url, location).toString())
          connection.disconnect()
        } else {
          require(code == 200) { "Update server returned HTTP $code." }
          return connection
        }
      } catch (error: Exception) { connection.disconnect(); throw error }
    }
    error("Too many update redirects.")
  }
  private fun digest(bytes: ByteArray) = hex(MessageDigest.getInstance("SHA-256").digest(bytes))
  private fun hex(bytes: ByteArray) = bytes.joinToString("") { "%02x".format(it) }
}
