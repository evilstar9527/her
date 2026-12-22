package org.example.companion;

import android.app.KeyguardManager;
import android.view.Display;
import android.view.accessibility.*;
import android.util.SparseArray;
import java.util.*;
import org.json.*;

// Keep window identity on the handset. Never export titles, contacts or messages.
final class PageTracker {
    private final Map<Integer,String> roles=new HashMap<>();
    private final Food service;
    PageTracker(Food service){this.service=service;}
    synchronized void mark(int window,String page){roles.put(window,page);}
    synchronized void observe(AccessibilityEvent e){
        if(e.getEventType()!=AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED)return;
        String c=PhoneActions.str(e.getClassName());
        if(c.startsWith("android.widget.") || c.startsWith("android.view."))return;
        String page="页面未核实";
        if(WeChat.PKG.equals(PhoneActions.str(e.getPackageName()))){
            if(c.contains(".transmit.") || c.endsWith("ShareImgUI"))page="分享页";
            else if(c.contains("ChattingUI"))page="聊天页";
            else if(c.contains("Search"))page="搜索页";
        }else if(c.contains("Search"))page="搜索页";
        mark(e.getWindowId(),page);
    }
    JSONObject snapshot()throws JSONException{return snapshot(new Sample());}
    private JSONObject snapshot(Sample sample)throws JSONException{
        boolean locked=!service.getSystemService(android.os.PowerManager.class).isInteractive() || service.getSystemService(KeyguardManager.class).isKeyguardLocked();
        JSONArray list=new JSONArray();
        if(!locked)collect(list,sample);
        return new JSONObject().put("locked",locked).put("pages",list);
    }
    private static final okhttp3.OkHttpClient http=new okhttp3.OkHttpClient.Builder().followRedirects(false)
        .callTimeout(2400,java.util.concurrent.TimeUnit.MILLISECONDS).build();
    private static class Sample {
        int id=-1,display;
        android.graphics.Rect bounds=new android.graphics.Rect();
        JSONObject row;
    }
    void report(String ticket){
        if(ticket.isEmpty()){reply(ticket,null,null);return;}
        Sample sample=new Sample();
        try{
            snapshot(sample);
            if(sample.id<0 || android.os.Build.VERSION.SDK_INT<34){reply(ticket,null,null);return;}
            service.takeScreenshotOfWindow(sample.id,http.dispatcher().executorService(),
                new android.accessibilityservice.AccessibilityService.TakeScreenshotCallback(){
                public void onFailure(int error){service.main.post(()->reply(ticket,null,null));}
                public void onSuccess(android.accessibilityservice.AccessibilityService.ScreenshotResult result){
                    String page=null;
                    try{
                        WindowFrame frame=new WindowFrame(result,sample.bounds,true);
                        if(service.getSystemService(KeyguardManager.class).isKeyguardLocked())return;
                        String json=new JSONObject().put("id",ticket).put("stage","page").put("image",frame.jpeg).toString();
                        okhttp3.Request req=new okhttp3.Request.Builder().url(Endpoint.URL.replace("wss://","https://").replace("ws://","http://").replace("/call","/transfer-test"))
                            .header("X-Companion-Client","android").header("X-Companion-History",History.clientKey(service)).post(okhttp3.RequestBody.create(okhttp3.MediaType.parse("application/json"),json)).build();
                        try(okhttp3.Response res=http.newCall(req).execute()){
                            page=new JSONObject(res.body().string()).optString("page",null);
                        }
                    }catch(Exception ignored){}
                    finally{
                        String role=page;
                        service.main.post(()->reply(ticket,sample,role));
                    }
                }
            });
        }catch(Exception e){reply(ticket,null,null);}
    }
    private void reply(String ticket,Sample before,String role){
        try{
            Sample current=new Sample();
            JSONObject state=snapshot(current);
            if(!ticket.isEmpty())state.put("ticket",ticket);
            if(role!=null && before!=null && current.id==before.id && current.display==before.display &&
                current.bounds.equals(before.bounds) && current.row!=null)current.row.put("page",role);
            service.link.send(ActionLink.EVENT,"pages:"+state,false);
        }catch(Exception ignored){}
    }
    private synchronized void collect(JSONArray list,Sample sample)throws JSONException{
        SparseArray<List<AccessibilityWindowInfo>> displays=service.getWindowsOnAllDisplays();
        Set<Integer> visible=new HashSet<>();
        for(int i=0;i<displays.size();i++){
            int id=displays.keyAt(i);
            boolean primary=id==Display.DEFAULT_DISPLAY;
            if(!primary && service.pages.values().stream().noneMatch(p->p.displayId==id && p.boundDisplay()!=null))continue;
            for(AccessibilityWindowInfo w:displays.valueAt(i)){
                if(w.getType()!=AccessibilityWindowInfo.TYPE_APPLICATION || w.getDisplayId()!=id)continue;
                if(primary && !w.isActive() && !w.isFocused())continue;
                AccessibilityNodeInfo root=w.getRoot();
                if(root==null)break;
                String pkg=PhoneActions.str(root.getPackageName());
                String app=PhoneActions.knownApp(pkg);
                if(app==null)for(Map.Entry<String,PhoneActions> e:service.pages.entrySet())
                    if(pkg.equals(e.getValue().pagePackage)){app=e.getKey();break;}
                if(app==null)break;
                visible.add(w.getId());
                String page=roles.getOrDefault(w.getId(),"页面未核实");
                if(WeChat.PKG.equals(pkg) && root.getChildCount()>0){
                    WeChat.View v=new WeChat.View(root);
                    if(!v.bad){
                        if(v.unique("选择一个聊天")!=null || v.unique("发送给")!=null || v.unique("留在微信")!=null)page="分享页";
                        else if(v.editor()!=null && (v.unique("表情")!=null || v.unique("聊天信息")!=null))page="聊天页";
                        else if(v.tab("通讯录") && v.tab("发现"))page="会话列表";
                    }
                }
                JSONObject row=new JSONObject().put("app",app).put("display",primary?"主屏":"独立屏").put("page",page);
                list.put(row);
                if(sample.id<0 && WeChat.PKG.equals(pkg) && "页面未核实".equals(page) && !root.isPassword()){
                    sample.id=w.getId();sample.display=id;sample.row=row;w.getBoundsInScreen(sample.bounds);
                }
                break;
            }
        }
        roles.keySet().retainAll(visible);
    }
}
