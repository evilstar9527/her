package org.example.companion;

import android.content.*;
import android.os.*;
import android.view.accessibility.AccessibilityEvent;
import java.util.*;
import org.json.JSONArray;

// Main display clicks only. No tree walks, view IDs or free text. One coarse last-use day per key.
// Give the planner only the most frequent navigation labels, never a replay command.
final class Habits {
    static final Set<String> APPS=Collections.unmodifiableSet(new HashSet<>(Arrays.asList(
        "com.sankuai.meituan","com.jingdong.app.mall","com.tencent.mm","com.ss.android.lark",
        "tv.danmaku.bili","com.tencent.qqmusic","is.follow","com.xingin.xhs","com.dragon.read")));
    private static final List<String> LABELS=Arrays.asList(
        "首页","外卖","京东外卖","美团外卖","搜索","分类","附近","美食","店铺","订单","购物车",
        "消息","微信","通讯录","聊天","会话","未读","回复","收藏","发现","推荐","动态",
        "音乐","歌单","我喜欢","最近播放","播放列表","排行榜","关注","订阅","文章","全部","视频");
    private final SharedPreferences prefs;
    private String previousApp,previous;
    private long last;
    private static long day(){return System.currentTimeMillis()/86400000L;}
    Habits(Context context){
        prefs=context.getSharedPreferences("navigation",Context.MODE_PRIVATE);
        SharedPreferences.Editor edit=prefs.edit();
        for(Map.Entry<String,?> row:prefs.getAll().entrySet()){
            if(!(row.getValue() instanceof Integer))continue;
            String k=row.getKey();
            if(!prefs.contains("day:"+k))edit.putLong("day:"+k,day());
            else if(day()-prefs.getLong("day:"+k,0)>=90)
                edit.remove(k).remove("day:"+k).remove("weight:"+k);
        }
        edit.apply();
    }
    static String label(CharSequence value){
        if(value==null || value.length()>8)return null;
        String text=value.toString().trim();
        return LABELS.contains(text)?text:null;
    }
    void click(AccessibilityEvent e){
        if(Build.VERSION.SDK_INT<30 || e.getDisplayId()!=0 || e.isPassword() ||
            (Build.VERSION.SDK_INT>=34 && e.isAccessibilityDataSensitive()))return;
        String app=String.valueOf(e.getPackageName());
        if(!APPS.contains(app))return;
        String target=label(e.getContentDescription());
        if(target==null && e.getText().size()==1)target=label(e.getText().get(0));
        long now=SystemClock.elapsedRealtime();
        if(target==null){previous=null;return;}
        if(app.equals(previousApp) && target.equals(previous) && now-last<700)return;
        SharedPreferences.Editor edit=prefs.edit();
        count(edit,app+"/"+target);
        if(app.equals(previousApp) && previous!=null && !target.equals(previous) && now-last<30000)
            count(edit,app+"/"+previous+"/"+target);
        edit.apply();
        previous=target;previousApp=app;last=now;
    }
    private void count(SharedPreferences.Editor edit,String key){
        edit.putInt(key,Math.min(10000,prefs.getInt(key,0)+1));
        edit.putFloat("weight:"+key,Math.min(32f,weight(key)+1)).putLong("day:"+key,day());
    }
    int samples(){
        int n=0;
        for(Object v:prefs.getAll().values())if(v instanceof Integer)n+=(Integer)v;
        return n;
    }
    private float weight(String key){
        long elapsed=Math.max(0,day()-prefs.getLong("day:"+key,day()));
        float w=prefs.getFloat("weight:"+key,Math.min(4,prefs.getInt(key,0)));
        return elapsed>=90?0:(float)(w*Math.pow(.5,elapsed/14.0));
    }
    private float rank(String app,String from,String to){
        return weight(app+"/"+to)+(LABELS.contains(from)?weight(app+"/"+from+"/"+to)*3:0);
    }
    JSONArray hints(String app,String from){
        JSONArray out=new JSONArray();
        if(!APPS.contains(app))return out;
        List<String> labels=new ArrayList<>(LABELS);
        labels.sort((a,b)->Float.compare(rank(app,from,b),rank(app,from,a)));
        for(String s:labels){
            if(out.length()>=6)break;
            if(weight(app+"/"+s)<1.25)continue;
            out.put(s);
        }
        return out;
    }
}
