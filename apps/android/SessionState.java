package org.example.companion;

import org.json.JSONObject;
import org.json.JSONArray;
import java.util.HashMap;
import java.util.Map;

// Device access and message progress are independent. A live writer for one
// thread cannot confirm receipt or execution of another request.
final class SessionState {
    static String access(JSONObject stream,boolean add){
        if(stream==null||stream.optBoolean("stale")||stream.optBoolean("missing"))return "";
        JSONObject cap=stream.optJSONObject("capabilities");
        if(stream.optBoolean("unavailable"))return "会话不可用 · 保留草稿";
        if(cap!=null&&cap.has("execution")){
            String mode=cap.optString("execution");
            if(mode.equals("offline"))return "仅缓存 · 暂不可操作";
            if(mode.equals("queued"))return "可排队追加 · 当前任务结束后取用";
            if(mode.equals("activate"))return "原会话未加载 · 可手动激活";
            if(mode.equals("readOnly")&&!stream.has("consumer"))return cap.optBoolean("interrupt")?"仅可打断或停止":"可查看 · 暂不可追加";
        }
        if("registered".equals(stream.optString("claudeConsumer")))return add?"Claude 通道已注册 · 发送后核对回显":"Claude 通道已注册 · 当前只读";
        if("missing".equals(stream.optString("claudeConsumer")))return add?"Claude 通道未注册 · 仅终端控制":"Claude 通道未注册 · 当前只读";
        String mode=stream.optString("access",stream.optString("capability"));
        boolean locked=stream.optBoolean("screenLocked")||"locked".equals(stream.optString("capability"));
        switch(stream.optString("consumer")){
            case "missing":return stream.optBoolean("activatable")?"原会话未加载 · 可激活后发送":"请先在 Mac 打开原会话 · 草稿保留";
            case "unknown":return "无法确认原会话在线 · 暂停发送";
            case "unavailable":return "原生队列暂不可用 · 草稿保留";
            case "present":return (locked?"Mac 已锁屏 · ":"")+(stream.optBoolean("busy")?"本轮结束后取用":"原生队列可用");
        }
        if("unknown".equals(mode))return "锁屏状态待核实 · 暂停控制";
        if(locked){
            if(!add)return stream.optBoolean("busy")?"Mac 已锁屏 · 执行中，仅可查看":"Mac 已锁屏 · 仅可查看";
            return "attached".equals(mode)?"Mac 已锁屏 · 原生通道可用":"Mac 已锁屏 · 可尝试续接";
        }
        if("desktop".equals(mode))return "桌面可控制";
        if("attached".equals(mode))return add?"原会话可操作":"仅可查看";
        if("resume".equals(mode))return "可尝试续接";
        return "readOnly".equals(mode)?"当前会话只读":"";
    }
    static String progress(JSONObject t){
        switch(t.optString("delivery")){
            case "unknown":return "unconfirmed".equals(t.optString("queueStatus"))?"已离队 · 取用待核实":"送达待核实 · 不会自动重发";
            case "rejected":return "未发送 · 请手动重试";
            case "cancelled":return "已取消排队";
            case "queued":
                switch(t.optString("queueStatus")){
                    case "missing":return "已排队 · 请在 Mac 打开原会话";
                    case "unknown":return "已排队 · 接收状态待核实";
                    case "busy":return "已排队 · 等待当前轮次结束";
                    case "delayed":return "排队超过 30 秒 · 点此核对或取消";
                    default:return "已排队 · 等待原会话取用";
                }
            case "sent":return "已受理 · 等待原会话回显";
            case "consumed":
                switch(t.optString("phase")){
                    case "running":return "原会话已回显 · 本轮执行中";
                    case "completed":return "原会话已回显 · 本轮已结束";
                    case "interrupted":return "原会话已回显 · 本轮已中断";
                    case "failed":return "原会话已回显 · 本轮失败";
                    default:return "原会话已回显";
                }
            default:return "";
        }
    }
    static Map<String,String> echoes(JSONArray turns){
        Map<String,String> labels=new HashMap<>();
        for(int i=0;i<turns.length();i++){
            JSONObject t=turns.optJSONObject(i);
            if(t!=null&&t.has("echoUid")&&"consumed".equals(t.optString("delivery")))
                labels.put(t.optString("echoUid"),progress(t));
        }
        return labels;
    }
}
