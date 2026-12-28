package io.github.heptagon196.fgaa;
import android.os.ParcelFileDescriptor;
import android.view.Surface;
import io.github.heptagon196.fgaa.ILocalShizukuForegroundObserver;

interface ILocalShizukuService {
    void destroy() = 16777114;
    String attach(IBinder owner) = 1;
    String startCapture(int preferredTier) = 2;
    String stopCapture(long generation) = 3;
    String status() = 4;
    ParcelFileDescriptor frame(long generation) = 5;
    String touch(long generation, int method, int contact, int x, int y, int width, int height) = 6;
    String cancelTouches(long generation) = 7;
    String grantOwnOverlayPermission() = 8;
    String pressKey(long generation, int keyCode) = 9;
    String launchGame(String packageName) = 10;
    void setForegroundObserver(ILocalShizukuForegroundObserver observer, String targetPackage) = 11;
    String startCaptureWithSurface(int preferredTier, in Surface surface, int captureWidth, int captureHeight) = 12;
    String updateCaptureSurface(long generation, in Surface surface, int captureWidth, int captureHeight) = 13;
    ParcelFileDescriptor frameIfChanged(long generation, long lastSequence, out String[] outStatus) = 14;
    String setMirrorSurfaceAttached(long generation, boolean attached, in Surface surface) = 15;
}
