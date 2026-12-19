package com.misteo.mxu

import android.app.*
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build

/** User-started virtual session only. Never restarts a lost session or requests projection consent. */
class VirtualSessionService : Service() {
    private var token = -1
    private val wakeLock by lazy { SessionWakeLock(this) }
    override fun onBind(intent: Intent?) = null

    override fun onCreate() {
        super.onCreate()
        try {
            val manager = getSystemService(NotificationManager::class.java)
            if (Build.VERSION.SDK_INT >= 26) manager.createNotificationChannel(
                NotificationChannel(CHANNEL, getString(R.string.virtual_session_name), NotificationManager.IMPORTANCE_LOW))
            val open = PendingIntent.getActivity(this, 20, Intent(this, MainActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP), FLAGS)
            fun action(name: String, request: Int) = PendingIntent.getService(this, request,
                Intent(this, VirtualSessionService::class.java).setAction(name), FLAGS)
            val builder = if (Build.VERSION.SDK_INT >= 26) Notification.Builder(this, CHANNEL) else Notification.Builder(this)
            val notification = builder.setSmallIcon(R.mipmap.ic_launcher)
                .setContentTitle(getString(R.string.virtual_session_name))
                .setContentText(getString(R.string.virtual_session_description))
                .setOngoing(true).setContentIntent(open)
                .addAction(Notification.Action.Builder(null, getString(R.string.task_stop), action("stop-task", 21)).build())
                .addAction(Notification.Action.Builder(null, getString(R.string.virtual_session_stop), action("disconnect", 22)).build())
                .build()
            if (Build.VERSION.SDK_INT >= 34) startForeground(2402, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
            else startForeground(2402, notification)
            wakeLock.acquire()
        } catch (failure: Exception) {
            VirtualDisplaySession.foregroundFailed(desiredToken, failure.message ?: "Unable to start virtual session notification")
            stopSelf()
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            "start" -> {
                token = intent.getIntExtra("token", -1)
                if (token != desiredToken || token < 0) stopSelf(startId)
            }
            "stop-task" -> if (token == desiredToken && token >= 0 && VirtualNativeCapture.active()) NativeFgaBridge.stopActiveTask()
            "disconnect" -> if (token == desiredToken && token >= 0) {
                if (VirtualNativeCapture.active()) NativeFgaBridge.stopActiveTask()
                VirtualDisplaySession.disconnect()
            } else stopSelf(startId)
            else -> stopSelf(startId)
        }
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        wakeLock.release()
        // A late destruction callback from an old service must not cancel a new session.
        if (token >= 0 && token == desiredToken)
            VirtualDisplaySession.foregroundFailed(token, "Virtual session service stopped")
        stopForeground(STOP_FOREGROUND_REMOVE)
        super.onDestroy()
    }

    companion object {
        private const val CHANNEL = "fgaa_virtual_session"
        private const val FLAGS = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        private var desiredToken = -1
        private var context: Context? = null
        // Called only on the main thread, together with VirtualDisplaySession's epoch changes.
        fun start(context: Context, token: Int) {
            this.context = context.applicationContext
            desiredToken = token
            val intent = Intent(context, VirtualSessionService::class.java).setAction("start").putExtra("token", token)
            if (Build.VERSION.SDK_INT >= 26) context.startForegroundService(intent) else context.startService(intent)
        }
        fun stop() {
            desiredToken = -1
            context?.stopService(Intent(context, VirtualSessionService::class.java))
        }
    }
}
