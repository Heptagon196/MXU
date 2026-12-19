package io.github.heptagon196.fgaa;

import android.app.Activity;
import android.os.Bundle;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.view.MotionEvent;
import android.view.View;

/** Debug-only target: proves separate-display rendering and coordinate-addressed input. */
public final class VirtualDisplayProbeActivity extends Activity {
    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        setContentView(new View(this) {
            private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
            private int touches = 0;
            private float x, y;
            @Override protected void onDraw(Canvas canvas) {
                canvas.drawColor(touches == 0 ? Color.rgb(25, 60, 110) : Color.rgb(0, 130, 70));
                paint.setColor(Color.WHITE); paint.setTextSize(36);
                canvas.drawText("FGAA virtual display probe", 50, 80, paint);
                canvas.drawText("Display " + getDisplay().getDisplayId() + " / " + getWidth() + " x " + getHeight(), 50, 140, paint);
                canvas.drawText("Touches: " + touches + " at " + (int)x + ", " + (int)y, 50, 200, paint);
                if (touches > 0) canvas.drawCircle(x, y, 20, paint);
            }
            @Override public boolean onTouchEvent(MotionEvent event) {
                StringBuilder trace = new StringBuilder("display=").append(getDisplay().getDisplayId())
                    .append(" action=").append(event.getActionMasked()).append(" index=").append(event.getActionIndex());
                for (int i = 0; i < event.getPointerCount(); i++) {
                    trace.append(" pointer=").append(event.getPointerId(i)).append(":")
                        .append((int)event.getX(i)).append(",").append((int)event.getY(i));
                }
                android.util.Log.i("FGAAProbe", trace.toString());
                if (event.getActionMasked() == MotionEvent.ACTION_UP) {
                    touches++; x = event.getX(); y = event.getY(); invalidate();
                }
                return true;
            }
        });
    }
}
