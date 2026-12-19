package org.example.companion;

import android.accessibilityservice.AccessibilityService.ScreenshotResult;
import android.graphics.*;
import android.hardware.HardwareBuffer;
import android.util.Base64;
import java.io.ByteArrayOutputStream;

// Temporary in-memory window image. Retain only a thumbnail between calls.
final class WindowFrame {
    final int[] pixels=new int[72*128];
    final String jpeg;
    WindowFrame(ScreenshotResult result,Rect bounds,boolean upload){
        try(HardwareBuffer buffer=result.getHardwareBuffer()){
            Bitmap hw=Bitmap.wrapHardwareBuffer(buffer,result.getColorSpace());
            if(hw==null || hw.getWidth()!=bounds.width() || hw.getHeight()!=bounds.height())
                throw new IllegalArgumentException();
            Bitmap image=hw.copy(Bitmap.Config.ARGB_8888,false);
            hw.recycle();
            Bitmap thumb=Bitmap.createScaledBitmap(image,72,128,true);
            thumb.getPixels(pixels,0,72,0,0,72,128);
            if(thumb!=image)thumb.recycle();
            if(upload){
                ByteArrayOutputStream bytes=new ByteArrayOutputStream();
                if(!image.compress(Bitmap.CompressFormat.JPEG,76,bytes))throw new IllegalArgumentException();
                if(bytes.size()>400000){
                    bytes.reset();
                    int width=Math.min(960,image.getWidth());
                    Bitmap scaled=Bitmap.createScaledBitmap(image,width,image.getHeight()*width/image.getWidth(),true);
                    boolean ok=scaled.compress(Bitmap.CompressFormat.JPEG,65,bytes);
                    if(scaled!=image)scaled.recycle();
                    if(!ok || bytes.size()>400000)throw new IllegalArgumentException();
                }
                jpeg=Base64.encodeToString(bytes.toByteArray(),Base64.NO_WRAP);
            }else jpeg=null;
            image.recycle();
        }
    }
    boolean matches(int[] previous,int x,int y){
        int changed=0;
        for(int i=0;i<pixels.length;i++){
            int a=pixels[i],b=previous[i];
            if(Math.abs(Color.red(a)-Color.red(b))+Math.abs(Color.green(a)-Color.green(b))+
                Math.abs(Color.blue(a)-Color.blue(b))<72)continue;
            if(x>=0 && Math.abs(i%72-x*72/1000)<=2 && Math.abs(i/72-y*128/1000)<=2)return false;
            if(++changed>45)return false;
        }
        return true;
    }
}
