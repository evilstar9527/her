package org.example.companion;

import android.accessibilityservice.GestureDescription;
import android.graphics.Path;
import android.os.*;
import android.view.Display;
import android.view.accessibility.AccessibilityNodeInfo;
import org.json.JSONObject;
import java.util.function.IntConsumer;

/** Per task. Never accepts shell text, arbitrary key codes or a destination display. */
final class DeviceDriver {
    private int window=-1;
    private String result="initial",method="none";
    boolean enhanced=true;
    void record(String via,String outcome){method=via;result=outcome;}
    JSONObject diagnose(int current,Display display,boolean connected)throws Exception{
        JSONObject d=new JSONObject().put("version",1).put("method",method).put("result",result)
            .put("changedWindow",window!=-1 && current!=window)
            .put("isolated",display!=null && display.getDisplayId()>0).put("connected",connected);
        window=current;
        method="none";result="initial";
        return d;
    }
    boolean perform(AccessibilityNodeInfo node,String op,String value){
        int action;
        Bundle args=null;
        switch(op){
            case "tap": action=AccessibilityNodeInfo.ACTION_CLICK;break;
            case "scroll": action=AccessibilityNodeInfo.ACTION_SCROLL_FORWARD;break;
            case "scrollBack": action=AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD;break;
            case "type":
                action=AccessibilityNodeInfo.ACTION_SET_TEXT;
                args=new Bundle();
                args.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE,value);
                break;
            case "search": action=AccessibilityNodeInfo.AccessibilityAction.ACTION_IME_ENTER.getId();break;
            default: throw new IllegalArgumentException();
        }
        boolean ok=node!=null && node.performAction(action,args);
        record("node",ok?"accepted":"rejected");
        return ok;
    }
    static GestureDescription stroke(Display display,int x,int y,int endY){
        Path path=new Path();
        path.moveTo(x,y);
        if(endY!=y)path.lineTo(x,endY);
        return new GestureDescription.Builder().setDisplayId(display.getDisplayId())
            .addStroke(new GestureDescription.StrokeDescription(path,0,endY==y?70:460)).build();
    }
    // A shell-owned workspace can attest current task ownership even when
    // accessibility still reports the previous window. Only one reply wins.
    static void owner(Messenger host,Display display,String pkg,Handler handler,IntConsumer callback){
        Message request=Message.obtain(null,4);
        Bundle data=new Bundle();
        data.putString("workspace",display.getName());
        data.putString("app",pkg);
        data.putLong("start",SystemClock.elapsedRealtime());
        request.setData(data);
        class Reply implements Runnable {
            boolean finished;
            void accept(int status){
                if(finished)return;
                finished=true;
                handler.removeCallbacks(this);
                callback.accept(status);
            }
            public void run(){accept(-1);}
        }
        Reply reply=new Reply();
        request.replyTo=new Messenger(new Handler(handler.getLooper(),m->{reply.accept(m.what);return true;}));
        handler.postDelayed(reply,600);
        try{host.send(request);}catch(RemoteException e){reply.accept(-1);}
    }
}
