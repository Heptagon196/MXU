package com.misteo.mxu

import android.content.Intent
import android.content.Context
import android.app.ActivityManager
import android.os.Bundle
import android.os.IBinder

/** Context.startActivity retains the app attribution package in a Shizuku process. */
object VirtualGameLauncher {
    /** SDK login overlays can make a game task temporarily ineligible for moving. */
    @Suppress("DEPRECATION")
    fun hasGameTaskOnDisplay(context: Context, packageName: String, displayId: Int): Boolean {
        requirePrivilegedProcess()
        return context.getSystemService(ActivityManager::class.java).getRunningTasks(100).any {
            it.baseActivity?.packageName == packageName && it.numActivities > 0 && it.topActivity != null &&
                (android.os.Build.VERSION.SDK_INT < 29 || it.javaClass.getField("displayId").getInt(it) == displayId)
        }
    }

    private fun requirePrivilegedProcess() {
        check(android.os.Process.myUid() in intArrayOf(0, 2000)) {
            "Game task management requires the Shizuku root/shell process"
        }
    }

    // UserService runs as root/shell, outside ordinary app hidden-API enforcement.
    // Keep this suppression local; the UID guard forbids calling it from the app.
    @android.annotation.SuppressLint("BlockedPrivateApi")
    @Suppress("DEPRECATION")
    fun moveGameTask(context: Context, packageName: String, displayId: Int): Boolean {
        requirePrivilegedProcess()
        val task = context.getSystemService(ActivityManager::class.java).getRunningTasks(100).firstOrNull {
            it.baseActivity?.packageName == packageName &&
                it.baseActivity?.className != "com.bilibili.fatego.EmptyClass" &&
                it.topActivity == it.baseActivity
        } ?: return false
        if (android.os.Build.VERSION.SDK_INT >= 29 &&
            task.javaClass.getField("displayId").getInt(task) == displayId) return true
        val manager = if (android.os.Build.VERSION.SDK_INT >= 29)
            Class.forName("android.app.ActivityTaskManager").getDeclaredMethod("getService").invoke(null)
        else Class.forName("android.app.ActivityManagerNative").getDeclaredMethod("getDefault").invoke(null)
        val methodName = if (android.os.Build.VERSION.SDK_INT >= 31) "moveRootTaskToDisplay" else "moveStackToDisplay"
        manager.javaClass.getMethod(methodName, Int::class.javaPrimitiveType, Int::class.javaPrimitiveType)
            .invoke(manager, task.id, displayId)
        return true
    }

    /** Launcher trampolines can discard launchDisplayId. Move the resulting task
     * itself, never create a second Unity Activity to change displays. Worker only. */
    fun launchOnDisplay(context: Context, packageName: String, displayId: Int, userId: Int) {
        if (android.os.Build.VERSION.SDK_INT < 26) error("Launching on an independent display requires Android 8.0 or newer")
        if (moveGameTask(context, packageName, displayId)) return
        val intent = checkNotNull(context.packageManager.getLaunchIntentForPackage(packageName)) { "Game has no launcher" }
        intent.flags = (intent.flags and Intent.FLAG_ACTIVITY_MULTIPLE_TASK.inv()) or Intent.FLAG_ACTIVITY_NEW_TASK
        val options = android.app.ActivityOptions.makeBasic().apply { launchDisplayId = displayId }
        start(intent, options.toBundle(), userId)
        repeat(50) {
            Thread.sleep(200)
            if (moveGameTask(context, packageName, displayId)) return
        }
        error("Game did not create a task for the virtual display")
    }

    /** Reuse the actual game task, not a launcher trampoline which can redirect
     * an existing Unity activity back to its previous display. */
    @Suppress("DEPRECATION")
    fun intentForGame(context: Context, packageName: String): Intent? {
        val manager = context.getSystemService(ActivityManager::class.java)
        val task = manager.getRunningTasks(100).firstOrNull {
            it.baseActivity?.packageName == packageName
        }
        val component = task?.baseActivity
        return if (component != null) Intent(Intent.ACTION_MAIN).setComponent(component)
            .addCategory(Intent.CATEGORY_LAUNCHER)
        else context.packageManager.getLaunchIntentForPackage(packageName)
    }

    fun start(intent: Intent, options: Bundle, userId: Int) {
        requirePrivilegedProcess()
        val manager = Class.forName("android.app.ActivityManagerNative").getDeclaredMethod("getDefault").invoke(null)
        val method = manager.javaClass.getMethod("startActivityAsUser",
            Class.forName("android.app.IApplicationThread"), String::class.java, Intent::class.java,
            String::class.java, IBinder::class.java, String::class.java,
            Int::class.javaPrimitiveType, Int::class.javaPrimitiveType,
            Class.forName("android.app.ProfilerInfo"), Bundle::class.java, Int::class.javaPrimitiveType)
        try {
            val result = method.invoke(manager, null, "com.android.shell", intent, null, null, null, 0, 0, null, options, userId) as Int
            check(result in 0..3) { "Android rejected game launch: $result" }
        } catch (failure: java.lang.reflect.InvocationTargetException) {
            throw IllegalStateException(failure.targetException.message ?: "Android rejected game launch", failure.targetException)
        }
    }
}
