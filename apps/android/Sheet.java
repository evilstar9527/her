package org.example.companion;

import android.app.*;
import android.content.DialogInterface;
import android.content.res.ColorStateList;
import android.graphics.*;
import android.graphics.drawable.*;
import android.view.*;
import android.view.inputmethod.*;
import android.widget.*;
import static org.example.companion.Dawn.*;

// One secure surface for in-app decisions. The OS still owns permission prompts.
final class Sheet {
    static final int PAPER=0xfffff8f5, ROSE=0xffffe7e5, SAGE=0xffe1f4ec, AMBER=0xff965312,
        SAND=0xffffefd7, HAIR=0xfff3e8e6, GREY=0xfff5efef, WHITE=Color.WHITE;
    final Activity a;
    final Dialog dialog;
    final LinearLayout body,frame;
    final TextView heading;
    TextView subheading;
    String title="",subtitle="",message="";
    View content;
    String[] choices;
    int selected=-1;
    boolean choiceMode,large,danger;
    DialogInterface.OnClickListener pick;
    final String[] labels=new String[3];
    final DialogInterface.OnClickListener[] actions=new DialogInterface.OnClickListener[3];
    Sheet(Activity owner){
        a=owner;
        dialog=new Dialog(a,android.R.style.Theme_Material_Light_NoActionBar);
        dialog.setOwnerActivity(a);
        dialog.getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        body=box(true);frame=box(true);
        heading=type("",22,INK,true);
    }
    int dp(float v){return Math.round(v*a.getResources().getDisplayMetrics().density);}
    LinearLayout box(boolean vertical){
        LinearLayout l=new LinearLayout(a);
        l.setOrientation(vertical?LinearLayout.VERTICAL:LinearLayout.HORIZONTAL);
        if(!vertical)l.setGravity(Gravity.CENTER_VERTICAL);
        return l;
    }
    LinearLayout.LayoutParams flex(){return new LinearLayout.LayoutParams(0,-2,1);}
    GradientDrawable shape(int color,float radius){
        GradientDrawable g=new GradientDrawable();g.setColor(color);g.setCornerRadius(dp(radius));return g;
    }
    Drawable touch(int color,float radius){
        return new RippleDrawable(ColorStateList.valueOf(0x20a43d51),shape(color,radius),shape(WHITE,radius));
    }
    TextView type(String s,int sp,int color,boolean bold){
        TextView t=new TextView(a);t.setText(s);t.setTextSize(sp);t.setTextColor(color);
        t.setTypeface(Typeface.create(Typeface.SANS_SERIF,bold?600:400,false));t.setIncludeFontPadding(false);
        t.setLineSpacing(dp(2),1);return t;
    }
    ImageView icon(int res,int color,int size){
        ImageView i=new ImageView(a);i.setImageResource(res);i.setColorFilter(color);
        i.setScaleType(ImageView.ScaleType.FIT_CENTER);
        i.setLayoutParams(new LinearLayout.LayoutParams(dp(size),dp(size)));return i;
    }
    void gap(LinearLayout l,int n){l.addView(new Space(a),l.getOrientation()==1?1:dp(n),l.getOrientation()==1?dp(n):1);}
    void line(LinearLayout l,int start){
        View v=new View(a);v.setBackgroundColor(HAIR);
        LinearLayout.LayoutParams p=new LinearLayout.LayoutParams(-1,dp(1));p.setMargins(dp(start),0,dp(14),0);l.addView(v,p);
    }
    LinearLayout card(LinearLayout parent){
        LinearLayout card=box(true);card.setBackground(shape(WHITE,19));parent.addView(card,-1,-2);return card;
    }
    void section(LinearLayout parent,String name){
        TextView t=type(name,14,MUTED,true);t.setPadding(dp(4),dp(17),0,dp(9));parent.addView(t);
    }
    TextView chip(String name,int color){
        TextView t=type(name,12,color,true);
        t.setBackground(shape(color==GREEN?SAGE:color==AMBER?SAND:color==ACCENT?ROSE:GREY,20));
        t.setPadding(dp(10),dp(5),dp(10),dp(5));return t;
    }
    Sheet setTitle(String s){title=s;return this;}
    Sheet subtitle(String s){subtitle=s;if(subheading!=null)subheading.setText(s);return this;}
    Sheet setMessage(String s){message=s;return this;}
    Sheet setView(View v){content=v;return this;}
    Sheet full(){large=true;return this;}
    Sheet destructive(){danger=true;return this;}
    Sheet setItems(String[] items,DialogInterface.OnClickListener listener){choices=items;pick=listener;return this;}
    Sheet setSingleChoiceItems(String[] items,int i,DialogInterface.OnClickListener listener){
        selected=i;choiceMode=true;return setItems(items,listener);
    }
    Sheet action(int n,String label,DialogInterface.OnClickListener fn){labels[n]=label;actions[n]=fn;return this;}
    Sheet setPositiveButton(String label,DialogInterface.OnClickListener fn){return action(0,label,fn);}
    Sheet setNegativeButton(String label,DialogInterface.OnClickListener fn){return action(1,label,fn);}
    Sheet setNeutralButton(String label,DialogInterface.OnClickListener fn){return action(2,label,fn);}
    void finish(DialogInterface.OnClickListener fn,int which){
        if(!dialog.isShowing())return;
        dialog.dismiss();if(fn!=null)fn.onClick(dialog,which);
    }
    void list(){
        LinearLayout group=null;
        for(int i=0;i<choices.length;i++){
            int index=i;
            if(group==null||i==3&&menuIcons!=null){
                if(i>0)gap(body,12);
                group=card(body);
            }else line(group,menuIcons==null?16:58);
            LinearLayout row=box(false);row.setMinimumHeight(dp(54));
            row.setPadding(dp(16),dp(10),dp(14),dp(10));
            row.setBackground(touch(i==selected?ROSE:0,16));
            if(menuIcons!=null&&i<menuIcons.length){
                ImageView img=icon(menuIcons[i],i<3?ACCENT:GREEN,30);
                img.setBackground(shape(i<3?ROSE:SAGE,11));img.setPadding(dp(5),dp(5),dp(5),dp(5));
                row.addView(img);gap(row,12);
            }
            row.addView(type(choices[i],16,i==selected?ACCENT:INK,i==selected),flex());
            if(!choiceMode||i==selected)row.addView(icon(choiceMode?R.drawable.ui_check:R.drawable.ui_chevron,choiceMode?ACCENT:MUTED,19));
            row.setSelected(i==selected);row.setOnClickListener(v->finish(pick,index));
            group.addView(row,-1,-2);
        }
    }
    int[] menuIcons;
    Sheet icons(int... icons){menuIcons=icons;return this;}
    void addAction(LinearLayout bar,int n){
        if(labels[n]==null)return;
        if(bar.getChildCount()>0)gap(bar,10);
        TextView t=type(labels[n],16,n==0?WHITE:n==2?ACCENT:MUTED,true);
        t.setGravity(Gravity.CENTER);t.setMinHeight(dp(50));t.setPadding(dp(8),dp(10),dp(8),dp(10));
        t.setBackground(touch(n==0?(danger?0xffb2323d:ACCENT):n==2?ROSE:0xfff2e7e6,17));
        t.setOnClickListener(v->finish(actions[n],-1-n));
        LinearLayout.LayoutParams params=flex();
        if(n==1&&labels[2]==null)params.weight=.65f;
        bar.addView(t,params);
    }
    void show(){
        if(a.isFinishing()||a.isDestroyed())return;
        Window w=dialog.getWindow();
        w.setBackgroundDrawable(new ColorDrawable(0));w.setDecorFitsSystemWindows(false);
        w.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE);
        w.addFlags(WindowManager.LayoutParams.FLAG_DIM_BEHIND);w.setDimAmount(.34f);
        FrameLayout root=new FrameLayout(a);
        root.setOnClickListener(v->dialog.cancel());
        frame.setClickable(true);
        float r=dp(30);
        GradientDrawable bg=new GradientDrawable(GradientDrawable.Orientation.TL_BR,new int[]{0xffffeee7,PAPER,0xfffaf3f6});
        bg.setCornerRadii(new float[]{r,r,r,r,0,0,0,0});frame.setBackground(bg);
        int width=Math.min(dp(560),a.getWindowManager().getCurrentWindowMetrics().getBounds().width());
        FrameLayout.LayoutParams sheet=new FrameLayout.LayoutParams(width,large?-1:-2,Gravity.BOTTOM|Gravity.CENTER_HORIZONTAL);
        root.addView(frame,sheet);
        root.setOnApplyWindowInsetsListener((v,insets)->{
            Insets safe=insets.getInsets(WindowInsets.Type.systemBars()|WindowInsets.Type.displayCutout());
            int ime=insets.getInsets(WindowInsets.Type.ime()).bottom;
            v.setPadding(safe.left,safe.top+dp(12),safe.right,ime);
            frame.setPadding(dp(18),dp(10),dp(18),dp(16)+(ime>0?0:safe.bottom));return insets;
        });
        LinearLayout top=box(false);top.setPadding(dp(4),dp(4),0,dp(14));
        LinearLayout titles=box(true);heading.setText(title);heading.setAccessibilityHeading(true);
        titles.addView(heading);
        if(!subtitle.isEmpty()){gap(titles,4);subheading=type(subtitle,13,MUTED,false);titles.addView(subheading);}
        top.addView(titles,flex());
        ImageView x=icon(R.drawable.ui_close,INK,48);
        x.setPadding(dp(12),dp(12),dp(12),dp(12));x.setContentDescription("关闭");x.setBackground(touch(0x99ffffff,24));
        x.setOnClickListener(v->dialog.cancel());top.addView(x);frame.addView(top,-1,-2);
        if(!message.isEmpty()){
            TextView desc=type(message,16,MUTED,false);desc.setLineSpacing(dp(5),1);
            desc.setPadding(dp(4),0,dp(4),dp(16));body.addView(desc);
        }
        if(choices!=null)list();
        if(content instanceof EditText){
            EditText input=(EditText)content;input.setTextColor(INK);input.setHintTextColor(MUTED);
            GradientDrawable field=shape(WHITE,16);field.setStroke(dp(1),0xffeac8c7);input.setBackground(field);
            input.setTextSize(16);input.setMinHeight(dp(55));input.setMaxLines(5);
            input.setPadding(dp(16),dp(13),dp(16),dp(13));input.setSelection(input.length());
            if(input.isSingleLine()){
                input.setImeOptions(EditorInfo.IME_ACTION_SEARCH);
                input.setOnEditorActionListener((v,id,event)->{
                    if(id!=EditorInfo.IME_ACTION_SEARCH)return false;
                    finish(actions[0],-1);return true;
                });
            }
        }
        if(content!=null)body.addView(content,-1,-2);
        View middle=body;
        if(content instanceof ScrollView){
            body.removeView(content);middle=content;
        }else if(!large){
            ScrollView scroller=new ScrollView(a);scroller.addView(body);middle=scroller;
        }
        frame.addView(middle,new LinearLayout.LayoutParams(-1,large?0:-2,1));
        if(labels[0]!=null||labels[1]!=null||labels[2]!=null){
            LinearLayout bar=box(false);bar.setPadding(0,dp(16),0,0);
            addAction(bar,1);addAction(bar,2);addAction(bar,0);frame.addView(bar,-1,-2);
        }
        dialog.setContentView(root);
        dialog.show();w.setLayout(-1,-1);
        w.getDecorView().getWindowInsetsController().setSystemBarsAppearance(
            WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS,WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS);
        if(content instanceof EditText){
            content.requestFocus();
            content.post(()->{if(dialog.isShowing())w.getInsetsController().show(WindowInsets.Type.ime());});
        }
    }
}
