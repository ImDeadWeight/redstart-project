package com.redstart.twig

import android.graphics.Color
import android.os.Bundle
import android.view.View
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    // Light bar icons on transparent bars: Redstart is dark-only.
    enableEdgeToEdge(SystemBarStyle.dark(Color.TRANSPARENT), SystemBarStyle.dark(Color.TRANSPARENT))
    super.onCreate(savedInstanceState)
    keepPageClearOfSystemBars()
  }

  /**
   * Android 15+ draws every app under the status and navigation bars, and the
   * chat-ui has no safe-area padding (it never needed any in a browser), so its
   * top-left sidebar button sat under the status bar where it could not be
   * tapped. Instead of teaching every screen of the chat-ui about insets, the
   * WebView's container is padded clear of the bars and the page lays out
   * exactly as it does in a browser. The bars show this background (the
   * chat-ui's own, oklch(0.12 0 0)).
   *
   * The keyboard is NOT padded for: the WebView still receives the IME inset
   * and shrinks its visual viewport, which the chat-ui follows
   * (trackVisualViewport). While the keyboard is up the bottom padding is
   * dropped, so the navigation bar's height is not counted twice.
   */
  private fun keepPageClearOfSystemBars() {
    val content = findViewById<View>(android.R.id.content)
    content.setBackgroundColor(Color.rgb(6, 6, 6))
    ViewCompat.setOnApplyWindowInsetsListener(content) { v, insets ->
      val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
      val keyboardUp = insets.isVisible(WindowInsetsCompat.Type.ime())
      v.setPadding(bars.left, bars.top, bars.right, if (keyboardUp) 0 else bars.bottom)
      insets
    }
  }
}
