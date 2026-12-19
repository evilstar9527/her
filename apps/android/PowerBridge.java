package org.example.companion;

import android.accessibilityservice.AccessibilityService;
import android.app.KeyguardManager;
import android.app.role.RoleManager;
import android.content.Intent;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;
import android.util.Log;
import android.view.accessibility.AccessibilityEvent;

public final class PowerBridge extends AccessibilityService {
    private final Handler handler = new Handler(Looper.getMainLooper());
    private long last;
    static PowerBridge active;
    // ColorOS may reuse an overlay window ID for several real presses.
    private static final int DEBOUNCE_MS=650;

    private boolean eligible(){
        return getSystemService(PowerManager.class).isInteractive()
            && !getSystemService(KeyguardManager.class).isKeyguardLocked()
            && getSystemService(RoleManager.class).isRoleHeld(RoleManager.ROLE_ASSISTANT);
    }
    @Override protected void onServiceConnected(){ active=this; VoiceBar.show(); Log.i("CompanionPower","connected"); }
    @Override public void onAccessibilityEvent(AccessibilityEvent event){
        if(event.getEventType()!=AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED ||
           !"com.heytap.speechassist".contentEquals(String.valueOf(event.getPackageName()))) return;
        String type=String.valueOf(event.getClassName());
        if(!"android.view.ViewGroup".equals(type) || !eligible())return;
        long now=SystemClock.elapsedRealtime();
        if(last!=0 && now-last<DEBOUNCE_MS)return;
        last=now;
        Log.i("CompanionPower","overlay matched");
        handler.postDelayed(()->{
            if(!eligible())return;
            boolean dismissed=performGlobalAction(GLOBAL_ACTION_BACK);
            Log.i("CompanionPower","dismissed="+dismissed);
            // A missing back handler should not swallow an otherwise valid wake.
            handler.postDelayed(()->{
                if(!eligible())return;
                Log.i("CompanionPower","launch");
                startActivity(Main.voice(this));
            },140);
        },160);
    }
    @Override public void onInterrupt(){ handler.removeCallbacksAndMessages(null); }
    @Override public void onDestroy(){ if(active==this){VoiceBar.hide();active=null;} onInterrupt(); super.onDestroy(); }
}
