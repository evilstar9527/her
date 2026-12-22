package org.example.companion;
import java.util.Arrays;

public class OptionEvidenceTest {
    static boolean eligible(String... labels){
        return OptionEvidence.free(Arrays.asList(labels),"选项甲","单份","增加");
    }
    public static void main(String[] args){
        assert eligible("选项甲","单份","¥","0","增加");
        assert eligible("增加","￥0.00","单份","选项甲");
        assert !eligible("增加","0","单份","选项甲");
        assert !eligible("选项甲","单份","¥","0.01","增加");
        assert !eligible("选项甲","选项乙","单份","¥0","增加");
        assert !eligible("选项甲","单份","¥0","增加","增加");
        assert !eligible("选项甲","单份","¥0","增加","¥10");
        assert !eligible("选项乙","单份","¥0","增加");
    }
}
