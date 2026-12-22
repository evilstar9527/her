package org.example.companion;

import android.text.InputFilter;
import android.widget.EditText;
import java.util.*;
import org.json.*;
import okhttp3.*;

// Use only advertised routes. No hostnames or filesystem paths from user input.
final class NewSession {
    final History a;
    final List<JSONObject> nodes=new ArrayList<>();
    static final String SLOT="new-session-attempt";
    NewSession(History owner){a=owner;}
    static String machine(String name){
        return "macbook-pro".equals(name)?"MacBook Pro":"mac".equals(name)?"Mac":"mac-mini".equals(name)?"Mac mini":"ubuntu".equals(name)?"Ubuntu":name;
    }
    static String route(JSONObject r){
        return r.optString("area")+"  ·  "+("codex".equals(r.optString("engine"))?"Codex":"Claude");
    }
    void show(){
        if(a.creatingSession){Notice.show(a,"正在创建会话",false);return;}
        try{
            String saved=a.local.read(SLOT);
            if(!saved.isEmpty()){
                JSONObject prior=new JSONObject(saved);
                new Sheet(a).setTitle("上次创建结果待核实")
                    .setMessage(machine(prior.optString("device"))+"  ·  "+route(prior)+"\n\n核对只查询原请求，不会再次发送。")
                    .setPositiveButton("核对结果",(d,i)->send(prior,true))
                    .setNeutralButton("另建会话",(d,i)->choose()).setNegativeButton("取消",null).show();
                return;
            }
        }catch(Exception e){Notice.show(a,"无法读取上次创建记录",true);return;}
        choose();
    }
    void choose(){
        JSONArray list=a.board.optJSONArray("nodes");
        ArrayList<String> names=new ArrayList<>();
        for(int i=0;list!=null&&i<list.length();i++){
            JSONObject n=list.optJSONObject(i);
            if(n==null||n.optJSONArray("routes")==null||n.optJSONArray("routes").length()==0)continue;
            nodes.add(n);
            names.add(machine(n.optString("role"))+"  ·  "+(!n.has("online")?"待检测":n.optBoolean("online")?"在线":"离线"));
        }
        if(nodes.isEmpty()){Notice.show(a,"还没有可用的执行设备，请刷新任务中心",true);return;}
        new Sheet(a).setTitle("新建会话").subtitle("选择执行设备").setItems(names.toArray(new String[0]),(d,i)->{
            JSONObject n=nodes.get(i);
            if(n.has("online")&&!n.optBoolean("online")){
                Notice.show(a,"设备已离线，请刷新后重试",true);a.load(true);return;
            }
            JSONArray routes=n.optJSONArray("routes");
            if(routes.length()==1){compose(routes.optJSONObject(0),"");return;}
            String[] options=new String[routes.length()];
            for(int j=0;j<options.length;j++)options[j]=route(routes.optJSONObject(j));
            new Sheet(a).setTitle(machine(n.optString("role"))).subtitle("选择工作区和执行引擎")
                .setItems(options,(s,j)->compose(routes.optJSONObject(j),"")).show();
        }).show();
    }
    void compose(JSONObject r,String draft){
        EditText input=new EditText(a);
        input.setHint("输入第一条消息");input.setMinLines(3);input.setMaxLines(8);
        input.setFilters(new InputFilter[]{new InputFilter.LengthFilter(1200)});
        input.setText(draft);input.setSelection(input.length());
        new Sheet(a).setTitle("新建会话").subtitle(machine(r.optString("device"))+"  ·  "+route(r))
            .setView(input).setNegativeButton("取消",null).setPositiveButton("创建并发送",(d,i)->{
                String text=input.getText().toString().trim();
                if(text.isEmpty()){Notice.show(a,"请先输入消息",false);compose(r,draft);return;}
                try{
                    JSONObject body=new JSONObject().put("key",UUID.randomUUID().toString()).put("text",text);
                    for(String k:new String[]{"device","area","engine"})body.put(k,r.getString(k));
                    if(!a.local.put(SLOT,body.toString(),true))throw new Exception();
                    send(body,false);
                }catch(Exception e){Notice.show(a,"无法保存创建记录，未发送",true);}
            }).show();
    }
    void send(JSONObject body,boolean check){
        if(a.creatingSession)return;
        a.creatingSession=true;
        Notice.show(a,check?"正在核对会话":"正在创建会话",false);
        String url=Endpoint.URL.replace("wss://","https://").replace("ws://","http://").replace("/call","/tasks/new");
        Request.Builder b=new Request.Builder().url(url).header("X-Companion-Client","android")
            .header("X-Companion-History",a.clientKey()).header("X-Her-Protocol","2");
        if(check)b.header("X-Her-Lookup","1");
        b.post(RequestBody.create(MediaType.parse("application/json"),body.toString()));
        TaskTransport.open(b,true,true).enqueue(new Callback(){
            public void onFailure(okhttp3.Call c,java.io.IOException ex){finish("",0);}
            public void onResponse(okhttp3.Call c,Response res){
                try(Response response=res){
                    if(response.isSuccessful())finish(new JSONObject(response.body().string()).optString("id"),200);
                    else finish("","not-submitted".equals(response.header("X-Her-Delivery"))?response.code():0);
                }catch(Exception ex){finish("",0);}
            }
            void finish(String id,int code){
                a.runOnUiThread(()->{
                    a.creatingSession=false;
                    boolean ok=id.matches("work:[0-9]+");
                    if(a.isFinishing()||a.isDestroyed()||!a.foreground)return;
                    try{
                        String saved=a.local.read(SLOT);
                        if(!body.optString("key").equals(new JSONObject(saved).optString("key")))return;
                    }catch(Exception e){return;}
                    if(ok||(!check&&code>=400))a.local.put(SLOT,"",true);
                    if(ok){a.openTask(id);return;}
                    if(!check&&(code==422||code==503)){
                        Notice.show(a,code==503?"设备或服务不可用，未创建，请稍后重试":"未创建。请移除密钥，涉及对外发送请通过 Companion 确认",true);
                        compose(body,body.optString("text"));return;
                    }
                    Notice.show(a,check?"暂未查到该会话，请稍后核对":code==0?"创建结果待核实，请点新建会话核对":"设备或工作区不可用，未创建，请刷新重试",true);
                    a.load(true);
                });
            }
        });
    }
}
