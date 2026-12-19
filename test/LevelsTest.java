package org.example.companion;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;

public class LevelsTest {
    public static void main(String[] args) {
        ByteBuffer b=ByteBuffer.allocate(480*6).order(ByteOrder.LITTLE_ENDIAN);
        for(int i=0;i<480;i++) {
            b.putShort(i*2,(short)100);
            b.putShort(960+i*2,(short)-8000);
            b.putShort(1920+i*2,(short)1200);
        }
        assert Levels.level(b,0,960)==0;
        assert Levels.level(b,960,960)==1;
        assert Levels.level(b,1920,960)>0 && Levels.level(b,1920,960)<1;
        Levels playback=new Levels();
        b.position(1024);
        playback.append(b,1024);
        b.position(b.limit());
        playback.append(b,b.limit()-1024);
        assert playback.playing(479)==0;
        assert playback.playing(480)==1;
        assert playback.playing(959)==1;
        assert playback.playing(960)<1;
        assert playback.playing(1440)==0;
        playback.clear();
        assert playback.playing(480)==0;
    }
}
