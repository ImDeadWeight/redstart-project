package com.redstart.twig

import android.app.Activity
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageInstaller
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.webkit.WebView
import android.widget.Toast
import androidx.core.content.ContextCompat
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL

@InvokeArg
class FetchArgs {
  lateinit var url: String
  var maxBytes: Long = 0
  lateinit var userAgent: String
}

@InvokeArg
class DownloadArgs {
  lateinit var url: String
  lateinit var path: String
  var maxBytes: Long = 0
  lateinit var userAgent: String
}

@InvokeArg
class InstallArgs {
  lateinit var path: String
}

/**
 * The updater's hands (src/update.rs decides everything): HTTP through the
 * system's own TLS and certificate store, and Android's package installer.
 * Rust calls this (src/android.rs); the page never reaches it directly.
 *
 * install() opens a PackageInstaller session for this app's own package and
 * asks for USER_ACTION_REQUIRED, so Android shows its confirmation every time:
 * nothing installs silently. When Android answers PENDING_USER_ACTION, its
 * confirmation screen is started. On success Android replaces the app and this
 * process ends; a cancel leaves the update ready in Settings; any other
 * failure is a toast.
 */
@TauriPlugin
class UpdatesPlugin(private val activity: Activity) : Plugin(activity) {
  private val action = "${activity.packageName}.UPDATE_INSTALL_STATUS"

  private val receiver = object : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
      when (val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)) {
        PackageInstaller.STATUS_PENDING_USER_ACTION -> {
          val confirm: Intent? = if (Build.VERSION.SDK_INT >= 33) {
            intent.getParcelableExtra(Intent.EXTRA_INTENT, Intent::class.java)
          } else {
            @Suppress("DEPRECATION") intent.getParcelableExtra(Intent.EXTRA_INTENT)
          }
          confirm?.let {
            it.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            activity.startActivity(it)
          }
        }
        PackageInstaller.STATUS_SUCCESS, PackageInstaller.STATUS_FAILURE_ABORTED -> {}
        else -> {
          val msg = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE) ?: "status $status"
          Toast.makeText(activity, "The update did not install: $msg", Toast.LENGTH_LONG).show()
        }
      }
    }
  }

  override fun load(webView: WebView) {
    super.load(webView)
    ContextCompat.registerReceiver(activity, receiver, IntentFilter(action), ContextCompat.RECEIVER_NOT_EXPORTED)
  }

  private fun open(url: String, userAgent: String): HttpURLConnection {
    val conn = URL(url).openConnection() as HttpURLConnection
    conn.connectTimeout = 15_000
    conn.readTimeout = 30_000
    conn.instanceFollowRedirects = true
    conn.setRequestProperty("User-Agent", userAgent)
    conn.setRequestProperty("Accept", "application/vnd.github+json, application/json, application/octet-stream")
    val code = conn.responseCode
    if (code !in 200..299) {
      conn.disconnect()
      throw IllegalStateException("$url answered $code")
    }
    return conn
  }

  @Command
  fun fetchText(invoke: Invoke) {
    val args = invoke.parseArgs(FetchArgs::class.java)
    Thread {
      try {
        val conn = open(args.url, args.userAgent)
        val text = try {
          conn.inputStream.use { input ->
            val out = java.io.ByteArrayOutputStream()
            val buf = ByteArray(16 * 1024)
            while (true) {
              val n = input.read(buf)
              if (n < 0) break
              out.write(buf, 0, n)
              if (out.size() > args.maxBytes) throw IllegalStateException("The answer from ${args.url} is too large")
            }
            out.toString("UTF-8")
          }
        } finally {
          conn.disconnect()
        }
        val r = JSObject()
        r.put("text", text)
        invoke.resolve(r)
      } catch (ex: Throwable) {
        invoke.reject(ex.message ?: ex.javaClass.simpleName)
      }
    }.start()
  }

  @Command
  fun download(invoke: Invoke) {
    val args = invoke.parseArgs(DownloadArgs::class.java)
    Thread {
      val dest = File(args.path)
      try {
        dest.parentFile?.mkdirs()
        val conn = open(args.url, args.userAgent)
        var total = 0L
        try {
          conn.inputStream.use { input ->
            FileOutputStream(dest).use { out ->
              val buf = ByteArray(64 * 1024)
              while (true) {
                val n = input.read(buf)
                if (n < 0) break
                total += n
                if (total > args.maxBytes) throw IllegalStateException("The update is larger than an APK should be")
                out.write(buf, 0, n)
              }
            }
          }
        } finally {
          conn.disconnect()
        }
        val r = JSObject()
        r.put("bytes", total)
        invoke.resolve(r)
      } catch (ex: Throwable) {
        dest.delete()
        invoke.reject(ex.message ?: ex.javaClass.simpleName)
      }
    }.start()
  }

  @Command
  fun canInstall(invoke: Invoke) {
    val allowed = Build.VERSION.SDK_INT < 26 || activity.packageManager.canRequestPackageInstalls()
    val r = JSObject()
    r.put("allowed", allowed)
    invoke.resolve(r)
  }

  /** The "Install unknown apps" switch for this app. */
  @Command
  fun openInstallSettings(invoke: Invoke) {
    try {
      val intent = if (Build.VERSION.SDK_INT >= 26) {
        Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${activity.packageName}"))
      } else {
        Intent(Settings.ACTION_SECURITY_SETTINGS)
      }
      activity.startActivity(intent)
      invoke.resolve()
    } catch (ex: Throwable) {
      invoke.reject(ex.message ?: ex.javaClass.simpleName)
    }
  }

  @Command
  fun install(invoke: Invoke) {
    val args = invoke.parseArgs(InstallArgs::class.java)
    Thread {
      try {
        val apk = File(args.path)
        val installer = activity.packageManager.packageInstaller
        // A session an earlier, unanswered Install left open.
        for (s in installer.mySessions) runCatching { installer.abandonSession(s.sessionId) }
        val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL)
        params.setAppPackageName(activity.packageName)
        params.setSize(apk.length())
        if (Build.VERSION.SDK_INT >= 31) {
          params.setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_REQUIRED)
        }
        val id = installer.createSession(params)
        installer.openSession(id).use { session ->
          session.openWrite("redstart-twig.apk", 0, apk.length()).use { out ->
            apk.inputStream().use { it.copyTo(out) }
            session.fsync(out)
          }
          // Explicit (this package) and mutable: the installer fills in the
          // status extras, and Android 14+ refuses a mutable implicit one.
          val intent = Intent(action).setPackage(activity.packageName)
          val flags = PendingIntent.FLAG_UPDATE_CURRENT or (if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0)
          val pending = PendingIntent.getBroadcast(activity, id, intent, flags)
          session.commit(pending.intentSender)
        }
        invoke.resolve()
      } catch (ex: Throwable) {
        invoke.reject("Could not start the install: ${ex.message ?: ex.javaClass.simpleName}")
      }
    }.start()
  }
}
