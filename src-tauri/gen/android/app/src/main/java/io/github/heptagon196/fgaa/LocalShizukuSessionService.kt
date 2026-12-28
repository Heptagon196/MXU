package io.github.heptagon196.fgaa

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings

/**
 * Non-exported foreground service hosting the `TYPE_APPLICATION_OVERLAY` floating button and
 * notification controls for the `LOCAL_SHIZUKU` default-display automation mode.
 */
class LocalShizukuSessionService : Service() {
    private var token = -1
    private var foregroundStarted = false
    private var lastNotificationText = ""
    private val mainHandler = Handler(Looper.getMainLooper())
    private val wakeLock by lazy { SessionWakeLock(this) }
    private val overlayHost by lazy { ServiceOverlayHost(this) }

    private val taskObserver = object : TaskSupervisorObserver {
        override fun onSnapshotChanged(snapshot: SupervisedTaskSnapshot) {
            mainHandler.post { updateForegroundNotification(snapshot) }
        }
    }

    override fun onBind(intent: Intent?) = null

    private fun buildNotification(contentText: String): Notification {
        val open = PendingIntent.getActivity(
            this,
            30,
            Intent(this, MainActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP),
            FLAGS,
        )
        fun action(name: String, request: Int) = PendingIntent.getService(
            this,
            request,
            Intent(this, LocalShizukuSessionService::class.java).setAction(name),
            FLAGS,
        )
        val builder = if (Build.VERSION.SDK_INT >= 26) Notification.Builder(this, CHANNEL) else Notification.Builder(this)
        return builder.setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle(NOTIFICATION_TITLE)
            .setContentText(contentText)
            .setOngoing(true)
            .setContentIntent(open)
            .addAction(Notification.Action.Builder(null, getString(R.string.task_stop), action("stop-task", 31)).build())
            .addAction(Notification.Action.Builder(null, getString(R.string.virtual_session_stop), action("disconnect", 32)).build())
            .build()
    }

    private fun updateForegroundNotification(snapshot: SupervisedTaskSnapshot) {
        if (!foregroundStarted || instance !== this) return
        val nextText = snapshot.notificationSummary(NOTIFICATION_IDLE_DESCRIPTION)
        if (nextText == lastNotificationText) return
        lastNotificationText = nextText
        runCatching {
            getSystemService(NotificationManager::class.java).notify(NOTIFICATION_ID, buildNotification(nextText))
        }
    }

    override fun onCreate() {
        super.onCreate()
        instance = this
        try {
            val manager = getSystemService(NotificationManager::class.java)
            if (Build.VERSION.SDK_INT >= 26) {
                manager.createNotificationChannel(
                    NotificationChannel(CHANNEL, NOTIFICATION_TITLE, NotificationManager.IMPORTANCE_LOW),
                )
            }
            val initialText = NativeTaskSupervisorRuntime.supervisor.snapshot()
                .notificationSummary(NOTIFICATION_IDLE_DESCRIPTION)
            lastNotificationText = initialText
            val notification = buildNotification(initialText)
            if (Build.VERSION.SDK_INT >= 34) {
                startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
            } else {
                startForeground(NOTIFICATION_ID, notification)
            }
            foregroundStarted = true
            wakeLock.acquire()
            NativeTaskSupervisorRuntime.supervisor.addPersistentObserver(taskObserver)
            val overlayGranted = Build.VERSION.SDK_INT < 23 || Settings.canDrawOverlays(this)
            RunControlsCoordinator.registerServiceHost(overlayHost, overlayGranted)
        } catch (failure: Exception) {
            android.util.Log.w("FGAA", "Unable to start LocalShizukuSessionService foreground notification", failure)
            LocalShizukuCapture.onForegroundServiceFailed(
                desiredToken,
                failure.message ?: "Unable to start local Shizuku foreground service",
            )
            stopSelf()
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            "start" -> {
                token = intent.getIntExtra("token", -1)
                if (token != desiredToken || token < 0) {
                    stopSelf(startId)
                } else {
                    val overlayGranted = Build.VERSION.SDK_INT < 23 || Settings.canDrawOverlays(this)
                    RunControlsCoordinator.registerServiceHost(overlayHost, overlayGranted)
                    RunControlsCoordinator.updateLocalShizukuOverlayState(
                        active = LocalShizukuCapture.active(),
                        overlayGranted = overlayGranted,
                    )
                }
            }
            "foreground-sync" -> {
                if (token >= 0 && token == desiredToken && LocalShizukuCapture.active()) {
                    val fg = intent.getStringExtra("foregroundPkg").orEmpty()
                    val interactive = intent.getBooleanExtra("screenInteractive", true)
                    val locked = intent.getBooleanExtra("screenLocked", false)
                    LocalShizukuCapture.onPushedForegroundState(
                        rawForegroundPkg = fg,
                        interactive = interactive,
                        locked = locked,
                        generation = intent.getLongExtra("generation", -1L),
                        observedAtNs = intent.getLongExtra("foregroundObservedAtNs", -1L),
                    )
                }
            }
            "stop-task" -> if (token == desiredToken && token >= 0) {
                NativeTaskSupervisorRuntime.requestCancel("notification_stop_task")
            }
            "disconnect" -> if (token == desiredToken && token >= 0) {
                NativeTaskSupervisorRuntime.requestCancel("notification_disconnect")
                Thread({
                    runCatching { LocalShizukuCapture.stop() }
                }, "FGAA local shizuku disconnect").start()
            } else {
                stopSelf(startId)
            }
            else -> stopSelf(startId)
        }
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        foregroundStarted = false
        if (instance === this) instance = null
        NativeTaskSupervisorRuntime.supervisor.removePersistentObserver(taskObserver)
        RunControlsCoordinator.unregisterServiceHost(overlayHost)
        lastNotificationText = ""
        wakeLock.release()
        if (token >= 0 && token == desiredToken) {
            LocalShizukuCapture.onForegroundServiceFailed(token, "Local Shizuku session service stopped")
        }
        stopForeground(STOP_FOREGROUND_REMOVE)
        super.onDestroy()
    }

    companion object {
        const val NOTIFICATION_ID = 2403
        const val CHANNEL = "fgaa_local_shizuku_session"
        private const val NOTIFICATION_TITLE = "FGAA Local Shizuku"
        private const val NOTIFICATION_IDLE_DESCRIPTION = "Local Shizuku automation session is active."
        private const val FLAGS = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE

        @Volatile var instance: LocalShizukuSessionService? = null
            private set
        @Volatile private var desiredToken = -1
        private var appContext: Context? = null

        fun start(context: Context, token: Int) {
            appContext = context.applicationContext
            desiredToken = token
            val intent = Intent(context, LocalShizukuSessionService::class.java)
                .setAction("start")
                .putExtra("token", token)
            if (Build.VERSION.SDK_INT >= 26) context.startForegroundService(intent)
            else context.startService(intent)
        }

        fun stop() {
            desiredToken = -1
            val ctx = appContext
            if (ctx != null) {
                runCatching { ctx.stopService(Intent(ctx, LocalShizukuSessionService::class.java)) }
            }
        }
    }
}
