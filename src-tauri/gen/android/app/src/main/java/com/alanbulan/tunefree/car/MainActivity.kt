package com.alanbulan.tunefree.car

import android.os.Bundle
import android.view.View
import android.webkit.WebView
import androidx.activity.enableEdgeToEdge
import androidx.appcompat.app.AlertDialog
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.WebViewCompat

// Keep the minimum in sync with the Android build target in vite.config.ts.
private const val MIN_WEBVIEW_VERSION = 83

class MainActivity : TauriActivity() {
  override val handleBackNavigation = true

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    val version = WebViewCompat.getCurrentWebViewPackage(this)?.versionName ?: return
    val major = version.substringBefore('.').toIntOrNull() ?: return
    if (major >= MIN_WEBVIEW_VERSION) return

    AlertDialog.Builder(this)
      .setTitle(R.string.webview_update_title)
      .setMessage(getString(R.string.webview_update_message, major, MIN_WEBVIEW_VERSION))
      .setPositiveButton(android.R.string.ok, null)
      .setOnDismissListener { finish() }
      .show()
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    val content = findViewById<View>(android.R.id.content)
    ViewCompat.setOnApplyWindowInsetsListener(content) { view, insets ->
      val safeArea = insets.getInsets(
        WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or
          WindowInsetsCompat.Type.ime()
      )
      view.setPadding(safeArea.left, safeArea.top, safeArea.right, safeArea.bottom)
      WindowInsetsCompat.CONSUMED
    }
  }
}
