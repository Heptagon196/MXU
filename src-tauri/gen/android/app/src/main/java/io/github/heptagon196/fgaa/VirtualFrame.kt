package io.github.heptagon196.fgaa

import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.InputStream
import java.io.OutputStream

/** Immutable, tightly packed BGR snapshot; the pipe header is independent of Binder. */
data class VirtualFrame(val generation: Long, val sequence: Long, val width: Int, val height: Int, val bgr: ByteArray) {
    fun write(output: OutputStream) {
        DataOutputStream(output).apply {
            writeInt(0x46474131) // FGA1
            writeLong(generation); writeLong(sequence)
            writeInt(width); writeInt(height); writeInt(bgr.size)
            write(bgr); flush()
        }
    }

    companion object {
        fun validDimensions(width: Int, height: Int): Boolean =
            width in 320..4096 && height in 320..4096 && width.toLong() * height <= 4_194_304

        fun read(input: InputStream, expectedGeneration: Long, reusable: ByteArray? = null): VirtualFrame {
            val stream = DataInputStream(input)
            check(stream.readInt() == 0x46474131) { "Invalid virtual frame protocol" }
            val generation = stream.readLong()
            check(generation == expectedGeneration) { "Virtual frame session changed" }
            val sequence = stream.readLong()
            check(sequence > 0) { "Invalid virtual frame sequence" }
            val width = stream.readInt(); val height = stream.readInt(); val size = stream.readInt()
            check(validDimensions(width, height) &&
                size.toLong() == width.toLong() * height * 3) { "Invalid virtual frame dimensions" }
            val bgr = reusable?.takeIf { it.size == size } ?: ByteArray(size)
            stream.readFully(bgr)
            check(stream.read() == -1) { "Unexpected virtual frame payload" }
            return VirtualFrame(generation, sequence, width, height, bgr)
        }
    }
}
