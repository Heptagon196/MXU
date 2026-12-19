package io.github.heptagon196.fgaa

import android.content.Context
import android.os.PowerManager

/** CPU lease owned by an explicit foreground capture session, never by the WebView. */
internal class SessionWakeLock(context: Context) {
    private val lock = context.getSystemService(PowerManager::class.java)
        .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "FGAA:capture-session")
        .apply { setReferenceCounted(false) }

    val isHeld: Boolean get() = lock.isHeld

    fun acquire() { if (!lock.isHeld) lock.acquire() }
    fun release() { if (lock.isHeld) lock.release() }
}
