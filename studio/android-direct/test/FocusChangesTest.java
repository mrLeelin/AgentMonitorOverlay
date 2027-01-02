package dev.amo.studio.direct;

public class FocusChangesTest {
    static FocusChanges sample(FocusChanges last,String status,String end,int count) {
        FocusChanges changes=new FocusChanges(last);
        changes.session("s","t","示例",status,end);
        changes.task("t","示例","doing");
        if(changes.alerts.size()!=count) throw new AssertionError(status+" "+changes.alerts);
        return changes;
    }

    public static void main(String[] args) {
        FocusChanges state=sample(null,"idle","1",0);
        state=sample(state,"idle","1",0);
        state=sample(state,"idle","2",1);
        for(String status:new String[]{"awaiting-approval","awaiting-answer","awaiting-review","interrupted","error","completed","idle"}) {
            state=sample(state,"running","",0);
            state=sample(state,status,"",1);
            String expected=status.startsWith("awaiting-")?"waiting":status.equals("error")||status.equals("interrupted")?"error":"done";
            if(!state.alerts.get(FocusChanges.sessionKey("s")).kind.value.equals(expected))throw new AssertionError(status);
            state=sample(state,status,"",0);
        }
        if(!FocusChanges.quiet(23,22,8)||!FocusChanges.quiet(7,22,8)||FocusChanges.quiet(8,22,8)||FocusChanges.quiet(14,22,8))throw new AssertionError("quiet hours");
        FocusChanges stale=new FocusChanges(state);
        stale.attention("idle:s","t","s",FocusChanges.Kind.ERROR,"等待回复");
        FocusChanges repeated=new FocusChanges(stale);
        repeated.attention("idle:s","t","s",FocusChanges.Kind.ERROR,"Timeout");
        if(stale.alerts.size()!=1||!repeated.alerts.isEmpty())throw new AssertionError("repeated timeout");
        if(stale.alerts.get("idle:s").kind!=FocusChanges.Kind.ERROR)throw new AssertionError("timeout used translated label");
        repeated.attention("review:r","t","s",FocusChanges.Kind.WAITING,"运行出错的报告");
        if(repeated.alerts.get("review:r").kind!=FocusChanges.Kind.WAITING)throw new AssertionError("review used translated label");
        FocusChanges done=new FocusChanges(state);
        done.task("t","示例","done");
        if(done.alerts.size()!=1) throw new AssertionError();
        if(done.alerts.get("tt").kind!=FocusChanges.Kind.DONE)throw new AssertionError("task");
        FocusChanges multi=new FocusChanges(state);
        multi.request("s","t","主会话","q1",true);
        multi.request("s","t","主会话","q2",false);
        multi.session("branch","t","分支","completed","3");
        multi.task("t","示例","done");
        if(multi.alerts.size()!=4||!multi.busy)throw new AssertionError("lost an alert");
        if(!multi.alerts.get(FocusChanges.sessionKey("s")+"/q2").item.equals("q2"))throw new AssertionError();
        FocusChanges same=new FocusChanges(multi);
        same.request("s","t","主会话","q2",false);
        same.session("branch","t","分支","completed","3");
        same.task("t","示例","done");
        if(!same.alerts.isEmpty()||same.contains(FocusChanges.sessionKey("s")+"/q1"))throw new AssertionError("stale alert");
        FocusChanges resolving=new FocusChanges(same);
        resolving.session("s","t","主会话","awaiting-answer","3");
        if(!resolving.alerts.isEmpty())throw new AssertionError("answered request repeated");
        if(FocusChanges.delay(0,true)!=10||FocusChanges.delay(0,false)!=30||FocusChanges.delay(2,false)!=20||FocusChanges.delay(20,false)!=120)
            throw new AssertionError("poll interval");
    }
}
