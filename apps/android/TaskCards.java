package org.example.companion;

import android.graphics.*;
import android.graphics.drawable.*;
import android.view.*;
import android.widget.*;
import java.time.*;
import java.time.format.DateTimeFormatter;
import java.util.*;
import org.json.*;
import static org.example.companion.History.*;

final class TaskCards {
    static String proof(JSONObject goal){
        String label;
        switch(goal.optString("status")){
            case "completed":label="已完成";break;
            case "partial":label="部分完成";break;
            case "failed":label="执行失败";break;
            case "cancelled":label="已取消";break;
            default:label=goal.optInt("pending")>0?"进行中":"结果待核实";
        }
        int total=goal.optInt("required");
        return label+(total>0?"  ·  已完成步骤 "+goal.optInt("verified")+" / "+total:"");
    }
    final History h;
    TaskCards(History owner){h=owner;}
    int dp(int n){return h.dp(n);}
    LinearLayout.LayoutParams space(int top,int bottom){
        LinearLayout.LayoutParams lp=new LinearLayout.LayoutParams(-1,-2);
        lp.topMargin=dp(top);lp.bottomMargin=dp(bottom);return lp;
    }
    LinearLayout.LayoutParams flex(){return new LinearLayout.LayoutParams(0,-2,1);}
    TextView label(String value,int size,int color,boolean bold){
        TextView v=h.text(value,size,color);v.setGravity(Gravity.START|Gravity.CENTER_VERTICAL);
        if(bold)v.setTypeface(Typeface.create("sans-serif-medium",Typeface.NORMAL));
        return v;
    }
    Drawable icon(int id,int size,int color){
        Drawable d=h.getDrawable(id).mutate();d.setTint(color);d.setBounds(0,0,dp(size),dp(size));return d;
    }
    void leading(TextView t,int id,int size,int color){
        t.setCompoundDrawablesRelative(icon(id,size,color),null,null,null);
        t.setCompoundDrawablePadding(dp(7));
    }
    String when(long at){
        if(at<=0)return "";
        ZonedDateTime z=Instant.ofEpochMilli(at).atZone(ZONE);
        LocalDate today=LocalDate.now(ZONE);
        String time=z.format(DateTimeFormatter.ofPattern("HH:mm"));
        if(z.toLocalDate().equals(today))return "今天 "+time;
        if(z.toLocalDate().equals(today.plusDays(1)))return "明天 "+time;
        if(z.toLocalDate().equals(today.minusDays(1)))return "昨天 "+time;
        return z.format(DateTimeFormatter.ofPattern("M月d日 HH:mm"));
    }
    GradientDrawable panel(boolean hero){
        GradientDrawable d=hero?new GradientDrawable(GradientDrawable.Orientation.TL_BR,
            new int[]{0xffffece0,0xfffff9f6,0xfff9effa}):h.pill(PANEL,20);
        d.setCornerRadius(dp(20));d.setStroke(Math.max(1,dp(1)),hero?0x28b04155:0x10412e38);
        return d;
    }
    void tile(JSONObject x,int idx,String status,String name){
        boolean plan="plan".equals(x.optString("tool"));
        boolean hero=plan&&idx==1;
        int tint=idx==1?MINT:idx==3?PEACH:MUTED;
        LinearLayout tile=h.box(true);
        tile.setBackground(new RippleDrawable(android.content.res.ColorStateList.valueOf(0x12412e38),panel(hero),null));
        tile.setPadding(dp(17),dp(15),dp(17),dp(15));
        LinearLayout top=h.box(false);
        TextView tag=label(plan?"长期计划":h.scopeName(x),13,plan?PEACH:MUTED,true);
        tag.setSingleLine();tag.setEllipsize(android.text.TextUtils.TruncateAt.END);
        if(plan)leading(tag,R.drawable.ui_orb,19,PEACH);
        top.addView(tag,flex());
        TextView phase=label(status,12,tint,true);
        GradientDrawable dot=h.pill(tint,5);dot.setBounds(0,0,dp(6),dp(6));
        phase.setCompoundDrawables(dot,null,null,null);phase.setCompoundDrawablePadding(dp(6));
        top.addView(phase);
        tile.addView(top);
        TextView heading=h.brief(name,hero?19:17,INK,2);
        heading.setTypeface(Typeface.create("sans-serif-medium",Typeface.NORMAL));
        heading.setPadding(0,0,0,0);heading.setLineSpacing(dp(3),1);
        tile.addView(heading,space(10,0));
        String preview=x.optString("detail");
        if(!preview.isEmpty()&&!preview.equals(status)&&!preview.equals(name)){
            TextView detail=h.brief(preview,14,MUTED,2);
            detail.setLineSpacing(dp(3),1);detail.setPadding(0,0,0,0);
            tile.addView(detail,space(6,0));
        }
        LinearLayout footer=h.box(false);
        String repo=x.optString("repository");
        if(!repo.isEmpty()||plan){
            TextView chip=h.brief(plan?h.scopeName(x):repo,12,PEACH,1);
            chip.setMaxWidth(dp(120));chip.setPadding(dp(8),dp(3),dp(8),dp(3));
            chip.setBackground(h.pill(0xfffce9e5,7));footer.addView(chip);
            footer.addView(new Space(h),dp(10),1);
        }
        long next=x.optLong("nextAt");
        TextView time=label(hero&&next>0?"下次 "+when(next):when(x.optLong("at")),12,MUTED,false);
        if(hero&&next>0)leading(time,R.drawable.ui_next,14,MUTED);
        footer.addView(time,flex());
        ImageView arrow=new ImageView(h);arrow.setImageDrawable(icon(R.drawable.ui_chevron,16,MUTED));
        footer.addView(arrow,dp(16),dp(16));tile.addView(footer,space(12,0));
        tile.setOnClickListener(v->h.openTask(x.optString("id")));
        h.rows.addView(tile,space(0,11));
    }
    void stage(LinearLayout box,String name,boolean done,boolean active){
        LinearLayout line=h.box(false);
        int tint=done?MINT:active?PEACH:MUTED;
        ImageView dot=new ImageView(h);
        GradientDrawable circle=h.pill(done?0x241cdb9a:active?0x33ffb48c:0,12);
        if(!done)circle.setStroke(dp(1),active?PEACH:0x55e3d2ce);
        dot.setBackground(circle);
        if(done)dot.setImageDrawable(icon(R.drawable.ui_check,14,tint));
        else if(active)dot.setImageDrawable(icon(R.drawable.ui_next,13,tint));
        line.addView(dot,dp(19),dp(19));line.addView(new Space(h),dp(11),1);
        TextView item=label(name,14,active?INK:done?MINT:MUTED,active);
        item.setLineSpacing(dp(3),1);line.addView(item,flex());
        box.addView(line,space(7,7));
    }
    void fold(LinearLayout parent,String key,String title,int count,java.util.function.Consumer<LinearLayout> render){
        if(count==0)return;
        LinearLayout content=h.box(true);
        TextView header=label(title+"   "+count,14,INK,true);
        header.setPadding(dp(3),0,dp(3),0);
        Runnable show=()->{
            boolean open=h.folds.contains(key);
            if(open&&content.getChildCount()==0)render.accept(content);
            content.setVisibility(open?View.VISIBLE:View.GONE);
            header.setCompoundDrawables(null,null,icon(open?R.drawable.ui_fold:R.drawable.ui_chevron,18,MUTED),null);
            header.setContentDescription(title+(open?"，收起":"，展开"));
        };
        header.setOnClickListener(v->{if(!h.folds.add(key))h.folds.remove(key);show.run();});
        parent.addView(header,-1,dp(49));parent.addView(content,-1,-2);show.run();
        View rule=new View(h);rule.setBackgroundColor(0x12412e38);parent.addView(rule,-1,1);
    }
    void plan(LinearLayout parent,JSONObject data){
        JSONObject p=data.optJSONObject("plan"),task=data.optJSONObject("task");
        if(p==null)return;
        JSONArray stages=p.optJSONArray("stages"),todo=p.optJSONArray("remaining"),events=p.optJSONArray("events");
        if(stages==null||todo==null||events==null)return;
        LinearLayout box=h.box(true);box.setBackground(panel(true));box.setPadding(dp(17),dp(16),dp(17),dp(14));
        LinearLayout top=h.box(false);
        TextView title=label("执行计划",16,INK,true);leading(title,R.drawable.ui_orb,20,PEACH);
        top.addView(title,flex());
        box.addView(top);
        LinkedHashMap<String,String> links=new LinkedHashMap<>();
        int verified=p.optInt("verified"),skip=Math.max(0,verified-2),n=0;
        if(skip>0)box.addView(label("此前已核实 "+skip+" 个步骤",13,MINT,false),space(10,3));
        Set<String> shown=new HashSet<>();
        for(int i=0;i<stages.length();i++){
            JSONObject s=stages.optJSONObject(i);if(s==null)continue;
            String status=s.optString("status"),id=s.optString("taskId"),name=s.optString("stage");
            if(id.startsWith("work:")||id.startsWith("mobile:"))links.put(id,name);
            boolean done="completed".equals(status),live="running".equals(status);
            if(done&&++n<=skip||!done&&!live)continue;
            stage(box,name,done,live);shown.add(name);
        }
        for(int i=0;i<todo.length();i++){
            String name=todo.optString(i);
            if(shown.add(name))stage(box,name,false,false);
        }
        long at=p.optLong("nextAt");
        if(at>0){
            TextView next=label("下次检查   "+when(at),13,PEACH,true);
            leading(next,R.drawable.ui_next,16,PEACH);box.addView(next,space(11,2));
        }else if("completed".equals(task.optString("state"))){
            box.addView(label("整体目标已核实",13,MINT,true),space(9,1));
        }
        parent.addView(box,space(14,6));
        fold(parent,"work","关联会话",links.size(),body->links.forEach((id,name)->{
            TextView v=label(name,14,PEACH,false);
            v.setPadding(dp(8),dp(12),0,dp(12));v.setCompoundDrawables(null,null,icon(R.drawable.ui_chevron,18,PEACH),null);
            v.setOnClickListener(a->h.openTask(id));body.addView(v,-1,-2);
        }));
        List<JSONObject> all=new ArrayList<>(),changes=new ArrayList<>();
        for(int i=0;i<events.length();i++){
            JSONObject e=events.optJSONObject(i);if(e==null)continue;
            all.add(e);if("adjust".equals(e.optString("kind")))changes.add(e);
        }
        fold(parent,"changes","计划调整",changes.size(),body->renderEvents(body,changes));
        fold(parent,"events","执行记录",all.size(),body->renderEvents(body,all));
    }
    void renderEvents(LinearLayout body,List<JSONObject> items){
        for(JSONObject item:items){
            body.addView(label(when(item.optLong("at")),12,PEACH,false),space(8,2));
            body.addView(h.taskLine(item.optString("text"),14,MUTED),space(0,8));
        }
    }
}
