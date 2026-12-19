package org.example.companion;
import java.util.Arrays;

public class PhotoToneTest {
    public static void main(String[] args) {
        assert PhotoTone.rotation(90,0,false)==90;
        assert PhotoTone.rotation(270,0,true)==270;
        assert PhotoTone.rotation(90,270,false)==0;
        assert PhotoTone.rotation(270,270,true)==0;
        assert PhotoTone.rotation(90,90,false)==180;
        assert PhotoTone.rotation(270,90,true)==180;
        assert PhotoTone.rotation(90,354,false)==90;
        int[] pixels=new int[256];
        for(int i=0;i<256;i++)pixels[i]=0xff000000|i*0x010101;
        int[] unchanged=pixels.clone();
        PhotoTone.lift(pixels,PhotoTone.mean(pixels));
        assert Arrays.equals(pixels,unchanged);
        PhotoTone.lift(pixels,32);
        assert pixels[0]==0xff000000 && pixels[255]==0xffffffff;
        assert (pixels[32]&255)>32;
        for(int i=1;i<256;i++)assert (pixels[i]&255)>=(pixels[i-1]&255);
    }
}
