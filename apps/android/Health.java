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
    static String displayState(Context c){
        SharedPreferences p=c.getSharedPreferences(PhoneActions.WORKSPACE,0);
        if(!p.contains("display"))return "unconfigured";
        if(p.getInt("boot",-2)!=PhoneActions.boot(c))return "reboot";
        Messenger host=PhoneActions.endpoint;
        if(host==null||!host.getBinder().isBinderAlive())return "detached";
        android.view.Display d=PhoneActions.workspace(c);
        if(d==null)return "missing";
        return PhoneActions.available(d)?"ready":"sleeping";
    }
    static boolean screen(Context c){
        Messenger host=PhoneActions.endpoint;
        return host!=null && host.getBinder().isBinderAlive() && PhoneActions.available(PhoneActions.workspace(c));
    }
    static String displayLabel(Context c){
        switch(displayState(c)){
            case "ready": return "可用";
            case "sleeping": return "休眠中";
            case "reboot": return "重启后待恢复";
            case "detached": return "等待重新绑定";
            case "missing": return "显示已失效";
            default: return "尚未配置";
        }
    }
    static String label(boolean ok){return ok?"已连接":"未连接";}
    static void show(Talk c){
        Sheet sheet=new Sheet(c).setTitle("手机服务");
        android.widget.LinearLayout list=sheet.box(true);
        android.widget.LinearLayout card=sheet.card(list);
        StatusPanel.row(sheet,card,"默认助理","",c.isAssistant()?"her":"其他",c.isAssistant()?Dawn.GREEN:Dawn.MUTED);
        boolean[] state={live(c,PowerBridge.class),live(c,Food.class),screen(c),Inbox.active!=null};
        String[] names={"长按电源键","手机操作","独立屏","通知感知"};
        for(int i=0;i<state.length;i++)StatusPanel.row(sheet,card,names[i],"",i==2?displayLabel(c):label(state[i]),state[i]?Dawn.GREEN:Sheet.AMBER);
        if(!state[0]||!state[1]||!state[2]){
            sheet.gap(list,14);
            list.addView(sheet.type("独立屏休眠时无需操作。若持续未连接，请连接已配对的 Mac 以自动恢复。手机操作需要已授权的无障碍服务。",14,Dawn.MUTED,false));
        }
        sheet.setView(list)
            .setPositiveButton("无障碍设置",(d,i)->c.startActivity(new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)))
            .setNegativeButton("关闭",null).show();
    }
    static void check(Context c){
        Inbox.reconnect(c);
        NotificationManager nm=c.getSystemService(NotificationManager.class);
        boolean power=live(c,PowerBridge.class),food=live(c,Food.class);
        if(power && food && (screen(c)||"sleeping".equals(displayState(c)))){nm.cancel(NOTE);return;}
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
                if(ActionLink.channel!=null&&live(this,Food.class))ActionLink.channel.repair();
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
            if(i.getBooleanExtra("readingProbe",false)){
                PendingResult pending=goAsync();
                new Thread(()->{try{pending.setResultCode(ReadingCache.probe(c)?1:0);}finally{pending.finish();}}).start();
                return;
            }
            if(i.getBooleanExtra("displayProbe",false)){
                setResultData(displayState(c));
                setResultCode(Call.live!=null||ActionLink.busy?8:live(c,Food.class)?2:0);
                return;
            }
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
            if(ActionLink.channel!=null&&live(c,Food.class))ActionLink.channel.repair();
            if(Inbox.active==null)Inbox.reconnect(c);
            int flags=16|(live(c,PowerBridge.class)?1:0)|(live(c,Food.class)?2:0)|(screen(c)?4:0)|
                (Call.live!=null || ActionLink.busy?8:0);
            if((flags&7)==7)c.getSystemService(NotificationManager.class).cancel(NOTE);
            setResultCode(flags);
        }
    }
}
