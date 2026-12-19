package io.github.heptagon196.fgaa

import android.app.Activity
import android.os.Bundle
import android.widget.MediaController
import android.widget.VideoView
import android.widget.FrameLayout
import android.view.Gravity
import java.io.File

/** Plays only completed recordings owned by this app. No exported URI or arbitrary path input. */
class RecordingPlaybackActivity : Activity() {
    private lateinit var video: VideoView
    private var position = 0
    companion object {
        fun recordingFile(context: android.content.Context, name: String): File {
            require(name.matches(Regex("recording-[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}\\.mp4")))
            val root = FgaStorageLocation.localRoot(context).resolve("recordings").toFile().canonicalFile
            val file = File(root, name).canonicalFile
            check(file.parentFile == root && file.isFile) { "Recording is unavailable" }
            return file
        }
    }
    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        window.statusBarColor = android.graphics.Color.BLACK
        window.navigationBarColor = android.graphics.Color.BLACK
        val file = try { recordingFile(this, intent.getStringExtra("recording").orEmpty()) } catch (_: Exception) { finish(); return }
        position = state?.getInt("position") ?: 0
        val frame = FrameLayout(this).apply { setBackgroundColor(android.graphics.Color.BLACK) }
        video = VideoView(this)
        frame.addView(video, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT, Gravity.CENTER))
        setContentView(frame)
        val controls = MediaController(this)
        controls.setAnchorView(video); video.setMediaController(controls)
        video.setOnPreparedListener { video.seekTo(position); video.start() }
        video.setVideoPath(file.path)
    }
    override fun onPause() { if (::video.isInitialized) { position = video.currentPosition; video.pause() }; super.onPause() }
    override fun onResume() { super.onResume(); if (::video.isInitialized) { video.seekTo(position); video.start() } }
    override fun onSaveInstanceState(state: Bundle) { if (::video.isInitialized) state.putInt("position", video.currentPosition); super.onSaveInstanceState(state) }
    override fun onDestroy() { if (::video.isInitialized) video.stopPlayback(); super.onDestroy() }
}

