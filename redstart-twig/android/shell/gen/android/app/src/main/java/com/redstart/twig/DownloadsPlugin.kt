package com.redstart.twig

import android.app.Activity
import android.content.ContentValues
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.util.Base64
import android.widget.Toast
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.File

@InvokeArg
class SaveArgs {
  lateinit var name: String
  lateinit var mime: String
  lateinit var data: String
}

/**
 * Saving a download to the phone's Downloads. Android's WebView drops an
 * `<a download>` click (no file, no error), so the chat-ui hands the bytes to
 * the shell instead (bridge.rs `files:save`, which has already cleaned the
 * name and checked the type). Rust calls this (src/android.rs); the page
 * never reaches it directly.
 *
 * Android 10+ (API 29): through MediaStore into the shared Downloads folder,
 * which needs no storage permission; Android renames on a clash ("x (1).zip").
 * Older: Downloads in the app's own external folder (shared Downloads needs
 * WRITE_EXTERNAL_STORAGE there, which this app does not ask for).
 * A short toast says where it went, as a browser's download bar would.
 */
@TauriPlugin
class DownloadsPlugin(private val activity: Activity) : Plugin(activity) {
  @Command
  fun save(invoke: Invoke) {
    val args = invoke.parseArgs(SaveArgs::class.java)
    // Off the main thread: decoding and writing a large file would freeze the UI.
    Thread {
      try {
        val bytes = Base64.decode(args.data, Base64.DEFAULT)
        val saved = if (Build.VERSION.SDK_INT >= 29) toMediaStore(args, bytes) else toAppFolder(args, bytes)
        activity.runOnUiThread { Toast.makeText(activity, "Saved to Downloads: $saved", Toast.LENGTH_SHORT).show() }
        val r = JSObject()
        r.put("name", saved)
        invoke.resolve(r)
      } catch (ex: Throwable) {
        // OutOfMemoryError included: a file too big for the heap fails the save, not the app.
        invoke.reject("Could not save ${args.name}: ${ex.message ?: ex.javaClass.simpleName}")
      }
    }.start()
  }

  private fun toMediaStore(args: SaveArgs, bytes: ByteArray): String {
    val resolver = activity.contentResolver
    val values = ContentValues().apply {
      put(MediaStore.Downloads.DISPLAY_NAME, args.name)
      put(MediaStore.Downloads.MIME_TYPE, args.mime)
      put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
      put(MediaStore.Downloads.IS_PENDING, 1)
    }
    val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
      ?: throw IllegalStateException("Downloads refused the file")
    try {
      resolver.openOutputStream(uri)?.use { it.write(bytes) } ?: throw IllegalStateException("Downloads gave no stream")
      resolver.update(uri, ContentValues().apply { put(MediaStore.Downloads.IS_PENDING, 0) }, null, null)
    } catch (ex: Throwable) {
      resolver.delete(uri, null, null)
      throw ex
    }
    resolver.query(uri, arrayOf(MediaStore.Downloads.DISPLAY_NAME), null, null, null)?.use { c ->
      if (c.moveToFirst()) return c.getString(0)
    }
    return args.name
  }

  private fun toAppFolder(args: SaveArgs, bytes: ByteArray): String {
    val dir = activity.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS) ?: activity.filesDir
    dir.mkdirs()
    val dot = args.name.lastIndexOf('.').takeIf { it > 0 } ?: args.name.length
    var file = File(dir, args.name)
    var n = 1
    while (file.exists()) {
      file = File(dir, "${args.name.substring(0, dot)} ($n)${args.name.substring(dot)}")
      n++
    }
    file.writeBytes(bytes)
    return file.name
  }
}
