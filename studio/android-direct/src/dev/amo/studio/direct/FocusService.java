package dev.amo.studio.direct;

import android.app.*;
import android.content.Intent;
import android.net.*;
import android.os.IBinder;
import android.os.SystemClock;
import java.util.*;
import java.util.concurrent.*;
import org.json.*;

public final class FocusService extends Service {
    private static final String WATCH="connection", ALERT="focus";
    private static volatile FocusService instance;
    private final ScheduledExecutorService control=Executors.newSingleThreadScheduledExecutor();
    private final ExecutorService queries=Executors.newFixedThreadPool(8);
    private final Map<String,Watch> watches=new HashMap<>();
    private Devices devices;
    private FocusBall ball;
    private String highlight;
    private final Map<String,Long> scheduled=new HashMap<>();
    private FocusStore store;
    private NotificationManager manager;
    private ConnectivityManager network;
    private final ConnectivityManager.NetworkCallback callback=new ConnectivityManager.NetworkCallback(){
        @Override public void onAvailable(Network n){ enqueue(()->sync(true)); }
    };
    private static final class Watch {
        FocusChanges last;
        ScheduledFuture<?> timer;
        long started,cursor;
        int pending,running,errors;
        boolean watching;
        List<FocusBall.Row> rows=new ArrayList<>();
        int failures;
        String address,name;
    }
    private void enqueue(Runnable action) {
        try { control.execute(action); } catch(RejectedExecutionException stopped) { /* Service stopped. */ }
    }
    // Reuse the full foreground list. Older hosts only include end times in the Focus response.
    static void observe(String id,long started,JSONObject reply) {
        FocusService service=instance;
        if(service!=null&&reply.optBoolean("focusSnapshot")) service.enqueue(()->{
            Watch w=service.watches.get(id);
            if(w==null||started<w.started||w.cursor>0&&w.last!=null&&w.last.scope.equals(reply.optString("scope")))return;
            try { service.accept(id,w,started,reply); }
            catch(Exception ignored) { /* Leave the scheduled background check intact. */ }
        });
    }
    static void changed(){
        FocusService service=instance;
        if(service!=null)service.enqueue(()->{service.sync(false);service.widget();});
    }
    @Override public IBinder onBind(Intent intent) { return null; }
    @Override public void onCreate() {
        super.onCreate();
        devices=new Devices(this);
        ball=new FocusBall(this);
        store=new FocusStore(this,devices);
        manager=getSystemService(NotificationManager.class);
        manager.createNotificationChannel(new NotificationChannel(WATCH,"电脑连接",NotificationManager.IMPORTANCE_LOW));
        manager.createNotificationChannel(new NotificationChannel(ALERT,"Focus 任务提醒",NotificationManager.IMPORTANCE_HIGH));
        Intent stop=new Intent(this,FocusService.class).setAction("stop");
        startForeground(1,notification(WATCH,"Studio 远程","正在检查已配对电脑的任务状态",new Intent(this,MainActivity.class)).setOngoing(true)
            .addAction(new Notification.Action.Builder(null,"停止检查",PendingIntent.getService(this,1,stop,PendingIntent.FLAG_IMMUTABLE)).build()).build());
        instance=this;
        network=getSystemService(ConnectivityManager.class);
        network.registerDefaultNetworkCallback(callback);
        enqueue(()->sync(false));
    }
    @Override public int onStartCommand(Intent intent,int flags,int id) {
        if(intent!=null && "stop".equals(intent.getAction())) stopSelf();
        if(intent!=null&&"dev.amo.REPLY".equals(intent.getAction()))queries.execute(()->reply(intent));
        return START_NOT_STICKY;
    }
    @Override public void onDestroy() {
        instance=null;
        ball.close();
        network.unregisterNetworkCallback(callback);
        control.shutdownNow();
        queries.shutdownNow();
        super.onDestroy();
    }
    private Notification.Builder notification(String channel,String title,String text,Intent intent) {
        return new Notification.Builder(this,channel).setSmallIcon(android.R.drawable.stat_notify_chat)
            .setVisibility(Notification.VISIBILITY_PRIVATE).setContentTitle(title).setContentText(text)
            .setContentIntent(PendingIntent.getActivity(this,0,intent,PendingIntent.FLAG_UPDATE_CURRENT|PendingIntent.FLAG_IMMUTABLE));
    }
    private JSONArray peers() throws Exception {
        return devices.request(new JSONObject().put("op","state")).getJSONArray("peers");
    }
    private void sync(boolean reconnect) {
        try {
            JSONArray peers=peers();
            if(peers.length()==0){ manager.cancelAll();stopSelf();return; }
            Set<String> active=new HashSet<>();
            for(int i=0;i<peers.length();i++){
                JSONObject p=peers.getJSONObject(i);
                String id=p.getString("id"), address=p.getString("address");
                active.add(id);
                Watch w=watches.computeIfAbsent(id,k->new Watch());
                if(w.last==null){
                    JSONObject saved=store.load(id),snapshot=saved.optJSONObject("snapshot");
                    if(snapshot!=null){
                        w.last=new FocusChanges(null);
                        w.last.scope=saved.optString("scope");w.cursor=saved.optLong("cursor");
                        for(Iterator<String> it=snapshot.keys();it.hasNext();){
                            String k=it.next();w.last.current.put(k,snapshot.getString(k));
                        }
                    }
                }
                w.name=p.getString("name");
                boolean moved=!address.equals(w.address);
                w.address=address;
                if(moved||reconnect&&w.timer!=null)schedule(id,w,0);
            }
            if(watches.keySet().removeIf(id->!active.contains(id)))widget();
            for(int i=0;i<peers.length();i++){
                String peer=peers.getJSONObject(i).getString("id");
                JSONArray notes=store.load(peer).optJSONArray("history");
                if(notes==null)continue;
                for(int n=0;n<notes.length();n++){
                    JSONObject note=notes.getJSONObject(n);
                    long due=note.optLong("due");String key=note.getString("id");
                    if(due<=0||Objects.equals(scheduled.get(key),due))continue;
                    scheduled.put(key,due);
                    control.schedule(()->remind(peer,key,due),Math.max(0,due-System.currentTimeMillis()),TimeUnit.MILLISECONDS);
                }
            }
            for(android.service.notification.StatusBarNotification n:manager.getActiveNotifications())
                if((n.getId()==2||n.getId()==3)&&n.getTag()!=null&&!active.contains(n.getTag().split(":",2)[0]))manager.cancel(n.getTag(),n.getId());
        } catch(Exception e) {
            if(!control.isShutdown())control.schedule(()->sync(false),30,TimeUnit.SECONDS);
        }
    }
    private void remind(String peer,String key,long due){
        if(!scheduled.remove(key,due))return;
        try{
            Watch watch=watches.get(peer);
            if(watch==null)return;
            JSONArray notes=store.load(peer).optJSONArray("history");
            if(notes==null)return;
            for(int i=0;i<notes.length();i++){
                JSONObject data=notes.getJSONObject(i);
                if(!key.equals(data.optString("id"))||data.optLong("due")!=due)continue;
                if(watch.last==null||watch.failures>0||!FocusStore.allowed(store.prefs(),data.optString("kind"),peer)){
                    scheduled.put(key,due);control.schedule(()->remind(peer,key,due),60,TimeUnit.SECONDS);return;
                }
                if(!data.optString("scope").equals(watch.last.scope))return;
                Intent open=new Intent(this,MainActivity.class).setAction("dev.amo.FOCUS").setData(Uri.parse("amo-focus://later/"+key)).putExtra("target",data.toString());
                manager.notify(peer+":later:"+key,3,notification(ALERT,"稍后提醒 · "+watch.name,data.optString("text"),open).setAutoCancel(true).build());
                store.api(new JSONObject().put("snooze",key),peers());MainActivity.signal("studio-inbox");return;
            }
        }catch(Exception ignored){}
    }
    // All state transitions run on control. A slow/offline PC never occupies the scheduler.
    private void schedule(String id,Watch w,int seconds) {
        if(w.timer!=null)w.timer.cancel(false);
        w.timer=control.schedule(()->{
            if(watches.get(id)!=w)return;
            if(!manager.areNotificationsEnabled()||manager.getNotificationChannel(ALERT).getImportance()==NotificationManager.IMPORTANCE_NONE){
                stopSelf();return;
            }
            w.timer=null;
            long started=SystemClock.elapsedRealtimeNanos();
            w.started=started;
            final long since=w.cursor;
            final String scope=w.last==null?"":w.last.scope;
            final int failures=w.failures;
            queries.execute(()->{
                JSONObject result=null;
                try {
                    JSONObject action=new JSONObject().put("op","list").put("edition",2).put("directory",true).put("focus",true);
                    if(since>0)action.put("watch",new JSONObject().put("since",since).put("scope",scope));
                    result=command(id,action);
                }catch(Devices.Rejected rejected){
                    if(rejected.getMessage().contains("撤销")||rejected.getMessage().contains("授权已变化"))
                        enqueue(()->{if(w.started==started)reset(id,w);});
                }catch(Exception offline){
                    if(failures==0||failures%4==0)try{
                        if(store.prefs().optBoolean("discover",true)){
                            String address=devices.discover(id);
                            devices.request(new JSONObject().put("op","relocate").put("id",id).put("address",address));
                            MainActivity.signal("studio-address");changed();
                        }
                    }catch(Exception ignored){ /* Preserve the pinned peer and last good snapshot. */ }
                }
                JSONObject reply=result;
                enqueue(()->{
                    if(watches.get(id)!=w||w.started!=started)return;
                    try { if(reply!=null){accept(id,w,started,reply);return;} }
                    catch(Exception ignored){ /* Retry a failed read, never a write. */ }
                    ++w.failures;
                    if(w.failures==2&&w.last!=null)try{
                        FocusChanges.Alert a=new FocusChanges.Alert(FocusChanges.Kind.ERROR,"电脑离线 · "+w.name,"","","");
                        JSONObject prefs=store.prefs();
                        JSONObject note=send(id,w,"offline",a,null,prefs);
                        store.record(id,w.last,w.cursor,new JSONArray().put(note));
                        MainActivity.signal("studio-inbox");
                    }catch(Exception ignored){}
                    widget();schedule(id,w,FocusChanges.delay(w.failures,false));
                });
            });
        },seconds,TimeUnit.SECONDS);
    }
    private void accept(String id,Watch w,long started,JSONObject reply) throws Exception {
        String scope=reply.optString("scope");
        boolean reset=w.last==null||!scope.equals(w.last.scope);
        FocusChanges next=new FocusChanges(reset?null:w.last);
        next.scope=scope;
        JSONObject prefs=store.prefs();
        int minutes=Math.max(1,prefs.optInt("stall",15));
        int pending=0,running=0,errors=0;
        List<FocusBall.Row> entries=new ArrayList<>();
        Map<String,JSONObject> quick=new HashMap<>();
        Map<String,String> titles=new HashMap<>();
        JSONArray sessions=reply.getJSONArray("sessions");
        for(int i=0;i<sessions.length();i++) {
            JSONObject s=sessions.getJSONObject(i);
            if(s.optBoolean("archived") || "sub".equals(s.optString("kind"))) continue;
            String key=s.getString("id"), status=s.getString("status"),task=s.optString("taskId",key),title=s.getString("title");
            String name=s.optString("name");
            if(!name.isEmpty()&&!name.equals(title))title+=" · "+name;
            titles.put(key,title);
            boolean stalled=false;
            if(status.equals("running")){
                running++;
                try{
                    long at=java.time.Instant.parse(s.optString("lastActivity",s.getString("updatedAt"))).toEpochMilli();
                    stalled=System.currentTimeMillis()-at>=minutes*60000L;
                }catch(Exception ignored){}
            }
            if(status.equals("error")||status.equals("interrupted"))errors++;
            JSONArray requests=s.optJSONArray("requests");
            if(requests!=null&&requests.length()>0){
                for(int j=0;j<requests.length();j++){
                    JSONObject r=requests.getJSONObject(j);
                    pending++;
                    if(r.has("reply")&&r.has("prompt"))quick.put(FocusChanges.sessionKey(key)+"/"+r.getString("id"),r);
                    next.request(key,task,title,r.getString("id"),"approval".equals(r.getString("type")));
                    if(prefs.optBoolean("ball"))entries.add(ballRow(id,scope,key,task,"待处理 · "+title,r,null,prefs));
                }
                if(status.equals("awaiting-answer")||status.equals("awaiting-approval"))status="waiting";
            }else{
                if("approval".equals(s.optString("waiting")))status="awaiting-approval";
                if("question".equals(s.optString("waiting")))status="awaiting-answer";
            }
            if(requests==null&&status.startsWith("awaiting"))pending++;
            if(status.equals("running")&&requests==null&&prefs.optBoolean("ball")){
                String at=reply.optBoolean("mobileTools")&&reply.getJSONArray("rights").toString().contains("\"stop\"")?s.optString("startedAt",null):null;
                entries.add(ballRow(id,scope,key,task,"执行中 · "+title,null,at,prefs));
            }
            if(stalled&&requests==null){
                errors++;
                next.attention("idle:"+key,task,key,FocusChanges.Kind.ERROR,minutes+" 分钟未更新 · "+title);
            }
            next.session(key,task,title,status,s.isNull("endedAt")?"":s.getString("endedAt"));
        }
        JSONArray tasks=reply.getJSONObject("directory").getJSONArray("tasks");
        for(int i=0;i<tasks.length();i++){
            JSONObject task=tasks.getJSONObject(i);
            if(task.optBoolean("archived"))continue;
            String taskId=task.getString("id"),title=task.getString("title");
            next.task(taskId,title,task.getString("column"));
            if(task.has("reviewId")){pending++;next.attention("review:"+task.getString("reviewId"),taskId,"",FocusChanges.Kind.WAITING,"待验收 · "+title);}
            JSONArray decisions=task.optJSONArray("decisionIds");
            if(decisions!=null)for(int q=0;q<decisions.length();q++){
                pending++;next.attention("decision:"+decisions.getString(q),taskId,"",FocusChanges.Kind.WAITING,"等待决策 · "+title);
            }
        }
        if(control.isShutdown())return;
        String prefix=id+":";
        for(android.service.notification.StatusBarNotification n:manager.getActiveNotifications()){
            String tag=n.getTag();
            if(n.getId()==2&&tag!=null&&tag.startsWith(prefix)&&(reset||!next.contains(tag.substring(prefix.length()))))manager.cancel(tag,2);
        }
        long cursor=reply.optLong("eventSeq",0);
        JSONArray history=new JSONArray();
        JSONArray missed=reply.optJSONArray("missed");
        if(!reset&&missed!=null)for(int i=0;i<missed.length();i++){
            JSONObject row=missed.getJSONObject(i);
            String session=row.getString("session");
            if(titles.containsKey(session))history.put(note(id,scope,new FocusChanges.Alert(FocusChanges.Kind.HISTORY,"补记 · "+row.getString("label")+" · "+titles.get(session),"",session,"")).put("at",row.optString("at")));
        }
        if(reply.optBoolean("gap"))history.put(note(id,scope,new FocusChanges.Alert(FocusChanges.Kind.HISTORY,"部分旧事件已过期，请核对工作台","","","")));
        boolean moved=w.cursor!=cursor||w.failures>0||reset;
        if(!next.alerts.isEmpty()){
            JSONArray paired=peers();
            boolean valid=false;
            for(int i=0;i<paired.length();i++)if(id.equals(paired.getJSONObject(i).getString("id")))valid=true;
            if(!valid||control.isShutdown())return;
            for(Map.Entry<String,FocusChanges.Alert> entry:next.alerts.entrySet()){
                String key=entry.getKey();
                FocusChanges.Alert a=entry.getValue();
                history.put(send(id,w,key,a,quick.get(key),prefs));
            }
        }
        boolean changed=moved||history.length()>0||!w.last.current.equals(next.current);
        if(changed)store.record(id,next,cursor,history);
        w.rows=entries;
        w.pending=pending;w.running=running;w.errors=errors;
        w.last=next;w.started=started;w.failures=0;w.cursor=cursor;w.watching=cursor>0;
        widget();
        if(changed){
            MainActivity.signal("studio-inbox");
            if(w.watching)MainActivity.signal("studio-events");
        }
        android.os.PowerManager power=getSystemService(android.os.PowerManager.class);
        boolean economical=power.isPowerSaveMode()||!power.isInteractive()||network.isActiveNetworkMetered();
        int delay=w.watching?1:FocusChanges.delay(0,next.busy);
        if(economical&&!next.busy&&!MainActivity.foreground()&&prefs.optBoolean("economy",true))delay=Math.max(delay,power.isPowerSaveMode()?45:15);
        schedule(id,w,delay);
    }
    private void reset(String id,Watch w){
        w.last=null;w.cursor=0;w.watching=false;
        try{FocusChanges empty=new FocusChanges(null);empty.scope="";store.record(id,empty,0,new JSONArray());}catch(Exception ignored){}
        for(android.service.notification.StatusBarNotification n:manager.getActiveNotifications())
            if(n.getTag()!=null&&n.getTag().startsWith(id+":"))manager.cancel(n.getTag(),n.getId());
        MainActivity.signal("studio-inbox");
    }
    private FocusBall.Row ballRow(String peer,String scope,String session,String task,String title,JSONObject r,String started,JSONObject prefs)throws Exception{
        String item=r==null?"":r.getString("id");
        JSONObject data=note(peer,scope,new FocusChanges.Alert(FocusChanges.Kind.WAITING,title,task,session,item));
        Intent open=new Intent(this,MainActivity.class).setAction("dev.amo.FOCUS").putExtra("target",data.toString());
        String prompt=r!=null&&r.has("reply")&&prefs.optBoolean("reply",true)?r.optString("prompt",null):null;
        return new FocusBall.Row(title,open,prompt,started==null&&prompt==null?null:text->queries.execute(()->{
            try{
                JSONObject action=new JSONObject().put("sessionId",session).put("requestId",data.getString("id"));
                if(started!=null)action.put("op","stop").put("startedAt",started);
                else action.put("op","answer").put("inlineScope",scope).put("itemId",item).put("answers",new JSONArray().put(
                    new JSONObject().put("id",r.getString("reply")).put("selected",new JSONArray()).put("other",text)));
                command(peer,action);toast(started==null?"已回答":"已请求停止");
            }catch(Exception e){toast("结果未确认，请打开会话核对");}
        }));
    }
    private void toast(String text){new android.os.Handler(getMainLooper()).post(()->android.widget.Toast.makeText(this,text,android.widget.Toast.LENGTH_SHORT).show());}
    private void widget(){
        List<FocusBall.Row> rows=new ArrayList<>();
        int pending=0,running=0,errors=0,online=0;
        for(Watch w:watches.values())if(w.last!=null&&w.failures==0){
            rows.addAll(w.rows);
            pending+=w.pending;running+=w.running;errors+=w.errors;online++;
        }
        try{
            JSONObject prefs=store.prefs();
            ball.publish(!MainActivity.foreground()&&prefs.optBoolean("ball")&&(!prefs.optBoolean("autoHide",true)||pending+running>0||highlight!=null),pending,running,rows,highlight);
            highlight=null;
        }catch(Exception ignored){}
        FocusWidget.publish(this,pending,running,errors,online,watches.size());
    }
    private JSONObject command(String id,JSONObject action)throws Exception{
        return devices.request(new JSONObject().put("op","command").put("id",id).put("action",action));
    }
    private JSONObject note(String peer,String scope,FocusChanges.Alert a)throws Exception{
        return new JSONObject().put("id",UUID.randomUUID().toString()).put("time",System.currentTimeMillis()).put("scope",scope)
            .put("peer",peer).put("task",a.task).put("session",a.session).put("item",a.item).put("text",a.text).put("kind",a.kind.value);
    }
    private JSONObject send(String peer,Watch w,String key,FocusChanges.Alert a,JSONObject question,JSONObject prefs)throws Exception{
        String tag=peer+":"+key;
        JSONObject data=note(peer,w.last.scope,a).put("delivery",key.startsWith("review:")||key.startsWith("decision:"));
        if(data.optBoolean("delivery"))data.put("item",key.substring(key.indexOf(':')+1));
        if(!FocusStore.allowed(prefs,a.kind.value,peer))return data;
        Uri uri=new Uri.Builder().scheme("amo-focus").authority("local").appendPath(tag).build();
        Intent open=new Intent(this,MainActivity.class).setAction(a.task.isEmpty()&&a.session.isEmpty()?"dev.amo.WIDGET":"dev.amo.FOCUS")
            .setData(uri).putExtra("target",data.toString());
        Notification.Builder builder=notification(ALERT,"Focus · "+w.name,a.text,open).setAutoCancel(true);
        if(question!=null&&prefs.optBoolean("reply",true)&&android.os.Build.VERSION.SDK_INT>=31){
            String prompt=question.getString("prompt");
            builder.setContentText(prompt).setStyle(new Notification.BigTextStyle().bigText(a.text+"\n"+prompt));
            Intent answer=new Intent(this,FocusService.class).setAction("dev.amo.REPLY").setData(uri)
                .putExtra("data",data.toString()).putExtra("question",question.getString("reply")).putExtra("tag",tag);
            PendingIntent action=PendingIntent.getService(this,0,answer,PendingIntent.FLAG_UPDATE_CURRENT|PendingIntent.FLAG_MUTABLE);
            Notification.Action.Builder reply=new Notification.Action.Builder(null,"回复",action)
                .addRemoteInput(new RemoteInput.Builder("text").setLabel("回答这个问题").build());
            reply.setAuthenticationRequired(true);
            builder.addAction(reply.build());
        }
        highlight=a.text;
        manager.notify(tag,2,builder.build());
        return data;
    }
    private void reply(Intent intent){
        try{
            android.os.Bundle bundle=RemoteInput.getResultsFromIntent(intent);
            if(bundle==null)return;
            String text=bundle.getCharSequence("text","").toString().trim();
            if(text.isEmpty()||text.length()>4096)throw new IllegalArgumentException();
            JSONObject data=new JSONObject(intent.getStringExtra("data"));
            String peer=data.getString("peer"),session=data.getString("session"),item=data.getString("item"),question=intent.getStringExtra("question");
            JSONObject answer=new JSONObject().put("id",question).put("selected",new JSONArray()).put("other",text);
            command(peer,new JSONObject().put("op","answer").put("sessionId",session).put("itemId",item)
                .put("inlineScope",data.getString("scope")).put("answers",new JSONArray().put(answer)).put("requestId",data.getString("id")));
            manager.cancel(intent.getStringExtra("tag"),2);
            try{
                store.api(new JSONObject().put("mark",data.getString("id")),peers());
                MainActivity.signal("studio-inbox");
            }catch(Exception ignored){ /* The host already confirmed the answer. */ }
        }catch(Exception failed){
            manager.notify(intent.getStringExtra("tag"),2,notification(ALERT,"回复结果未确认","请打开工作台核对，未自动重发",new Intent(this,MainActivity.class).setAction("dev.amo.WIDGET")).build());
        }
    }
}
