package app.anysystem.phone

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.ColorStateList
import android.media.projection.MediaProjectionConfig
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.view.View
import android.widget.Button
import android.widget.EditText
import android.widget.Switch
import android.widget.TextView
import android.widget.Toast

class MainActivity : Activity() {

    companion object {
        private const val REQ_PROJECTION = 10
        private const val REQ_NOTIFICATIONS = 11
    }

    private lateinit var statusDot: View
    private lateinit var statusText: TextView
    private lateinit var idText: TextView
    private lateinit var passwordText: TextView
    private lateinit var activeCard: View
    private lateinit var activeTitle: TextView
    private lateinit var activeSub: TextView
    private lateinit var controlSwitch: Switch
    private lateinit var controlDot: View
    private lateinit var controlStatus: TextView
    private lateinit var controlHelp: TextView
    private lateinit var enableControlBtn: Button
    private lateinit var serverInput: EditText

    private val main = Handler(Looper.getMainLooper())
    private var requestDialog: AlertDialog? = null
    private var dialogSid: String? = null
    private var resumed = false
    private val ticker = object : Runnable {
        override fun run() {
            render()
            main.postDelayed(this, 1000)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)

        statusDot = findViewById(R.id.statusDot)
        statusText = findViewById(R.id.statusText)
        idText = findViewById(R.id.idText)
        passwordText = findViewById(R.id.passwordText)
        activeCard = findViewById(R.id.activeCard)
        activeTitle = findViewById(R.id.activeTitle)
        activeSub = findViewById(R.id.activeSub)
        controlSwitch = findViewById(R.id.controlSwitch)
        controlDot = findViewById(R.id.controlDot)
        controlStatus = findViewById(R.id.controlStatus)
        controlHelp = findViewById(R.id.controlHelp)
        enableControlBtn = findViewById(R.id.enableControlBtn)
        serverInput = findViewById(R.id.serverInput)

        // Respect the status/navigation bars (edge-to-edge on Android 15+).
        findViewById<View>(R.id.root).setOnApplyWindowInsetsListener { v, insets ->
            @Suppress("DEPRECATION")
            v.setPadding(0, insets.systemWindowInsetTop, 0, insets.systemWindowInsetBottom)
            insets
        }

        findViewById<Button>(R.id.newPasswordBtn).setOnClickListener {
            HostService.instance?.newPasswordNow()
            toast(this, "New password created. The old one no longer works.")
        }
        findViewById<Button>(R.id.inviteBtn).setOnClickListener { copyInvite() }
        findViewById<Button>(R.id.connectRemoteBtn).setOnClickListener { connectToRemote() }
        findViewById<Button>(R.id.endBtn).setOnClickListener { HostService.instance?.endSession("Session ended.", notify = true) }
        controlSwitch.setOnCheckedChangeListener { _, checked ->
            val s = HostService.instance ?: return@setOnCheckedChangeListener
            if (s.controlAllowed != checked) s.setControlAllowed(checked)
        }
        enableControlBtn.setOnClickListener {
            startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS))
        }
        serverInput.setText(Prefs.server(this))
        findViewById<Button>(R.id.saveServerBtn).setOnClickListener {
            val url = normalizeServerUrl(serverInput.text.toString())
            if (url == null) {
                toast(this, "Enter a server address, e.g. anysystem.onrender.com")
                return@setOnClickListener
            }
            if (HostService.instance?.session != null) {
                toast(this, "End the current session first.")
                return@setOnClickListener
            }
            Prefs.setServer(this, url)
            serverInput.setText(url)
            HostService.instance?.reconnect()
        }

        if (Build.VERSION.SDK_INT >= 33 &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), REQ_NOTIFICATIONS)
        }
        startHostService()
    }

    private fun startHostService() {
        if (HostService.instance != null) return
        val i = Intent(this, HostService::class.java).setAction(HostService.ACTION_START)
        startForegroundService(i)
    }

    override fun onResume() {
        super.onResume()
        resumed = true
        startHostService()
        HostService.listener = { render() }
        main.post(ticker)
    }

    override fun onPause() {
        resumed = false
        HostService.listener = null
        main.removeCallbacks(ticker)
        super.onPause()
    }

    private fun color(id: Int) = getColor(id)

    private fun render() {
        val s = HostService.instance
        val state = s?.serverState ?: "connecting"
        statusDot.backgroundTintList = ColorStateList.valueOf(
            color(
                when (state) {
                    "ready" -> R.color.ok
                    "offline", "replaced" -> R.color.bad
                    else -> R.color.wait
                },
            ),
        )
        statusText.text = when (state) {
            "ready" -> "Ready for connections"
            "offline" -> "Server unreachable, retrying…"
            "replaced" -> "This ID is in use on another copy of the app"
            else -> "Connecting to server…"
        }
        idText.text = formatId(s?.hostId)
        passwordText.text = s?.password ?: "········"

        val session = s?.session
        activeCard.visibility = if (session != null) View.VISIBLE else View.GONE
        if (session != null) {
            activeTitle.text = "Sharing your screen with ${session.name}"
            val secs = (System.currentTimeMillis() - session.startedAt) / 1000
            val state2 = when (session.rtcState) {
                "connected" -> "connected"
                "reconnecting" -> "reconnecting…"
                else -> "connecting…"
            }
            activeSub.text = "%d:%02d · %s".format(secs / 60, secs % 60, state2)
            if (controlSwitch.isChecked != s.controlAllowed) controlSwitch.isChecked = s.controlAllowed
        }

        val controlOn = ControlService.instance != null
        controlDot.backgroundTintList = ColorStateList.valueOf(color(if (controlOn) R.color.ok else R.color.bad))
        controlStatus.text = if (controlOn) "Remote control is on" else "Remote control is off (view only)"
        controlHelp.visibility = if (controlOn) View.GONE else View.VISIBLE
        enableControlBtn.text = if (controlOn) "Accessibility settings" else "Turn on remote control"

        // Incoming request
        val p = s?.pending
        if (p != null && resumed && dialogSid != p.sid) {
            showRequestDialog(p)
        } else if (p == null && requestDialog != null) {
            requestDialog?.dismiss()
            requestDialog = null
            dialogSid = null
        }
    }

    private fun showRequestDialog(p: Pending) {
        requestDialog?.dismiss()
        dialogSid = p.sid
        val control = ControlService.instance != null
        requestDialog = AlertDialog.Builder(this)
            .setTitle("${p.name} wants to connect")
            .setMessage(
                if (control) {
                    "If you accept, they will see your screen and can tap and type on this phone. You can end the session at any time.\n\nOn the next screen, choose to share the entire screen."
                } else {
                    "If you accept, they will see your screen (view only).\n\nOn the next screen, choose to share the entire screen."
                },
            )
            .setCancelable(false)
            .setPositiveButton("Accept") { _, _ -> askScreenCapture() }
            .setNegativeButton("Decline") { _, _ ->
                HostService.instance?.declinePending()
                dialogSid = null
            }
            .show()
    }

    private fun askScreenCapture() {
        val mpm = getSystemService(MediaProjectionManager::class.java)
        val intent = if (Build.VERSION.SDK_INT >= 34) {
            // Ask for the whole screen directly (no single-app option).
            mpm.createScreenCaptureIntent(MediaProjectionConfig.createConfigForDefaultDisplay())
        } else {
            mpm.createScreenCaptureIntent()
        }
        @Suppress("DEPRECATION")
        startActivityForResult(intent, REQ_PROJECTION)
    }

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        @Suppress("DEPRECATION")
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode != REQ_PROJECTION) return
        val service = HostService.instance ?: return
        if (resultCode == RESULT_OK && data != null) {
            service.acceptWithProjection(data)
        } else {
            service.declinePending()
            toast(this, "Screen sharing was not allowed, so the request was declined.")
        }
        dialogSid = null
        render()
    }

    /** "Control another device": opens the viewer for the entered ID. */
    private fun connectToRemote() {
        val idInput = findViewById<EditText>(R.id.remoteIdInput)
        val passInput = findViewById<EditText>(R.id.remotePasswordInput)
        val id = idInput.text.toString().filter { it.isDigit() }
        val password = passInput.text.toString().trim()
        when {
            id.length != 9 -> return toast(this, "IDs have 9 digits.")
            id == HostService.instance?.hostId -> return toast(this, "That's this phone's own ID. Enter the other device's ID.")
            password.isEmpty() -> return toast(this, "Enter the password.")
        }
        passInput.setText("")
        startActivity(
            Intent(this, ViewerActivity::class.java)
                .putExtra(ViewerActivity.EXTRA_ID, id)
                .putExtra(ViewerActivity.EXTRA_PASSWORD, password),
        )
    }

    private fun copyInvite() {
        val s = HostService.instance ?: return
        val id = s.hostId ?: return
        val web = Prefs.server(this).replaceFirst("wss://", "https://").replaceFirst("ws://", "http://").removeSuffix("/ws")
        val text = "Connect to my phone with AnySystem.\nID: ${formatId(id)}\nPassword: ${s.password}\n$web/#id=$id"
        getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText("AnySystem invite", text))
        if (Build.VERSION.SDK_INT < 33) toast(this, "Copied. Send it only to someone you trust.")
    }
}

fun toast(ctx: android.content.Context, text: String) {
    Toast.makeText(ctx, text, Toast.LENGTH_LONG).show()
}
