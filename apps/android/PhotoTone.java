package org.example.companion;

// Camera sensor orientation and physical clockwise rotation, in degrees.
final class PhotoTone {
    static int rotation(int sensor,int clockwise,boolean front){
        int pose=((clockwise+45)/90*90)%360;
        return (sensor+(front?-pose:pose)+360)%360;
    }

    static int mean(int[] pixels){
        long sum=0;
        for(int i=0;i<pixels.length;i+=13){
            int p=pixels[i];
            sum+=((p>>16&255)*54+(p>>8&255)*183+(p&255)*19)>>8;
        }
        return (int)(sum/((pixels.length+12)/13));
    }
    // Lift shadows only on dim frames. Preserve black and white endpoints.
    static void lift(int[] pixels,int mean){
        if(mean>=95)return;
        double gamma=Math.max(.60,1-(95-mean)*.006);
        int[] lut=new int[256];
        for(int i=0;i<256;i++)lut[i]=(int)Math.round(255*Math.pow(i/255.0,gamma));
        for(int i=0;i<pixels.length;i++){
            int p=pixels[i];
            pixels[i]=0xff000000|lut[p>>16&255]<<16|lut[p>>8&255]<<8|lut[p&255];
        }
    }
}
