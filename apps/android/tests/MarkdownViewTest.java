package org.example.companion;

import android.content.Context;
import android.view.Gravity;
import android.view.View;
import android.widget.HorizontalScrollView;
import android.widget.LinearLayout;
import android.widget.TextView;

/** Run on the UI thread with an Activity context. No network or paired account needed. */
public final class MarkdownViewTest {
    private static void measure(View view,int width){
        view.measure(View.MeasureSpec.makeMeasureSpec(width,View.MeasureSpec.EXACTLY),
            View.MeasureSpec.makeMeasureSpec(0,View.MeasureSpec.UNSPECIFIED));
        view.layout(0,0,width,view.getMeasuredHeight());
    }
    private static void check(boolean value){
        if(!value)throw new AssertionError("Markdown block layout");
    }
    public static void run(Context context){
        String source="## 测试\n\n|设备|备注|耗时|\n|---|:---:|---:|\n|Mac||11 ms|\n|安卓|**多行**<br>长内容需要在单元格内换行并保持列对齐|1 s|\n\n"
            +"~~~js\nconst reply = await gateway.prepare('mac', 'codex');\n~~~";
        LinearLayout root=(LinearLayout)MarkdownView.create(context,source,16,0xff412e38);
        int width=Math.round(320*context.getResources().getDisplayMetrics().density);
        measure(root,width);
        HorizontalScrollView table=(HorizontalScrollView)root.getChildAt(1);
        LinearLayout grid=(LinearLayout)table.getChildAt(0);
        check(grid.getChildCount()==3);
        LinearLayout head=(LinearLayout)grid.getChildAt(0),row=(LinearLayout)grid.getChildAt(2);
        check(row.getChildCount()==3&&head.getChildAt(0).isAccessibilityHeading());
        check(((TextView)row.getChildAt(1)).getLineCount()>1);
        check(((TextView)((LinearLayout)grid.getChildAt(1)).getChildAt(1)).length()==0);
        check((((TextView)row.getChildAt(2)).getGravity()&Gravity.HORIZONTAL_GRAVITY_MASK)==Gravity.RIGHT);
        for(int i=0;i<3;i++){
            check(row.getChildAt(i).getLeft()==head.getChildAt(i).getLeft());
            check(row.getChildAt(i).getHeight()==row.getHeight());
        }
        HorizontalScrollView code=(HorizontalScrollView)root.getChildAt(2);
        check(code.canScrollHorizontally(1)&&((TextView)code.getChildAt(0)).getLineCount()==1);
        measure(root,width/2);
        check(table.canScrollHorizontally(1));
        measure(root,width*2);
        check(!table.canScrollHorizontally(1));
        StringBuilder huge=new StringBuilder("|编号|记录|\n|---|---|\n");
        for(int i=0;i<510;i++)huge.append("|").append(i).append("|内容|\n");
        LinearLayout results=(LinearLayout)MarkdownView.create(context,huge.toString(),16,0xff412e38);
        check(((TextView)results.getChildAt(0)).getText().toString().contains("编号  ·  509"));
    }
}
