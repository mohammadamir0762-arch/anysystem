package app.anysystem.phone

import android.content.Context
import android.graphics.Point
import android.hardware.display.DisplayManager
import android.view.Display
import java.security.SecureRandom

private val random = SecureRandom()
private const val PASSWORD_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789"

/** Easy-to-read random password (no 0/o, 1/l/i look-alikes), same style as the website. */
fun newPassword(length: Int = 8): String =
    (1..length).map { PASSWORD_ALPHABET[random.nextInt(PASSWORD_ALPHABET.length)] }.joinToString("")

fun randomToken(): String {
    val bytes = ByteArray(24)
    random.nextBytes(bytes)
    return bytes.joinToString("") { "%02x".format(it) }
}

/** "123456789" -> "123 456 789" */
fun formatId(id: String?): String = id?.chunked(3)?.joinToString(" ") ?: "— — —"

object Prefs {
    private fun prefs(ctx: Context) = ctx.getSharedPreferences("anysystem", Context.MODE_PRIVATE)

    fun server(ctx: Context): String = prefs(ctx).getString("server", null) ?: BuildConfig.DEFAULT_SERVER
    fun setServer(ctx: Context, url: String) = prefs(ctx).edit().putString("server", url).apply()

    fun hostId(ctx: Context): String? = prefs(ctx).getString("id", null)
    fun token(ctx: Context): String {
        prefs(ctx).getString("token", null)?.let { return it }
        val t = randomToken()
        prefs(ctx).edit().putString("token", t).apply()
        return t
    }
    fun saveRegistration(ctx: Context, id: String, token: String) =
        prefs(ctx).edit().putString("id", id).putString("token", token).apply()
}

/** Turns "https://host", "host" etc. into a wss://host/ws URL. */
fun normalizeServerUrl(input: String): String? {
    var u = input.trim()
    if (u.isEmpty()) return null
    if (!u.contains("://")) {
        val local = Regex("^(localhost|127\\.|10\\.|192\\.168\\.|172\\.(1[6-9]|2\\d|3[01])\\.)").containsMatchIn(u)
        u = (if (local) "ws://" else "wss://") + u
    }
    u = u.replaceFirst(Regex("^http://", RegexOption.IGNORE_CASE), "ws://")
        .replaceFirst(Regex("^https://", RegexOption.IGNORE_CASE), "wss://")
    if (!u.startsWith("ws://") && !u.startsWith("wss://")) return null
    val afterHost = u.substringAfter("://").indexOf('/')
    if (afterHost < 0 || u.substringAfter("://").substring(afterHost) == "/") u = u.trimEnd('/') + "/ws"
    return u
}

/** Full physical size of the main display in pixels (current orientation). */
fun realScreenSize(ctx: Context): Point {
    val display = ctx.getSystemService(DisplayManager::class.java).getDisplay(Display.DEFAULT_DISPLAY)
    val p = Point()
    @Suppress("DEPRECATION")
    display.getRealSize(p)
    return p
}
