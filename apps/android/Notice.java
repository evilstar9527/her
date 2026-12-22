package org.example.companion;

import android.app.Activity;
import android.content.Context;
import android.graphics.drawable.GradientDrawable;
import android.view.*;
import android.widget.*;

// Keep feedback inside the owning activity. A background service has no window.
final class Notice {
    static void show(Context c,String message,boolean longer){
        if(!(c instanceof Activity)){
            Toast.makeText(c,message,longer?Toast.LENGTH_LONG:Toast.LENGTH_SHORT).show();return;
        }
        Activity a=(Activity)c;
        a.runOnUiThread(()->{
            if(a.isFinishing()||a.isDestroyed())return;
            FrameLayout root=a.findViewById(android.R.id.content);
            View old=root.findViewWithTag(Notice.class);
            if(old!=null)root.removeView(old);
            float scale=a.getResources().getDisplayMetrics().density;
            int edge=Math.round(16*scale);
            TextView t=new TextView(a);t.setTag(Notice.class);t.setText(message);
            t.setTextSize(15);t.setTextColor(0xffffffff);t.setLineSpacing(3*scale,1);
            GradientDrawable bg=new GradientDrawable();bg.setColor(Dawn.INK);bg.setCornerRadius(18*scale);
            t.setBackground(bg);t.setPadding(edge,edge*3/4,edge,edge*3/4);t.setElevation(6*scale);
            t.setMaxWidth(Math.round(scale*430));t.setGravity(Gravity.CENTER);
            t.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
            FrameLayout.LayoutParams lp=new FrameLayout.LayoutParams(-2,-2,Gravity.TOP|Gravity.CENTER_HORIZONTAL);
            WindowInsets insets=root.getRootWindowInsets();
            int top=insets==null?edge:insets.getInsets(WindowInsets.Type.systemBars()|WindowInsets.Type.displayCutout()).top;
            lp.setMargins(edge,top+edge,edge,edge);
            root.addView(t,lp);t.setAlpha(0f);t.setTranslationY(-edge);
            t.animate().alpha(1).translationY(0).setDuration(160).start();
            t.setOnClickListener(v->root.removeView(v));
            int time=a.getSystemService(android.view.accessibility.AccessibilityManager.class)
                .getRecommendedTimeoutMillis(longer?5200:3000,android.view.accessibility.AccessibilityManager.FLAG_CONTENT_TEXT);
            t.postDelayed(()->t.animate().alpha(0).setDuration(140).withEndAction(()->root.removeView(t)).start(),time);
        });
    }
}
