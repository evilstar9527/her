package org.example.companion;

import java.util.concurrent.TimeUnit;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import org.json.JSONObject;

// A cancelled stream can be replaced. A cancelled submit is only reconciled.
final class TaskTransport {
    static okhttp3.Call open(Request.Builder builder,boolean editing,boolean detail){
        OkHttpClient.Builder client=Call.client.newBuilder().retryOnConnectionFailure(!editing)
            .readTimeout(editing&&detail?90:25,TimeUnit.SECONDS).followRedirects(false);
        if(editing&&detail)client.callTimeout(90,TimeUnit.SECONDS);
        return client.build().newCall(builder.build());
    }
    static void checks(Request.Builder builder,TaskLocal local,String id,JSONObject current){
        String keys=local.pending(id);
        if(!keys.isEmpty())builder.header("X-Her-Pending",keys);
        if(current!=null)builder.header("X-Her-Check",current.optString("key"));
    }
    static okhttp3.Call queue(String id,String client,String revision,JSONObject trace,boolean cancel)throws org.json.JSONException{
        String url=Endpoint.URL.replace("wss://","https://").replace("ws://","http://").replace("/call","/tasks?id="+android.net.Uri.encode(id));
        JSONObject body=trace==null?new JSONObject().put("action","activate").put("revision",revision):
            new JSONObject().put("action",cancel?"cancelQueue":"checkQueue").put("trace",trace.getString("id"));
        return open(new Request.Builder().url(url).header("X-Companion-Client","android").header("X-Companion-History",client)
            .header("X-Her-Protocol","2").post(okhttp3.RequestBody.create(okhttp3.MediaType.parse("application/json"),body.toString())),true,true);
    }
    static void submitQueue(okhttp3.Call call,java.util.function.Consumer<String> done){
        call.enqueue(new okhttp3.Callback(){
            public void onFailure(okhttp3.Call c,java.io.IOException ex){done.accept(null);}
            public void onResponse(okhttp3.Call c,okhttp3.Response r){
                String answer=null;
                try(okhttp3.Response res=r){
                    if(res.isSuccessful())answer=new JSONObject(res.body().string()).optString("answer",null);
                }catch(Exception ignored){}
                done.accept(answer);
            }
        });
    }
    static int retry(int previous){
        return Math.min(15000,Math.max(700,previous*2));
    }
}
