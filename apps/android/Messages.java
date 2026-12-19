package org.example.companion;

import android.app.*;
import android.content.*;
public class Messages  {

    static final String channel="replies";
    static Notification.Builder note(Context c,String title){
        NotificationManager nm=c.getSystemService(NotificationManager.class);
        nm.createNotificationChannel(new NotificationChannel(channel,"her 消息",NotificationManager.IMPORTANCE_DEFAULT));
        return new Notification.Builder(c,channel).setSmallIcon(R.drawable.companion).setContentTitle(title)
            .setVisibility(Notification.VISIBILITY_SECRET).setLocalOnly(true);
    }
    static void notifyUser(Context c,String msg){
        c.getSystemService(NotificationManager.class).notify(3,note(c,"her")
            .setAutoCancel(true).setContentText(msg).setStyle(new Notification.BigTextStyle().bigText(msg)).build());
    }
}
