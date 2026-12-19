package org.example.companion;

import android.app.*;
import android.app.job.*;
import android.content.*;
import android.os.*;
import android.provider.Settings;
import android.view.accessibility.AccessibilityManager;
import android.accessibilityservice.AccessibilityServiceInfo;

// Check actual bindings. A configured service can be in ColorOS's crashed list.
public final class Health extends BroadcastReceiver {
    static final int NOTE=85;
    static boolean live(Context c,Class<?> type){
        if(type==Food.class ? !ActionLink.connected() : PowerBridge.active==null)return false;
        for(AccessibilityServiceInfo info:c.getSystemService(AccessibilityManager.class)
                .getEnabledAccessibilityServiceList(AccessibilityServiceInfo.FEEDBACK_ALL_MASK)){
            if(new ComponentName(c,type).equals(ComponentName.unflattenFromString(info.getId())))return true;
        }
        return false;
    }
    static boolean screen(Context c){
        Messenger host=PhoneActions.endpoint;
        return host!=null && host.getBinder().isBinderAlive() && PhoneActions.available(PhoneActions.workspace(c));
    }
    static String label(boolean ok){return ok?"已连接":"未连接";}
    static void show(Talk c){
        new AlertDialog.Builder(c).setTitle("服务健康检查")
            .setMessage("默认助理    "+(c.isAssistant()?"her":"其他")+"\n长按电源键    "+label(live(c,PowerBridge.class))+
                "\n手机操作    "+label(live(c,Food.class))+"\n独立屏    "+label(screen(c))+"\n通知感知    "+label(Inbox.active!=null)+
                "\n\n服务断开时，可在无障碍设置里重新开关对应服务。重启后请连接已配对的 Mac，让它恢复独立屏。")
            .setPositiveButton("无障碍设置",(d,i)->c.startActivity(new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)))
            .setNegativeButton("关闭",null).show();
    }
    static void check(Context c){
        Inbox.reconnect(c);
        NotificationManager nm=c.getSystemService(NotificationManager.class);
        boolean power=live(c,PowerBridge.class),food=live(c,Food.class);
        if(power && food && screen(c)){nm.cancel(NOTE);return;}
        if(!c.getSharedPreferences(PhoneActions.WORKSPACE,0).contains("display"))return;
        String msg=!power?"长按唤起未连接":!food?"手机操作未连接":"独立屏未连接，请连接已配对的 Mac";
        PendingIntent open=PendingIntent.getActivity(c,NOTE,new Intent(c,Talk.class).setAction("org.example.companion.HEALTH"),PendingIntent.FLAG_IMMUTABLE);
        nm.notify(NOTE,Messages.note(c,"her 服务检查").setOnlyAlertOnce(true)
            .setContentText(msg).setContentIntent(open).setAutoCancel(true).build());
    }
    // Android schedules standby checks even when the Mac is unavailable.
    // Do not open the mic, bring up a window or re-enable revoked permissions.
    static void schedule(Context c){
        try{
            JobScheduler jobs=c.getSystemService(JobScheduler.class);
            if(jobs.getPendingJob(NOTE)==null)
                jobs.schedule(new JobInfo.Builder(NOTE,new ComponentName(c,Standby.class))
                    .setPeriodic(15*60*1000L).setPersisted(true).build());
        }catch(RuntimeException ignored){}
    }
    public static final class Standby extends JobService {
        public boolean onStartJob(JobParameters params){
            if(Call.live==null && !ActionLink.busy){
                Inbox.reconnect(this);
                if(!live(this,PowerBridge.class) || !live(this,Food.class))check(this);
            }
            return false;
        }
        public boolean onStopJob(JobParameters params){return false;}
    }
    public void onReceive(Context c,Intent i){
        schedule(c);
        PendingResult result=goAsync();
        new Handler(Looper.getMainLooper()).postDelayed(()->{
            try{check(c);}finally{result.finish();}
        },5000);
    }
    public static final class Probe extends BroadcastReceiver {
        public void onReceive(Context c,Intent i){
            if(i.getBooleanExtra("taskProbe",false)){
                setResultCode(ActionLink.channel!=null && ActionLink.channel.online?1:0);
                return;
            }
            if(i.getBooleanExtra("inboxProbe",false)){setResultCode(Inbox.active!=null?1:0);return;}
            if(i.getBooleanExtra("transferProbe",false) && screen(c)){
                PendingResult pending=goAsync();
                PhoneActions.transfer(PhoneActions.endpoint,PhoneActions.workspace(c),null,result->{
                    pending.setResultCode(result);pending.finish();
                });
                return;
            }
            if(Inbox.active==null)Inbox.reconnect(c);
            int flags=16|(live(c,PowerBridge.class)?1:0)|(live(c,Food.class)?2:0)|(screen(c)?4:0)|
                (Call.live!=null || ActionLink.busy?8:0);
            if((flags&7)==7)c.getSystemService(NotificationManager.class).cancel(NOTE);
            setResultCode(flags);
        }
    }
}
