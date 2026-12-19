package io.github.heptagon196.fgaa

import app.tauri.annotation.InvokeArg

@InvokeArg
class LocalTouchArgs {
    var displayId = 0
    var width = 0
    var height = 0
    var method = 6
    var contact = 0
    var x = 0
    var y = 0
    var requiresCapture = false
    var captureSession = -1
    var inputGeneration = 0L
}

data class TouchPoint(val x: Int, val y: Int)

/** Validate without mutating: only a completed Android gesture commits its next state. */
object LocalTouchValidation {
    fun error(args: LocalTouchArgs, width: Int, height: Int, active: Map<Int, TouchPoint>, maxContacts: Int, expectedDisplayId: Int = 0): String? = when {
        args.displayId != expectedDisplayId -> "Touch display does not match the input session"
        width <= 0 || height <= 0 || width != args.width || height != args.height -> "Display dimensions changed; capture a new frame"
        args.method !in 6..8 -> "Unsupported touch method"
        args.contact !in 0..15 -> "Invalid touch contact"
        args.x !in 0 until width || args.y !in 0 until height -> "Touch coordinates are outside the frame"
        args.method == 6 && args.contact in active -> "Touch contact is already down"
        args.method != 6 && args.contact !in active -> "Touch contact is not down"
        args.method == 6 && active.size >= maxContacts -> "Too many active touch contacts"
        else -> null
    }
}
