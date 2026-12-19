package org.example.companion;

import android.app.KeyguardManager;
import android.graphics.ImageFormat;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Matrix;
import android.view.OrientationEventListener;
import java.io.ByteArrayOutputStream;
import android.hardware.camera2.*;
import android.media.Image;
import android.media.ImageReader;
import android.os.*;
import android.util.Base64;
import android.util.Size;
import android.view.Surface;
import android.view.WindowManager;
import java.util.Arrays;
import okhttp3.WebSocket;

// One still per request. All camera callbacks are serialized off the audio/UI threads.
final class Snapshot {
    private final Call call;
    private final WebSocket socket;
    private final String prefix;
    private final boolean front;
    private final HandlerThread thread=new HandlerThread("CompanionStill");
    private Handler handler;
    private CameraDevice camera;
    private CameraCaptureSession session;
    private ImageReader reader;
    private ImageReader previewReader;
    private OrientationEventListener pose;
    private volatile int clockwise;
    private boolean capturing;
    private int frames,stable;
    private final long started=SystemClock.elapsedRealtime();
    private Surface preview;
    private volatile boolean cancelled;
    private boolean done;
    private int orientation;

    Snapshot(Call c,WebSocket w,String id,boolean front){
        call=c;socket=w;prefix="photo:"+id+":";this.front=front;
    }
    void start(){
        thread.start();
        handler=new Handler(thread.getLooper());
        handler.postDelayed(()->finish("timeout"),6500);
        handler.post(this::open);
    }
    void cancel(){cancelled=true;handler.post(()->finish(null));}
    private boolean allowed(){
        return !cancelled && !call.ended && call.ready && !call.muted && !call.interrupted &&
            call.socket==socket && call.getSystemService(PowerManager.class).isInteractive() &&
            !call.getSystemService(KeyguardManager.class).isKeyguardLocked();
    }
    private void open(){
        try{
            if(!allowed()){finish("locked");return;}
            if(call.checkSelfPermission(android.Manifest.permission.CAMERA)!=0){finish("permission");return;}
            CameraManager manager=call.getSystemService(CameraManager.class);
            for(String id:manager.getCameraIdList()){
                CameraCharacteristics info=manager.getCameraCharacteristics(id);
                int facing=front?CameraCharacteristics.LENS_FACING_FRONT:CameraCharacteristics.LENS_FACING_BACK;
                if(!Integer.valueOf(facing).equals(info.get(CameraCharacteristics.LENS_FACING)))continue;
                int rotation=call.getSystemService(WindowManager.class).getDefaultDisplay().getRotation()*90;
                clockwise=(360-rotation)%360;
                orientation=info.get(CameraCharacteristics.SENSOR_ORIENTATION);
                pose=new OrientationEventListener(call){
                    public void onOrientationChanged(int angle){if(angle!=ORIENTATION_UNKNOWN)clockwise=angle;}
                };
                if(pose.canDetectOrientation())pose.enable();
                android.hardware.camera2.params.StreamConfigurationMap map=info.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP);
                Size still=closest(map.getOutputSizes(ImageFormat.JPEG),1024);
                Size small=closest(map.getOutputSizes(ImageFormat.YUV_420_888),640);
                previewReader=ImageReader.newInstance(small.getWidth(),small.getHeight(),ImageFormat.YUV_420_888,2);
                // Drain preview buffers so auto-exposure keeps receiving fresh frames.
                previewReader.setOnImageAvailableListener(r->{
                    if(done || r!=previewReader)return;
                    try(Image ignored=r.acquireLatestImage()){}
                },handler);
                preview=previewReader.getSurface();
                reader=ImageReader.newInstance(still.getWidth(),still.getHeight(),ImageFormat.JPEG,2);
                reader.setOnImageAvailableListener(this::receive,handler);
                manager.openCamera(id,new CameraDevice.StateCallback(){
                    public void onOpened(CameraDevice device){
                        if(done){device.close();return;}
                        camera=device;
                        try{configure();}catch(Exception e){finish("busy");}
                    }
                    public void onDisconnected(CameraDevice d){d.close();finish("busy");}
                    public void onError(CameraDevice d,int n){d.close();finish("busy");}
                },handler);
                return;
            }
        }catch(Exception e){finish("busy");return;}
        finish("missing");
    }
    private static Size closest(Size[] options,int width){
        Size best=options[0];
        for(Size s:options)if(Math.abs(s.getWidth()-width)<Math.abs(best.getWidth()-width))best=s;
        return best;
    }
    private void configure() throws CameraAccessException {
        camera.createCaptureSession(Arrays.asList(preview,reader.getSurface()),new CameraCaptureSession.StateCallback(){
            public void onConfigureFailed(CameraCaptureSession s){finish("busy");}
            public void onConfigured(CameraCaptureSession s){
                if(done){s.close();return;}
                session=s;
                try{
                    CaptureRequest.Builder b=camera.createCaptureRequest(CameraDevice.TEMPLATE_PREVIEW);
                    b.addTarget(preview);
                    s.setRepeatingRequest(b.build(),new CameraCaptureSession.CaptureCallback(){
                        public void onCaptureCompleted(CameraCaptureSession session,CaptureRequest req,TotalCaptureResult result){
                            if(done || capturing)return;
                            Integer ae=result.get(CaptureResult.CONTROL_AE_STATE);
                            Integer af=result.get(CaptureResult.CONTROL_AF_STATE);
                            boolean exposed=ae!=null && (ae==CaptureResult.CONTROL_AE_STATE_CONVERGED ||
                                ae==CaptureResult.CONTROL_AE_STATE_FLASH_REQUIRED);
                            boolean scanning=af!=null && (af==CaptureResult.CONTROL_AF_STATE_PASSIVE_SCAN ||
                                af==CaptureResult.CONTROL_AF_STATE_ACTIVE_SCAN);
                            stable=exposed && !scanning?stable+1:0;
                            if(++frames>=6 && stable>=3)take();
                        }
                    },handler);
                    handler.postDelayed(Snapshot.this::take,1800);
                }catch(Exception e){finish("busy");}
            }
        },handler);
    }
    private void take(){
        if(done || capturing)return;
        capturing=true;
        try{
            if(!allowed()){finish("locked");return;}
            session.stopRepeating();
            CaptureRequest.Builder b=camera.createCaptureRequest(CameraDevice.TEMPLATE_STILL_CAPTURE);
            b.addTarget(reader.getSurface());
            orientation=PhotoTone.rotation(orientation,clockwise,front);
            b.set(CaptureRequest.JPEG_ORIENTATION,0);
            b.set(CaptureRequest.JPEG_QUALITY,(byte)92);
            session.capture(b.build(),null,handler);
        }catch(Exception e){finish("busy");}
    }
    private void receive(ImageReader source){
        if(done)return;
        byte[] jpg;
        try(Image image=source.acquireLatestImage()){
            if(image==null)return;
            java.nio.ByteBuffer buf=image.getPlanes()[0].getBuffer();
            if(buf.remaining()>4000000){finish("size");return;}
            jpg=new byte[buf.remaining()];
            buf.get(jpg);

        }catch(Exception e){finish("busy");return;}
        release();
        try{
            if(!allowed()){finish("locked");return;}
            BitmapFactory.Options opts=new BitmapFactory.Options();
            opts.inMutable=true;
            Bitmap raw=BitmapFactory.decodeByteArray(jpg,0,jpg.length,opts);
            // Bound processing and upload costs even when the smallest
            // supported camera JPEG is larger than the requested size.
            int longest=Math.max(raw.getWidth(),raw.getHeight());
            if(longest>1280){
                float scale=1280f/longest;
                Bitmap small=Bitmap.createScaledBitmap(raw,Math.round(raw.getWidth()*scale),
                    Math.round(raw.getHeight()*scale),true);
                raw.recycle();
                raw=small;
            }
            int w=raw.getWidth(),h=raw.getHeight();
            int[] pixels=new int[w*h];
            raw.getPixels(pixels,0,w,0,0,w,h);
            int before=PhotoTone.mean(pixels);
            PhotoTone.lift(pixels,before);
            if(before<95){
                if(!raw.isMutable()){
                    Bitmap edit=raw.copy(Bitmap.Config.ARGB_8888,true);
                    raw.recycle();
                    raw=edit;
                }
                raw.setPixels(pixels,0,w,0,0,w,h);
            }
            Matrix matrix=new Matrix();
            matrix.setRotate(orientation);
            Bitmap upright=Bitmap.createBitmap(raw,0,0,w,h,matrix,true);
            if(raw!=upright)raw.recycle();
            ByteArrayOutputStream out=new ByteArrayOutputStream();
            upright.compress(Bitmap.CompressFormat.JPEG,84,out);
            android.util.Log.i("CompanionStill","front="+front+" rotation="+orientation+" size="+upright.getWidth()+"x"+upright.getHeight()+
                    " frames="+frames+" stable="+stable+" luma="+before+"->"+PhotoTone.mean(pixels)+
                    " bytes="+out.size()+" elapsedMs="+(SystemClock.elapsedRealtime()-started));
            upright.recycle();
            if(out.size()>768000){finish("size");return;}
            upload(Base64.encodeToString(out.toByteArray(),Base64.NO_WRAP),0);
        }catch(RuntimeException e){finish("busy");}
    }
    private void upload(String data,int i){
        if(done)return;
        if(!allowed()){finish("locked");return;}
        if(i>=data.length()){finish("end");return;}
        // Leave room between chunks for live microphone frames.
        int next=Math.min(i+5120,data.length());
        if(socket.queueSize()>65536){handler.postDelayed(()->upload(data,i),20);return;}
        if(!socket.send(prefix+"+"+data.substring(i,next))){finish(null);return;}
        handler.postDelayed(()->upload(data,next),1);
    }
    private void release(){
        if(session!=null){session.close();session=null;}
        if(camera!=null){camera.close();camera=null;}
        if(reader!=null){reader.close();reader=null;}
        if(previewReader!=null){previewReader.close();previewReader=null;}
        if(pose!=null){pose.disable();pose=null;}
    }
    private void finish(String result){
        if(done)return;
        done=true;
        handler.removeCallbacksAndMessages(null);
        release();
        if(result!=null && !cancelled && !call.ended)socket.send(prefix+result);
        call.main.post(()->call.photoDone(this));
        thread.quitSafely();
    }
}
