package com.redstart.twig

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import app.tauri.annotation.Command
import app.tauri.annotation.Permission
import app.tauri.annotation.PermissionCallback
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin

private const val ALIAS = "localNetwork"

/**
 * Android 17's local network permission (ACCESS_LOCAL_NETWORK, a runtime
 * permission for apps targeting API 37). Without it nothing on the LAN answers
 * the app: Rust's beacon probes time out and the WebView's requests fail,
 * the https name included, since it resolves to a LAN address (spike,
 * 2026-12-03). The shell calls these from Rust (src/android.rs); the page
 * never reaches this plugin directly.
 *
 * Below API 37 the permission does not exist and LAN access is not gated, so
 * every state reads "granted" there.
 *
 * States are Tauri's: "granted", "prompt" (never asked), "prompt-with-rationale"
 * (denied once, may ask again), "denied" (don't ask again: only Settings can
 * change it). Tauri remembers the last answer, which is how "prompt" means
 * never asked.
 */
@TauriPlugin(permissions = [Permission(strings = ["android.permission.ACCESS_LOCAL_NETWORK"], alias = ALIAS)])
class LocalNetworkPlugin(private val activity: Activity) : Plugin(activity) {
  private fun state(): String =
    if (Build.VERSION.SDK_INT < 37) "granted" else getPermissionState(ALIAS)?.toString() ?: "prompt"

  private fun answer(invoke: Invoke) {
    val r = JSObject()
    r.put("state", state())
    invoke.resolve(r)
  }

  @Command
  fun localNetworkState(invoke: Invoke) = answer(invoke)

  /** Shows Android's dialog unless already granted; resolves with the state after. */
  @Command
  fun requestLocalNetwork(invoke: Invoke) {
    if (state() == "granted") answer(invoke) else requestPermissionForAlias(ALIAS, invoke, "localNetworkAnswered")
  }

  @PermissionCallback
  fun localNetworkAnswered(invoke: Invoke) = answer(invoke)

  /** This app's page in Android Settings, for a "don't ask again" denial. */
  @Command
  fun openAppSettings(invoke: Invoke) {
    try {
      val intent = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", activity.packageName, null))
      intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      activity.startActivity(intent)
      invoke.resolve()
    } catch (ex: Exception) {
      invoke.reject(ex.message)
    }
  }
}
