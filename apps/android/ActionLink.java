package org.example.companion;

import android.app.Service;
import android.content.*;
import android.os.*;
import android.view.Display;
import org.json.JSONObject;

// The accessibility service binds to this private service. Only short messages
// cross the process boundary. Neither side waits for the other's main thread.
public final class ActionLink extends Service {
    static final int REGISTER=1, EVENT=2, RUN=3, BUSY=4;
    static Messenger worker;
    static TaskChannel channel;
    public void onCreate(){
        super.onCreate();
        channel=new TaskChannel(this);
    }
    public void onDestroy(){
        if(channel!=null)channel.close();
        channel=null;
        super.onDestroy();
    }
    static boolean busy;
    static final java.util.Set<String> current=new java.util.HashSet<>();
    static boolean connected(){return worker!=null && worker.getBinder().isBinderAlive();}
    static void lost(Messenger old){
        if(worker!=old)return;
        worker=null;
        TaskChannel.bindingChanged();
        for(String id:current)forward("screen-paused:"+id+":手机操作服务断开。");
        current.clear();busy=false;
    }
    static void forward(String event){
        if(channel!=null)channel.event(event);
    }
    final Handler main=new Handler(Looper.getMainLooper(),m->{
        if(m.what==REGISTER){
            Messenger next=m.replyTo;
            worker=next;
            channel.start();
            TaskChannel.bindingChanged();
            try{next.getBinder().linkToDeath(()->mainLost(next),0);}
            catch(RemoteException e){lost(next);}
        }else if(connected() && worker.equals(m.replyTo)){
            if(m.what==BUSY)busy=m.arg1!=0;
            if(m.what==EVENT){
                String event=m.getData().getString("event","");
                String[] parts=event.split(":",3);
                if(parts.length>=2){
                    forward(event);
                    if(parts[0].equals("screen-result") || parts[0].equals("screen-paused"))current.remove(parts[1]);
                }
            }
        }
        return true;
    });
    void mainLost(Messenger old){main.post(()->lost(old));}
    public IBinder onBind(Intent i){return new Messenger(main).getBinder();}
    public boolean onUnbind(Intent i){lost(worker);return false;}
    static void run(Context c,String command){
        String id=null;
        if(!command.startsWith("pages?") && !"stop".equals(command) && !command.startsWith("stop:")){
            try{id=new JSONObject(command).getString("id");}catch(Exception e){return;}
        }
        if(connected()){
            Message m=Message.obtain(null,RUN);
            Bundle data=m.getData();
            data.putString("command",command);
            Display d=PhoneActions.workspace(c);
            if(d!=null){
                data.putParcelable("endpoint",PhoneActions.endpoint);
            }
            try{
                worker.send(m);
                if(command.startsWith("pages?"))return;
                if(command.startsWith("stop:"))current.remove(command.substring(5));
                else if(id==null)current.clear();
                else current.add(id);
                return;
            }catch(RemoteException e){lost(worker);}
        }
        if(id!=null){
            forward("screen-paused:"+id+":手机操作未连接。");
            Notice.show(c,"请开启 her 手机操作",false);
        }
    }
    static final class Client implements ServiceConnection {
        volatile Messenger service;
        final Messenger inbox;
        final Food owner;
        Client(Food actions){
            owner=actions;
            inbox=new Messenger(new Handler(Looper.getMainLooper(),m->{
                if(m.what!=RUN || service==null || Food.active!=actions)return true;
                Bundle b=m.getData();
                actions.run(b.getString("command"),b.getParcelable("endpoint"));
                return true;
            }));
        }
        void send(int type,String event,boolean busy){
            if(service==null)return;
            Message m=Message.obtain(null,type);
            m.replyTo=inbox;m.arg1=busy?1:0;
            if(event!=null)m.getData().putString("event",event);
            try{service.send(m);}catch(RemoteException ignored){}
        }
        public void onServiceConnected(ComponentName name,IBinder binder){
            if(Food.active!=owner)return;
            owner.main.removeCallbacks(owner.reconnect);
            owner.bindFailures=0;
            service=new Messenger(binder);send(REGISTER,null,false);
            owner.reportBusy();
        }
        public void onServiceDisconnected(ComponentName name){service=null;owner.retryBinding();}
        public void onBindingDied(ComponentName name){onServiceDisconnected(name);}
        public void onNullBinding(ComponentName name){onServiceDisconnected(name);}
    }
}
