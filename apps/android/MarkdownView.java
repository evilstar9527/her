package org.example.companion;

import android.content.Context;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.text.Layout;
import android.text.SpannableStringBuilder;
import android.view.Gravity;
import android.view.View;
import android.widget.HorizontalScrollView;
import android.widget.LinearLayout;
import android.widget.TextView;
import org.commonmark.ext.gfm.tables.*;
import org.commonmark.node.*;
import java.util.ArrayList;
import static android.view.ViewGroup.LayoutParams.*;

/** Block layout for message bodies. Only tables and preformatted code scroll sideways. */
final class MarkdownView extends LinearLayout {
    private final int size,ink;
    private MarkdownView(Context context,int size,int ink){
        super(context);
        this.size=size;
        this.ink=ink;
        setOrientation(VERTICAL);
    }
    private int dp(int n){return Math.round(n*getResources().getDisplayMetrics().density);}
    private TextView text(CharSequence body,int sp){
        TextView t=new TextView(getContext());
        t.setTextSize(sp);
        t.setTextColor(ink);
        t.setLinkTextColor(0xff963550);
        t.setIncludeFontPadding(false);
        t.setLineSpacing(dp(3),1);
        t.setTextIsSelectable(true);
        t.setText(body);
        return t;
    }
    static View create(Context context,String source,int size,int ink){
        MarkdownView layout=new MarkdownView(context,size,ink);
        try{
            Node doc=Markdown.parse(source);
            if(doc!=null){
                if(!special(doc))return layout.text(Markdown.styled(doc),size);
                layout.blocks(doc);
                return layout;
            }
        }catch(RuntimeException|StackOverflowError ignored){}
        return layout.text(source,size);
    }
    private static boolean special(Node node){
        if(node instanceof TableBlock||node instanceof FencedCodeBlock||node instanceof IndentedCodeBlock)return true;
        for(Node c=node.getFirstChild();c!=null;c=c.getNext())if(special(c))return true;
        return false;
    }
    private void blocks(Node parent){
        int number=parent instanceof OrderedList?((OrderedList)parent).getMarkerStartNumber():0;
        for(Node n=parent.getFirstChild();n!=null;n=n.getNext()){
            View block;
            if(n instanceof TableBlock)block=table(n);
            else if(n instanceof FencedCodeBlock)block=code(((FencedCodeBlock)n).getLiteral());
            else if(n instanceof IndentedCodeBlock)block=code(((IndentedCodeBlock)n).getLiteral());
            else if(n instanceof ListItem||special(n)){
                MarkdownView inner=new MarkdownView(getContext(),size,ink);
                inner.blocks(n);
                if(n instanceof BlockQuote||n instanceof ListItem){
                    LinearLayout row=new LinearLayout(getContext());
                    TextView mark=text(n instanceof BlockQuote?"▏":parent instanceof OrderedList?number++ + ". ":"•  ",size);
                    mark.setTextColor(0xff963550);
                    row.addView(mark,WRAP_CONTENT,WRAP_CONTENT);
                    row.addView(inner,new LayoutParams(0,WRAP_CONTENT,1));
                    block=row;
                }else block=inner;
            }else block=text(Markdown.styled(n),size);
            LayoutParams params=new LayoutParams(MATCH_PARENT,WRAP_CONTENT);
            if(getChildCount()>0)params.topMargin=dp(parent instanceof ListBlock?6:12);
            addView(block,params);
        }
    }
    private void frame(HorizontalScrollView scroll,int color){
        GradientDrawable bg=new GradientDrawable();
        bg.setColor(color);
        bg.setCornerRadius(dp(10));
        bg.setStroke(1,0xffdacdd2);
        scroll.setBackground(bg);
        scroll.setClipToOutline(true);
        scroll.setFillViewport(true);
        scroll.setHorizontalScrollBarEnabled(true);
        scroll.setScrollbarFadingEnabled(false);
        scroll.setScrollBarSize(dp(2));
        scroll.setHorizontalFadingEdgeEnabled(true);
        scroll.setFadingEdgeLength(dp(14));
        scroll.setFocusable(false);
    }
    private View code(String raw){
        HorizontalScrollView scroll=new HorizontalScrollView(getContext());
        frame(scroll,0xfff6f2f4);
        TextView code=text(raw.endsWith("\n")?raw.substring(0,raw.length()-1):raw,size-2);
        code.setTypeface(Typeface.MONOSPACE);
        code.setHorizontallyScrolling(true);
        code.setPadding(dp(12),dp(10),dp(12),dp(10));
        scroll.addView(code,WRAP_CONTENT,WRAP_CONTENT);
        return scroll;
    }
    // Very large results stay readable without creating thousands of TextViews.
    private View records(ArrayList<Node> rows){
        SpannableStringBuilder out=new SpannableStringBuilder();
        ArrayList<CharSequence> labels=new ArrayList<>();
        for(Node c=rows.get(0).getFirstChild();c!=null;c=c.getNext()){
            CharSequence label=Markdown.styled(c);
            labels.add(label.length()>48?label.subSequence(0,48)+"…":label);
        }
        for(int i=1;i<rows.size();i++){
            int index=0;
            if(i>1)out.append("\n\n");
            out.append("#").append(String.valueOf(i));
            for(Node c=rows.get(i).getFirstChild();c!=null;c=c.getNext()){
                out.append("\n");
                if(index<labels.size())out.append(labels.get(index++)).append("  ·  ");
                out.append(Markdown.styled(c));
            }
        }
        return text(out,size-1);
    }
    private View table(Node table){
        ArrayList<Node> rows=new ArrayList<>();
        int columns=0;
        for(Node part=table.getFirstChild();part!=null;part=part.getNext()){
            for(Node row=part.getFirstChild();row!=null;row=row.getNext()){
                rows.add(row);
                if(rows.size()==1)for(Node c=row.getFirstChild();c!=null;c=c.getNext())columns++;
            }
        }
        // Avoid allocating an unbounded number of native views in a ListView item.
        if(columns==0||columns>1000)return text(Markdown.styled(table),size-1);
        if(rows.size()*columns>1000)return records(rows);
        final int[] ideal=new int[columns],minimum=new int[columns];
        LinearLayout grid=new LinearLayout(getContext());
        grid.setOrientation(VERTICAL);
        grid.setBackgroundColor(0xffe6dce0);
        int y=0;
        for(Node row:rows){
            LinearLayout line=new LinearLayout(getContext());
            line.setBaselineAligned(false);
            Node node=row.getFirstChild();
            for(int x=0;x<columns;x++){
                TableCell cell=(TableCell)node;
                TextView t=text(cell==null?"":Markdown.styled(cell),size-1);
                if(y==0){t.setTypeface(Typeface.DEFAULT_BOLD);t.setAccessibilityHeading(true);}
                t.setBackgroundColor(y==0?0xfff6e5e6:y%2==1?0xffffffff:0xfffff9f8);
                TableCell.Alignment align=cell==null?null:cell.getAlignment();
                t.setGravity(Gravity.TOP|(align==TableCell.Alignment.RIGHT?Gravity.RIGHT:
                    align==TableCell.Alignment.CENTER?Gravity.CENTER_HORIZONTAL:Gravity.LEFT));
                t.setPadding(dp(10),dp(9),dp(10),dp(9));
                t.setBreakStrategy(android.text.Layout.BREAK_STRATEGY_SIMPLE);
                int content=(int)Math.ceil(Layout.getDesiredWidth(t.getText(),t.getPaint()))+2*dp(10)+2;
                ideal[x]=Math.max(ideal[x],Math.min(dp(280),Math.max(dp(48),content)));
                minimum[x]=Math.min(ideal[x],Math.round(t.getTextSize()*5)+dp(20));
                LayoutParams lp=new LayoutParams(WRAP_CONTENT,MATCH_PARENT);
                if(x>0)lp.leftMargin=1;
                line.addView(t,lp);
                if(node!=null)node=node.getNext();
            }
            LayoutParams rp=new LayoutParams(WRAP_CONTENT,WRAP_CONTENT);
            if(y++>0)rp.topMargin=1;
            grid.addView(line,rp);
        }
        HorizontalScrollView scroll=new HorizontalScrollView(getContext()){
            int previous=-1;
            @Override protected void onMeasure(int w,int h){
                int width=MeasureSpec.getSize(w);
                if(previous!=width){
                    previous=width;
                    int room=width-getPaddingLeft()-getPaddingRight()-ideal.length+1,flex=0;
                    for(int i=0;i<ideal.length;i++){
                        room-=minimum[i];
                        flex+=ideal[i]-minimum[i];
                    }
                    // Short columns keep their natural width. Share remaining
                    // space by content, with a readable floor for wide tables.
                    int left=Math.max(0,room);
                    for(int x=0;x<ideal.length;x++){
                        int weight=ideal[x]-minimum[x];
                        int extra=flex>0?(int)((long)left*weight/flex):left/(ideal.length-x);
                        int column=room<0?Math.min(ideal[x],Math.max(minimum[x],dp(168))):minimum[x]+extra;
                        for(int y=0;y<grid.getChildCount();y++){
                            View v=((LinearLayout)grid.getChildAt(y)).getChildAt(x);
                            v.getLayoutParams().width=column;
                            v.forceLayout();
                            grid.getChildAt(y).forceLayout();
                        }
                        flex-=weight;
                        left-=extra;
                    }
                    grid.forceLayout();
                }
                super.onMeasure(w,h);
            }
        };
        frame(scroll,0xffffffff);
        scroll.setPadding(1,1,1,1);
        scroll.addView(grid,WRAP_CONTENT,WRAP_CONTENT);
        return scroll;
    }
}
