package org.example.companion;

import android.content.SharedPreferences;
import android.os.SystemClock;
import android.view.accessibility.AccessibilityNodeInfo;
import java.util.EnumSet;
import org.json.JSONArray;
import org.json.JSONObject;
import static org.example.companion.RouteMemory.Step;
import static org.example.companion.RouteMemory.Step.*;

// One controller per task. Cache only actions in this closed vocabulary.
// Every step needs a new, unique live node on the same independent display.
final class LocalNavigation {
    private final EnumSet<Step> tried=EnumSet.noneOf(Step.class);
    private final RouteMemory memory;
    private JSONArray path=new JSONArray();
    private Step pending;
    private long elapsed,started;
    private boolean stopped,cached,remote;
    private int waits,redraws,launchChecks,resultChecks;
    private String failed;

    LocalNavigation(PhoneActions a,String pkg,boolean baseline){
        boolean eligible=(a.musicFolders && "tv.danmaku.bili".equals(pkg)) ||
           (a.nearby && "com.sankuai.meituan".equals(pkg));
        memory=cache(a,pkg,!baseline && eligible);
    }
    static RouteMemory cache(PhoneActions a,String pkg,boolean enabled){
        RouteMemory.Store store=null;
        long version=0;
        if(enabled)try{
            version=a.getPackageManager().getPackageInfo(pkg,0).getLongVersionCode();
            SharedPreferences prefs=a.getSharedPreferences(("com.sankuai.meituan".equals(pkg)?"nav_v3_":"nav_v1_")+pkg,0);
            store=new RouteMemory.Store(){
                public String read(String key){return prefs.getString(key,"");}
                public void write(String key,String value){prefs.edit().putString(key,value).apply();}
            };
        }catch(Exception ignored){}
        return new RouteMemory(store,version,System.currentTimeMillis());
    }
    boolean warmStart(){return (memory.allows(DELIVERY) && memory.learned(FOOD)) || memory.allows(PROFILE) && memory.learned(LIBRARY) && memory.learned(TRACKS);}
    void verified(){memory.verified();}
    JSONArray take(){JSONArray result=path;path=new JSONArray();return result;}
    String failed(){return failed;}
    private static boolean has(PhoneActions.Page p,String label){
        for(PhoneActions.Item i:p.items)if(i.label.equals(label))return true;
        return false;
    }
    private static boolean any(PhoneActions.Page p,String regex){
        java.util.regex.Pattern pattern=java.util.regex.Pattern.compile(regex);
        for(PhoneActions.Item i:p.items)if(pattern.matcher(i.label).matches())return true;
        return false;
    }
    private static PhoneActions.Item unique(PhoneActions.Page p,Step s){
        if(s==DELIVERY || s==FOOD){
            // The category strip and promotions share labels. Identify the
            // strip by the neighbouring category, ignoring non-clickable titles.
            PhoneActions.Item single=null,strip=null;
            int count=0,pairs=0;
            String previous="";
            for(PhoneActions.Item i:p.items){
                if(!i.ops.contains("tap"))continue;
                if(i.label.equals(s.label)){
                    count++;single=i;
                    if(s==FOOD && previous.equals("美食")){pairs++;strip=i;}
                }
                if(s==DELIVERY && i.label.equals("美食") && previous.equals("外卖")){
                    pairs++;strip=single;
                }
                if(i.label.matches(PhoneActions.READ_NAV))previous=i.label;
            }
            return count==1?single:pairs==1?strip:null;
        }
        PhoneActions.Item hit=null;
        for(PhoneActions.Item i:p.items)if(i.label.equals(s.label) || (s==NEAREST && nearest(i.label))){
            if(hit!=null || !i.ops.contains("tap"))return null;
            hit=i;
        }
        return hit;
    }
    static boolean nearest(String label){
        return label.matches("距离最近|距离优先|由近到远|从近到远");
    }
    boolean awaitResults(PhoneActions.Page p){
        // Loading samples must not consume the separate stale-action budget.
        if(resultChecks>=3)return false;
        if(p.items.size()>=18 && (p.items.size()>=48 || !has(p,SORT.label) ||
            any(p,".*(月售|起送|配送费|[0-9](km|m|米|公里)).*")))return false;
        resultChecks++;
        return true;
    }
    private static boolean channel(PhoneActions.Page p){
        return has(p,"外卖") && has(p,"美食") && has(p,"首页") && has(p,"搜索入口")
            && !has(p,"视频") && unique(p,DELIVERY)==null && unique(p,FOOD)!=null;
    }
    private static boolean menu(PhoneActions.Page p){
        return unique(p,NEAREST)!=null && any(p,"销量最高|评分最高|好评优先|配送最快|速度最快|人均最低");
    }
    private Step candidate(PhoneActions a,PhoneActions.Page p){
        if(any(p,"登录|授权|付款|去结算|提交订单|确认|取消|关闭弹窗|搜索框|已填搜索框"))return null;
        if(a.musicFolders && "tv.danmaku.bili".equals(a.target)){
            if(has(p,TRACKS.label))return TRACKS;
            if(has(p,LIBRARY.label) && !has(p,"音乐"))return LIBRARY;
            if(any(p,"首页|推荐|动态|搜索入口") &&
                !any(p,"个人列表入口|音乐列表入口|音乐|收藏夹"))return PROFILE;
        }else if(a.nearby && "com.sankuai.meituan".equals(a.target)){
            if(menu(p) || (tried.contains(SORT) && unique(p,NEAREST)!=null))return NEAREST;
            for(PhoneActions.Item i:p.items)if(nearest(i.label))return null;
            if(has(p,SORT.label))return SORT;
            if(channel(p))return FOOD;
            if(any(p,"首页|团购|美食|搜索入口") && unique(p,DELIVERY)!=null)return DELIVERY;
        }
        return null;
    }
    private static boolean arrived(Step s,PhoneActions.Page p){
        switch(s){
            case PROFILE:return unique(p,LIBRARY)!=null;
            case LIBRARY:return unique(p,TRACKS)!=null;
            case TRACKS:return !has(p,TRACKS.label) && any(p,"音乐|音乐收藏夹") && p.items.size()>3;
            case DELIVERY:return channel(p) || has(p,SORT.label) || menu(p);
            case FOOD:return has(p,SORT.label) || menu(p);
            case SORT:return unique(p,NEAREST)!=null;
            case NEAREST:return !menu(p) && any(p,"距离最近|距离优先|由近到远|从近到远") && any(p,".*(配送费|起送|月售|[0-9](km|m|米|公里)).*");
            default:return false;
        }
    }
    private void begin(Step s,boolean replay,boolean fromMac,long ms){
        tried.add(s);pending=s;cached=replay;remote=fromMac;elapsed=ms;
        started=SystemClock.elapsedRealtime();
        waits=redraws=0;
    }
    // A remote action can teach an edge, but never counts as a phone hit.
    void remoteTap(PhoneActions a,PhoneActions.Page page,String label){
        Step s=Step.named(label);
        if(!stopped && s!=null && s!=DELIVERY && s!=FOOD && candidate(a,page)==s && unique(page,s)!=null && !tried.contains(s))
            begin(s,false,true,0);
        else memory.breakChain();
    }
    private boolean redraw(PhoneActions a){
        if(++redraws>2)stopped=true;
        a.later(220);
        return true;
    }
    private boolean miss(Step s){
        memory.failed(s);
        stopped=true;
        failed=s.label;
        pending=null;
        return false;
    }
    boolean advance(PhoneActions a,PhoneActions.Page page)throws Exception{
        if(stopped || !a.browse || a.skipped || a.directSearch || page.order || page.blocked)return false;
        long start=SystemClock.elapsedRealtime();
        if(pending!=null){
            if(!arrived(pending,page)){
                if(++waits<=(a.musicFolders?6:3)){a.later(200);return true;}
                return miss(pending);
            }
            memory.observed(pending,start-started);
            if(!remote)path.put(new JSONObject().put("label",pending.label).put("ms",elapsed).put("cached",cached));
            pending=null;
        }
        // Some launches show an incomplete tab bar before the feed fills.
        // Sample again before deciding, without making node count a condition.
        if(a.musicFolders && a.step==0 && tried.isEmpty() && (page.items.size()<32 || unique(page,PROFILE)==null) &&
            !any(page,"个人列表入口|音乐列表入口|音乐|收藏夹") && launchChecks++<4){
            a.later(220);
            return true;
        }
        // During the initial render the only "外卖" may be a search
        // suggestion. It must never stand in for the category button.
        if(a.nearby && tried.isEmpty() && a.step==0 && has(page,"视频") &&
            has(page,"首页") && unique(page,DELIVERY)==null && launchChecks++<4){
            a.later(180);return true;
        }
        Step s=candidate(a,page);
        if(s==null || tried.contains(s))return false;
        boolean replay=memory.allows(s);
        if(a.adaptiveReplay && !replay)return false;
        // A previous task's cooldown suppresses cache replay only. A fresh
        // exact folder match can still take the normal checked local path.
        if(memory.cooling(s) && s!=LIBRARY && s!=TRACKS){
            if(s==SORT)failed=s.label;
            return false;
        }
        if(!replay && s==PROFILE)return false;
        PhoneActions.Item item=unique(page,s);
        if(item==null)return false;
        AccessibilityNodeInfo root=a.root();
        if(root==null){if(a.id!=null)a.later(300);return true;}
        PhoneActions.Page live=a.new Page(root);
        PhoneActions.Item fresh=unique(live,s);
        if(live.blocked || live.order || live.window!=page.window){stopped=true;a.later(260);return true;}
        if(fresh==null || candidate(a,live)!=s || !item.same(fresh))return redraw(a);
        AccessibilityNodeInfo button=a.clickable(fresh.node);
        if(button==null || !button.refresh() || button.getWindowId()!=page.window ||
            !button.isVisibleToUser() || !button.isEnabled() || !fresh.node.refresh() ||
            !button.equals(a.clickable(fresh.node)))return redraw(a);
        if(!button.performAction(AccessibilityNodeInfo.ACTION_CLICK))return miss(s);
        begin(s,replay,false,SystemClock.elapsedRealtime()-start);
        android.util.Log.i("CompanionScreen","local "+s.name()+" cached="+replay);
        a.later(replay?memory.delay(s,360):s==DELIVERY?620:s==SORT?260:s==PROFILE?560:430);
        return true;
    }
}
