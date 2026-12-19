package org.example.companion;

import java.util.EnumMap;

// One finite graph per APK version and intent. No screen text,
// coordinates or user input. Commit successful edges only after final proof.
final class RouteMemory {
    enum Step {
        PROFILE("我的"), LIBRARY("个人列表入口"), TRACKS("音乐列表入口"),
        DELIVERY("外卖"), FOOD("美食"), SORT("综合排序"), NEAREST("距离最近"),
        // Readiness observations only. Never eligible for navigation.
        PICKER(null), PREVIEW(null), RECEIPT(null), SEARCH(null), RESULTS(null),
        CHAT(null), DRAFT(null), ECHO(null);
        final String label;
        Step(String label){this.label=label;}
        static Step named(String label){
            for(Step s:values())if(s.label!=null && s.label.equals(label))return s;
            return null;
        }
    }
    interface Store {
        String read(String key);
        void write(String key,String value);
    }
    static final long DAY=86400000L;
    private final Store store;
    private final long version,now;
    private final EnumMap<Step,Integer> samples=new EnumMap<>(Step.class);
    private final EnumMap<Step,Step> next=new EnumMap<>(Step.class);
    private Step previous;
    private boolean ended;
    RouteMemory(Store store,long version,long now){
        this.store=store;this.version=version;this.now=now;
    }
    private static final class Entry {
        int count,delay;
        long blocked;
        String next="";
    }
    private Entry load(Step step){
        Entry e=new Entry();
        if(store==null)return e;
        try{
            String[] parts=store.read(step.name()).split(",",-1);
            if(parts.length!=6 || Long.parseLong(parts[0])!=version)return e;
            long age=now-Long.parseLong(parts[1]);
            if(age<0 || age>30*DAY)return e;
            e.count=Integer.parseInt(parts[2]);
            e.delay=Integer.parseInt(parts[3]);
            e.blocked=Long.parseLong(parts[4]);
            e.next=parts[5];
        }catch(RuntimeException ignored){return new Entry();}
        return e;
    }
    private void save(Step step,Entry e){
        if(store!=null)try{
            store.write(step.name(),version+","+now+","+e.count+","+e.delay+","+e.blocked+","+e.next);
        }catch(RuntimeException ignored){}
    }
    boolean learned(Step step){return load(step).count>=2;}
    boolean cooling(Step step){return now<load(step).blocked;}
    boolean allows(Step step){
        if(!learned(step) || cooling(step))return false;
        return previous==null || step.name().equals(load(previous).next);
    }
    int delay(Step step,int fallback){
        Entry e=load(step);
        if(e.count<2 || e.delay<=0)return fallback;
        // First observation just before expected readiness. The page still
        // has to pass the live control checks, including after a fast redraw.
        return Math.max(220,Math.min(900,e.delay*4/5));
    }
    void observed(Step step,long elapsed){
        if(ended || samples.containsKey(step))return;
        if(previous!=null)next.put(previous,step);
        samples.put(step,(int)Math.min(2000,Math.max(100,elapsed)));
        previous=step;
    }
    void breakChain(){previous=null;}
    void failed(Step step){
        if(ended)return;
        Entry e=load(step);
        e.count=Math.min(0,e.count)-1;
        e.blocked=now+Math.min(60,-e.count*5)*60000L;
        e.next="";
        samples.remove(step);
        previous=null;
        save(step,e);
    }
    void verified(){
        if(ended)return;
        ended=true;
        for(Step s:samples.keySet()){
            Entry e=load(s);
            int ms=samples.get(s);
            String edge=next.containsKey(s)?next.get(s).name():"";
            if(!edge.isEmpty() && !edge.equals(e.next)){e.count=0;e.next=edge;}
            e.delay=e.count<=0?ms:(e.delay*2+ms)/3;
            e.count=Math.min(8,Math.max(0,e.count)+1);
            e.blocked=0;
            save(s,e);
        }
    }
}
