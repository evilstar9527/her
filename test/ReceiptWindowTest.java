package org.example.companion;
import java.util.*;
public final class ReceiptWindowTest {
    public static void main(String[] args){
        ReceiptWindow q=new ReceiptWindow();
        List<String> sent=new ArrayList<>();
        for(int i=0;i<100;i++)q.put("id"+i,"t"+i,"row"+i);
        assert q.drain(0,sent::add)&&sent.size()==16&&q.size()==100;
        assert q.acknowledge("id16:t16")==null;
        assert q.acknowledge("id1")==null;
        assert q.acknowledge("id1:wrong")==null;
        q.put("id1","new","newer");
        assert q.drain(100,sent::add)&&sent.size()==17;
        assert q.acknowledge("id1:t1")==null;
        assert q.acknowledge("id1:new").equals("id1");
        assert q.drain(90100,sent::add)&&sent.size()==33;
        q.reset();
        assert !q.drain(90200,x->false);
        assert q.size()==99;
        for(int i=0;i<100;i++){
            if(i==1)continue;
            assert q.drain(90300,sent::add);
            assert q.acknowledge("id"+i+":t"+i)!=null;
        }
        assert q.size()==0;
        q.put("legacy","","old");
        assert q.drain(90400,sent::add)&&q.acknowledge("legacy")!=null;
        System.out.println("100 receipts, bounded replay, old and stale ACK checks passed");
    }
}
