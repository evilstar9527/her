package org.example.companion;

import android.content.Context;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteOpenHelper;
import org.json.JSONObject;

// Encrypted presentation snapshots only. The digest is an index, never a capability.
final class ReadingCache extends SQLiteOpenHelper {
    private static ReadingCache instance;
    static synchronized ReadingCache get(Context c){
        if(instance==null)instance=new ReadingCache(c.getApplicationContext());
        return instance;
    }
    private ReadingCache(Context c){this(c,"reading.db");}
    private ReadingCache(Context c,String name){super(c,name,null,1);}
    static boolean probe(Context c){
        // Separate in-memory fixture. Never inspect or evict any actual cache entry.
        try(ReadingCache test=new ReadingCache(c,null)){
            JSONObject locked=new JSONObject().put("screenLocked",true).put("access","lockedBusy").put("busy",true);
            JSONObject t=new JSONObject().put("delivery","consumed").put("phase","completed").put("echoUid","echo");
            if(!SessionState.access(locked,false).contains("仅可查看")||
                !SessionState.echoes(new org.json.JSONArray().put(t)).get("echo").contains("已结束")||
                !SessionState.progress(t.put("delivery","rejected")).contains("未发送"))return false;
            JSONObject row=new JSONObject().put("text","fixture");
            String first="thread:"+TaskLocal.digest("Aa"),second="thread:"+TaskLocal.digest("BB");
            test.write(first,row);
            if(!test.pin("Aa",true))return false;
            test.write(second,row);
            if(!"fixture".equals(test.read(first).optString("text")))return false;
            try{TaskLocal.open(second,TaskLocal.seal(first,"fixture"));return false;}
            catch(java.security.GeneralSecurityException expected){}
            for(int i=0;i<49;i++)test.write("thread:"+i,row);
            if(test.read(second)!=null||test.read(first)==null)return false;
            test.revoke();
            return test.read(first)==null;
        }catch(Exception failure){return false;}
    }
    public void onCreate(SQLiteDatabase db){
        db.execSQL("CREATE TABLE recent(k TEXT PRIMARY KEY,seen INTEGER,pinned INTEGER DEFAULT 0,body TEXT)");
    }
    public void onUpgrade(SQLiteDatabase db,int a,int b){throw new IllegalStateException();}
    synchronized JSONObject read(String key)throws Exception{
        SQLiteDatabase db=getWritableDatabase();
        try(Cursor c=db.rawQuery("SELECT body FROM recent WHERE k=?",new String[]{key})){
            if(!c.moveToFirst())return null;
            return new JSONObject(TaskLocal.open(key,c.getString(0)));
        }
    }
    synchronized void write(String key,JSONObject data)throws Exception{
        String body=TaskLocal.seal(key,data.toString());
        SQLiteDatabase db=getWritableDatabase();
        db.beginTransaction();
        try{
            db.execSQL("INSERT OR IGNORE INTO recent(k) VALUES(?)",new Object[]{key});
            db.execSQL("UPDATE recent SET seen=?,body=? WHERE k=?",new Object[]{System.currentTimeMillis(),body,key});
            db.execSQL("DELETE FROM recent WHERE k IN (SELECT k FROM recent ORDER BY pinned DESC,seen DESC,rowid DESC LIMIT -1 OFFSET 50)");
            db.setTransactionSuccessful();
        }finally{db.endTransaction();}
    }
    synchronized java.util.Set<String> pins(){
        java.util.Set<String> ids=new java.util.HashSet<>();
        try(Cursor c=getReadableDatabase().rawQuery("SELECT k FROM recent WHERE pinned=1",null)){
            while(c.moveToNext())ids.add(c.getString(0));
        }catch(Exception ignored){}
        return ids;
    }
    synchronized boolean pinned(String id){
        try(Cursor c=getReadableDatabase().rawQuery("SELECT pinned FROM recent WHERE k=?",new String[]{"thread:"+TaskLocal.digest(id)})){
            return c.moveToFirst()&&c.getInt(0)==1;
        }catch(Exception ignored){return false;}
    }
    synchronized boolean pin(String id,boolean enabled){
        try{
            String key="thread:"+TaskLocal.digest(id);
            getWritableDatabase().execSQL("UPDATE recent SET pinned=? WHERE k=? AND (?=0 OR (SELECT count(*) FROM recent WHERE pinned=1)<10)",
                new Object[]{enabled?1:0,key,enabled?1:0});
            return pinned(id)==enabled;
        }catch(Exception ignored){return false;}
    }
    synchronized void forget(String id){
        try{getWritableDatabase().delete("recent","k=?",new String[]{"thread:"+TaskLocal.digest(id)});}catch(Exception ignored){}
    }
    synchronized void revoke(){
        try{getWritableDatabase().delete("recent",null,null);}catch(Exception ignored){}
    }
}
