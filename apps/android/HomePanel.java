package org.example.companion;

import android.app.Activity;
import android.content.Intent;
import android.graphics.*;
import android.graphics.drawable.*;
import android.view.*;
import android.widget.*;
import java.util.function.IntConsumer;

// Shared bottom navigation for the three top-level destinations.
final class HomePanel extends LinearLayout {
    static final int TALK=-1, HISTORY=0, TASKS=4;
    private static final int[] pages={TALK,HISTORY,TASKS};
    private final TextView[] labels=new TextView[pages.length];
    private final ImageView[] icons=new ImageView[pages.length];
    private int selected;

    HomePanel(Activity owner,int current,IntConsumer change){
        super(owner);
        setBackgroundColor(0xfafffbfa);
        setElevation(dp(3));
        setOnApplyWindowInsetsListener((v,w)->{
            Insets safe=w.getInsets(WindowInsets.Type.systemBars()|WindowInsets.Type.displayCutout());
            setPadding(safe.left,dp(6),safe.right,safe.bottom+dp(6));
            return w;
        });
        String[] names={"对话","记录","任务"};
        int[] glyphs={R.drawable.ui_wave,R.drawable.ui_history,R.drawable.ui_tasks};
        for(int i=0;i<pages.length;i++){
            int page=pages[i];
            LinearLayout button=new LinearLayout(owner);
            button.setOrientation(VERTICAL);button.setGravity(Gravity.CENTER);
            button.setBackgroundResource(android.R.drawable.list_selector_background);
            button.setContentDescription(names[i]);
            button.setOnClickListener(v->{
                if(page==selected)return;
                if(page==TALK){
                    owner.startActivity(new Intent(owner,Talk.class).addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP|Intent.FLAG_ACTIVITY_SINGLE_TOP|Intent.FLAG_ACTIVITY_NO_ANIMATION));
                    owner.finish();
                    owner.overridePendingTransition(0,0);
                }else change.accept(page);
            });
            ImageView icon=icons[i]=new ImageView(owner);
            icon.setImageResource(glyphs[i]);icon.setPadding(0,dp(4),0,dp(4));
            button.addView(icon,dp(58),dp(31));
            TextView label=labels[i]=new TextView(owner);
            label.setText(names[i]);label.setTextSize(12);label.setGravity(Gravity.CENTER);
            label.setImportantForAccessibility(IMPORTANT_FOR_ACCESSIBILITY_NO);
            button.addView(label,-1,-2);
            addView(button,new LayoutParams(0,-2,1));
        }
        select(current);
    }
    int dp(int n){return Math.round(n*getResources().getDisplayMetrics().density);}
    void select(int page){
        selected=page;
        for(int i=0;i<pages.length;i++){
            boolean active=pages[i]==page;
            getChildAt(i).setSelected(active);
            int tint=active?Dawn.ACCENT:Dawn.MUTED;
            icons[i].setColorFilter(tint);
            GradientDrawable highlight=new GradientDrawable();
            highlight.setColor(0xfffce0dd);highlight.setCornerRadius(dp(18));
            icons[i].setBackground(active?highlight:null);
            labels[i].setTextColor(tint);labels[i].setTypeface(active?Typeface.DEFAULT_BOLD:Typeface.DEFAULT);
        }
    }
    void attach(LinearLayout content){
        LinearLayout shell=new LinearLayout(getContext());shell.setOrientation(VERTICAL);
        shell.addView(content,new LayoutParams(-1,0,1));
        shell.addView(this,-1,-2);
        ((Activity)getContext()).setContentView(shell);
    }
}
