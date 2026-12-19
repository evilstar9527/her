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
    static final int BG=0xff151316, PANEL=0xff242124, INK=0xfffff8f2, MUTED=0xffbcb1b0, PEACH=0xffffbe99, MINT=0xff91ddbf;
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
    TextView month,count,title,today;
    boolean expanded;
    String detailId;
    int tab;
    TextView[] tabs=new TextView[5];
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
        if(saved!=null){workspace=saved.getString("workspace","");filter=saved.getInt("filter");limit=saved.getInt("limit",25);}
        detailId=getIntent().getStringExtra("detailId");
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        if(saved!=null){day=LocalDate.parse(saved.getString("day"));expanded=saved.getBoolean("expanded");}
        LinearLayout root=box(true);root.setBackgroundColor(BG);
        root.setOnApplyWindowInsetsListener((v,w)->{
            Insets in=w.getInsets(WindowInsets.Type.systemBars()|WindowInsets.Type.displayCutout()|WindowInsets.Type.ime());
            v.setPadding(in.left+dp(14),in.top+dp(4),in.right+dp(14),in.bottom+dp(6));return w;
        });
        LinearLayout top=box(false);
        TextView back=button("",15,"返回",this::finish);
        back.setCompoundDrawables(ui.icon(R.drawable.ui_back,24,INK),null,null,null);
        back.setPadding(dp(8),0,0,0);
        top.addView(back,dp(44),-1);
        title=text("聊天记录",20,INK);title.setTypeface(Typeface.DEFAULT_BOLD);
        top.addView(title,fill());
        top.addView(today=button("今天",15,"回到今天",()->select(LocalDate.now(ZONE))),dp(46),-1);
        root.addView(top,-1,dp(54));
        LinearLayout bar=box(false);
        String[] labels={"聊天","记忆","经历","近况","任务"};
        for(int i=0;i<labels.length;i++){
            final int index=i;
            tabs[i]=button(labels[i],15,labels[i],()->switchTab(index));
            bar.addView(tabs[i],fill());
        }
        bar.setBackground(pill(PANEL,25));bar.setPadding(dp(4),dp(4),dp(4),dp(4));
        LinearLayout.LayoutParams navBox=new LinearLayout.LayoutParams(-1,dp(48));
        navBox.topMargin=dp(6);navBox.bottomMargin=dp(12);root.addView(bar,navBox);
        if(detailId!=null)bar.setVisibility(View.GONE);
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
        count.setOnClickListener(v->load(false));root.addView(count,-1,dp(43));
        scroll=new ScrollView(this);scroll.setVerticalScrollBarEnabled(false);
        rows=box(true);scroll.addView(rows,-1,-2);
        if(detailId==null)root.addView(scroll,new LinearLayout.LayoutParams(-1,0,1));
        else{
            timeline=new TaskTimeline(this);
            root.addView(timeline.frame,new LinearLayout.LayoutParams(-1,0,1));
            composer(root);
        }
        setContentView(root);drawDates();styleTabs(saved==null?(getIntent().getBooleanExtra("tasks",false)?4:getIntent().getIntExtra("tab",0)):saved.getInt("tab"));
    }
    protected void onSaveInstanceState(Bundle out){
        super.onSaveInstanceState(out);out.putString("workspace",workspace);out.putInt("filter",filter);out.putInt("limit",limit);out.putString("day",day.toString());out.putBoolean("expanded",expanded);out.putInt("tab",tab);
    }
    protected void onResume(){
        super.onResume();
        if(timeline!=null){timeline.paused=false;last="";}
        load(false);
    }
    protected void onPause(){
        if(timeline!=null)timeline.pause();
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
    String clientKey(){
        String key=getPreferences(0).getString("client",null);
        if(key==null){
            key=(UUID.randomUUID().toString()+UUID.randomUUID()).replace("-","");
            getPreferences(0).edit().putString("client",key).apply();
        }
        return key;
    }
    void styleTabs(int index){
        tab=index;
        title.setText(detailId!=null?"任务详情":new String[]{"聊天记录","共同记忆","生活时间线","近况","任务中心"}[tab]);
        today.setVisibility(tab<=2||tab==4?View.VISIBLE:View.INVISIBLE);
        today.setCompoundDrawables(null,null,tab==4?ui.icon(R.drawable.ui_refresh,21,MUTED):null,null);
        today.setPadding(0,0,tab==4?dp(10):0,0);
        today.setText(tab==4?"":tab==2?"录像":tab==1?"搜索":"今天");
        today.setContentDescription(tab==4?"刷新任务":tab==2?"本机保存的录像":tab==1?"本地检索记忆":"回到今天");
        today.setOnClickListener(v->{if(tab==4)load(false);else if(tab==2)clips();else if(tab==1)searchMemory();else select(LocalDate.now(ZONE));});
        card.setVisibility(tab==0?View.VISIBLE:View.GONE);
        for(int i=0;i<tabs.length;i++){
            tabs[i].setBackground(pill(i==tab?0xff453533:Color.TRANSPARENT,21));
            tabs[i].setTextColor(i==tab?0xffffcaac:MUTED);
            tabs[i].setSelected(i==tab);
        }
    }
    void switchTab(int index){
        count.setVisibility(View.VISIBLE);styleTabs(index);
        rows.removeAllViews();scroll.scrollTo(0,0);last="";load(false);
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
        new AlertDialog.Builder(this).setTitle("纠正记忆").setView(input)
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
                new AlertDialog.Builder(this).setTitle(title).setItems(names.toArray(new String[0]),(d,i)->{
                    try{startActivity(new android.content.Intent(android.content.Intent.ACTION_VIEW)
                        .setDataAndType(clips.get(i),"video/mp4").addFlags(android.content.Intent.FLAG_GRANT_READ_URI_PERMISSION));}
                    catch(RuntimeException e){Toast.makeText(this,"请在相册中查看",Toast.LENGTH_SHORT).show();}
                }).setNegativeButton("关闭",null).show();
            });
        },"CompanionClips").start();
    }
    void searchMemory(){
        EditText q=new EditText(this);
        q.setHint("在 Mac 本地检索，不调用云端模型");
        q.setSingleLine(true);
        q.setFilters(new android.text.InputFilter[]{new android.text.InputFilter.LengthFilter(200)});
        new AlertDialog.Builder(this).setTitle("查找回忆").setView(q).setNegativeButton("取消",null)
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
            TextView content=text("",16,INK);Markdown.bind(content,item.getString("text"));content.setGravity(Gravity.START);
            content.setLineSpacing(dp(3),1);content.setPadding(0,dp(9),0,0);
            tile.addView(content,-1,-2);
            if(note){
                LinearLayout tools=box(false);
                String pin=item.optBoolean("pinned")?"取消收藏":"收藏";
                tools.addView(button(pin,14,pin,()->change(item,"pin",null)),fill());
                tools.addView(button("纠正",14,"纠正",()->correct(item)),fill());
                tools.addView(button("忘记",14,"忘记",()->new AlertDialog.Builder(this)
                    .setTitle("忘记这条记忆？").setMessage("将清理相关联想并重新建立短期上下文，保留原聊天记录。")
                    .setNegativeButton("取消",null).setPositiveButton("忘记",(d,k)->change(item,"forget",null)).show()),fill());
                tile.addView(tools,-1,dp(48));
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
    void voiceState(boolean on){
        mic.setColorFilter(on?BG:PEACH);
        mic.setBackground(pill(on?PEACH:PANEL,24));
        mic.setContentDescription(on?"结束录音":"语音输入");
        input.setHint(on?"正在听，再点结束":voice!=null?"正在转写…":hint());
        boolean writable=available.contains("add");
        mic.setEnabled(voice!=null||writable&&!submitting);
        input.setEnabled(writable&&!submitting);
        sendButton.setEnabled(writable&&voice==null&&!submitting);
        sendButton.setAlpha(sendButton.isEnabled()?1f:.4f);
    }
    String hint(){return revision==null?"正在连接…":available.contains("add")?(detailId.startsWith("plan:")?"询问进展或调整计划":"发送消息"):"当前会话暂不可发送";}
    void record(){
        if(voice!=null){voice.stop();voiceState(false);return;}
        if(submitting)return;
        if(Call.live!=null){Toast.makeText(this,"通话中可直接对 her 说",Toast.LENGTH_SHORT).show();return;}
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
        sendButton.setContentDescription("发送");sendButton.setBackground(pill(PEACH,24));sendButton.setOnClickListener(v->submit("direct"));
        bar.addView(sendButton,dp(44),dp(44));voiceState(false);
        root.addView(bar,ui.space(6,6));
    }
    void submit(String action){
        if(submitting||voice!=null||revision==null||action==null)return;
        if(!available.contains(action.equals("direct")?"add":action))return;
        String message=action.equals("pause")?"暂停这个任务":action.equals("resume")?"继续这个任务":input.getText().toString();
        if(message.trim().isEmpty())return;
        try{
            JSONObject body=new JSONObject().put("key",UUID.randomUUID().toString()).put("revision",revision)
                .put("action",action).put("text",message);
            submitting=true;input.setEnabled(false);voiceState(false);
            request(false,body);
        }catch(JSONException ignored){}
    }
    void releaseInput(){
        if(!submitting)return;
        submitting=false;input.setEnabled(true);voiceState(false);
    }
    int filter,limit=25;
    String workspace="";
    final String[] scopes={"","alpha","studio","personal","other"};
    final String[] scopeLabels={"全部","ALPHA","Studio","个人","未分类"};
    Set<String> scopes(JSONObject task){
        Set<String> values=new LinkedHashSet<>();
        JSONArray tags=task.optJSONArray("workSpace");
        for(int i=0;i<(tags==null?1:tags.length());i++){
            String tag=(tags==null?task.optString("workSpace"):tags.optString(i)).toLowerCase(Locale.ROOT);
            if(Arrays.asList(scopes).indexOf(tag)>0)values.add(tag);
        }
        if(values.isEmpty())values.add("other");
        return values;
    }
    String scopeName(JSONObject task){
        StringJoiner name=new StringJoiner(" / ");
        for(String key:scopes(task))name.add(scopeLabels[Arrays.asList(scopes).indexOf(key)]);
        return name.toString();
    }
    TextView brief(String value,int size,int color,int lines){
        TextView t=taskLine(Markdown.plain(value),size,color);t.setMaxLines(lines);t.setEllipsize(android.text.TextUtils.TruncateAt.END);return t;
    }
    JSONObject board;
    final String[] groups={"all","running","done","attention","unknown"};
    final String[] labels={"全部","进行中","已结束","待处理","未知"};
    void tasks(JSONObject data){
        board=data;
        handler.postDelayed(poll,12000);
        count.setVisibility(View.GONE);
        String snapshot=data.toString();
        if(!last.equals(snapshot)){last=snapshot;drawTasks();}
    }
    TextView rich(String value,int size){
        TextView t=taskLine("",size,INK);
        Markdown.bind(t,value);
        t.setTextIsSelectable(true);
        return t;
    }
    TextView taskLine(String value,int size,int color){
        TextView t=text(value,size,color);
        t.setGravity(Gravity.START);t.setPadding(0,dp(4),0,dp(4));return t;
    }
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
            ScrollView panel=new ScrollView(this);
            panel.setBackgroundColor(BG);
            LinearLayout body=box(true);
            body.setPadding(dp(20),dp(16),dp(20),dp(20));panel.addView(body);
            body.addView(taskLine("目标完成率    "+completion(closed),18,MINT));
            body.addView(taskLine("近 7 天 "+completion(g.optJSONObject("recent"))+"\n前 7 天 "+completion(g.optJSONObject("previous")),14,INK));
            JSONObject advice=g.optJSONObject("advice");
            body.addView(taskLine("自主恢复 "+ratio(closed.optInt("recovered"),closed.optInt("troubled"))+
                "\n建议路线匹配 "+ratio(advice.optJSONObject("matched").optInt("total"),advice.optInt("offered"))+
                (closed.optInt("total")>0?"\n平均 "+String.format(Locale.ROOT,"%.1f",closed.optDouble("meanSteps"))+" 个执行步骤":"")+
                "\n"+issues(g),14,MUTED));
            body.addView(taskLine("手机操作",18,PEACH));
            body.addView(taskLine(mobileScore(mobile),15,INK));
            body.addView(taskLine("近 30 天保留的最近 120 次手机执行，按任务合并。步数包括决策、等待和设备本地步骤。命中率只统计可追踪的导航步骤。",13,MUTED));
            JSONObject review=data.optJSONObject("review");
            if(review!=null)body.addView(taskLine("每日复盘   "+stamp(review.optLong("at")),14,MINT));
            JSONArray apps=mobile.optJSONArray("apps");
            for(int i=0;i<apps.length();i++){
                JSONObject a=apps.optJSONObject(i);
                String name=a.optString("app");
                body.addView(taskLine(name,17,INK));
                body.addView(taskLine(mobileScore(a),14,MUTED));
                if(!issues(a).isEmpty())body.addView(taskLine(issues(a),14,PEACH));
                JSONArray notes=review==null?null:review.optJSONArray("apps");
                if(notes!=null)for(int j=0;j<notes.length();j++){
                    JSONObject note=notes.optJSONObject(j);
                    if(name.equals(note.optString("app")))body.addView(taskLine(note.optString("note"),14,MINT));
                }
            }
            new AlertDialog.Builder(this).setTitle("执行表现 · 全部工作范围").setView(panel).setPositiveButton("完成",null).show();
        });
        link.setTextColor(MINT);link.setBackground(pill(PANEL,16));rows.addView(link,-1,dp(44));
    }
    void drawTasks(){
        rows.removeAllViews();
        JSONArray missing=board.optJSONArray("unavailable");
        if(missing!=null&&missing.length()>0){
            StringJoiner names=new StringJoiner("、");
            for(int i=0;i<missing.length();i++)names.add(missing.optString(i));
            rows.addView(taskLine(names+" 暂不可用，以下为部分记录",13,PEACH));
        }
        JSONObject list=board.optJSONObject("list");
        if(list==null)return;
        JSONArray items=list.optJSONArray("items");
        LinearLayout areas=box(false);
        areas.setPadding(0,dp(3),0,dp(3));
        for(int i=0;i<scopes.length;i++){
            final String key=scopes[i];
            TextView chip=button(scopeLabels[i],13,"工作范围 "+scopeLabels[i],()->{
                workspace=key;limit=25;scroll.scrollTo(0,0);drawTasks();
            });
            boolean selected=workspace.equals(key);
            chip.setSelected(selected);chip.setTextColor(selected?BG:MUTED);
            if(selected)chip.setBackground(pill(PEACH,20));
            areas.addView(chip,fill());
        }
        rows.addView(areas,-1,dp(42));
        if(workspace.isEmpty()&&board.has("insights"))insights(board.optJSONObject("insights"));
        int[] totals=new int[groups.length];
        List<JSONObject> visible=new ArrayList<>();
        for(int i=0;i<items.length();i++){
            JSONObject x=items.optJSONObject(i);
            if(x==null||!workspace.isEmpty()&&!scopes(x).contains(workspace))continue;
            int idx=Arrays.asList(groups).indexOf(x.optString("group"));
            if(idx<1)idx=4;
            totals[0]++;totals[idx]++;
            if(filter==0||idx==filter)visible.add(x);
        }
        TextView statusMenu=button((filter==0?"全部状态":labels[filter])+"   ·   "+visible.size()+" 项",14,"按状态筛选",()->{
            String[] choices=new String[groups.length];
            for(int i=0;i<groups.length;i++)choices[i]=labels[i]+"   "+totals[i];
            new AlertDialog.Builder(this).setTitle("任务状态").setSingleChoiceItems(choices,filter,(dialog,which)->{
                dialog.dismiss();filter=which;limit=25;scroll.scrollTo(0,0);drawTasks();
            }).show();
        });
        statusMenu.setGravity(Gravity.CENTER_VERTICAL|Gravity.START);statusMenu.setTextColor(MUTED);
        statusMenu.setCompoundDrawables(ui.icon(R.drawable.ui_filter,17,MUTED),null,ui.icon(R.drawable.ui_fold,18,MUTED),null);
        statusMenu.setCompoundDrawablePadding(dp(7));statusMenu.setPadding(dp(4),0,dp(5),0);
        rows.addView(statusMenu,-1,dp(49));
        visible.sort(Comparator.comparingInt(item->
            "running".equals(item.optString("group"))&&"plan".equals(item.optString("tool"))?0:1));
        int seen=0;
        for(JSONObject x:visible){
            String group=x.optString("group"),id=x.optString("id");
            if(++seen>limit){
                rows.addView(button("查看更多",15,"查看更多",()->{limit+=25;drawTasks();}),-1,dp(46));break;
            }
            int idx=Arrays.asList(groups).indexOf(group);
            if(idx<1)idx=4;
            String note=taskState(x.optString("state"));
            String status=note.isEmpty()?labels[idx]:note;
            String name=x.optString("title",x.optString("app",x.optString("tool","会话")));
            ui.tile(x,idx,status,name);
        }
        if(seen==0)rows.addView(text("暂无符合条件的记录",15,MUTED),-1,dp(110));
    }
    String stamp(long at){
        return at>0?DateTimeFormatter.ofPattern("MM-dd HH:mm:ss").format(Instant.ofEpochMilli(at).atZone(ZONE)):"";
    }
    void section(String heading,String content){
        if(content.isEmpty())return;
        LinearLayout tile=box(true);tile.setBackground(pill(PANEL,18));
        tile.setPadding(dp(16),dp(10),dp(16),dp(12));
        tile.addView(taskLine(Markdown.plain(heading),13,PEACH));
        TextView body=rich(content,15);body.setLineSpacing(dp(3),1);
        tile.addView(body);
        LinearLayout.LayoutParams lp=new LinearLayout.LayoutParams(-1,-2);lp.bottomMargin=dp(10);rows.addView(tile,lp);
    }
    JSONObject detailData;
    void detail(JSONObject data)throws JSONException{
        JSONObject task=data.getJSONObject("task");
        if(!detailId.equals(task.getString("id")))throw new JSONException("task mismatch");

        revision=data.getString("revision");
        JSONArray actions=data.getJSONArray("actions");
        available.clear();
        for(int i=0;i<actions.length();i++)available.add(actions.getString(i));
        if(voice==null)voiceState(false);
        JSONObject stream=data.optJSONObject("stream");
        String group=task.getString("group");
        if((stream!=null||group.equals("running")||"syncing".equals(task.optString("mirror"))))handler.postDelayed(poll,stream==null?3000:1600);
        String note=taskState(task.optString("state"));
        count.setText((note.isEmpty()?labels[Arrays.asList(groups).indexOf(group)]:note)+"    ·    "+scopeName(task)+ "");
        if(last.equals(data.toString()))return;
        last=data.toString();detailData=data;
        title.setSingleLine(true);title.setEllipsize(android.text.TextUtils.TruncateAt.END);
        title.setText(Markdown.plain(task.optString("title","任务详情")));
        title.setOnClickListener(v->showInfo());
        today.setText("");
        today.setCompoundDrawables(null,null,ui.icon(R.drawable.ui_info,22,INK),null);today.setTextSize(21);today.setContentDescription("任务信息");
        today.setVisibility(View.VISIBLE);today.setOnClickListener(v->showInfo());
        timeline.update(data);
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
        scroll.setBackgroundColor(BG);scroll.setPadding(dp(14),dp(12),dp(14),dp(8));
        AlertDialog dialog=new AlertDialog.Builder(this,android.R.style.Theme_Material_Dialog_Alert)
            .setView(scroll).setPositiveButton("完成",null).create();
        if(available.contains("pause"))dialog.setButton(AlertDialog.BUTTON_NEGATIVE,"暂停",(d,i)->submit("pause"));
        if(available.contains("redirect")&&!input.getText().toString().trim().isEmpty())
            dialog.setButton(AlertDialog.BUTTON_NEUTRAL,"打断并发送",(d,i)->submit("redirect"));
        dialog.getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        dialog.setOnDismissListener(d->{if(scroll.getParent() instanceof ViewGroup)((ViewGroup)scroll.getParent()).removeView(scroll);});
        dialog.show();
    }
    void load(boolean background){if(!submitting)request(background,null);}
    void request(boolean background,JSONObject edit){
        handler.removeCallbacks(poll);
        if(pending!=null)pending.cancel();
        if(!background){count.setVisibility(View.VISIBLE);count.setText(edit!=null?"localSearch".equals(edit.optString("action"))?"本地检索中…":(detailId!=null?"正在提交…":"正在保存…"):tab==0?"正在读取 "+day:"正在读取…");}
        String url=Endpoint.URL.replace("ws://","http://").replace("/call",tab==0?"/history?day="+day:tab==4?(detailId==null?"/tasks":"/tasks?id="+android.net.Uri.encode(detailId)):"/life");

        Request.Builder builder=new Request.Builder().url(url).header("X-Companion-Client","android").header("X-Companion-History",clientKey());
        if(edit!=null)builder.post(RequestBody.create(MediaType.parse("application/json"),edit.toString()));
        Request req=builder.build();
        pending=Call.client.newBuilder().readTimeout(25,java.util.concurrent.TimeUnit.SECONDS).followRedirects(false).build().newCall(req);
        pending.enqueue(new Callback(){
            public void onFailure(okhttp3.Call call,java.io.IOException e){error(call,"请检查 Tailscale 和 Mac，点此重试");}
            public void onResponse(okhttp3.Call call,Response response){
                try(Response r=response){
                    if(!r.isSuccessful()){error(call,r.code()==404?"该任务已不在当前记录中":r.code()==409?(detailId!=null?"任务有新进展，点此刷新":"记忆已变化，点此刷新"):r.code()==422?"请检查内容，点此刷新":r.code()==403?"手机配对不匹配":"连接失败，点此重试");return;}
                    JSONObject data=new JSONObject(r.body().string());
                    handler.post(()->{
                        if(call!=pending)return;
                        try{
                            if(tab==0)display(data,background);
                            else if(detailId!=null){
                                releaseInput();
                                detail(data);
                                if(edit!=null&&!Arrays.asList("pause","resume").contains(edit.optString("action"))){
                                    input.setText("");
                                    timeline.bottom();
                                }
                            }else if(tab==4)tasks(data);else life(data);
                        }catch(Exception e){error(call,"读取失败，点此重试");}
                    });
                }catch(Exception e){onFailure(call,null);}
            }
        });
    }
    void error(okhttp3.Call c,String reason){handler.post(()->{if(c==pending){releaseInput();count.setVisibility(View.VISIBLE);count.setText(reason);if(detailId!=null)handler.postDelayed(poll,4500);}});}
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
            TextView bubble=text("",16,me?0xff2a1b22:INK);Markdown.bind(bubble,m.getString("text"));
            bubble.setGravity(Gravity.START);bubble.setLineSpacing(dp(3),1);
            bubble.setBackground(pill(me?0xffffcfb1:PANEL,17));
            bubble.setPadding(dp(15),dp(11),dp(15),dp(11));
            entry.addView(bubble,-2,-2);rows.addView(entry,-1,-2);
        }
        if(follow)scroll.post(()->scroll.scrollTo(0,rows.getHeight()));
    }
}
