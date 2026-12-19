package org.example.companion;

import java.nio.ByteBuffer;

// Mono 24 kHz PCM16LE. Process only the next write, so buffered speech
// follows the actual output route and a partial write is never boosted twice.
final class SpeakerGain {
    private static final float MAX_GAIN=2f;
    private final ByteBuffer output=ByteBuffer.allocate(960);
    private final float[] envelope=new float[480];
    private float gain=1;
    void reset(){gain=1;}
    ByteBuffer prepare(ByteBuffer input){
        output.clear();
        int start=input.position(),samples=Math.min(input.remaining()/2,envelope.length);
        float next=gain;
        for(int i=0;i<samples;i++){
            int p=start+2*i;
            int sample=(input.get(p)&255)|(input.get(p+1)<<8);
            // Immediate peak limiting, ~100 ms release. Leave 1 dB headroom.
            next=Math.min(next+(MAX_GAIN-next)/2400f,29200f/Math.max(1,Math.abs(sample)));
            envelope[i]=next;
            int value=Math.round(sample*next);
            output.put((byte)value).put((byte)(value>>8));
        }
        output.flip();
        return output;
    }
    void accepted(int bytes){
        if(bytes>=2)gain=envelope[bytes/2-1];
    }
}
