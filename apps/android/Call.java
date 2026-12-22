package org.example.companion;

import android.app.*;
import android.content.Intent;
import android.media.*;
import android.media.audiofx.AcousticEchoCanceler;
import android.os.*;
import java.nio.ByteBuffer;
import java.util.ArrayDeque;
import java.util.concurrent.TimeUnit;
import okhttp3.*;
import okio.ByteString;

public class Call extends Service {
    static volatile Call live;
    static volatile String status = "准备好了";
    static final OkHttpClient client = new OkHttpClient.Builder().followRedirects(false)
        .connectTimeout(7,TimeUnit.SECONDS).pingInterval(5,TimeUnit.SECONDS).build();
    final Handler main = new Handler(Looper.getMainLooper());
    final ArrayDeque<ByteBuffer> queue = new ArrayDeque<>();
    volatile boolean muted, ended;
    volatile boolean interrupted;
    volatile float inputLevel;
    float outputLevel;
    final Levels playback=new Levels();
    final SpeakerGain gain=new SpeakerGain();
    boolean speaker;
    final AudioDeviceCallback devices=new AudioDeviceCallback(){
        @Override public void onAudioDevicesAdded(AudioDeviceInfo[] added){
            if(ended || !speaker)return;
            for(AudioDeviceInfo d:added)if(isHeadset(d)){
                selectOutput(false);
                return;
            }
        }
    };
    void selectOutput(boolean allowSpeaker){
        AudioDeviceInfo external=null;
        boolean headphones=false;
        for(AudioDeviceInfo d:audio.getAvailableCommunicationDevices()){
            if(isHeadset(d)){
                headphones=true;
                if(audio.setCommunicationDevice(d))return;
            }
            if(d.getType()==AudioDeviceInfo.TYPE_BUILTIN_SPEAKER)external=d;
        }
        if(allowSpeaker && !headphones && external!=null)audio.setCommunicationDevice(external);
    }
    volatile boolean ready;
    // Handler delays stop advancing during deep sleep. Check both clocks before
    // resuming capture or connecting again; reconnects never renew this budget.
    static final long MAX_MS=15*60*1000L;
    final long startedElapsed=SystemClock.elapsedRealtime(),startedWall=System.currentTimeMillis();
    boolean expired(){
        return SystemClock.elapsedRealtime()-startedElapsed>=MAX_MS ||
            System.currentTimeMillis()-startedWall>=MAX_MS;
    }
    boolean quiet, lostFocus;
    AudioManager audio;
    AudioFocusRequest focus;
    AudioRecord mic;
    AudioTrack track;
    AcousticEchoCanceler echo;
    volatile WebSocket socket;
    final String callId=java.util.UUID.randomUUID().toString();
    volatile boolean reconnecting;
    PowerManager.WakeLock awake;
    boolean joined;
    int attempts;
    long retryStart;
    String audible, marker, route = "";
    int frames, pending;
    boolean headset;
    public IBinder onBind(Intent i) { return null; }
    public int onStartCommand(Intent intent,int flags,int id) {
        if(intent!=null && "vision-stop".equals(intent.getAction())){
            stopVision();if(live==null)stopSelf();return START_NOT_STICKY;
        }
        if (intent == null || "stop".equals(intent.getAction())) {
            finish("通话已结束");
            return START_NOT_STICKY;
        }
        if (live == null) {
            live = this;
            main.postDelayed(()->finish("通话已超时"),MAX_MS);
            status = "正在连接";
            try { connect(); VoiceBar.show(); } catch (Exception e) { finish("请检查麦克风权限及音频设备"); }
        }
        return START_NOT_STICKY;
    }
    void clearPlayback(){
        playback.clear();outputLevel=0;
        queue.clear();marker=audible=null;frames=pending=0;
        if(track!=null){track.pause();track.flush();track.play();}
        if(ready)status="在听";
    }
    void toggleMute(){
        if(muted && lostFocus){
            if(audio.requestAudioFocus(focus)!=AudioManager.AUDIOFOCUS_REQUEST_GRANTED){
                Messages.notifyUser(this,"音频仍被占用，请稍后恢复。");return;
            }
            lostFocus=false;
        }
        muted=!muted;
        updateAudio();
    }
    void updateAudio(){
        boolean paused=muted || interrupted;
        if(paused){stopPhoto();inputLevel=0;quiet=true;clearPlayback();}
        if(socket!=null)socket.send(paused?"quiet":"resume");
    }
    void focusChanged(int change){
        if(ended)return;
        if(change==AudioManager.AUDIOFOCUS_LOSS){
            lostFocus=true;
            interrupted=false;
            muted=true;
        }else if(change==AudioManager.AUDIOFOCUS_LOSS_TRANSIENT){
            interrupted=true;
        }else if(change==AudioManager.AUDIOFOCUS_GAIN && interrupted){
            interrupted=false;
        }else return;
        updateAudio();
    }
    volatile Vision vision;
    void startVision(String lens){
        if(vision!=null||shot!=null||!ready||muted||interrupted||ended)return;
        vision=new Vision(this,lens);
        getSystemService(NotificationManager.class).notify(1,notice());
        vision.start();
    }
    void stopVision(){
        Vision v=vision;
        if(v==null)return;
        vision=null;
        v.close();
        v.socket.send("photo:off:"+v.token);
        if(!ended)getSystemService(NotificationManager.class).notify(1,notice());
    }
    private Snapshot shot;
    private void stopPhoto(){
        stopVision();
        SharedScreen.stopSharing();
        if(shot!=null){shot.cancel();shot=null;}
    }
    private void photo(WebSocket w,String s){
        String[] parts=s.split(":");
        if(parts.length==5 && parts[1].length()==36 && vision!=null && vision.token.equals(parts[4])){
            try{
                if("stop".equals(parts[2])){stopVision();return;}
                if("frame".equals(parts[2])||"save".equals(parts[2]))
                    vision.request("photo:"+parts[1]+":",parts[2],Integer.parseInt(parts[3]));
            }catch(NumberFormatException ignored){}
            return;
        }
        if(parts.length!=3 || parts[1].length()!=36 || !(parts[2].equals("front")||parts[2].equals("back")||parts[2].equals("screen")))return;
        if(!ready || muted || interrupted || shot!=null){w.send("photo:"+parts[1]+":busy");return;}
        if(parts[2].equals("screen")){SharedScreen.frame(this,w,"photo:"+parts[1]+":");return;}
        if(vision!=null){w.send("photo:"+parts[1]+":busy");return;}
        shot=new Snapshot(this,w,parts[1],parts[2].equals("front"));
        shot.start();
    }
    void photoDone(Snapshot finished){if(shot==finished)shot=null;}
    Notification notice(){
        PendingIntent stop = PendingIntent.getService(this,1,new Intent(this,Call.class).setAction("stop"),PendingIntent.FLAG_IMMUTABLE);
        PendingIntent open = PendingIntent.getActivity(this,2,new Intent(this,Talk.class),PendingIntent.FLAG_IMMUTABLE);
        Notification.Builder note=new Notification.Builder(this,"call").setSmallIcon(R.drawable.companion)
            .setContentTitle(vision==null?Endpoint.NAME+" · 通话中":"● "+Endpoint.NAME+" 正在循环录像 · "+(vision.lens.equals("front")?"前置":"后置")).setContentIntent(open).setOngoing(true)
            .addAction(new Notification.Action.Builder(null,"挂断",stop).build());
        if(vision!=null)note.addAction(new Notification.Action.Builder(null,"停止录像",
            PendingIntent.getService(this,4,new Intent(this,Call.class).setAction("vision-stop"),PendingIntent.FLAG_IMMUTABLE)).build());
        return note.build();
    }

    void connect() {
        NotificationManager nm = getSystemService(NotificationManager.class);
        nm.createNotificationChannel(new NotificationChannel("call","语音通话",NotificationManager.IMPORTANCE_LOW));
        Notification note=notice();
        int types=android.content.pm.ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE |
            android.content.pm.ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK;
        boolean camera=checkSelfPermission(android.Manifest.permission.CAMERA)==0;
        try{startForeground(1,note,camera?types|android.content.pm.ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA:types);}
        catch(SecurityException e){startForeground(1,note,types);}
        audio = getSystemService(AudioManager.class);
        AudioAttributes attr = new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build();
        focus = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT).setAudioAttributes(attr)
            .setOnAudioFocusChangeListener(this::focusChanged,main).build();
        acquireAudio(attr,2);
    }
    void acquireAudio(AudioAttributes attr,int retries){
        if(ended)return;
        if(audio.requestAudioFocus(focus)!=AudioManager.AUDIOFOCUS_REQUEST_GRANTED){
            if(retries>0)main.postDelayed(()->{
                try{acquireAudio(attr,retries-1);}catch(RuntimeException e){finish("音频设备正忙");}
            },120);
            else finish("音频设备正忙");
            return;
        }
        audio.setMode(AudioManager.MODE_IN_COMMUNICATION);
        selectOutput(true);
        audio.registerAudioDeviceCallback(devices,main);
        awake=getSystemService(PowerManager.class).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK,"her:Call");
        awake.acquire(MAX_MS);
        routeChanged(audio.getCommunicationDevice());
        audio.addOnCommunicationDeviceChangedListener(getMainExecutor(),listener);
        track = new AudioTrack.Builder().setAudioAttributes(attr).setAudioFormat(new AudioFormat.Builder()
            .setSampleRate(24000).setChannelMask(AudioFormat.CHANNEL_OUT_MONO).setEncoding(AudioFormat.ENCODING_PCM_16BIT).build())
            .setBufferSizeInBytes(Math.max(7680,AudioTrack.getMinBufferSize(24000,4,2))).build();
        track.setStartThresholdInFrames(480);
        track.play();
        openSocket();
        listen();
    }
    void retry(WebSocket w){
        if(ended || socket!=w)return;
        ready=false;
        stopPhoto();
        reconnecting=true;
        socket=null;
        w.cancel();
        clearPlayback();
        if(attempts==0)retryStart=SystemClock.elapsedRealtime();
        if(SystemClock.elapsedRealtime()-retryStart>50000){
            finish("连接失败 · 检查 Tailscale 和 Mac");
            return;
        }
        status="正在重连";
        main.postDelayed(this::openSocket,Math.min(4000,350L<<Math.min(4,attempts++)));
    }
    void openSocket(){
        if(ended)return;
        if(expired()){finish("通话已超时");return;}
        socket = client.newWebSocket(new Request.Builder().url(Endpoint.URL).header("X-Companion-Client","android").header("X-Companion-History",History.clientKey(this))
            .header("X-Companion-Call",callId).header("X-Companion-Resume",joined?"1":"0").build(),new WebSocketListener(){
            public void onFailure(WebSocket w,Throwable e,Response r){ main.post(()->retry(w)); }
            public void onClosing(WebSocket w,int code,String reason){ main.post(()->{
                if(w!=socket || ended)return;
                w.close(1000,null);
                finish(
                "timeout".equals(reason)?"通话已超时":"limit".equals(reason)?"今日通话时长已用完":
                "busy".equals(reason)?"已有通话":"通话已断开"); }); }
            public void onMessage(WebSocket w,String s){ main.post(()->{
                if(ended || socket!=w)return;
                if(s.startsWith("photo:")){photo(w,s);return;}
                if(s.equals("photo-cancel")){SharedScreen.cancelFrame();if(vision!=null)vision.upload=null;if(shot!=null){shot.cancel();shot=null;}return;}
                if(s.equals("ready")) {
                    w.send("photo:v1");
                    joined=true; attempts=0; reconnecting=false;
                    quiet=muted || interrupted;
                    reportRoute(); socket.send("meter:v1"); socket.send("screen:v2"); socket.send("screen:v3"); socket.send("screen:v4"); socket.send("screen:v5"); socket.send("inbox:v1"); if(muted || interrupted)socket.send("quiet");
                    if(!w.send("screen:v6") || !w.send("self-check:v1")){retry(w);return;}
                    ready=true;
                    status="在听";
                }
                if(s.startsWith("inbox:") && ready && !muted && !interrupted){
                    String[] args=s.split(":",3);
                    if(args.length==3 && args[1].matches("[a-f0-9-]{36}"))
                        socket.send("inbox-result:"+args[1]+":"+Inbox.read(Call.this,args[2]));
                }
                if(s.startsWith("screen:")){
                    String command=s.substring(7);
                    try{ActionLink.run(Call.this,command);}
                    catch(RuntimeException failure){
                        try{ActionLink.forward("screen-result:"+new org.json.JSONObject(command).getString("id")+":手机操作暂时不可用。");}
                        catch(org.json.JSONException ignored){}
                    }
                }
                if(s.equals("clear")){clearPlayback();quiet=muted || interrupted;}
                if(s.equals("quiet")){clearPlayback();quiet=true;}
                if(s.equals("resume"))quiet=muted || interrupted;
                if(!quiet && s.startsWith("start:"))audible=s.substring(6);
                if(!quiet && s.startsWith("end:")) marker=s.substring(4);
            }); }
            public void onMessage(WebSocket w,ByteString data){ main.post(()->{
                if(ended || socket!=w || quiet)return;
                pending+=data.size();
                if(pending>2880000){retry(w);return;}
                queue.add(ByteBuffer.wrap(data.toByteArray()));
                status=Endpoint.NAME+" 在说";
            }); }
        });
    }
    boolean isHeadset(AudioDeviceInfo d) {
        if(d==null)return false;
        int t=d.getType();
        return t==AudioDeviceInfo.TYPE_BLUETOOTH_SCO || t==AudioDeviceInfo.TYPE_BLE_HEADSET ||
            t==AudioDeviceInfo.TYPE_WIRED_HEADSET || t==AudioDeviceInfo.TYPE_USB_HEADSET || t==AudioDeviceInfo.TYPE_WIRED_HEADPHONES;
    }
    final AudioManager.OnCommunicationDeviceChangedListener listener=this::routeChanged;
    void reportRoute(){
        if(socket!=null)socket.send(headset?"route:headset":"route:phone");
    }
    void routeChanged(AudioDeviceInfo d){
        if(headset && !isHeadset(d) && !ended){muted=true;updateAudio();}
        headset=isHeadset(d);
        speaker=d!=null && d.getType()==AudioDeviceInfo.TYPE_BUILTIN_SPEAKER;
        gain.reset();
        route=headset?"耳机":speaker?"扬声器":d!=null && d.getType()==AudioDeviceInfo.TYPE_BUILTIN_EARPIECE?"听筒":"手机";
        reportRoute();
    }
    void listen(){
        try {
            mic=new AudioRecord(MediaRecorder.AudioSource.VOICE_COMMUNICATION,16000,AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT,Math.max(6400,AudioRecord.getMinBufferSize(16000,16,2)));
            if(AcousticEchoCanceler.isAvailable()){
                echo=AcousticEchoCanceler.create(mic.getAudioSessionId());
                if(echo!=null)echo.setEnabled(true);
            }
            mic.startRecording();
            new Thread(()->{
                byte[] buf=new byte[640];
                ByteBuffer samples=ByteBuffer.wrap(buf);
                // Capture the start of the first sentence during the network handshake.
                ArrayDeque<ByteString> initial=new ArrayDeque<>();
                try {
                    while(!ended){
                        int n=mic.read(buf,0,buf.length);
                        if(expired()){main.post(()->finish("通话已超时"));return;}
                        if(n<=0)break;
                        WebSocket current=socket;
                        if(current==null || reconnecting){initial.clear();continue;}
                        if(current.queueSize()>64000){main.post(()->retry(current));initial.clear();continue;}
                        if(ended)return;
                        if(muted || interrupted){initial.clear();java.util.Arrays.fill(buf,(byte)0);}
                        inputLevel=(muted || interrupted)?0:Levels.level(samples,0,n);
                        initial.add(ByteString.of(buf,0,n));
                        if(!ready){
                            if(initial.size()>75)initial.removeFirst();
                            continue;
                        }
                        for(int i=0;i<3 && !initial.isEmpty();i++){
                            if(current!=socket || !current.send(initial.removeFirst())){
                                initial.clear(); main.post(()->retry(current)); break;
                            }
                        }
                    }
                } catch(RuntimeException ignored){}
                main.post(()->finish("收音或网络中断"));
            },"her mic").start();
            pump();
        } catch(Exception e){finish("麦克风不可用");}
    }
    void pump(){
        if(expired()){finish("通话已超时");return;}
        if(ended)return;
        ByteBuffer b=queue.peek();
        if(b!=null){
            ByteBuffer out=speaker && b.remaining()>=2 ? gain.prepare(b) : b;
            int n=track.write(out,out.remaining(),AudioTrack.WRITE_NON_BLOCKING);
            if(n<0){finish("播放失败");return;}
            if(out!=b){gain.accepted(n);b.position(b.position()+n);}
            playback.append(out,n);
            frames+=n/2; pending-=n;
            if(!b.hasRemaining())queue.remove();
        }
        int head=track.getPlaybackHeadPosition();
        outputLevel=playback.playing(head);
        if(audible!=null && head>0){socket.send("audible:"+audible);audible=null;}
        if(marker!=null && queue.isEmpty() && head>=frames){
            socket.send("played:"+marker); marker=null; status="在听";
        }
        main.postDelayed(this::pump,8);
    }
    void finish(String reason){
        if(ended)return;
        ended=true; status=reason;
        stopSelf();
    }
    public void onDestroy(){
        ended=true; live=null;stopPhoto();
        VoiceBar.hide();
        if(awake!=null && awake.isHeld())awake.release();
        main.removeCallbacksAndMessages(null);
        if(socket!=null)socket.close(1000,"hangup");
        if(mic!=null)mic.release();
        if(echo!=null)echo.release();
        if(track!=null)track.release();
        if(audio!=null){
            audio.unregisterAudioDeviceCallback(devices);
            audio.removeOnCommunicationDeviceChangedListener(listener);
            audio.clearCommunicationDevice();
            audio.setMode(AudioManager.MODE_NORMAL);
            if(focus!=null)audio.abandonAudioFocusRequest(focus);
        }
        super.onDestroy();
    }
}
