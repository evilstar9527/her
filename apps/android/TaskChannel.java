package org.example.companion;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.Handler;
import android.os.Looper;
import java.util.*;
import java.util.concurrent.TimeUnit;
import okhttp3.*;
import org.json.*;

// Bound to the accessibility worker. A call has no ownership of this socket.
// The outbox is for terminal events only. Never retry an app command.
final class TaskChannel {
    private final Context context;
    private final Handler main=new Handler(Looper.getMainLooper());
    private final SharedPreferences inbox;
    private final OkHttpClient client=new OkHttpClient.Builder().followRedirects(false).connectTimeout(7,TimeUnit.SECONDS)
        .pingInterval(45,TimeUnit.SECONDS).build();
    private final ReceiptWindow outbox=new ReceiptWindow();
    private static final java.util.concurrent.ExecutorService disk=java.util.concurrent.Executors.newSingleThreadExecutor();
    private final Map<String,JSONObject> evidence=new LinkedHashMap<>();
    private final Set<String> verified=new HashSet<>(),moved=new HashSet<>();
    private WebSocket socket;
    private boolean closed;
    boolean online;
    private int attempts,displayChecks;
    private final Runnable reconnect=this::start;
    private final android.hardware.display.DisplayManager.DisplayListener listener=new android.hardware.display.DisplayManager.DisplayListener(){
        private void changed(int id){
            if(context.getSharedPreferences(PhoneActions.WORKSPACE,0).getInt("display",-1)==id)bindingChanged();
        }
        public void onDisplayChanged(int id){changed(id);}
        public void onDisplayAdded(int id){changed(id);}
        public void onDisplayRemoved(int id){changed(id);}
    };
    private final android.net.ConnectivityManager.NetworkCallback network=new android.net.ConnectivityManager.NetworkCallback(){
        @Override public void onAvailable(android.net.Network n){
            main.post(()->{
                if(closed)return;
                if(!online)repair();
                else bindingChanged();
            });
        }
    };
    TaskChannel(Context c){
        context=c.getApplicationContext();
        context.getSystemService(android.hardware.display.DisplayManager.class).registerDisplayListener(listener,main);
        try{context.getSystemService(android.net.ConnectivityManager.class).registerDefaultNetworkCallback(network);}
        catch(RuntimeException ignored){}
        inbox=context.getSharedPreferences("task-receipts",Context.MODE_PRIVATE);
        disk.execute(()->{
            Map<String,?> saved=inbox.getAll();
            main.post(()->{
                if(closed)return;
                for(Map.Entry<String,?> entry:saved.entrySet()){
                    String id=entry.getKey();
                    try{
                        String value=(String)entry.getValue();
                        JSONObject row=new JSONObject(value);
                        if(id.equals(row.getString("id"))&&id.matches("[a-f0-9-]{36}")&&row.has("message"))
                            outbox.put(id,row.optString("token",""),value);
                    }catch(Exception ignored){}
                }
                drain();
            });
        });
    }
    // No wake lock. A suspended client ages to unknown on the gateway.
    private final Runnable report=new Runnable(){
        public void run(){
            if(closed||!online||socket==null)return;
            try{
                drain();
                if(!online)return;
                String display=Health.displayState(context);
                boolean lost="missing".equals(display)||"detached".equals(display);
                displayChecks=lost?Math.min(5,displayChecks+1):0;
                android.os.Messenger host=PhoneActions.endpoint;
                JSONObject state=new JSONObject()
                    .put("binder",host!=null&&host.getBinder().isBinderAlive())
                    .put("valid",PhoneActions.workspace(context)!=null)
                    .put("backlog",outbox.size()).put("protocol",2).put("displayState",display)
                    .put("display","ready".equals(display))
                    .put("actions",Health.live(context,Food.class))
                    .put("power",Health.live(context,PowerBridge.class))
                    .put("inbox",Inbox.active!=null);
                if(!socket.send(new JSONObject().put("capabilities",state).toString())){retry(socket);return;}
            }catch(RuntimeException|JSONException ignored){}
            main.postDelayed(this,displayChecks==0?60000:Math.min(60000,1500L<<displayChecks));
        }
    };
    static void bindingChanged(){
        TaskChannel c=ActionLink.channel;
        if(c==null||c.closed)return;
        if(!c.online){c.main.post(c::repair);return;}
        c.main.removeCallbacks(c.report);
        c.main.postDelayed(c.report,200);
    }
    private long lastRepair;
    void repair(){
        long now=android.os.SystemClock.elapsedRealtime();
        if(online||closed||socket!=null||!ActionLink.connected()||ActionLink.busy||Call.live!=null)return;
        if(lastRepair!=0&&now-lastRepair<30000)return;
        lastRepair=now;
        start();
    }
    void start(){
        if(closed || socket!=null)return;
        main.removeCallbacks(reconnect);
        Request request=new Request.Builder().url(Endpoint.URL.replace("/call","/actions"))
            .header("X-Companion-Client","android").header("X-Companion-History",History.clientKey(context)).build();
        socket=client.newWebSocket(request,new WebSocketListener(){
            public void onOpen(WebSocket w,Response response){main.post(()->{
                if(w!=socket)return;
                online=true;
                main.removeCallbacks(report);main.postDelayed(report,750);
                w.send("{\"pages\":[]}");
                android.util.Log.i("CompanionTasks","connected");
                outbox.reset();drain();
            });}
            public void onMessage(WebSocket w,String text){main.post(()->{
                if(w!=socket)return;
                attempts=0;
                if(text.equals("health?")){main.removeCallbacks(report);report.run();return;}
                if(text.startsWith("receipt:")){ack(text.substring(8));return;}
                if(text.startsWith("pages?")){ActionLink.run(context,text);return;}
                if(!text.startsWith("screen:"))return;
                String command=text.substring(7);
                try{ActionLink.run(context,command);}
                catch(RuntimeException failure){
                    try{event("screen-result:"+new JSONObject(command).getString("id")+":手机操作暂时不可用。");}
                    catch(JSONException ignored){}
                }
            });}
            public void onClosed(WebSocket w,int code,String reason){main.post(()->retry(w));}
            public void onFailure(WebSocket w,Throwable t,Response r){main.post(()->retry(w));}
            public void onClosing(WebSocket w,int code,String reason){w.close(1000,null);main.post(()->retry(w));}
        });
    }
    void retry(WebSocket w){
        if(closed || w!=socket)return;
        main.removeCallbacks(report);
        socket=null;online=false;
        w.cancel();
        main.removeCallbacks(reconnect);
        main.postDelayed(reconnect,Math.min(60000L,1000L<<Math.min(6,attempts++)));
    }
    // Bound the network window, never evict a terminal report for lack of an ACK.
    void drain(){
        if(!online||closed||socket==null)return;
        if(!outbox.drain(android.os.SystemClock.elapsedRealtime(),socket::send))retry(socket);
    }
    void ack(String value){
        String id=outbox.acknowledge(value);
        if(id==null)return;
        disk.execute(()->{
            // A newer terminal event for this attempt may already be on disk.
            String raw=inbox.getString(id,null);
            if(raw==null)return;
            try{
                String token=new JSONObject(raw).optString("token","");
                if(value.equals(token.isEmpty()?id:id+":"+token))inbox.edit().remove(id).commit();
            }catch(JSONException ignored){}
        });
        drain();
    }
    void persist(String id,String token,String row){
        disk.execute(()->{
            boolean saved=inbox.edit().putString(id,row).commit();
            main.post(()->{
                if(closed)return;
                if(!saved){
                    android.util.Log.w("CompanionTasks","receipt persistence failed");
                    main.postDelayed(()->{
                        if(!closed&&row.equals(inbox.getString(id,null)))persist(id,token,row);
                    },5000);
                    return;
                }
                outbox.put(id,token,row);
                drain();
            });
        });
    }
    void event(String value){
        if(value.startsWith("pages:")){if(online && socket!=null)socket.send(value.substring(6));return;}
        if(value.startsWith("activity:")){
            if(online && socket!=null)socket.send("{\"activity\":"+value.substring(9)+"}");
            return;
        }
        String[] fields=value.split(":",3);
        if(fields.length<2 || !fields[1].matches("[a-f0-9-]{36}"))return;
        String id=fields[1];
        if(fields[0].equals("screen-evidence") && fields.length==3){
            try{evidence.put(id,new JSONObject(fields[2]));}catch(JSONException ignored){}
            if(evidence.size()>32)evidence.remove(evidence.keySet().iterator().next());
            return;
        }
        if(fields[0].equals("screen-verified")){verified.add(id);return;}
        if(fields[0].equals("screen-moved")){moved.add(id);return;}
        boolean paused=fields[0].equals("screen-paused");
        if((!paused && !fields[0].equals("screen-result")) || fields.length!=3)return;
        String message=fields[2];
        if(message.length()>100 || message.matches("(?s).*(验证码|密码|口令|确认执行|确认发送|https?:|[<>@\\p{C}]|\\d{6}).*"))
            message="手机操作已结束，请在手机核对。";
        try{
            String token=UUID.randomUUID().toString();
            String row=new JSONObject().put("id",id).put("token",token).put("at",System.currentTimeMillis())
                .put("paused",paused).put("wechat",evidence.remove(id)).put("verified",verified.remove(id)).put("moved",moved.remove(id)).put("message",message).toString();
            persist(id,token,row);
        }catch(JSONException ignored){}
    }
    void close(){
        context.getSystemService(android.hardware.display.DisplayManager.class).unregisterDisplayListener(listener);
        closed=true;online=false;
        try{context.getSystemService(android.net.ConnectivityManager.class).unregisterNetworkCallback(network);}
        catch(RuntimeException ignored){}
        main.removeCallbacksAndMessages(null);
        if(socket!=null)socket.close(1000,null);
        socket=null;
    }
}
