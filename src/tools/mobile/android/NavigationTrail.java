package org.example.companion;

import java.util.*;
import java.security.MessageDigest;
import java.nio.charset.StandardCharsets;
import android.os.SystemClock;
import android.view.accessibility.AccessibilityNodeInfo;
import org.json.*;

// Re-resolve each action from the live tree. No coordinates, node indexes,
// writes, text entry or cross-window actions are replayable.
final class NavigationTrail {
    private final Map<String,JSONObject> edges=new HashMap<>();
    private final Set<String> visited=new HashSet<>();
    private final String version;
    private JSONObject pending;
    private long start;
    private boolean stopped,returning;
    // Only an actual, successful remote navigation can reopen a segment.
    // Preserve visited frames, including rejected branches.
    void navigated(){
        if(stopped && pending==null){stopped=false;returning=true;}
    }
    private JSONArray results=new JSONArray();
    NavigationTrail(PhoneActions a,String pkg,JSONArray routes)throws Exception{
        version=pkg+":"+a.getPackageManager().getPackageInfo(pkg,0).getLongVersionCode();
        for(int i=0;i<routes.length();i++){
            JSONObject e=routes.getJSONObject(i);
            edges.put(e.getString("from"),e);
        }
    }
    private String hash(String value){
        try{
            byte[] data=MessageDigest.getInstance("SHA-256").digest(value.getBytes(StandardCharsets.UTF_8));
            StringBuilder b=new StringBuilder();
            for(int i=0;i<12;i++)b.append(Integer.toHexString((data[i]&255)|256).substring(1));
            return b.toString();
        }catch(Exception e){throw new IllegalStateException(e);}
    }
    private boolean safe(PhoneActions.Page p){
        return !p.blocked && !p.order && p.count<500 && !p.items.isEmpty();
    }
    String key(PhoneActions.Item i){
        if(i.label.isEmpty() || !i.ops.contains("tap") || i.node.isSelected() || i.node.isEditable() ||
            !(i.navigation() || i.label.matches(PhoneActions.READ_NAV)))return "";
        return hash(version+"|"+i.node.getViewIdResourceName()+"|"+i.label);
    }
    String frame(PhoneActions.Page p){
        if(!safe(p))return "";
        TreeSet<String> anchors=new TreeSet<>();
        for(PhoneActions.Item item:p.items){
            String k=key(item);
            if(!k.isEmpty())anchors.add(k);
        }
        return anchors.size()<2?"":hash(version+anchors.toString());
    }
    private PhoneActions.Item find(PhoneActions.Page p,String via){
        PhoneActions.Item found=null;
        for(PhoneActions.Item i:p.items)if(via.equals(key(i))){
            if(found!=null)return null;
            found=i;
        }
        return found;
    }
    void attach(JSONObject body,PhoneActions.Page p)throws Exception{
        String from=frame(p);
        JSONArray handles=new JSONArray();
        for(PhoneActions.Item i:p.items)handles.put(key(i));
        body.put("trail",new JSONObject().put("from",from).put("handles",handles).put("results",results));
        results=new JSONArray();
    }
    boolean advance(PhoneActions a,PhoneActions.Page p)throws Exception{
        if(stopped)return false;
        String from=frame(p);
        if(pending!=null){
            long ms=SystemClock.elapsedRealtime()-start;
            boolean arrived=from.equals(pending.getString("to"));
            if(!arrived && ms<1200 && safe(p)){a.later(180);return true;}
            results.put(new JSONObject().put("from",pending.getString("from")).put("ok",arrived).put("rejoined",returning).put("ms",ms));
            pending=null;returning=false;
            if(!arrived){stopped=true;return false;}
        }
        JSONObject edge=edges.get(from);
        if(edge==null || !visited.add(from) || visited.contains(edge.getString("to"))){stopped=true;return false;}
        stopped=true;
        String via=edge.getString("via");
        PhoneActions.Item old=find(p,via);
        if(old==null || !a.unlocked())return false;
        AccessibilityNodeInfo root=a.separateRoot();
        if(root==null)return a.id==null;
        PhoneActions.Page live=a.new Page(root);
        if(live.window!=p.window || !from.equals(frame(live)))return false;
        PhoneActions.Item now=find(live,via);
        if(now==null || !old.same(now))return false;
        AccessibilityNodeInfo button=a.clickable(now.node);
        if(button==null || !button.refresh() || !button.isVisibleToUser() || !button.isEnabled() ||
            button.getWindowId()!=p.window || !now.node.refresh() || !via.equals(key(now)) ||
            !button.equals(a.clickable(now.node)) || !button.performAction(AccessibilityNodeInfo.ACTION_CLICK))return false;
        pending=edge;stopped=false;start=SystemClock.elapsedRealtime();
        a.later(360);
        return true;
    }
}
