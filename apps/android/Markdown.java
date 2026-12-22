package org.example.companion;

import android.graphics.Typeface;
import android.text.SpannableStringBuilder;
import android.text.Spanned;
import android.text.style.*;
import org.commonmark.ext.gfm.strikethrough.*;
import org.commonmark.ext.gfm.tables.*;
import org.commonmark.node.*;
import org.commonmark.parser.Parser;
import java.util.Arrays;

/** Local-only rendering. Raw HTML is never executed and images never fetch a URL. */
final class Markdown {
    private static final Parser PARSER=Parser.builder().extensions(Arrays.asList(
        TablesExtension.create(),StrikethroughExtension.create())).build();
    private final SpannableStringBuilder out=new SpannableStringBuilder();

    static Node parse(String source){
        return source.isEmpty()||source.length()>120000?null:PARSER.parse(source);
    }
    static CharSequence styled(Node node){
        Markdown md=new Markdown();
        md.visit(node,0);
        return md.out;
    }
    static String plain(String source){return render(source).toString();}
    static CharSequence render(String source){
        try{
            Node doc=parse(source);
            return doc==null?source:styled(doc);
        }catch(RuntimeException|StackOverflowError e){
            return source;
        }
    }
    private void span(int start,Object style){
        if(start<out.length())out.setSpan(style,start,out.length(),Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
    }
    private void code(String value){
        int start=out.length();
        out.append(value.endsWith("\n")?value.substring(0,value.length()-1):value);
        span(start,new TypefaceSpan("monospace"));
        span(start,new RelativeSizeSpan(.92f));
        span(start,new BackgroundColorSpan(0x277e799b));
    }
    private void list(ListBlock list,int depth){
        boolean ordered=list instanceof OrderedList;
        int number=ordered?((OrderedList)list).getMarkerStartNumber():0;
        for(Node item=list.getFirstChild();item!=null;item=item.getNext()){
            if(item.getPrevious()!=null)out.append('\n');
            for(int i=0;i<depth;i++)out.append("    ");
            out.append(ordered?number++ + ".  ":"•  ");
            visit(item,depth+1);
        }
    }
    private void children(Node node,int depth){
        for(Node child=node.getFirstChild();child!=null;child=child.getNext()){
            if(child.getPrevious()!=null){
                if(child instanceof TableCell)out.append(" · ");
                else if(child instanceof TableRow||child instanceof TableBody)out.append('\n');
                else if(child instanceof Block)out.append(node instanceof ListItem?"\n":"\n\n");
            }
            visit(child,depth);
        }
    }
    private void visit(Node node,int depth){
        int start=out.length();
        if(node instanceof Text)out.append(((Text)node).getLiteral());
        else if(node instanceof SoftLineBreak||node instanceof HardLineBreak)out.append('\n');
        else if(node instanceof FencedCodeBlock)code(((FencedCodeBlock)node).getLiteral());
        else if(node instanceof IndentedCodeBlock)code(((IndentedCodeBlock)node).getLiteral());
        else if(node instanceof Code)code(((Code)node).getLiteral());
        else if(node instanceof ThematicBreak)out.append("────────────");
        else if(node instanceof HtmlBlock)out.append(((HtmlBlock)node).getLiteral());
        else if(node instanceof HtmlInline){
            String tag=((HtmlInline)node).getLiteral();
            if(tag.equalsIgnoreCase("<br>")||tag.equalsIgnoreCase("<br/>")||tag.equalsIgnoreCase("<br />"))out.append('\n');
            else out.append(tag);
        }else if(node instanceof ListBlock)list((ListBlock)node,depth);
        else{
            children(node,depth);
            if(node instanceof Heading){
                int level=((Heading)node).getLevel();
                span(start,new RelativeSizeSpan(level==1?1.35f:level==2?1.23f:1.1f));
                span(start,new StyleSpan(Typeface.BOLD));
            }else if(node instanceof StrongEmphasis||node instanceof TableHead)span(start,new StyleSpan(Typeface.BOLD));
            else if(node instanceof Emphasis)span(start,new StyleSpan(Typeface.ITALIC));
            else if(node instanceof Strikethrough)span(start,new StrikethroughSpan());
            else if(node instanceof BlockQuote)span(start,new QuoteSpan(0xffffb49b,5,24));
            else if(node instanceof Link){
                String url=((Link)node).getDestination();
                if(url.startsWith("https://")||url.startsWith("http://"))span(start,new URLSpan(url));
                else span(start,new UnderlineSpan());
            }else if(node instanceof Image&&out.length()==start)out.append("图片");
        }
    }
}
