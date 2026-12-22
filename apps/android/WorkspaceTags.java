package org.example.companion;

import java.util.*;

// Display-only keys. Never use them to grant access or choose an executor.
final class WorkspaceTags {
    static final String ALL="", NONE=":";
    private final Map<String,String> labels=new TreeMap<>();
    private boolean missing;

    Set<String> add(Iterable<?> values){
        Set<String> keys=new LinkedHashSet<>();
        for(Object value:values){
            if(!(value instanceof String))continue;
            String name=((String)value).trim();
            if(name.isEmpty())continue;
            String key=":"+name.toLowerCase(Locale.ROOT);
            labels.putIfAbsent(key,name);
            keys.add(key);
        }
        if(keys.isEmpty()){missing=true;keys.add(NONE);}
        return keys;
    }
    Map<String,String> filters(){
        Map<String,String> result=new LinkedHashMap<>();
        result.put(ALL,"全部");
        result.putAll(labels);
        if(missing)result.put(NONE,"未分类");
        return result;
    }
    String title(Set<String> keys){
        StringJoiner names=new StringJoiner(" / ");
        for(String key:keys)names.add(NONE.equals(key)?"未分类":labels.get(key));
        return names.toString();
    }
}
