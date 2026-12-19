package io.github.heptagon196.fgaa

import android.opengl.EGL14
import android.opengl.EGLExt
import android.opengl.GLES20
import android.view.Surface
import java.nio.ByteBuffer
import java.nio.ByteOrder

/** Draws existing BGR frames into the codec surface; never captures another display. */
internal class VideoInputSurface(private val surface: Surface, private val width: Int, private val height: Int) : AutoCloseable {
    private var display = EGL14.EGL_NO_DISPLAY
    private var context = EGL14.EGL_NO_CONTEXT
    private var window = EGL14.EGL_NO_SURFACE
    private var program = 0
    private var texture = 0
    private val pixels = ByteBuffer.allocateDirect(width * height * 3)
    private val vertices = ByteBuffer.allocateDirect(16 * 4).order(ByteOrder.nativeOrder()).asFloatBuffer().apply {
        put(floatArrayOf(-1f,-1f,0f,1f, 1f,-1f,1f,1f, -1f,1f,0f,0f, 1f,1f,1f,0f)); position(0)
    }
    init {
        try {
            display = EGL14.eglGetDisplay(EGL14.EGL_DEFAULT_DISPLAY)
            check(display != EGL14.EGL_NO_DISPLAY)
            check(EGL14.eglInitialize(display, IntArray(2), 0, IntArray(2), 0))
            val configs = arrayOfNulls<android.opengl.EGLConfig>(1)
            val count = IntArray(1)
            check(EGL14.eglChooseConfig(display, intArrayOf(EGL14.EGL_RED_SIZE,8,EGL14.EGL_GREEN_SIZE,8,EGL14.EGL_BLUE_SIZE,8,EGL14.EGL_RENDERABLE_TYPE,EGL14.EGL_OPENGL_ES2_BIT,EGL14.EGL_SURFACE_TYPE,EGL14.EGL_WINDOW_BIT,0x3142,1,EGL14.EGL_NONE),0,configs,0,1,count,0) && count[0] > 0)
            context = EGL14.eglCreateContext(display, configs[0], EGL14.EGL_NO_CONTEXT, intArrayOf(EGL14.EGL_CONTEXT_CLIENT_VERSION,2,EGL14.EGL_NONE),0)
            check(context != EGL14.EGL_NO_CONTEXT)
            window = EGL14.eglCreateWindowSurface(display,configs[0],surface,intArrayOf(EGL14.EGL_NONE),0)
            check(window != EGL14.EGL_NO_SURFACE)
            check(EGL14.eglMakeCurrent(display,window,window,context))
            val vertex = shader(GLES20.GL_VERTEX_SHADER,"attribute vec2 pos; attribute vec2 uv; varying vec2 tex; void main(){gl_Position=vec4(pos,0.,1.);tex=uv;}")
            val fragment = try { shader(GLES20.GL_FRAGMENT_SHADER,"precision mediump float; varying vec2 tex; uniform sampler2D frame; void main(){gl_FragColor=vec4(texture2D(frame,tex).bgr,1.);}") } catch (e: Throwable) { GLES20.glDeleteShader(vertex); throw e }
            try {
                program = GLES20.glCreateProgram()
                GLES20.glAttachShader(program,vertex); GLES20.glAttachShader(program,fragment); GLES20.glLinkProgram(program)
                val linked=IntArray(1); GLES20.glGetProgramiv(program,GLES20.GL_LINK_STATUS,linked,0)
                check(linked[0] != 0) { GLES20.glGetProgramInfoLog(program) }
            } finally { GLES20.glDeleteShader(vertex); GLES20.glDeleteShader(fragment) }
            GLES20.glUseProgram(program)
            val pos=GLES20.glGetAttribLocation(program,"pos"); val uv=GLES20.glGetAttribLocation(program,"uv")
            vertices.position(0); GLES20.glVertexAttribPointer(pos,2,GLES20.GL_FLOAT,false,16,vertices); GLES20.glEnableVertexAttribArray(pos)
            vertices.position(2); GLES20.glVertexAttribPointer(uv,2,GLES20.GL_FLOAT,false,16,vertices); GLES20.glEnableVertexAttribArray(uv)
            val ids=IntArray(1); GLES20.glGenTextures(1,ids,0); texture=ids[0]
            GLES20.glActiveTexture(GLES20.GL_TEXTURE0); GLES20.glBindTexture(GLES20.GL_TEXTURE_2D,texture)
            GLES20.glUniform1i(GLES20.glGetUniformLocation(program,"frame"),0)
            GLES20.glTexParameteri(GLES20.GL_TEXTURE_2D,GLES20.GL_TEXTURE_MIN_FILTER,GLES20.GL_NEAREST)
            GLES20.glTexParameteri(GLES20.GL_TEXTURE_2D,GLES20.GL_TEXTURE_MAG_FILTER,GLES20.GL_NEAREST)
            GLES20.glTexParameteri(GLES20.GL_TEXTURE_2D,GLES20.GL_TEXTURE_WRAP_S,GLES20.GL_CLAMP_TO_EDGE)
            GLES20.glTexParameteri(GLES20.GL_TEXTURE_2D,GLES20.GL_TEXTURE_WRAP_T,GLES20.GL_CLAMP_TO_EDGE)
            GLES20.glPixelStorei(GLES20.GL_UNPACK_ALIGNMENT,1)
            GLES20.glTexImage2D(GLES20.GL_TEXTURE_2D,0,GLES20.GL_RGB,width,height,0,GLES20.GL_RGB,GLES20.GL_UNSIGNED_BYTE,null)
            GLES20.glViewport(0,0,width,height)
            check(GLES20.glGetError() == GLES20.GL_NO_ERROR)
        } catch (e: Throwable) { close(); throw e }
    }
    private fun shader(type: Int, source: String): Int {
        val shader=GLES20.glCreateShader(type)
        GLES20.glShaderSource(shader,source); GLES20.glCompileShader(shader)
        val compiled=IntArray(1); GLES20.glGetShaderiv(shader,GLES20.GL_COMPILE_STATUS,compiled,0)
        if(compiled[0] == 0) { val message=GLES20.glGetShaderInfoLog(shader); GLES20.glDeleteShader(shader); error(message) }
        return shader
    }
    fun append(bgr: ByteArray, timeNs: Long) {
        pixels.clear(); pixels.put(bgr); pixels.flip()
        GLES20.glTexSubImage2D(GLES20.GL_TEXTURE_2D,0,0,0,width,height,GLES20.GL_RGB,GLES20.GL_UNSIGNED_BYTE,pixels)
        GLES20.glDrawArrays(GLES20.GL_TRIANGLE_STRIP,0,4)
        check(GLES20.glGetError() == GLES20.GL_NO_ERROR) { "Video frame rendering failed" }
        check(EGLExt.eglPresentationTimeANDROID(display,window,timeNs))
        check(EGL14.eglSwapBuffers(display,window)) { "Video frame submission failed" }
    }
    override fun close() {
        if (display != EGL14.EGL_NO_DISPLAY) {
            if (context != EGL14.EGL_NO_CONTEXT && window != EGL14.EGL_NO_SURFACE) {
                EGL14.eglMakeCurrent(display,window,window,context)
                if(texture != 0) GLES20.glDeleteTextures(1,intArrayOf(texture),0)
                if(program != 0) GLES20.glDeleteProgram(program)
            }
            EGL14.eglMakeCurrent(display,EGL14.EGL_NO_SURFACE,EGL14.EGL_NO_SURFACE,EGL14.EGL_NO_CONTEXT)
            if(window != EGL14.EGL_NO_SURFACE) EGL14.eglDestroySurface(display,window)
            if(context != EGL14.EGL_NO_CONTEXT) EGL14.eglDestroyContext(display,context)
            EGL14.eglReleaseThread(); EGL14.eglTerminate(display)
        }
        display=EGL14.EGL_NO_DISPLAY; context=EGL14.EGL_NO_CONTEXT; window=EGL14.EGL_NO_SURFACE
        texture=0; program=0
        surface.release()
    }
}
