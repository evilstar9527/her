package org.example.companion;

import android.text.Spanned;
import android.text.style.*;
public class MarkdownTest {
    public static void main(String[] args){
        String s="### 结果\n\n**通过** 和 ***重点***\n\n***\n\n- 一\n- 二\n\n1. 检查\n2. 部署\n\n> 引用\n\n[来源](https://example.com) &amp; ~~旧~~\n\n|功能|状态|\n|---|---|\n|聊天|正常|";
        Spanned body=(Spanned)Markdown.render(s);
        String value=body.toString();
        System.out.println(value);
        if(value.contains("###")||value.contains("***")||value.contains("**")||value.contains("](")||value.contains("---")||
           !value.contains("2.  部署")||!value.contains("聊天")||!value.contains("正常")||value.contains("&amp;")||
           body.getSpans(0,body.length(),StyleSpan.class).length<4)throw new AssertionError();
        String code="### literal ***";
        if(!Markdown.plain("```text\n"+code+"\n```").equals(code)||!Markdown.plain("`"+code+"`").equals(code))throw new AssertionError();
        System.out.println("PASS");
    }
}
