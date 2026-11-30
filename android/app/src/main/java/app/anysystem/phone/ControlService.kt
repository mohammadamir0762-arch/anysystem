package app.anysystem.phone

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.content.Intent
import android.graphics.Path
import android.graphics.PointF
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import org.json.JSONObject
import kotlin.math.hypot

/**
 * Turns the remote person's mouse/touch/keyboard events into taps, swipes and
 * typing on this phone. Android only lets an accessibility service do this, and
 * only after the phone's owner switches it on in Settings.
 *
 * Messages use the same format as the desktop agent (coordinates are 0..1):
 *   mm/md/mu {x,y,b}  pointer move / down / up
 *   wh {dx,dy}        scroll
 *   kd/ku {code}      key down / up (KeyboardEvent.code)
 *   tx {s}            type text
 *   nav {a}           back | home | recents | notifications
 *   rel               release everything
 */
class ControlService : AccessibilityService() {

    companion object {
        @Volatile
        var instance: ControlService? = null
    }

    private class Stroke(val button: Int, val startedAt: Long, val points: MutableList<PointF>)

    private val main = Handler(Looper.getMainLooper())
    private var stroke: Stroke? = null
    private var last = PointF(0f, 0f)
    private var shift = false
    private var ctrl = false
    private var wheelX = 0f
    private var wheelY = 0f
    private var wheelAt = PointF(0f, 0f)
    private val flushWheel = Runnable { doScroll() }

    override fun onServiceConnected() {
        super.onServiceConnected()
        instance = this
        HostService.instance?.onControlAvailabilityChanged()
    }

    override fun onUnbind(intent: Intent?): Boolean {
        instance = null
        HostService.instance?.onControlAvailabilityChanged()
        return super.onUnbind(intent)
    }

    override fun onDestroy() {
        instance = null
        HostService.instance?.onControlAvailabilityChanged()
        super.onDestroy()
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {}
    override fun onInterrupt() {}

    fun releaseAll() {
        stroke = null
        shift = false
        ctrl = false
        main.removeCallbacks(flushWheel)
        wheelX = 0f
        wheelY = 0f
    }

    private fun toScreen(msg: JSONObject): PointF? {
        if (!msg.has("x") || !msg.has("y")) return null
        val x = msg.optDouble("x", Double.NaN)
        val y = msg.optDouble("y", Double.NaN)
        if (x.isNaN() || y.isNaN()) return null
        val size = realScreenSize(this)
        return PointF(
            (x.coerceIn(0.0, 1.0) * (size.x - 1)).toFloat(),
            (y.coerceIn(0.0, 1.0) * (size.y - 1)).toFloat(),
        )
    }

    fun handle(msg: JSONObject) {
        try {
            when (msg.optString("t")) {
                "mm" -> toScreen(msg)?.let { p ->
                    last = p
                    stroke?.let { s -> if (dist(s.points.last(), p) > 4f) s.points.add(p) }
                }
                "md" -> {
                    val p = toScreen(msg) ?: last
                    last = p
                    stroke = Stroke(msg.optInt("b", 0), SystemClock.uptimeMillis(), mutableListOf(p))
                }
                "mu" -> {
                    val p = toScreen(msg) ?: last
                    last = p
                    finishStroke(p)
                }
                "wh" -> {
                    wheelX += msg.optDouble("dx", 0.0).toFloat()
                    wheelY += msg.optDouble("dy", 0.0).toFloat()
                    wheelAt = last
                    main.removeCallbacks(flushWheel)
                    main.postDelayed(flushWheel, 120)
                }
                "kd" -> keyDown(msg.optString("code"))
                "ku" -> keyUp(msg.optString("code"))
                "tx" -> insertText(msg.optString("s").take(5000))
                "nav" -> when (msg.optString("a")) {
                    "back" -> performGlobalAction(GLOBAL_ACTION_BACK)
                    "home" -> performGlobalAction(GLOBAL_ACTION_HOME)
                    "recents" -> performGlobalAction(GLOBAL_ACTION_RECENTS)
                    "notifications" -> performGlobalAction(GLOBAL_ACTION_NOTIFICATIONS)
                }
                "rel" -> releaseAll()
            }
        } catch (e: Exception) {
            android.util.Log.w("AnySystem", "input failed", e)
        }
    }

    // ---- gestures ----

    private fun dist(a: PointF, b: PointF) = hypot(a.x - b.x, a.y - b.y)

    private fun finishStroke(end: PointF) {
        val s = stroke ?: return
        stroke = null
        if (dist(s.points.last(), end) > 1f) s.points.add(end)
        val held = SystemClock.uptimeMillis() - s.startedAt
        var length = 0f
        for (i in 1 until s.points.size) length += dist(s.points[i - 1], s.points[i])
        when {
            s.button == 2 -> gesture(listOf(s.points.first()), 700) // right click = long press
            length < 12f -> gesture(listOf(s.points.first()), if (held >= 500) 700 else 60)
            else -> gesture(s.points, held.coerceIn(80, 4000))
        }
    }

    private fun gesture(points: List<PointF>, durationMs: Long) {
        val path = Path()
        path.moveTo(points[0].x, points[0].y)
        if (points.size == 1) {
            path.lineTo(points[0].x, points[0].y + 1f) // a path must have a segment
        } else {
            for (i in 1 until points.size) path.lineTo(points[i].x, points[i].y)
        }
        val g = GestureDescription.Builder()
            .addStroke(GestureDescription.StrokeDescription(path, 0, durationMs))
            .build()
        dispatchGesture(g, null, null)
    }

    /** Wheel/two-finger scroll -> a swipe in the opposite direction (content follows the finger). */
    private fun doScroll() {
        val dx = wheelX
        val dy = wheelY
        wheelX = 0f
        wheelY = 0f
        if (dx == 0f && dy == 0f) return
        val size = realScreenSize(this)
        val start = if (wheelAt.x > 0f || wheelAt.y > 0f) PointF(wheelAt.x, wheelAt.y) else PointF(size.x / 2f, size.y / 2f)
        val k = 1.5f
        val end = PointF(
            (start.x - dx * k).coerceIn(1f, size.x - 2f),
            (start.y - dy * k).coerceIn(1f, size.y - 2f),
        )
        if (dist(start, end) < 4f) return
        gesture(listOf(start, end), 250)
    }

    // ---- keyboard ----

    private val shifted = mapOf(
        "Space" to (" " to " "), "Minus" to ("-" to "_"), "Equal" to ("=" to "+"),
        "BracketLeft" to ("[" to "{"), "BracketRight" to ("]" to "}"), "Backslash" to ("\\" to "|"),
        "Semicolon" to (";" to ":"), "Quote" to ("'" to "\""), "Backquote" to ("`" to "~"),
        "Comma" to ("," to "<"), "Period" to ("." to ">"), "Slash" to ("/" to "?"),
        "NumpadAdd" to ("+" to "+"), "NumpadSubtract" to ("-" to "-"), "NumpadMultiply" to ("*" to "*"),
        "NumpadDivide" to ("/" to "/"), "NumpadDecimal" to ("." to "."),
    )

    private fun charFor(code: String): String? {
        if (code.length == 4 && code.startsWith("Key")) {
            val c = code[3].lowercaseChar()
            return if (shift) c.uppercaseChar().toString() else c.toString()
        }
        if (code.length == 6 && code.startsWith("Digit")) {
            val d = code[5]
            return if (shift) ")!@#\$%^&*("[d - '0'].toString() else d.toString()
        }
        if (code.length == 7 && code.startsWith("Numpad") && code[6].isDigit()) return code[6].toString()
        val pair = shifted[code] ?: return null
        return if (shift) pair.second else pair.first
    }

    private fun keyDown(code: String) {
        when (code) {
            "ShiftLeft", "ShiftRight" -> shift = true
            "ControlLeft", "ControlRight", "MetaLeft", "MetaRight" -> ctrl = true
            "Backspace" -> deleteBackward()
            "Delete" -> deleteForward()
            "Enter", "NumpadEnter" -> pressEnter()
            "Escape" -> performGlobalAction(GLOBAL_ACTION_BACK)
            else -> {
                if (ctrl) {
                    shortcut(code)
                } else {
                    charFor(code)?.let { insertText(it) }
                }
            }
        }
    }

    private fun keyUp(code: String) {
        when (code) {
            "ShiftLeft", "ShiftRight" -> shift = false
            "ControlLeft", "ControlRight", "MetaLeft", "MetaRight" -> ctrl = false
        }
    }

    private fun shortcut(code: String) {
        val n = focusedInput() ?: return
        when (code) {
            "KeyC" -> n.performAction(AccessibilityNodeInfo.ACTION_COPY)
            "KeyV" -> n.performAction(AccessibilityNodeInfo.ACTION_PASTE)
            "KeyX" -> n.performAction(AccessibilityNodeInfo.ACTION_CUT)
            "KeyA" -> select(n, 0, currentText(n).length)
        }
    }

    // ---- text editing on the focused field ----

    private fun focusedInput(): AccessibilityNodeInfo? =
        rootInActiveWindow?.findFocus(AccessibilityNodeInfo.FOCUS_INPUT)?.takeIf { it.isEditable }

    private fun currentText(n: AccessibilityNodeInfo): String =
        if (n.isShowingHintText) "" else (n.text?.toString() ?: "")

    private fun selection(n: AccessibilityNodeInfo, text: String): Pair<Int, Int> {
        var a = n.textSelectionStart
        var b = n.textSelectionEnd
        if (a < 0 || b < 0 || a > text.length || b > text.length) {
            a = text.length
            b = text.length
        }
        return Pair(minOf(a, b), maxOf(a, b))
    }

    private fun setText(n: AccessibilityNodeInfo, value: String, cursor: Int) {
        n.performAction(
            AccessibilityNodeInfo.ACTION_SET_TEXT,
            Bundle().apply { putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, value) },
        )
        select(n, cursor, cursor)
    }

    private fun select(n: AccessibilityNodeInfo, start: Int, end: Int) {
        n.performAction(
            AccessibilityNodeInfo.ACTION_SET_SELECTION,
            Bundle().apply {
                putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_START_INT, start)
                putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_END_INT, end)
            },
        )
    }

    private fun insertText(s: String) {
        if (s.isEmpty()) return
        val n = focusedInput() ?: return
        val text = currentText(n)
        val (a, b) = selection(n, text)
        setText(n, text.substring(0, a) + s + text.substring(b), a + s.length)
    }

    private fun deleteBackward() {
        val n = focusedInput() ?: return
        val text = currentText(n)
        val (a, b) = selection(n, text)
        when {
            a != b -> setText(n, text.substring(0, a) + text.substring(b), a)
            a > 0 -> {
                val from = if (a >= 2 && Character.isSurrogatePair(text[a - 2], text[a - 1])) a - 2 else a - 1
                setText(n, text.substring(0, from) + text.substring(a), from)
            }
        }
    }

    private fun deleteForward() {
        val n = focusedInput() ?: return
        val text = currentText(n)
        val (a, b) = selection(n, text)
        when {
            a != b -> setText(n, text.substring(0, a) + text.substring(b), a)
            a < text.length -> {
                val to = if (a + 1 < text.length && Character.isSurrogatePair(text[a], text[a + 1])) a + 2 else a + 1
                setText(n, text.substring(0, a) + text.substring(to), a)
            }
        }
    }

    private fun pressEnter() {
        val n = focusedInput() ?: return
        if (Build.VERSION.SDK_INT >= 30 &&
            n.performAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_IME_ENTER.id)
        ) {
            return
        }
        insertText("\n")
    }
}
