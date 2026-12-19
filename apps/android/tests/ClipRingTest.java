package org.example.companion;

public class ClipRingTest {
    public static void main(String[] args){
        ClipRing ring=new ClipRing(64<<20);
        for(int i=0;i<=15*60*15;i++)
            ring.add(i*1000000L/15,i%15==0,new byte[10000]);
        assert ring.frames.getFirst().key;
        assert ring.frames.getFirst().us==600000000L;
        assert ring.clip(30).size()==451;
        assert ring.clip(300).size()==4501;
        assert ring.clip(301).isEmpty();
        ring.clear();
        assert ring.frames.isEmpty() && ring.bytes==0;
        ClipRing small=new ClipRing(25);
        for(int i=0;i<5;i++)small.add(i*1000,i%2==0,new byte[10]);
        assert small.frames.size()==1 && small.frames.getFirst().key && small.bytes<=25;
        small.trim(301000000);
        assert small.frames.isEmpty();
    }
}
