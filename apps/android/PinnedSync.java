package org.example.companion;

import android.content.Context;
import android.net.ConnectivityManager;
import android.os.PowerManager;
import android.os.SystemClock;
import java.util.Set;
import java.util.concurrent.TimeUnit;
import okhttp3.Request;
import okhttp3.Response;
import org.json.JSONArray;
import org.json.JSONObject;

// Piggyback a single low priority read on a successful board refresh.
// No scheduled wakeup or background service. Never carry an action or binding.
final class PinnedSync {
    private static long next;
    private static int cursor;
    private static boolean running;
    static synchronized void schedule(Context owner,TaskLocal local,JSONObject board,String key,String scope){
        if(scope==null||running||SystemClock.elapsedRealtime()<next)return;
        try{
            Set<String> pins=local.cache.pins();
            if(pins.isEmpty()||owner.getSystemService(PowerManager.class).isPowerSaveMode()||
               owner.getSystemService(ConnectivityManager.class).isActiveNetworkMetered())return;
            JSONArray rows=board.getJSONObject("list").getJSONArray("items");
            for(int k=0;k<rows.length();k++){
                int i=(cursor+k)%rows.length();
                JSONObject row=rows.getJSONObject(i);
                String id=row.optString("id");
                if(!row.optBoolean("readOnly")||row.optBoolean("stale")||!id.matches("(codex|claude|herdr):[a-f0-9]{12}"))continue;
                String slot=local.thread(id);
                if(!pins.contains(slot))continue;
                JSONObject prior=local.cache.read(slot);
                if(prior==null||prior.optLong("sourceAt",-1)==row.optLong("at")&&
                    System.currentTimeMillis()-prior.optLong("time")<1800000L)continue;
                cursor=i+1;
                next=SystemClock.elapsedRealtime()+60000;
                running=true;
                Call.client.dispatcher().executorService().execute(()->{
                    try{
                        String url=Endpoint.URL.replace("wss://","https://").replace("ws://","http://")
                            .replace("/call","/tasks?id="+android.net.Uri.encode(id));
                        Request request=new Request.Builder().url(url).header("X-Companion-Client","android")
                            .header("X-Companion-History",key).header("X-Her-Protocol","2").header("X-Her-Offline","pinned").build();
                        try(Response response=Call.client.newBuilder().callTimeout(9,TimeUnit.SECONDS)
                            .followRedirects(false).build().newCall(request).execute()){
                            if(response.code()==403){local.revoke();return;}
                            if(!response.isSuccessful()||!scope.equals(response.header("X-Her-Scope")))return;
                            JSONObject data=new JSONObject(response.body().string()).put("sourceAt",row.optLong("at"));
                            synchronized(local.cache){
                                if(!local.cache.pinned(id)||!local.inScope(scope))return;
                                JSONObject latest=local.cache.read(slot);
                                if(latest!=null&&latest.optLong("time")==prior.optLong("time"))local.remember(id,data);
                            }
                        }
                    }catch(Exception ignored){}finally{synchronized(PinnedSync.class){running=false;}}
                });
                return;
            }
        }catch(Exception ignored){running=false;}
    }
}
