package io.github.heptagon196.fgaa

import android.app.Activity
import android.content.Intent
import android.media.projection.MediaProjectionConfig
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Bundle

/** The system owns consent; the result token is consumed once and never persisted. */
class CapturePermissionActivity : Activity() {
    private val requestId get() = intent.getIntExtra("requestId", -1)
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (savedInstanceState != null) return
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS)
                != android.content.pm.PackageManager.PERMISSION_GRANTED) {
            requestPermissions(arrayOf(android.Manifest.permission.POST_NOTIFICATIONS), 2)
        } else requestCapture()
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        // Capture consent remains independent; declining notifications must not grant or deny capture.
        if (requestCode == 2) requestCapture()
    }

    private fun requestCapture() {
        try {
            val manager = getSystemService(MediaProjectionManager::class.java)
            val intent = if (Build.VERSION.SDK_INT >= 34)
                manager.createScreenCaptureIntent(MediaProjectionConfig.createConfigForDefaultDisplay())
            else manager.createScreenCaptureIntent()
            @Suppress("DEPRECATION")
            startActivityForResult(intent, 1)
        } catch (error: Exception) {
            LocalCaptureService.fail(error.message ?: "Unable to request screen capture", requestId)
            finish()
        }
    }

    @Deprecated("System activity result bridge")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode != 1) return
        if (resultCode == RESULT_OK && data != null && LocalCaptureService.requested && requestId == LocalCaptureService.requestId) {
            try {
                val service = Intent(this, LocalCaptureService::class.java).putExtra("consent", data).putExtra("requestId", requestId)
                if (Build.VERSION.SDK_INT >= 26) startForegroundService(service) else startService(service)
            } catch (error: Exception) { LocalCaptureService.fail(error.message ?: "Unable to start capture", requestId) }
        } else LocalCaptureService.fail("Screen capture permission cancelled", requestId)
        finish()
    }
}
