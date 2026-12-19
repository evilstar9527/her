package org.example.companion;

import android.media.*;
import android.widget.Toast;
import java.nio.*;
import java.util.concurrent.TimeUnit;
import okhttp3.*;
import org.json.JSONObject;

// A new capture owns its callback. Leaving this page never submits a recording.
final class TaskVoice {
    final History page;
    volatile boolean listening;
    volatile okhttp3.Call request;
    volatile boolean cancelled;
    TaskVoice(History page){this.page=page;}
    void stop(){listening=false;}
    void cancel(){cancelled=true;stop();okhttp3.Call r=request;if(r!=null)r.cancel();}
    void start(){
        listening=true;
        new Thread(()->{
            try{
                byte[] wav=capture();
                if(cancelled)return;
                page.runOnUiThread(()->{if(!cancelled)page.voiceState(false);});
                if(wav.length<8044)throw new IllegalArgumentException();
                Request r=new Request.Builder().url(Endpoint.URL.replace("ws://","http://").replace("/call","/tasks/speech"))
                    .header("X-Companion-Client","android").header("X-Companion-History",page.clientKey())
                    .post(RequestBody.create(MediaType.parse("audio/wav"),wav)).build();
                request=Call.client.newBuilder().followRedirects(false).readTimeout(95,TimeUnit.SECONDS).build().newCall(r);
                if(cancelled)return;
                try(Response response=request.execute()){
                    if(!response.isSuccessful())throw new IllegalStateException();
                    finish(new JSONObject(response.body().string()).getString("text"));
                }
            }catch(Exception e){finish(null);}
        },"CompanionTaskVoice").start();
    }
    void finish(String text){
        page.runOnUiThread(()->{
            if(cancelled||page.voice!=this)return;
            page.voice=null;page.voiceState(false);
            if(text==null)Toast.makeText(page,"未能转写，请再试一次",Toast.LENGTH_SHORT).show();
            else{
                int start=Math.max(0,page.input.getSelectionStart()),end=Math.max(start,page.input.getSelectionEnd());
                page.input.getText().replace(start,end,text);
                page.input.requestFocus();
            }
        });
    }
    byte[] capture() throws Exception{
        int mono=AudioFormat.CHANNEL_IN_MONO,pcm=AudioFormat.ENCODING_PCM_16BIT;
        int min=AudioRecord.getMinBufferSize(16000,mono,pcm);
        AudioRecord mic=new AudioRecord(MediaRecorder.AudioSource.VOICE_RECOGNITION,16000,mono,pcm,Math.max(8192,min*2));
        byte[] b=new byte[44+60*32000];
        int pos=44;
        try{
            mic.startRecording();
            while(listening&&pos<b.length){
                int n=mic.read(b,pos,Math.min(3200,b.length-pos));
                if(n<=0)throw new IllegalStateException();
                pos+=n;
            }
        }finally{listening=false;mic.release();}
        ByteBuffer.wrap(b).order(ByteOrder.LITTLE_ENDIAN).putInt(0x46464952).putInt(pos-8)
            .putInt(0x45564157).putInt(0x20746d66).putInt(16).putShort((short)1).putShort((short)1)
            .putInt(16000).putInt(32000).putShort((short)2).putShort((short)16).putInt(0x61746164).putInt(pos-44);
        return java.util.Arrays.copyOf(b,pos);
    }
}
