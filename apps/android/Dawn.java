package org.example.companion;

import android.graphics.*;
import android.graphics.drawable.*;
import android.view.*;
import android.widget.*;

final class Dawn {
    static final int INK=0xff412e38, MUTED=0xff79606a, ACCENT=0xffa43d51, GREEN=0xff267461;
    static void apply(Window window, View root, boolean home){
        window.setDecorFitsSystemWindows(false);
        int bars=WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS|WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
        window.getDecorView().getWindowInsetsController().setSystemBarsAppearance(bars,bars);
        root.setBackground(new GradientDrawable(GradientDrawable.Orientation.TL_BR,
            home?new int[]{0xfffff8e9,0xffffded6,0xfff0e5fa,0xfffffaf5}
                :new int[]{0xffffeee6,0xfffff9f6,0xfff4eef9}));
    }
    static void portrait(FrameLayout frame){
        ImageView photo=new ImageView(frame.getContext());
        photo.setScaleType(ImageView.ScaleType.MATRIX);
        photo.addOnLayoutChangeListener((v,l,t,r,b,ol,ot,or,ob)->{
            Drawable art=photo.getDrawable();
            float scale=Math.max((r-l)/(float)art.getIntrinsicWidth(),(b-t)/(float)art.getIntrinsicHeight());
            Matrix crop=new Matrix();crop.setScale(scale,scale);
            crop.postTranslate((r-l-art.getIntrinsicWidth()*scale)/2f,0);
            photo.setImageMatrix(crop);
        });
        photo.setImageResource(R.drawable.portrait);
        photo.setOutlineProvider(new ViewOutlineProvider(){
            public void getOutline(View v,Outline o){o.setOval(0,0,v.getWidth(),v.getHeight());}
        });
        photo.setClipToOutline(true);
        frame.addView(photo,new FrameLayout.LayoutParams(0,0,Gravity.CENTER));
        frame.addOnLayoutChangeListener((v,l,t,r,b,ol,ot,or,ob)->{
            int size=(int)Math.min(218*v.getResources().getDisplayMetrics().density,Math.min((r-l)*.65f,(b-t)*.76f));
            ViewGroup.LayoutParams lp=photo.getLayoutParams();
            if(lp.width!=size){lp.width=lp.height=size;photo.setLayoutParams(lp);}
        });
        frame.setBackground(new Drawable(){
            final Paint p=new Paint(Paint.ANTI_ALIAS_FLAG);
            void star(Canvas c,float x,float y,float s){
                Path a=new Path();a.moveTo(0,-s);
                for(int i=0;i<4;i++){a.quadTo(0,0,s,0);a.transform(rotate);}
                a.offset(x,y);c.drawPath(a,p);
            }
            final Matrix rotate=new Matrix();
            public void draw(Canvas c){
                float x=getBounds().width()/2f,y=getBounds().height()/2f,r=photo.getLayoutParams().width/2f;
                if(r<1)return;
                rotate.setRotate(90);
                p.setStyle(Paint.Style.FILL);
                p.setShader(new RadialGradient(x,y,r*1.29f,0xffffb69c,0x00ffb69c,Shader.TileMode.CLAMP));
                c.drawCircle(x,y,r*1.29f,p);p.setShader(null);
                p.setColor(0xbbffffff);c.drawCircle(x,y,r*1.045f,p);
                p.setStyle(Paint.Style.STROKE);p.setStrokeWidth(r*.012f);
                c.drawCircle(x,y,r*1.13f,p);
                c.save();c.rotate(-24,x,y);c.drawOval(x-r*1.47f,y-r*.79f,x+r*1.47f,y+r*.79f,p);c.restore();
                p.setStyle(Paint.Style.FILL);p.setColor(Color.WHITE);
                star(c,x+r*1.05f,y-r*.76f,r*.15f);star(c,x-r*1.15f,y+r*.49f,r*.10f);
                c.drawCircle(x-r*.95f,y-r*.62f,r*.038f,p);
            }
            public int getOpacity(){return PixelFormat.TRANSLUCENT;}
            public void setAlpha(int a){p.setAlpha(a);}
            public void setColorFilter(ColorFilter f){p.setColorFilter(f);}
        });
    }
}
