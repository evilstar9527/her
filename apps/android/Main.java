package org.example.companion;

import android.app.*;
import android.content.*;
import android.graphics.*;
import android.graphics.drawable.*;
import android.os.*;
import android.view.*;
import android.widget.*;

public class Main extends Activity {
    static Main visible;
    static Intent voice(Context c){
        return new Intent(c,Main.class).setAction("org.example.companion.VOICE")
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK|Intent.FLAG_ACTIVITY_CLEAR_TOP|Intent.FLAG_ACTIVITY_NO_ANIMATION);
    }
    boolean started,retry;
    final Handler handler=new Handler(Looper.getMainLooper());
    int dp(int n){return Math.round(n*getResources().getDisplayMetrics().density);}
    boolean redirect(Intent i){
        if(Intent.ACTION_MAIN.equals(i.getAction())){
            startActivity(new Intent(this,Talk.class));
            finish();
            return true;
        }
        if(!"org.example.companion.HISTORY".equals(i.getAction()))return false;
        startActivity(new Intent(this,History.class));
        finish();
        return true;
    }
    protected void onNewIntent(Intent i){
        super.onNewIntent(i);
        if(!redirect(i) && retry)connect();
    }
    public void onCreate(Bundle saved){
        super.onCreate(saved);
        if(redirect(getIntent()))return;
        Window w=getWindow();
        w.setBackgroundDrawable(new ColorDrawable(Color.TRANSPARENT));
        w.addFlags(WindowManager.LayoutParams.FLAG_SECURE|WindowManager.LayoutParams.FLAG_ALT_FOCUSABLE_IM|WindowManager.LayoutParams.FLAG_DIM_BEHIND);
        w.setDimAmount(.08f);
        w.setGravity(Gravity.BOTTOM|Gravity.CENTER_HORIZONTAL);
        w.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_STATE_ALWAYS_HIDDEN);
        setFinishOnTouchOutside(false);
        w.clearFlags(WindowManager.LayoutParams.FLAG_DIM_BEHIND);
        w.addFlags(WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL);
        if(VoiceBar.floating==null)setContentView(new VoiceBar(this));
        w.setLayout(dp(124),dp(64));
        WindowManager.LayoutParams p=w.getAttributes();
        p.y=dp(28);w.setAttributes(p);
    }
    void expand(){
        startActivity(new Intent(this,Talk.class).setAction("org.example.companion.EXPAND"));
        finish();
    }
    protected void onResume(){
        super.onResume();
        if(started || isFinishing())return;
        android.util.Log.i("CompanionPower","voice resumed");
        started=true;
        visible=this;
        connect();
        if(!isFinishing())refresh();
    }
    void connect(){
        retry=false;
        if(getSystemService(KeyguardManager.class).isKeyguardLocked()){finish();return;}
        if(Call.live==null){
            if(!Talk.consented(this) || checkSelfPermission(android.Manifest.permission.RECORD_AUDIO)!=0){
                expand();return;
            }
            Call.status="正在连接";
            try{startForegroundService(new Intent(this,Call.class));}
            catch(RuntimeException e){Call.status="无法启动麦克风";}
        }
    }
    void refresh(){
        if(isFinishing())return;
        if(Call.live!=null && !Call.live.ended && VoiceBar.show()){finish();return;}
        if(Call.live==null && !"正在连接".equals(Call.status)){
            if("通话已结束".equals(Call.status)){finish();return;}
            if(!retry)Toast.makeText(this,Call.status+"，点麦克风重试",Toast.LENGTH_SHORT).show();
            retry=true;
        }
        handler.postDelayed(this::refresh,150);
    }
    protected void onStop(){
        if(visible==this)visible=null;
        handler.removeCallbacksAndMessages(null);
        if(!isFinishing())finish();
        super.onStop();
    }
}
