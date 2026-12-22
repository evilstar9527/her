package org.example.companion;

import android.app.Activity;
import android.content.SharedPreferences;
import android.widget.*;
import java.util.*;
import org.json.*;
import static org.example.companion.Dawn.*;
import static org.example.companion.Sheet.*;

// Clock domains stay separate. Only opaque ids and timestamps are retained.
final class DeliveryPanel {
    static SharedPreferences store(Activity a){return a.getSharedPreferences("delivery-times",0);}
    // Piggyback only anonymous client-clock durations on the next board read.
    static List<String> attach(Activity a,okhttp3.Request.Builder builder){
        SharedPreferences p=store(a);
        StringJoiner values=new StringJoiner(",");
        List<String> batch=new ArrayList<>();
        int count=0;
        for(Map.Entry<String,?> entry:p.getAll().entrySet()){
            if(!entry.getKey().startsWith("sample-"))continue;
            String id=entry.getKey().substring(7);
            if(System.currentTimeMillis()-p.getLong(id,0)<86400000L)values.add(String.valueOf(entry.getValue()));
            batch.add(entry.getKey());
            if(++count>=32)break;
        }
        if(values.length()>0)builder.header("X-Her-Observed",values.toString());
        return batch;
    }
    static void acknowledged(Activity a,List<String> batch){
        SharedPreferences.Editor done=store(a).edit();
        for(String key:batch)done.remove(key);
        done.apply();
    }
    static void observe(Activity a,JSONArray traces){
        if(traces==null)return;
        SharedPreferences p=store(a);
        SharedPreferences.Editor e=null;
        long now=System.currentTimeMillis();
        for(int i=0;i<traces.length();i++){
            JSONObject t=traces.optJSONObject(i);
            if(t==null||!t.has("client")||!t.has("echo")||now<t.optLong("client")||now-t.optLong("client")>86400000L)continue;
            String id=t.optString("id");
            if(p.contains(id))continue;
            if(e==null)e=p.edit();
            e.putLong(id,now).putLong("sample-"+id,now-t.optLong("client"));
        }
        if(e!=null){
            for(Map.Entry<String,?> x:p.getAll().entrySet())
                if(!x.getKey().startsWith("sample-")&&now-(Long)x.getValue()>86400000L)e.remove(x.getKey()).remove("sample-"+x.getKey());
            e.apply();
        }
    }
    static String state(JSONObject t){
        switch(t.optString("delivery")){
            case "consumed":return SessionState.progress(t);
            case "rejected":return "未发送";
            case "cancelled":return "已取消排队";
            case "queued":return "已排队 · 等待原会话取用";
            case "sent":return "已受理";
            default:return "待核实";
        }
    }
    static String ms(long value){
        return value<0?"未测得":value<1000?value+" ms":String.format(Locale.ROOT,"%.1f 秒",value/1000.0);
    }
    static void add(Activity a,LinearLayout parent,JSONArray traces){
        if(traces==null||traces.length()==0)return;
        TextView link=new TextView(a);
        link.setText("消息投递记录  ·  "+state(traces.optJSONObject(0))+"   ›");
        link.setTextSize(15);link.setTextColor(ACCENT);
        link.setMinHeight((int)(48*a.getResources().getDisplayMetrics().density));
        link.setGravity(android.view.Gravity.CENTER_VERTICAL);
        parent.addView(link);
        link.setOnClickListener(v->{
            String[] names=new String[traces.length()];
            for(int i=0;i<names.length;i++){
                JSONObject t=traces.optJSONObject(i);
                names[i]=String.format(Locale.CHINA,"%tm/%<td %<tT",new Date(t.optLong("received",t.optLong("client"))))+"    "+state(t);
            }
            new Sheet(a).setTitle("消息投递记录").setItems(names,(d,i)->show(a,traces.optJSONObject(i))).show();
        });
    }
    static void show(Activity a,JSONObject t){
        if(t.optBoolean("local")){
            new Sheet(a).setTitle(state(t)).setMessage("提交时间 "+StatusPanel.clock(t.optLong("client"))+"\n"+
                ("rejected".equals(t.optString("delivery"))?"已确认未发送，请手动重试。":"手机没有获得明确回执，请先核对原会话。不会自动重发。")).setPositiveButton("关闭",null).show();
            return;
        }
        Sheet s=new Sheet(a).setTitle(state(t)).subtitle("追踪编号  "+t.optString("id")).full();
        LinearLayout body=s.box(true),group=s.card(body);
        long start=t.optLong("received"),sent=t.optLong("client"),seen=store(a).getLong(t.optString("id"),0);
        if(sent>0)StatusPanel.row(s,group,"手机提交","手机时间",StatusPanel.clock(sent),MUTED);
        StatusPanel.row(s,group,"网关收到","服务端时间",StatusPanel.clock(start),GREEN);
        String[] keys={"validate","resolve","ssh","control"};
        String[] labels={"请求与会话核验","定位原会话","SSH 连接","执行器响应"};
        if(t.optBoolean("agent"))StatusPanel.row(s,group,"Mac Agent","复用双向通道","已响应",GREEN);
        for(int i=0;i<keys.length;i++)if(t.has(keys[i])&&!(i==2&&t.optBoolean("agent")))
            StatusPanel.row(s,group,labels[i],i==2?(t.optBoolean("alternate")?"备用路径":"主路径"):"",ms(t.optLong(keys[i])),MUTED);
        if(t.has("dispatch"))StatusPanel.row(s,group,"开始派发","从网关收到起",ms(t.optLong("dispatch")-start),MUTED);
        String reason;
        switch(t.optString("reason")){
            case "no_consumer":reason="原会话未就绪，未入队";break;
            case "screen_locked":reason="Mac 已锁屏，解锁后手动重试";break;
            case "writer_busy":reason="会话被占用，请稍后手动重试";break;
            case "offline":reason="设备连接失败";break;
            case "stale":reason="会话已变化，请先刷新";break;
            case "timeout":case "transport":reason="连接中断或超时，请核对原会话";break;
            default:reason="从网关收到起";
        }
        StatusPanel.row(s,group,"投递结果",reason,t.has("ack")?ms(t.optLong("ack")-start):"待确认",t.has("echo")?GREEN:AMBER);
        if(t.has("phase"))StatusPanel.row(s,group,"执行轮次","来自原会话事件",SessionState.progress(t).replace("原会话已回显 · ",""),MUTED);
        if(t.has("echo"))StatusPanel.row(s,group,"原会话回显","网关首次观察到",ms(t.optLong("echo")-start),GREEN);
        if(seen>=sent&&sent>0)StatusPanel.row(s,group,"手机看到回显","从提交起，含离开页面的时间",ms(seen-sent),GREEN);
        s.gap(body,14);
        body.addView(s.type("回显表示原会话中出现了这条消息。任务完成情况请查看回复。未核实的消息不会自动重发。",13,MUTED,false));
        if(a instanceof History&&t.optBoolean("queue")&&("queued".equals(t.optString("delivery"))||"unknown".equals(t.optString("delivery")))){
            History h=(History)a;
            if("absent".equals(t.optString("queueState")))
                body.addView(s.type("队列中已找不到这条消息，还没有对应回显。请先核对原会话，避免重复发送。",13,AMBER,false));
            else if(start>0&&System.currentTimeMillis()-start>30000)
                body.addView(s.type("请确认 Mac 已打开原会话。可核对队列或取消，系统不会自动重发。",13,AMBER,false));
            s.setPositiveButton("核对队列",(d,i)->h.checkQueue(t,false));
            s.setNeutralButton("取消排队",(d,i)->new Sheet(a).setTitle("取消这条排队消息？")
                .setMessage("只移除仍在等待的这条消息，不会打断正在执行的任务。")
                .destructive().setPositiveButton("取消排队",(v,j)->h.checkQueue(t,true)).setNegativeButton("返回",null).show());
        }
        ScrollView scroll=new ScrollView(a);scroll.addView(body);s.setView(scroll).show();
    }
}
