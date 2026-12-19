package org.example.companion;

import android.app.KeyguardManager;
import android.media.AudioDeviceInfo;
import android.media.AudioManager;
import android.os.*;
import android.view.accessibility.AccessibilityEvent;
import org.json.JSONObject;

// Never inspect text, nodes or virtual displays. No wakelock or offline queue.
final class ActivitySample implements Runnable {
    private final Food owner;
    private String app="other";
    private long observed;
    private int window=-1;
    ActivitySample(Food owner){this.owner=owner;}
    void observe(AccessibilityEvent e){
        if(e.getDisplayId()!=0 || e.getEventType()!=AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED)return;
        window=e.getWindowId();
        observed=SystemClock.elapsedRealtime();
        switch(String.valueOf(e.getPackageName())){
            case "com.tencent.mm":app="chat";break;
            case "com.ss.android.lark":app="work";break;
            case "com.tencent.qqmusic":app="music";break;
            case "tv.danmaku.bili":app="video";break;
            case "is.follow":app="feed";break;
            case "com.xingin.xhs":app="read";break;
            case "com.sankuai.meituan":app="food";break;
            case "com.jingdong.app.mall":app="shop";break;
            default:app="other";
        }
    }
    private boolean headset(){
        for(AudioDeviceInfo device:owner.getSystemService(AudioManager.class).getDevices(AudioManager.GET_DEVICES_OUTPUTS)){
            switch(device.getType()){
                case AudioDeviceInfo.TYPE_BLUETOOTH_A2DP:
                case AudioDeviceInfo.TYPE_BLE_HEADSET:
                case AudioDeviceInfo.TYPE_USB_HEADSET:
                case AudioDeviceInfo.TYPE_WIRED_HEADSET:
                case AudioDeviceInfo.TYPE_WIRED_HEADPHONES:return true;
            }
        }
        return false;
    }
    public void run(){
        try{
            String screen=owner.getSystemService(KeyguardManager.class).isKeyguardLocked()?"locked":
                owner.getSystemService(PowerManager.class).isInteractive()?"open":"off";
            if(!screen.equals("open") || SystemClock.elapsedRealtime()-observed>120000)app="other";
            if(!app.equals("other") && owner.getWindows().stream().noneMatch(w->
                    w.getDisplayId()==0 && w.isActive() && w.getId()==window))app="other";
            JSONObject sample=new JSONObject().put("screen",screen).put("app",app)
                .put("charging",owner.getSystemService(BatteryManager.class).isCharging())
                .put("headset",headset()).put("at",System.currentTimeMillis());
            owner.link.send(ActionLink.EVENT,"activity:"+sample,false);
        }catch(Exception ignored){}
        owner.main.postDelayed(this,90000);
    }
}
