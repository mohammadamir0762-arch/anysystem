package app.anysystem.phone

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.drawable.Icon
import android.hardware.display.DisplayManager
import android.media.projection.MediaProjection
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.util.Log
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONArray
import org.json.JSONObject
import org.webrtc.DataChannel
import org.webrtc.DefaultVideoDecoderFactory
import org.webrtc.DefaultVideoEncoderFactory
import org.webrtc.EglBase
import org.webrtc.IceCandidate
import org.webrtc.MediaConstraints
import org.webrtc.MediaStream
import org.webrtc.PeerConnection
import org.webrtc.PeerConnectionFactory
import org.webrtc.RtpParameters
import org.webrtc.RtpReceiver
import org.webrtc.RtpSender
import org.webrtc.ScreenCapturerAndroid
import org.webrtc.SdpObserver
import org.webrtc.SessionDescription
import org.webrtc.SurfaceTextureHelper
import org.webrtc.VideoSource
import java.nio.ByteBuffer
import java.util.concurrent.TimeUnit

/** A connection request. [iceServers]: fresh STUN/TURN settings for it (TURN passwords expire). */
data class Pending(val sid: String, val name: String, val iceServers: List<PeerConnection.IceServer> = emptyList())
data class Session(val sid: String, val name: String, val startedAt: Long, var rtcState: String = "connecting")

/**
 * Foreground service that:
 *  - keeps a WebSocket to the AnySystem server and registers this phone's ID,
 *  - checks the password of incoming requests and asks the user to accept,
 *  - streams the screen over WebRTC and forwards remote input to [ControlService].
 */
class HostService : Service() {

    companion object {
        const val ACTION_START = "app.anysystem.phone.START"
        const val ACTION_DECLINE = "app.anysystem.phone.DECLINE"
        const val ACTION_END = "app.anysystem.phone.END"
        const val ACTION_QUIT = "app.anysystem.phone.QUIT"
        private const val TAG = "AnySystem"
        private const val NOTIF_STATUS = 1
        private const val NOTIF_REQUEST = 2
        private const val CH_STATUS = "status"
        private const val CH_REQUEST = "requests"

        @Volatile
        var instance: HostService? = null

        /** Main-thread callback for the activity whenever visible state changes. */
        var listener: (() -> Unit)? = null
    }

    // ---- state shown in the UI (main thread only) ----
    var serverState = "connecting"
        private set
    var hostId: String? = null
        private set
    var password: String = newPassword()
        private set
    var pending: Pending? = null
        private set
    var session: Session? = null
        private set
    var controlAllowed = true
        private set

    private val main = Handler(Looper.getMainLooper())
    private val http = OkHttpClient.Builder().pingInterval(25, TimeUnit.SECONDS).build()
    private var ws: WebSocket? = null
    private var retry = 0
    private var stopped = false
    private var iceServers: List<PeerConnection.IceServer> = emptyList()

    // ---- WebRTC (main thread) ----
    private var egl: EglBase? = null
    private var factory: PeerConnectionFactory? = null
    private var pc: PeerConnection? = null
    private var dc: DataChannel? = null
    private var sender: RtpSender? = null
    private var capturer: ScreenCapturerAndroid? = null
    private var videoSource: VideoSource? = null
    private var textureHelper: SurfaceTextureHelper? = null
    private val queuedCandidates = mutableListOf<IceCandidate>()
    private var remoteDescriptionSet = false
    private var captureSize = Pair(0, 0)
    private var displayListener: DisplayManager.DisplayListener? = null
    private var wakeLock: PowerManager.WakeLock? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        instance = this
        createChannels()
        startForegroundCompat(media = false)
        connectSignal()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_DECLINE -> declinePending()
            ACTION_END -> endSession("Session ended.", notify = true)
            ACTION_QUIT -> quit()
        }
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        stopped = true
        endSession(null, notify = true)
        ws?.close(1000, null)
        ws = null
        factory?.dispose()
        factory = null
        egl?.release()
        egl = null
        instance = null
        listener?.invoke()
        super.onDestroy()
    }

    fun quit() {
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    private fun changed() {
        listener?.invoke()
        updateStatusNotification()
    }

    // ------------------------------------------------------------------------
    // Signaling
    // ------------------------------------------------------------------------

    private fun connectSignal() {
        if (stopped) return
        val url = Prefs.server(this)
        val request = try {
            Request.Builder().url(url).build()
        } catch (e: IllegalArgumentException) {
            serverState = "offline"
            changed()
            return
        }
        ws = http.newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                main.post { if (webSocket == ws) retry = 0 }
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                main.post {
                    if (webSocket != ws) return@post
                    try {
                        onSignal(JSONObject(text))
                    } catch (e: Exception) {
                        Log.w(TAG, "bad signal message", e)
                    }
                }
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                main.post { onSocketGone(webSocket) }
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                main.post { onSocketGone(webSocket) }
            }
        })
    }

    private fun onSocketGone(socket: WebSocket) {
        if (socket != ws) return
        ws = null
        if (serverState != "replaced") serverState = "offline"
        if (pending != null) {
            pending = null
            cancelRequestNotification()
        }
        changed()
        if (stopped || serverState == "replaced") return
        val delay = minOf(15000L, 1000L shl minOf(retry, 4))
        retry++
        main.postDelayed({ if (ws == null && !stopped) connectSignal() }, delay)
    }

    fun reconnect() {
        if (session != null) return
        ws?.close(1000, null)
        ws = null
        hostId = null
        serverState = "connecting"
        retry = 0
        changed()
        connectSignal()
    }

    private fun send(msg: JSONObject) {
        ws?.send(msg.toString())
    }

    private fun onSignal(msg: JSONObject) {
        when (msg.optString("type")) {
            "hello" -> {
                iceServers = parseIceServers(msg.optJSONArray("iceServers"))
                val reg = JSONObject().put("type", "host-register").put("token", Prefs.token(this))
                Prefs.hostId(this)?.let { reg.put("preferredId", it) }
                send(reg)
            }
            "host-registered" -> {
                hostId = msg.getString("id")
                Prefs.saveRegistration(this, hostId!!, msg.getString("token"))
                serverState = "ready"
                changed()
            }
            "replaced" -> {
                // Another copy of this app claimed the ID; stop competing for it.
                serverState = "replaced"
                ws?.close(1000, null)
                ws = null
                changed()
            }
            "connect-request" -> onConnectRequest(msg)
            "signal" -> {
                val s = session ?: return
                if (msg.optString("sid") != s.sid) return
                onRemoteSignal(msg.getJSONObject("data"))
            }
            "session-ended" -> {
                val sid = msg.optString("sid")
                if (pending?.sid == sid) {
                    pending = null
                    cancelRequestNotification()
                    changed()
                    return
                }
                val s = session ?: return
                if (s.sid != sid) return
                // If only their link to the server dropped, the direct connection may still be fine.
                if (msg.optString("reason") == "peer-disconnected" && s.rtcState == "connected") return
                endSession("The other side ended the session.", notify = false)
            }
        }
    }

    private fun parseIceServers(arr: JSONArray?): List<PeerConnection.IceServer> {
        if (arr == null) return emptyList()
        val out = mutableListOf<PeerConnection.IceServer>()
        for (i in 0 until arr.length()) {
            val o = arr.optJSONObject(i) ?: continue
            val urls = mutableListOf<String>()
            when (val u = o.opt("urls")) {
                is String -> urls.add(u)
                is JSONArray -> for (j in 0 until u.length()) urls.add(u.getString(j))
            }
            if (urls.isEmpty()) continue
            val b = PeerConnection.IceServer.builder(urls)
            if (o.has("username")) b.setUsername(o.optString("username"))
            if (o.has("credential")) b.setPassword(o.optString("credential"))
            out.add(b.createIceServer())
        }
        return out
    }

    private fun respond(sid: String, accepted: Boolean, reason: String?) {
        val m = JSONObject().put("type", "connect-response").put("sid", sid).put("accepted", accepted)
        if (reason != null) m.put("reason", reason)
        send(m)
    }

    private fun onConnectRequest(msg: JSONObject) {
        val sid = msg.getString("sid")
        if (msg.optString("password") != password) {
            respond(sid, false, "bad-password")
            return
        }
        if (session != null || pending != null) {
            respond(sid, false, "busy")
            return
        }
        val p = Pending(
            sid,
            msg.optString("name", "Someone").ifBlank { "Someone" },
            parseIceServers(msg.optJSONArray("iceServers")),
        )
        pending = p
        showRequestNotification(p)
        changed()
    }

    fun declinePending() {
        val p = pending ?: return
        pending = null
        cancelRequestNotification()
        respond(p.sid, false, "declined")
        changed()
    }

    fun newPasswordNow() {
        password = newPassword()
        changed()
    }

    // ------------------------------------------------------------------------
    // Session
    // ------------------------------------------------------------------------

    /** Called by the activity after the user accepted and Android granted screen capture. */
    fun acceptWithProjection(projectionData: Intent) {
        val p = pending ?: return
        pending = null
        cancelRequestNotification()
        try {
            startForegroundCompat(media = true)
        } catch (e: Exception) {
            Log.e(TAG, "could not start screen-capture service", e)
            respond(p.sid, false, "unavailable")
            changed()
            return
        }
        respond(p.sid, true, null)
        try {
            startSession(p, projectionData)
        } catch (e: Exception) {
            Log.e(TAG, "could not start session", e)
            endSession("Could not start screen sharing.", notify = true)
        }
    }

    private fun ensureFactory(): PeerConnectionFactory {
        factory?.let { return it }
        PeerConnectionFactory.initialize(
            PeerConnectionFactory.InitializationOptions.builder(applicationContext).createInitializationOptions(),
        )
        val e = EglBase.create()
        egl = e
        val f = PeerConnectionFactory.builder()
            .setVideoEncoderFactory(DefaultVideoEncoderFactory(e.eglBaseContext, true, true))
            .setVideoDecoderFactory(DefaultVideoDecoderFactory(e.eglBaseContext))
            .createPeerConnectionFactory()
        factory = f
        return f
    }

    private fun computeCaptureSize(): Pair<Int, Int> {
        val real = realScreenSize(this)
        val scale = minOf(1.0, 1280.0 / maxOf(real.x, real.y))
        fun align(v: Double) = maxOf(16, (v / 16).toInt() * 16)
        return Pair(align(real.x * scale), align(real.y * scale))
    }

    private fun startSession(p: Pending, projectionData: Intent) {
        val f = ensureFactory()
        val s = Session(p.sid, p.name, System.currentTimeMillis())
        session = s
        controlAllowed = true
        queuedCandidates.clear()
        remoteDescriptionSet = false

        val cap = ScreenCapturerAndroid(projectionData, object : MediaProjection.Callback() {
            override fun onStop() {
                main.post { if (session === s) endSession("Screen sharing stopped.", notify = true) }
            }
        })
        val helper = SurfaceTextureHelper.create("ScreenCapture", egl!!.eglBaseContext)
        val src = f.createVideoSource(true)
        cap.initialize(helper, applicationContext, src.capturerObserver)
        captureSize = computeCaptureSize()
        cap.startCapture(captureSize.first, captureSize.second, 30)
        capturer = cap
        textureHelper = helper
        videoSource = src
        watchRotation()

        val track = f.createVideoTrack("screen0", src)
        val config = PeerConnection.RTCConfiguration(p.iceServers.ifEmpty { iceServers }).apply {
            sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
        }
        val conn = f.createPeerConnection(config, PeerObserver(s)) ?: throw IllegalStateException("no peer connection")
        pc = conn
        sender = conn.addTrack(track, listOf("screen"))
        val channel = conn.createDataChannel("control", DataChannel.Init().apply { ordered = true })
        dc = channel
        channel.registerObserver(object : DataChannel.Observer {
            override fun onBufferedAmountChange(previousAmount: Long) {}
            override fun onStateChange() {
                main.post { if (session === s && channel.state() == DataChannel.State.OPEN) sendInfo() }
            }

            override fun onMessage(buffer: DataChannel.Buffer) {
                val bytes = ByteArray(buffer.data.remaining())
                buffer.data.get(bytes)
                val text = String(bytes, Charsets.UTF_8)
                main.post { if (session === s) onControlMessage(text) }
            }
        })

        acquireWakeLock()
        changed()

        conn.createOffer(object : SimpleSdpObserver() {
            override fun onCreateSuccess(desc: SessionDescription) {
                conn.setLocalDescription(object : SimpleSdpObserver() {
                    override fun onSetSuccess() {
                        main.post {
                            if (session !== s) return@post
                            val sdp = JSONObject().put("type", "offer").put("sdp", desc.description)
                            sendSignal(s.sid, JSONObject().put("sdp", sdp))
                        }
                    }
                }, desc)
            }
        }, MediaConstraints())
    }

    private fun sendSignal(sid: String, data: JSONObject) {
        send(JSONObject().put("type", "signal").put("sid", sid).put("data", data))
    }

    private fun onRemoteSignal(data: JSONObject) {
        val conn = pc ?: return
        val sdp = data.optJSONObject("sdp")
        if (sdp != null && sdp.optString("type") == "answer") {
            conn.setRemoteDescription(object : SimpleSdpObserver() {
                override fun onSetSuccess() {
                    main.post {
                        remoteDescriptionSet = true
                        queuedCandidates.forEach { pc?.addIceCandidate(it) }
                        queuedCandidates.clear()
                    }
                }
            }, SessionDescription(SessionDescription.Type.ANSWER, sdp.getString("sdp")))
            return
        }
        val c = data.optJSONObject("candidate") ?: return
        val candidate = c.optString("candidate")
        if (candidate.isEmpty()) return
        val ice = IceCandidate(c.optString("sdpMid", "0"), c.optInt("sdpMLineIndex", 0), candidate)
        if (remoteDescriptionSet) conn.addIceCandidate(ice) else queuedCandidates.add(ice)
    }

    private inner class PeerObserver(private val s: Session) : PeerConnection.Observer {
        override fun onIceCandidate(candidate: IceCandidate) {
            main.post {
                if (session !== s) return@post
                val c = JSONObject()
                    .put("candidate", candidate.sdp)
                    .put("sdpMid", candidate.sdpMid)
                    .put("sdpMLineIndex", candidate.sdpMLineIndex)
                sendSignal(s.sid, JSONObject().put("candidate", c))
            }
        }

        override fun onConnectionChange(newState: PeerConnection.PeerConnectionState) {
            main.post {
                if (session !== s) return@post
                s.rtcState = when (newState) {
                    PeerConnection.PeerConnectionState.CONNECTED -> "connected"
                    PeerConnection.PeerConnectionState.DISCONNECTED -> "reconnecting"
                    PeerConnection.PeerConnectionState.FAILED -> "failed"
                    else -> s.rtcState
                }
                if (newState == PeerConnection.PeerConnectionState.CONNECTED) tuneSender()
                if (newState == PeerConnection.PeerConnectionState.FAILED) {
                    endSession("Connection failed.", notify = true)
                } else {
                    changed()
                }
            }
        }

        override fun onSignalingChange(state: PeerConnection.SignalingState) {}
        override fun onIceConnectionChange(state: PeerConnection.IceConnectionState) {}
        override fun onIceConnectionReceivingChange(receiving: Boolean) {}
        override fun onIceGatheringChange(state: PeerConnection.IceGatheringState) {}
        override fun onIceCandidatesRemoved(candidates: Array<out IceCandidate>) {}
        override fun onAddStream(stream: MediaStream) {}
        override fun onRemoveStream(stream: MediaStream) {}
        override fun onDataChannel(channel: DataChannel) {}
        override fun onRenegotiationNeeded() {}
        override fun onAddTrack(receiver: RtpReceiver, streams: Array<out MediaStream>) {}
    }

    private fun tuneSender() {
        val s = sender ?: return
        try {
            val params = s.parameters
            params.degradationPreference = RtpParameters.DegradationPreference.MAINTAIN_RESOLUTION
            params.encodings.firstOrNull()?.let {
                it.maxBitrateBps = 4_000_000
                it.maxFramerate = 30
            }
            s.parameters = params
        } catch (e: Exception) {
            Log.w(TAG, "could not tune encoder", e)
        }
    }

    /** Restart capture at the new size when the phone rotates. */
    private fun watchRotation() {
        val dm = getSystemService(DisplayManager::class.java)
        val l = object : DisplayManager.DisplayListener {
            override fun onDisplayAdded(displayId: Int) {}
            override fun onDisplayRemoved(displayId: Int) {}
            override fun onDisplayChanged(displayId: Int) {
                val cap = capturer ?: return
                val size = computeCaptureSize()
                if (size != captureSize) {
                    captureSize = size
                    cap.changeCaptureFormat(size.first, size.second, 30)
                }
            }
        }
        dm.registerDisplayListener(l, main)
        displayListener = l
    }

    private fun sendDc(msg: JSONObject) {
        val channel = dc ?: return
        if (channel.state() != DataChannel.State.OPEN) return
        channel.send(DataChannel.Buffer(ByteBuffer.wrap(msg.toString().toByteArray(Charsets.UTF_8)), false))
    }

    /** Tells the viewer whether it may control the phone. */
    fun sendInfo() {
        sendDc(
            JSONObject()
                .put("t", "info")
                .put("control", controlAllowed && ControlService.instance != null)
                .put("agent", true)
                .put("platform", "android"),
        )
    }

    fun onControlAvailabilityChanged() {
        main.post {
            sendInfo()
            changed()
        }
    }

    fun setControlAllowed(allowed: Boolean) {
        controlAllowed = allowed
        if (!allowed) ControlService.instance?.releaseAll()
        sendInfo()
        changed()
    }

    private fun onControlMessage(text: String) {
        if (text.length > 20000) return
        val msg = try {
            JSONObject(text)
        } catch (e: Exception) {
            return
        }
        if (msg.optString("t") == "bye") {
            endSession("The other side ended the session.", notify = false)
            return
        }
        if (controlAllowed) ControlService.instance?.handle(msg)
    }

    fun endSession(message: String?, notify: Boolean) {
        val s = session ?: return
        session = null
        if (notify) {
            sendDc(JSONObject().put("t", "bye"))
            send(JSONObject().put("type", "end").put("sid", s.sid))
        }
        ControlService.instance?.releaseAll()
        displayListener?.let { getSystemService(DisplayManager::class.java).unregisterDisplayListener(it) }
        displayListener = null
        val cap = capturer
        val conn = pc
        val src = videoSource
        val helper = textureHelper
        capturer = null
        pc = null
        dc = null
        sender = null
        videoSource = null
        textureHelper = null
        runCatching { cap?.stopCapture() }
        // Give the "bye" a moment to leave before closing the connection.
        main.postDelayed({
            runCatching { conn?.dispose() }
            runCatching { cap?.dispose() }
            runCatching { src?.dispose() }
            runCatching { helper?.dispose() }
        }, 250)
        releaseWakeLock()
        if (instance != null && !stopped) {
            runCatching { startForegroundCompat(media = false) }
        }
        changed()
        if (message != null) toast(this, message)
    }

    private fun acquireWakeLock() {
        if (wakeLock != null) return
        val pm = getSystemService(PowerManager::class.java)
        @Suppress("DEPRECATION")
        wakeLock = pm.newWakeLock(PowerManager.SCREEN_DIM_WAKE_LOCK, "AnySystem:session").apply {
            setReferenceCounted(false)
            acquire(4 * 60 * 60 * 1000L)
        }
    }

    private fun releaseWakeLock() {
        runCatching { wakeLock?.release() }
        wakeLock = null
    }

    // ------------------------------------------------------------------------
    // Notifications
    // ------------------------------------------------------------------------

    private fun createChannels() {
        val nm = getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel(CH_STATUS, "Status", NotificationManager.IMPORTANCE_LOW))
        nm.createNotificationChannel(
            NotificationChannel(CH_REQUEST, "Connection requests", NotificationManager.IMPORTANCE_HIGH).apply {
                description = "Someone wants to connect to this phone"
            },
        )
    }

    private fun openAppIntent(requestCode: Int): PendingIntent =
        PendingIntent.getActivity(
            this, requestCode,
            Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_NEW_TASK),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )

    private fun serviceIntent(action: String, requestCode: Int): PendingIntent =
        PendingIntent.getService(
            this, requestCode, Intent(this, HostService::class.java).setAction(action),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )

    private fun buildStatusNotification(): Notification {
        val s = session
        val b = Notification.Builder(this, CH_STATUS)
            .setSmallIcon(R.drawable.ic_stat)
            .setOngoing(true)
            .setContentIntent(openAppIntent(10))
        if (s != null) {
            b.setContentTitle("Sharing your screen with ${s.name}")
                .setContentText(if (controlAllowed) "They can tap and type. Tap to manage." else "View only. Tap to manage.")
                .addAction(Notification.Action.Builder(Icon.createWithResource(this, R.drawable.ic_stat), "End session", serviceIntent(ACTION_END, 11)).build())
        } else {
            b.setContentTitle(if (serverState == "ready") "Ready for connections" else "AnySystem")
                .setContentText(if (hostId != null) "ID ${formatId(hostId)}" else "Connecting…")
                .addAction(Notification.Action.Builder(Icon.createWithResource(this, R.drawable.ic_stat), "Stop", serviceIntent(ACTION_QUIT, 12)).build())
        }
        return b.build()
    }

    private fun updateStatusNotification() {
        if (instance == null) return
        getSystemService(NotificationManager::class.java).notify(NOTIF_STATUS, buildStatusNotification())
    }

    private fun startForegroundCompat(media: Boolean) {
        val n = buildStatusNotification()
        when {
            Build.VERSION.SDK_INT >= 34 -> startForeground(
                NOTIF_STATUS, n,
                if (media) ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION or ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
                else ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE,
            )
            Build.VERSION.SDK_INT >= 29 -> startForeground(NOTIF_STATUS, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION)
            else -> startForeground(NOTIF_STATUS, n)
        }
    }

    private fun showRequestNotification(p: Pending) {
        val n = Notification.Builder(this, CH_REQUEST)
            .setSmallIcon(R.drawable.ic_stat)
            .setContentTitle("${p.name} wants to connect")
            .setContentText("Tap to review. If you accept, they will see your screen.")
            .setCategory(Notification.CATEGORY_MESSAGE)
            .setAutoCancel(true)
            .setContentIntent(openAppIntent(20))
            .addAction(Notification.Action.Builder(Icon.createWithResource(this, R.drawable.ic_stat), "Decline", serviceIntent(ACTION_DECLINE, 21)).build())
            .build()
        getSystemService(NotificationManager::class.java).notify(NOTIF_REQUEST, n)
    }

    private fun cancelRequestNotification() {
        getSystemService(NotificationManager::class.java).cancel(NOTIF_REQUEST)
    }
}

/** SdpObserver with no-op defaults. */
open class SimpleSdpObserver : SdpObserver {
    override fun onCreateSuccess(desc: SessionDescription) {}
    override fun onSetSuccess() {}
    override fun onCreateFailure(error: String?) {
        Log.e("AnySystem", "SDP create failed: $error")
    }

    override fun onSetFailure(error: String?) {
        Log.e("AnySystem", "SDP set failed: $error")
    }
}
