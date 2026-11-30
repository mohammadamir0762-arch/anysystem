package app.anysystem.phone

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.view.View
import android.view.ViewGroup
import android.view.WindowInsetsController
import android.widget.FrameLayout
import android.webkit.JavascriptInterface
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import org.json.JSONObject

/**
 * "Control another device": shows the AnySystem web viewer (from the server
 * this app uses) in a WebView and connects it to the given ID. The web page
 * already handles touch control, the on-screen keyboard and the relay.
 */
class ViewerActivity : Activity() {

    companion object {
        const val EXTRA_ID = "id"
        const val EXTRA_PASSWORD = "password"
    }

    private var web: WebView? = null
    private lateinit var origin: String

    /** What to connect to; handed to the page once, then forgotten. */
    @Volatile private var launch: String? = null

    /** The only thing the page can call: read the connection details once. */
    inner class Bridge {
        @JavascriptInterface
        fun launch(): String? {
            val l = launch
            launch = null
            return l
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val id = intent.getStringExtra(EXTRA_ID).orEmpty()
        val password = intent.getStringExtra(EXTRA_PASSWORD).orEmpty()
        intent.removeExtra(EXTRA_PASSWORD)
        if (!Regex("\\d{9}").matches(id) || password.isEmpty()) {
            finish()
            return
        }
        val server = Prefs.server(this)
        origin = server.replaceFirst("wss://", "https://").replaceFirst("ws://", "http://").removeSuffix("/ws").removeSuffix("/")
        if (savedInstanceState == null) {
            launch = JSONObject().put("id", id).put("password", password).put("server", server).toString()
        }

        val w = WebView(this)
        web = w
        w.setBackgroundColor(Color.BLACK)
        w.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            mediaPlaybackRequiresUserGesture = false // the remote screen is a live video
        }
        w.addJavascriptInterface(Bridge(), "AnySystemAndroid")
        w.webChromeClient = WebChromeClient()
        w.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val u = request.url
                if ("${u.scheme}://${u.authority}" == Uri.parse(origin).let { "${it.scheme}://${it.authority}" }) return false
                // Anything else opens in the normal browser, never inside this WebView.
                runCatching { startActivity(Intent(Intent.ACTION_VIEW, u)) }
                return true
            }
        }
        // Keep clear of the status and navigation bars (a WebView ignores its
        // own padding, so pad a container around it).
        val root = FrameLayout(this)
        root.setBackgroundColor(Color.BLACK)
        root.addView(w, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        root.setOnApplyWindowInsetsListener { v, insets ->
            @Suppress("DEPRECATION")
            v.setPadding(insets.systemWindowInsetLeft, insets.systemWindowInsetTop, insets.systemWindowInsetRight, insets.systemWindowInsetBottom)
            insets
        }
        setContentView(root)
        // Light status/navigation bar icons on the black background.
        if (Build.VERSION.SDK_INT >= 30) {
            window.insetsController?.setSystemBarsAppearance(
                0,
                WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS or WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS,
            )
        } else {
            @Suppress("DEPRECATION")
            window.decorView.systemUiVisibility = window.decorView.systemUiVisibility and
                (View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR or View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR).inv()
        }
        w.loadUrl("$origin/?app=android")
    }

    /** Back = disconnect (so the other side knows right away), then close. */
    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        val w = web ?: return finish()
        w.evaluateJavascript(
            "(function(){var s=document.getElementById('session'),b=document.getElementById('disconnect-btn');" +
                "if(s&&!s.hidden&&b){b.click();return 'bye'}return ''})()",
        ) { result ->
            if (result.contains("bye")) w.postDelayed({ finish() }, 400) else finish()
        }
    }

    override fun onDestroy() {
        web?.apply {
            loadUrl("about:blank") // unload the page: closes the connection
            visibility = View.GONE
            destroy()
        }
        web = null
        super.onDestroy()
    }
}
