package org.example.companion;
import java.util.HashMap;
import static org.example.companion.RouteMemory.Step.*;

public class RouteMemoryTest {
    static class Cache implements RouteMemory.Store {
        HashMap<String,String> data=new HashMap<>();
        public String read(String k){return data.get(k);}
        public void write(String k,String v){data.put(k,v);}
    }
    public static void main(String[] args){
        Cache cache=new Cache();
        for(int i=0;i<3;i++){
            RouteMemory m=new RouteMemory(cache,7,i);
            assert !m.allows(PROFILE);
            m.observed(PROFILE,510);
            m.observed(LIBRARY,380);
            m.observed(TRACKS,400);
            if(i>0){m.verified();m.verified();}
        }
        RouteMemory run=new RouteMemory(cache,7,100);
        assert run.allows(PROFILE) && run.delay(PROFILE,680)==408;
        run.observed(PROFILE,480);
        assert run.allows(LIBRARY) && !run.allows(TRACKS);
        run.observed(LIBRARY,340);
        assert run.allows(TRACKS);
        assert !new RouteMemory(null,7,100).allows(PROFILE);
        assert !new RouteMemory(cache,8,100).allows(PROFILE);
        assert !new RouteMemory(cache,7,31*RouteMemory.DAY).allows(PROFILE);
        run.failed(TRACKS);
        RouteMemory blocked=new RouteMemory(cache,7,110);
        assert !blocked.allows(TRACKS) && blocked.cooling(TRACKS);
        assert !new RouteMemory(cache,7,400000).cooling(TRACKS);
        assert cache.data.size()==3;
        assert RouteMemory.Step.named(null)==null && RouteMemory.Step.named("DRAFT")==null;
        for(RouteMemory.Step[] path:new RouteMemory.Step[][]{
            {DELIVERY,FOOD,SORT,NEAREST},{PICKER,PREVIEW,RECEIPT},{SEARCH,RESULTS,CHAT,DRAFT,ECHO}}){
            Cache local=new Cache();
            for(int trial=0;trial<3;trial++){
                RouteMemory flow=new RouteMemory(local,4,trial);
                for(RouteMemory.Step s:path){
                    assert flow.allows(s)==(trial==2);
                    flow.observed(s,300);
                }
                flow.verified();
            }
            RouteMemory flow=new RouteMemory(local,4,4);
            flow.observed(path[0],300);
            assert !flow.allows(path[2]) && flow.allows(path[1]);
            assert flow.delay(path[1],500)==240;
        }
        System.out.println("RouteMemory OK");
    }
}
