package org.example.companion;

import android.app.*;
import android.content.*;
import android.os.*;
import android.service.notification.*;
import java.util.*;
import java.util.regex.Pattern;

// No notification payload is written to disk or streamed to the relay.
public final class Inbox extends NotificationListenerService {
    static Inbox active;
    static long retryAfter;
    static boolean reconnect(Context c){
        ComponentName component=new ComponentName(c,Inbox.class);
        try{
            if(!c.getSystemService(NotificationManager.class).isNotificationListenerAccessGranted(component))return false;
            long now=SystemClock.elapsedRealtime();
            if(active==null && now>=retryAfter){
                retryAfter=now+60000;
                requestRebind(component);
            }
            return true;
        }catch(RuntimeException e){return false;}
    }
    static final long TTL=3600000;
    static final Pattern SECRET=Pattern.compile("验证码|动态码|校验码|密码|口令|授权码|安全码|付款码|登录|银行卡|转账|支付|秘钥|密钥|验证码|确认发送|确认执行|one.time|otp|password|token|passcode|\\d{4,}|https?://|@",Pattern.CASE_INSENSITIVE);
    final LinkedHashMap<String,Preview> rows=new LinkedHashMap<>();
    final Handler timer=new Handler(Looper.getMainLooper());
    static class Preview {
        String app,pkg,text;
        long at;
    }
    public void onListenerConnected(){
        active=this;
        try{
            StatusBarNotification[] list=getActiveNotifications();
            if(list!=null){
                Arrays.sort(list,Comparator.comparingLong(StatusBarNotification::getPostTime));
                for(StatusBarNotification n:list)onNotificationPosted(n);
            }
        }catch(RuntimeException ignored){}
    }
    public void onListenerDisconnected(){clear();reconnect(this);}
    public void onDestroy(){clear();super.onDestroy();}
    void clear(){
        if(active==this)active=null;
        rows.clear();timer.removeCallbacksAndMessages(null);
    }
    final Runnable purge=()->prune();
    void prune(){
        long now=System.currentTimeMillis();
        rows.values().removeIf(n->now-n.at>=TTL);
        timer.removeCallbacks(purge);
        if(!rows.isEmpty())timer.postDelayed(purge,60000);
    }
    static String text(CharSequence s){
        return s==null?"":s.toString().replaceAll("[<>\\p{C}\\s]+"," ").trim();
    }
    public void onNotificationRemoved(StatusBarNotification sbn){
        if(sbn!=null)rows.remove(sbn.getKey());
    }
    public void onNotificationPosted(StatusBarNotification sbn){
        if(sbn==null || !sbn.getUser().equals(android.os.Process.myUserHandle()))return;
        rows.remove(sbn.getKey());
        try{
            String pkg=sbn.getPackageName();
            Notification n=sbn.getNotification();
            long age=System.currentTimeMillis()-sbn.getPostTime();
            if(pkg.equals(getPackageName()) || age<0 || age>=TTL || n.visibility==Notification.VISIBILITY_SECRET ||
                (n.flags & (Notification.FLAG_GROUP_SUMMARY|Notification.FLAG_FOREGROUND_SERVICE))!=0)return;
            Preview p=new Preview();
            p.at=sbn.getPostTime();p.pkg=pkg;
            p.app=pkg;
            try{p.app=text(getPackageManager().getApplicationLabel(getPackageManager().getApplicationInfo(pkg,0)));}
            catch(Exception ignored){}
            if(pkg.equals("com.tencent.mm"))p.app="微信";
            if(pkg.equals("tv.danmaku.bili"))p.app="哔哩哔哩";
            String title=text(n.extras.getCharSequence(Notification.EXTRA_TITLE));
            String body=text(n.extras.getCharSequence(Notification.EXTRA_TEXT));
            String line=(title+" "+body).trim();
            if(line.isEmpty() || SECRET.matcher(line+p.app).find())return;
            p.text=line.substring(0,Math.min(36,line.length()));
            rows.put(sbn.getKey(),p);
            while(rows.size()>50)rows.remove(rows.keySet().iterator().next());
            prune();
        }catch(RuntimeException ignored){}
    }
    static String read(Context c,String filter){
        if(c.getSystemService(KeyguardManager.class).isKeyguardLocked())return "解锁后我再帮你看通知。";
        Inbox a=active;
        if(a==null)return reconnect(c)?"通知服务正在重连。":"通知使用权已关闭。";
        a.prune();
        StringBuilder out=new StringBuilder();
        int count=0;
        ArrayList<Preview> list=new ArrayList<>(a.rows.values());
        Collections.reverse(list);
        for(Preview p:list){
            if(!filter.isEmpty() && !filter.equalsIgnoreCase(p.app))continue;
            String line=p.app+"，"+p.text+"。";
            if(out.length()+line.length()>94)break;
            out.append(line);
            if(++count==3)break;
        }
        return count==0?"近一小时没有可读的相关通知预览。":out.toString();
    }
}
