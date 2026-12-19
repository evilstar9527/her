package org.example.companion;
import android.app.*;
import android.app.role.RoleManager;
import android.provider.Settings;
import android.content.*;
import android.content.pm.PackageManager;
import android.graphics.*;
import android.graphics.drawable.*;
import android.os.*;
import android.view.*;
import android.widget.*;
import static android.Manifest.permission.*;

public class Talk extends Activity {
    TextView state,action,mute,home,share,watch,saveClip;
    View lamp;
    LinearLayout visual;
    Call consenting;
    okhttp3.WebSocket consentSocket;
    okhttp3.Call summary;
    static Talk visible;
    final Handler h=new Handler(Looper.getMainLooper());
    boolean wanted;
    int dp(int n){return Math.round(n*getResources().getDisplayMetrics().density);}
    TextView text(String title,int size,int color){
        TextView v=new TextView(this);
        v.setText(title);v.setTextColor(color);v.setTextSize(size);v.setGravity(Gravity.CENTER);
        v.setIncludeFontPadding(false);
        return v;
    }
    void pill(View v,int color){
        GradientDrawable bg=new GradientDrawable();bg.setColor(color);bg.setCornerRadius(dp(36));
        bg.setStroke(dp(1),0x33ffffff);
        v.setBackground(new RippleDrawable(android.content.res.ColorStateList.valueOf(0x28ffffff),bg,null));
    }
    public void onCreate(Bundle saved){
        super.onCreate(saved);
        Health.schedule(this);
        Window w=getWindow();w.setDecorFitsSystemWindows(false);
        FrameLayout root=new FrameLayout(this);
        root.setBackgroundColor(0xff291a19);
        ImageView portrait=new ImageView(this);
        portrait.setImageResource(R.drawable.portrait);
        portrait.setContentDescription(Endpoint.NAME);
        portrait.setScaleType(ImageView.ScaleType.CENTER_CROP);
        root.addView(portrait,-1,-1);
        View shade=new View(this);
        shade.setBackground(new GradientDrawable(GradientDrawable.Orientation.TOP_BOTTOM,
            new int[]{0x94200e0d,0x10130b09,0x00170f14,0x06170f14,0x6e150c10,0xcf170f12,0xff140e11}));
        root.addView(shade,-1,-1);
        LinearLayout panel=new LinearLayout(this);
        panel.setGravity(Gravity.CENTER_HORIZONTAL);panel.setOrientation(LinearLayout.VERTICAL);
        panel.setOnApplyWindowInsetsListener((v,insets)->{
            Insets safe=insets.getInsets(WindowInsets.Type.systemBars()|WindowInsets.Type.displayCutout());
            v.setPadding(safe.left+dp(20),safe.top+dp(12),safe.right+dp(20),safe.bottom+dp(30));
            return insets;
        });
        root.addView(panel,-1,-1);
        LinearLayout header=new LinearLayout(this);header.setGravity(Gravity.CENTER_VERTICAL);
        ImageButton settings=new ImageButton(this);settings.setImageResource(R.drawable.more);
        settings.setContentDescription("更多设置");pill(settings,0x78221919);
        settings.setOnClickListener(v->options());header.addView(settings,dp(44),dp(44));
        header.addView(new Space(this),new LinearLayout.LayoutParams(0,1,1));
        for(boolean tasks:new boolean[]{true,false}){
            ImageButton item=new ImageButton(this);
            item.setContentDescription(tasks?"任务":"聊天记录");
            item.setImageResource(tasks?R.drawable.ui_tasks:R.drawable.ui_chat);
            pill(item,0x8024181b);
            item.setOnClickListener(v->startActivity(new Intent(this,History.class).putExtra("tasks",tasks)));
            header.addView(item,dp(44),dp(44));
            if(tasks)header.addView(new Space(this),dp(8),1);
        }
        panel.addView(header,-1,-2);
        panel.addView(new Space(this),new LinearLayout.LayoutParams(-1,0,1));
        TextView name=text(Endpoint.NAME,65,0xfffff3e5);
        name.setTypeface(Typeface.create("serif",Typeface.ITALIC));
        name.setLetterSpacing(-.045f);
        name.setPadding(dp(3),0,dp(10),dp(5));
        name.setGravity(Gravity.START);
        panel.addView(name,-1,-2);
        LinearLayout status=new LinearLayout(this);status.setGravity(Gravity.CENTER_VERTICAL);
        status.setPadding(dp(6),dp(3),0,dp(24));
        status.addView(lamp=new View(this),dp(8),dp(8));
        state=text("",15,0xfff6ded2);state.setGravity(Gravity.START);state.setPadding(dp(9),0,0,0);
        status.addView(state,-2,-2);panel.addView(status,-1,-2);
        home=text("生活时间线",14,Color.WHITE);
        home.setOnClickListener(v->startActivity(new Intent(this,History.class).putExtra("tab",2)));
        share=text("共享屏幕",15,Color.WHITE);
        share.setOnClickListener(v->shareScreen());
        visual=new LinearLayout(this);
        watch=text("连续看",15,Color.WHITE);
        watch.setOnClickListener(v->watchCamera());
        saveClip=text("保存近 30 秒",15,Color.WHITE);
        saveClip.setOnClickListener(v->{
            Call c=Call.live;
            if(c!=null&&c.vision!=null)c.vision.request(null,"save",30);
        });
        for(TextView v:new TextView[]{share,watch,saveClip})
            visual.addView(v,new LinearLayout.LayoutParams(0,dp(48),1));
        panel.addView(visual,-1,dp(48));
        LinearLayout controls=new LinearLayout(this);controls.setGravity(Gravity.CENTER);
        action=text("开始聊天",18,0xff311d1b);
        action.setTypeface(Typeface.DEFAULT_BOLD);action.setPadding(dp(23),0,dp(23),0);
        action.setCompoundDrawablePadding(dp(12));
        action.setOnClickListener(v->{
            Call call=Call.live;
            if(call!=null)call.finish("通话已结束");else request();
        });
        controls.addView(action,new LinearLayout.LayoutParams(0,dp(60),1));
        mute=text("静音",16,0xfffff4e8);pill(mute,0x553e353b);
        mute.setOnClickListener(v->{Call call=Call.live;if(call!=null)call.toggleMute();});
        LinearLayout.LayoutParams mp=new LinearLayout.LayoutParams(dp(106),dp(60));mp.leftMargin=dp(12);
        controls.addView(mute,mp);panel.addView(controls,-1,-2);
        home.setTextColor(0xffe5c8b8);
        LinearLayout.LayoutParams hp=new LinearLayout.LayoutParams(-1,dp(46));hp.topMargin=dp(10);
        panel.addView(home,hp);
        setContentView(root);
        if(saved==null)entry(getIntent());
    }
    void entry(Intent intent){
        String mode=intent.getAction();
        if("org.example.companion.HEALTH".equals(mode))Health.show(this);
        if("org.example.companion.HISTORY".equals(mode))startActivity(new Intent(this,History.class));
        if("org.example.companion.EXPAND".equals(mode) && Call.live==null && !consented(this))wanted=true;
    }
    void options(){
        String setup=isAssistant()?"设置电源键":"设置默认助理与电源键";
        String[] items=Build.VERSION.SDK_INT>=33?new String[]{setup,"服务健康检查","把独立屏切到主屏","通知使用权","添加到快捷设置"}:new String[]{setup,"服务健康检查","把独立屏切到主屏","通知使用权"};
        new AlertDialog.Builder(this).setItems(items,(d,i)->{
            if(i==0)setupAssistant();
            else if(i==1)Health.show(this);
            else if(i==2){
                ActionLink.run(this,"{\"handoff\":true,\"id\":\""+java.util.UUID.randomUUID()+"\"}");
            }
            else if(i==3)startActivity(new Intent(android.provider.Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS));
            else if(Build.VERSION.SDK_INT>=33)getSystemService(StatusBarManager.class).requestAddTileService(
                new ComponentName(this,Tile.class),"和 her 聊天", Icon.createWithResource(this,R.drawable.companion),getMainExecutor(),result->{});
        }).show();
    }
    boolean isAssistant(){
        RoleManager roles=getSystemService(RoleManager.class);
        return roles.isRoleAvailable(RoleManager.ROLE_ASSISTANT) && roles.isRoleHeld(RoleManager.ROLE_ASSISTANT);
    }
    void setupAssistant(){
        if(Call.live!=null){Toast.makeText(this,"请先挂断，再设置默认助理",Toast.LENGTH_SHORT).show();return;}
        RoleManager roles=getSystemService(RoleManager.class);
        if(!isAssistant() && roles.isRoleAvailable(RoleManager.ROLE_ASSISTANT)){
            try { startActivityForResult(roles.createRequestRoleIntent(RoleManager.ROLE_ASSISTANT),2);return; }
            catch(ActivityNotFoundException ignored){}
        }
        showSettings();
    }
    void loadHome(){
        SharedPreferences prefs=getPreferences(0);
        long at=prefs.getLong("synced",0);
        if(at>0 && System.currentTimeMillis()-at<86400000L)
            home.setText("上次同步 "+android.text.format.DateFormat.format("HH:mm",at)+" · "+prefs.getInt("active",0)+" 件进行中   ›");
        else home.setText("生活时间线   ›");
        String key=getSharedPreferences("History",0).getString("client",null);
        if(key==null)return;
        okhttp3.Request req=new okhttp3.Request.Builder().url(Endpoint.URL.replace("ws://","http://").replace("/call","/life"))
            .header("X-Companion-Client","android").header("X-Companion-View","home").header("X-Companion-History",key).build();
        summary=Call.client.newBuilder().followRedirects(false).build().newCall(req);
        summary.enqueue(new okhttp3.Callback(){
            public void onFailure(okhttp3.Call c,java.io.IOException e){}
            public void onResponse(okhttp3.Call c,okhttp3.Response response){
                try(okhttp3.Response r=response){
                    if(!r.isSuccessful())return;
                    int active=new org.json.JSONObject(r.body().string()).getJSONObject("home").getInt("active");
                    h.post(()->{
                        if(summary!=c)return;
                        prefs.edit().putInt("active",active).putLong("synced",System.currentTimeMillis()).apply();
                        home.setText("生活时间线  ·  "+active+" 件进行中   ›");
                    });
                }catch(Exception ignored){}
            }
        });
    }
    void watchCamera(){
        Call c=Call.live;
        if(c==null)return;
        if(c.vision!=null){c.stopVision();return;}
        if(checkSelfPermission(CAMERA)!=0){
            Toast.makeText(this,"请先允许相机权限",Toast.LENGTH_SHORT).show();return;
        }
        okhttp3.WebSocket w=c.socket;
        new AlertDialog.Builder(this).setTitle("开启连续看与无声循环录像？")
            .setMessage("手机内存保留最近最多 5 分钟。约每 5 秒抽一帧经 Mac 交给 DeepSeek 官网分析，按量计费。只有你要求保存时才写入相册。锁屏、静音、断线或挂断会停止并清空缓存。")
            .setPositiveButton("后置",(d,k)->{if(c==Call.live && w==c.socket)c.startVision("back");})
            .setNeutralButton("前置",(d,k)->{if(c==Call.live && w==c.socket)c.startVision("front");})
            .setNegativeButton("取消",null).show();
    }
    void shareScreen(){
        if(SharedScreen.live!=null){SharedScreen.stopSharing();return;}
        Call call=Call.live;
        if(call==null || call.muted || !call.ready)return;
        new AlertDialog.Builder(this).setTitle("允许通话中看屏？")
            .setMessage("仅在你明确要求时读取一帧，经 Mac 交给 DeepSeek 官网分析。请避开敏感内容。图片不落盘，最多共享五分钟，静音、断线或挂断即停止。")
            .setNegativeButton("取消",null).setPositiveButton("选择共享内容",(d,k)->{
                if(Call.live!=call)return;
                consenting=call;consentSocket=call.socket;
                startActivityForResult(getSystemService(android.media.projection.MediaProjectionManager.class).createScreenCaptureIntent(),85);
            }).show();
    }
    protected void onActivityResult(int code,int result,Intent data){
        super.onActivityResult(code,result,data);
        if(code==85){
            if(result==RESULT_OK && data!=null && consenting!=null && consenting==Call.live && consentSocket==consenting.socket && consenting.ready)
                SharedScreen.begin(this,consenting,data);
            consenting=null;consentSocket=null;
        }
        if(code==2 && !isFinishing())showSettings();
    }
    void showSettings(){
        boolean held=isAssistant();
        if(held && (Build.MANUFACTURER.equalsIgnoreCase("OnePlus") || Build.MANUFACTURER.equalsIgnoreCase("OPPO"))){
            new AlertDialog.Builder(this).setTitle("电源键兼容模式")
                .setMessage(getString(R.string.power_description)+"\n\n在无障碍设置的「下载的应用」中选择 her 电源键兼容模式。请保留小布的长按电源键唤醒。")
                .setPositiveButton("打开无障碍设置",(d,i)->startActivity(new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)))
                .setNegativeButton("关闭",null).show();
            return;
        }
        new AlertDialog.Builder(this).setTitle(held?"her 已是默认助理":"选择默认数字助理")
            .setMessage(held?"在系统设置中搜索「长按电源键」，选择唤醒数字助理。若只有小布选项，请使用快捷设置。":
                "在默认应用 → 数字助理应用中选择 her。部分系统仅允许通过手势或快捷设置启动。")
            .setPositiveButton("打开系统设置",(d,i)->{
                try{startActivity(new Intent(held?Settings.ACTION_SETTINGS:Settings.ACTION_VOICE_INPUT_SETTINGS));}
                catch(ActivityNotFoundException e){startActivity(new Intent(Settings.ACTION_SETTINGS));}
            }).setNegativeButton("关闭",null).show();
    }
    static boolean consented(Context c){
        return c.getSharedPreferences("Main",0).getBoolean("ok",false) ||
            c.getSharedPreferences("Talk",0).getBoolean("ok",false);
    }
    void request(){
        if(!consented(this)){
            new AlertDialog.Builder(this).setTitle("和 her 语音聊天")
                .setMessage("唤起浮窗即开始收音。收起、切换应用或锁屏后仍在通话。长按浮窗麦克风，或在通知、应用中点挂断。单次最多 15 分钟，每天最多 60 分钟。\n\n通话音频、人格和近期私聊经 Mac 发送到豆包，对话转写和相关记忆可交给 DeepSeek 或备用模型。Mac 保存私人发言转写和完整播放的回答文字，不保存录音。手机操作会使用页面控件和必要的截图进行模型判断。通话中按要求拍摄的照片或共享画面只发给 DeepSeek 官网分析，不保存原图。\n\n戴耳机时可以用「确认执行」加三位数字提交工作，旁人的声音也可能被识别。请在结束时挂断。")
                .setPositiveButton("同意并继续",(d,i)->{getPreferences(0).edit().putBoolean("ok",true).apply();request();})
                .setNegativeButton("取消",null).show();
        } else if(checkSelfPermission(RECORD_AUDIO)!=PackageManager.PERMISSION_GRANTED){
            requestPermissions(Build.VERSION.SDK_INT>=33?new String[]{RECORD_AUDIO,BLUETOOTH_CONNECT,POST_NOTIFICATIONS}:new String[]{RECORD_AUDIO,BLUETOOTH_CONNECT},1);
        } else startForegroundService(new Intent(this,Call.class));
    }
    public void onRequestPermissionsResult(int code,String[] perms,int[] grants){
        super.onRequestPermissionsResult(code,perms,grants);
        if(checkSelfPermission(RECORD_AUDIO)==0)wanted=true;else Call.status="请允许使用麦克风";
    }
    protected void onNewIntent(Intent i){super.onNewIntent(i);entry(i);}
    protected void onResume(){
        super.onResume();
        visible=this;loadHome();
        h.postDelayed(()->Health.check(this),2500);
        refresh();
    }
    protected void onPause(){visible=null;if(summary!=null){summary.cancel();summary=null;}h.removeCallbacksAndMessages(null);super.onPause();}
    void refresh(){
        if(wanted){wanted=false;request();}
        Call call=Call.live;
        boolean live=call!=null;
        boolean online=ActionLink.channel!=null && ActionLink.channel.online;
        String standby=ActionLink.busy?"正在后台操作手机":online?"随时可以聊天":"正在连接后台服务";
        int tint=live&&call.muted?0xffffbc86:online||live?0xffa1dfc4:0xffffc196;
        if(!Integer.valueOf(tint).equals(lamp.getTag())){
            GradientDrawable light=new GradientDrawable();light.setShape(GradientDrawable.OVAL);light.setColor(tint);
            lamp.setBackground(light);lamp.setTag(tint);
        }
        state.setText(!live?standby:call.muted?"麦克风已静音":call.interrupted?"等待音频恢复":Call.status+(call.route.isEmpty()?"":" · "+call.route));
        if(action.getTag()==null || !action.getTag().equals(live)){
            setVolumeControlStream(live?android.media.AudioManager.STREAM_VOICE_CALL:android.media.AudioManager.USE_DEFAULT_STREAM_TYPE);
            action.setTag(live);
            action.setText(live?"挂断":"开始聊天");
            Drawable wave=getDrawable(R.drawable.ui_wave).mutate();wave.setTint(0xff3e221c);
            action.setCompoundDrawablesRelativeWithIntrinsicBounds(live?null:wave,null,null,null);
            pill(action,live?0xffff9186:0xffffddc1);
            mute.setVisibility(live?View.VISIBLE:View.GONE);
        }
        share.setVisibility(live && !call.muted && call.ready?View.VISIBLE:View.GONE);
        visual.setVisibility(share.getVisibility());
        Vision v=live?call.vision:null;
        watch.setVisibility(share.getVisibility());
        watch.setText(v==null?"连续看":v.recording?"● 停止录像":"● 启动中");
        watch.setTextColor(v==null?Color.WHITE:0xffff9488);
        saveClip.setVisibility(v!=null&&v.recording?View.VISIBLE:View.GONE);
        if(v!=null)state.append(v.lens.equals("front")?" · 前置":" · 后置");
        home.setVisibility(live?View.GONE:View.VISIBLE);
        share.setText(SharedScreen.live==null?"共享屏幕":"停止共享屏幕");
        if(live)mute.setText(call.muted?"取消静音":"静音");
        h.postDelayed(this::refresh,300);
    }
}
