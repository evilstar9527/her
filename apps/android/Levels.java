package org.example.companion;

import java.nio.ByteBuffer;
import java.util.Arrays;

// PCM16 little-endian. Sample microphone and speaker independently.
final class Levels {
    static float level(ByteBuffer pcm,int start,int bytes) {
        long energy=0;
        int samples=bytes/2;
        for(int i=0;i<samples;i++){
            int p=start+2*i;
            int v=(pcm.get(p)&255)|(pcm.get(p+1)<<8);
            energy+=v*v;
        }
        if(samples==0)return 0;
        double rms=Math.sqrt((double)energy/samples);
        return (float)Math.min(1,Math.sqrt(Math.max(0,rms-180)/5400));
    }

    // Retain 20 ms buckets of PCM accepted by AudioTrack. Read by playback
    // position, so network prefetch and partial writes cannot animate early.
    private static final int STEP=480;
    private final float[] levels=new float[128];
    private int written;
    void append(ByteBuffer pcm,int bytes){
        int pos=pcm.position()-bytes;
        while(bytes>=2){
            int offset=written%STEP;
            int n=Math.min(bytes/2,STEP-offset);
            int slot=written/STEP%levels.length;
            float value=level(pcm,pos,2*n);
            levels[slot]=offset==0?value:Math.max(levels[slot],value);
            written+=n;pos+=2*n;bytes-=2*n;
        }
    }
    float playing(int head){
        if(head<0 || head>=written || written-head>STEP*levels.length)return 0;
        return levels[head/STEP%levels.length];
    }
    void clear(){written=0;Arrays.fill(levels,0);}
}
