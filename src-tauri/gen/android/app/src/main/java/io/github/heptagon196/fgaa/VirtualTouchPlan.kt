package io.github.heptagon196.fgaa

/** Plan first, inject once, then commit. POINTER_UP still includes the lifted pointer. */
data class VirtualTouchPlan(val action: Int, val points: Map<Int, TouchPoint>, val next: Map<Int, TouchPoint>) {
    companion object {
        fun create(
            args: LocalTouchArgs,
            width: Int,
            height: Int,
            displayId: Int,
            active: Map<Int, TouchPoint>,
            allowDefaultDisplay: Boolean = false,
        ): VirtualTouchPlan {
            if (allowDefaultDisplay) {
                require(displayId == 0) { "Default-display input must target display 0" }
            } else {
                require(displayId > 0) { "Virtual input requires a non-default display" }
            }
            LocalTouchValidation.error(args, width, height, active, 10, displayId)?.let { throw IllegalArgumentException(it) }
            val points = active.toSortedMap().apply { put(args.contact, TouchPoint(args.x, args.y)) }
            val index = points.keys.indexOf(args.contact)
            val action = when (args.method) {
                6 -> if (active.isEmpty()) 0 else 5 or (index shl 8) // DOWN / POINTER_DOWN
                7 -> 2 // MOVE
                else -> if (active.size == 1) 1 else 6 or (index shl 8) // UP / POINTER_UP
            }
            val next = points.toSortedMap().apply { if (args.method == 8) remove(args.contact) }
            return VirtualTouchPlan(action, points, next)
        }
    }
}
