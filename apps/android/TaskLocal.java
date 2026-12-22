package org.example.companion;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import org.json.JSONObject;
import org.json.JSONArray;

// This store has no transport. Only the composer can submit an operation.
final class TaskLocal {
    private static final String ALIAS="her.task.local.1";
    private final SharedPreferences store;
    final ReadingCache cache;
    TaskLocal(Context c){cache=ReadingCache.get(c);store=c.getSharedPreferences("privateTasks",Context.MODE_PRIVATE);}
    private static synchronized SecretKey key() throws Exception {
        KeyStore ks=KeyStore.getInstance("AndroidKeyStore");
        ks.load(null);
        if(ks.containsAlias(ALIAS))return (SecretKey)ks.getKey(ALIAS,null);
        KeyGenerator g=KeyGenerator.getInstance("AES","AndroidKeyStore");
        g.init(new KeyGenParameterSpec.Builder(ALIAS,KeyProperties.PURPOSE_ENCRYPT|KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build());
        return g.generateKey();
    }
    private static byte[] bytes(String s){return s.getBytes(StandardCharsets.UTF_8);}
    boolean put(String name,String value,boolean durable){
        try{
            SharedPreferences.Editor e=store.edit();
            if(value.isEmpty())e.remove(name);
            else{
                e.putString(name,seal(name,value));
            }
            if(durable)return e.commit();
            e.apply();return true;
        }catch(Exception unavailable){return false;}
    }
    static String seal(String name,String value)throws Exception{
        Cipher c=Cipher.getInstance("AES/GCM/NoPadding");
        c.init(Cipher.ENCRYPT_MODE,key());c.updateAAD(bytes(name));
        return Base64.encodeToString(c.getIV(),2)+"."+Base64.encodeToString(c.doFinal(bytes(value)),2);
    }
    static String digest(String key)throws Exception{
        byte[] data=java.security.MessageDigest.getInstance("SHA-256").digest(bytes(key));
        StringBuilder result=new StringBuilder();
        for(int i=0;i<12;i++)result.append(String.format(java.util.Locale.ROOT,"%02x",data[i]&255));
        return result.toString();
    }
    String read(String name) throws Exception {
        String row=store.getString(name,null);
        return open(name,row);
    }
    static String open(String name,String row)throws Exception{
        if(row==null)return "";
        String[] parts=row.split("\\.");
        Cipher c=Cipher.getInstance("AES/GCM/NoPadding");
        c.init(Cipher.DECRYPT_MODE,key(),new GCMParameterSpec(128,Base64.decode(parts[0],2)));
        c.updateAAD(bytes(name));
        return new String(c.doFinal(Base64.decode(parts[1],2)),StandardCharsets.UTF_8);
    }
    // Encrypted, bounded reading copies only. No actions, bindings, request
    // keys, drafts or execution metadata can be restored from this cache.
    private String slot(String id){return "recent:"+(id.hashCode()&7);}
    void forget(String id){cache.forget(id);put(slot(id),"",false);}
    void revoke(){
        cache.revoke();
        SharedPreferences.Editor e=store.edit().remove("board");
        for(int i=0;i<8;i++)e.remove("recent:"+i);
        e.apply();
    }
    void remember(String id,JSONObject value){
        try{
            JSONObject stream=value.optJSONObject("stream");
            if(stream==null||stream.optBoolean("missing")||stream.optBoolean("stale")||
                stream.optBoolean("unavailable")||!id.equals(value.getJSONObject("task").getString("id")))return;
            org.json.JSONArray rows=new org.json.JSONArray(),events=stream.getJSONArray("events");
            String history=stream.optString("historyId");
            String key="thread:"+digest(id);
            JSONObject last=cache.read(key);
            if(last!=null&&!history.isEmpty()&&history.equals(last.optString("history"))&&events.length()>0){
                JSONArray old=last.getJSONArray("rows");
                String first=events.getJSONObject(0).optString("uid");
                for(int i=0;i<old.length();i++){
                    if(!first.equals(old.getJSONObject(i).optString("uid")))continue;
                    JSONArray merged=new JSONArray();
                    for(int j=old.length()-1;j>i;j--)merged.put(old.getJSONObject(j));
                    for(int j=0;j<events.length();j++)merged.put(events.getJSONObject(j));
                    events=merged;break;
                }
            }
            int size=0;
            for(int i=events.length()-1;i>=0&&rows.length()<100;i--){
                JSONObject e=events.getJSONObject(i);
                String role=e.optString("role");
                if(!"user".equals(role)&&!"assistant".equals(role))continue;
                String body=e.optString("text");
                if((size+=body.length())>144000)break;
                rows.put(new JSONObject().put("role",role).put("uid",e.getString("uid"))
                    .put("ts",e.optLong("ts")).put("text",body));
            }
            long source=value.optLong("sourceAt",-1);
            if(source<0&&last!=null&&last.optString("history").equals(history)&&last.optJSONArray("rows")!=null
                    &&last.optJSONArray("rows").length()>=rows.length())source=last.optLong("sourceAt",-1);
            if(rows.length()>0)cache.write(key,new JSONObject().put("sourceAt",source).put("history",history).put("id",id).put("time",System.currentTimeMillis())
                .put("rows",rows));
        }catch(Exception ignored){}
    }
    JSONObject recent(String id){
        try{
            JSONObject copy=cache.read("thread:"+digest(id));
            if(copy==null)copy=new JSONObject(read(slot(id)));
            long at=copy.getLong("time"),age=System.currentTimeMillis()-at;
            if(!id.equals(copy.getString("id"))||age<0)return null;
            org.json.JSONArray rows=copy.getJSONArray("rows"),events=new org.json.JSONArray();
            for(int i=rows.length()-1;i>=0;i--)events.put(rows.get(i));
            return new JSONObject().put("task",new JSONObject().put("id",id).put("readOnly",true))
                .put("runs",new org.json.JSONArray()).put("turns",new org.json.JSONArray())
                .put("stream",new JSONObject().put("events",events).put("total",events.length())
                    .put("before",0).put("historyId","cache-"+at).put("syncedAt",at).put("stale",true));
        }catch(Exception ignored){return null;}
    }
    // Encrypted device-side outbox metadata. Never retransmit from storage.
    boolean track(String id,JSONObject body,String state){
        synchronized(TaskLocal.class){return update(id,body,state);}
    }
    private boolean update(String id,JSONObject body,String state){
        if(body==null)return true;
        try{
            String slot="attempts:"+id,raw=read(slot);
            JSONArray list=raw.isEmpty()?new JSONArray():new JSONArray(raw);
            long now=System.currentTimeMillis();
            String fingerprint=Base64.encodeToString(java.security.MessageDigest.getInstance("SHA-256")
                .digest(bytes(body.optString("action")+"|"+body.optString("text"))),2);
            JSONArray next=new JSONArray();
            for(int i=0;i<list.length();i++){
                JSONObject t=list.getJSONObject(i);
                if(now-t.optLong("client")>86400000L)continue;
                if("pending".equals(state)&&"pending".equals(t.optString("state"))&&fingerprint.equals(t.optString("fingerprint"))){
                    body.put("key",t.getString("key")).put("clientAt",t.getLong("client"));
                }
                if(!body.optString("key").equals(t.optString("key")))next.put(t);
            }
            if(!"confirmed".equals(state))next.put(new JSONObject().put("key",body.getString("key")).put("fingerprint",fingerprint)
                .put("client",body.optLong("clientAt",now)).put("state",state));
            while(next.length()>60)next.remove(0);
            return put(slot,next.toString(),"pending".equals(state));
        }catch(Exception failed){return false;}
    }
    String pending(String id){
        try{
            JSONArray rows=new JSONArray(read("attempts:"+id));
            java.util.StringJoiner keys=new java.util.StringJoiner(",");
            for(int i=0;i<rows.length();i++){
                JSONObject t=rows.getJSONObject(i);
                if("pending".equals(t.optString("state"))&&System.currentTimeMillis()-t.optLong("client")<86400000L)
                    keys.add(t.getString("key"));
            }
            return keys.toString();
        }catch(Exception ignored){return "";}
    }
    void resolve(String id,String header){
        if(header==null)return;
        synchronized(TaskLocal.class){
            try{
                JSONArray rows=new JSONArray(read("attempts:"+id));
                java.util.Map<String,String> states=new java.util.HashMap<>();
                for(String item:header.split(",")){
                    String[] pair=item.split("=");
                    if(pair.length==2)states.put(pair[0],pair[1]);
                }
                for(int i=rows.length()-1;i>=0;i--){
                    JSONObject row=rows.getJSONObject(i);
                    String state=states.get(row.getString("key"));
                    if("rejected".equals(state))row.put("state","rejected");
                    else if("cancelled".equals(state)||"queued".equals(state)||"sent".equals(state)||"consumed".equals(state))rows.remove(i);
                }
                put("attempts:"+id,rows.toString(),false);
            }catch(Exception ignored){}
        }
    }
    JSONArray traces(String id,JSONArray remote){
        try{
            String raw=read("attempts:"+id);
            if(raw.isEmpty())return remote;
            JSONArray local=new JSONArray(raw),result=new JSONArray();
            int i=local.length()-1,j=0,n=remote==null?0:remote.length();
            java.util.Set<String> observed=new java.util.HashSet<>();
            for(int k=0;k<n;k++)observed.add(remote.getJSONObject(k).optString("attempt"));
            while(i>=0||j<n){
                JSONObject a=local.optJSONObject(i),b=j<n?remote.getJSONObject(j):null;
                if(a!=null&&a.optLong("client")>=(b==null?0:b.optLong("client",b.optLong("received")))){
                    i--;
                    if(observed.contains(digest(a.getString("key"))))continue;
                    if(b!=null&&!b.has("attempt")&&b.optLong("client")==a.optLong("client"))continue;
                    if(System.currentTimeMillis()-a.optLong("client")>86400000L)continue;
                    result.put(new JSONObject().put("local",true).put("client",a.optLong("client"))
                        .put("delivery","rejected".equals(a.optString("state"))?"rejected":"unknown"));
                }else{result.put(b);j++;}
            }
            return result;
        }catch(Exception ignored){return remote;}
    }
    String thread(String id){
        try{return "thread:"+digest(id);}catch(Exception bad){return "";}
    }
    boolean inScope(String token){return token.equals(store.getString("scope",null));}
    void tally(boolean hit){
        String k=hit?"readingHits":"readingMisses";
        store.edit().putLong(k,store.getLong(k,0)+1).apply();
    }
    long hits(){return store.getLong("readingHits",0);}
    long misses(){return store.getLong("readingMisses",0);}
    void scope(String token){
        if(token==null)return;
        synchronized(TaskLocal.class){
            String old=store.getString("scope",null);
            if(old!=null&&!old.equals(token))revoke();
            store.edit().putString("scope",token).apply();
        }
    }
    void preserveOffline(JSONObject next){
        try{
            JSONArray missed=next.optJSONArray("unavailable");
            if(missed==null||missed.length()==0)return;
            JSONObject previous=board();
            if(previous==null)return;
            JSONArray old=previous.getJSONObject("list").getJSONArray("items");
            JSONArray rows=next.getJSONObject("list").getJSONArray("items");
            java.util.Set<String> ids=new java.util.HashSet<>();
            for(int i=0;i<rows.length();i++)ids.add(rows.getJSONObject(i).getString("id"));
            for(int i=0;i<old.length();i++){
                JSONObject item=old.getJSONObject(i);
                String host=item.optString("host"),id=item.optString("id");
                if(!item.optBoolean("readOnly")||ids.contains(id)||host.isEmpty())continue;
                for(int j=0;j<missed.length();j++){
                    String[] role=missed.optString(j).split("/");
                    if(!host.equalsIgnoreCase(role[0])||role.length>1&&!id.startsWith(role[1]+":"))continue;
                    rows.put(item.put("stale",true));break;
                }
            }
        }catch(Exception ignored){}
    }
    JSONObject board(){
        try{
            JSONObject cached=new JSONObject(read("board"));
            long age=System.currentTimeMillis()-cached.getLong("time");
            if(age<0)return null;
            JSONObject board=cached.getJSONObject("value");
            JSONArray rows=board.getJSONObject("list").getJSONArray("items");
            for(int i=0;i<rows.length();i++)rows.getJSONObject(i).put("stale",true);
            return board;
        }catch(Exception ignored){return null;}
    }
    void cache(JSONObject board){
        try{
            String data=new JSONObject().put("time",System.currentTimeMillis()).put("value",board).toString();
            if(data.length()<800000)put("board",data,true);
        }catch(Exception ignored){}
    }
}
