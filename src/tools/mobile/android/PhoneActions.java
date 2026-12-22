package org.example.companion;

import android.accessibilityservice.AccessibilityService.*;
import android.app.*;
import android.accessibilityservice.GestureDescription;
import android.content.*;
import android.graphics.Rect;
import android.hardware.display.DisplayManager;
import android.view.Display;
import okhttp3.*;
import java.util.*;
import org.json.*;
import java.util.regex.Pattern;
import android.os.*;
import android.view.accessibility.*;
import android.content.pm.*;
import android.accessibilityservice.AccessibilityServiceInfo;

public class PhoneActions extends ContextWrapper {
    final Food food;
    final int NOTE;
    volatile Messenger pageHost;
    volatile JSONObject pending;
    PhoneActions(Food food,int note){
        super(food);this.food=food;NOTE=note;
        thread=new HandlerThread("Companion-page-"+note);
        thread.start();
        handler=new Handler(thread.getLooper());
        control=new Handler(thread.getLooper());
    }
    boolean reused;
    void submit(JSONObject request,String app,Messenger host){
        String token=request.optString("id");
        if(transferring || (wechat!=null && !request.optBoolean("handoff"))){
            food.fail(token,"这个应用正在接管或发送中。");return;
        }
        if(id!=null)finish("已停止上一项操作。");
        id=token;
        if(request.has("operation") && (request.has("viewChat") || request.has("wechat"))){
            JSONObject target=request.optJSONObject("wechat");
            String op=request.has("viewChat")?"chat.open":target!=null && target.optBoolean("lookup")?"contacts.search":"messages.send";
            if(!op.equals(request.optString("operation")) || (request.has("viewChat") && target!=null)){
                finish("微信请求与目标不一致。");return;
            }
        }
        // Only a scoped WeChat request can attach to an already focused chat.
        // A secondary task can never redirect itself to the primary display.
        if(request.has("viewChat") && "微信".equals(app) && unlocked() && focusedWeChat()!=null){
            if(request.optJSONObject("viewChat")!=null && request.optJSONObject("viewChat").optBoolean("verifyOnly")){
                finish("微信正在主屏，未切换页面。");return;
            }
            try{
                wechat=new WeChat(request.getJSONObject("viewChat").put("viewOnly",true));
                wechat.foreground=true;
                taskDisplay=getSystemService(DisplayManager.class).getDisplay(Display.DEFAULT_DISPLAY);
                watch(WeChat.PKG);
                until=SystemClock.elapsedRealtime()+30000;
                handler.postDelayed(()->{if(token.equals(id))finish(wechat.timeout());},30000);
                later(wechat.start(this));
            }catch(Exception e){finish("无法核实聊天页面。");}
            return;
        }
        JSONObject msg=request.optJSONObject("wechat");
        // A primary-display request is explicit. Never fall back to it
        // after a failed secondary operation, or vice versa.
        boolean main=request.optBoolean("mainWeChat");
        boolean attach=request.optBoolean("allowCurrentWeChat") && focusedWeChat()!=null;
        if(main || attach){
            if(msg==null || !"微信".equals(app) || msg.has("expected") || msg.has("viewOnly")
                    || (main && !request.has("operation")) || !unlocked()){
                finish("主屏微信请求不可用，未执行。");return;
            }
            try{
                wechat=new WeChat(msg);
                wechat.foreground=true;
                taskDisplay=getSystemService(DisplayManager.class).getDisplay(Display.DEFAULT_DISPLAY);
                watch(WeChat.PKG);
                seen=focusedWeChat()!=null;
                if(!seen){
                    if(!main){finish("微信已离开前台，已停止。");return;}
                    Intent launch=getPackageManager().getLaunchIntentForPackage(WeChat.PKG);
                    if(launch==null){finish("无法打开微信。");return;}
                    launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK|Intent.FLAG_ACTIVITY_SINGLE_TOP);
                    startActivity(launch,ActivityOptions.makeBasic().setLaunchDisplayId(Display.DEFAULT_DISPLAY).toBundle());
                }
                until=SystemClock.elapsedRealtime()+45000;
                handler.postDelayed(()->{if(token.equals(id))finish(wechat.timeout());},45000);
                later(wechat.start(this));
            }catch(Exception e){finish("微信请求无效，没有发送。");}
            return;
        }
        reused=connected();
        if(reused){
            begin(request);
        }else if(host==null || request.optBoolean("handoff") || app.isEmpty()){
            finish("独立屏未连接。");
        }else{
            pending=request;
            displayName="Companion-"+UUID.randomUUID().toString().replace("-","").substring(0,16);
            Message m=Message.obtain(null,3);
            m.replyTo=food.link.inbox;
            m.getData().putString("name",displayName);
            m.getData().putBoolean("localIme","微信".equals(app));
            handler.postDelayed(()->{if(pending==request)finish("无法创建独立屏。");},8000);
            try{host.send(m);}catch(RemoteException e){finish("独立屏服务未连接。");}
        }
        food.update();
    }
    AccessibilityNodeInfo focusedWeChat(){
        for(AccessibilityWindowInfo w:food.getWindows()){
            if(w.getDisplayId()!=Display.DEFAULT_DISPLAY || w.getType()!=AccessibilityWindowInfo.TYPE_APPLICATION)continue;
            if(!w.isFocused() && !w.isActive())continue;
            AccessibilityNodeInfo r=w.getRoot();
            return r!=null && WeChat.PKG.equals(str(r.getPackageName()))?r:null;
        }
        return null;
    }
    boolean stillHere(AccessibilityNodeInfo n){
        if(wechat==null || !wechat.foreground)return true;
        AccessibilityNodeInfo current=unlocked()?focusedWeChat():null;
        return n!=null && current!=null && current.getWindowId()==n.getWindowId();
    }
    boolean connected(){return pageHost!=null && pageHost.getBinder().isBinderAlive() && available(boundDisplay());}
    long missingSince;
    volatile String target;
    WeChat wechat;
    // Explicitly bind the dedicated display for this boot only. Never choose
    // another monitor by position, or redirect a failed launch to display 0.
    static final String WORKSPACE="workspace";
    static int boot(Context c){
        return android.provider.Settings.Global.getInt(c.getContentResolver(),android.provider.Settings.Global.BOOT_COUNT,-1);
    }
    static Display workspace(Context c){
        SharedPreferences p=c.getSharedPreferences(WORKSPACE,0);
        int id=p.getInt("display",-1);
        if(id<=0 || p.getInt("boot",-2)!=boot(c))return null;
        Display d=c.getSystemService(DisplayManager.class).getDisplay(id);
        return d!=null && d.isValid() && d.getName().equals(p.getString("name",""))?d:null;
    }
    Display taskDisplay;
    static Messenger endpoint;
    static final Messenger lifetime=new Messenger(new Handler(Looper.getMainLooper()));
    public static final class BindDisplay extends BroadcastReceiver {
        public void onReceive(Context context,Intent intent){
            int display=intent.getIntExtra("display",-1);
            Display d=context.getSystemService(DisplayManager.class).getDisplay(display);
            String name=intent.getStringExtra("name");
            if(display<=0 || d==null || !d.isValid() || boot(context)<0 || name==null ||
                !name.matches("Companion-[a-f0-9]{16}") || !name.equals(d.getName()))return;
            if(intent.hasExtra("wireless")){
                int port=intent.getIntExtra("wireless",-1);
                if(port!=0 && (port<1024 || port>65535))return;
                PendingResult receipt=goAsync();
                Request req=new Request.Builder().url(Endpoint.URL.replace("wss://","https://").replace("ws://","http://").replace("/call","/wireless"))
                    .header("X-Companion-Client","android").header("X-Companion-History",History.clientKey(context)).header("X-Companion-Port",String.valueOf(port))
                    .post(RequestBody.create(null,new byte[0])).build();
                Call.client.newCall(req).enqueue(new Callback(){
                    public void onFailure(okhttp3.Call c,java.io.IOException e){android.util.Log.w("CompanionPort",e.getClass().getSimpleName());receipt.finish();}
                    public void onResponse(okhttp3.Call c,Response r){android.util.Log.i("CompanionPort","status "+r.code());r.close();receipt.finish();}
                });
                return;
            }
            context.getSharedPreferences(WORKSPACE,0).edit().putInt("display",display)
                .putInt("boot",boot(context)).putString("name",name).apply();
            Messenger service=intent.getParcelableExtra("endpoint");
            if(service!=null){
                Message hello=Message.obtain(null,1);
                hello.replyTo=lifetime;
                try{
                    service.send(hello);
                    if(endpoint==null||!endpoint.equals(service)){
                        service.getBinder().linkToDeath(()->new Handler(Looper.getMainLooper()).post(()->{
                            if(endpoint==service){endpoint=null;TaskChannel.bindingChanged();}
                        }),0);
                        endpoint=service;
                    }
                    TaskChannel.bindingChanged();
                }catch(RemoteException ignored){}
            }
            setResultCode(1);
        }
    }
    static boolean available(Display d){
        return d!=null && d.isValid() && d.getState()==Display.STATE_ON;
    }
    void launchSeparate(Intent launch){
        launchSeparate(launch,SystemClock.elapsedRealtime()+2000);
    }
    boolean launchPending;
    void launchSeparate(Intent launch,long settleUntil){
        launchPending=false;
        taskDisplay=boundDisplay();
        if(!available(taskDisplay)){
            finish("独立屏未连接，已保留你的当前页面。");return;
        }
        String pkg=launch.getComponent().getPackageName();
        for(AccessibilityWindowInfo w:food.getWindows()){
            if(w.getType()!=AccessibilityWindowInfo.TYPE_APPLICATION)continue;
            AccessibilityNodeInfo r=w.getRoot();
            if(r!=null && pkg.equals(str(r.getPackageName()))){
                // The share animation can leave an inactive window on the
                // default display. Wait for it to disappear, never target it.
                if(wechat!=null && wechat.viewOnly && !w.isFocused() && !w.isActive() &&
                        SystemClock.elapsedRealtime()<settleUntil && id!=null){
                    String token=id;
                    launchPending=true;
                    handler.postDelayed(()->{
                        if(!token.equals(id))return;
                        if(!unlocked()){finish(wechat.locked());return;}
                        try{launchSeparate(launch,settleUntil);}
                        catch(Exception e){finish("无法返回微信会话列表。");}
                    },180);
                    return;
                }
                finish("目标应用正在主屏使用，已暂停。");return;
            }
        }
        int display=taskDisplay.getDisplayId();
        launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK|Intent.FLAG_ACTIVITY_MULTIPLE_TASK);
        if(!getPackageManager().hasSystemFeature(PackageManager.FEATURE_ACTIVITIES_ON_SECONDARY_DISPLAYS)
            || !getSystemService(ActivityManager.class).isActivityStartAllowedOnDisplay(this,display,launch)){
            finish("系统不允许此应用在独立屏打开，已停止。");return;
        }
        watch(pkg);
        pagePackage=pkg;
        // Continue on the existing task instead of resetting its navigation stack.
        if(reused && !freshEntry && Intent.ACTION_MAIN.equals(launch.getAction()) && (separateRoot()!=null || id==null))return;
        if(knownApp(pkg)!=null)launchAt=SystemClock.elapsedRealtime();
        startActivity(launch,ActivityOptions.makeBasic().setLaunchDisplayId(display).toBundle());
    }
    AccessibilityNodeInfo separateRoot(){
        Display bound=boundDisplay();
        if(!available(taskDisplay)||!available(bound)||bound.getDisplayId()!=taskDisplay.getDisplayId()||
            !bound.getName().equals(taskDisplay.getName())){finish("独立屏已断开，操作停止。");return null;}
        int display=taskDisplay.getDisplayId();
        List<AccessibilityWindowInfo> windows=food.getWindowsOnAllDisplays().get(display);
        if(windows==null)return null;
        for(AccessibilityWindowInfo w:windows){
            if(w.getDisplayId()!=display)continue;
            if(w.getType()!=AccessibilityWindowInfo.TYPE_APPLICATION){
                if(w.getType()==AccessibilityWindowInfo.TYPE_INPUT_METHOD && wechat!=null)continue;
                if(w.getType()==AccessibilityWindowInfo.TYPE_INPUT_METHOD || w.isActive())return null;
                continue;
            }
            // A floating input accessory is a separate, non-focused child
            // window. It cannot establish the identity of a conversation.
            if(wechat!=null && !w.isFocused() && w.getParent()!=null)continue;
            AccessibilityNodeInfo node=w.getRoot();
            if(node!=null && (target==null || target.equals(str(node.getPackageName()))))return node;
            if(seen && node!=null){finish("已切换应用，原页面操作已停止。");return null;}
            if(node==null)return null;
            String owner=str(node.getPackageName());
            if(START_UI.equals(owner) && allowAssociation(node))return null;
            if(owner.equals("com.oplus.securitypermission") || owner.endsWith(".permissioncontroller")){
                finish("独立屏上有系统弹窗，请在 Companion 左上角点把独立屏切到主屏，亲自确认。");
            }
            return null;
        }
        return null;
    }

    void watch(String pkg){
        target=pkg;
        food.update();
    }
    String normalize(String label){
        return label.replace(" ","").toLowerCase(java.util.Locale.ROOT);
    }
    static String canonical(String label){
        switch(label.replace(" ","").toLowerCase(Locale.ROOT)){
            case "美团":case "meituan":return "美团";
            case "微信":case "wechat":return "微信";
            case "小红书":case "rednote":return "小红书";
            case "京东":case "jd":return "京东";
            case "番茄小说":case "番茄免费小说":return "番茄小说";
            case "b站":case "bilibili":case "哔哩哔哩":return "哔哩哔哩";
            default:return label.replace(" ","").toLowerCase(Locale.ROOT);
        }
    }
    Intent resolve(String label){
        String name=normalize(label);
        if(name.equals("b站"))name="哔哩哔哩";
        PackageManager pm=getPackageManager();
        for(String pkg:new String[]{MEITUAN,WeChat.PKG,"com.xingin.xhs","com.jingdong.app.mall","tv.danmaku.bili","com.dragon.read"})
            if(canonical(name).equals(knownApp(pkg)))return pm.getLaunchIntentForPackage(pkg);
        Intent launcher=new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER);
        if(name.equals("设置")){
            Intent settings=new Intent(android.provider.Settings.ACTION_SETTINGS);
            ComponentName component=settings.resolveActivity(pm);
            if(component!=null)return settings.setComponent(component);
        }
        String pkg=null;
        for(ResolveInfo r:pm.queryIntentActivities(launcher,0)){
            if(!normalize(r.loadLabel(pm).toString()).equals(name))continue;
            String candidate=r.activityInfo.packageName;
            if(pkg!=null && !pkg.equals(candidate))return null;
            pkg=candidate;
        }
        if(pkg==null || pkg.equals(getPackageName()))return null;
        return pm.getLaunchIntentForPackage(pkg);
    }
    final HandlerThread thread;
    final Handler handler,control;
    volatile String id;
    String typed="";
    int step;
    boolean seen;
    boolean skipped,cartAllowed,checkoutAllowed,checkingOrder,freeOption;
    long until;
    okhttp3.Call request;
    static final Pattern PRIVATE=Pattern.compile("密码|验证码|身份证|信用卡|银行卡|付款码|支付码|私钥|助记词|收货地址|收件人|登录验证|password|passcode|sign in|one.time.code",Pattern.CASE_INSENSITIVE);
    static final Pattern ORDER=Pattern.compile("提交订单|确认下单|立即下单|去支付|确认支付|立即支付|确认付款|提交并支付");
    static final Pattern BAD=Pattern.compile("增加|减少|确认|接受|注册|同意|允许|授权|登录|退出|注销|提交|结算|下单|购买|预订|发送|转发|分享|发布|付款|支付|转账|删除|清空|卸载|安装|下载|领取|充值|拨打|呼叫|开通|订阅|收藏(?!夹)|关注|点赞|加入|加购|修改|开启|关闭|切换|重置|保存|申请|绑定|添加|新建|创建|写入|移除|立即|同意|拒绝|举报|拉黑|清理|更新|升级|取消|checkout|order now|purchase|subscribe|place order|pay|delete|send|submit|allow|install|buy|log ?in|sign ?(up|in)|call|remove|apply|save|accept|agree|join|enable|disable|update",Pattern.CASE_INSENSITIVE);
    public static class Cancel extends BroadcastReceiver {
        public void onReceive(Context c,Intent i){
            if(Food.active!=null)for(PhoneActions a:Food.active.pages.values())
                a.control.post(()->{if(a.id!=null && a.id.equals(i.getAction()))a.finish("已停止手机操作。");});
        }
    }
    static final String START_UI="com.oplus.securitypermission";
    static final String MEITUAN="com.sankuai.meituan";
    static String knownApp(String pkg){
        if("com.jingdong.app.mall".equals(pkg))return "京东";
        if("com.dragon.read".equals(pkg))return "番茄小说";
        if(MEITUAN.equals(pkg))return "美团";
        if(WeChat.PKG.equals(pkg))return "微信";
        if("tv.danmaku.bili".equals(pkg))return "哔哩哔哩";
        if("com.xingin.xhs".equals(pkg))return "小红书";
        return null;
    }
    volatile long launchAt;
    boolean associationAccepted;
    volatile int startWindow=-1;
    void observeLaunch(AccessibilityEvent event){
        if(launchAt>0 && START_UI.contentEquals(str(event.getPackageName())) &&
            str(event.getClassName()).endsWith(".AppStartConfirmDialogActivity"))
            startWindow=event.getWindowId();
    }
    // Local owner authorization applies only to launching one of the known apps.
    // Never pass a permission screen to the planner or use image coordinates.
    boolean allowAssociation(AccessibilityNodeInfo root){
        if(launchAt==0 || knownApp(target)==null || seen || id==null || !unlocked() ||
            SystemClock.elapsedRealtime()-launchAt>10000)return false;
        if(associationAccepted)return true;
        StringBuilder text=new StringBuilder();
        ArrayDeque<AccessibilityNodeInfo> queue=new ArrayDeque<>();
        queue.add(root);
        AccessibilityNodeInfo button=null,always=null;
        int count=0,choices=0;
        while(!queue.isEmpty()){
            AccessibilityNodeInfo n=queue.remove();
            if(++count>100 || !START_UI.equals(str(n.getPackageName())) || n.isPassword() || n.isEditable())return false;
            if(n.isVisibleToUser()){
                String label=str(n.getText());
                if(label.isEmpty())label=str(n.getContentDescription());
                text.append(label).append(' ');
                if(n.isEnabled() && !n.isCheckable() && n.isClickable() &&
                    label.matches("允许|打开|允许打开|允许本次|仅允许本次|同意打开|继续打开|允许启动|始终允许")){
                    if(label.equals("始终允许")){
                        if(always!=null)return false;
                        always=n;
                    }else{choices++;button=n;}
                }
            }
            for(int j=0;j<n.getChildCount();j++){
                AccessibilityNodeInfo child=n.getChild(j);
                if(child!=null)queue.add(child);
            }
        }
        String title=text.toString().replaceAll("[\\s“”‘’「」《》\\\"]","");
        String app=knownApp(target);
        boolean pair=title.matches("(?i).*Companion.{0,16}(启动|打开|唤起|跳转).{0,8}"+Pattern.quote(app)+".*");
        boolean verified=startWindow==root.getWindowId() && startWindow>=0;
        if(always!=null && verified && pair)button=always;
        else if(choices!=1)button=null;
        if((pair || (verified && title.contains(app) && title.toLowerCase(Locale.ROOT).contains("companion"))) &&
            !title.matches(".*(支付|权限请求|相机|通讯录|录音|位置信息|短信|付款|安装|下单|悬浮窗).*") &&
            button!=null && button.refresh() && button.isEnabled() && button.isVisibleToUser()){
            associationAccepted=true;
            return driver.perform(button,"tap",null);
        }
        return SystemClock.elapsedRealtime()-launchAt<3000;
    }

    boolean unlocked(){
        return getSystemService(PowerManager.class).isInteractive() &&
            !getSystemService(KeyguardManager.class).isKeyguardLocked();
    }
    void reset(){
        food.launching.compareAndSet(this,null);
        if(request!=null)request.cancel();
        resumable=false;treeOnly=false;launchAt=0;associationAccepted=false;startWindow=-1;
        launchPending=false;freshEntry=false;browse=false;openOnly=false;waiting=false;wechat=null;transferring=reviewTransfer=showResult=false;orderReached=false;
        pending=null;missingSince=0;
        frame=null;checks=0;request=null;taskDisplay=null;id=null;typed="";seen=false;step=0;skipped=false;cartAllowed=checkoutAllowed=checkingOrder=freeOption=false;target=null;
        handler.removeCallbacksAndMessages(null);
        getSystemService(NotificationManager.class).cancel(NOTE);
        if(Food.active==food)food.update();
    }
    void event(String value){food.link.send(ActionLink.EVENT,value,false);}
    String timeoutMessage(){
        if(wechat!=null)return wechat.timeout();
        if(checkingOrder)return "已点击去结算，没能核实订单页面，没有下单。";
        return "操作超时，已停止。";
    }
    boolean resumable,treeOnly;
    DeviceDriver driver=new DeviceDriver();
    void interruptTask(String reason){
        if(!resumable || id==null){finish(reason);return;}
        event("screen-paused:"+id+":"+reason);
        reset();
    }
    void finish(String msg){
        if(id!=null){
            if(wechat!=null)event("screen-evidence:"+id+":"+wechat.receipt());
            event("screen-result:"+id+":"+msg);
        }
        android.util.Log.i("CompanionScreen","finished after "+step+" steps"+
            (wechat!=null?" stage="+wechat.stage:""));
        reset();Messages.notifyUser(this,msg);
    }
    boolean transferring,reviewTransfer,showResult,openOnly;
    volatile String pagePackage;
    boolean orderReached;
    volatile int displayId=-1;
    volatile String displayName;
    Display boundDisplay(){
        Display d=displayId>0?getSystemService(DisplayManager.class).getDisplay(displayId):null;
        return d!=null && d.isValid() && d.getName().equals(displayName)?d:null;
    }
    final OkHttpClient http=new OkHttpClient.Builder().followRedirects(false).connectTimeout(7,java.util.concurrent.TimeUnit.SECONDS).readTimeout(30,java.util.concurrent.TimeUnit.SECONDS).build();
    static void transfer(Messenger endpoint,Display display,String pkg,java.util.function.IntConsumer reply){
        if(endpoint==null){reply.accept(0);return;}
        Message m=Message.obtain(null,2);
        Bundle data=new Bundle();
        data.putString("workspace",display.getName());
        data.putString("app",pkg);
        data.putBoolean("probe",pkg==null);
        data.putLong("start",SystemClock.elapsedRealtime());
        m.setData(data);
        m.replyTo=new Messenger(new Handler(Looper.myLooper(),result->{
            reply.accept(result.what);return true;
        }));
        try{endpoint.send(m);}catch(RemoteException e){reply.accept(0);}
    }
    // A meal checkout request only surfaces the verified order page.
    // Unrequested, cancelled, disconnected or cross-app tasks never surface.
    void verified(String message){

        event("screen-verified:"+id);
        deliver(message);
    }
    void deliver(String message){
        if(resumable && showResult && orderReached && !unlocked()){interruptTask("锁屏，等待接管。");return;}
        if(!showResult || !seen || transferring || (reviewTransfer && !orderReached) ||
            !unlocked() || !available(taskDisplay)){
            finish(message);return;
        }
        handoff(id,message);
    }
    void handoff(String token){handoff(token,null);}
    void handoff(String token,String progress){
        if(transferring)return;
        boolean automatic=progress!=null;
        if(!automatic && WeChat.PKG.equals(pagePackage)){
            finish("未能确认目标聊天，未移动微信分享页。");return;
        }
        WeChat review=wechat!=null && wechat.viewOnly?wechat:null;
        String expected=automatic?target:pagePackage;
        Display source=automatic?taskDisplay:boundDisplay();
        reset();
        id=token;
        target=expected;
        taskDisplay=source;
        until=SystemClock.elapsedRealtime()+5000;
        if(!unlocked()){interruptTask("请解锁后再接管。");return;}
        AccessibilityNodeInfo r=separateRoot();
        if(r==null){if(id!=null)finish("独立屏没有可接管的页面。");return;}
        target=str(r.getPackageName());
        if(target.isEmpty() || (expected!=null && !target.equals(expected)) || target.equals("android") ||
            target.contains("systemui") || target.contains("launcher") || target.equals(getPackageName())){
            finish("独立屏没有可接管的应用。");return;
        }
        String resultText=automatic?progress+" 已切到主屏，交给你了。":"已切到主屏，交给你了。";
        transferring=true;
        handler.postDelayed(()->{
            if(token.equals(id) && transferring)finish("未能确认接管，请检查独立屏。");
        },5000);
        try{
            transfer(pageHost,taskDisplay,target,result->{
                if(!token.equals(id))return;
                if(result==1){
                    if(review!=null){
                        transferring=false;
                        wechat=review;
                        review.movedToMain();
                        seen=false;
                        frame=null;
                        taskDisplay=getSystemService(DisplayManager.class).getDisplay(Display.DEFAULT_DISPLAY);
                        until=SystemClock.elapsedRealtime()+15000;
                        watch(WeChat.PKG);
                        handler.postDelayed(()->{if(token.equals(id))finish(review.timeout());},15000);
                        later(550);
                        return;
                    }
                    event("screen-moved:"+token);
                    finish(resultText);
                }
                else finish("没能切到主屏，已保留独立屏上的进度。");
            });
        }catch(Exception e){finish("独立屏接管失败。");}
    }
    void awaitDisplay(JSONObject request,int retries){
        if(pending!=request)return;
        if(connected()){begin(request);return;}
        if(retries==0){finish("无法核对独立屏。");return;}
        handler.postDelayed(()->awaitDisplay(request,retries-1),100);
    }
    String lastNavigation;
    void begin(JSONObject request){
        if(!request.optString("id").equals(id))return;
        if(!reused && !food.launching.compareAndSet(null,this)){
            handler.postDelayed(()->begin(request),180);
            return;
        }
        lastNavigation=null;
        pending=null;
        Message keep=Message.obtain(null,1);
        keep.replyTo=food.link.inbox;
        try{pageHost.send(keep);start(request);}
        catch(Exception e){finish("没有打开目标应用，请检查应用和权限。");}
    }
    void start(JSONObject p)throws Exception{
        id=p.getString("id");
        resumable=p.optBoolean("adaptive") && p.has("timeoutMs") && !p.has("wechat") && !p.has("viewChat");
        if(!unlocked()){interruptTask("请解锁后再试。");return;}
        if(p.optBoolean("handoff")){handoff(id);return;}
        String app=p.getString("app");
        adaptive=p.optBoolean("adaptive");
        browse=p.optBoolean("browse");
        driver=new DeviceDriver();
        driver.enhanced=!p.optBoolean("basicDriver");
        freshEntry=adaptive && browse && p.optBoolean("freshEntry") && !app.isEmpty() &&
                !p.has("wechat") && !p.has("viewChat") && !p.optBoolean("showResult") && !p.optBoolean("observeOnly");
        if(browse && ((!adaptive && p.optBoolean("showResult")) || p.optBoolean("cart") || p.optBoolean("checkout") ||
                p.optBoolean("freeOption") || p.has("wechat"))){finish("查询不能执行此操作。");return;}
        cartAllowed=!app.isEmpty() && p.optBoolean("cart");
        freeOption=!app.isEmpty() && p.optBoolean("freeOption");
        checkoutAllowed=!app.isEmpty() && p.optBoolean("checkout");
        Intent launch=app.isEmpty()?null:resolve(app);
        trail=null;
        if(adaptive && browse && launch!=null && !p.optBoolean("baseline") && p.has("trail") && !p.has("wechat") && !p.has("viewChat"))
            trail=new NavigationTrail(this,launch.getComponent().getPackageName(),p.getJSONArray("trail"));
        if(!app.isEmpty() && launch==null){finish("没有找到唯一匹配的应用，请告诉我桌面名称。");return;}
        checkingOrder=resumable && p.optBoolean("observeOnly");
        reviewTransfer=!app.isEmpty() && (checkoutAllowed || checkingOrder) && (p.optBoolean("reviewTransfer") || p.optBoolean("showResult"));
        showResult=reviewTransfer || (!app.isEmpty() && p.optBoolean("showResult"));
        openOnly=p.optBoolean("openOnly") && launch!=null;
        if(p.has("itemId")){
            String item=p.getString("itemId");
            String pkg=launch==null?"":launch.getComponent().getPackageName();
            String url;
            if("tv.danmaku.bili".equals(pkg) && item.matches("BV[a-zA-Z0-9]{10}"))
                url="https://www.bilibili.com/video/"+item;
            else if("com.xingin.xhs".equals(pkg) && item.matches("[a-f0-9]{24}"))
                url="https://www.xiaohongshu.com/explore/"+item;
            else {finish("内容链接无效，没有切屏。");return;}
            Intent link=new Intent(Intent.ACTION_VIEW,android.net.Uri.parse(url)).setPackage(pkg);
            ComponentName component=link.resolveActivity(getPackageManager());
            if(component==null || !pkg.equals(component.getPackageName())){finish("应用不能直接打开这条内容。");return;}
            launch=link.setComponent(component);
        }
        if(p.has("viewChat")){
            if(launch==null || !WeChat.PKG.equals(launch.getComponent().getPackageName()) ||
                    p.has("wechat") || browse || openOnly || showResult || p.has("itemId"))throw new IllegalArgumentException();
            wechat=new WeChat(p.getJSONObject("viewChat").put("viewOnly",true));
            launch.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP|Intent.FLAG_ACTIVITY_SINGLE_TOP);
        }
        if(p.has("wechat")){
            if(launch==null || !WeChat.PKG.equals(launch.getComponent().getPackageName())){finish("没有找到微信。");return;}
            wechat=new WeChat(p.getJSONObject("wechat"));
        }
        int timeout=resumable?Math.max(1,Math.min(1800000,p.optInt("timeoutMs"))):(showResult?90000:45000);
        until=SystemClock.elapsedRealtime()+timeout;
        PendingIntent stop=PendingIntent.getBroadcast(this,0,new Intent(this,Cancel.class).setAction(id),PendingIntent.FLAG_IMMUTABLE);
        getSystemService(NotificationManager.class).notify(NOTE,Messages.note(this,"Companion 正在查看"+(app.isEmpty()?"当前页面":app))
            .setContentText("点击停止手机操作").setContentIntent(stop).setOngoing(true).build());
        if(launch!=null){
            launchSeparate(launch);
            if(id==null)return;
        }else{
            taskDisplay=boundDisplay();
            target=null;
            if(!available(taskDisplay)){finish("独立屏未连接。");return;}
        }
        handler.postDelayed(()->deliver(timeoutMessage()),timeout);
        boolean settling=freshEntry;
        int launchDelay=1050;
        later(wechat!=null?wechat.start(this):openOnly?420:settling?launchDelay:browse && reused?280:750);
        if(settling)earliest=scheduled;
    }
    static String str(CharSequence c){return c==null?"":c.toString().trim();}
    static String clean(String s){
        if(s.length()>64 || s.contains("@") || s.contains("://") || s.matches(".*[a-zA-Z0-9_=-]{22,}.*"))return "";
        return s.replaceAll("(?:[0-9][ -]?){6,}","…").replaceAll("[\\r\\n]+"," ");
    }
    static boolean sensitive(AccessibilityNodeInfo n){
        return n.isPassword() || (Build.VERSION.SDK_INT>=34 && n.isAccessibilityDataSensitive());
    }
    class Item {
        AccessibilityNodeInfo node;
        int parent;
        String label;
        ArrayList<String> ops=new ArrayList<>();
        Rect bounds=new Rect();
        Item(AccessibilityNodeInfo n,String text){node=n;label=text;n.getBoundsInScreen(bounds);}
        // Native navigation roles survive renamed tabs and localized interfaces.
        boolean navigation(){
            if(!adaptive || !browse || !ops.contains("tap"))return false;
            AccessibilityNodeInfo b=clickable(node);
            if(b==null || b.isCheckable() || b.isEditable() || sensitive(b))return false;
            String role=str(b.getClassName());
            return role.endsWith("TabView") || role.endsWith("TabLayout$TabView") ||
                role.endsWith("BottomNavigationItemView") || role.endsWith("NavigationBarItemView");
        }
        JSONObject json()throws Exception{
            JSONObject value=new JSONObject().put("label",label).put("ops",new JSONArray(ops));
            if(navigation())value.put("navigation",true);
            return value;
        }
        boolean same(Item b){return node.equals(b.node)&&label.equals(b.label)&&ops.equals(b.ops) &&
            (bounds.equals(b.bounds)||ops.contains("type")||ops.contains("search"));}
    }
    class Page {
        ArrayList<Item> items=new ArrayList<>();
        int count,window;
        boolean blocked,order,privateData,hasCart,incomplete;
        Rect bounds=new Rect();
        ArrayList<Rect> forbidden=new ArrayList<>();
        String amount="";
        Page(AccessibilityNodeInfo root){window=root.getWindowId();
            AccessibilityWindowInfo w=root.getWindow();
            if(w!=null)w.getBoundsInScreen(bounds);
            walk(root,0,0);
            for(Item item:items)if(!safePoint(this,item.bounds.centerX(),item.bounds.centerY()))item.ops.remove("gesture");
        }
        // A price in a neighbouring row cannot authorize this control.
        boolean freeChoice(AccessibilityNodeInfo action,String label){
            AccessibilityNodeInfo group=action;
            for(int depth=0;depth<4;depth++){
                group=group.getParent();
                if(group==null || group.isScrollable())return false;
                ArrayDeque<AccessibilityNodeInfo> pending=new ArrayDeque<>();
                pending.add(group);
                List<String> labels=new ArrayList<>();
                int count=0;
                while(!pending.isEmpty()){
                    AccessibilityNodeInfo child=pending.remove();
                    if(++count>32 || child.getWindowId()!=window || !target.equals(str(child.getPackageName()))
                        || sensitive(child) || child.isEditable() || child.isCheckable())return false;
                    if(!child.isVisibleToUser())continue;
                    String text=str(child.getText()),description=str(child.getContentDescription());
                    if(!text.isEmpty() && !description.isEmpty() && !text.equals(description))return false;
                    if(!text.isEmpty() || !description.isEmpty())labels.add(text.isEmpty()?description:text);
                    if(count+pending.size()+child.getChildCount()>32)return false;
                    for(int i=0;i<child.getChildCount();i++){
                        AccessibilityNodeInfo node=child.getChild(i);
                        if(node==null)return false;
                        pending.add(node);
                    }
                }
                if(OptionEvidence.free(labels,"无需保温袋","1人份",label))return true;
            }
            return false;
        }
        void walk(AccessibilityNodeInfo n,int depth,int parent){
            if(n==null || depth>40 || ++count>1500 || blocked || !target.equals(str(n.getPackageName()))){
                incomplete=true;return;
            }
            int container=count;
            String hint=str(n.getHintText()),desc=str(n.getContentDescription()),text=str(n.getText());
            if(n.isVisibleToUser()){
                if(ORDER.matcher(text+desc).find())order=true;
                if((text+desc).matches(".*(购物车，已添加[1-9][0-9]*件商品|已添加[1-9][0-9]*份|去结算|未点必选品).*"))hasCart=true;
                if(text.matches("[¥￥][0-9]{1,4}([.][0-9]{1,2})?") && !items.isEmpty() &&
                    items.get(items.size()-1).label.matches("券前|合计|实付|应付"))amount=items.get(items.size()-1).label+text.substring(1)+"元";
                if(n.isPassword() || (n.isEditable() && (sensitive(n)||PRIVATE.matcher(hint+desc).find()))){blocked=true;return;}
                if((hint+desc+text).matches(".*(登录|授权|付款|支付|转账|验证码).*"))privateData=true;
                if(sensitive(n)||PRIVATE.matcher(hint+desc+text).find()){privateData=true;return;}
                boolean dismiss=hint.isEmpty() && closeLabel(text,desc);
                if(!n.isEnabled()||n.isCheckable()||n.isEditable()||(!dismiss && BAD.matcher(text+desc+hint).find())||
                    (text+desc).matches(".*[+＋−].*")){
                    Rect b=new Rect();n.getBoundsInScreen(b);forbidden.add(b);
                }
                String label=clean(text.isEmpty()?desc:text);
                String cls=str(n.getClassName());
                boolean field=n.isEditable();
                boolean search=(hint+desc+str(n.getViewIdResourceName())+(n.isShowingHintText()?text:"")).matches("(?is).*(搜索|查找|search).*");
                if(field)label=search?"搜索框":"";
                else if(search && !str(n.getViewIdResourceName()).matches("(?i).*(back|clear|cancel|close|delete).*") && !BAD.matcher(text+desc+hint).find() && !n.isScrollable() &&
                        (label.isEmpty() || (hint+desc).contains("搜索") ||
                         str(n.getViewIdResourceName()).matches("(?i).*(search_(bar|box|entry|input|icon)|searchbar)$")))
                    label="搜索入口";
                Item item=new Item(n,label);
                if(n.isEnabled() && !n.isCheckable() && !cls.matches(".*(Switch|Toggle|CheckBox|RadioButton|SeekBar).*")){
                    if(field && search){
                        if(!typed.isEmpty() && text.equals(typed)){item.ops.add("search");item.label="已填搜索框";}
                        else if(text.isEmpty()||n.isShowingHintText())item.ops.add("type");
                    }else if(!field){
                        if(n.isScrollable()){
                            item.ops.add("scroll");
                            if(adaptive && n.getActionList().contains(AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_BACKWARD))
                                item.ops.add("scrollBack");
                        }
                        if(checkoutAllowed && reviewTransfer && checkoutLabel(label))item.label=label="去结算";
                        String shopping=shoppingOp(label);
                        if("freeOption".equals(shopping) && !freeChoice(n,label))shopping=null;
                        if(shopping!=null && shoppingButton(n,label)!=null)item.ops.add(shopping);
                        if(dismiss && button(n,label)!=null)item.ops.add("dismiss");
                        if(shopping==null && !dismiss && !label.isEmpty() && LocalNavigation.eligible(n)){
                            if(clickable(n)!=null)item.ops.add("tap");
                            else if(adaptive && !n.isClickable() && !n.isScrollable() && !item.bounds.isEmpty() &&
                                item.bounds.height()<bounds.height()/4 && n.getChildCount()==0 &&
                                gestureCandidate(n))item.ops.add("gesture");
                        }
                    }
                }
                if(!item.label.isEmpty() || !item.ops.isEmpty()){
                    item.parent=parent;
                    if(adaptive && items.size()>=500)incomplete=true;
                    else if(adaptive || items.size()<64)items.add(item);
                    else if(search && !item.ops.isEmpty())items.set(63,item);
                    else if(reviewTransfer && !item.ops.isEmpty() && (shoppingOp(item.label)!=null ||
                        item.label.matches("选规格|未点必选品|已选规格.*"))){
                        for(int j=62;j>=0;j--)if(items.get(j).ops.isEmpty()){items.set(j,item);break;}
                    }
                }
            }
            for(int i=0;i<n.getChildCount() && count<1500 && !blocked;i++)walk(n.getChild(i),depth+1,container);
            if(count>=1500)incomplete=true;
        }
    }
    // A cart change and opening a review page are never generic taps.
    String shoppingOp(String label){
        if(!available(taskDisplay) || !MEITUAN.equals(target))return null;
        if(label.equals("关闭选规格"))return "dismissSpec";
        if(freeOption && label.equals("增加，已添加0份"))return "freeOption";
        if(cartAllowed && label.equals("加入购物车"))return "cart";
        if(checkoutAllowed && label.equals("去结算"))return "checkout";
        return null;
    }
    AccessibilityNodeInfo shoppingButton(AccessibilityNodeInfo n,String label){
        return shoppingOp(label)==null?null:button(n,label);
    }
    static boolean closeLabel(String text,String desc){
        if(!text.isEmpty() && !desc.isEmpty() && !text.equals(desc))return false;
        String s=text.isEmpty()?desc:text;
        return s.equals("关闭") || s.equals("关闭弹窗") || s.equals("关闭广告") || s.equalsIgnoreCase("close");
    }
    static boolean checkoutLabel(String s){
        return s.equals("去结算") || s.equals("结算") || s.equals("结算(1)") || s.equals("结算（1）");
    }
    boolean buttonLabel(String s,String label){
        return s.isEmpty() || s.equals(label) || (label.equals("去结算") && reviewTransfer && checkoutAllowed && checkoutLabel(s));
    }
    AccessibilityNodeInfo button(AccessibilityNodeInfo n,String label){
        for(int i=0;i<3 && n!=null;i++,n=n.getParent()){
            if(!target.equals(str(n.getPackageName())) || !n.isEnabled() || !n.isVisibleToUser() ||
                sensitive(n) || n.isCheckable() || n.isEditable())return null;
            for(String s:new String[]{str(n.getText()),str(n.getContentDescription())})
                if(!buttonLabel(s,label))return null;
            if(n.isClickable()){
                for(int j=0;j<n.getChildCount();j++){
                    AccessibilityNodeInfo child=n.getChild(j);
                    if(child==null || child.isCheckable() || child.isPassword() || child.isEditable())return null;
                    for(String s:new String[]{str(child.getText()),str(child.getContentDescription())})
                        if(!buttonLabel(s,label))return null;
                }
                return n;
            }
        }
        return null;
    }
    boolean gestureCandidate(AccessibilityNodeInfo n){
        // Never reinterpret a rejected parent click as a raw gesture.
        for(int i=0;i<3 && n!=null;i++,n=n.getParent()){
            if(!target.equals(str(n.getPackageName())) || n.isClickable() || !LocalNavigation.eligible(n))return false;
        }
        return true;
    }
    AccessibilityNodeInfo clickable(AccessibilityNodeInfo n){
        for(int i=0;i<3 && n!=null;i++,n=n.getParent()){
            if(!target.equals(str(n.getPackageName())) || !LocalNavigation.eligible(n))return null;
            if(n.isClickable()){
                for(int j=0;j<n.getChildCount();j++){
                    AccessibilityNodeInfo child=n.getChild(j);
                    if(child==null || (child.isVisibleToUser() && !LocalNavigation.eligible(child)))return null;
                }
                return n;
            }
        }
        return null;
    }
    // One pending read per page. A matching accessibility event can shorten
    // the wait, never start another read while processing a click or HTTP reply.
    volatile boolean browse;
    NavigationTrail trail;
    boolean freshEntry,adaptive;

    boolean waiting;
    long earliest;
    long scheduled;
    final Runnable readPage=()->{
        waiting=false;
        try{observe();}catch(Exception e){finish("无法读取当前页面，已停止。");}
    };
    void later(int ms){
        handler.removeCallbacks(readPage);
        waiting=true;
        long now=SystemClock.uptimeMillis();
        earliest=now+(browse && (ms==680 || ms==800)?520:220);
        scheduled=now+ms;
        handler.postAtTime(readPage,scheduled);
    }
    void changedOnDisplay(int display,String pkg){
        String token=id;
        if(token==null || !pkg.equals(target) || display<=0)return;
        handler.post(()->{
            if(!token.equals(id) || !waiting || wechat!=null || checkingOrder || taskDisplay==null ||
                taskDisplay.getDisplayId()!=display || scheduled<=SystemClock.uptimeMillis()+220)return;
            handler.removeCallbacks(readPage);
            scheduled=Math.max(earliest,SystemClock.uptimeMillis()+220);
            handler.postAtTime(readPage,scheduled);
        });
    }
    AccessibilityNodeInfo root(){
        if(id==null)return null;
        if(!unlocked()){interruptTask(wechat==null?"手机已锁定，请解锁后继续。":wechat.locked());return null;}
        if(SystemClock.elapsedRealtime()>=until){deliver(timeoutMessage());return null;}
        if(wechat!=null && wechat.foreground){
            AccessibilityNodeInfo current=focusedWeChat();
            if(current==null && !seen && (wechat.moved || SystemClock.elapsedRealtime()<until-37000))return null;
            if(current!=null)seen=true;
            if(current==null)finish(wechat.viewOnly?"主屏微信已离开，未能核实聊天页。":wechat.stage==4?"你已切走微信，发送结果待核实，不会重发。":"微信已离开前台，已停止，没有发送。");
            return current;
        }
        AccessibilityNodeInfo r=separateRoot();
        if(id==null)return null;
        String pkg=r==null?"":str(r.getPackageName());
        if(pkg.isEmpty() || pkg.equals(getPackageName())){
            if(seen && pkg.equals(getPackageName()))finish("已离开目标应用。");
            else if(missingSince==0)missingSince=SystemClock.elapsedRealtime();
            else if(SystemClock.elapsedRealtime()-missingSince>8500)
                finish("独立屏没有可用窗口，可能有系统弹窗或应用已退出。");
            return null;
        }
        if(target==null){
            if(pkg.equals("com.oplus.securitypermission")||pkg.equals("android")||pkg.contains("systemui")||pkg.contains("permissioncontroller")||pkg.contains("launcher")||pkg.contains("speechassist")){
                finish("请在目标应用里再试。");return null;
            }
            watch(pkg);
        }
        if(!target.equals(pkg)){if(seen)finish("已切换应用，原页面操作已停止。");return null;}
        missingSince=0;seen=true;food.launching.compareAndSet(this,null);return r;
    }
    void observe()throws Exception{
        if(launchPending){later(200);return;}
        AccessibilityNodeInfo r=root();
        if(r==null){if(id!=null)later(320);return;}
        if(openOnly){verified("已在独立屏打开应用。");return;}
        if(wechat!=null){
            capture(new Page(r),null,false);
            return;
        }
        Page page=new Page(r);
        food.tracker.mark(r.getWindowId(),page.order?"结算页":page.items.stream().anyMatch(i->i.ops.contains("type") || i.ops.contains("search"))?"搜索页":"内容页");
        if(page.order){if(browse){finish("只读查询遇到订单页面，未核实查询结果。");return;}orderReached=true;verified("已到订单确认页，"+(page.amount.isEmpty()?"":page.amount+"，")+"没有下单。");return;}
        if(checkingOrder){
            if(!adaptive){later(450);return;}
            // Keep observations flowing after a navigation request. The
            // handset alone can confirm the order page; never act on it.
            for(Item item:page.items)item.ops.clear();
            post(page,null,false);
            return;
        }
        if(page.blocked){finish("页面含敏感字段，已停止。");return;}
        // A pre-existing cart is context, not a request to go back.
        // Preserve navigation but don't silently mix a new meal with it.
        if(reviewTransfer && cartAllowed && page.hasCart)
            for(Item item:page.items)item.ops.remove("cart");
        if(frame!=null){capture(page,null,true);return;}
        if(trail!=null && !skipped && driver.enhanced && connected()){
            String token=id;
            int expected=step;
            DeviceDriver.owner(pageHost,taskDisplay,target,handler,status->{
                if(!token.equals(id) || expected!=step)return;
                try{
                    if(status!=1){trail=null;later(320);return;}
                    if(!trail.advance(this,page))post(page,null,false);
                }catch(Exception e){trail=null;later(320);}
            });
            return;
        }
        if(trail!=null && !skipped && !driver.enhanced && trail.advance(this,page))return;
        post(page,null,false);
    }
    void post(Page page,String image,boolean verified)throws Exception{
        int enabled=0,searches=0;
        for(Item item:page.items){
            if(!item.ops.isEmpty())enabled++;
            if(item.label.contains("搜索"))searches++;
        }
        android.util.Log.i("CompanionScreen","nodes="+page.items.size()+" actionable="+enabled+" search="+searches);
        JSONArray nodes=new JSONArray();
        // Preserve tree order and node identity. Adjacent labels often
        // invoke the same parent. Expose their relationship, not Android IDs.
        Map<AccessibilityNodeInfo,Integer> groups=new HashMap<>();
        Rect window=page.bounds;
        for(Item item:page.items){
            JSONObject row=item.json();
            Rect b=new Rect(item.bounds);
            if(adaptive && b.intersect(window)){
                row.put("parent",item.parent).put("role",item.node.isEditable()?"editor":
                    item.node.isScrollable()?"list":item.node.isCheckable()?"toggle":
                    item.node.isClickable()?"button":"text");
                b.offset(-window.left,-window.top);
                int w=window.width(),h=window.height();
                row.put("box",new JSONArray().put(100*b.left/w).put(100*b.top/h)
                    .put(100*b.right/w).put(100*b.bottom/h));
                AccessibilityNodeInfo target=item.ops.contains("tap")?clickable(item.node):null;
                if(target!=null){
                    if(!groups.containsKey(target))groups.put(target,groups.size());
                    row.put("group",groups.get(target));
                }
                if(item.node.isSelected())row.put("selected",true);
                if(item.node.isFocused())row.put("focused",true);
            }
            nodes.put(row);
        }
        boolean transfer=wechat!=null;
        JSONObject envelope=transfer?new JSONObject().put("id",id).put("stage",wechat.stage).put("direct",true).put("focused",wechat.focused).put("exactDraft",wechat.exactDraft(this)).put("image",image):
            new JSONObject().put("id",id).put("step",step).put("skipped",skipped).put("nodes",nodes)
            .put("truncated",page.incomplete)
            .put("driver",driver.diagnose(page.window,taskDisplay,connected()))
            .put("habitLabels",food.habits==null?null:food.habits.hints(target,lastNavigation))
            .put("visual",!treeOnly && !checkingOrder && canSee(page)).put("image",image).put("verified",verified);
        if(trail!=null && !transfer)trail.attach(envelope,page);
        String body=envelope.toString();
        Request req=new Request.Builder().url(Endpoint.URL.replace("wss://","https://").replace("ws://","http://").replace("/call",transfer?"/transfer-test":"/step"))
            .header("X-Companion-Client","android").header("X-Companion-History",History.clientKey(this)).post(RequestBody.create(MediaType.parse("application/json"),body)).build();
        request=http.newCall(req);
        request.enqueue(new Callback(){
            public void onFailure(okhttp3.Call call,java.io.IOException e){handler.post(()->{if(request==call)interruptTask("网络有点不稳定，没能确认结果。");});}
            public void onResponse(okhttp3.Call call,Response response){
                try(Response res=response){
                    JSONObject action=new JSONObject(res.body().string());
                    handler.post(()->{
                        if(request!=call)return;
                        try{
                            if(transfer && wechat!=null){
                                String op=action.optString("op");
                                android.util.Log.i("CompanionScreen","wechat visual stage="+wechat.stage+" op="+op+" controls="+action.optString("controls"));
                                if(wechat.directory){
                                    if(op.equals("indexed"))verified("已读取当前可见会话名称。");
                                    else if(op.equals("wait"))later(700);
                                    else finish("未能核实微信会话列表。");
                                    return;
                                }
                                if(op.equals("stop")){finish(wechat.timeout());return;}
                                if(op.equals("wait") || op.isEmpty()){later(500);return;}
                                capture(page,action,false);return;
                            }
                            if(!transfer)dispatch(page,action);
                        }catch(Exception e){deliver("页面已变化，请接手。");}
                    });
                }catch(Exception e){onFailure(call,null);}
            }
        });
    }
    long lastShot;
    int[] frame;
    int checks;
    boolean canSee(Page p){
        return Build.VERSION.SDK_INT>=34 && !p.privateData && !p.order && !p.blocked && !p.incomplete &&
            !p.bounds.isEmpty() && !target.equals("com.android.settings");
    }
    boolean safePoint(Page p,int x,int y){
        if(!canSee(p) || !p.bounds.contains(x,y))return false;
        for(Rect b:p.forbidden)if(b.contains(x,y))return false;
        return true;
    }
    void gesture(Page p,int x,int y){gesture(p,x,y,false);}
    void gesture(Page p,int x,int y,boolean scroll){
        if(wechat!=null && wechat.foreground){
            AccessibilityNodeInfo current=focusedWeChat();
            if(!unlocked() || current==null || current.getWindowId()!=p.window){finish("微信已离开前台，已停止。");return;}
        }
        if(!safePoint(p,x,y)){
            // No gesture has been dispatched. Reject the coordinate and
            // return the live controls to the planner without retrying it.
            if(adaptive && wechat==null && id!=null && unlocked()){
                frame=null;changed("gesture");return;
            }
            deliver("无法确认触点安全，已停止。");return;
        }
        dispatchStroke(x,y,scroll?p.bounds.top+p.bounds.height()/3:y);
    }
    // A scrollable node may reject ACTION_SCROLL even though it accepts
    // touch. Restrict the entire stroke to a safe vertical lane on that node.
    boolean swipe(Page page,Item item,boolean backward){
        if(!adaptive || !browse || !driver.enhanced || wechat!=null ||
           taskDisplay.getDisplayId()<=0 || !item.node.isScrollable() ||
           page.incomplete || !canSee(page) || !unlocked())return false;
        Rect bounds=new Rect(item.bounds);
        if(!bounds.intersect(page.bounds) || bounds.height()<page.bounds.height()/4 ||
           bounds.width()<page.bounds.width()/3)return false;
        int top=bounds.top+bounds.height()/4,bottom=bounds.bottom-bounds.height()/4;
        for(int x:new int[]{bounds.centerX(),bounds.left+bounds.width()/3,bounds.right-bounds.width()/3}){
            if(!safePoint(page,x,top) || !safePoint(page,x,bottom))continue;
            boolean safe=true;
            for(Rect b:page.forbidden)if(b.left<=x && x<b.right && b.top<=bottom && b.bottom>top){safe=false;break;}
            if(!safe)continue;
            dispatchStroke(x,backward?top:bottom,backward?bottom:top);
            return true;
        }
        return false;
    }
    void dispatchStroke(int x,int y,int endY){
        String token=id;
        boolean scroll=y!=endY;
        GestureDescription g=DeviceDriver.stroke(taskDisplay,x,y,endY);
        if(!food.dispatchGesture(g,new GestureResultCallback(){
            public void onCompleted(GestureDescription g){
                if(token.equals(id)){driver.record("gesture","accepted");step++;skipped=false;later(scroll?(wechat!=null?950:1550):wechat!=null?wechat.afterGesture():800);}
            }
            public void onCancelled(GestureDescription g){if(!token.equals(id))return;
                if(adaptive && browse && wechat==null){
                    driver.record("gesture","cancelled");frame=null;changed("gesture");return;
                }
                finish("独立屏点击被取消。");}
        },handler))deliver("独立屏无法执行手势。");
    }
    // A window ID is mandatory. Never substitute the active or default display.
    void staleCapture(){
        if(wechat!=null){
            if(wechat.observeAgain(this))return;
            finish(wechat.stage==4?"已尝试发送，未核实结果，不会重发。":
                wechat.viewOnly?"聊天窗口尚未稳定，未切屏。":"微信页面持续变化，没有发送。");
            return;
        }
        if(adaptive && id!=null && unlocked() && SystemClock.elapsedRealtime()<until){
            // Capture is already on the next step. Request a fresh observation
            // without dispatching any action from the obsolete window.
            frame=null;skipped=true;later(420);return;
        }
        finish("独立屏窗口已变化，已暂停。");
    }
    void capture(Page p,JSONObject action,boolean verify){
        if(wechat!=null && wechat.foreground){
            AccessibilityNodeInfo current=focusedWeChat();
            if(!unlocked()){finish(wechat.locked());return;}
            if(current!=null && current.getWindowId()!=p.window){
                staleCapture();return;
            }
            if(current==null){
                finish(wechat.viewOnly?wechat.timeout():"微信已离开前台，已停止。");return;
            }
        }
        if(!canSee(p) && wechat!=null && SystemClock.elapsedRealtime()<until){
            later(240);return;
        }
        if(!canSee(p)){deliver("无法安全读取独立屏画面。");return;}
        String token=id;
        boolean upload=action==null && !verify;
        long delay=350-(SystemClock.elapsedRealtime()-lastShot);
        if(delay>0){
            handler.postDelayed(()->{
                if(!token.equals(id))return;
                try{
                    AccessibilityNodeInfo r=root();
                    if(r!=null && r.getWindowId()==p.window)capture(p,action,verify);
                    else if(id!=null)staleCapture();
                }catch(Exception e){if(id!=null)finish("无法验证独立屏。");}
            },delay);
            return;
        }
        lastShot=SystemClock.elapsedRealtime();
        food.takeScreenshotOfWindow(p.window,handler::post,new TakeScreenshotCallback(){
            public void onFailure(int error){
                if(!token.equals(id))return;
                if(wechat!=null){staleCapture();return;}
                if(resumable && browse && action==null && !verify){
                    // A refused screenshot is not evidence. Resume with an
                    // accessibility-only observation on this window.
                    treeOnly=true;
                    staleCapture();return;
                }
                deliver("无法截取独立屏窗口，已停止。");
            }
            public void onSuccess(ScreenshotResult result){
                if(!token.equals(id)){result.getHardwareBuffer().close();return;}
                try{
                    WindowFrame f;
                    try{f=new WindowFrame(result,p.bounds,upload);}
                    catch(IllegalArgumentException invalidFrame){
                        // A resize can race the window capture. Discard the
                        // proposed action before asking for a fresh observation.
                        staleCapture();return;
                    }
                    AccessibilityNodeInfo r=root();
                    if(id==null)return;
                    Page fresh=r==null?null:new Page(r);
                    if(fresh==null || !canSee(fresh) || p.window!=fresh.window || !p.bounds.equals(fresh.bounds)){
                        staleCapture();return;
                    }
                    if(upload){
                        frame=f.pixels;
                        post(fresh,f.jpeg,false);
                    }else if(verify){
                        if(f.matches(frame,-1,-1)){
                            if(adaptive){frame=null;post(fresh,null,false);}
                            else if(++checks<3)later(600);
                            else deliver("独立屏画面没有变化，没有重复点击。");
                            return;
                        }
                        frame=null;
                        post(fresh,null,true);
                    }else{
                        int x=action.optInt("x",-1),y=action.optInt("y",-1);
                        if(!f.matches(frame,x,y)){
                            if(wechat!=null){staleCapture();return;}
                            if("point".equals(action.optString("op")) || (adaptive && browse && "done".equals(action.optString("op")))){
                                frame=null;changed(action.optString("op"));
                            }
                            else deliver("页面刚刚变了，没能核实结果。");
                            return;
                        }
                        if(wechat!=null){
                            wechat.apply(PhoneActions.this,fresh,r,action);
                            return;
                        }
                        if("done".equals(action.getString("op"))){verified(action.getString("summary"));return;}
                        String label=action.getString("label"),kind=action.getString("kind");
                        boolean close=kind.equals("close") && label.matches("(?i)×|✕|X|关闭|关闭弹窗|close");
                        if((browse && !close) || x<=5||y<=5||x>=995||y>=995||label.isEmpty()||
                            (!close && (!kind.matches("navigate|search") || BAD.matcher(label).find() ||
                            label.matches(".*[+＋−].*")))){finish("未能核对目标，已暂停。");return;}
                        checks=0;
                        gesture(fresh,p.bounds.left+x*p.bounds.width()/1000,p.bounds.top+y*p.bounds.height()/1000);
                    }
                }catch(Exception e){if(token.equals(id))deliver("画面无法验证，已停止。");}
            }
        });
    }
    // Skip a stale model decision. Never click the replacement at its old index.
    void changed(String op){
        if(id==null)return;
        if(SystemClock.elapsedRealtime()>=until){deliver("页面一直在变，我没能确认结果。");return;}
        skipped=true;step++;
        later(480);
    }
    void dispatch(Page page,JSONObject action)throws Exception{
        if(!adaptive || !driver.enhanced || taskDisplay==null || taskDisplay.getDisplayId()<=0 ||
            action.optString("op").matches("pause|wait|stop")){
            apply(page,action);return;
        }
        if(!connected()){interruptTask("独立屏连接已断开。");return;}
        String token=id;
        int expected=step;
        DeviceDriver.owner(pageHost,taskDisplay,target,handler,status->{
            if(!token.equals(id) || expected!=step)return;
            if(status!=1){
                driver.record("workspace",status<0?"timeout":"mismatch");
                if(status<0){interruptTask("独立屏服务未响应，请检查版本。");return;}
                frame=null;changed("owner");return;
            }
            try{apply(page,action);}catch(Exception e){deliver("无法确认执行结果，已暂停。");}
        });
    }
    void apply(Page page,JSONObject a)throws Exception{
        String op=a.getString("op");
        if(op.equals("pause") && resumable){interruptTask("执行通道中断，等待恢复。");return;}
        if(op.equals("wait")){frame=null;step++;skipped=false;later(800);return;}
        if(checkingOrder && !op.equals("stop")){finish(timeoutMessage());return;}
        if(op.equals("stop")){
            if(a.optBoolean("recoverable"))deliver(a.getString("summary"));
            else finish(a.getString("summary"));
            return;
        }
        AccessibilityNodeInfo r=root();
        if(r==null){changed(op);return;}
        Page now=new Page(r);
        if(now.order){if(browse){finish("只读查询遇到订单页面，未核实查询结果。");return;}orderReached=true;verified("已到订单确认页，没有提交订单。");return;}
        if(reviewTransfer && cartAllowed && now.hasCart && op.equals("cart")){deliver("购物车已有商品，已暂停。");return;}
        if(now.blocked){finish("页面含敏感字段，已停止。");return;}
        if(op.equals("inspect")){
            if(!canSee(now)){finish("独立屏无法安全截取。");return;}
            if(page.window!=now.window || !page.bounds.equals(now.bounds)){frame=null;changed(op);return;}
            step++;skipped=false;capture(page,null,false);return;
        }
        if(frame!=null){
            if(page.window!=now.window && (op.equals("point") || (adaptive && browse && op.equals("done")))){frame=null;changed(op);return;}
            if(page.window!=now.window || !op.matches("point|done")){deliver("画面已失效。");return;}
            capture(page,a,false);return;
        }
        if(page.window!=now.window){changed(op);return;}
        android.util.Log.i("CompanionScreen","step "+step+" "+op);
        int index=a.optInt("id",-1);
        if(index<0 || index>=page.items.size()){finish("无效的控件，已停止。");return;}
        // Read-only evidence can move during layout. Never relax the exact
        // node and bounds match for taps, entry, cart or other actions.
        if(browse && op.equals("done")){
            String label=page.items.get(index).label;
            if(label.length()>=3 && now.items.stream().filter(n->label.equals(n.label)).count()==1){
                verified(a.getString("summary"));return;
            }
        }
        Item item=null;
        for(Item candidate:now.items){
            if(page.items.get(index).same(candidate)){
                if(item!=null){deliver("存在多个相同控件，已停止。");return;}
                item=candidate;
            }
        }
        if(item==null){changed(op);return;}
        if(op.equals("done")){verified(a.getString("summary"));return;}
        if((browse || adaptive) && op.matches("tap|gesture") && (!"navigate".equals(a.optString("effect")) || !LocalNavigation.eligible(item.node))){
            finish("只读查询跳过了不确定的入口。");return;
        }
        if(!item.ops.contains(op)){finish("请在手机上确认下一步。");return;}
        boolean ok=false;
        switch(op){
            case "dismiss":
                AccessibilityNodeInfo closeButton=button(item.node,item.label);
                ok=driver.perform(closeButton,"tap",null);
                break;
            case "dismissSpec":
            case "freeOption":
            case "cart":
            case "checkout":
                if(reviewTransfer && cartAllowed && op.equals("checkout")){finish("尚未核实加购，已暂停。");return;}
                if(!op.equals(shoppingOp(item.label))){finish("没有授权这一步。");return;}
                AccessibilityNodeInfo control=shoppingButton(item.node,item.label);
                if(control==null){deliver("购物控件已变化，没有继续。");return;}
                if(op.equals("freeOption"))freeOption=false;
                else if(op.equals("cart"))cartAllowed=false;
                else if(op.equals("checkout")){checkoutAllowed=false;checkingOrder=true;}
                if(!driver.perform(control,"tap",null)){
                    deliver("这次点击未能确认，已停止，避免重复操作。");return;
                }
                ok=true;break;
            case "tap":
                AccessibilityNodeInfo button=clickable(item.node);
                if(button==null){changed(op);return;}
                if(driver.perform(button,"tap",null)){lastNavigation=Habits.label(item.label);ok=true;break;}
                if(browse || adaptive){changed(op);return;}
            case "gesture":
                gesture(now,item.bounds.centerX(),item.bounds.centerY());return;
            case "scrollBack":case "scroll":case "search":case "type":
                String value=op.equals("type")?a.getString("text"):null;
                ok=driver.perform(item.node,op,value);
                if(ok && value!=null)typed=value;
                if(!ok && (op.equals("scroll") || op.equals("scrollBack")) && swipe(now,item,op.equals("scrollBack")))return;
                break;
        }
        if(!ok){changed(op);return;}
        if(trail!=null && (op.equals("tap") || op.equals("scroll") || op.equals("scrollBack") || op.equals("dismiss")))
            trail.navigated();

        skipped=false;
        step++;
        // Text change events may arrive before the next wait is installed.
        // Keep a bounded fallback even on apps that do not expose events.
        later(browse?(op.equals("type")?430:680):(op.equals("type")?1450:1000));
    }
}
