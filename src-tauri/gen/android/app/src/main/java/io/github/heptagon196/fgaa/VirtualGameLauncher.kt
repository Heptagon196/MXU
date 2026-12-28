package io.github.heptagon196.fgaa

import android.app.ActivityManager
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.os.IBinder

/** Context.startActivity retains the app attribution package in a Shizuku process. */
object VirtualGameLauncher {
    /** Snapshot running tasks with displayId/focus/activityType so foreground & GameTaskGuard stay accurate on all ROMs. */
    @Suppress("DEPRECATION")
    fun inspectRunningTasks(context: Context): List<ObservedTask> {
        requirePrivilegedProcess()
        val manager = context.getSystemService(ActivityManager::class.java) ?: return emptyList()
        return manager.getRunningTasks(100).map { info ->
            val taskDisplayId = if (Build.VERSION.SDK_INT >= 29) {
                runCatching { info.javaClass.getField("displayId").getInt(info) }.getOrElse {
                    runCatching { info.javaClass.getMethod("getDisplayId").invoke(info) as? Int ?: -1 }.getOrDefault(-1)
                }
            } else {
                0
            }
            val taskVisible = if (Build.VERSION.SDK_INT >= 29) {
                runCatching { info.javaClass.getField("isVisible").getBoolean(info) }.getOrNull()
            } else {
                null
            }
            val taskFocused = if (Build.VERSION.SDK_INT >= 29) {
                runCatching { info.javaClass.getField("isFocused").getBoolean(info) }.getOrNull()
            } else {
                null
            }
            val taskWindowingMode = if (Build.VERSION.SDK_INT >= 29) {
                runCatching {
                    val config = info.javaClass.getField("configuration").get(info)
                    val winConfig = config?.javaClass?.getField("windowConfiguration")?.get(config)
                    winConfig?.javaClass?.getMethod("getWindowingMode")?.invoke(winConfig) as? Int ?: 0
                }.getOrDefault(0)
            } else {
                0
            }
            val taskActivityType = if (Build.VERSION.SDK_INT >= 29) {
                runCatching { info.javaClass.getField("topActivityType").getInt(info) }.getOrElse {
                    runCatching {
                        val config = info.javaClass.getField("configuration").get(info)
                        val winConfig = config?.javaClass?.getField("windowConfiguration")?.get(config)
                        winConfig?.javaClass?.getMethod("getActivityType")?.invoke(winConfig) as? Int ?: 0
                    }.getOrDefault(0)
                }
            } else {
                0
            }
            ObservedTask(
                taskId = info.id,
                displayId = taskDisplayId,
                basePackage = info.baseActivity?.packageName,
                baseClass = info.baseActivity?.className,
                topPackage = info.topActivity?.packageName,
                topClass = info.topActivity?.className,
                numActivities = info.numActivities,
                isVisible = taskVisible,
                windowingMode = taskWindowingMode,
                isFocused = taskFocused,
                activityType = taskActivityType,
            )
        }
    }

    /**
     * Queries the single authoritative focused root task directly from `IActivityTaskManager`
     * (`getFocusedRootTaskInfo` on API 31+ / `getFocusedStackInfo` on API 29-30).
     * Eliminates OEM `getRunningTasks()` ordering quirks where Launcher or translucent system tasks
     * appear ahead of a fullscreen focused game on HyperOS / ColorOS / OriginOS / OneUI.
     */
    @android.annotation.SuppressLint("BlockedPrivateApi")
    fun inspectFocusedDefaultDisplayTask(): ObservedTask? {
        requirePrivilegedProcess()
        if (Build.VERSION.SDK_INT < 29) return null
        return runCatching {
            val atm = Class.forName("android.app.ActivityTaskManager")
                .getDeclaredMethod("getService")
                .invoke(null) ?: return@runCatching null
            val info = if (Build.VERSION.SDK_INT >= 31) {
                runCatching { atm.javaClass.getMethod("getFocusedRootTaskInfo").invoke(atm) }.getOrNull()
                    ?: runCatching { atm.javaClass.getMethod("getFocusedStackInfo").invoke(atm) }.getOrNull()
            } else {
                runCatching { atm.javaClass.getMethod("getFocusedStackInfo").invoke(atm) }.getOrNull()
            } ?: return@runCatching null

            val displayId = runCatching { info.javaClass.getField("displayId").getInt(info) }.getOrElse {
                runCatching { info.javaClass.getMethod("getDisplayId").invoke(info) as? Int ?: -1 }.getOrDefault(-1)
            }
            if (displayId != 0) return@runCatching null

            val topComponent = runCatching {
                info.javaClass.getField("topActivity").get(info) as? android.content.ComponentName
            }.getOrNull()
            val baseComponent = runCatching {
                info.javaClass.getField("baseActivity").get(info) as? android.content.ComponentName
            }.getOrNull()
            val topPkg = topComponent?.packageName
            val basePkg = baseComponent?.packageName
            if (topPkg.isNullOrBlank() && basePkg.isNullOrBlank()) return@runCatching null

            val visible = runCatching { info.javaClass.getField("visible").getBoolean(info) }.getOrElse {
                runCatching { info.javaClass.getField("isVisible").getBoolean(info) }.getOrNull()
            }
            val windowingMode = runCatching {
                val config = info.javaClass.getField("configuration").get(info)
                val winConfig = config?.javaClass?.getField("windowConfiguration")?.get(config)
                winConfig?.javaClass?.getMethod("getWindowingMode")?.invoke(winConfig) as? Int ?: 0
            }.getOrDefault(0)
            val activityType = runCatching { info.javaClass.getField("topActivityType").getInt(info) }.getOrElse {
                runCatching {
                    val config = info.javaClass.getField("configuration").get(info)
                    val winConfig = config?.javaClass?.getField("windowConfiguration")?.get(config)
                    winConfig?.javaClass?.getMethod("getActivityType")?.invoke(winConfig) as? Int ?: 0
                }.getOrDefault(0)
            }
            val taskId = runCatching { info.javaClass.getField("taskId").getInt(info) }.getOrElse {
                runCatching { info.javaClass.getField("stackId").getInt(info) }.getOrDefault(-1)
            }
            ObservedTask(
                taskId = taskId,
                displayId = displayId,
                basePackage = basePkg,
                baseClass = baseComponent?.className,
                topPackage = topPkg,
                topClass = topComponent?.className,
                numActivities = 1,
                isVisible = visible ?: true,
                windowingMode = windowingMode,
                isFocused = true,
                activityType = activityType,
            )
        }.getOrNull()
    }

    /** SDK login overlays can make a game task temporarily ineligible for moving. */
    @Suppress("DEPRECATION")
    fun hasGameTaskOnDisplay(context: Context, packageName: String, displayId: Int): Boolean {
        requirePrivilegedProcess()
        return inspectRunningTasks(context).any {
            it.basePackage == packageName && it.numActivities > 0 && it.topClass != null &&
                (Build.VERSION.SDK_INT < 29 || it.displayId == displayId)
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
    fun moveTaskById(taskId: Int, displayId: Int) {
        requirePrivilegedProcess()
        require(displayId > 0) { "Refusing to migrate game task to default display" }
        val manager = if (Build.VERSION.SDK_INT >= 29)
            Class.forName("android.app.ActivityTaskManager").getDeclaredMethod("getService").invoke(null)
        else Class.forName("android.app.ActivityManagerNative").getDeclaredMethod("getDefault").invoke(null)
        val methodName = if (Build.VERSION.SDK_INT >= 31) "moveRootTaskToDisplay" else "moveStackToDisplay"
        manager.javaClass.getMethod(methodName, Int::class.javaPrimitiveType, Int::class.javaPrimitiveType)
            .invoke(manager, taskId, displayId)
    }

    @android.annotation.SuppressLint("BlockedPrivateApi")
    @Suppress("DEPRECATION")
    fun moveGameTask(context: Context, packageName: String, displayId: Int): Boolean {
        requirePrivilegedProcess()
        val tasks = inspectRunningTasks(context)
        val mainTasks = tasks.filter { GameTaskGuard.classify(it, packageName) == GameTaskClassification.MAIN_WINDOW }
        if (mainTasks.size != 1) return false
        val task = mainTasks[0]
        if (Build.VERSION.SDK_INT >= 29 && task.displayId == displayId) return true
        moveTaskById(task.taskId, displayId)
        return true
    }

    /** Launcher trampolines can discard launchDisplayId. Move the resulting task
     * itself, never create a second Unity Activity to change displays. Worker only. */
    fun launchOnDisplay(context: Context, packageName: String, displayId: Int, userId: Int) {
        if (Build.VERSION.SDK_INT < 26) error("Launching on an independent display requires Android 8.0 or newer")
        require(displayId > 0) { "Refusing to launch independent game on default display" }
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
