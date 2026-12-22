package org.example.companion;

import android.app.*;
import android.content.*;
import android.graphics.*;
import android.graphics.drawable.*;
import android.os.*;
import android.view.*;
import android.widget.*;

// The call owns the lifetime. The accessibility service supplies an overlay
// token so the controls need neither activity focus nor a new permission.
final class VoiceBar extends LinearLayout {
    static VoiceBar floating;
    WindowManager wm;
    WindowManager.LayoutParams params;
    static int offsetX,offsetY;
    ImageButton mic,logo;
    final MicGlyph glyph=new MicGlyph();
    float pulse;
    boolean recording;
    final Paint dot=new Paint(Paint.ANTI_ALIAS_FLAG);
    @Override protected void dispatchDraw(Canvas canvas){
        super.dispatchDraw(canvas);
        if(recording){
            dot.setColor(0xff211b21);canvas.drawCircle(dp(53),dp(12),dp(6),dot);
            dot.setColor(0xffff4646);canvas.drawCircle(dp(53),dp(12),dp(4),dot);
        }
    }
    static class MicGlyph extends Drawable {
        final Paint paint=new Paint(Paint.ANTI_ALIAS_FLAG);
        final Path capsule=new Path();
        float fill;
        MicGlyph(){
            capsule.addRoundRect(9,2,21,20,6,6,Path.Direction.CW);
            paint.setStrokeCap(Paint.Cap.ROUND);
        }
        void update(float target){
            float next=target==0 && fill<.015f?0:fill+(target-fill)*(target>fill?.68f:.28f);
            if(fill!=next){fill=next;invalidateSelf();}
        }
        public void draw(Canvas canvas){
            Rect b=getBounds();
            int save=canvas.save();
            canvas.translate(b.left,b.top);
            canvas.scale(b.width()/30f,b.height()/30f);
            paint.setColor(0xff271c25);
            paint.setStyle(Paint.Style.STROKE);
            paint.setStrokeWidth(2.2f);
            canvas.drawArc(5.5f,4,24.5f,23,0,180,false,paint);
            canvas.drawLine(15,23,15,27.5f,paint);
            paint.setStyle(Paint.Style.FILL);
            canvas.drawPath(capsule,paint);
            if(fill>0){
                canvas.clipPath(capsule);
                paint.setColor(0xff54f0a0);
                float height=3+13*fill;
                canvas.drawRoundRect(10.5f,18.5f-height,19.5f,18.5f,4.5f,4.5f,paint);
            }
            canvas.restoreToCount(save);
        }
        public void setAlpha(int a){paint.setAlpha(a);}
        public void setColorFilter(ColorFilter filter){paint.setColorFilter(filter);}
        public int getOpacity(){return PixelFormat.TRANSLUCENT;}
    }
    final Handler handler=new Handler(Looper.getMainLooper());
    int dp(int n){return Math.round(n*getContext().getResources().getDisplayMetrics().density);}
    GradientDrawable surface(int color,int radius){
        GradientDrawable g=new GradientDrawable();g.setColor(color);g.setCornerRadius(dp(radius));return g;
    }
    ImageButton icon(int resource,String label,int inset){
        ImageButton b=new ImageButton(getContext());
        b.setImageResource(resource);b.setContentDescription(label);
        b.setPadding(dp(inset),dp(inset),dp(inset),dp(inset));
        b.setScaleType(ImageView.ScaleType.FIT_CENTER);
        b.setBackground(new RippleDrawable(android.content.res.ColorStateList.valueOf(0x33ffffff),
            surface(resource==R.drawable.mic?0xffffb69b:0xff851638,24),surface(Color.WHITE,24)));
        return b;
    }
    VoiceBar(Context context){
        super(context);
        setGravity(Gravity.CENTER_VERTICAL);
        GradientDrawable shell=surface(0xfa1e1b24,34);
        shell.setStroke(dp(1),0x29ffffff);
        setBackground(shell);setPadding(dp(9),dp(8),dp(9),dp(8));
        logo=icon(R.drawable.warm_window,"打开 her 通话",0);
        logo.setOnClickListener(v->getContext().startActivity(new Intent(getContext(),Talk.class)
            .setAction("org.example.companion.EXPAND").addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)));
        addView(logo,dp(48),dp(48));
        mic=icon(R.drawable.mic,"麦克风",8);
        mic.setImageDrawable(glyph);
        mic.setOnClickListener(v->{
            Call call=Call.live;
            if(call!=null && !call.ended)call.toggleMute();
            else if(getContext() instanceof Main)((Main)getContext()).connect();
        });
        mic.setOnLongClickListener(v->{
            if(Call.live!=null)Call.live.finish("通话已结束");
            if(getContext() instanceof Main)((Main)getContext()).finish();
            return true;
        });
        LinearLayout.LayoutParams button=new LinearLayout.LayoutParams(dp(48),dp(48));
        button.leftMargin=dp(10);
        addView(mic,button);
    }
    static boolean show(){
        if(floating!=null)return true;
        PowerBridge host=PowerBridge.active;
        if(host==null || Call.live==null || Call.live.ended)return false;
        try{
            VoiceBar bar=new VoiceBar(host);
            bar.wm=host.getSystemService(WindowManager.class);
            bar.params=new WindowManager.LayoutParams(bar.dp(124),bar.dp(64),
                WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE|WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL|
                WindowManager.LayoutParams.FLAG_SECURE,PixelFormat.TRANSLUCENT);
            bar.params.gravity=Gravity.BOTTOM|Gravity.CENTER_HORIZONTAL;
            bar.params.setTitle("her VoiceBar");
            bar.params.x=offsetX;
            bar.params.y=offsetY==0?bar.dp(28):offsetY;
            bar.wm.addView(bar,bar.params);
            floating=bar;
            android.util.Log.i("CompanionPower","voice bar attached");
            return true;
        }catch(RuntimeException e){
            android.util.Log.w("CompanionPower","overlay unavailable "+e.getClass().getSimpleName());
            return false;
        }
    }
    static void hide(){
        VoiceBar bar=floating;
        floating=null;
        if(bar!=null)try{bar.wm.removeViewImmediate(bar);}catch(RuntimeException ignored){}
    }
    float downX,downY;
    int originX,originY;
    boolean dragging;
    @Override public boolean onInterceptTouchEvent(MotionEvent e){
        if(params==null)return false;
        if(e.getActionMasked()==MotionEvent.ACTION_DOWN){
            dragging=false;downX=e.getRawX();downY=e.getRawY();originX=params.x;originY=params.y;
        }else if(e.getActionMasked()==MotionEvent.ACTION_MOVE && Math.hypot(e.getRawX()-downX,e.getRawY()-downY)>
                 ViewConfiguration.get(getContext()).getScaledTouchSlop())dragging=true;
        return dragging;
    }
    @Override public boolean onTouchEvent(MotionEvent e){
        if(params==null)return super.onTouchEvent(e);
        if(dragging && e.getActionMasked()==MotionEvent.ACTION_MOVE){
            Rect r=wm.getCurrentWindowMetrics().getBounds();
            int maxX=Math.max(0,(r.width()-getWidth())/2);
            params.x=offsetX=Math.min(maxX,Math.max(-maxX,originX+Math.round(e.getRawX()-downX)));
            params.y=offsetY=Math.max(0,Math.min(r.height()-getHeight()-dp(48),originY-Math.round(e.getRawY()-downY)));
            if(isAttachedToWindow())wm.updateViewLayout(this,params);
        }
        return true;
    }
    @Override protected void onAttachedToWindow(){super.onAttachedToWindow();refresh();}
    @Override protected void onDetachedFromWindow(){handler.removeCallbacksAndMessages(null);super.onDetachedFromWindow();}
    void refresh(){
        Call call=Call.live;
        boolean muted=call!=null && call.muted;
        boolean ready=call!=null && call.ready && call.mic!=null && !call.ended;
        mic.setAlpha(ready && !muted?1f:.48f);
        mic.setContentDescription(muted?"取消静音":ready?"轻点静音，长按挂断":Call.status);
        boolean live=ready && !muted;
        if(!live && glyph.fill!=0){glyph.fill=0;glyph.invalidateSelf();}
        if(recording!=(live&&call.vision!=null)){
            recording=live&&call.vision!=null;
            logo.setContentDescription(recording?"正在循环录像，打开 her 停止":"打开 her 通话");
            invalidate();
        }
        glyph.update(live?call.inputLevel:0);
        float volume=live?call.outputLevel:0;
        if(!live || call.quiet || call.frames==0)pulse=0;
        else pulse+=(volume-pulse)*(volume>pulse?.56f:.23f);
        if(pulse<.008f)pulse=0;
        float size=1f+.22f*pulse;
        logo.setScaleX(size);
        logo.setScaleY(size);
        handler.postDelayed(this::refresh,live?32:150);
    }
}
