package org.example.companion;

import android.app.Activity;
import android.graphics.*;
import android.graphics.drawable.*;
import android.view.*;
import android.widget.*;
import java.util.*;
import java.time.*;
import java.time.format.DateTimeFormatter;
import org.json.*;
import static org.example.companion.Dawn.*;
import static org.example.companion.Sheet.*;

// Snapshot only. Never infer permission to execute from a presentation label.
final class StatusPanel {
    final Sheet s;
    final LinearLayout page,content;
    final ScrollView scroller;
    final TextView[] tabs=new TextView[4];
    final List<JSONObject> nodes=new ArrayList<>();
    final List<String> workers=new ArrayList<>(),checks=new ArrayList<>(),other=new ArrayList<>();
    final Map<String,String[]> usage=new LinkedHashMap<>();
    final List<String[]> services=new ArrayList<>();
    String backlog="",backup="",last="";
    boolean gateway;
    JSONObject phone,trend,triage,reliability,diagnostic,links;
    String focus="mac";
    boolean disconnected;
    boolean checking(){
        if(links!=null)for(Iterator<String> it=links.keys();it.hasNext();){
            JSONObject d=links.optJSONObject(it.next());
            JSONObject probe=d==null?null:d.optJSONObject("probe");
            if(probe!=null&&probe.optBoolean("running"))return true;
        }
        return false;
    }
    void disconnected(){
        disconnected=true;
        s.subtitle("网关未连接 · 显示 "+clock(at)+" 的记录");
        int y=scroller.getScrollY();select(selectedTab);scroller.scrollTo(0,y);
    }
    int online,warnings;
    long at;
    int selectedTab;
    static String clock(long time){
        return Instant.ofEpochMilli(time).atZone(ZoneId.of("Asia/Shanghai")).format(DateTimeFormatter.ofPattern("HH:mm:ss"));
    }
    static String device(String role){
        switch(role){
            case "mac":return "个人 Mac";
            case "macbook-pro":return "MacBook Pro";
            case "mac-mini":return "Mac mini";
            case "ubuntu":return "Ubuntu";
            default:return role;
        }
    }
    String status(JSONObject n){
        switch(n.optString("availability")){
            case "sleep":return "休眠中";
            case "locked":return "已锁屏";
            case "unreachable":return "暂时不可达";
            case "unlocked":return "已解锁";
        }
        if(!n.has("online")||n.isNull("online"))return "待检测";
        if(!n.optBoolean("online"))return "离线";
        if(n.optBoolean("screenLocked")&&at-n.optLong("screenAt")<45000)return "已锁屏";
        if("refreshing".equals(n.optString("sync")))return "同步中";
        if("retrying".equals(n.optString("sync")))return "目录重试中";
        if("stale".equals(n.optString("sync")))return "目录待刷新";
        return "在线";
    }
    String issues(JSONObject n){
        StringJoiner issues=new StringJoiner(" · ");
        if("retrying".equals(n.optString("sync"))||!n.optString("directoryIssue","").isEmpty())issues.add("目录同步异常");
        JSONArray unavailable=n.optJSONArray("unavailable");
        for(int i=0;unavailable!=null&&i<unavailable.length();i++)issues.add(unavailable.optString(i)+" 暂不可用");
        JSONObject engines=n.optJSONObject("engines");
        if(engines!=null)for(Iterator<String> it=engines.keys();it.hasNext();){
            String key=it.next();JSONObject obj=engines.optJSONObject(key);
            if(obj!=null&&!obj.optBoolean("ready")&&at-obj.optLong("checkedAt")<120000)issues.add(key+" 暂不可用");
        }
        return issues.toString();
    }
    // Older gateways supply diagnostics as labelled lines. Keep unknown fields accessible.
    void decode(JSONObject info){
        for(String line:info.optString("system").split("\n")){
            if(line.equals("Gateway 在线"))gateway=true;
            else if(line.startsWith("待整理对话 "))backlog=line.substring(6);
            else if(line.startsWith("上次整理 "))last=line.substring(5);
            else if(line.startsWith("加密快照 "))backup=line.substring(5);
            else if(line.contains(" · 在途 "))workers.add(line);
            else if(line.contains(" · 24h 平均输入 ")||line.contains(" · 今日请求 ")){
                int i=line.indexOf(" · ");
                usage.computeIfAbsent(line.substring(0,i),k->new String[2])[line.contains("24h")?0:1]=line.substring(i+3);
            }else if(line.matches("^(记忆检查|思考|阅读)(正常|失败).*")){
                checks.add(line);if(line.contains("失败"))warnings++;
            }else if(!line.isEmpty())other.add(line);
        }
        if(!gateway||backup.contains("超时")||other.contains("部分指标暂不可用"))warnings++;
        String health=info.optString("health").replace("近 24 小时最后记录与当前连接\n","");
        for(String part:health.split(" · ")){
            int split=part.lastIndexOf(' ');
            if(split<1)continue;
            String name=part.substring(0,split),state=part.substring(split+1);
            if(!state.matches("正常|无记录|异常|通过|重试中|待检测|在线|未连接|已执行|待核实|执行中|等待恢复"))continue;
            if(state.matches("异常|重试中|未连接|等待恢复"))warnings++;
            services.add(new String[]{name,state});
        }
    }
    StatusPanel(Activity a,JSONObject board,long time){
        s=new Sheet(a).setTitle("系统状态").full();
        page=s.box(true);content=s.box(true);
        LinearLayout nav=s.box(false);nav.setBackground(s.shape(0xfff2e5e5,16));
        int pad=s.dp(4);nav.setPadding(pad,pad,pad,pad);
        String[] names={"概览","跨端","用量","诊断"};
        for(int i=0;i<tabs.length;i++){
            int index=i;
            TextView t=tabs[i]=s.type(names[i],14,MUTED,true);t.setGravity(Gravity.CENTER);
            t.setMinHeight(s.dp(41));t.setOnClickListener(v->select(index));nav.addView(t,s.flex());
        }
        page.addView(nav,-1,-2);s.gap(page,14);
        scroller=new ScrollView(a);scroller.setVerticalScrollBarEnabled(false);
        scroller.addView(content);page.addView(scroller,new LinearLayout.LayoutParams(-1,0,1));
        update(board,time);
    }
    void update(JSONObject board,long time){
        at=time;disconnected=false;
        s.subtitle("更新于 "+clock(at)+"  ·  北京时间");
        nodes.clear();workers.clear();checks.clear();usage.clear();other.clear();services.clear();
        online=warnings=0;gateway=false;backlog=backup=last="";
        JSONObject info=board.optJSONObject("insights");
        diagnostic=info==null?null:info.optJSONObject("diagnostics");
        links=diagnostic==null?null:diagnostic.optJSONObject("links");
        if(diagnostic!=null)at=diagnostic.optLong("at",time);
        reliability=info==null?null:info.optJSONObject("reliability");
        phone=info==null?null:info.optJSONObject("phone");
        trend=info==null?null:info.optJSONObject("trend");
        triage=info==null?null:info.optJSONObject("triage");
        if(phone!=null&&(!phone.optBoolean("online")||(!phone.optBoolean("display")&&!"sleeping".equals(phone.optString("displayState")))||!phone.optBoolean("actions")))warnings++;
        if(info!=null)decode(info);
        JSONArray array=board.optJSONArray("nodes");
        for(int i=0;array!=null&&i<array.length();i++){
            JSONObject n=array.optJSONObject(i);
            if(n==null)continue;
            nodes.add(n);
            if(n.optBoolean("online"))online++;
            if(!n.optBoolean("online",true)||!issues(n).isEmpty())warnings++;
        }
        int y=scroller.getScrollY();
        select(selectedTab);
        if(y>0)scroller.scrollTo(0,y);
    }
    void select(int selected){
        selectedTab=selected;
        for(int i=0;i<tabs.length;i++){
            tabs[i].setSelected(i==selected);
            tabs[i].setTextColor(i==selected?ACCENT:MUTED);
            tabs[i].setBackground(s.touch(i==selected?WHITE:0,13));
        }
        content.removeAllViews();
        if(disconnected){
            row(s,s.card(content),"网关未连接","仅显示上次同步数据，恢复后自动更新","离线",AMBER);
            s.gap(content,12);
        }
        if(selected==0)overview();else if(selected==1)connections();else if(selected==2)models();else diagnostics();
        s.gap(content,8);scroller.scrollTo(0,0);
    }
    void show(){s.setView(page).show();}
    static LinearLayout row(Sheet s,LinearLayout parent,String name,String note,String state,int color){
        if(parent.getChildCount()>0)s.line(parent,16);
        LinearLayout row=s.box(false);
        row.setPadding(s.dp(15),s.dp(12),s.dp(15),s.dp(12));row.setMinimumHeight(s.dp(53));
        LinearLayout text=s.box(true);text.addView(s.type(name,15,INK,true));
        if(!note.isEmpty()){s.gap(text,4);text.addView(s.type(note,12,MUTED,false));}
        row.addView(text,s.flex());s.gap(row,8);
        if(!state.isEmpty())row.addView(s.chip(state,color));
        parent.addView(row,-1,-2);return row;
    }
    boolean attention(JSONObject obj){
        return obj!=null&&("offline".equals(obj.optString("state"))||obj.optInt("stalled")>0||obj.optInt("receiptFailures")>0||obj.optInt("drift")>0||
            obj.has("admissions")&&obj.optLong("oldest")>0&&System.currentTimeMillis()-obj.optLong("oldest")>30000);
    }
    void serviceCard(){
        s.section(content,"核心服务");
        LinearLayout group=s.card(content);
        for(String key:new String[]{"conversation","execution","devices","memory"}){
            JSONObject x=diagnostic.optJSONObject(key);if(x==null)continue;
            boolean chat=key.equals("conversation"),devices=key.equals("devices"),tasks=key.equals("execution"),live="online".equals(x.optString("state"));
            String note=chat?"文字与语音入口":devices?"在线设备 "+x.optInt("online")+" · 远端任务 "+x.optInt("jobs"):tasks?"手机页面 "+x.optInt("pages")+" · 待处理 "+x.optInt("pending"):"待整理 "+x.optInt("count")+" · 连续失败 "+x.optInt("failures");
            if(!tasks&&x.optLong("oldest")>0)note+=" · 最早 "+age(x.optLong("oldest"));
            if(tasks&&x.optInt("receiptFailures")>0)note+=" · 回执异常 "+x.optInt("receiptFailures");
            if(tasks&&x.optInt("admissions")>0)note+=" · 待同步 "+x.optInt("admissions")+(x.optLong("oldest")>0?" · "+age(x.optLong("oldest")):"");
            if(tasks&&x.optInt("drift")>0)note+=" · 状态不一致 "+x.optInt("drift");
            if(tasks&&x.optInt("waitingForEntry")>0)note+=" · 待领取 "+x.optInt("waitingForEntry");
            if(tasks&&x.optInt("waitingForReceipt")>0)note+=" · 待回执 "+x.optInt("waitingForReceipt");
            if(tasks&&x.optInt("drift")==0&&x.optLong("auditedAt")>0)note+="\n账本已核对 · "+age(x.optLong("auditedAt"));
            if(devices&&x.optJSONObject("android")!=null){
                JSONObject androidLink=x.optJSONObject("android");
                String link=androidLink.optString("state");
                note+=" · 手机"+("offline".equals(link)?"离线":"unknown".equals(link)?"待确认":"已连接");
                if(androidLink.optInt("backlog")>0)note+=" · 手机待补交 "+androidLink.optInt("backlog");
                if(androidLink.has("execution"))note+="\n"+(androidLink.optBoolean("execution")?"执行通道已连接":"等待执行服务连接")+" · 待确认 "+androidLink.optInt("unconfirmed")+" · 重连 "+androidLink.optInt("reconnects");
            }
            if(tasks&&x.optJSONObject("phone")!=null){
                int gaps=x.optJSONObject("phone").optInt("unmatched");
                if(gaps>0)note+="\n近期未匹配回执 "+gaps+" 条 · 请核对任务记录";
            }
            if(devices&&x.optInt("observerErrors")>0)note+=" · 回执检查异常 "+x.optInt("observerErrors");
            JSONObject rpc=x.optJSONObject("rpc");
            if(rpc!=null&&rpc.optInt("calls")>0){
                note+="\n近期调用 "+rpc.optInt("calls")+" 次 · P95 "+rpc.optInt("p95")+" ms";
                if(rpc.optInt("failed")>0)note+=" · 失败 "+rpc.optInt("failed");
            }
            if(x.optInt("stalled")>0)note+=" · 整理停滞";
            boolean warn=attention(x)||(devices&&x.optJSONObject("android")!=null&&!x.optJSONObject("android").optBoolean("execution",true));
            row(s,group,chat?"主对话":devices?"设备连接":tasks?"任务执行":"长期记忆",live?note:"等待服务状态更新",
                live?warn?"需关注":"在线":warn?"离线":"待检测",warn?AMBER:live?GREEN:MUTED);
        }
    }
    String layer(String key){
        switch(key){
            case "pulse":return "心跳";
            case "ssh":return "SSH 连接";
            case "directory":return "会话目录";
            case "observe":return "会话读取";
            case "lockedRead":return "锁屏读取";
            case "lockedWrite":return "锁屏投递";
            case "watch":return "实时监听";
            case "delivery":return "消息投递";
            case "route":return "连接路径";
            case "fallback":return "读取重试";
            default:return key;
        }
    }
    String outcome(String value){
        switch(value){
            case "ok":return "成功";
            case "timeout":case "worker-timeout":return "超时";
            case "offline":case "ssh":return "未连接";
            case "transport":case "worker-exit":return "中断";
            case "direct":return "主路径";
            case "alternate":return "备用路径";
            case "reconnected":return "已恢复";
            case "service":return "服务离线";
            case "busy":return "繁忙";
            case "rejected":return "未发送";
            case "missing":return "未找到";
            case "unknown":return "待核实";
            case "index":case "open":return "索引异常";
            case "codex":case "claude":case "herdr":return value+" 异常";
            default:return "异常";
        }
    }
    String age(long time){
        if(time<=0)return "暂无记录";
        long sec=Math.max(0,at-time)/1000;
        return sec<60?sec+" 秒前":sec<3600?sec/60+" 分钟前":sec/3600+" 小时前";
    }
    void connections(){
        LinearLayout nav=s.box(false);
        JSONObject selected=null;
        for(JSONObject n:nodes){
            String role=n.optString("role");
            if(links!=null&&!links.has(role))continue;
            boolean active=focus.equals(role);
            if(active)selected=n;
            TextView t=s.type(device(role),14,active?ACCENT:MUTED,true);
            t.setGravity(Gravity.CENTER);t.setMinHeight(s.dp(42));t.setBackground(s.touch(active?WHITE:0,13));
            t.setOnClickListener(v->{focus=role;select(1);});nav.addView(t,s.flex());
        }
        content.addView(nav);s.gap(content,10);
        JSONObject d=links==null?null:links.optJSONObject(focus);
        if(selected==null||d==null){
            boolean lost=diagnostic!=null&&diagnostic.optBoolean("disconnected");
            row(s,s.card(content),lost?"执行服务未响应":"暂无连接诊断","等待网关同步设备状态","",lost?AMBER:MUTED);return;
        }
        JSONObject probe=d.optJSONObject("probe"),pulse=d.optJSONObject("pulse"),layers=d.optJSONObject("layers");
        boolean running=probe!=null&&probe.optBoolean("running");
        LinearLayout group=s.card(content);
        String state=status(selected),note=issues(selected);
        if("已锁屏".equals(state))note="若 Codex 拒绝发送，请解锁后手动重试。";
        else if("离线".equals(state))note="请检查设备是否唤醒、网络是否可用。";
        else if(note.isEmpty())note="目录 "+selected.optInt("indexed")+" 条 · "+age(selected.optLong("lastSync"));
        if(d.optLong("retryAt")>at)note+=" · "+((d.optLong("retryAt")-at+999)/1000)+" 秒后可重试";
        row(s,group,device(focus),note,state,"在线".equals(state)&&issues(selected).isEmpty()?GREEN:AMBER);
        JSONObject cap=selected.optJSONObject("capabilities");
        if(cap!=null&&cap.has("read")){
            String read=cap.optString("read");
            String result="verified".equals(read)?"读取成功":"failed".equals(read)?"读取失败":
                "cached".equals(read)?"仅缓存":"offline".equals(read)?"不可达":"待核实";
            row(s,group,"最近一次会话读取",cap.has("readAt")?age(cap.optLong("readAt"))+" · 仅代表该次读取":"打开具体会话时核实读写能力",
                result,"verified".equals(read)?GREEN:"failed".equals(read)?AMBER:MUTED);
        }
        JSONObject agent=selected.optJSONObject("agent");
        if(agent!=null){
            boolean connected=cap!=null?cap.optBoolean("agent"):agent.optBoolean("ready")&&at-agent.optLong("last")<35000;
            row(s,group,"Mac Agent","本次连接累计请求 "+agent.optInt("requests")+" · 重连 "+agent.optInt("reconnects"),
                connected?(agent.optBoolean("checking")?"正在核验":"长连接可用"):"长连接断开",connected?GREEN:AMBER);
            JSONObject maintenance=agent.optJSONObject("maintenance");
            if(connected&&maintenance!=null&&Math.abs(at-maintenance.optLong("checkedAt"))<180000){
                String repairState=maintenance.optString("state");
                boolean offline="offline".equals(repairState);
                row(s,group,"独立屏维护",offline?"如需重建，请接入 USB 或开启无线调试":"仅用于独立屏修复",
                    offline?"调试已断开":"healthy".equals(repairState)?"可用":"检查中",offline?AMBER:MUTED);
            }
            TaskLocal cache=((History)s.a).local;
            long reads=cache.hits()+cache.misses();
            row(s,group,"手机缓存","本机累计读取 "+reads+" 次",reads==0?"无样本":"命中 "+cache.hits()+" 次",MUTED);
            row(s,group,"连接探测","超时 "+agent.optInt("failures")+" 次 · 最近响应 "+age(agent.optLong("last")),
                agent.has("recoveredMs")?"恢复 "+elapsed(agent.optLong("recoveredMs")):"暂无恢复记录",MUTED);
            JSONObject codex=agent.optJSONObject("codex");
            if(codex!=null){
                boolean supported=connected&&codex.optBoolean("queue");
                row(s,group,"Codex 排队接口","CLI "+codex.optString("cli","未知")+" · 桌面 "+codex.optString("desktop","未知"),
                    supported?"版本已验证":codex.optBoolean("checking")?"兼容性验证中":"暂不可用",supported?GREEN:AMBER);
            }
            JSONObject usage=agent.optJSONObject("usage");
            if(usage!=null){
                row(s,group,"Agent 主进程","本次运行 "+usage.optLong("uptime")/60+" 分钟 · 探测 "+usage.optLong("probes")+" 次",
                    "CPU "+elapsed(usage.optLong("cpuMs")),MUTED);
                if(usage.optLong("peakKiB")>0)row(s,group,"会话读写资源","累计 CPU "+elapsed(usage.optLong("workerCpuMs")),
                    "峰值 "+usage.optLong("peakKiB")/1024+" MiB",MUTED);
                row(s,group,"会话工作进程","已启动 "+usage.optLong("workers")+" 次，含实时监听",
                    "累计 "+elapsed(usage.optLong("workerMs")),MUTED);
            }
            JSONObject read=layers==null?null:layers.optJSONObject("observe");
            row(s,group,"会话正文",read==null?"等待实际读取":age(read.optLong("at")),
                read==null?"无样本":"ok".equals(read.optString("result"))?"上次成功":"上次失败",read==null?MUTED:"ok".equals(read.optString("result"))?GREEN:AMBER);
        }
        if(d.optBoolean("expectsPulse")){
            boolean live=pulse!=null&&pulse.optBoolean("live");
            row(s,group,"Mac 心跳",pulse==null?"等待上报":age(pulse.optLong("at"))+" · 有效期 "+pulse.optInt("ttl")+" 秒",live?"正常":"待确认",live?GREEN:AMBER);
        }
        JSONObject engines=selected.optJSONObject("engines");
        if(engines!=null)for(Iterator<String> it=engines.keys();it.hasNext();){
            String key=it.next();JSONObject x=engines.optJSONObject(key);if(x==null)continue;
            boolean ready=x.optBoolean("ready");
            row(s,group,key+" 命令",age(x.optLong("checkedAt")),ready?"上次可用":"上次失败",ready?MUTED:AMBER);
        }
        if(probe!=null&&!running)row(s,group,"上次复检",age(probe.optLong("ended")),probe.optBoolean("ok")?"通过":"未通过",probe.optBoolean("ok")?GREEN:AMBER);
        boolean wait=probe!=null&&at-probe.optLong("started")<10000;
        TextView button=s.type(running?"正在检测…":wait?"稍后可复检":"重新检测",15,ACCENT,true);
        button.setGravity(Gravity.CENTER);button.setMinHeight(s.dp(48));button.setBackground(s.touch(WHITE,12));
        button.setEnabled(!disconnected&&!running&&!wait);if(!button.isEnabled())button.setAlpha(.55f);
        button.setOnClickListener(v->{v.setEnabled(false);button.setText("正在检测…");((History)s.a).probeLink(focus);});
        s.line(group,16);group.addView(button,-1,-2);s.gap(content,8);
        content.addView(s.type("仅检查 SSH、命令和目录，不打开聊天或发送消息。",12,MUTED,false));
        s.section(content,"最近 24 个小时段  ·  成功次数");
        JSONObject totals=d.optJSONObject("totals");
        group=s.card(content);
        for(String key:new String[]{"route","ssh","directory","observe","watch","delivery","lockedRead","lockedWrite"}){
            if(key.startsWith("locked")&&agent==null)continue;
            JSONObject x=layers==null?null:layers.optJSONObject(key);
            JSONObject total=totals==null?null:totals.optJSONObject(key);
            if(x==null){
                row(s,group,layer(key),"",total==null?"无样本":total.optInt("ok")+"/"+total.optInt("n"),MUTED);continue;
            }
            String detail=age(x.optLong("at")),result=x.optString("result");
            boolean route="route".equals(key);
            if(!route){
                JSONObject count=total==null?x:total;
                detail+=" · "+("delivery".equals(key)?"受理 ":"成功 ")+count.optInt("ok")+"/"+count.optInt("n");
                if(x.has("p95")&&!"watch".equals(key))detail+=" · 采样 P95 "+elapsed(x.optLong("p95"));
            }
            row(s,group,layer(key),detail,"delivery".equals(key)&&"ok".equals(result)?"已受理":outcome(result),route?MUTED:"ok".equals(result)?GREEN:AMBER);
        }
        JSONArray events=d.optJSONArray("events");
        if(events==null||events.length()==0)return;
        s.section(content,"异常与恢复  ·  最近 "+events.length()+" 条");
        group=s.card(content);
        for(int i=0;i<events.length();i++){
            JSONObject x=events.optJSONObject(i);if(x==null)continue;
            String result=x.optString("outcome"),key=x.optString("kind");
            boolean recovered="reconnected".equals(result);
            row(s,group,layer(key),clock(x.optLong("at"))+(recovered?" · 中断 "+elapsed(x.optLong("ms")):""),
                outcome(result),recovered?GREEN:"route".equals(key)?MUTED:AMBER);
        }
    }
    void performance(){
        JSONObject memory=diagnostic.optJSONObject("memory");
        if(memory!=null){
            JSONObject counts=memory.optJSONObject("checks"),hits=memory.optJSONObject("recall");
            if(counts!=null||hits!=null){
                s.section(content,"记忆检查");
                LinearLayout card=s.card(content);
                if(counts!=null)row(s,card,"有效记录","相同文本 "+counts.optInt("repeated")+" · 空内容 "+counts.optInt("empty"),counts.optInt("distinct")+" 条不同文本",MUTED);
                JSONObject classes=counts==null?null:counts.optJSONObject("classes");
                if(classes!=null)row(s,card,"记忆来源","手动 "+classes.optInt("manual")+" · 关怀 "+classes.optInt("care")+" · 整理 "+classes.optInt("learned"),
                    "过期 "+classes.optInt("outdated"),MUTED);
                if(hits!=null&&hits.optInt("priorityMatches")>0)row(s,card,"重要记忆入选","匹配关键词的手动或收藏记录",
                    hits.optInt("priorityShown")+" / "+hits.optInt("priorityMatches"),MUTED);
                if(memory.optInt("misses")>0)row(s,card,"记忆检索降级","本次启动以来 · 超时或不可用",memory.optInt("misses")+" 次",AMBER);
                if(counts!=null&&counts.has("reappeared"))row(s,card,"纠正前的文本再次出现","仅统计相同文本 · 收藏 "+counts.optInt("pinned"),counts.optInt("reappeared")+" 条",counts.optInt("reappeared")>0?AMBER:MUTED);
                if(hits!=null&&hits.optInt("queries")>0&&hits.has("characters"))
                    row(s,card,"每次召回","平均 "+hits.optLong("returned")/hits.optInt("queries")+" 条 · 序列化字符数",
                        hits.optLong("characters")/hits.optInt("queries")+" 字符",MUTED);
                if(hits!=null&&hits.has("keywordHits")&&hits.optInt("queries")>0)
                    row(s,card,"召回结果命中关键词","本次启动 · 重复入选 "+hits.optInt("repeatSelections")+" 条",hits.optInt("keywordHits")+" / "+hits.optInt("queries"),MUTED);
                if(hits!=null)row(s,card,"关键词匹配","本次服务启动以来",hits.optInt("queries")>0?hits.optInt("matched")+" / "+hits.optInt("queries"):"暂无样本",MUTED);
            }
        }
        JSONObject p=diagnostic.optJSONObject("deliveryProgress");
        if(p!=null){
            s.section(content,"跨端消息 · 当前保留记录");
            LinearLayout stages=s.card(content);
            row(s,stages,"待核验",p.optLong("oldest")>0?"最早 "+age(p.optLong("oldest")):"",p.optInt("unknown")+" 条",p.optInt("unknown")>0?AMBER:MUTED);
            if(p.optInt("total")>0&&p.has("consumed")){
                row(s,stages,"原会话已取用","拒绝 "+p.optInt("refused")+" · 待确认 "+p.optInt("unconfirmed"),p.optInt("consumed")+" / "+p.optInt("total"),MUTED);
                row(s,stages,"执行轮次","失败 "+p.optInt("failed")+" · 中断 "+p.optInt("interrupted"),"已结束 "+p.optInt("completed"),MUTED);
            }
            if(p.has("ackP95"))row(s,stages,"网关到回执 · P95","近 24 小时 · "+p.optInt("ackSamples")+" 条",elapsed(p.optLong("ackP95")),MUTED);
            if(p.has("echoP95"))row(s,stages,"网关到回显 · P95","近 24 小时 · "+p.optInt("echoSamples")+" 条",elapsed(p.optLong("echoP95")),MUTED);
            row(s,stages,"等待取用",p.has("oldestQueued")?"最早 "+age(p.optLong("oldestQueued")):"",p.optInt("queued")+" 条",MUTED);
            if(p.optInt("queueAttempts")>0){
                row(s,stages,"原生队列 · 24 小时","取消 "+p.optInt("cancelled")+" 条 · 拒绝 "+p.optInt("rejected")+" 条","已取用 "+p.optInt("taken")+" / "+p.optInt("queueAttempts"),MUTED);
                if(p.optInt("noPhase")>0)row(s,stages,"已取用 · 阶段待核实","等待原会话事件",p.optInt("noPhase")+" 条",AMBER);
            }
            row(s,stages,"近 24 小时","锁屏 "+p.optInt("locked")+" 条 · 确认执行 "+p.optInt("started")+" 条",p.optInt("total")==0?"无样本":p.optInt("total")+" 条",MUTED);
        }
        stability();
        JSONArray days=diagnostic.optJSONArray("deliveries");
        if(days==null||days.length()==0)row(s,s.card(content),"消息投递","近 7 天无投递记录","无样本",MUTED);
        if(days!=null&&days.length()>0){
            s.section(content,"消息回显  ·  近 7 个 UTC 日");
            LinearLayout group=s.card(content);
            for(int i=0;i<days.length();i++){
                JSONObject day=days.optJSONObject(i);if(day==null)continue;
                String detail="排队 "+day.optInt("queued")+" · 待回显 "+day.optInt("sent")+" · 拒绝 "+day.optInt("rejected")+" · 待核实 "+day.optInt("unknown");
                if(day.has("p95"))detail+=" · 回显 P95 "+elapsed(day.optLong("p95"));
                row(s,group,day.optString("day"),detail,"已回显 "+day.optInt("consumed")+"/"+day.optInt("total"),day.optInt("unknown")>0?AMBER:MUTED);
            }
        }
        JSONObject latency=diagnostic.optJSONObject("latency");
        if(latency!=null&&latency.length()>0){
            s.section(content,"响应耗时  ·  24 小时内采样");
            LinearLayout group=s.card(content);
            for(String[] item:new String[][]{{"taskBoardReady","任务列表"},{"taskDetailReady","任务详情"},{"taskSubmission","任务提交"},{"sessionEcho","网关观察到回显"},{"phoneEcho","手机看到回显"},{"phoneReply","手机文字请求"},{"first","语音首包"},{"answer","对话响应"},{"audible","语音起播"},{"lookup","检索"}}){
                JSONObject x=latency.optJSONObject(item[0]);if(x==null)continue;
                row(s,group,item[1],"中位数 "+elapsed(x.optLong("p50"))+" · "+x.optInt("n")+" 次","P95 "+elapsed(x.optLong("p95")),MUTED);
            }
        }
        s.section(content,"网关运行情况");
        LinearLayout group=s.card(content);
        JSONObject chat=diagnostic.optJSONObject("chatWindow"),goals=diagnostic.optJSONObject("goals");
        if(chat!=null)row(s,group,"文字主对话","近 24 小时成功 "+chat.optInt("ok")+" / "+chat.optInt("total"),
            chat.has("p95")?"P95 "+elapsed(chat.optLong("p95")):chat.optInt("total")==0?"无样本":"暂无成功",MUTED);
        if(goals!=null)row(s,group,"近 24 小时用户目标","部分完成 "+goals.optInt("partial")+" · 待核实 "+goals.optInt("unverified")+" · 失败 "+goals.optInt("failed"),
            "完成 "+goals.optInt("completed")+" / "+goals.optInt("total"),MUTED);
        JSONObject db=diagnostic.optJSONObject("storage"),loop=diagnostic.optJSONObject("loop");
        if(db!=null&&db.has("databaseBytes"))row(s,group,"数据存储","WAL "+db.optLong("walBytes")/1024+" KB · 锁等待 P95 "+elapsed(db.optLong("waitP95")),
            db.optLong("databaseBytes")/1048576+" MB",MUTED);
        if(loop!=null)row(s,group,"事件循环 · 5 秒","最大延迟 "+elapsed(loop.optLong("max")),"P95 "+elapsed(loop.optLong("p95")),MUTED);
        if(db!=null&&db.has("waitP95"))row(s,group,"存储锁等待","后台维护延后 "+db.optLong("delayed")+" 次",db.optInt("samples")==0?"无样本":"P95 "+elapsed(db.optLong("waitP95")),MUTED);
        if(db!=null)row(s,group,"存储写入",db.optInt("samples")+" 次采样 · 忙 "+db.optInt("busy")+" · 遥测丢弃 "+db.optInt("dropped"),
            db.optInt("samples")==0?"无样本":"P95 "+elapsed(db.optLong("p95")),MUTED);
    }
    String ratio(JSONObject value,String numerator,String denominator){
        long total=value.optLong(denominator),ok=value.optLong(numerator);
        return total==0?"无样本":ok+"/"+total+" · "+String.format(Locale.ROOT,"%.1f%%",ok*100.0/total);
    }
    void stability(){
        JSONArray health=diagnostic.optJSONArray("stability"),outcomes=diagnostic.optJSONArray("outcomes"),phoneStats=diagnostic.optJSONArray("linkTrend");
        if(health==null)return;
        for(int i=0;i<health.length();i++){
            JSONObject period=health.optJSONObject(i),c=period.optJSONObject("counts");
            if(c==null)continue;
            s.section(content,"稳定性  ·  近 "+period.optInt("days")+" 个 UTC 日");
            LinearLayout group=s.card(content);
            JSONObject o=outcomes==null?null:outcomes.optJSONObject(i);
            if(o!=null){
                row(s,group,"文字对话成功","按实际请求统计",ratio(o.optJSONObject("chat"),"ok","total"),MUTED);
                row(s,group,"跨端投递已明确","回显、明确拒绝或取消",ratio(o.optJSONObject("delivery"),"settled","total"),MUTED);
            }
            row(s,group,"手机执行通道","仅统计实际采样 · 每 5 秒一次",ratio(c,"path","samples"),MUTED);
            row(s,group,"服务响应","执行 "+c.optInt("execution")+" · 设备 "+c.optInt("devices")+" · 记忆 "+c.optInt("memory"),c.optInt("samples")+" 次采样",MUTED);
            if(c.optInt("drift")+c.optInt("stalled")>0)row(s,group,"异常采样","账本不一致 "+c.optInt("drift")+" · 记忆停滞 "+c.optInt("stalled"),"需关注",AMBER);
            JSONObject echo=period.optJSONObject("times").optJSONObject("echo");
            if(echo!=null)row(s,group,"手机看到回显",echo.optInt("n")+" 次 · P95 上界",elapsed(echo.optLong("p95Upper")),MUTED);
            JSONObject mobile=phoneStats==null?null:phoneStats.optJSONObject(i);
            if(mobile==null)continue;
            JSONObject times=mobile.optJSONObject("times");
            for(String k:new String[]{"ack","reconnect","agent"}){
                JSONObject q=times.optJSONObject(k);
                if(q!=null)row(s,group,k.equals("ack")?"网关回执确认":k.equals("agent")?"Mac Agent 断线至重连":"手机断线至重连",q.optInt("n")+" 次 · P95 上界",q.isNull("p95Upper")?"超过一天":elapsed(q.optLong("p95Upper")),MUTED);
            }
        }
    }
    void overview(){
        JSONObject progress=diagnostic==null?null:diagnostic.optJSONObject("deliveryProgress");
        JSONObject goals=diagnostic==null?null:diagnostic.optJSONObject("goals");
        int unknown=progress==null?0:progress.optInt("unknown");
        int queued=progress==null?0:progress.optInt("queued");
        int unverified=goals==null?0:goals.optInt("unverified");
        boolean warn=warnings>0||unknown+unverified>0||disconnected||diagnostic!=null&&(attention(diagnostic.optJSONObject("devices"))||attention(diagnostic.optJSONObject("execution"))||attention(diagnostic.optJSONObject("memory")));
        int tone=warn?AMBER:GREEN;
        LinearLayout hero=s.box(false);
        GradientDrawable gradient=new GradientDrawable(GradientDrawable.Orientation.TL_BR,
            warn?new int[]{0xffffe8d2,0xfffff2e2}:new int[]{0xffd5f1e4,0xffedf8ed});
        gradient.setCornerRadius(s.dp(21));hero.setBackground(gradient);
        hero.setPadding(s.dp(18),s.dp(20),s.dp(16),s.dp(20));
        ImageView symbol=s.icon(warn?R.drawable.ui_info:R.drawable.ui_check,WHITE,43);
        symbol.setBackground(s.shape(tone,25));symbol.setPadding(s.dp(9),s.dp(9),s.dp(9),s.dp(9));
        hero.addView(symbol);s.gap(hero,13);
        LinearLayout label=s.box(true);
        label.addView(s.type(warn?"有事项需要留意":gateway?"网关在线":"网关待检测",19,tone,true));
        s.gap(label,5);
        label.addView(s.type((warn?(gateway?"网关在线":"网关待检测")+"  ·  ":"")+(nodes.isEmpty()?"暂无设备记录":online+" / "+nodes.size()+" 台设备在线"),13,tone,false));
        hero.addView(label,s.flex());content.addView(hero,-1,-2);
        if(disconnected){label.removeAllViews();label.addView(s.type("数据暂停更新",18,AMBER,true));}
        if(diagnostic!=null)serviceCard();
        if(unknown+queued+unverified>0){
            s.section(content,"消息与任务");
            LinearLayout pending=s.card(content);
            if(unknown>0)row(s,pending,"送达待核实","先核对原会话，避免重复发送",unknown+" 条",AMBER);
            if(queued>0)row(s,pending,"原生队列","等待执行器取用",queued+" 条",MUTED);
            if(unverified>0)row(s,pending,"目标待核实","近 24 小时",unverified+" 项",AMBER);
            pending.setOnClickListener(v->select(3));
        }
        for(String[] pair:services)if(warning(pair[1])){
            s.gap(content,8);
            LinearLayout problem=s.card(content);
            row(s,problem,pair[0],"查看诊断",pair[1],AMBER).setOnClickListener(v->select(3));
        }
        if(!nodes.isEmpty()){
            s.section(content,"执行设备");LinearLayout group=s.card(content);
            for(JSONObject n:nodes){
                String state=status(n),issue=issues(n);
                StringJoiner detail=new StringJoiner("  ·  ");
                if(!issue.isEmpty())detail.add(issue);
                if(n.has("indexed"))detail.add(n.optInt("indexed")+" 个会话");
                if(!n.optBoolean("online")&&n.optLong("lastSync")>0)detail.add(clock(n.optLong("lastSync"))+" 缓存");
                if(n.optInt("waiting")>0)detail.add(n.optInt("waiting")+" 项等待");
                int toneDevice=!issue.isEmpty()||state.equals("离线")?AMBER:state.equals("在线")?GREEN:MUTED;
                LinearLayout r=row(s,group,device(n.optString("role","设备")),detail.toString(),state,toneDevice);
                ImageView icon=s.icon(R.drawable.ui_computer,toneDevice,34);
                icon.setPadding(s.dp(7),s.dp(7),s.dp(7),s.dp(7));icon.setBackground(s.shape(toneDevice==GREEN?SAGE:toneDevice==AMBER?SAND:GREY,12));
                r.setOnClickListener(v->{focus=n.optString("role");select(1);});
                r.addView(icon,0);r.addView(new Space(s.a),1,new LinearLayout.LayoutParams(s.dp(11),1));
            }
        }
        if(phone!=null){
            s.section(content,"手机服务");
            LinearLayout mobile=s.card(content);
            boolean connected=phone.optBoolean("online");
            row(s,mobile,"任务通道",phone.has("at")?"上报于 "+clock(phone.optLong("at")):"",connected?"在线":"离线",connected?GREEN:AMBER);
            boolean fresh=connected&&phone.has("display");
            String state=phone.optString("displayState");
            boolean asleep="sleeping".equals(state),ready=phone.optBoolean("display");
            String reason=asleep?"宿主在线，屏幕暂不可用":"reboot".equals(state)?"手机重启过，请连接已授权的 Mac":
                "detached".equals(state)?"等待宿主重新连接":"missing".equals(state)?"等待重建独立屏":
                "unconfigured".equals(state)?"请连接已授权的 Mac 完成配置":"等待恢复";
            row(s,mobile,"独立屏",!fresh?"等待手机上报":ready?"":reason,!fresh?"待检测":ready?"已连接":asleep?"休眠":"未连接",!fresh||asleep?MUTED:ready?GREEN:AMBER);
            if(fresh&&phone.has("binder")){
                row(s,mobile,"独立屏宿主","仅检测已授权的显示器",phone.optBoolean("binder")?"已绑定":"未绑定",phone.optBoolean("binder")?GREEN:AMBER);
                row(s,mobile,"虚拟显示器","",phone.optBoolean("valid")?"有效":"待恢复",phone.optBoolean("valid")?GREEN:AMBER);
            }
            if(fresh)row(s,mobile,"手机操作","",phone.optBoolean("actions")?"可用":"未连接",phone.optBoolean("actions")?GREEN:AMBER);
        }
        s.section(content,"记忆与备份");
        LinearLayout mem=s.card(content);
        if(!backlog.isEmpty()){
            String[] pending=backlog.split(" · ",2);
            row(s,mem,"对话整理",pending.length>1?pending[1]:last.isEmpty()?"":"上次整理 "+last,
                pending[0].equals("0")?"无积压":pending[0]+" 条待整理",pending[0].equals("0")?GREEN:AMBER);
        }
        boolean late=backup.contains("超时");
        row(s,mem,"加密快照",backup.split(" · ")[0],backup.isEmpty()?"暂无记录":late?"已超时":"已备份",backup.isEmpty()?MUTED:late?AMBER:GREEN);
        for(String line:checks){
            boolean fail=line.contains("失败");
            String[] fields=line.split(fail?"失败":"正常",2);
            row(s,mem,fields[0],fields[1].replaceFirst("^ · ","").trim(),fail?"失败":"正常",fail?AMBER:GREEN);
        }
        if(warn){
            TextView link=s.type("查看详细诊断  ›",15,ACCENT,true);
            link.setGravity(Gravity.CENTER);link.setMinHeight(s.dp(48));link.setOnClickListener(v->select(3));content.addView(link);
        }
    }
    void metric(LinearLayout parent,String caption,String value){
        LinearLayout cell=s.box(true);
        cell.addView(s.type(value,18,INK,true));s.gap(cell,4);cell.addView(s.type(caption,12,MUTED,false));parent.addView(cell,s.flex());
    }
    void models(){
        if(usage.isEmpty())content.addView(s.type("暂时没有模型用量记录",15,MUTED,false));
        for(Map.Entry<String,String[]> entry:usage.entrySet()){
            LinearLayout card=s.card(content);
            card.setPadding(s.dp(17),s.dp(16),s.dp(17),s.dp(17));
            card.addView(s.type(entry.getKey(),17,INK,true));
            String[] stats=entry.getValue();
            if(stats[0]!=null){
                String[] x=stats[0].split(" · ");
                if(x.length==3){
                    String rate=x[1].replace("缓存 ","");
                    s.gap(card,14);LinearLayout metrics=s.box(false);
                    metric(metrics,"平均输入",x[0].replace("24h 平均输入 ",""));
                    metric(metrics,"缓存命中",rate);metric(metrics,"采样",x[2]);
                    card.addView(metrics);
                    if(rate.matches("[0-9]{1,3}%")){
                        s.gap(card,14);
                        FrameLayout track=new FrameLayout(s.a);track.setBackground(s.shape(SAGE,4));
                        View fill=new View(s.a);fill.setBackground(s.shape(GREEN,4));track.addView(fill,0,-1);
                        int percent=Math.min(100,Integer.parseInt(rate.replace("%","")));
                        track.addOnLayoutChangeListener((v,l,t,r,b,ol,ot,or,ob)->{
                            int width=(r-l)*percent/100;
                            if(fill.getLayoutParams().width!=width){fill.getLayoutParams().width=width;fill.requestLayout();}
                        });
                        card.addView(track,-1,s.dp(6));
                    }
                }else card.addView(s.type(stats[0],14,MUTED,false));
            }
            if(stats[1]!=null){s.gap(card,13);card.addView(s.type(stats[1],13,MUTED,false));}
            s.gap(content,12);
        }
        JSONArray days=trend==null?null:trend.optJSONArray("tokens");
        if(days!=null&&days.length()>0){
            s.section(content,"每日用量  ·  UTC");
            LinearLayout daily=s.card(content);
            Map<String,long[]> totals=new LinkedHashMap<>();
            for(int i=0;i<days.length();i++){
                JSONObject x=days.optJSONObject(i);
                if(x==null)continue;
                long[] v=totals.computeIfAbsent(x.optString("day"),k->new long[4]);
                v[0]+=x.optLong("input");v[1]+=x.optLong("output");v[2]+=x.optLong("known");v[3]+=x.optLong("cached");
            }
            int shown=0;
            for(Map.Entry<String,long[]> e:totals.entrySet()){
                if(++shown>7)break;
                long[] v=e.getValue();
                row(s,daily,e.getKey(),String.format(Locale.ROOT,"输入 %,d  ·  输出 %,d",v[0],v[1]),v[2]>0?"命中 "+Math.round(100.0*v[3]/v[2])+"%":"未知",MUTED);
            }
        }
        content.addView(s.type("输入和缓存统计近 24 小时的样本，输入单位为 token。请求和失败次数按 UTC 自然日统计。",13,MUTED,false));
    }
    void worker(LinearLayout card,boolean header,String... data){
        if(!header)s.line(card,14);
        LinearLayout row=s.box(false);row.setPadding(s.dp(12),s.dp(12),s.dp(12),s.dp(12));
        for(int i=0;i<data.length;i++){
            boolean issue=i==3&&!header&&!"0".equals(data[i]);
            TextView t=s.type(data[i],header?13:15,header?MUTED:issue?AMBER:INK,!header);
            t.setGravity(i==0?Gravity.START:Gravity.CENTER);
            row.addView(t,s.flex());
        }
        card.addView(row,-1,-2);
    }
    String elapsed(long ms){return ms<1000?ms+" ms":String.format(Locale.ROOT,"%.1f 秒",ms/1000.0);}
    void diagnostics(){
        if(diagnostic!=null)performance();
        if(reliability!=null){
            JSONObject counts=reliability.optJSONObject("counts");
            JSONObject pending=reliability.optJSONObject("recovery");
            s.section(content,"任务结果  ·  近 24 小时");
            LinearLayout outcomes=s.card(content);
            if(counts!=null){
                int done=counts.optInt("completed"),partial=counts.optInt("partial"),failed=counts.optInt("failed"),unknown=counts.optInt("unverified");
                int total=done+partial+failed+unknown;
                row(s,outcomes,"完成率","完成 "+done+" · 部分完成 "+partial+" · 失败 "+failed+" · 待核实 "+unknown,
                    total==0?"暂无样本":Math.round(100.0*done/total)+"%",MUTED);
            }
            if(pending!=null)row(s,outcomes,"恢复方式","只读重试 "+pending.optInt("read")+" · 接续 "+pending.optInt("attach")+" · 仅核对 "+pending.optInt("observe"),
                "手动 "+pending.optInt("manual"),MUTED);
        }
        if(triage!=null){
            s.section(content,"任务分布");
            LinearLayout group=s.card(content);
            row(s,group,"需跟进","历史异常 "+triage.optInt("archived")+" 项",triage.optInt("attention")+" 项",triage.optInt("attention")>0?AMBER:GREEN);
            row(s,group,"等待恢复","状态未知的外部会话 "+triage.optInt("unknown")+" 个",triage.optInt("recovering")+" 项",MUTED);
        }
        if(trend!=null){
            JSONArray counts=trend.optJSONArray("delivery");
            JSONObject voice=trend.optJSONObject("voice");
            s.section(content,"消息与语音  ·  近 24 小时");
            LinearLayout group=s.card(content);
            if(counts==null||counts.length()==0)row(s,group,"原会话直发","","暂无记录",MUTED);
            for(int i=0;counts!=null&&i<counts.length();i++){
                JSONObject x=counts.optJSONObject(i);
                if(x==null)continue;
                String status=x.optString("status");
                boolean echo="consumed".equals(status),sent="sent".equals(status);
                row(s,group,echo?"原会话已回显":"cancelled".equals(status)?"已取消排队":"queued".equals(status)?"等待原会话取用":sent?"已受理，待回显":"rejected".equals(status)?"明确未发送":"结果待核实",
                    echo&&!x.isNull("echoMs")?"平均回显 "+elapsed(x.optLong("echoMs")):!x.isNull("ackMs")?"平均回执 "+elapsed(x.optLong("ackMs")):"",
                    x.optInt("n")+" 条",echo?GREEN:sent?MUTED:AMBER);
            }
            if(trend.optInt("total")>0)row(s,group,"原会话回显率","包含未发送和待核实的消息",
                Math.round(100.0*trend.optInt("confirmed")/trend.optInt("total"))+"%",MUTED);
            JSONArray scopes=trend.optJSONArray("workspaces");
            if(scopes!=null&&scopes.length()>0){
                s.section(content,"工作区用量  ·  近 24 小时");
                LinearLayout usage=s.card(content);
                for(int i=0;i<scopes.length();i++){
                    JSONObject x=scopes.optJSONObject(i);
                    if(x!=null)row(s,usage,x.optString("workspace")+" · "+x.optString("model"),
                        x.optInt("runs")+" 次执行"+(x.isNull("hit")?"":" · 缓存 "+x.optInt("hit")+"%"),
                        x.optLong("perRun")+" tokens / 次",MUTED);
                }
            }
            if(voice!=null&&voice.optInt("n")>0)row(s,group,"手机起播","中位数 "+elapsed(voice.optLong("p50"))+" · "+voice.optInt("n")+" 次采样","P95 "+elapsed(voice.optLong("p95")),MUTED);
            JSONArray links=trend.optJSONArray("links");
            if(links!=null&&links.length()>0){
                s.section(content,"连接与恢复  ·  近 7 个 UTC 日");
                group=s.card(content);
                for(int i=0;i<links.length();i++){
                    JSONObject x=links.optJSONObject(i);
                    if(x==null)continue;
                    boolean screen="display".equals(x.optString("kind"));
                    String kind=x.optString("kind");
                    String layer=layer(kind);
                    String detail=screen?"独立屏状态上报":layer+" 成功 "+x.optInt("ok")+" / "+x.optInt("samples");
                    if(!x.isNull("avgMs"))detail+=" · 平均恢复 "+elapsed(x.optLong("avgMs"));
                    row(s,group,screen?"Android":device(x.optString("name")),detail,"恢复 "+x.optInt("recoveries")+" 次",MUTED);
                }
            }
        }
        if(!workers.isEmpty()){
            s.section(content,"后台进程  ·  本次启动以来");LinearLayout group=s.card(content);
            worker(group,true,"进程","在途","等待","失败");
            for(String line:workers){
                String[] parts=line.split(" · ");
                if(parts.length==4)worker(group,false,parts[0],parts[1].replace("在途 ",""),parts[2].replace("等待 ",""),parts[3].replace("本次启动后失败 ",""));
                else row(s,group,line,"","",MUTED);
            }
        }
        if(!services.isEmpty()){
            s.section(content,"服务与最近记录");LinearLayout group=s.card(content);
            services.sort(Comparator.comparingInt(x->warning(x[1])?0:1));
            for(String[] pair:services)row(s,group,pair[0],"",pair[1],warning(pair[1])?AMBER:pair[1].matches("正常|在线|通过|已执行")?GREEN:MUTED);
        }
        if(!other.isEmpty()){
            s.section(content,"其他记录");
            for(String x:other)content.addView(s.type(x,14,MUTED,false));
        }
    }
    boolean warning(String state){return state.matches("异常|重试中|未连接|等待恢复");}
}
