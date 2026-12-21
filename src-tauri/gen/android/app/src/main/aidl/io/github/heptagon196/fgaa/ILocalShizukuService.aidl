package io.github.heptagon196.fgaa;
import android.os.ParcelFileDescriptor;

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
}
