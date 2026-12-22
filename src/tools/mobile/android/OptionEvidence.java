package org.example.companion;

import java.util.ArrayList;
import java.util.List;

// Only accept one complete offer in one enclosing group. Traversal order
// within the group is irrelevant. Other offers and unexplained prices veto it.
final class OptionEvidence {
    static boolean free(List<String> labels,String requested,String unit,String action){
        List<String> rest=new ArrayList<>(labels);
        if(!rest.remove(requested) || !rest.remove(unit) || !rest.remove(action))return false;
        if(rest.size()==1)return rest.get(0).matches("[¥￥]0([.]0{1,2})?");
        return rest.size()==2 && (rest.remove("¥") || rest.remove("￥")) &&
            rest.get(0).matches("0([.]0{1,2})?");
    }
}
