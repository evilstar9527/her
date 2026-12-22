package org.example.companion;
import java.util.*;

public class WorkspaceTagsTest {
    public static void main(String[] args){
        WorkspaceTags tags=new WorkspaceTags();
        assert tags.filters().size()==1;
        Set<String> one=tags.add(Arrays.asList(" Studio ","STUDIO","other","项目组"));
        assert tags.title(one).equals("Studio / other / 项目组");
        assert tags.filters().size()==4;
        assert one.containsAll(tags.add(Collections.singletonList("studio")));
        assert tags.add(Arrays.asList(null,42," ")).contains(WorkspaceTags.NONE);
        assert !one.contains(WorkspaceTags.NONE);
        assert tags.filters().size()==5;
        assert tags.add(Collections.singletonList("全部")).size()==1;
        assert !tags.add(Collections.singletonList("全部")).contains(WorkspaceTags.ALL);
        assert new WorkspaceTags().filters().size()==1;
    }
}
