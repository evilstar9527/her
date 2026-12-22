package org.example.companion;

import android.app.*;
import android.graphics.*;
import android.graphics.drawable.*;
import android.os.*;
import android.view.*;
import android.widget.*;
import java.time.*;
import java.time.format.DateTimeFormatter;
import java.util.*;
import org.json.*;
import okhttp3.*;

public class History extends Activity {
    static final int BG=Color.WHITE, PANEL=0xf5ffffff, INK=Dawn.INK, MUTED=Dawn.MUTED, PEACH=Dawn.ACCENT, MINT=Dawn.GREEN;
    final TaskCards ui=new TaskCards(this);
    final Set<String> folds=new HashSet<>();
    void openTask(String id){
        startActivity(new android.content.Intent(this,History.class).putExtra("tasks",true).putExtra("detailId",id));
    }
    static final ZoneId ZONE=ZoneId.of("Asia/Shanghai");
    static final DateTimeFormatter TIME=DateTimeFormatter.ofPattern("HH:mm:ss");
    LocalDate day=LocalDate.now(ZONE);
    final Set<String> marked=new HashSet<>();
    final Handler handler=new Handler(Looper.getMainLooper());
    final Runnable poll=()->load(true);
    LinearLayout calendar,rows;
    ScrollView scroll;
    TextView month,count,title,today,accessLabel;
    boolean expanded;
    String detailId;
    int tab;
    HomePanel navigation;
    TextView control,queueSend;
    LinearLayout card;
    okhttp3.Call pending;
    String last="";
    int dp(int n){return Math.round(n*getResources().getDisplayMetrics().density);}
    GradientDrawable pill(int color,int r){
        GradientDrawable d=new GradientDrawable();d.setColor(color);d.setCornerRadius(dp(r));return d;
    }
    LinearLayout box(boolean column){
        LinearLayout l=new LinearLayout(this);l.setOrientation(column?LinearLayout.VERTICAL:LinearLayout.HORIZONTAL);
        if(!column)l.setGravity(Gravity.CENTER_VERTICAL);
        return l;
    }
    TextView text(String s,int size,int color){
        TextView t=new TextView(this);t.setText(s);t.setTextSize(size);t.setTextColor(color);
        t.setGravity(Gravity.CENTER);t.setIncludeFontPadding(false);return t;
    }
    LinearLayout.LayoutParams fill(){return new LinearLayout.LayoutParams(0,-1,1);}
    TextView button(String s,int size,String label,Runnable action){
        TextView b=text(s,size,PEACH);b.setContentDescription(label);
        b.setOnClickListener(v->action.run());b.setBackgroundResource(android.R.drawable.list_selector_background);
        return b;
    }
    public void onCreate(Bundle saved){
        super.onCreate(saved);
        if(saved!=null){workspace=saved.getString("workspace","");limit=saved.getInt("limit",25);}
        if(saved==null){
            String date=getIntent().getStringExtra("day");
            if(date!=null&&!date.isEmpty())try{day=LocalDate.parse(date);}catch(java.time.DateTimeException ignored){}
        }
        collection=getIntent().getIntExtra("collection",0);
        query=getIntent().getStringExtra("query");
        if(query==null)query="";
        if(saved==null&&collection!=0)workspace=getIntent().getStringExtra("scope")==null?"":getIntent().getStringExtra("scope");
        local=new TaskLocal(this);
        detailId=getIntent().getStringExtra("detailId");
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        if(saved!=null){day=LocalDate.parse(saved.getString("day"));expanded=saved.getBoolean("expanded");}
        int initial=saved==null?(getIntent().getBooleanExtra("tasks",false)?4:getIntent().getIntExtra("tab",0)):saved.getInt("tab");
        if(detailId==null&&collection==0&&(initial==HomePanel.HISTORY||initial==HomePanel.TASKS))
            navigation=new HomePanel(this,initial,this::navigate);
        LinearLayout root=box(true);Dawn.apply(getWindow(),root,false);
        root.setOnApplyWindowInsetsListener((v,w)->{
            Insets in=w.getInsets(WindowInsets.Type.systemBars()|WindowInsets.Type.displayCutout()|WindowInsets.Type.ime());
            v.setPadding(in.left+dp(14),in.top+dp(4),in.right+dp(14),navigation==null?in.bottom+dp(6):0);return w;
        });
        LinearLayout top=box(false);
        TextView back=button("",15,"返回",this::finish);
        back.setCompoundDrawables(ui.icon(R.drawable.ui_back,24,INK),null,null,null);
        back.setPadding(dp(8),0,0,0);
        if(navigation==null)top.addView(back,dp(44),-1);
        title=text("聊天记录",20,INK);title.setTypeface(Typeface.DEFAULT_BOLD);
        if(navigation!=null){
            title.setGravity(Gravity.START|Gravity.CENTER_VERTICAL);title.setTextSize(23);
            title.setPadding(dp(6),0,0,0);
        }
        top.addView(title,fill());
        top.addView(today=button("今天",15,"回到今天",()->select(LocalDate.now(ZONE))),dp(46),-1);
        root.addView(top,-1,dp(54));
        card=box(true);
        card.setBackground(pill(PANEL,22));card.setPadding(dp(6),0,dp(6),dp(8));
        LinearLayout nav=box(false);
        nav.addView(button("‹",26,"上个月",()->select(day.minusMonths(1))),dp(46),-1);
        month=button("",16,"展开或收起日历",()->{expanded=!expanded;drawDates();});
        nav.addView(month,fill());
        nav.addView(button("›",26,"下个月",()->select(day.plusMonths(1))),dp(46),-1);
        card.addView(nav,-1,dp(46));
        calendar=box(true);card.addView(calendar,-1,-2);
        root.addView(card,-1,-2);
        count=text("",13,MUTED);
        count.setOnClickListener(v->load(false));
        if(detailId!=null){
            accessLabel=text("",13,MUTED);
            accessLabel.setVisibility(View.GONE);
            root.addView(accessLabel,-1,dp(26));
            LinearLayout summary=box(false);
            summary.addView(count,fill());
            control=button("",14,"任务操作",()->{
                if("activate".equals(control.getTag())){
                    final String expected=revision;
                    new Sheet(this).setTitle("在 Mac 打开原会话？")
                        .setMessage("可能切换 Codex 当前会话。不会发送草稿，也不会打断任务。")
                        .setPositiveButton("激活会话",(d,i)->{
                            if(expected!=null&&expected.equals(revision)&&"activate".equals(control.getTag()))checkQueue(null,false);
                        }).setNegativeButton("取消",null).show();
                }else submit((String)control.getTag());
            });
            control.setVisibility(View.GONE);
            summary.addView(control,dp(82),dp(44));
            root.addView(summary,-1,dp(46));
        }else root.addView(count,-1,dp(40));

        scroll=new ScrollView(this);scroll.setVerticalScrollBarEnabled(false);
        rows=box(true);scroll.addView(rows,-1,-2);
        if(detailId==null)root.addView(scroll,new LinearLayout.LayoutParams(-1,0,1));
        else{
            timeline=new TaskTimeline(this);
            root.addView(timeline.frame,new LinearLayout.LayoutParams(-1,0,1));
            composer(root);
            try{
                String savedRequest=local.read("request:"+detailId);
                if(!savedRequest.isEmpty())unresolvedSubmission=new JSONObject(savedRequest);
                String draft=local.read("draft:"+detailId);
                if(draft.isEmpty()&&unresolvedSubmission!=null&&Arrays.asList("direct","queue").contains(unresolvedSubmission.optString("action")))
                    draft=unresolvedSubmission.optString("text");
                input.setText(draft);input.setSelection(input.length());
            }catch(Exception e){localFailure=true;}
        }
        if(navigation==null)setContentView(root);else navigation.attach(root);
        drawDates();styleTabs(initial);
    }
    void navigate(int page){
        navigation.select(page);
        styleTabs(page);
        rows.removeAllViews();scroll.scrollTo(0,0);last="";
        load(false);
    }
    protected void onSaveInstanceState(Bundle out){
        super.onSaveInstanceState(out);out.putString("workspace",workspace);out.putInt("limit",limit);out.putString("day",day.toString());out.putBoolean("expanded",expanded);out.putInt("tab",tab);
    }
    boolean foreground;
    protected void onResume(){
        super.onResume();foreground=true;
        if(timeline!=null){timeline.paused=false;last="";}
        if(timeline!=null&&timeline.data==null){
            final int epoch=++opening;
            final Runnable sync=()->{
                if(!foreground||epoch!=opening||syncStarted==epoch)return;
                syncStarted=epoch;
                load(timeline.data!=null);
            };
            // Local reads get a head start independent of the network dispatcher.
            // A locked keystore must not hold up the live request.
            handler.postDelayed(sync,90);
            reader.execute(()->{
                JSONObject copy=local.recent(detailId);
                handler.post(()->{
                    if(!foreground||epoch!=opening)return;
                    if(copy!=null&&timeline.data==null&&revision==null&&(syncStarted!=epoch||pending!=null&&!pending.isCanceled())){
                        try{
                            timeline.update(copy);
                            offline(stamp(copy.getJSONObject("stream").getLong("syncedAt"))+" 的记录 · 正在同步");
                        }catch(JSONException ignored){}
                    }
                    sync.run();
                });
                local.tally(copy!=null);
            });
        }else load(false);
    }
    static final java.util.concurrent.ExecutorService reader=java.util.concurrent.Executors.newSingleThreadExecutor();
    int opening,syncStarted;
    protected void onPause(){
        foreground=false;opening++;
        if(lookup!=null){lookup.cancel();lookup=null;}
        if(timeline!=null)timeline.pause();
        if(input!=null&&!localFailure)local.put("draft:"+detailId,input.getText().toString(),true);
        if(voice!=null){voice.cancel();voice=null;voiceState(false);}
        handler.removeCallbacks(poll);if(pending!=null)pending.cancel();pending=null;releaseInput();super.onPause();
    }
    void select(LocalDate selected){
        styleTabs(0);day=selected;last="";rows.removeAllViews();drawDates();load(false);
    }
    void drawDates(){
        month.setText(day.getYear()+" 年 "+day.getMonthValue()+" 月"+(expanded?"  ⌃":"  ⌄"));
        calendar.removeAllViews();
        LinearLayout week=box(false);
        for(char c:"一二三四五六日".toCharArray())week.addView(text(""+c,12,MUTED),fill());
        calendar.addView(week,-1,dp(22));
        LocalDate anchor=expanded?day.withDayOfMonth(1):day;
        LocalDate begin=anchor.minusDays(anchor.getDayOfWeek().getValue()-1);
        int weeks=expanded?(anchor.getDayOfWeek().getValue()-1+day.lengthOfMonth()+6)/7:1;
        for(int i=0;i<weeks;i++){
            LinearLayout line=box(false);
            for(int j=0;j<7;j++){
                LocalDate d=begin.plusDays(i*7+j);
                boolean selected=d.equals(day),hit=marked.contains(d.toString());
                LinearLayout cell=box(true);cell.setGravity(Gravity.CENTER);
                TextView num=text(""+d.getDayOfMonth(),15,selected?BG:d.equals(LocalDate.now(ZONE))?PEACH:d.getMonth()==day.getMonth()?INK:MUTED);
                if(selected)num.setBackground(pill(PEACH,17));
                cell.addView(num,dp(32),dp(32));
                View dot=new View(this);
                if(hit && !selected)dot.setBackground(pill(PEACH,2));
                cell.addView(dot,dp(4),dp(4));
                cell.setContentDescription(d.toString()+(hit?"，有聊天":""));
                cell.setOnClickListener(v->select(d));line.addView(cell,fill());
            }
            calendar.addView(line,-1,dp(44));
        }
    }
    String clientKey(){return clientKey(this);}
    static synchronized String clientKey(android.content.Context owner){
        android.content.SharedPreferences prefs=owner.getSharedPreferences("History",0);
        String key=prefs.getString("client",null);
        if(key==null){
            key=(UUID.randomUUID().toString()+UUID.randomUUID()).replace("-","");
            prefs.edit().putString("client",key).apply();
        }
        return key;
    }
    void styleTabs(int index){
        tab=index;
        title.setText(detailId!=null?"任务详情":new String[]{"聊天记录","共同记忆","生活时间线","近况","任务"}[tab]);
        today.setVisibility(tab<=2||tab==4?View.VISIBLE:View.INVISIBLE);
        today.setCompoundDrawables(null,null,tab==4?ui.icon(R.drawable.ui_refresh,21,MUTED):null,null);
        today.setPadding(0,0,tab==4?dp(10):0,0);
        today.setText(tab==4?"":tab==2?"录像":tab==1?"搜索":"今天");
        today.setContentDescription(tab==4?"刷新任务":tab==2?"本机保存的录像":tab==1?"本地检索记忆":"回到今天");
        today.setOnClickListener(v->{if(tab==4)load(false);else if(tab==2)clips();else if(tab==1)searchMemory();else select(LocalDate.now(ZONE));});
        if(tab==4&&detailId==null){
            title.setText(new String[]{"任务","工作会话","历史任务","搜索结果"}[collection]);
            today.setCompoundDrawables(null,null,null,null);
            today.setText("搜索");today.setTextSize(15);today.setContentDescription("搜索任务、会话和回忆");
            today.setOnClickListener(v->searchBoard());
        }
        card.setVisibility(tab==0?View.VISIBLE:View.GONE);
    }
    void change(JSONObject item,String action,String value){
        try{
            JSONObject edit=new JSONObject().put("action",action).put("id",item.getInt("id"))
                .put("token",item.getString("token")).put("text",value);
            request(false,edit);
        }catch(Exception e){count.setText("未保存，点此刷新");}
    }
    void correct(JSONObject item){
        EditText input=new EditText(this);
        input.setText(item.optString("text"));
        input.setFilters(new android.text.InputFilter[]{new android.text.InputFilter.LengthFilter(160)});
        new Sheet(this).setTitle("纠正记忆").setView(input)
            .setMessage("会重新建立短期上下文，原聊天记录保留。")
            .setPositiveButton("保存",(d,i)->change(item,"correct",input.getText().toString()))
            .setNegativeButton("取消",null).show();
    }
    void clips(){
        new Thread(()->{
            ArrayList<String> names=new ArrayList<>();
            ArrayList<android.net.Uri> clips=new ArrayList<>();
            android.net.Uri base=android.provider.MediaStore.Video.Media.EXTERNAL_CONTENT_URI;
            boolean failed=false;
            try(android.database.Cursor c=getContentResolver().query(base,new String[]{"_id","date_added","duration"},
                    "relative_path=? AND owner_package_name=? AND is_pending=0",
                    new String[]{"Movies/Companion/",getPackageName()},"date_added DESC")){
                while(c!=null&&c.moveToNext()){
                    names.add(Instant.ofEpochSecond(c.getLong(1)).atZone(ZONE)
                        .format(DateTimeFormatter.ofPattern("yyyy.MM.dd  HH:mm:ss"))+"   ·   "+Math.round(c.getLong(2)/1000.0)+" 秒");
                    clips.add(android.content.ContentUris.withAppendedId(base,c.getLong(0)));
                }
            }catch(RuntimeException e){failed=true;}
            String title=failed?"请在相册中查看":names.isEmpty()?"还没有保存的录像":"本机录像";
            runOnUiThread(()->{
                if(isFinishing()||isDestroyed()||tab!=2)return;
                new Sheet(this).setTitle(title).setItems(names.toArray(new String[0]),(d,i)->{
                    try{startActivity(new android.content.Intent(android.content.Intent.ACTION_VIEW)
                        .setDataAndType(clips.get(i),"video/mp4").addFlags(android.content.Intent.FLAG_GRANT_READ_URI_PERMISSION));}
                    catch(RuntimeException e){Notice.show(this,"请在相册中查看",false);}
                }).setNegativeButton("关闭",null).show();
            });
        },"CompanionClips").start();
    }
    void searchMemory(){
        EditText q=new EditText(this);
        q.setHint("在记忆库中查找");
        q.setSingleLine(true);
        q.setFilters(new android.text.InputFilter[]{new android.text.InputFilter.LengthFilter(200)});
        new Sheet(this).setTitle("查找回忆").setView(q).setNegativeButton("取消",null)
            .setPositiveButton("查找",(d,k)->{
                String query=q.getText().toString().trim();
                if(query.isEmpty()||tab!=1)return;
                try{request(false,new JSONObject().put("action","localSearch").put("query",query));}
                catch(JSONException e){count.setText("搜索未开始");}
            }).show();
    }
    void life(JSONObject data)throws Exception{
        boolean stream=tab==2 && data.has("timeline");
        boolean search=data.optBoolean("search");
        JSONArray list=data.getJSONArray(stream?"timeline":"rows");
        rows.removeAllViews();
        for(int i=0;i<list.length();i++){
            JSONObject item=list.getJSONObject(i);
            String group=item.getString("group");
            boolean note=item.has("id");
            boolean now=group.equals("此刻")||group.equals("通话质量")||group.equals("探索计划");
            if(data.has("timeline")&&(!item.has("at")||item.optBoolean("agenda")))now=true;
            if(!stream&&!search&&tab!=(note?1:now?3:2))continue;
            LinearLayout tile=box(true);
            tile.setPadding(dp(16),dp(14),dp(16),dp(note?2:16));tile.setBackground(pill(PANEL,18));
            String date=item.has("at")?"   ·   "+Instant.ofEpochMilli(item.getLong("at")).atZone(ZONE)
                .format(DateTimeFormatter.ofPattern("yyyy.MM.dd  HH:mm")):"";
            TextView head=text(group+date,13,PEACH);head.setGravity(Gravity.START);
            tile.addView(head,-1,-2);
            View content=rich(item.getString("text"),16);
            content.setPadding(0,dp(9),0,0);
            tile.addView(content,-1,-2);
            if(note){
                LinearLayout tools=box(false);
                String pin=item.optBoolean("pinned")?"取消收藏":"收藏";
                tools.addView(button(pin,14,pin,()->change(item,"pin",null)),fill());
                tools.addView(button("纠正",14,"纠正",()->correct(item)),fill());
                tools.addView(button("忘记",14,"忘记",()->new Sheet(this)
                    .destructive().setTitle("忘记这条记忆？").setMessage("将清理相关联想并重新建立短期上下文，保留原聊天记录。")
                    .setNegativeButton("取消",null).setPositiveButton("忘记",(d,k)->change(item,"forget",null)).show()),fill());
                tile.addView(tools,-1,dp(48));
                JSONArray versions=item.optJSONArray("history");
                if(versions!=null&&versions.length()>0)tile.addView(button("查看历史版本",13,"查看与恢复记忆",()->{
                    String[] labels=new String[versions.length()];
                    for(int versionIndex=0;versionIndex<versions.length();versionIndex++){
                        JSONObject v=versions.optJSONObject(versionIndex);
                        labels[versionIndex]=stamp(v.optLong("at"))+"  "+v.optString("text");
                    }
                    new Sheet(this).setTitle("历史版本").setItems(labels,(d,versionIndex)->
                        new Sheet(this).setTitle("恢复这条记忆？").setMessage(labels[versionIndex])
                        .setNegativeButton("取消",null).setPositiveButton("恢复",(dialog,k)->
                            change(item,"correct",versions.optJSONObject(versionIndex).optString("text"))).show()).show();
                }),-1,dp(42));
            }
            LinearLayout.LayoutParams lp=new LinearLayout.LayoutParams(-1,-2);lp.bottomMargin=dp(10);
            rows.addView(tile,lp);
        }
        count.setText(rows.getChildCount()==0?"还没有记录":tab==3?"当前状态   ·   点此刷新":rows.getChildCount()+" 条记录   ·   点此刷新");
    }
    TaskTimeline timeline;
    EditText input;
    final Set<String> available=new HashSet<>();
    ImageButton sendButton,mic;
    TaskVoice voice;
    String revision;
    boolean submitting;
    TaskLocal local;
    boolean localFailure;
    JSONObject unresolvedSubmission;
    void notSubmitted(String message){
        local.track(detailId,unresolvedSubmission,"rejected");
        local.put("request:"+detailId,"",true);
        unresolvedSubmission=null;
        releaseInput();offline(message);
        Notice.show(this,message,true);
        handler.removeCallbacks(poll);handler.postDelayed(poll,1500);
    }
    void receiptOnly(JSONObject receipt){
        checked(receipt);
        String state=receipt.optString("delivery");
        if("queued".equals(state))count.setText("已排队 · 等待原会话取用");
        else if("sent".equals(state))count.setText("已受理 · 等待原会话回显");
        else if("consumed".equals(state))count.setText("原会话已回显");
        else if("rejected".equals(state))count.setText("未发送 · 已保留草稿");
        else count.setText("送达待核实 · 不会自动重发");
        revision=null;available.clear();control.setVisibility(View.GONE);voiceState(false);
        handler.removeCallbacks(poll);handler.post(poll);
    }
    void checked(JSONObject receipt){
        if(receipt==null||unresolvedSubmission==null)return;
        String key=unresolvedSubmission.optString("key");
        if(!key.equals(receipt.optString("key",key)))return;
        String delivery=receipt.optString("delivery");
        if(delivery.equals("unknown"))return;
        boolean rejected=delivery.equals("rejected");
        local.track(detailId,unresolvedSubmission,rejected?"rejected":"confirmed");
        if(!rejected&&input.getText().toString().equals(unresolvedSubmission.optString("text"))){
            input.setText("");
            local.put("draft:"+detailId,"",true);
        }
        if(rejected)Notice.show(this,receipt.optString("answer","未发送，请手动重试"),true);
        local.put("request:"+detailId,"",true);
        unresolvedSubmission=null;
    }
    void voiceState(boolean on){
        mic.setColorFilter(on?BG:PEACH);
        mic.setBackground(pill(on?PEACH:PANEL,24));
        mic.setContentDescription(on?"结束录音":"语音输入");
        input.setHint(on?"正在听，再点结束":voice!=null?"正在转写…":hint());
        boolean writable=available.contains("add");
        boolean canQueue=available.contains("queue");
        queueSend.setVisibility(canQueue?View.VISIBLE:View.GONE);
        queueSend.setEnabled(canQueue&&!submitting&&voice==null&&!localFailure);
        queueSend.setAlpha(queueSend.isEnabled()?1f:.4f);
        sendButton.setVisibility(canQueue?View.GONE:View.VISIBLE);
        mic.setEnabled(voice!=null||(canQueue||writable)&&!submitting);
        input.setEnabled(!localFailure&&!submitting&&voice==null);
        sendButton.setEnabled(!canQueue&&writable&&!localFailure&&voice==null&&!submitting);
        sendButton.setAlpha(sendButton.isEnabled()?1f:.4f);
    }
    boolean claudeChannel;
    String hint(){return revision==null?"可编辑草稿，连接后手动发送":available.contains("add")?(detailId.startsWith("plan:")?"询问进展或调整计划":claudeChannel?"追加到 Claude，不打断当前任务":"发送消息"):available.contains("queue")?"输入消息后点排队发送":available.contains("redirect")?"执行中，可保留草稿或在任务信息中打断":"当前会话暂不可发送";}
    void record(){
        if(voice!=null){voice.stop();voiceState(false);return;}
        if(submitting)return;
        if(Call.live!=null){Notice.show(this,"通话中可直接对 her 说",false);return;}
        if(checkSelfPermission(android.Manifest.permission.RECORD_AUDIO)!=android.content.pm.PackageManager.PERMISSION_GRANTED){
            requestPermissions(new String[]{android.Manifest.permission.RECORD_AUDIO},87);return;
        }
        voice=new TaskVoice(this);voiceState(true);voice.start();
    }
    public void onRequestPermissionsResult(int code,String[] names,int[] grants){
        super.onRequestPermissionsResult(code,names,grants);
        if(code==87&&grants.length>0&&grants[0]==0)record();
    }
    void composer(LinearLayout root){
        LinearLayout bar=box(false);
        bar.setBackground(ui.panel(false));bar.setPadding(dp(5),dp(5),dp(5),dp(5));
        mic=new ImageButton(this);mic.setImageResource(R.drawable.mic);mic.setOnClickListener(v->record());
        bar.addView(mic,dp(44),dp(44));
        input=new EditText(this);input.setTextColor(INK);input.setHintTextColor(MUTED);
        input.setTextSize(15);input.setMaxLines(4);
        input.setPadding(0,dp(9),0,dp(9));input.setBackground(null);
        input.setFilters(new android.text.InputFilter[]{new android.text.InputFilter.LengthFilter(1200)});
        LinearLayout.LayoutParams lp=new LinearLayout.LayoutParams(0,-2,1);
        lp.leftMargin=lp.rightMargin=dp(8);bar.addView(input,lp);
        sendButton=new ImageButton(this);sendButton.setImageResource(R.drawable.send_plane);
        sendButton.setColorFilter(Color.WHITE);sendButton.setContentDescription("发送");sendButton.setBackground(pill(PEACH,24));sendButton.setOnClickListener(v->submit("direct"));
        bar.addView(sendButton,dp(44),dp(44));
        queueSend=button("排队发送",14,"发送到原会话队列",()->submit("queue"));
        queueSend.setBackground(pill(PEACH,22));queueSend.setTextColor(Color.WHITE);
        bar.addView(queueSend,dp(88),dp(44));voiceState(false);
        root.addView(bar,ui.space(6,6));
    }
    boolean activating;
    void checkQueue(JSONObject trace,boolean cancel){
        boolean activate=trace==null;
        if(submitting||detailId==null||activating||(!activate&&!trace.optBoolean("queue")))return;
        final String target=detailId;
        try{
            okhttp3.Call call=TaskTransport.queue(target,clientKey(),revision,trace,cancel);
            if(activate){activating=true;control.setEnabled(false);control.setText("连接中");}
            TaskTransport.submitQueue(call,answer->runOnUiThread(()->{
                if(activate)activating=false;
                if(!foreground||isDestroyed()||!target.equals(detailId))return;
                if(activate)control.setEnabled(true);
                Notice.show(History.this,answer==null?"暂时无法核实，请刷新原会话":answer,answer==null);
                load(true);
            }));
        }catch(Exception e){activating=false;control.setEnabled(true);Notice.show(this,"暂时无法连接，请刷新",true);}
    }
    void submit(String action){
        if(submitting||voice!=null||revision==null||action==null)return;
        if(!available.contains(action.equals("direct")?"add":action))return;
        String message=action.equals("pause")?"暂停这个任务":action.equals("resume")?"继续这个任务":input.getText().toString();
        if(message.trim().isEmpty())return;
        try{
            JSONObject body=new JSONObject().put("key",UUID.randomUUID().toString()).put("revision",revision).put("clientAt",System.currentTimeMillis())
                .put("action",action).put("text",message);
            if(unresolvedSubmission!=null&&message.equals(unresolvedSubmission.optString("text"))
                    &&!action.equals(unresolvedSubmission.optString("action"))){
                Notice.show(this,"同一条消息送达待核实，请先查看原会话",true);return;
            }
            // Lost HTTP responses must not turn a manual retry into a second command.
            if(unresolvedSubmission!=null&&message.equals(unresolvedSubmission.optString("text"))
                    &&action.equals(unresolvedSubmission.optString("action"))){
                body.put("key",unresolvedSubmission.getString("key"));
                body.put("clientAt",unresolvedSubmission.optLong("clientAt",System.currentTimeMillis()));
            }
            if(!local.track(detailId,body,"pending")){
                Notice.show(this,"无法安全保存投递编号，未发送",true);return;
            }
            if(localFailure||!local.put("request:"+detailId,body.toString(),true)){
                local.track(detailId,body,"rejected");
                Notice.show(this,"无法安全保存发送记录，未发送",true);return;
            }
            unresolvedSubmission=body;
            submitting=true;input.setEnabled(false);voiceState(false);
            request(false,body);
            okhttp3.Call sent=pending;
            handler.postDelayed(()->{
                if(pending==sent&&submitting)count.setText("正在核验投递 · 不会重复发送");
            },1000);
        }catch(JSONException ignored){}
    }
    void releaseInput(){
        if(!submitting)return;
        submitting=false;input.setEnabled(true);voiceState(false);
    }
    boolean expandedTasks;
    int limit=25,collection;
    String query="";
    JSONArray matches;
    okhttp3.Call lookup;
    boolean lookupFailed;
    String workspace="";
    WorkspaceTags tags=new WorkspaceTags();
    Set<String> scopes(JSONObject task){
        Object raw=task.opt("workSpace");
        if(raw==null||raw==JSONObject.NULL)raw=task.opt("workspace");
        if(!(raw instanceof JSONArray))return tags.add(Collections.singletonList(raw));
        JSONArray values=(JSONArray)raw;
        List<Object> labels=new ArrayList<>();
        for(int i=0;i<values.length();i++)labels.add(values.opt(i));
        return tags.add(labels);
    }
    String scopeName(JSONObject task){return tags.title(scopes(task));}
    TextView workspaceMenu(JSONArray items){
        tags=new WorkspaceTags();
        for(int i=0;i<items.length();i++){
            JSONObject task=items.optJSONObject(i);
            if(task!=null)scopes(task);
        }
        Map<String,String> filters=tags.filters();
        if(!filters.containsKey(workspace)){workspace=WorkspaceTags.ALL;limit=25;scroll.scrollTo(0,0);}
        if(filters.size()==1||filters.size()==2&&filters.containsKey(WorkspaceTags.NONE))return null;
        List<String> keys=new ArrayList<>(filters.keySet());
        String current=workspace.isEmpty()?"工作区":filters.get(workspace);
        TextView menu=button(current,14,"工作区筛选，"+filters.get(workspace),()->{
            String[] options=filters.values().toArray(new String[0]);
            choose("工作区",options,keys.indexOf(workspace),i->{workspace=keys.get(i);});
        });
        menu.setSingleLine();menu.setEllipsize(android.text.TextUtils.TruncateAt.END);
        menu.setTextColor(workspace.isEmpty()?MUTED:PEACH);
        menu.setCompoundDrawables(null,null,ui.icon(R.drawable.ui_fold,16,MUTED),null);
        menu.setCompoundDrawablePadding(dp(5));menu.setPadding(dp(8),0,dp(5),0);
        menu.setMaxWidth(getResources().getDisplayMetrics().widthPixels/2-dp(20));
        return menu;
    }
    void choose(String caption,String[] options,int selected,java.util.function.IntConsumer pick){
        Sheet sheet=new Sheet(this).setTitle(caption)
            .setSingleChoiceItems(options,selected,(dialog,i)->{
                dialog.dismiss();pick.accept(i);limit=25;scroll.scrollTo(0,0);drawTasks();
            });
        sheet.show();
    }
    TextView brief(String value,int size,int color,int lines){
        TextView t=taskLine(Markdown.plain(value),size,color);t.setMaxLines(lines);t.setEllipsize(android.text.TextUtils.TruncateAt.END);return t;
    }
    JSONObject board;
    final String[] groups={"all","running","done","attention","unknown"};
    final String[] labels={"全部","进行中","已结束","待处理","状态未知"};
    StatusPanel activeStatus;
    String probeRole;
    void probeLink(String role){
        if(tab!=4||detailId!=null||activeStatus==null)return;
        probeRole=role;
        request(true,null);
    }
    long boardTime;
    void tasks(JSONObject data){
        boardTime=System.currentTimeMillis();
        if(activeStatus!=null)activeStatus.update(data,boardTime);
        board=data;
        boolean syncing=false;
        JSONArray nodes=data.optJSONArray("nodes");
        for(int i=0;nodes!=null&&i<nodes.length();i++)
            if("refreshing".equals(nodes.optJSONObject(i).optString("sync")))syncing=true;
        handler.postDelayed(poll,activeStatus!=null&&activeStatus.checking()?1500:syncing?3000:activeStatus!=null?6000:15000);
        if(collection==3&&matches==null&&lookup==null&&!lookupFailed)lookupMemory();
        count.setVisibility(View.GONE);
        String snapshot=data.toString();
        if(!last.equals(snapshot)){last=snapshot;drawTasks();}
    }
    View rich(String value,int size){
        View body=MarkdownView.create(this,value,size,INK);
        body.setPadding(0,dp(4),0,dp(4));
        return body;
    }
    TextView taskLine(String value,int size,int color){
        TextView t=text(value,size,color);
        t.setGravity(Gravity.START);t.setPadding(0,dp(4),0,dp(4));return t;
    }
    String currentLabel(JSONObject x){return x.optBoolean("current")?"等你决定":"未完成";}
    String taskState(String s){
        switch(s){
            case "paused":return "已暂停";
            case "stop-requested":return "已请求停止";
            case "queued":return "排队中";
            case "failed":return "执行失败";
            case "partial":return "部分完成";
            case "draft":case "approval":return "等待确认";
            case "waiting":case "blocked":return "等待处理";
            case "verified":case "completed":return "已核实";
            case "replied":case "previous":return "已有回复";
            case "cancelled":case "stopped":return "已停止";
            case "expired":return "已过期";
            case "recent activity":return "近期有活动";
            case "idle":return "空闲";
            case "interrupted":return "已中断";
            case "receipt":case "unverified":return "结果待核实";
            default:return "";
        }
    }
    void repositoryTag(LinearLayout parent,JSONObject task){
        String repo=task.optString("repository");
        if(repo.isEmpty())return;
        TextView tag=brief(repo,12,PEACH,1);
        tag.setBackground(pill(0x20ffb49b,8));tag.setPadding(dp(8),dp(3),dp(8),dp(3));
        LinearLayout.LayoutParams lp=new LinearLayout.LayoutParams(-2,-2);
        lp.topMargin=dp(3);lp.bottomMargin=dp(5);parent.addView(tag,lp);
    }
    String ratio(int n,int d){
        return d>0?Math.round(n*100f/d)+"%  ("+n+"/"+d+")":"暂无样本";
    }
    String completion(JSONObject x){
        return ratio(x.optInt("completed"),x.optInt("total"));
    }
    String issues(JSONObject x){
        JSONArray a=x.optJSONArray("failures");
        StringJoiner line=new StringJoiner("   ·   ");
        if(a!=null)for(int i=0;i<Math.min(3,a.length());i++){
            JSONObject f=a.optJSONObject(i);
            line.add(f.optString("name")+" "+f.optInt("count")+" 次");
        }
        return line.toString();
    }
    String mobileScore(JSONObject x){
        int n=x.optInt("measured");
        return "核实 "+ratio(x.optInt("verified"),x.optInt("total"))+
            (n>0?"\n平均 "+String.format(Locale.ROOT,"%.1f",x.optDouble("steps")/n)+" 步 · "+n+" 项有记录":"")+
            "\n导航经验命中 "+ratio(x.optInt("hits"),x.optInt("eligible"))+
            (x.optInt("reused")>0?"\n复用任务核实 "+ratio(x.optInt("reusedOK"),x.optInt("reused")):"");
    }
    void insights(JSONObject data){
        JSONObject g=data.optJSONObject("progress"),mobile=data.optJSONObject("mobile");
        if(g==null||mobile==null)return;
        JSONObject closed=g.optJSONObject("closed");
        if(closed==null)return;
        TextView link=button("执行表现   ·   近 30 天完成 "+completion(closed)+"   ›",14,"查看任务表现与每日复盘",()->{
            Sheet sheet=new Sheet(this).setTitle("执行表现").subtitle("全部工作范围  ·  近 30 天").full();
            ScrollView panel=new ScrollView(this);
            LinearLayout body=box(true);panel.addView(body);
            LinearLayout summary=sheet.card(body);
            StatusPanel.row(sheet,summary,"目标完成率","近 30 天",completion(closed),MINT);
            for(String key:new String[]{"recent","previous"}){
                JSONObject period=g.optJSONObject(key);
                if(period!=null)StatusPanel.row(sheet,summary,key.equals("recent")?"近 7 天":"前 7 天","",completion(period),MUTED);
            }
            sheet.section(body,"任务执行");
            LinearLayout execution=sheet.card(body);
            StatusPanel.row(sheet,execution,"自主恢复","",ratio(closed.optInt("recovered"),closed.optInt("troubled")),MUTED);
            JSONObject advice=g.optJSONObject("advice");
            if(advice!=null&&advice.optJSONObject("matched")!=null)
                StatusPanel.row(sheet,execution,"建议路线匹配","",ratio(advice.optJSONObject("matched").optInt("total"),advice.optInt("offered")),MUTED);
            if(closed.optInt("total")>0)StatusPanel.row(sheet,execution,"平均执行步骤","",String.format(Locale.ROOT,"%.1f 步",closed.optDouble("meanSteps")),MUTED);
            if(!issues(g).isEmpty())StatusPanel.row(sheet,execution,"常见问题",issues(g),"",MUTED);
            sheet.section(body,"手机操作");
            LinearLayout devices=sheet.card(body);
            StatusPanel.row(sheet,devices,"全部应用",mobileScore(mobile),"",MUTED);
            JSONObject review=data.optJSONObject("review");
            JSONArray apps=mobile.optJSONArray("apps");
            for(int i=0;apps!=null&&i<apps.length();i++){
                JSONObject a=apps.optJSONObject(i);
                String name=a.optString("app");
                StatusPanel.row(sheet,devices,name,mobileScore(a)+(issues(a).isEmpty()?"":"\n"+issues(a)),"",MUTED);
                JSONArray notes=review==null?null:review.optJSONArray("apps");
                if(notes!=null)for(int j=0;j<notes.length();j++){
                    JSONObject note=notes.optJSONObject(j);
                    if(name.equals(note.optString("app")))body.addView(taskLine(note.optString("note"),14,MINT));
                }
            }
            sheet.gap(body,14);
            body.addView(taskLine("最近 120 次手机执行按任务合并。步数包括决策、等待和设备本地步骤。命中率只统计可追踪的导航步骤。",13,MUTED));
            if(review!=null)body.addView(taskLine("每日复盘   "+stamp(review.optLong("at")),14,MINT));
            sheet.setView(panel).show();
        });
        link.setTextColor(MINT);link.setBackground(pill(PANEL,16));rows.addView(link,-1,dp(44));
    }
    void openCollection(int kind,String text){
        startActivity(new android.content.Intent(this,History.class).putExtra("tasks",true)
            .putExtra("collection",kind).putExtra("query",text).putExtra("scope",workspace));
    }
    void searchBoard(){
        EditText q=new EditText(this);
        q.setSingleLine(true);q.setHint("任务、会话、聊天和记忆");q.setText(query);
        q.setFilters(new android.text.InputFilter[]{new android.text.InputFilter.LengthFilter(200)});
        new Sheet(this).setTitle("搜索").setView(q).setNegativeButton("取消",null)
            .setPositiveButton("搜索",(d,k)->{
                String term=q.getText().toString().trim();
                if(!term.isEmpty())openCollection(3,term);
            }).show();
    }
    void lookupMemory(){
        try{
            String url=Endpoint.URL.replace("wss://","https://").replace("ws://","http://").replace("/call","/life");
            String body=new JSONObject().put("action","boardSearch").put("query",query).toString();
            Request req=new Request.Builder().url(url).header("X-Companion-Client","android").header("X-Companion-History",clientKey())
                .post(RequestBody.create(MediaType.parse("application/json"),body)).build();
            lookup=Call.client.newBuilder().followRedirects(false).readTimeout(15,java.util.concurrent.TimeUnit.SECONDS).build().newCall(req);
            lookup.enqueue(new Callback(){
                public void onFailure(okhttp3.Call call,java.io.IOException e){finish(call,null);}
                public void onResponse(okhttp3.Call call,Response response){
                    try(Response r=response){finish(call,r.isSuccessful()?new JSONObject(r.body().string()).getJSONArray("rows"):null);}
                    catch(Exception e){finish(call,null);}
                }
                void finish(okhttp3.Call call,JSONArray result){
                    handler.post(()->{if(lookup==call){lookup=null;matches=result;lookupFailed=result==null;drawTasks();}});
                }
            });
        }catch(JSONException e){lookupFailed=true;}
    }
    TextView entry(String name,int icon,Runnable action){
        TextView link=button(name,16,name,action);
        link.setGravity(Gravity.CENTER_VERTICAL|Gravity.START);
        link.setCompoundDrawables(ui.icon(icon,21,PEACH),null,ui.icon(R.drawable.ui_chevron,16,MUTED),null);
        link.setCompoundDrawablePadding(dp(13));link.setBackground(pill(PANEL,18));
        link.setPadding(dp(16),0,dp(14),0);
        LinearLayout.LayoutParams lp=new LinearLayout.LayoutParams(-1,dp(58));lp.bottomMargin=dp(9);
        rows.addView(link,lp);
        return link;
    }
    boolean matchTask(JSONObject x){
        String body=(x.optString("title")+" "+x.optString("repository")+" "+x.optString("host")+" "+
            x.optString("agent")+" "+x.optString("app")+" "+scopeName(x)).toLowerCase(Locale.ROOT);
        for(String word:query.toLowerCase(Locale.ROOT).split("\\s+"))if(!body.contains(word))return false;
        return true;
    }
    void styleAction(TextView b,int icon,int tint,int bg,boolean dropdown){
        GradientDrawable shape=pill(bg,16);
        if(bg!=PEACH)shape.setStroke(dp(1),0x1fa43d51);
        b.setBackground(new RippleDrawable(android.content.res.ColorStateList.valueOf(0x22412e38),shape,null));
        b.setTextColor(tint);b.setSingleLine();b.setEllipsize(android.text.TextUtils.TruncateAt.END);
        b.setTypeface(Typeface.create("sans-serif-medium",Typeface.NORMAL));
        b.setCompoundDrawablesRelative(ui.icon(icon,18,tint),null,dropdown?ui.icon(R.drawable.ui_fold,14,tint):null,null);
        b.setCompoundDrawablePadding(dp(6));b.setPadding(dp(12),0,dp(12),0);
    }
    boolean creatingSession;
    void drawTasks(){
        if(board==null)return;
        rows.removeAllViews();
        JSONObject list=board.optJSONObject("list");
        if(list==null)return;
        JSONArray items=list.optJSONArray("items");
        TextView menu=workspaceMenu(items);
        LinearLayout heading=box(false);
        String caption=collection==0?"正在跟进":collection==1?"电脑上的会话":collection==2?"过去的委派":"“"+query+"”";
        TextView label=brief(caption,17,INK,1);
        label.setGravity(Gravity.CENTER_VERTICAL|Gravity.START);
        label.setTypeface(Typeface.create("sans-serif-medium",Typeface.NORMAL));
        heading.addView(label,fill());
        if(collection==0||collection==1){
            TextView add=button("新建会话",14,"新建会话",()->new NewSession(this).show());
            styleAction(add,R.drawable.ui_add,Color.WHITE,PEACH,false);
            heading.addView(add,-2,dp(44));
        }
        rows.addView(heading,-1,dp(52));
        LinearLayout tools=box(false);
        if(menu!=null){
            styleAction(menu,R.drawable.ui_filter,workspace.isEmpty()?INK:PEACH,workspace.isEmpty()?PANEL:0xffffe5e6,true);
            menu.setMaxWidth(Integer.MAX_VALUE);
            tools.addView(menu,fill());
        }
        if(collection==0){
            JSONObject info=board.optJSONObject("insights");
            if(boardTime>0&&info!=null&&!info.optString("system").isEmpty()){
                TextView state=button("系统状态",13,"查看系统健康与备份",()->{
                    if(activeStatus!=null)return;
                    activeStatus=new StatusPanel(this,board,boardTime);
                    activeStatus.s.dialog.setOnDismissListener(d->activeStatus=null);
                    activeStatus.show();
                    load(true);
                });
                styleAction(state,R.drawable.ui_wave,MINT,0xfff0faf6,false);
                LinearLayout.LayoutParams spec=fill();
                if(menu!=null)spec.leftMargin=dp(10);
                tools.addView(state,spec);
            }
        }
        if(tools.getChildCount()>0){
            LinearLayout.LayoutParams spec=new LinearLayout.LayoutParams(-1,dp(46));
            spec.setMargins(0,dp(6),0,dp(12));
            rows.addView(tools,spec);
        }
        if(collection==1||collection==3){
            JSONArray missing=board.optJSONArray("unavailable");
            if(missing!=null&&missing.length()>0){
                StringJoiner names=new StringJoiner("、");
                for(int i=0;i<missing.length();i++)names.add(missing.optString(i));
                rows.addView(taskLine(names+" 同步暂时失败，正在重试。已保留上次记录。",13,MUTED));
            }
        }
        List<JSONObject> visible=new ArrayList<>();
        for(int i=0;i<items.length();i++){
            JSONObject x=items.optJSONObject(i);
            if(x==null||!workspace.isEmpty()&&!scopes(x).contains(workspace))continue;
            boolean session=x.optBoolean("readOnly");
            boolean current=!session&&x.optBoolean("current","running".equals(x.optString("group")));
            if(collection==0&&current||collection==1&&session||collection==2&&!session&&!current||collection==3&&matchTask(x))
                visible.add(x);
        }
        if(collection==1){
            Set<String> fixed=local.cache.pins();
            if(!fixed.isEmpty())visible.sort(Comparator.comparingInt(x->fixed.contains(local.thread(x.optString("id")))?0:1));
        }
        if(collection==0)visible.sort(Comparator.comparingInt(x->"running".equals(x.optString("group"))?1:0));
        int max=collection==0?(expandedTasks?limit:5):limit,seen=0;
        for(JSONObject x:visible){
            if(seen++>=max){
                rows.addView(button("展开其余 "+(visible.size()-max)+" 项",15,"查看更多",()->{
                    limit+=25;if(collection==0){expandedTasks=true;limit=visible.size();}drawTasks();
                }),-1,dp(46));break;
            }
            int idx=Arrays.asList(groups).indexOf(x.optString("group"));
            if(idx<1)idx=4;
            String name=x.optString("title",x.optString("app","委派任务"));
            String status=x.optString("displayState",idx==1?"进行中":idx==2?"已完成":currentLabel(x));
            if(x.optBoolean("readOnly"))status=x.optBoolean("stale")?"上次同步":idx==1?"进行中":x.optString("agent","会话");
            if(status.isEmpty())status=idx==4?"已记录":"未完成";
            ui.tile(x,idx,status,name);
        }
        if(collection==0){
            if(visible.isEmpty())rows.addView(text("暂时没有需要跟进的事",16,MUTED),-1,dp(110));
            rows.addView(new Space(this),-1,dp(12));
            entry("工作会话",R.drawable.ui_chat,()->openCollection(1,""));
            entry("历史任务",R.drawable.ui_history,()->openCollection(2,""));
        }else if(collection==3){
            if(!workspace.isEmpty()){
                if(visible.isEmpty())rows.addView(text("当前工作区没有相关记录",15,MUTED),-1,dp(80));
            }else if(matches!=null){
                if(matches.length()>0)rows.addView(taskLine("聊天和记忆 · 全部工作区",14,MUTED));
                for(int i=0;i<matches.length();i++){
                    JSONObject m=matches.optJSONObject(i);
                    if(m!=null){
                        String full=m.optString("text");
                        TextView hit=brief(full,15,INK,5);
                        hit.setPadding(0,dp(12),0,dp(12));
                        hit.setOnClickListener(v->new Sheet(this).setTitle(m.optString("group","记录")).setMessage(full).setPositiveButton("关闭",null).show());
                        rows.addView(hit);
                    }
                }
                if(visible.isEmpty()&&matches.length()==0)rows.addView(text("没有找到相关记录",15,MUTED),-1,dp(80));
            }else if(lookupFailed)rows.addView(button("回忆检索失败，点此重试",14,"重试",()->{lookupFailed=false;lookupMemory();}),-1,dp(48));
            else rows.addView(text("正在查找聊天和记忆…",14,MUTED),-1,dp(48));
        }else{
            if(visible.isEmpty())rows.addView(text("暂无相关记录",15,MUTED),-1,dp(90));
            if(collection==2&&workspace.isEmpty()&&board.has("insights"))insights(board.optJSONObject("insights"));
        }
    }
    String stamp(long at){
        return at>0?DateTimeFormatter.ofPattern("MM-dd HH:mm:ss").format(Instant.ofEpochMilli(at).atZone(ZONE)):"";
    }
    void section(String heading,String content){
        if(content.isEmpty())return;
        LinearLayout tile=box(true);tile.setBackground(pill(PANEL,18));
        tile.setPadding(dp(16),dp(10),dp(16),dp(12));
        tile.addView(taskLine(Markdown.plain(heading),13,PEACH));
        tile.addView(rich(content,15),-1,-2);
        LinearLayout.LayoutParams lp=new LinearLayout.LayoutParams(-1,-2);lp.bottomMargin=dp(10);rows.addView(tile,lp);
    }
    JSONObject detailData;
    void detail(JSONObject data)throws JSONException{
        JSONObject task=data.getJSONObject("task");
        if(!detailId.equals(task.getString("id")))throw new JSONException("task mismatch");

        checked(data.optJSONObject("checked"));
        revision=data.getString("revision");
        JSONArray actions=data.getJSONArray("actions");
        available.clear();
        for(int i=0;i<actions.length();i++)available.add(actions.getString(i));
        String operation=available.contains("resume")?"resume":available.contains("pause")?"pause":null;

        JSONObject stream=data.optJSONObject("stream");
        claudeChannel=stream!=null&&"claude-channel".equals(stream.optString("channel"));
        boolean activate=operation==null&&stream!=null&&stream.optBoolean("activatable")&&!stream.optBoolean("stale")&&!stream.optBoolean("missing")&&!stream.optBoolean("unavailable");
        control.setVisibility(operation==null&&!activate?View.GONE:View.VISIBLE);
        if(activate){
            control.setTag("activate");control.setText(activating?"连接中":"激活会话");
            control.setContentDescription("在 Mac 打开原会话");control.setBackground(pill(0xffffe2dd,22));
            control.setCompoundDrawables(null,null,null,null);control.setPadding(0,0,0,0);
        }
        if(operation!=null){
            count.setSingleLine();count.setEllipsize(android.text.TextUtils.TruncateAt.END);
            boolean resume="resume".equals(operation);
            boolean stop=!resume&&(detailId.startsWith("codex:")||detailId.startsWith("claude:")||detailId.startsWith("herdr:"))&&available.contains("redirect");
            control.setTag(operation);control.setText(resume?"恢复":stop?"停止":"暂停");
            control.setContentDescription(resume?"恢复任务":stop?"停止当前轮次":"暂停任务");
            control.setCompoundDrawables(ui.icon(resume?R.drawable.ui_resume:R.drawable.ui_pause,16,PEACH),null,null,null);
            control.setPadding(dp(12),0,dp(10),0);
            control.setBackground(pill(0xffffe2dd,22));
        }
        if(voice==null)voiceState(false);
        String group=task.getString("group");
        if((stream!=null||group.equals("running")||"syncing".equals(task.optString("mirror"))))handler.postDelayed(poll,stream==null?3000:1600);
        String note=stream!=null&&stream.optBoolean("busy")?"进行中":task.optString("displayState",taskState(task.optString("state")));
        count.setText((note.isEmpty()?labels[Arrays.asList(groups).indexOf(group)]:note)+"    ·    "+scopeName(task)+ "");
        String access=available.contains("queue")&&stream!=null&&!stream.has("consumer")?(stream.optBoolean("screenLocked")?"Mac 已锁屏 · 发送到原会话队列":"可排队追加"):SessionState.access(stream,available.contains("add"));
        accessLabel.setText(access);
        accessLabel.setVisibility(access.isEmpty()?View.GONE:View.VISIBLE);
        JSONArray receipts=data.optJSONArray("traces");
        DeliveryPanel.observe(this,receipts);
        JSONObject latest=receipts==null?null:receipts.optJSONObject(0);
        if(latest!=null&&latest.optBoolean("queue")&&Arrays.asList("queued","unknown").contains(latest.optString("delivery")))
            count.setOnClickListener(v->DeliveryPanel.show(this,latest));
        else count.setOnClickListener(v->load(false));
        JSONArray receiptTurns=data.optJSONArray("turns");
        JSONObject newest=receiptTurns==null?null:receiptTurns.optJSONObject(receiptTurns.length()-1);
        if(newest!=null&&newest.optBoolean("direct")&&stream!=null){
            String progress=SessionState.progress(newest);
            if(!progress.isEmpty())count.setText(progress);
        }
        if(stream!=null&&(stream.optBoolean("stale")||stream.optBoolean("missing")||stream.optBoolean("unavailable")))
            offline(stream.optBoolean("missing")?"原会话已不可用":"上次记录 · 正在重连");
        if(unresolvedSubmission!=null)count.setText(pendingMessage());
        if(localFailure)count.setText("发送记录读取失败，请先核对会话");
        if(last.equals(data.toString()))return;
        last=data.toString();detailData=data;
        title.setSingleLine(true);title.setEllipsize(android.text.TextUtils.TruncateAt.END);
        title.setText(Markdown.plain(task.optString("title","任务详情")));
        title.setOnClickListener(v->showInfo());
        today.setText("");
        today.setCompoundDrawables(null,null,ui.icon(R.drawable.ui_info,22,INK),null);today.setTextSize(21);today.setContentDescription("任务信息");
        today.setVisibility(View.VISIBLE);today.setOnClickListener(v->showInfo());
        if(stream==null||!stream.optBoolean("stale")||timeline.data==null)timeline.update(data);
    }
    void showInfo(){
        if(detailData==null||scroll.getParent()!=null)return;
        rows.removeAllViews();
        JSONObject task=detailData.optJSONObject("task");
        JSONArray runs=detailData.optJSONArray("runs");
        String name=task.optString("title","任务详情");
        StringJoiner meta=new StringJoiner("   ·   ");
        for(String k:new String[]{"agent","host","operation","app","mirror","acceptance"})if(task.has(k))meta.add(task.optString(k));
        meta.add(detailId);section(name,meta.toString());
        repositoryTag(rows,task);
        JSONObject goal=detailData.optJSONObject("goal");
        if(goal!=null)section("目标验收",TaskCards.proof(goal));
        if(task.optBoolean("readOnly")){
            final boolean[] pinned={local.cache.pinned(detailId)};
            TextView pin=button(pinned[0]?"取消离线保留":"固定离线副本",14,"管理离线副本",()->{});
            pin.setOnClickListener(v->{
                if(!local.cache.pin(detailId,!pinned[0])){
                    Notice.show(this,"请先同步会话，最多固定 10 个离线副本",true);return;
                }
                pinned[0]=!pinned[0];pin.setText(pinned[0]?"取消离线保留":"固定离线副本");
            });
            rows.addView(pin,-1,dp(46));
        }
        DeliveryPanel.add(this,rows,local.traces(detailId,detailData.optJSONArray("traces")));
        String original=detailData.optString("original");
        if(!original.isEmpty())section("最初的委派",original);
        for(int i=0;i<runs.length();i++){
            JSONObject r=runs.optJSONObject(i);
            String status=r.optString("status",taskState(r.optString("state")));
            String time=stamp(r.optLong("at"));
            if(r.optLong("endedAt")>0)time+="  →  "+stamp(r.optLong("endedAt"));
            rows.addView(taskLine((runs.length()>1?"第 "+(runs.length()-i)+" 次执行    ":"")+time,13,MUTED));
            if(r.has("goal")&&!r.optString("goal").equals(original))section("执行目标",r.optString("goal"));
            StringJoiner events=new StringJoiner("\n");
            if(r.has("startedAt"))events.add(stamp(r.optLong("startedAt"))+"   开始执行");
            if(!status.isEmpty())events.add(status);
            if(!r.optString("reviewReason").isEmpty())events.add("验收说明 · "+r.optString("reviewReason"));
            JSONObject stats=r.optJSONObject("metrics");
            if(stats!=null){
                if(stats.has("steps"))events.add("执行 "+stats.optInt("steps")+" 步"+(stats.optInt("eligible")>0?"   ·   经验命中 "+ratio(stats.optInt("hits"),stats.optInt("eligible")):""));
                if(stats.has("attempts"))events.add("尝试 "+stats.optInt("attempts")+" 次"+(stats.has("advice")?("matched".equals(stats.optString("advice"))?"   ·   匹配建议路线":"   ·   使用其他路线"):""));
                if(stats.has("reason"))events.add(stats.optString("reason"));
            }
            if(r.has("acceptance"))events.add("验收   "+taskState(r.optString("acceptance")));
            if(r.has("delivery"))events.add(r.optBoolean("delivery")?"飞书已同步":"飞书副本未同步");
            section("状态",events.length()>0?events.toString():"未保留过程记录");
            section("执行结果",r.optString("result","没有保存结果正文"));
        }
        scroll.scrollTo(0,0);
        scroll.setBackgroundColor(Color.TRANSPARENT);scroll.setPadding(0,0,0,dp(8));
        Sheet dialog=new Sheet(this).setTitle("任务信息").full().setView(scroll);
        if(available.contains("redirect")&&!input.getText().toString().trim().isEmpty())
            dialog.destructive().setPositiveButton("打断并发送",(d,i)->submit("redirect")).setNegativeButton("取消",null);
        dialog.dialog.setOnDismissListener(d->{if(scroll.getParent() instanceof ViewGroup)((ViewGroup)scroll.getParent()).removeView(scroll);});
        dialog.show();
    }
    String pendingMessage(){
        long at=unresolvedSubmission.optLong("clientAt",System.currentTimeMillis());
        return System.currentTimeMillis()-at>=90000?"核验超时 · 请查看原会话，不会重发":"送达待核实 · 不会自动重发";
    }
    void offline(String message){
        if(detailId!=null){
            accessLabel.setVisibility(View.GONE);
            revision=null;available.clear();control.setVisibility(View.GONE);
            if(voice==null)voiceState(false);
            if(unresolvedSubmission!=null)message=pendingMessage();
        }
        count.setVisibility(View.VISIBLE);count.setText(message);
    }
    void slowRead(okhttp3.Call call,int seconds){
        handler.postDelayed(()->{
            if(call!=pending||call.isCanceled()||revision!=null)return;
            offline(seconds==2?"正在连接执行设备…":seconds==5?"正在同步 · 仅供浏览":"连接较慢 · 将自动重连");
        },seconds*1000L);
    }
    int retryMs=700;
    void reconnect(okhttp3.Call call){
        handler.post(()->{
            if(call!=pending)return;
            JSONObject stream=detailData==null?null:detailData.optJSONObject("stream");
            long time=stream==null?0:stream.optLong("syncedAt");
            offline(time>0?"上次同步 "+stamp(time)+" · 正在重连":"会话重连中 · 保留已有记录");
            handler.removeCallbacks(poll);
            handler.postDelayed(poll,retryMs);
            retryMs=TaskTransport.retry(retryMs);
        });
    }
    void streamEvents(okhttp3.Call call,Response response)throws Exception{
        String line,event="";
        while(!call.isCanceled()&&(line=response.body().source().readUtf8Line())!=null){
            if(line.startsWith("event: "))event=line.substring(7);
            if(!line.startsWith("data: "))continue;
            boolean snapshot="snapshot".equals(event);
            if(!snapshot&&!"preview".equals(event))continue;
            JSONObject value=new JSONObject(line.substring(6));
            if(snapshot&&!call.isCanceled())local.remember(detailId,value);
            handler.post(()->{
                if(call!=pending||call.isCanceled())return;
                try{
                    if(snapshot){
                        detail(value);
                        handler.removeCallbacks(poll);
                        retryMs=700;
                    }else timeline.preview(value);
                }catch(JSONException bad){call.cancel();}
            });
        }
    }
    void load(boolean background){
        if(submitting)return;
        syncStarted=opening;
        if(tab==4&&detailId==null&&board==null){
            board=local.board();
            if(board!=null){drawTasks();count.setText("上次记录 · 正在同步");background=true;}
        }
        request(background,null);
    }
    void request(boolean background,JSONObject edit){
        handler.removeCallbacks(poll);
        if(pending!=null)pending.cancel();
        if(!background){count.setVisibility(View.VISIBLE);count.setText(edit!=null?"localSearch".equals(edit.optString("action"))?"本地检索中…":(detailId!=null?"正在提交…":"正在保存…"):tab==0?"正在读取 "+day:"正在读取…");}
        String url=Endpoint.URL.replace("wss://","https://").replace("ws://","http://").replace("/call",tab==0?"/history?day="+day:tab==4?(detailId==null?"/tasks":"/tasks?id="+android.net.Uri.encode(detailId)):"/life");

        Request.Builder builder=new Request.Builder().url(url).header("X-Companion-Client","android").header("X-Companion-History",clientKey());
        final boolean boardRequest=tab==4&&detailId==null;
        final List<String> samples=boardRequest?DeliveryPanel.attach(this,builder):Collections.emptyList();
        if(boardRequest){
            builder.header("X-Her-Board","compact");

            if(activeStatus!=null)builder.header("X-Her-Diagnostics","1");
            if(probeRole!=null){builder.header("X-Her-Probe",probeRole);probeRole=null;}
        }
        boolean live=edit==null&&detailId!=null&&tab==4;
        if(live){
            builder.header("Accept","text/event-stream");
            if(!background)offline("正在同步…");
        }
        if(tab==4&&detailId!=null)builder.header("X-Her-Protocol","2");
        if(live)TaskTransport.checks(builder,local,detailId,unresolvedSubmission);
        if(edit!=null)builder.post(RequestBody.create(MediaType.parse("application/json"),edit.toString()));
        pending=TaskTransport.open(builder,edit!=null,detailId!=null);
        if(live&&revision==null){
            okhttp3.Call current=pending;
            slowRead(current,2);slowRead(current,5);slowRead(current,10);

        }
        pending.enqueue(new Callback(){
            public void onFailure(okhttp3.Call call,java.io.IOException e){if(live)reconnect(call);else error(call,edit!=null&&detailId!=null?"送达情况未知，请先刷新核对":"请检查网络连接，点此重试");}
            public void onResponse(okhttp3.Call call,Response response){
                try(Response r=response){
                    if(tab==4&&!call.isCanceled()&&r.isSuccessful())local.scope(r.header("X-Her-Scope"));
                    if(live)local.resolve(detailId,r.header("X-Her-Resolved"));
                    if(!r.isSuccessful()){
                        if(tab==4&&r.code()==403&&!call.isCanceled()){
                            local.revoke();
                            handler.post(()->{if(call==pending){board=null;rows.removeAllViews();}});
                        }
                        if(detailId!=null&&!call.isCanceled()&&(r.code()==403||r.code()==404&&edit==null)){
                            local.forget(detailId);
                            handler.post(()->{
                                if(call!=pending)return;
                                pending=null;releaseInput();
                                Notice.show(History.this,r.code()==403?"手机配对已失效":"该任务已不在当前记录中",true);
                                finish();
                            });
                            return;
                        }
                        if(edit!=null&&detailId!=null&&"not-submitted".equals(r.header("X-Her-Delivery"))){
                            int code=r.code();
                            handler.post(()->{
                                if(call!=pending)return;
                                notSubmitted(code==409?"会话已变化，未发送。请刷新后手动重试":
                                    code==422?"内容校验未通过，未发送。请修改后重试":
                                    code==408?"连接超时，未发送。请手动重试":"服务暂不可用，未发送。已保留草稿");
                            });
                            return;
                        }
                        if(live&&r.code()==503){reconnect(call);return;}
                        error(call,r.code()==404?"该任务已不在当前记录中":r.code()==409?(detailId!=null?"任务有新进展，点此刷新":"记忆已变化，点此刷新"):r.code()==422?"请检查内容，点此刷新":r.code()==403?"手机配对不匹配":"连接失败，点此重试");return;}
                    if(live&&r.header("Content-Type","").startsWith("text/event-stream")){
                        streamEvents(call,r);
                        reconnect(call);
                        return;
                    }
                    JSONObject data=new JSONObject(r.body().string());
                    if(live&&!call.isCanceled())local.remember(detailId,data);
                    if(boardRequest&&!call.isCanceled()&&data.has("list")){
                        local.preserveOffline(data);
                        DeliveryPanel.acknowledged(History.this,samples);
                        local.cache(data);
                        PinnedSync.schedule(getApplicationContext(),local,data,clientKey(),r.header("X-Her-Scope"));
                    }
                    handler.post(()->{
                        if(call!=pending)return;
                        try{
                            if(tab==0)display(data,background);
                            else if(detailId!=null){
                                releaseInput();
                                if(!data.has("task")&&data.optJSONObject("submission")!=null){
                                    receiptOnly(data.getJSONObject("submission"));return;
                                }
                                detail(data);
                                if(live&&data.optJSONObject("stream")!=null&&data.optJSONObject("stream").optBoolean("stale"))reconnect(call);
                                if(edit!=null){
                                    JSONObject receipt=data.optJSONObject("submission");
                                    checked(receipt);
                                    handler.removeCallbacks(poll);handler.post(poll);
                                }
                                if(edit!=null&&!Arrays.asList("pause","resume").contains(edit.optString("action"))){
                                    JSONObject receipt=data.optJSONObject("submission");
                                    String delivery=receipt==null?"":receipt.optString("delivery");
                                    if(delivery.equals("unknown"))
                                        Notice.show(History.this,receipt.optString("answer"),true);
                                    timeline.bottom();
                                }
                            }else if(tab==4)tasks(data);else life(data);
                        }catch(Exception e){error(call,"读取失败，点此重试");}
                    });
                }catch(Exception e){onFailure(call,null);}
            }
        });
    }
    void error(okhttp3.Call c,String reason){handler.post(()->{if(c==pending){if(activeStatus!=null)activeStatus.disconnected();releaseInput();offline(reason);if(detailId!=null||tab==4)handler.postDelayed(poll,4500);}});}
    void display(JSONObject data,boolean background)throws Exception{
        if(!day.toString().equals(data.getString("day")))return;
        JSONArray days=data.getJSONArray("days"),messages=data.getJSONArray("messages");
        marked.clear();for(int i=0;i<days.length();i++)marked.add(days.getString(i));
        count.setText(day.getMonthValue()+" 月 "+day.getDayOfMonth()+" 日   ·   "+messages.length()+" 条消息   ·   北京时间");
        if(Call.live!=null && day.equals(LocalDate.now(ZONE)))handler.postDelayed(poll,3500);
        String snapshot=data.toString();
        if(snapshot.equals(last))return;
        last=snapshot;drawDates();
        boolean follow=!background||!scroll.canScrollVertically(1);
        rows.removeAllViews();
        if(messages.length()==0)rows.addView(text("这一天还没有聊天记录",15,MUTED),-1,dp(122));
        for(int i=0;i<messages.length();i++){
            JSONObject m=messages.getJSONObject(i);
            boolean me=m.getString("role").equals("user");
            String stamp=Instant.ofEpochMilli(m.getLong("at")).atZone(ZONE).format(TIME);
            String meta=(me?"我":"her")+(m.getBoolean("voice")?"  ·  语音":"")+"  "+stamp+(m.getBoolean("shared")?"  同轮时间":"");
            LinearLayout entry=box(true);entry.setGravity(me?Gravity.END:Gravity.START);
            entry.setPadding(dp(me?46:4),dp(5),dp(me?4:46),dp(14));
            TextView time=text(meta,12,MUTED);time.setPadding(dp(6),0,dp(6),dp(6));
            entry.addView(time,-2,-2);
            View bubble=MarkdownView.create(this,m.getString("text"),16,me?0xff2a1b22:INK);
            bubble.setBackground(pill(me?0xffffdfd6:PANEL,17));
            bubble.setPadding(dp(15),dp(11),dp(15),dp(11));
            entry.addView(bubble,-2,-2);rows.addView(entry,-1,-2);
        }
        if(follow)scroll.post(()->scroll.scrollTo(0,rows.getHeight()));
    }
}
