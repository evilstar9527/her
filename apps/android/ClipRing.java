package org.example.companion;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.List;

// Retain complete H.264 groups of pictures. Never export a dependent first frame.
final class ClipRing {
    static final long WINDOW=300_000_000L;
    static final class Frame {
        final long us;
        final boolean key;
        final byte[] data;
        Frame(long t,boolean k,byte[] b){us=t;key=k;data=b;}
    }
    final ArrayDeque<Frame> frames=new ArrayDeque<>();
    final int limit;
    int bytes;
    ClipRing(int limit){this.limit=limit;}
    void add(long us,boolean key,byte[] data){
        if(!frames.isEmpty()&&frames.getLast().us>=us)return;
        frames.addLast(new Frame(us,key,data));bytes+=data.length;
        trim(us);
    }
    void trim(long us){
        while(!frames.isEmpty() && (us-frames.getFirst().us>WINDOW || bytes>limit || !frames.getFirst().key))
            bytes-=frames.removeFirst().data.length;
    }
    List<Frame> clip(int seconds){
        List<Frame> out=new ArrayList<>();
        if(frames.isEmpty()||seconds<1||seconds>300)return out;
        long earliest=frames.getLast().us-seconds*1_000_000L;
        for(Frame f:frames)if(f.us>=earliest && (!out.isEmpty()||f.key))out.add(f);
        return out;
    }
    void clear(){frames.clear();bytes=0;}
}
