package io.github.heptagon196.fgaa

/** Bounded native handoff: results remain available if completion precedes the JNI reply. */
internal class OverlayDetectionResults {
    private val results = LinkedHashMap<Long, String>()
    @Synchronized fun put(taskId: Long, result: String) {
        results[taskId] = result
        while (results.size > 8) results.remove(results.keys.first())
    }
    @Synchronized fun get(taskId: Long): String? = results[taskId]
}
