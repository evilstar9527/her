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
    private final OkHttpClient client=new OkHttpClient.Builder().connectTimeout(7,TimeUnit.SECONDS)
        .pingInterval(45,TimeUnit.SECONDS).build();
    private final LinkedHashMap<String,String> outbox=new LinkedHashMap<>();
    private final Map<String,JSONObject> evidence=new LinkedHashMap<>();
    private final Set<String> verified=new HashSet<>(),moved=new HashSet<>();
    private WebSocket socket;
    private boolean closed;
    boolean online;
    private int attempts;
    TaskChannel(Context c){
        context=c.getApplicationContext();
        inbox=context.getSharedPreferences("task-receipts",Context.MODE_PRIVATE);
        for(Map.Entry<String,?> entry:inbox.getAll().entrySet()){
            String id=entry.getKey();
            try{
                String value=(String)entry.getValue();
                JSONObject row=new JSONObject(value);
                long age=System.currentTimeMillis()-row.getLong("at");
                if(id.equals(row.getString("id")) && age>=0 && age<7200000){
                    outbox.put(id,value);
                    continue;
                }
            }catch(Exception ignored){}
            inbox.edit().remove(id).apply();
        }
    }
    void start(){
        if(closed || socket!=null)return;
        Request request=new Request.Builder().url(Endpoint.URL.replace("/call","/actions"))
            .header("X-Companion-Client","android").build();
        socket=client.newWebSocket(request,new WebSocketListener(){
            public void onOpen(WebSocket w,Response response){main.post(()->{
                if(w!=socket)return;
                attempts=0;online=true;
                w.send("{\"pages\":[]}");
                android.util.Log.i("CompanionTasks","connected");
                for(String row:outbox.values())w.send(row);
            });}
            public void onMessage(WebSocket w,String text){main.post(()->{
                if(w!=socket)return;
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
            public void onFailure(WebSocket w,Throwable t,Response r){main.post(()->retry(w));}
            public void onClosing(WebSocket w,int code,String reason){w.close(1000,null);main.post(()->retry(w));}
        });
    }
    void retry(WebSocket w){
        if(closed || w!=socket)return;
        socket=null;online=false;
        w.cancel();
        main.postDelayed(this::start,Math.min(60000L,1000L<<Math.min(6,attempts++)));
    }
    void ack(String id){
        if(outbox.remove(id)!=null)inbox.edit().remove(id).apply();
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
            String row=new JSONObject().put("id",id).put("at",System.currentTimeMillis())
                .put("paused",paused).put("wechat",evidence.remove(id)).put("verified",verified.remove(id)).put("moved",moved.remove(id)).put("message",message).toString();
            outbox.put(id,row);
            inbox.edit().putString(id,row).apply();
            while(outbox.size()>32)ack(outbox.keySet().iterator().next());
            if(socket!=null && !socket.send(row))retry(socket);
        }catch(JSONException ignored){}
    }
    void close(){
        closed=true;online=false;
        main.removeCallbacksAndMessages(null);
        if(socket!=null)socket.close(1000,null);
        socket=null;
    }
}
