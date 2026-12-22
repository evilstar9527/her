package org.example.companion;

import android.accessibilityservice.*;
import android.content.*;
import android.os.*;
import android.view.accessibility.AccessibilityEvent;
import java.util.*;
import org.json.*;

// Android owns the accessibility connection. Each app has its own display host,
// callbacks, notification, HTTP request and cancel handle.
public final class Food extends AccessibilityService {
    static volatile Food active;
    final Handler main=new Handler(Looper.getMainLooper());
    final ActionLink.Client link=new ActionLink.Client(this);
    final Map<String,PhoneActions> pages=new LinkedHashMap<>();
    final ActivitySample sample=new ActivitySample(this);
    // ColorOS association prompts share a single system surface. Release
    // the launch slot as soon as the requested window is observed.
    final java.util.concurrent.atomic.AtomicReference<PhoneActions> launching=new java.util.concurrent.atomic.AtomicReference<>();
    PhoneActions latest;
    final PageTracker tracker=new PageTracker(this);
    volatile Habits habits;
    int note=100;
    boolean bound;
    int bindFailures;
    final Runnable reconnect=()->{
        if(active!=this||link.service!=null)return;
        if(bound){
            try{unbindService(link);}catch(IllegalArgumentException ignored){}
            bound=false;
        }
        bindActions();
    };
    void bindActions(){
        if(bound||active!=this)return;
        try{bound=bindService(new Intent(this,ActionLink.class),link,BIND_AUTO_CREATE);}
        catch(RuntimeException ignored){bound=false;}
        if(!bound)retryBinding();
    }
    void retryBinding(){
        main.removeCallbacks(reconnect);
        if(active==this)main.postDelayed(reconnect,Math.min(60000,2000L<<Math.min(bindFailures++,5)));
    }
    String selfCheck;
    final Runnable finishCheck=()->{
        if(selfCheck==null)return;
        boolean locked=getSystemService(android.app.KeyguardManager.class).isKeyguardLocked();
        int percent=getSystemService(BatteryManager.class).getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY);
        String battery=percent>=0 && percent<=100?"电量"+percent+"%。":"未取到电量。";
        android.util.Log.i("CompanionTasks","check finished locked="+locked);
        endCheck("手机自检完成，当时"+(locked?"已锁屏，":"未锁屏，")+battery);
    };
    void endCheck(String message){
        if(selfCheck==null)return;
        main.removeCallbacks(finishCheck);
        link.send(ActionLink.EVENT,"screen-result:"+selfCheck+":"+message,false);
        selfCheck=null;
        reportBusy();
    }
    void reportBusy(){
        link.send(ActionLink.BUSY,null,selfCheck!=null || pages.values().stream().anyMatch(a->a.id!=null));
    }
    @Override protected void onServiceConnected(){
        active=this;
        main.removeCallbacks(sample);
        main.postDelayed(sample,10000);
        habits=new Habits(this);
        refresh();
        bindActions();
    }
    @Override public void onDestroy(){
        main.removeCallbacks(sample);
        main.removeCallbacks(reconnect);
        active=null;
        onInterrupt();
        for(PhoneActions a:pages.values())a.thread.quitSafely();
        if(bound)unbindService(link);
        super.onDestroy();
    }
    @Override public void onInterrupt(){
        endCheck("已停止手机自检。");
        for(PhoneActions a:pages.values())a.control.post(()->{if(a.id!=null)a.finish("手机操作已停止。");});
    }
    @Override public void onAccessibilityEvent(AccessibilityEvent event){
        sample.observe(event);
        tracker.observe(event);
        if(event.getEventType()==AccessibilityEvent.TYPE_VIEW_CLICKED){
            if(habits!=null)habits.click(event);
            return;
        }
        for(PhoneActions a:pages.values())if(a.id!=null){
            a.observeLaunch(event);
            a.changedOnDisplay(event.getDisplayId(),String.valueOf(event.getPackageName()));
        }
    }
    @Override protected void dump(java.io.FileDescriptor fd,java.io.PrintWriter out,String[] args){
        if(args.length==1 && "pages".equals(args[0])){
            try{out.println(tracker.snapshot());}catch(Exception ignored){out.println("unavailable");}
            return;
        }
        if(args.length==1 && "navigation".equals(args[0])){
            out.println("Navigation samples="+(habits==null?-1:habits.samples()));
            return;
        }
        super.dump(fd,out,args);
    }
    void update(){main.post(this::refresh);}
    void refresh(){
        if(active!=this)return;
        Set<String> packages=new HashSet<>();
        for(PhoneActions a:pages.values()){
            String target=a.target;
            if(a.id==null || target==null)continue;
            packages.add(target);
            if(PhoneActions.knownApp(target)!=null)packages.add(PhoneActions.START_UI);
        }
        boolean browsing=pages.values().stream().anyMatch(a->a.id!=null && a.browse);
        packages.addAll(Habits.APPS);
        AccessibilityServiceInfo info=getServiceInfo();
        if(info!=null){
            info.eventTypes|=AccessibilityEvent.TYPE_VIEW_CLICKED;
            int content=AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED|AccessibilityEvent.TYPE_VIEW_TEXT_CHANGED;
            if(browsing)info.eventTypes|=content;
            else info.eventTypes&=~content;
            if(pages.values().stream().anyMatch(a->a.id!=null && a.wechat!=null))
                info.flags|=AccessibilityServiceInfo.FLAG_INCLUDE_NOT_IMPORTANT_VIEWS;
            else info.flags&=~AccessibilityServiceInfo.FLAG_INCLUDE_NOT_IMPORTANT_VIEWS;
            info.packageNames=packages.toArray(new String[0]);
            setServiceInfo(info);
        }
        reportBusy();
    }
    void run(String json,Messenger host){
        if(json.startsWith("pages?")){tracker.report(json.substring(6));return;}
        if("stop".equals(json)){onInterrupt();return;}
        if(json.startsWith("stop:")){
            String token=json.substring(5);
            if(token.equals(selfCheck))endCheck("已停止手机自检。");
            for(PhoneActions page:pages.values())page.control.post(()->{
                if(token.equals(page.id))page.finish("手机操作已停止。");
            });
            return;
        }
        String id=null;
        try{
            JSONObject request=new JSONObject(json);
            id=request.getString("id");
            if(request.optBoolean("selfCheck")){
                if(selfCheck!=null){
                    if(!selfCheck.equals(id))fail(id,"已有自检进行中。");
                    return;
                }
                selfCheck=id;
                reportBusy();
                android.util.Log.i("CompanionTasks","check started");
                main.postDelayed(finishCheck,45000);
                return;
            }
            String app=PhoneActions.canonical(request.optString("app",""));
            PhoneActions a=app.isEmpty()?latest:pages.get(app);
            if(a==null && (request.optBoolean("handoff") || app.isEmpty())){
                fail(id,"没有匹配的独立屏。");return;
            }
            if(a==null){
                pages.values().removeIf(p->{
                    if(p.id!=null || p.displayName==null || p.pageHost==null || p.pageHost.getBinder().isBinderAlive())return false;
                    p.thread.quitSafely();return true;
                });
                if(pages.size()>=6){fail(id,"六个独立屏都在使用中。");return;}
                a=new PhoneActions(this,++note);
                pages.put(app,a);
            }
            latest=a;
            PhoneActions page=a;
            page.control.post(()->page.submit(request,app,host));
        }catch(JSONException e){if(id!=null)fail(id,"无法识别任务。");}
    }
    void fail(String id,String reason){link.send(ActionLink.EVENT,"screen-result:"+id+":"+reason,false);}
    public static final class Page extends BroadcastReceiver {
        public void onReceive(Context context,Intent i){
            if(active==null)return;
            for(PhoneActions a:active.pages.values()){
                if(a.pending==null || !a.displayName.equals(i.getStringExtra("name")))continue;
                a.control.post(()->{
                    if(a.pending==null || !a.displayName.equals(i.getStringExtra("name")))return;
                    a.displayId=i.getIntExtra("display",-1);
                    a.pageHost=i.getParcelableExtra("endpoint");
                    a.awaitDisplay(a.pending,35);
                });
                return;
            }
        }
    }
}
