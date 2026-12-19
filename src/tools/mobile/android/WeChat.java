package org.example.companion;

import android.os.Bundle;
import android.icu.text.Transliterator;
import android.view.accessibility.AccessibilityNodeInfo;
import java.util.*;
import android.os.SystemClock;
import org.json.JSONObject;
import static org.example.companion.PhoneActions.str;

// Navigation uses window images. Text and recipient stay bound to the original command.
final class WeChat {
    static final String PKG="com.tencent.mm";
    final String to,body,expected;
    boolean focused,foreground,inspecting;
    private String evidence="none";
    JSONObject receipt(){
        try{
            return new JSONObject().put("version",1)
                .put("operation",viewOnly?"chat.open":lookup?"contacts.search":"messages.send")
                .put("attempted",stage==4).put("evidence",evidence)
                .put("display",foreground||moved?"main":"secondary");
        }catch(org.json.JSONException impossible){throw new IllegalStateException(impossible);}
    }
    final boolean lookup,viewOnly,verifyOnly,directory;
    int unstable;
    String locked(){
        if(stage==4)return "手机已锁屏，发送结果待核实，不会重发。";
        if(moved && viewOnly)return "已在独立屏核对消息并移到主屏，锁屏后未能复核。";
        return "手机已锁定，请解锁后继续。";
    }
    void movedToMain(){
        foreground=true;
        moved=true;
        stage=5;
        // The previous display's bubble is not proof about this window.
        evidence="none";
        unstable=0;
    }
    String timeout(){
        if(stage==4)return "已尝试发送，尚未核实，不会重发。";
        if(viewOnly)return moved?"微信已移到主屏，未能核实聊天页。":"未核实聊天页面，未切屏。";

        if(stage==2)return "微信搜索没有找到唯一匹配的联系人，请核对微信备注名。";
        return "微信聊天标题或输入框没有核对通过，没有发送。";
    }
    int start(PhoneActions a){return 480;}
    boolean observeAgain(PhoneActions a){
        if(SystemClock.elapsedRealtime()>=a.until || !a.unlocked())return false;
        a.frame=null;
        android.util.Log.i("CompanionScreen","reobserve stage="+stage+" redraw="+unstable);
        a.later(Math.min(1150,300+(++unstable)*100));
        return true;
    }
    int afterGesture(){unstable=0;return 480;}
    void showChat(PhoneActions a,int windowId){
        AccessibilityNodeInfo live=foreground?a.focusedWeChat():a.separateRoot();
        if(live==null || live.getWindowId()!=windowId || !PKG.equals(str(live.getPackageName()))){
            if(a.id!=null)a.later(300);
            return;
        }
        evidence=viewOnly?"bubble":"chat";
        a.food.tracker.mark(windowId,"聊天页");
        if(lookup && foreground && a.unlocked() && a.focusedWeChat()!=null){
            a.verified("已在主屏找到文件传输助手，没有发送消息。");return;
        }
        if(!viewOnly || !a.unlocked()){a.finish("无法核实聊天页面。");return;}
        if(verifyOnly){a.verified("已在独立屏聊天页核对消息。");return;}
        if(foreground)a.event("screen-verified:"+a.id);
        if(foreground){a.event("screen-moved:"+a.id);a.finish("已在主屏聊天页核对刚发出的消息。");return;}
        a.handoff(a.id,"已核对聊天页中刚发出的消息。");
    }
    boolean reopened,moved;
    void reopen(PhoneActions a){
        reopened=true;stage=5;
        android.content.Intent launch=a.resolve("微信");
        if(launch==null || !a.unlocked() || (foreground && a.focusedWeChat()==null)){a.finish("微信窗口已变化。");return;}
        launch.addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK|android.content.Intent.FLAG_ACTIVITY_CLEAR_TOP|android.content.Intent.FLAG_ACTIVITY_SINGLE_TOP);
        try{
            a.startActivity(launch,android.app.ActivityOptions.makeBasic().setLaunchDisplayId(a.taskDisplay.getDisplayId()).toBundle());
            a.later(750);
        }catch(Exception e){a.finish("无法返回微信会话列表。");}
    }
    void action(){android.util.Log.i("CompanionScreen","wechat action");}
    int stage,window=-1;
    WeChat(JSONObject request)throws Exception{
        viewOnly=request.optBoolean("viewOnly");
        verifyOnly=viewOnly && request.optBoolean("verifyOnly");
        directory=verifyOnly && request.optBoolean("directory");
        if(viewOnly)stage=5;
        lookup=request.optBoolean("lookup");
        to=request.getString("to");body=request.optString("body","");
        if(viewOnly && (lookup || request.has("expected")))throw new IllegalArgumentException();
        if(lookup && (request.has("body") || request.has("expected")))throw new IllegalArgumentException();
        expected=request.optString("expected","");
        if(!expected.isEmpty() && (!"文件传输助手".equals(to) || !expected.matches("Companion 收信测试 [A-Z]{5}")))
            throw new IllegalArgumentException();
        if(to.isEmpty() || to.length()>20 || (!lookup && body.trim().isEmpty()) || body.length()>100 ||
            (to+body).matches("(?s).*(密码|验证码|口令|[<>@\\p{C}]|[0-9]{6,}|https?:).*"))throw new IllegalArgumentException();
    }
    static final class View {
        ArrayList<AccessibilityNodeInfo> nodes=new ArrayList<>();
        int count;
        boolean bad;
        View(AccessibilityNodeInfo root){walk(root);}
        void walk(AccessibilityNodeInfo n){
            if(n==null || bad)return;
            if(++count>800 || !PKG.equals(str(n.getPackageName())) || n.isPassword()){bad=true;return;}
            if(n.isVisibleToUser() && n.isEnabled())nodes.add(n);
            for(int i=0;i<n.getChildCount() && !bad;i++)walk(n.getChild(i));
        }
        AccessibilityNodeInfo unique(String label){
            AccessibilityNodeInfo found=null;
            for(AccessibilityNodeInfo n:nodes){
                if(n.isEditable() || !(label.equals(str(n.getText())) || label.equals(str(n.getContentDescription()))))continue;
                if(found!=null)return null;
                found=n;
            }
            return found;
        }
        // WeChat may append unread counts or a tab position to the description.
        boolean tab(String name){
            for(AccessibilityNodeInfo n:nodes){
                if(n.isEditable())continue;
                String desc=str(n.getContentDescription());
                if(name.equals(str(n.getText())) || desc.equals(name) || desc.startsWith(name+"，") ||
                    desc.startsWith(name+",") || desc.startsWith(name+" "))return true;
            }
            return false;
        }
        AccessibilityNodeInfo editor(){
            AccessibilityNodeInfo field=null;
            for(AccessibilityNodeInfo n:nodes)if(n.isEditable()){
                if(field!=null || PhoneActions.sensitive(n))return null;
                field=n;
            }
            return field;
        }
    }
    static boolean blank(AccessibilityNodeInfo n){return n.isShowingHintText()||str(n.getText()).isEmpty();}
    boolean fill(AccessibilityNodeInfo n,String text){
        if(!n.refresh() || !blank(n))return false;
        Bundle data=new Bundle();
        data.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE,text);
        boolean ok=n.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT,data);
        if(ok)action();
        return ok;
    }
    // The current input connection is usable only for the focused WeChat
    // editor on the selected display. Never write through the clipboard.
    String searchKey(){
        // Use phonetics for discovery only. Do not replace the requested identity.
        if(to.codePoints().noneMatch(Character::isIdeographic))return to;
        try{
            String latin=Transliterator.getInstance("Han-Latin; NFD; [:Nonspacing Mark:] Remove; NFC; Lower")
                .transliterate(to).replace(" ","");
            if(!latin.isEmpty() && latin.length()<=100)return latin;
        }catch(IllegalArgumentException unavailable){}
        return to;
    }
    boolean input(PhoneActions a,AccessibilityNodeInfo root,String value){
        View view=new View(root);
        if(view.bad || !a.stillHere(root))return false;
        AccessibilityNodeInfo field=view.editor();
        if(field!=null)return fill(field,value);
        android.view.accessibility.AccessibilityWindowInfo w=root.getWindow();
        if(android.os.Build.VERSION.SDK_INT<33 || w==null || !w.isFocused() ||
            w.getDisplayId()!=a.taskDisplay.getDisplayId() || (!foreground && a.focusedWeChat()!=null))return false;
        android.accessibilityservice.InputMethod ime=a.food.getInputMethod();
        if(ime==null)return false;
        android.view.inputmethod.EditorInfo info=ime.getCurrentInputEditorInfo();
        android.accessibilityservice.InputMethod.AccessibilityInputConnection connection=ime.getCurrentInputConnection();
        android.util.Log.i("CompanionScreen","wechat editor="+(info!=null && PKG.equals(info.packageName))+" connected="+(connection!=null));
        if(info==null || !PKG.equals(info.packageName) || connection==null ||
            (info.inputType & 15)!=1 || (info.inputType & 0x80)!=0)return false;
        android.view.inputmethod.SurroundingText around=connection.getSurroundingText(1,1,0);
        android.util.Log.i("CompanionScreen","wechat empty="+(around!=null && around.getText().length()==0));
        if(around==null || around.getText().length()!=0 || !a.stillHere(root) ||
            ime.getCurrentInputEditorInfo()!=info)return false;
        connection.commitText(value,1,null);
        action();
        return true;
    }
    // The cursor may hide a glyph or the field may wrap. Compare the
    // complete editable value locally and transmit only the Boolean.
    boolean exactDraft(PhoneActions a){
        if(stage!=3 || lookup || viewOnly || !a.unlocked())return false;
        AccessibilityNodeInfo root=foreground?a.focusedWeChat():a.separateRoot();
        if(root==null || root.getWindowId()!=window || !PKG.equals(str(root.getPackageName())))return false;
        AccessibilityNodeInfo field=new View(root).editor();
        if(field!=null)return field.refresh() && body.equals(str(field.getText()));
        if(android.os.Build.VERSION.SDK_INT<33 || (!foreground && a.focusedWeChat()!=null))return false;
        android.accessibilityservice.InputMethod ime=a.food.getInputMethod();
        if(ime==null)return false;
        android.view.inputmethod.EditorInfo info=ime.getCurrentInputEditorInfo();
        android.accessibilityservice.InputMethod.AccessibilityInputConnection connection=ime.getCurrentInputConnection();
        if(connection==null || info==null || !PKG.equals(info.packageName) || (info.inputType & 0x80)!=0)return false;
        android.view.inputmethod.SurroundingText text=connection.getSurroundingText(101,101,0);
        return text!=null && body.contentEquals(text.getText()) && ime.getCurrentInputEditorInfo()==info;
    }
    void apply(PhoneActions a,PhoneActions.Page page,AccessibilityNodeInfo root,JSONObject result){
        String op=result.optString("op");
        if(op.equals("ambiguous") && !viewOnly && stage<3){
            a.finish("微信有同音或重名候选，请告诉我准确的微信备注或群名。");return;
        }
        if(viewOnly){
            if(!reopened && op.equals("reopen")){reopen(a);return;}
            if(op.equals("chat")){showChat(a,page.window);return;}
            if(stage!=5 || !op.equals("openChat")){a.later(450);return;}
            stage=6;
        }else if(stage==4){
            if(op.equals("verified") && window==page.window){
                evidence="bubble";
                a.finish(foreground?"已在主屏微信核对发出的消息。":"微信里已出现发出的消息。");
            }else a.later(500);
            return;
        }else if(stage==3){
            if(inspecting && !exactDraft(a)){a.finish("微信里已有其他草稿，已保留，没有发送。");return;}
            if(!op.equals("send") || window!=page.window || lookup){a.later(450);return;}
        }else if(op.equals("inspectDraft") && !lookup && stage==0){
            // Focus for a read, never append or clear an existing draft.
            window=page.window;
            stage=3;
            inspecting=true;
        }else if(op.equals("found") && lookup){
            evidence="chat";a.verified("已在微信找到对应聊天，没有发送消息。");return;
        }else if(op.equals("query") || op.equals("compose")){
            boolean compose=op.equals("compose");
            if(compose && lookup || !compose && stage!=0){a.finish(timeout());return;}
            if(input(a,root,compose?body:searchKey())){
                stage=compose?3:2;
                window=page.window;
                a.step++;
                a.later(500);
                return;
            }
            if(focused){a.later(550);return;}
            focused=true;
        }else if(op.equals("search") || op.equals("back") || op.equals("openChat")){
            focused=false;
            stage=0;
        }else{a.finish(timeout());return;}
        int x=result.optInt("x",-1),y=result.optInt("y",-1);
        if(x<10 || y<10 || x>990 || y>990){a.finish("未核实微信按钮位置。");return;}
        if(op.equals("send") && result.optBoolean("editorProof") && !exactDraft(a)){a.later(350);return;}
        if(op.equals("send"))stage=4; // From here, only observe. Never retry a send.
        action();
        a.gesture(page,page.bounds.left+x*page.bounds.width()/1000,page.bounds.top+y*page.bounds.height()/1000);
    }
}
