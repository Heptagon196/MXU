package io.github.heptagon196.fgaa

import app.tauri.annotation.InvokeArg

@InvokeArg
class LocalGestureArgs {
    var displayId: Int = 0
    var width: Int = 0
    var height: Int = 0
    var x: Int = 0
    var y: Int = 0
    var endX: Int = 0
    var endY: Int = 0
    var durationMs: Int = 50
}

object LocalGestureValidation {
    fun error(args: LocalGestureArgs, width: Int, height: Int): String? = when {
        args.displayId != 0 -> "Local accessibility input only supports the default display"
        width <= 0 || height <= 0 || args.width != width || args.height != height -> "Display dimensions changed; capture a new frame"
        args.durationMs !in 1..10000 -> "Gesture duration must be between 1 and 10000 milliseconds"
        args.x !in 0 until width || args.endX !in 0 until width ||
            args.y !in 0 until height || args.endY !in 0 until height -> "Gesture coordinates are outside the frame"
        else -> null
    }
}
