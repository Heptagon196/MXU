package io.github.heptagon196.fgaa;
import android.os.ParcelFileDescriptor;
import android.view.Surface;

interface IVirtualDisplayService {
    void destroy() = 16777114;
    String attach(IBinder owner) = 1;
    String createDisplay(int width, int height, int density) = 2;
    String releaseDisplay(long generation) = 3;
    String status() = 4;
    ParcelFileDescriptor frame(long generation) = 5;
    String touch(long generation, int method, int contact, int x, int y, int width, int height) = 6;
    String cancelTouches(long generation) = 7;
    String launchGame(long generation, String packageName) = 8;
    String createDisplayWithMode(int width, int height, int density, boolean compatibleOnly) = 9;
    String pressKey(long generation, int keyCode) = 10;
    String attachCaptureSurface(long generation, in Surface surface) = 11;
    String detachCaptureSurface(long generation) = 12;
    ParcelFileDescriptor frameIfChanged(long generation, long lastSequence, out String[] outStatus) = 13;
}
