package org.example.companion;

import android.app.*;
import android.content.*;
import android.graphics.*;
import android.hardware.display.*;
import android.media.*;
import android.media.projection.*;
import android.os.*;
import java.io.ByteArrayOutputStream;
import okhttp3.WebSocket;

// A projection belongs to one live socket. No surface is attached between requests.
public final class SharedScreen extends Service {
    static volatile SharedScreen live;
    private static volatile WebSocket approved;
    private final Handler main=new Handler(Looper.getMainLooper());
    private MediaProjection projection;
    private VirtualDisplay display;
    private ImageReader reader;
    private WebSocket socket;
    private String request;
    private int width,height,dpi;
    static void begin(Activity a,Call call,Intent data){
        approved=call.socket;
        a.startForegroundService(new Intent(a,SharedScreen.class).putExtra("grant",data));
    }
    static void stopSharing(){
        approved=null;
        SharedScreen s=live;
        if(s!=null)s.main.post(s::finish);
    }
    static void cancelFrame(){
        SharedScreen s=live;
        if(s!=null)s.main.post(()->s.complete(null));
    }
    static void frame(Call call,WebSocket w,String prefix){
        SharedScreen s=live;
        if(s==null||call!=Call.live||s.socket!=w){w.send(prefix+"busy");return;}
        s.main.post(()->s.capture(prefix));
    }
    public IBinder onBind(Intent intent){return null;}
    private boolean valid(){
        Call c=Call.live;
        return c!=null && !c.ended && c.ready && !c.muted && !c.interrupted && c.socket==socket
            && !getSystemService(KeyguardManager.class).isDeviceLocked() && getSystemService(PowerManager.class).isInteractive();
    }
    public int onStartCommand(Intent i,int flags,int id){
        if(i==null||"stop".equals(i.getAction())){finish();return START_NOT_STICKY;}
        if(live!=null)return START_NOT_STICKY;
        socket=approved;approved=null;
        if(socket==null||!valid()){stopSelf();return START_NOT_STICKY;}
        try{
            PendingIntent stop=PendingIntent.getService(this,0,new Intent(this,SharedScreen.class).setAction("stop"),PendingIntent.FLAG_IMMUTABLE);
            startForeground(8371,new Notification.Builder(this,"call").setSmallIcon(R.drawable.companion)
                .setContentTitle("her · 通话看屏已开启").setContentText("点此停止共享").setContentIntent(stop).setOngoing(true).build());
            projection=getSystemService(MediaProjectionManager.class).getMediaProjection(Activity.RESULT_OK,(Intent)i.getParcelableExtra("grant"));
            projection.registerCallback(new MediaProjection.Callback(){
                public void onStop(){finish();}
                public void onCapturedContentResize(int w,int h){resize(w,h);}
            },main);
            Rect bounds=getSystemService(android.view.WindowManager.class).getMaximumWindowMetrics().getBounds();
            resize(bounds.width(),bounds.height());
            dpi=getResources().getDisplayMetrics().densityDpi;
            display=projection.createVirtualDisplay("her",width,height,dpi,DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,null,null,main);
            if(display==null)throw new IllegalStateException();
            live=this;
            socket.send("photo:screen-on");
            main.postDelayed(this::finish,300000);
            check();
        }catch(RuntimeException e){finish();}
        return START_NOT_STICKY;
    }
    private void resize(int w,int h){
        if(w<=0||h<=0)return;
        float scale=Math.min(1f,1080f/Math.max(w,h));
        int x=Math.max(1,Math.round(w*scale)),y=Math.max(1,Math.round(h*scale));
        if(x==width&&y==height)return;
        width=x;height=y;
        if(display!=null){
            complete("busy");
            try{display.resize(x,y,dpi);}catch(RuntimeException e){finish();}
        }
    }
    private void check(){
        if(!valid()){finish();return;}
        main.postDelayed(this::check,500);
    }
    private void capture(String prefix){
        if(live!=this||!valid()||request!=null){socket.send(prefix+"busy");return;}
        request=prefix;
        try{
            reader=ImageReader.newInstance(width,height,PixelFormat.RGBA_8888,2);
            reader.setOnImageAvailableListener(r->{
                if(r!=reader||request!=prefix)return;
                try(Image image=r.acquireLatestImage()){
                    if(image==null)return;
                    Image.Plane plane=image.getPlanes()[0];
                    Bitmap raw=Bitmap.createBitmap(plane.getRowStride()/plane.getPixelStride(),height,Bitmap.Config.ARGB_8888);
                    java.nio.ByteBuffer buffer=plane.getBuffer();
                    if(buffer.remaining()<raw.getByteCount()){
                        // Some drivers omit padding after the final scanline.
                        java.nio.ByteBuffer padded=java.nio.ByteBuffer.allocate(raw.getByteCount());
                        padded.put(buffer);padded.rewind();buffer=padded;
                    }
                    raw.copyPixelsFromBuffer(buffer);
                    Bitmap crop=Bitmap.createBitmap(raw,0,0,width,height);
                    if(raw!=crop)raw.recycle();
                    detach();
                    new Thread(()->encode(prefix,crop),"CompanionFrame").start();
                }catch(RuntimeException e){complete("busy");}
            },main);
            display.setSurface(reader.getSurface());
            main.postDelayed(()->{if(request==prefix)complete("busy");},6000);
        }catch(RuntimeException e){complete("busy");}
    }
    private void encode(String prefix,Bitmap bitmap){
        ByteArrayOutputStream bytes=new ByteArrayOutputStream();
        try{
            if(!bitmap.compress(Bitmap.CompressFormat.JPEG,80,bytes)||bytes.size()>768000){
                main.post(()->{if(request==prefix)complete("busy");});return;
            }
            String data=android.util.Base64.encodeToString(bytes.toByteArray(),android.util.Base64.NO_WRAP);
            main.post(()->send(prefix,data,0));
        }finally{bitmap.recycle();}
    }
    private void send(String prefix,String data,int offset){
        if(request!=prefix||live!=this)return;
        if(!valid()){finish();return;}
        int end=Math.min(data.length(),offset+5120);
        if(!socket.send(prefix+"+"+data.substring(offset,end))){finish();return;}
        if(end==data.length())complete("end");
        else main.postDelayed(()->send(prefix,data,end),2);
    }
    private void detach(){
        if(reader==null)return;
        try{display.setSurface(null);}catch(RuntimeException ignored){}
        reader.close();reader=null;
    }
    private void complete(String result){
        detach();
        if(request!=null && result!=null)socket.send(request+result);
        request=null;
    }
    private void finish(){
        main.removeCallbacksAndMessages(null);
        complete(null);
        if(live==this){live=null;socket.send("photo:screen-off");}
        if(display!=null){display.release();display=null;}
        if(projection!=null){projection.stop();projection=null;}
        stopSelf();
    }
    public void onDestroy(){finish();super.onDestroy();}
}
