package org.example.companion;

import android.app.*;
import android.content.*;
import android.graphics.*;
import android.hardware.camera2.*;
import android.media.*;
import android.net.Uri;
import android.os.*;
import android.provider.MediaStore;
import android.util.Range;
import android.util.Size;
import android.view.Surface;
import android.view.WindowManager;
import java.io.*;
import java.nio.ByteBuffer;
import java.util.*;
import okhttp3.WebSocket;

// Camera2 feeds a silent AVC encoder and a low-resolution viewfinder. Neither
// surface touches the audio pipeline. Only an explicit save opens MediaStore.
final class Vision extends MediaCodec.Callback {
    final Call call;
    final WebSocket socket;
    final String lens;
    final String token=UUID.randomUUID().toString();
    final HandlerThread thread=new HandlerThread("CompanionVision");
    final Handler h;
    final ClipRing ring;
    final TreeMap<Long,byte[]> samples=new TreeMap<>();
    CameraDevice camera;
    CameraCaptureSession session;
    MediaCodec encoder;
    MediaFormat format;
    Surface surface;
    ImageReader reader;
    int rotation;
    long lastImage,lastVideo,started,clockOffset=Long.MIN_VALUE;
    volatile boolean closed,recording;
    volatile String upload;
    boolean saving;
    Vision(Call c,String lens){
        call=c;socket=c.socket;this.lens=lens;
        ring=new ClipRing((int)Math.min(64L<<20,Runtime.getRuntime().maxMemory()/5));
        thread.start();h=new Handler(thread.getLooper());
    }
    boolean valid(){
        return !closed && Call.live==call && call.ready && !call.ended && !call.interrupted && !call.muted &&
            call.socket==socket && call.getSystemService(PowerManager.class).isInteractive() &&
            !call.getSystemService(KeyguardManager.class).isKeyguardLocked();
    }
    void start(){h.post(this::open);}
    void close(){
        closed=true;
        h.post(()->{
            if(session!=null)session.close();
            if(camera!=null)camera.close();
            if(reader!=null)reader.close();
            try{if(encoder!=null)encoder.release();}catch(RuntimeException ignored){}
            if(surface!=null)surface.release();
            samples.clear();ring.clear();
            thread.quitSafely();
        });
    }
    void fail(){
        call.main.post(()->{if(call.vision==this){
            call.stopVision();
            Messages.notifyUser(call,"连续看已停止，通话仍在继续");
        }});
    }
    static long now(){return SystemClock.elapsedRealtime();}
    void monitor(){
        if(closed)return;
        long t=now();
        ring.trim(t*1000);
        samples.headMap(t-300000).clear();
        if(!valid() || t-lastVideo>8000 || t-Math.max(started,lastImage)>8000){fail();return;}
        h.postDelayed(this::monitor,300);
    }
    void open(){
        if(!valid()){fail();return;}
        started=lastVideo=now();
        monitor();
        try{
            CameraManager manager=call.getSystemService(CameraManager.class);
            boolean front=lens.equals("front");
            for(String id:manager.getCameraIdList()){
                CameraCharacteristics info=manager.getCameraCharacteristics(id);
                if(info.get(CameraCharacteristics.LENS_FACING)!=(front?0:1))continue;
                android.hardware.camera2.params.StreamConfigurationMap map=info.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP);
                Size video=new Size(1280,720);
                if(!Arrays.asList(map.getOutputSizes(MediaCodec.class)).contains(video))continue;
                int angle=call.getSystemService(WindowManager.class).getDefaultDisplay().getRotation()*90;
                rotation=PhotoTone.rotation(info.get(CameraCharacteristics.SENSOR_ORIENTATION),360-angle,front);
                Size view=Arrays.stream(map.getOutputSizes(ImageFormat.YUV_420_888))
                    .filter(s->s.getWidth()<=1280 && s.getHeight()<=720)
                    .min(Comparator.comparingInt(s->Math.abs(s.getWidth()-640)+Math.abs(s.getHeight()-360))).get();
                reader=ImageReader.newInstance(view.getWidth(),view.getHeight(),ImageFormat.YUV_420_888,2);
                reader.setOnImageAvailableListener(this::image,h);
                MediaFormat f=MediaFormat.createVideoFormat("video/avc",1280,720);
                f.setInteger(MediaFormat.KEY_COLOR_FORMAT,MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface);
                f.setInteger(MediaFormat.KEY_BIT_RATE,1200000);
                f.setInteger(MediaFormat.KEY_FRAME_RATE,15);
                f.setFloat(MediaFormat.KEY_MAX_FPS_TO_ENCODER,15f);
                f.setInteger(MediaFormat.KEY_I_FRAME_INTERVAL,1);
                encoder=MediaCodec.createEncoderByType("video/avc");
                encoder.setCallback(this,h);
                encoder.configure(f,null,null,MediaCodec.CONFIGURE_FLAG_ENCODE);
                surface=encoder.createInputSurface();
                encoder.start();
                manager.openCamera(id,new CameraDevice.StateCallback(){
                    public void onOpened(CameraDevice d){
                        if(!valid()){d.close();fail();return;}
                        camera=d;
                        try{configure(info);}catch(Exception e){fail();}
                    }
                    public void onDisconnected(CameraDevice d){d.close();fail();}
                    public void onError(CameraDevice d,int error){d.close();fail();}
                },h);
                return;
            }
        }catch(Exception e){/* Camera unavailable. */}
        fail();
    }
    void configure(CameraCharacteristics info)throws Exception{
        camera.createCaptureSession(Arrays.asList(surface,reader.getSurface()),new CameraCaptureSession.StateCallback(){
            public void onConfigureFailed(CameraCaptureSession s){fail();}
            public void onConfigured(CameraCaptureSession s){
                if(!valid()){s.close();fail();return;}
                session=s;
                try{
                    CaptureRequest.Builder b=camera.createCaptureRequest(CameraDevice.TEMPLATE_RECORD);
                    b.addTarget(surface);b.addTarget(reader.getSurface());
                    for(Range<Integer> range:info.get(CameraCharacteristics.CONTROL_AE_AVAILABLE_TARGET_FPS_RANGES))
                        if(range.getLower()==15 && range.getUpper()==15)b.set(CaptureRequest.CONTROL_AE_TARGET_FPS_RANGE,range);
                    s.setRepeatingRequest(b.build(),null,h);
                }catch(Exception e){fail();}
            }
        },h);
    }
    public void onError(MediaCodec c,MediaCodec.CodecException e){fail();}
    public void onInputBufferAvailable(MediaCodec c,int index){}
    public void onOutputFormatChanged(MediaCodec c,MediaFormat f){format=f;}
    public void onOutputBufferAvailable(MediaCodec c,int i,MediaCodec.BufferInfo b){
        if(closed)return;
        try{
            if(b.size>0 && (b.flags&MediaCodec.BUFFER_FLAG_CODEC_CONFIG)==0){
                byte[] bytes=new byte[b.size];c.getOutputBuffer(i).get(bytes);
                lastVideo=now();
                if(clockOffset==Long.MIN_VALUE)clockOffset=lastVideo*1000-b.presentationTimeUs;
                ring.add(clockOffset+b.presentationTimeUs,(b.flags&MediaCodec.BUFFER_FLAG_KEY_FRAME)!=0,bytes);
            }
            c.releaseOutputBuffer(i,false);
        }catch(Exception e){fail();}
    }
    void image(ImageReader source){
        if(closed)return;
        try(Image im=source.acquireLatestImage()){
            long t=now();
            if(im==null || t-started<700 || t-lastImage<1000 || !valid())return;
            lastImage=t;
            int w=im.getWidth(),height=im.getHeight();
            byte[] nv=new byte[w*height*3/2];
            for(int k=0;k<3;k++){
                Image.Plane p=im.getPlanes()[k];ByteBuffer buf=p.getBuffer();
                int offset=k==0?0:w*height+2-k;
                int step=k==0?1:2;
                for(int y=0;y<height/step;y++)
                    for(int x=0;x<w/step;x++)nv[offset+(y*w/step+x)*step]=buf.get(y*p.getRowStride()+x*p.getPixelStride());
            }
            ByteArrayOutputStream out=new ByteArrayOutputStream();
            new YuvImage(nv,ImageFormat.NV21,w,height,null).compressToJpeg(new Rect(0,0,w,height),78,out);
            byte[] jpg=out.toByteArray();
            if(rotation!=0){
                Bitmap raw=BitmapFactory.decodeByteArray(jpg,0,jpg.length);
                Matrix m=new Matrix();m.setRotate(rotation);
                Bitmap upright=Bitmap.createBitmap(raw,0,0,w,height,m,true);
                out.reset();upright.compress(Bitmap.CompressFormat.JPEG,78,out);
                raw.recycle();upright.recycle();jpg=out.toByteArray();
            }
            if(jpg.length<=100000)samples.put(t,jpg);
            if(samples.isEmpty()&&t-started>7000){fail();return;}
            if(!recording&&!ring.frames.isEmpty()&&!samples.isEmpty()&&valid()){
                recording=true;
                socket.send("photo:watch:"+lens+":"+token);
            }
        }catch(Exception e){fail();}
    }
    void request(String prefix,String op,int seconds){
        h.post(()->{
            if(!valid()||seconds<0||seconds>300)return;
            if(op.equals("save")){save(prefix,seconds);return;}
            long t=now();
            Map.Entry<Long,byte[]> e=samples.floorEntry(t-1000L*seconds);
            if(e==null || t-e.getKey()>300000 || t-e.getKey()>seconds*1000L+2500){
                socket.send(prefix+"missing");return;
            }
            upload=prefix;
            send(prefix,android.util.Base64.encodeToString(e.getValue(),android.util.Base64.NO_WRAP),0);
        });
    }
    void send(String prefix,String data,int offset){
        if(!valid()||upload!=prefix)return;
        if(offset==data.length()){socket.send(prefix+"end");upload=null;return;}
        if(socket.queueSize()>65536){h.postDelayed(()->send(prefix,data,offset),30);return;}
        int end=Math.min(offset+5120,data.length());
        if(socket.send(prefix+"+"+data.substring(offset,end)))h.postDelayed(()->send(prefix,data,end),2);
    }
    void save(String prefix,int seconds){
        List<ClipRing.Frame> frames=ring.clip(seconds);
        if(saving||format==null||frames.size()<2){result(prefix,false);return;}
        saving=true;
        MediaFormat track=format;
        new Thread(()->{
            boolean ok=false;
            try{export(frames,track);ok=true;}catch(Exception ignored){}
            result(prefix,ok);
            h.post(()->saving=false);
        },"CompanionClip").start();
    }
    void result(String prefix,boolean ok){
        if(prefix!=null)socket.send(prefix+(ok?"saved":"missing"));
        call.main.post(()->Messages.notifyUser(call,ok?"已保存到相册 Movies/her":"未保存，请检查录像时长和可用空间"));
    }
    void export(List<ClipRing.Frame> frames,MediaFormat track)throws Exception{
        ContentResolver resolver=call.getContentResolver();
        ContentValues values=new ContentValues();
        values.put(MediaStore.Video.Media.DISPLAY_NAME,"Companion-"+System.currentTimeMillis()+".mp4");
        values.put(MediaStore.Video.Media.MIME_TYPE,"video/mp4");
        values.put(MediaStore.Video.Media.RELATIVE_PATH,"Movies/her");
        values.put(MediaStore.Video.Media.IS_PENDING,1);
        Uri uri=resolver.insert(MediaStore.Video.Media.EXTERNAL_CONTENT_URI,values);
        if(uri==null)throw new IOException();
        boolean done=false;
        try{
            try(ParcelFileDescriptor fd=resolver.openFileDescriptor(uri,"rw")){
                MediaMuxer mux=new MediaMuxer(fd.getFileDescriptor(),MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4);
                try{
                    mux.setOrientationHint(rotation);
                    int index=mux.addTrack(track);
                    mux.start();
                    for(ClipRing.Frame f:frames){
                        MediaCodec.BufferInfo b=new MediaCodec.BufferInfo();
                        b.set(0,f.data.length,f.us-frames.get(0).us,f.key?MediaCodec.BUFFER_FLAG_KEY_FRAME:0);
                        mux.writeSampleData(index,ByteBuffer.wrap(f.data),b);
                    }
                    mux.stop();
                }finally{mux.release();}
            }
            values.clear();values.put(MediaStore.Video.Media.IS_PENDING,0);
            done=resolver.update(uri,values,null,null)==1;
            if(!done)throw new IOException();
        }finally{if(!done)resolver.delete(uri,null,null);}
    }
}
