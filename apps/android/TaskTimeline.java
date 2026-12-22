package org.example.companion;

import android.content.SharedPreferences;
import android.view.*;
import android.widget.*;
import java.util.*;
import java.util.concurrent.TimeUnit;
import okhttp3.*;
import org.json.*;

// The latest page streams updates independently of historical reads. The local
// cursor stores only a message identifier, its page index and the pixel offset.
final class TaskTimeline extends BaseAdapter implements AbsListView.OnScrollListener {
    final History page;
    final FrameLayout frame;
    final ListView list;
    final TextView down;
    final TreeMap<Integer,JSONObject> events=new TreeMap<>();
    final ArrayList<Line> lines=new ArrayList<>();
    final String pref;
    String binding="";
    JSONObject data;
    int total;
    boolean first=true,positioning,paused;
    int generation;
    long retryAt;
    okhttp3.Call older;
    Anchor restore;

    static final class Line {
        String key,label,body;
        long at;
        int index;
        boolean mine;
        Line(String key,String label,String body,long at,int index,boolean mine){
            this.key=key;this.label=label;this.body=body;this.at=at;this.index=index;this.mine=mine;
        }
    }
    static final class Anchor {
        final String key;
        final int index,top;
        Anchor(String key,int index,int top){this.key=key;this.index=index;this.top=top;}
    }
    TaskTimeline(History h){
        page=h;pref="reading."+h.detailId;
        frame=new FrameLayout(h);list=new ListView(h);
        list.setDivider(null);list.setSelector(android.R.color.transparent);
        list.setTranscriptMode(AbsListView.TRANSCRIPT_MODE_DISABLED);
        list.setAdapter(this);list.setOnScrollListener(this);
        frame.addView(list,-1,-1);
        down=h.button("",25,"回到最新消息",this::bottom);
        down.setCompoundDrawables(h.ui.icon(R.drawable.ui_down,22,History.INK),null,null,null);
        down.setPadding(h.dp(12),0,0,0);
        down.setBackground(h.pill(History.PANEL,24));down.setElevation(h.dp(5));
        down.setVisibility(View.GONE);
        FrameLayout.LayoutParams lp=new FrameLayout.LayoutParams(h.dp(46),h.dp(46),Gravity.BOTTOM|Gravity.END);
        lp.bottomMargin=h.dp(10);lp.rightMargin=h.dp(8);frame.addView(down,lp);
        list.addOnLayoutChangeListener((v,l,t,r,b,ol,ot,or,ob)->{
            if(b-t!=ob-ot&&!first&&!positioning&&!isPlan()&&down.getVisibility()==View.GONE&&!lines.isEmpty())bottom();
        });
    }
    public int getCount(){return lines.size();}
    public Line getItem(int position){return lines.get(position);}
    public long getItemId(int position){return position;}
    public View getView(int position,View reused,ViewGroup group){
        Line line=getItem(position);
        if(reused!=null&&reused.getTag()==line)return reused;
        LinearLayout row=page.box(true);
        row.setTag(line);row.setGravity(line.mine?Gravity.END:Gravity.START);
        row.setPadding(0,page.dp(5),0,page.dp(12));
        LinearLayout block=page.box(true);
        if(line.mine){
            block.setBackground(page.pill(0xffffe2db,19));
            block.setPadding(page.dp(14),page.dp(8),page.dp(14),page.dp(8));
            row.setPadding(page.dp(36),page.dp(5),0,page.dp(12));
        }
        if(!line.label.isEmpty()){
            TextView meta=page.taskLine(line.label,13,line.mine?History.MUTED:History.PEACH);
            if(line.key.startsWith("rejected:")){
                meta.setTextColor(0xffa52f23);
                meta.setText(line.label+"  ·  点此填回输入框");
                meta.setOnClickListener(v->{
                    if(page.submitting||page.voice!=null||page.input.length()!=0)return;
                    page.input.setText(line.body);
                    page.input.setSelection(page.input.length());
                    page.input.requestFocus();
                });
            }
            block.addView(meta);
        }
        block.addView(page.rich(line.body,16),line.mine?-2:-1,-2);
        if("result".equals(line.key))page.ui.plan(block,data);
        row.addView(block,line.mine?-2:-1,-2);
        return row;
    }
    Anchor anchor(){
        View v=list.getChildAt(0);
        if(v==null||!(v.getTag() instanceof Line))return null;
        Line line=(Line)v.getTag();
        return new Anchor(line.key,line.index,v.getTop());
    }
    void pause(){
        paused=true;cancelRead();
        if(first||restore!=null||positioning||binding.startsWith("cache-"))return;
        Anchor a=anchor();
        if(a==null||a.key.startsWith("gap:"))return;
        SharedPreferences.Editor edit=page.getPreferences(0).edit();
        if(!list.canScrollVertically(1))edit.remove(pref);
        else edit.putString(pref,new JSONArray().put(binding).put(a.key).put(a.index).put(a.top).toString());
        edit.apply();
    }
    void cancelRead(){if(older!=null)older.cancel();older=null;}
    boolean isPlan(){return data!=null&&data.optJSONObject("plan")!=null;}
    void updateJump(){
        boolean show=list.canScrollVertically(1);
        if(isPlan()&&list.getLastVisiblePosition()>=lines.size()-1)show=false;
        down.setVisibility(show?View.VISIBLE:View.GONE);
    }
    void bottom(){
        restore=null;
        if(!lines.isEmpty())position(null);
    }
    void position(Anchor a){
        positioning=true;
        final int ticket=++generation;
        int position=-1;
        if(a!=null)for(int i=0;i<lines.size();i++)if(lines.get(i).key.equals(a.key)){position=i;break;}
        if(position>=0)list.setSelectionFromTop(position,a.top);
        else list.setSelectionFromTop(Math.max(0,lines.size()-1),0);
        final boolean end=position<0;
        list.getViewTreeObserver().addOnPreDrawListener(new ViewTreeObserver.OnPreDrawListener(){
            public boolean onPreDraw(){
                list.getViewTreeObserver().removeOnPreDrawListener(this);
                if(ticket!=generation)return true;
                View last=list.getChildAt(list.getChildCount()-1);
                if(end&&last!=null&&last.getBottom()>list.getHeight())list.scrollListBy(last.getBottom()-list.getHeight());
                positioning=false;
                list.post(()->onScroll(list,list.getFirstVisiblePosition(),list.getChildCount(),lines.size()));
                updateJump();
                return true;
            }
        });
    }
    String draft="",after="";
    int gap=-1;
    String tail(){
        JSONObject last=events.get(total-1);
        return last==null?"":last.optString("uid");
    }
    void preview(JSONObject frame)throws JSONException{
        String key=frame.getString("after"),text=frame.getString("text");
        if(data==null||key.isEmpty()||!key.equals(tail())||text.equals(draft))return;
        Anchor a=list.canScrollVertically(1)?anchor():null;
        after=key;draft=text;
        rebuild(a);
    }
    void catchUp(){
        if(gap<0||restore!=null)return;
        while(gap<total&&events.containsKey(gap))gap++;
        if(gap>=total)gap=-1;
        else fetch(gap);
    }
    void update(JSONObject value)throws JSONException{
        JSONObject stream=value.optJSONObject("stream");
        boolean missing=stream!=null&&(stream.optBoolean("unavailable")||stream.optBoolean("missing"));
        if(missing&&data!=null){page.count.setText("会话重连中 · 保留上次记录");return;}
        Anchor a=first||!list.canScrollVertically(1)?null:anchor();
        boolean fromCache=binding.startsWith("cache-");
        boolean preview=stream!=null&&stream.optBoolean("stale")&&stream.optString("historyId").startsWith("cache-");
        data=value;
        if(stream!=null&&!missing){
            String id=stream.optString("historyId",stream.optString("binding"));
            int next=stream.getInt("total");
            if(!binding.equals(id)||next<total){cancelRead();events.clear();if(!fromCache)a=null;restore=null;gap=-1;total=0;draft="";}
            if(total>0&&gap<0&&stream.getInt("before")>total)gap=total;
            binding=id;total=next;merge(stream);
            if(!after.equals(tail())||!stream.optBoolean("busy"))draft="";
        }else if(stream==null&&value.optJSONObject("task").optBoolean("readOnly")){
            if(!events.isEmpty()){page.count.setText("正在重新连接会话");page.handler.postDelayed(page.poll,3000);return;}
        }else if(stream==null){binding="";events.clear();total=0;}
        if(preview)first=false;
        if((first||fromCache)&&!missing&&!preview){
            first=false;
            try{
                JSONArray saved=new JSONArray(page.getPreferences(0).getString(pref,"[]"));
                if(a==null&&binding.equals(saved.optString(0))&&saved.length()==4)
                    restore=new Anchor(saved.getString(1),saved.getInt(2),saved.getInt(3));
            }catch(JSONException ignored){}
            if(restore==null&&value.optJSONObject("plan")!=null)restore=new Anchor("result",-1,0);
        }
        if(restore!=null&&restore.index>=0&&restore.index<total&&!events.containsKey(restore.index)){
            fetch(restore.index);return;
        }
        rebuild(restore!=null?restore:a);
        restore=null;catchUp();
    }
    void merge(JSONObject stream)throws JSONException{
        JSONArray batch=stream.getJSONArray("events");
        int offset=stream.getInt("before");
        for(int i=0;i<batch.length();i++)events.put(offset+i,batch.getJSONObject(i));
    }
    void rebuild(Anchor a)throws JSONException{
        lines.clear();
        // Gaps represent unloaded pages, including the interval between a
        // restored reading position and today's tail. They are never skipped.
        Map<String,String> echo=SessionState.echoes(data.getJSONArray("turns"));
        int next=0;
        for(Map.Entry<Integer,JSONObject> entry:events.entrySet()){
            int i=entry.getKey();
            JSONObject e=entry.getValue();
            if(i>next){
                int cursor=next==0?i-1:next;
                lines.add(new Line("gap:"+cursor,"","加载会话记录…",0,cursor,false));
            }
            next=i+1;
            boolean mine=e.optString("role").equals("user");
            boolean status="status".equals(e.optString("role"));
            if(!mine&&!status&&!e.optString("role").equals("assistant"))continue;
            long at=e.optLong("ts");
            String label=(mine?"我":status?"会话状态":"执行器")+"   "+page.stamp(at);
            String progress=echo.get(e.getString("uid"));
            if(mine&&progress!=null)label+="  ·  "+progress;
            lines.add(new Line("e:"+e.getString("uid"),label,e.optString("text"),at,i,mine));
        }
        JSONArray runs=data.getJSONArray("runs"),turns=data.getJSONArray("turns");
        JSONObject latest=runs.optJSONObject(0);
        String original=data.optString("original"),result=latest==null?"":latest.optString("result");
        if(total==0&&!original.isEmpty())lines.add(new Line("original","",original,0,-1,true));
        ArrayList<Line> extra=new ArrayList<>();
        JSONObject plan=data.optJSONObject("plan");
        boolean done="completed".equals(data.optJSONObject("task").optString("state"));
        if(plan!=null){
            if(!done||result.isEmpty())result=plan.optString("note",result);
            if(result.isEmpty())result=done?"已完成":"正在整理计划…";
        }
        if(!result.isEmpty()&&(plan!=null||!duplicate(result,false,0)))
            extra.add(new Line("result",plan!=null&&!done?"her   ·   最新进展":"执行结果",result,latest==null?0:latest.optLong("endedAt",latest.optLong("at")),-1,false));
        for(int i=0;i<turns.length();i++){
            JSONObject t=turns.getJSONObject(i);
            long at=t.optLong("at");
            String q=t.optString("text"),answer=t.optString("answer");
            boolean echoed=duplicate(q,true,at);
            if(t.optBoolean("direct")){
                if("rejected".equals(t.optString("delivery")))extra.add(new Line("rejected:"+at,answer,q,at,-1,true));
                else if(!"consumed".equals(t.optString("delivery"))&&(!echoed||t.has("delivery")))
                    extra.add(new Line("q:"+at,t.has("delivery")?SessionState.progress(t):answer,q,at,-1,true));
                continue;
            }
            if(!q.isEmpty()&&!echoed)extra.add(new Line("q:"+at,"",q,at,-1,true));
            if(!answer.isEmpty())extra.add(new Line("a:"+at,"her   "+page.stamp(at),answer,at,-1,false));
        }
        extra.sort(Comparator.comparingLong(x->x.at));
        for(Line line:extra){
            int p=lines.size();
            while(p>0&&lines.get(p-1).at>line.at)p--;
            lines.add(p,line);
        }
        if(!draft.isEmpty()&&after.equals(tail()))lines.add(new Line("preview:"+after,"执行器   ·   正在回复…",draft,0,-1,false));
        if(lines.isEmpty()){
            String status=data.getJSONObject("task").optString("detail");
            if(status.isEmpty())status="running".equals(data.getJSONObject("task").optString("group"))?"执行中，等待回复…":"暂无会话记录";
            lines.add(new Line("status","",status,0,-1,false));
        }
        notifyDataSetChanged();position(a);
    }
    boolean duplicate(String text,boolean mine,long at){
        for(JSONObject e:events.values()){
            if(mine!="user".equals(e.optString("role")))continue;
            if(at!=0&&Math.abs(e.optLong("ts")-at)>60000)continue;
            if(text.trim().equals(e.optString("text").trim()))return true;
        }
        return false;
    }
    public void onScrollStateChanged(AbsListView l,int state){}
    public void onScroll(AbsListView l,int start,int count,int size){
        if(paused||positioning||count==0||size!=lines.size())return;
        updateJump();
        for(int p=start;p<Math.min(start+count,size);p++){
            int index=lines.get(p).index;
            if(index>=0&&!events.containsKey(index)){fetch(index);return;}
        }
        if(start<size){
            int index=lines.get(start).index;
            if(index>0)for(int i=index-1;i>=Math.max(0,index-4);i--)if(!events.containsKey(i)){fetch(i);break;}
        }
    }
    void fetch(int index){
        if(binding.startsWith("cache-")||older!=null||paused||android.os.SystemClock.elapsedRealtime()<retryAt)return;
        int end=Math.min(total,index+1);
        if(restore!=null)end=Math.min(total,index+14);
        else if(events.containsKey(index-1)&&!events.containsKey(index+1))end=Math.min(total,index+35);
        String url=Endpoint.URL.replace("wss://","https://").replace("ws://","http://").replace("/call","/tasks?id="+android.net.Uri.encode(page.detailId)+"&before="+end);
        Request req=new Request.Builder().url(url).header("X-Companion-Client","android").header("X-Companion-History",page.clientKey()).build();
        older=Call.client.newBuilder().followRedirects(false).readTimeout(25,TimeUnit.SECONDS).build().newCall(req);
        older.enqueue(new Callback(){
            public void onFailure(okhttp3.Call call,java.io.IOException e){complete(call,null);}
            public void onResponse(okhttp3.Call call,Response response){
                try(Response r=response){
                    JSONObject d=new JSONObject(r.body().string());
                    complete(call,r.isSuccessful()&&page.detailId.equals(d.getJSONObject("task").getString("id"))?d.optJSONObject("stream"):null);
                }catch(Exception e){complete(call,null);}
            }
        });
    }
    void complete(okhttp3.Call call,JSONObject stream){
        page.handler.post(()->{
            if(call!=older||paused)return;
            older=null;
            try{
                if(stream==null||!binding.equals(stream.optString("historyId",stream.optString("binding")))||stream.getJSONArray("events").length()==0)throw new JSONException("missing history");
                Anchor a=restore!=null?restore:anchor();
                merge(stream);restore=null;
                if(a!=null&&a.key.startsWith("gap:")&&events.containsKey(a.index))
                    a=new Anchor("e:"+events.get(a.index).optString("uid"),a.index,a.top);
                rebuild(a);catchUp();
            }catch(JSONException e){
                page.count.setText("历史加载失败 · 点此重试");
                retryAt=android.os.SystemClock.elapsedRealtime()+2200;
                list.postDelayed(()->{if(!paused){if(restore!=null)fetch(restore.index);else if(gap>=0)catchUp();else onScroll(list,list.getFirstVisiblePosition(),list.getChildCount(),lines.size());}},2500);
            }
        });
    }
}
