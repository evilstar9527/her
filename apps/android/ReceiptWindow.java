package org.example.companion;

import java.util.*;

// A bounded network window. Only the exact terminal event can leave the outbox.
final class ReceiptWindow {
    interface Sender { boolean send(String row); }
    private static final class Entry {
        final String token,row;
        boolean sent;
        Entry(String token,String row){this.token=token;this.row=row;}
    }
    private final Map<String,Entry> rows=new LinkedHashMap<>();
    private int sent;
    private long started;
    int size(){return rows.size();}
    void put(String id,String token,String row){
        Entry old=rows.put(id,new Entry(token,row));
        if(old!=null&&old.sent)sent--;
    }
    void reset(){
        for(Entry e:rows.values())e.sent=false;
        sent=0;
    }
    String acknowledge(String value){
        String[] parts=value.split(":",2);
        Entry e=rows.get(parts[0]);
        if(e==null||!e.sent||!e.token.equals(parts.length==2?parts[1]:""))return null;
        rows.remove(parts[0]);
        sent--;
        return parts[0];
    }
    boolean drain(long now,Sender send){
        if(sent!=0&&now-started>=90000)reset();
        if(sent==0)started=now;
        for(Entry e:rows.values()){
            if(sent>=16)break;
            if(e.sent)continue;
            if(!send.send(e.row))return false;
            e.sent=true;sent++;
        }
        return true;
    }
}
