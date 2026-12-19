package org.example.companion;
import android.service.quicksettings.TileService;
import android.app.PendingIntent;
import android.os.Build;
import android.content.Intent;

public class Tile extends TileService {
    public void onClick() {
        if (isLocked()) unlockAndRun(this::open); else open();
    }
    private void open() {
        Intent i = Main.voice(this);
        if (Build.VERSION.SDK_INT >= 34)
            startActivityAndCollapse(PendingIntent.getActivity(this,0,i,PendingIntent.FLAG_IMMUTABLE));
        else startActivityAndCollapse(i);
    }
}
