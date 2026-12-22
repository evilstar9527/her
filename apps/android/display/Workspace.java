package org.example.companion.display;

import android.content.*;
import android.graphics.ImageFormat;
import android.hardware.HardwareBuffer;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.media.Image;
import android.media.ImageReader;
import android.os.*;
import android.os.Looper;
import android.os.Process;

// Created once per boot by the owner. No network or frame access.
public final class Workspace {
    // Only her (verified app UID) can request a transfer. The caller
    // cannot choose a task ID or destination. Never launch or inject input.
    static final class Transfer extends Handler {
        static final String APP="org.example.companion";
        final Context context;
        final int uid;
        final Messenger endpoint;
        final int source;
        final String name;
        final boolean child;
        final java.util.List<java.lang.Process> children=new java.util.ArrayList<>();
        boolean attached;
        final Runnable expire=()->System.exit(0);
        final Object manager;
        final Class<?> api;
        Transfer(Context c,int source,String name,boolean child)throws Exception{
            super(Looper.getMainLooper());
            context=c;
            uid=c.getPackageManager().getApplicationInfo(APP,0).uid;
            endpoint=new Messenger(this);
            this.source=source;
            this.child=child;
            if(child)postDelayed(expire,30000);
            this.name=name;
            manager=Class.forName("android.app.ActivityTaskManager").getMethod("getService").invoke(null);
            api=Class.forName("android.app.IActivityTaskManager");
            advertise();
            if(!child)postDelayed(this::updatePort,1600);
        }
        IBinder peer;
        long lastRequest;
        int lastPort=-1;
        long nextRefresh;
        void updatePort(){
            try{
                // Reuse the existing timer. Never wake the phone or replay input.
                long requested=new java.io.File("/data/local/tmp/companion-workspace/rebind").lastModified();
                if(requested>lastRequest){
                    lastRequest=requested;
                    advertise();
                }
                // Read Android's current TLS endpoint. Never enable debugging or pair.
                Object binder=Class.forName("android.os.ServiceManager").getMethod("getService",String.class).invoke(null,"adb");
                Object adb=Class.forName("android.debug.IAdbManager$Stub").getMethod("asInterface",IBinder.class).invoke(null,binder);
                int port=(int)Class.forName("android.debug.IAdbManager").getMethod("getAdbWirelessPort").invoke(adb);
                if(port<1024 || port>65535)port=0;
                long now=SystemClock.elapsedRealtime();
                if(port!=lastPort || now>=nextRefresh){
                    lastPort=port;
                    nextRefresh=now+15*60*1000L;
                    context.sendBroadcast(new Intent().setClassName(APP,APP+".PhoneActions$BindDisplay")
                        .addFlags(Intent.FLAG_EXCLUDE_STOPPED_PACKAGES|Intent.FLAG_RECEIVER_FOREGROUND)
                        .putExtra("name",name).putExtra("display",source).putExtra("wireless",port));
                }
            }catch(Exception e){
                nextRefresh=0;
                android.util.Log.w("CompanionPort",e.getClass().getSimpleName());
            }finally{
                // The system debug service may restart during a Wi-Fi transition.
                postDelayed(this::updatePort,30000);
            }
        }
        final Runnable reconnect=this::advertise;
        int retry=1500;
        void advertise(){
            if(!child){
                // An APK replacement can outlive the first binder death notice.
                // Repeat the handshake until the app acknowledges this host.
                removeCallbacks(reconnect);
                postDelayed(reconnect,retry);
                retry=Math.min(60000,retry*2);
            }
            context.sendBroadcast(new Intent().setClassName(APP,APP+(child?".Food$Page":".PhoneActions$BindDisplay"))
                .addFlags(Intent.FLAG_EXCLUDE_STOPPED_PACKAGES|Intent.FLAG_RECEIVER_FOREGROUND)
                .putExtra("name",name).putExtra("display",source).putExtra("endpoint",endpoint));
        }
        public void handleMessage(Message m){
            if(m.sendingUid!=uid || m.replyTo==null)return;
            try{
                if(m.what==3 && !child){
                    String token=m.getData().getString("name","");
                    children.removeIf(p->!p.isAlive());
                    if(children.size()>=6 || !token.matches("Companion-[a-f0-9]{16}"))return;
                    try{
                        // Only start our own display host. No app names, intents or input commands.
                        java.lang.Process page=new ProcessBuilder("/system/bin/app_process","/",
                            "--nice-name=companion.page",Workspace.class.getName(),token,m.getData().getBoolean("localIme")?"editor":"page").inheritIO().start();
                        children.add(page);
                    }catch(java.io.IOException ignored){}
                    return;
                }
                if(child && m.what==1){
                    if(!attached){
                        m.replyTo.getBinder().linkToDeath(()->post(expire),0);
                        attached=true;
                    }
                    removeCallbacks(expire);
                    postDelayed(expire,180000L);
                    return;
                }
                if(m.what==1){
                    IBinder next=m.replyTo.getBinder();
                    if(!next.equals(peer)){
                        next.linkToDeath(()->post(()->{
                            if(next.equals(peer)){peer=null;postDelayed(reconnect,1500);}
                        }),0);
                        peer=next;
                    }
                    removeCallbacks(reconnect);
                    retry=1500;
                    return;
                }
                if(m.what!=2 && !(child && m.what==4))return;
                int result=0;
                try{result=runRequest(m.getData(),m.what==4);}catch(Exception ignored){}
                m.replyTo.send(Message.obtain(null,result));
            }catch(RemoteException ignored){}
        }
        int task(int display,String pkg)throws Exception{
            java.util.List<?> tasks=(java.util.List<?>)api.getMethod("getAllRootTaskInfosOnDisplay",int.class).invoke(manager,display);
            for(Object t:tasks){
                Class<?> type=t.getClass();
                if(!type.getField("visible").getBoolean(t))continue;
                ComponentName top=(ComponentName)type.getField("topActivity").get(t);
                if(type.getField("displayId").getInt(t)!=display || type.getField("userId").getInt(t)!=0 ||
                    top==null || !top.getPackageName().equals(pkg))return -1;
                return type.getField("taskId").getInt(t);
            }
            return -1;
        }
        int runRequest(Bundle args,boolean attest)throws Exception{
            if(source<=0 || !name.equals(args.getString("workspace")))return 0;
            if(!attest && args.getBoolean("probe",false)){
                api.getMethod("moveRootTaskToDisplay",int.class,int.class);
                task(source,"");
                return 2;
            }
            long age=android.os.SystemClock.elapsedRealtime()-args.getLong("start",0);
            if(age<0 || age>2500 || context.getSystemService(android.app.KeyguardManager.class).isKeyguardLocked() ||
                !context.getSystemService(android.os.PowerManager.class).isInteractive())return 0;
            String pkg=args.getString("app");
            int id=task(source,pkg);
            if(id<=0)return 0;
            // Attestation never moves tasks or accepts input commands.
            if(attest)return 1;
            api.getMethod("moveRootTaskToDisplay",int.class,int.class).invoke(manager,id,0);
            for(int i=0;i<8;i++){
                if(task(0,pkg)==id)return 1;
                android.os.SystemClock.sleep(80);
            }
            return 0;
        }
    }
    private static int flag(String name) throws ReflectiveOperationException {
        return DisplayManager.class.getField("VIRTUAL_DISPLAY_FLAG_"+name).getInt(null);
    }
    public static void main(String[] args) throws Exception {
        if(Process.myUid()!=2000 || (args.length!=1 && args.length!=2) || !args[0].matches("Companion-[a-f0-9]{16}"))
            throw new IllegalArgumentException("Start using workspace.sh");
        Looper.prepareMainLooper();
        // An app_process client has no Activity or Service context.
        Class<?> cls=Class.forName("android.app.ActivityThread");
        Object thread=cls.getMethod("systemMain").invoke(null);
        Context system=(Context)cls.getMethod("getSystemContext").invoke(thread);
        Context context=system.createPackageContext("com.android.shell",0);
        DisplayManager manager=context.getSystemService(DisplayManager.class);
        boolean editor=args.length==2 && "editor".equals(args[1]);
        int flags=DisplayManager.VIRTUAL_DISPLAY_FLAG_PUBLIC | DisplayManager.VIRTUAL_DISPLAY_FLAG_OWN_CONTENT_ONLY
            | DisplayManager.VIRTUAL_DISPLAY_FLAG_PRESENTATION | flag("TRUSTED") | flag("OWN_DISPLAY_GROUP")
            | flag("DESTROY_CONTENT_ON_REMOVAL") | flag("OWN_FOCUS") | (editor?0:flag("STEAL_TOP_FOCUS_DISABLED"));
        Handler handler=new Handler(Looper.getMainLooper());
        try(ImageReader sink=ImageReader.newInstance(720,1280,ImageFormat.PRIVATE,2,HardwareBuffer.USAGE_GPU_SAMPLED_IMAGE)){
            sink.setOnImageAvailableListener(reader->{
                try(Image frame=reader.acquireLatestImage()){ /* discard opaque buffer */ }
            },handler);
            VirtualDisplay display=manager.createVirtualDisplay(args[0],720,1280,320,sink.getSurface(),flags,
                new VirtualDisplay.Callback(){public void onStopped(){System.exit(0);}},handler);
            if(display==null)throw new IllegalStateException("Display not available");
            // Keep the keyboard on the trusted editor display. Do not redirect it to the phone.
            if(editor){
                Object wm=Class.forName("android.view.WindowManagerGlobal").getMethod("getWindowManagerService").invoke(null);
                Class.forName("android.view.IWindowManager").getMethod("setDisplayImePolicy",int.class,int.class)
                    .invoke(wm,display.getDisplay().getDisplayId(),0);
            }
            new Transfer(context,display.getDisplay().getDisplayId(),args[0],args.length==2);
            if(args.length==1)System.out.println("display="+display.getDisplay().getDisplayId());
            try{Looper.loop();}finally{display.release();}
        }
    }
}
