/* Queue checks: randomized open plays run through the real app code, with the club's rules checked after every
   action. Loaded into the app page by dev/queue-check.html. Nothing is saved: the app's save is switched off and
   its state is put back afterwards.
   window.__fuzz(nights, seed, opts) -> { nights, actions, failures:[{rule, detail, trail}], stats, rest:[minutes] }
   opts: players, courts, mix:[novice, lowint, highint] weights, counts:{level:n} (an exact roster instead), calm (arrivals
   and games only), drags:false, undo:false. stats also counts repeats: sameFour (a group that already played together
   tonight), trioAny (three of the four shared a court earlier), trioLast (three walk straight back on together). */
window.__fuzz=function(nNights, seed0, opts){
  const RESTM=(typeof REST_MIN==="number")?REST_MIN:3, CF=(typeof courtFallback==="function")?courtFallback:(()=>null), RT=(typeof restTick==="function")?restTick:(()=>{}), LGE=(typeof lastGameEnds==="function")?lastGameEnds:(()=>{ const m={}; (state.log||[]).forEach(g=>[...g.w,...g.l].forEach(x=>{ m[x.id]=Math.max(m[x.id]||0,g.t||0); })); return m; });
  opts=opts||{};
  const MIXOK=(typeof mixOK==="function")?mixOK:(()=>false), LEGAL=ids=>levelsOK(ids)||MIXOK(ids);
  const LV=["novice","lowint","highint"], MIX=[[1,1,1],[1,1,3],[3,1,1],[1,3,1],[2,0.4,2],[1,0.3,3],[0,1,1],[1,1,0]];
  const out={nights:0,actions:0,failures:[],stats:{starts:0,exceptionStarts:0,restBreaks:0,idleMinutes:0,maxWait:0,drags:0,ticks:0,undo:0,setups:0,auto:0,sameFour:0,trioAny:0,trioLast:0},waits:[],spread:[]};
  // counted from the game log here, so an older version of the app can be measured the same way
  const ids4=x=>[...x.w,...x.l].map(y=>y.id), key4=g=>g.slice().sort().join("|");
  const RG=g=>(state.log||[]).filter(x=>key4(ids4(x))===key4(g));
  const TG=g=>{ const set=new Set(g), lastG={}, outT=[]; (state.log||[]).forEach((x,i)=>ids4(x).forEach(id=>{ if(set.has(id)) lastG[id]=i; }));
    (state.log||[]).forEach((x,i)=>{ const inG=ids4(x).filter(id=>set.has(id)); if(inG.length===3) outT.push({last:inG.every(id=>lastG[id]===i)}); }); return outT; };
  const realNow=Date.now;
  const sv={save:window.save,toast:window.toast,confirm:window.confirm}, wasAdmin=sessionStorage.getItem(ADMIN_OK);
  const keepState=state, keepUndo=undoStack.slice();
  const hasAudit=typeof auditPending!=="undefined", keepPend=hasAudit?auditPending.slice():null, keepOut=hasAudit?auditOut.slice():null;   // simulated actions must never reach the real audit
  window.save=()=>{}; window.toast=()=>{}; window.confirm=()=>true;
  sessionStorage.setItem(ADMIN_OK,"1");
  let trail=[]; const fail=(night,t,rule,detail)=>{ if(out.failures.length<40) out.failures.push({night,min:Math.round(t),rule,detail,trail:out.failures.some(f=>f.night===night)?undefined:trail.slice(-10)}); };
  try{
  for(let night=0; night<nNights; night++){
    let r=(seed0+night*7919)>>>0; const rnd=()=>{r=r+0x6D2B79F5|0;let t=Math.imul(r^r>>>15,1|r);t=t+Math.imul(t^t>>>7,61|t)^t;return((t^t>>>14)>>>0)/4294967296;};
    const pick=a=>a[Math.floor(rnd()*a.length)];
    const t0=1800000000000; let now=t0; Date.now=()=>now; const minute=()=>(now-t0)/60000;
    const roster=opts.counts ? (()=>{ const a=[]; Object.entries(opts.counts).forEach(([l,n])=>{ for(let i=0;i<n;i++) a.push(l); });
      for(let i=a.length-1;i>0;i--){ const j=Math.floor(rnd()*(i+1)); const t=a[i]; a[i]=a[j]; a[j]=t; } return a; })() : null;
    const nP=roster?roster.length:(opts.players||(4+Math.floor(rnd()*33))), nC=opts.courts||(1+Math.floor(rnd()*4));
    const mix=opts.mix||pick(MIX); const wsum=mix.reduce((a,b)=>a+b,0);
    const lvl0=()=>{ let x=rnd()*wsum; for(let i=0;i<3;i++){ if((x-=mix[i])<0) return LV[i]; } return LV[2]; };
    const lvl=()=>{ const l=lvl0(); return (l==="highint" && !opts.noAdvanced && rnd()<0.3) ? "advanced" : l; };   // some High Ints are Advanced
    state=fresh(); state.courts=[]; for(let i=0;i<nC;i++) state.courts.push({id:"c"+(i+1),seats:[null,null,null,null],started:null});
    for(let i=1;i<=nP;i++) state.players["p"+i]={id:"p"+i,name:"N"+night+"-"+i,level:roster?roster[i-1]:lvl(),in:false,openMix:true,qkey:0,games:0,wins:0,losses:0,pg:0};
    state.seq=nP+1; state.queue=[]; state.session={active:true,startedAt:now,name:"fuzz",id:now};
    try{ undoStack.length=0; }catch(e){} trail=[];
    const early=opts.calm ? Math.max(4,Math.floor(nP*0.8)) : Math.max(4,Math.floor(nP*(0.3+rnd()*0.6)));
    const arrivals=Object.keys(state.players).map((id,i)=>({id,t:t0+(i<early?Math.floor(rnd()*3*60000):Math.floor(rnd()*(opts.calm?25:70)*60000))})).sort((a,b)=>a.t-b.t);
    const ends={}, pendingStart={}, adminMade=new Set(), levelChanged=new Set(), left=new Set(); let freeSince={};
    const pinKeys=()=>(state.frontPinned||[]).map(fourKey);
    const lastEnd=LGE;
    const restedOK=(id,e)=>!e[id] || now-e[id]>=RESTM*60000;
    // every 4-player combination of rested, queued players that the level and pair rules allow
    const legalRestedGroupExists=()=>{
      const e=lastEnd(), lset=new Set(state.qlocked||[]);
      const ids=state.queue.filter(id=>(restedOK(id,e)||lset.has(id)) && !P(id).grp);
      const n=ids.length;
      for(let a=0;a<n;a++)for(let b=a+1;b<n;b++)for(let c=b+1;c<n;c++)for(let d=c+1;d<n;d++){
        const g=[ids[a],ids[b],ids[c],ids[d]];
        if(!levelsOK(g)) continue;
        if(g.some(x=>{ const pt=P(x).partner; return pt && !g.includes(pt); })) continue;
        return g;
      }
      return null;
    };
    // the first legal foursome among ids (level rules, pairs together; Play-again players left out), or null
    const legalAmong=ids=>{ ids=ids.filter(id=>!P(id).grp); const n=ids.length;
      for(let a=0;a<n;a++)for(let b=a+1;b<n;b++)for(let c=b+1;c<n;c++)for(let d=c+1;d<n;d++){ const g=[ids[a],ids[b],ids[c],ids[d]];
        if(LEGAL(g) && !g.some(x=>{ const pt=P(x).partner; return pt && !g.includes(pt); })) return g; } return null; };
    const anyLegalGroupExists=()=>{ const ids=state.queue.filter(id=>!P(id).grp), n=ids.length;
      for(let a=0;a<n;a++)for(let b=a+1;b<n;b++)for(let c=b+1;c<n;c++)for(let d=c+1;d<n;d++){ const g=[ids[a],ids[b],ids[c],ids[d]];
        if(LEGAL(g) && !g.some(x=>{ const pt=P(x).partner; return pt && !g.includes(pt); })) return true; } return false; };
    const check=(label)=>{
      out.actions++; if(label!=="clock") { trail.push(Math.round(minute()*10)/10+" "+label+" | courts "+state.courts.map(c=>c.seats.map(x=>x?nm(x).replace(/^Nd+-/,""):"-").join(",")).join(" ; ")+" | queue "+state.queue.map(x=>P(x)?nm(x).replace(/^Nd+-/,""):"??"+x).join(",")); if(trail.length>30) trail.shift(); }
      const e=lastEnd(), man=manualActive(), gq=queueGroups(), lset=new Set(state.qlocked||[]);
      // consistency: nobody lost or doubled
      const seen={}; state.queue.forEach(id=>{ seen[id]=(seen[id]||0)+1; }); state.courts.forEach(c=>c.seats.forEach(id=>{ if(id) seen[id]=(seen[id]||0)+1; }));
      Object.entries(seen).forEach(([id,k])=>{ if(k>1) fail(night,minute(),"player in two places",nm(id)+" after "+label); });
      Object.values(state.players).forEach(p=>{ if(p.in && p.level && !seen[p.id]) fail(night,minute(),"checked-in player missing",p.name+" after "+label); });
      gq.groups.forEach((g,i)=>{
        if(g.length!==4 || new Set(g).size!==4) fail(night,minute(),"group not four players",label);
        if(g.some(x=>!state.queue.includes(x))) fail(night,minute(),"group has someone not in line",label);
        if(!man && !LEGAL(g) && !g.every(x=>lset.has(x)) && !adminMade.has(fourKey(g)) && !(P(g[0]).grp && g.every(x=>P(x).grp===P(g[0]).grp)) && !g.some(x=>levelChanged.has(x))) fail(night,minute(),"illegal levels",g.map(x=>nm(x)+"/"+lvlAbbr(P(x).level)).join(" ")+" after "+label);
      });
      // the rest rule on Next up / Group 2: rested players first; a just-off player only when the rested ones cannot
      // make the group, those who came off earliest first, and such a group is never fixed
      if(!man){
        const slots=gq.groups.slice(0,Math.max(1,pinnedGroups()));
        slots.forEach((g,i)=>{
          if(adminMade.has(fourKey(g))) return;
          const fresh=g.filter(x=>!lset.has(x) && !restedOK(x,e)); if(!fresh.length) return;
          const where=i?"Group 2":"Next up", who=fresh.map(x=>nm(x)+" rested "+((now-e[x])/60000).toFixed(1)+"m").join(", ");
          if(typeof isFixed==="function" ? isFixed(g) : pinKeys().includes(fourKey(g))) fail(night,minute(),"a group with a just-off player was fixed ("+where+")",who+" after "+label);
          const avail=state.queue.filter(x=>!slots.slice(0,i).flat().includes(x)), restedIds=avail.filter(x=>lset.has(x)||restedOK(x,e));
          const alt=legalAmong(restedIds);
          if(alt){ fail(night,minute(),"just-off player in "+where+" though rested players could make it",who+" · rested option "+alt.map(nm).join("/")+" after "+label); return; }
          const isFresh=x=>!lset.has(x)&&!restedOK(x,e), ids=avail.filter(x=>!P(x).grp), n=ids.length; let fewest=5;
          for(let a=0;a<n;a++)for(let b=a+1;b<n;b++)for(let c=b+1;c<n;c++)for(let d=c+1;d<n;d++){ const q=[ids[a],ids[b],ids[c],ids[d]];
            if(!LEGAL(q) || q.some(x=>{ const pt=P(x).partner; return pt && !q.includes(pt); })) continue; const f=q.filter(isFresh).length; if(f<fewest) fewest=f; }
          if(fresh.length>fewest) fail(night,minute(),"more players just off court than needed in "+where,who+" · a legal group needs only "+fewest+" after "+label);
        });
      }
      const w=Math.max(0,...state.queue.map(id=>(now-waitSince(id))/60000)); if(w>out.stats.maxWait){ out.stats.maxWait=w; const id=state.queue.reduce((a,b)=>waitSince(a)<=waitSince(b)?a:b); const p=P(id); out.longest=p.name+" "+lvlAbbr(p.level)+(p.partner?" pair with "+nm(p.partner)+"/"+lvlAbbr(P(p.partner).level)+(onCourt(p.partner)?" (on court)":state.queue.includes(p.partner)?"":" (partner not in line)"):"")+(p.grp?" set-up/play-again group":"")+" · queue levels "+state.queue.map(x=>lvlAbbr(P(x).level)).join("")+" · "+(manualActive()?"after a drag":""); }
    };
    const stable=(fn,label,allowLeave)=>{          // fixed groups must survive this action
      const before=pinKeys(), man0=manualActive(); fn(); const after=pinKeys();
      before.forEach(k=>{ if(k===allowLeave) return; if(!after.includes(k) && !man0) fail(night,minute(),"fixed group changed by "+label,k.split("|").map(nm).join("/")+" -> "+after.map(a=>a.split("|").map(nm).join("/")).join(" | ")); });
      check(label);
    };
    const tick=()=>{ RT(); out.stats.ticks++; };
    const tryStart=(c)=>{
      const gq=queueGroups(); const g=gq.groups[0]||CF(gq); if(!g) return false;
      const e=lastEnd(), man=manualActive(), lset=new Set(state.qlocked||[]);
      const fresh=g.filter(x=>!lset.has(x) && !restedOK(x,e));
      const fromFallback=!gq.groups[0];
      if(fresh.length && !man && !adminMade.has(fourKey(g))){
        const alt=legalRestedGroupExists();
        if(alt) fail(night,minute(),"just-off player sent on court though rested players could play",fresh.map(nm).join(", ")+" · rested option "+alt.map(nm).join("/"));
        else out.stats.exceptionStarts++;   // a topped-up group: nobody rested could make the game
      }
      const key=fourKey(g);
      if(!man && !LEGAL(g) && !adminMade.has(key) && !g.every(x=>lset.has(x)) && !(P(g[0]).grp && g.every(x=>P(x).grp===P(g[0]).grp)) && !g.some(x=>levelChanged.has(x))) fail(night,minute(),"illegal group sent on court",g.map(x=>nm(x)+"/"+lvlAbbr(P(x).level)).join(" ")+(fromFallback?" (empty-court exception)":" (Next up)"));
      if(!man && !adminMade.has(key) && !g.every(x=>lset.has(x)) && !(P(g[0]).grp && g.every(x=>P(x).grp===P(g[0]).grp))){   // the queue's own choice
        out.stats.auto++; if(RG(g).length) out.stats.sameFour++;
        const tr=TG(g); if(tr.length) out.stats.trioAny++; if(tr.some(x=>x.last)) out.stats.trioLast++;
      }
      g.forEach(x=>out.waits.push((now-waitSince(x))/60000));
      stable(()=>startCourt(c),"start",gq.groups[0]?fourKey(gq.groups[0]):null);
      { const s4=c.seats, lv=x=>P(x)&&P(x).level; if(s4.every(Boolean) && !levelsOK(s4) && MIXOK(s4) && !man && !adminMade.has(key)) [[s4[0],s4[1]],[s4[2],s4[3]]].forEach(t=>{ if(!(t.some(x=>lv(x)==="highint") && t.some(x=>lv(x)==="novice"))) fail(night,minute(),"High Int + Novice game without one of each per team",s4.map(x=>nm(x)+"/"+lvlAbbr(lv(x))).join(" ")); }); }
      if(!c.seats.every(Boolean)) { fail(night,minute(),"start did nothing",key); return false; }
      out.stats.starts++; { const e2=lastEnd(); c.seats.forEach(x=>{ if(e2[x]){ const m=(now-e2[x])/60000; out.rest=out.rest||[]; out.rest.push(m); } }); } ends[c.id]=now+(6+rnd()*10)*60000; delete freeSince[c.id]; return true;
    };
    let ai=0, guard=0;
    while(minute()<240 && guard++<4000){
      // next event: an arrival, a game end, a pending admin tap on Start, or a 15-second look at the screen
      const busy=state.courts.filter(c=>c.seats.every(Boolean));
      const tEnd=Math.min(...busy.map(c=>ends[c.id]),Infinity);
      const tArr=ai<arrivals.length?arrivals[ai].t:Infinity;
      const tStart=Math.min(...Object.values(pendingStart),Infinity);
      const t=Math.min(tEnd,tArr,tStart,now+15000);
      now=Math.max(now,t);
      if(t===tArr){ const id=arrivals[ai++].id; stable(()=>checkIn(id),"check-in"); }
      else if(t===tEnd){ const c=busy.find(c=>ends[c.id]===tEnd);
        if(rnd()<0.08) stable(()=>toggleAgain(c),"play again on");
        stable(()=>finishGame(c, rnd()<.5?"A":"B", rnd()<.7?{ws:11,ls:Math.floor(rnd()*10)}:null),"picking a winner");
        pendingStart[c.id]=now+Math.floor(rnd()*rnd()*120000); freeSince[c.id]=now; }
      else if(t===tStart){ const id=Object.keys(pendingStart).find(k=>pendingStart[k]===tStart); delete pendingStart[id]; const c=state.courts.find(x=>x.id===id); if(!c.seats.some(Boolean) && !tryStart(c)) pendingStart[id]=now+30000; }
      else {
        tick();
        const before=pinKeys(); check("clock");
        // random admin actions, a few times an hour each
        const x=opts.calm ? (rnd()<0.05?0.055:1) : rnd();   /* calm: only the odd +2 min */
        const waiting=state.queue.slice();
        if(x<0.012 && waiting.length){ const id=pick(waiting); left.add(id); checkOut(id); check("check-out");   /* may break a group, so not a stability check */ }
        else if(x<0.02){ const out_=Object.values(state.players).filter(p=>!p.in&&p.level&&ai>=arrivals.length); if(out_.length){ const id=pick(out_).id; stable(()=>checkIn(id),"re-check-in"); } }
        else if(x<0.03 && waiting.length>=2){ const a=pick(waiting), b=pick(waiting); if(a!==b && !onCourt(a)&&!onCourt(b)){ selPair=null; const before=pinKeys(); pairToggle(a); pairToggle(b);   /* a pair may re-form the fixed groups it touches, nothing else */
          before.forEach(k=>{ const m=k.split("|"); if(!pinKeys().includes(k) && !m.includes(a) && !m.includes(b)) fail(night,minute(),"fixed group changed by pairing",m.map(nm).join("/")); });   /* only the groups the pair is in may re-form */ check("pairing"); } }
        else if(x<0.04 && opts.drags!==false && waiting.length>=2){ const a=pick(waiting), b=pick(waiting); if(a!==b){ out.stats.drags++; doSwap({type:"queue",id:a},{type:"queue",id:b}); commit(); pinKeys().forEach(k=>adminMade.add(k)); check("drag"); } }
        else if(x<0.05){ const g=queueGroups().groups; if(g.length>2){ const gg=pick(g.slice(2)); toggleGroupLock(gg); adminMade.add(fourKey(gg)); check("lock a group"); } }
        else if(x<0.06){ stable(()=>skipTime(),"+2 min"); tick(); check("+2 min tick"); }
        else if(x<0.065 && waiting.length){ const id=pick(waiting); levelChanged.add(id); setLevel(id, pick(LV)); check("level change"); }
        else if(x<0.07 && undoStack.length && opts.undo!==false){ out.stats.undo++; undo(); check("undo"); }
        else if(x<0.075 && waiting.length>=6){ setupPick=[]; const pool=waiting.slice().sort(()=>rnd()-.5); for(const id of pool){ if(setupPick.length<4 && !P(id).partner && levelsOK(setupPick.concat([id]))) setupPick.push(id); }
          if(setupPick.length===4){ out.stats.setups++; confirmSetup(); pinKeys().forEach(k=>adminMade.add(k)); check("set up game"); } }
        // a free court with nothing pending: start if anything can play, and watch for idle courts
        state.courts.forEach(c=>{ if(c.seats.some(Boolean) || pendingStart[c.id]) return;
          if(!tryStart(c)){ freeSince[c.id]=freeSince[c.id]||now;
            if(now-freeSince[c.id]>=2*60000 && anyLegalGroupExists() && !manualActive()){ out.stats.idleMinutes+=0.25; if(now-freeSince[c.id]<2*60000+15000) fail(night,minute(),"court idle 2 min while a legal game exists",c.id+" · queue "+state.queue.map(id=>nm(id)+"/"+lvlAbbr(P(id).level)).join(" ")); } } });
      }
    }
    { const early=new Set(arrivals.filter(a=>a.t-t0<3*60000).map(a=>a.id)), gs=Object.values(state.players).filter(p=>early.has(p.id) && !left.has(p.id)).map(p=>p.games);
      if(gs.length) out.spread.push(Math.max(...gs)-Math.min(...gs)); }
    out.nights++;
  }
  } catch(e){ out.failures.push({rule:"ERROR",detail:e.message+" "+(e.stack||"").split("\n").slice(1,3).join(" ")}); }
  finally{ Date.now=realNow; Object.assign(window,sv); state=keepState; undoStack.length=0; keepUndo.forEach(x=>undoStack.push(x)); if(wasAdmin===null) sessionStorage.removeItem(ADMIN_OK); if(hasAudit){ auditPending=keepPend; auditOut=keepOut; } }
  out.stats.maxWait=Math.round(out.stats.maxWait);
  return out;
};


/* Fixed-step cases, with placeholder names. Each returns a list of "PASS …" / "FAIL …" lines.
   Next up and Group 2 always show a group: rested players first, topped up with players just off court only when
   the rested ones cannot make a legal group. A topped-up group is not fixed until they have rested, and a rested
   player who checks in meanwhile takes a just-played player's place. */
function qcScene(build, steps){
  const R=[], realNow=Date.now, keep=state, sv={save:window.save,toast:window.toast}, wasAdmin=sessionStorage.getItem(ADMIN_OK);
  const hasAudit=typeof auditPending!=="undefined", keepPend=hasAudit?auditPending.slice():null, keepOut=hasAudit?auditOut.slice():null;
  const T={now:1800000000000}; Date.now=()=>T.now; window.save=()=>{}; window.toast=()=>{}; sessionStorage.setItem(ADMIN_OK,"1");
  const ok=(c,t)=>R.push((c?"PASS ":"FAIL ")+t);
  try{
    const L={B:"beginner",N:"novice",L:"lowint",H:"highint",A:"advanced"}, add=(id,l,inNow)=>{ state.players[id]={id,name:id,level:L[l],in:inNow!==false,openMix:true,qkey:0,games:0,wins:0,losses:0,pg:0,waitSince:T.now-10*60000,checkedInAt:T.now-12*60000}; };
    state=fresh(); build(add,T); commit(); steps(ok,T);
  }catch(e){ R.push("FAIL error: "+e.message); }
  finally{ Date.now=realNow; Object.assign(window,sv); state=keep; if(wasAdmin===null) sessionStorage.removeItem(ADMIN_OK); if(hasAudit){ auditPending=keepPend; auditOut=keepOut; } }
  return R;
}
const qcSlot=i=>queueGroups().groups[i]||[], qcFixed=g=>g.length===4 && (state.frontPinned||[]).some(p=>fourKey(p)===fourKey(g));
/* Oct 25: three courts, Next up fixed, two High Ints and two Novices waiting (all rested). A game of three High Ints
   and a Low Int ends. Group 2 must not take the four who just finished: the four rested players make High Int +
   Novice vs High Int + Novice, so Group 2 is them, fixed. When six more check in, nobody just off court is in the
   fixed groups. */
window.__qcOct25=function(){
  return qcScene((add,T)=>{
    state.courts=[1,2,3].map(i=>({id:"c"+i,seats:[null,null,null,null],started:null}));
    ["NextH1:H","NextH2:H","NextH3:H","NextL1:L","WaitH1:H","WaitH2:H","WaitN1:N","WaitN2:N","OffH1:H","OffL1:L","OffH2:H","OffH3:H",
     "Court1a:H","Court1b:L","Court1c:L","Court1d:L","Court3a:N","Court3b:N","Court3c:L","Court3d:N"].forEach(x=>{ const [id,l]=x.split(":"); add(id,l); });
    ["LateN1:N","LateN2:N","LateL1:L","LateL2:L","LateH1:H","LateH2:H"].forEach(x=>{ const [id,l]=x.split(":"); add(id,l,false); });
    state.courts[0].seats=["Court1a","Court1b","Court1c","Court1d"]; state.courts[2].seats=["Court3a","Court3b","Court3c","Court3d"];
    state.courts[1].seats=["OffH1","OffL1","OffH2","OffH3"]; state.courts.forEach(c=>{ c.started=T.now-10*60000; });
    state.queue=["NextH1","NextH2","NextH3","NextL1","WaitH1","WaitH2","WaitN1","WaitN2"];
    state.session={active:true,startedAt:T.now-15*60000,name:"oct25",id:T.now}; state.frontPinned=[["NextH1","NextH2","NextH3","NextL1"]];
  },(ok,T)=>{
    const off=["OffH1","OffL1","OffH2","OffH3"], late=["LateN1","LateN2","LateL1","LateL2","LateH1","LateH2"], lv=x=>P(x).level;
    const inFixed=()=>queueGroups().groups.slice(0,2).flat();
    finishGame(state.courts[1],"A",{ws:11,ls:7});
    const g2=qcSlot(1);
    ok(qcFixed(qcSlot(0)) && qcSlot(0).includes("NextH1"), "winner picked: Next up stays as it was, fixed");
    ok(g2.length===4 && ["WaitH1","WaitH2","WaitN1","WaitN2"].every(x=>g2.includes(x)), "winner picked: Group 2 is the four rested players, nobody just off court ("+g2.join("/")+")");
    ok([[g2[0],g2[1]],[g2[2],g2[3]]].every(t=>t.some(x=>lv(x)==="highint") && t.some(x=>lv(x)==="novice")), "winner picked: Group 2 has a High Int and a Novice on each side");
    ok(qcFixed(g2), "winner picked: Group 2 is fixed");
    T.now+=20000; startCourt(state.courts[1]);
    ok(state.courts[1].seats.join()==="NextH1,NextH2,NextH3,NextL1", "Start game: the fixed Next up goes on court");
    ok(!qcSlot(0).some(x=>off.includes(x)) && qcFixed(qcSlot(0)), "after the start: Next up is the rested foursome, fixed");
    ok(!qcFixed(qcSlot(1)), "after the start: Group 2 can only be the four who just finished (nobody else is waiting), so it is not fixed ("+qcSlot(1).join("/")+")");
    T.now+=60000; late.forEach(id=>checkIn(id));
    const fx=queueGroups().groups.slice(0,2);
    ok(fx.length===2 && !fx.flat().some(x=>off.includes(x)), "six rested players check in: still nobody just off court in the next groups ("+fx.map(x=>x.join("/")).join(" | ")+")");
    ok(fx.every(qcFixed), "six rested players check in: Next up and Group 2 are both fixed");
    T.now+=3*60000; restTick();
    ok(qcSlot(0).length===4, "after 3 minutes the queue still shows its groups");
  });
};
/* A small night, like the Oct 27 screenshot: two courts, six waiting after a game, only two of them rested. Next up
   must show (the two rested plus two who just finished), not fixed; once those two have rested it is fixed. */
window.__qcSmall=function(){
  return qcScene((add,T)=>{
    state.courts=[1,2].map(i=>({id:"c"+i,seats:[null,null,null,null],started:null}));
    ["Rest1:H","Rest2:N","A1:H","A2:L","A3:H","A4:H","B1:N","B2:N","B3:L","B4:N"].forEach(x=>{ const [id,l]=x.split(":"); add(id,l); });
    state.courts[0].seats=["A1","A2","A3","A4"]; state.courts[1].seats=["B1","B2","B3","B4"]; state.courts.forEach(c=>{ c.started=T.now-10*60000; });
    state.queue=["Rest1","Rest2"]; state.session={active:true,startedAt:T.now-15*60000,name:"small",id:T.now};
  },(ok,T)=>{
    finishGame(state.courts[0],"A",{ws:11,ls:5});
    const g=qcSlot(0);
    ok(g.length===4, "winner picked: Next up shows a group, not 'forming' ("+g.join("/")+")");
    ok(g.includes("Rest1"), "winner picked: the rested player who can play is in it");
    ok(!qcFixed(g), "winner picked: it is not fixed while some of them have just played");
    T.now+=REST_MIN*60000+1000; restTick();
    ok(qcFixed(qcSlot(0)), "after "+REST_MIN+" minutes: Next up is fixed");
    T.now+=20000; startCourt(state.courts[0]);
    ok(state.courts[0].seats.every(Boolean), "Start game works");
  });
};
/* Oct 27, 1:15 PM: every High Int and Low Int is on a court except two High Ints, one of whom has waited 36
   minutes. One Novice has rested; four Novices just came off. Next up must be the two High Ints, the rested Novice
   and one Novice just off court (High Int + Novice on each side) — not four Novices, three of them just off. */
window.__qcHiNov=function(){
  return qcScene((add,T)=>{
    state.courts=[1,2,3].map(i=>({id:"c"+i,seats:[null,null,null,null],started:null}));
    ["Long:H","Late:H","RestN:N","OffN1:N","OffN2:N","OffN3:N","OffN4:N","C1a:H","C1b:H","C1c:L","C1d:H","C3a:L","C3b:H","C3c:L","C3d:H"].forEach(x=>{ const [id,l]=x.split(":"); add(id,l); });
    state.players.Long.games=4; state.players.RestN.games=3; ["OffN1","OffN2","OffN3","OffN4"].forEach(id=>{ state.players[id].games=2; });
    state.players.Late.games=0; state.players.Late.pg=5;
    state.courts[0].seats=["C1a","C1b","C1c","C1d"]; state.courts[2].seats=["C3a","C3b","C3c","C3d"]; state.courts[1].seats=["OffN1","OffN2","OffN3","OffN4"];
    state.courts.forEach(c=>{ c.started=T.now-12*60000; });
    state.players.Long.waitSince=T.now-34*60000; state.players.Late.waitSince=T.now-6*60000; state.players.RestN.waitSince=T.now-11*60000;
    state.queue=["RestN","Long","Late"]; state.session={active:true,startedAt:T.now-60*60000,name:"hinov",id:T.now};
  },(ok,T)=>{
    finishGame(state.courts[1],"A",{ws:11,ls:9});
    const g=qcSlot(0), lv=x=>P(x).level;
    ok(g.includes("Long") && g.includes("Late"), "Next up has both High Ints, including the one who waited 34 minutes ("+g.join("/")+")");
    ok(g.includes("RestN") && g.filter(x=>x.startsWith("OffN")).length===1, "Next up uses the rested Novice and only one Novice just off court");
    ok([[g[0],g[1]],[g[2],g[3]]].every(t=>t.some(x=>lv(x)==="highint") && t.some(x=>lv(x)==="novice")), "teams: a High Int and a Novice on each side");
    ok(!qcFixed(g), "it is not fixed while that Novice has just played");
    T.now+=20000; startCourt(state.courts[1]);
    ok(state.courts[1].seats.includes("Long"), "Start game: the High Int who waited longest is on court");
  });
};
/* A late arrival is counted as the median games of the players already checked in (the lower middle when even),
   not as many as the busiest player. A returning player who checked out is topped up to the median the same way. */
window.__qcLate=function(){
  return qcScene((add,T)=>{
    state.courts=[1,2].map(i=>({id:"c"+i,seats:[null,null,null,null],started:null}));
    [["A",1],["B",2],["C",2],["D",2],["E",3],["F",3],["G",3],["H",4],["Busy",9]].forEach(([id,g])=>{ add(id,"L"); state.players[id].games=g; });
    add("Late","L",false); add("Back","L",false); state.players.Back.games=1;
    state.queue=["A","B","C","D","E","F","G","H","Busy"]; state.games=7; state.session={active:true,startedAt:T.now-60*60000,name:"late",id:T.now};
  },(ok,T)=>{
    checkIn("Late");
    ok(P("Late").pg===3, "a late arrival counts as the median 3 games, not the busiest player's 9 (got "+P("Late").pg+")");
    checkIn("Back");
    ok(P("Back").games+P("Back").pg===3, "a returning player with 1 game is counted at the median 3 too (got "+(P("Back").games+P("Back").pg)+")");
    ["C","D","F","G","H","Busy","Late"].forEach(id=>checkOut(id)); state.players.Late.pg=0;   // left: A 1, B 2, E 3, Back 3
    checkIn("Late");
    ok(P("Late").pg===2, "with an even count (1, 2, 3, 3) it takes the lower middle, 2 (got "+P("Late").pg+")");
  });
};
/* Advanced sits above High Int: it plays with Advanced and High Int only, never with Low Int or Novice, and neither
   last-resort mix includes it. */
window.__qcAdv=function(){
  return qcScene((add,T)=>{
    state.courts=[1,2].map(i=>({id:"c"+i,seats:[null,null,null,null],started:null}));
    ["A1:H","A2:H","H1:H","H2:H","L1:L","L2:L","N1:N","N2:N","A3:H"].forEach(x=>{ const [id,l]=x.split(":"); add(id,l); });
    ["A1","A2","A3"].forEach(id=>{ state.players[id].level="advanced"; });
    state.queue=Object.keys(state.players); state.session={active:true,startedAt:T.now-30*60000,name:"adv",id:T.now};
  },(ok,T)=>{
    const L=ids=>levelsOK(ids)||mixOK(ids);
    ok(levelsOK(["A1","A2","H1","H2"]), "two Advanced + two High Int is a normal game");
    ok(!L(["A1","A2","L1","L2"]) && !L(["A1","H1","L1","L2"]), "Advanced never plays with Low Int");
    ok(!L(["A1","N1","H1","N2"]), "Advanced is not part of the High Int + Novice mix");
    const gs=queueGroups().groups, bad=gs.filter(g=>g.some(id=>P(id).level==="advanced") && g.some(id=>["lowint","novice","beginner"].includes(P(id).level)));
    ok(gs.length>=1 && !bad.length, "the queue never groups Advanced with Low Int or Novice ("+gs.map(g=>g.join("/")).join(" | ")+")");
  });
};
/* Next up and Group 2 avoid repeats when it costs nobody. Four Low Ints come off one court and four more off another
   a little later, all on the same games; when the slots open they are mixed two and two instead of going back on as
   the same four. Only players about as owed as each other are mixed: waits within 5 minutes (10 to stop three off one
   court walking straight back on together), and never someone with more games. */
function qcVarietyCase(label, gapMin, eMoreGames, expectMix){
  return qcScene((add,T)=>{
    state.courts=[1,2,3].map(i=>({id:"c"+i,seats:[null,null,null,null],started:T.now-10*60000}));
    ["A1","A2","A3","A4","E1","E2","E3","E4"].forEach(id=>add(id,"L"));
    ["N1","N2","N3","N4","G1","G2","G3","G4","X1","X2","X3","X4"].forEach(id=>add(id,"H"));
    if(eMoreGames) ["E1","E2","E3","E4"].forEach(id=>{ state.players[id].games=1; });
    state.courts[0].seats=["A1","A2","A3","A4"]; state.courts[1].seats=["E1","E2","E3","E4"]; state.courts[2].seats=["X1","X2","X3","X4"];
    state.queue=["N1","N2","N3","N4","G1","G2","G3","G4"]; state.frontPinned=[["N1","N2","N3","N4"],["G1","G2","G3","G4"]];
    state.session={active:true,startedAt:T.now-30*60000,name:"variety",id:T.now};
  },(ok,T)=>{
    finishGame(state.courts[0],"A",{ws:11,ls:6}); T.now+=gapMin*60000;
    finishGame(state.courts[1],"A",{ws:11,ls:8}); T.now+=4*60000; restTick();
    startCourt(state.courts[0]);                                   // Next up goes on: Group 2 opens
    const g2=qcSlot(1), from=g=>["A","E"].map(c=>g.filter(x=>x[0]===c).length).join("+");
    T.now+=20000; startCourt(state.courts[1]);                     // Group 2 moves up, a new Group 2 opens
    const n=qcSlot(0), m=qcSlot(1), mixed=g=>g.length===4 && from(g)==="2+2";
    if(expectMix){
      ok(mixed(g2), label+": Group 2 mixes the two courts two and two, not the same four ("+g2.join("/")+")");
      ok(mixed(n) && mixed(m), label+": after the next start, Next up and Group 2 are both two and two ("+n.join("/")+" | "+m.join("/")+")");
      ok(qcFixed(n), label+": the mixed Next up is fixed");
    } else {
      ok(g2.length===4 && from(g2)==="4+0", label+": Group 2 is the four who came off first ("+g2.join("/")+")");
    }
  });
}
window.__qcVariety=function(){
  return [].concat(
    qcVarietyCase("Off 2 minutes apart, same games", 2, false, true),
    qcVarietyCase("Off 8 minutes apart, same games (three would walk straight back on)", 8, false, true),
    qcVarietyCase("Off 12 minutes apart: the first four have waited much longer, fairness first", 12, false, false),
    qcVarietyCase("Off 2 minutes apart, but the second four have one more game: fewer games first", 2, true, false));
};
/* On four or more courts only Next up and Group 2 are fixed; the groups after them are the plan and are formed again
   as they move up (four fixed groups on five courts sent the same four back on together, night after night). */
window.__qcFiveCourts=function(){
  return qcScene((add,T)=>{
    state.courts=[1,2,3,4,5].map(i=>({id:"c"+i,seats:[null,null,null,null],started:T.now-5*60000}));
    for(let i=1;i<=20;i++) add("C"+i,"L");
    for(let i=1;i<=20;i++) add("W"+i,"L");
    state.courts.forEach((c,k)=>{ c.seats=["C"+(4*k+1),"C"+(4*k+2),"C"+(4*k+3),"C"+(4*k+4)]; });
    state.queue=[]; for(let i=1;i<=20;i++) state.queue.push("W"+i);
    state.session={active:true,startedAt:T.now-30*60000,name:"five",id:T.now};
  },(ok,T)=>{
    const gs=()=>queueGroups().groups;
    ok(pinnedGroups()===2, "five courts: two groups are held, Next up and Group 2 (got "+pinnedGroups()+")");
    ok((state.frontPinned||[]).length===2 && qcFixed(gs()[0]) && qcFixed(gs()[1]), "Next up and Group 2 are fixed");
    ok(gs().length>=5 && !gs().slice(2).some(qcFixed), "the groups after Group 2 are shown but not fixed ("+gs().length+" groups)");
    finishGame(state.courts[0],"A",{ws:11,ls:4}); T.now+=20000; startCourt(state.courts[0]);
    ok((state.frontPinned||[]).length===2 && qcFixed(gs()[0]) && qcFixed(gs()[1]), "after a game and a start: still exactly Next up and Group 2 fixed");
  });
};
/* A game the admin set up is listed with its four players until it starts. Cancelling it leaves everyone in line or on
   their court, without the group or its lock, and Undo puts the game back exactly as it was. */
window.__qcSetup=function(){
  return qcScene((add,T)=>{
    state.courts=[1,2].map(i=>({id:"c"+i,seats:[null,null,null,null],started:null}));
    for(let i=1;i<=4;i++) add("C"+i,"L");
    for(let i=1;i<=12;i++) add("W"+i,"L");
    state.courts[0].seats=["C1","C2","C3","C4"]; state.courts[0].started=T.now-5*60000;
    state.queue=[]; for(let i=1;i<=12;i++) state.queue.push("W"+i);
    state.session={active:true,startedAt:T.now-10*60000,name:"setup",id:T.now};
  },(ok,T)=>{
    const four=a=>a.slice().sort().join(), line=()=>JSON.stringify([state.queue,state.qlocked,state.frontPinned]);
    setupPick=["W1","W4","W6","W9"]; confirmSetup();
    setupPick=["C1","W2","W5","W10"]; confirmSetup();
    const l=setupGames();
    ok(l.length===2 && four(l[0].ids)==="W1,W4,W6,W9" && four(l[1].ids)==="C1,W10,W2,W5", "both set-up games are listed with their four players");
    ok(l[1].playing.join()==="C1", "the second one is waiting for the player on court");
    const before=line();
    cancelSetup(l[1].gid);
    ok(setupGames().length===1 && onCourt("C1") && ["W2","W5","W10"].every(x=>state.queue.includes(x) && !P(x).grp && !state.qlocked.includes(x)), "cancelled: the player on court keeps playing, the others stay in line, ungrouped and unlocked");
    ok(state.queue.length===12 && new Set(state.queue).size===12, "nobody is lost or doubled");
    undo();
    ok(setupGames().length===2 && line()===before, "Undo puts the game, its locks and the line back");
    const g=setupGames().find(x=>x.slot>=0);
    state.queue=state.queue.filter(x=>!g.ids.includes(x)); state.courts[1].seats=g.ids.slice(); state.courts[1].started=T.now; commit();
    ok(!setupGames().some(x=>x.gid===g.gid), "once its four are on court it leaves the list");
  });
};
/* Bench is a break, not a category: the player leaves the line, keeps their category, arrival time and wait, and can be
   checked in again. A real check-out still starts both clocks afresh. */
window.__qcBench=function(){
  return qcScene((add,T)=>{
    state.courts=[{id:"c1",seats:[null,null,null,null],started:null}];
    for(let i=1;i<=4;i++) add("C"+i,"L");
    for(let i=1;i<=6;i++) add("W"+i,"H");
    add("Away","N",false);
    state.courts[0].seats=["C1","C2","C3","C4"]; state.courts[0].started=T.now-5*60000;
    state.queue=[]; for(let i=1;i<=6;i++) state.queue.push("W"+i);
    state.session={active:true,startedAt:T.now-10*60000,name:"bench",id:T.now};
  },(ok,T)=>{
    const p=P("W2"), at=p.checkedInAt, wait=p.waitSince;
    benchPlayer("W2");
    ok(p.level==="highint" && p.benched && !p.in && !state.queue.includes("W2"), "benched: out of the line, still High Int, Check in available");
    setLevel("W2","lowint");
    ok(p.level==="lowint" && !state.queue.includes("W2"), "changing the category of a benched player does not put them in line");
    T.now+=5*60000; checkIn("W2");
    ok(p.in && !p.benched && state.queue.filter(x=>x==="W2").length===1, "checked in again: back in line once");
    ok(p.checkedInAt===at && p.waitSince===wait+5*60000, "the bench keeps their arrival time and pauses their wait");
    P("W1").checkedInAt=at-60000; P("W6").games=2;
    const row=n=>ciRows(ciEntries()).find(r=>r.p.name===n);
    ciSid="live"; ok(row("W1").behind===2, "check-in board: an earlier arrival with fewer games is flagged");
    benchPlayer("W1"); T.now+=10*60000;
    ok(row("W1") && row("W1").behind===0 && row("W1").p.benchMs===10*60000 && row("W1").p.status.includes("Bench"), "on the bench with no games: still listed, shown as Bench for 10 min, not flagged");
    checkIn("W1"); T.now+=5*60000;
    ok(row("W1").behind===2 && row("W1").p.benchMs===10*60000, "back in line: flagged again, with the 10 min they sat out");
    benchPlayer("C1");
    ok(onCourt("C1") && P("C1").level==="lowint", "benched mid-game: they finish the game first");
    benchPlayer("Away");
    ok(!P("Away").benched, "someone who is not checked in cannot be benched");
    checkOut("W3"); T.now+=60000; checkIn("W3");
    ok(P("W3").checkedInAt===T.now && P("W3").waitSince===T.now, "a check-out and a new check-in start both clocks afresh");
  });
};
/* Dec 16: a night saved by the version that fixed one fewer than the courts carried three fixed groups on four
   courts. The queue only held two, but Group 3 was still drawn gold, as if locked. */
window.__qcOldSave=function(){
  return qcScene((add,T)=>{
    state.courts=[1,2,3,4].map(i=>({id:"c"+i,seats:[null,null,null,null],started:T.now-5*60000}));
    for(let i=1;i<=16;i++) add("C"+i,"L");
    for(let i=1;i<=16;i++) add("W"+i,"L");
    state.courts.forEach((c,k)=>{ c.seats=["C"+(4*k+1),"C"+(4*k+2),"C"+(4*k+3),"C"+(4*k+4)]; });
    state.queue=[]; for(let i=1;i<=16;i++) state.queue.push("W"+i);
    state.session={active:true,startedAt:T.now-30*60000,name:"old save",id:T.now};
  },(ok,T)=>{
    const gs=()=>queueGroups().groups;
    state.frontPinned=gs().slice(0,3).map(g=>g.slice());              // what the older version saved
    ok(state.frontPinned.length===3 && gs().length>=3, "set-up: three fixed groups saved on four courts");
    ok(isFixed(gs()[0]) && isFixed(gs()[1]), "Next up and Group 2 still count as fixed");
    ok(!isFixed(gs()[2]), "Group 3 does not count as fixed, though it is in the saved list");
    renderQueue();
    const gold=[...document.querySelectorAll("#queue .qgroup.lockedg")].length;
    ok(gold===2, "only Next up and Group 2 are drawn locked in the queue (got "+gold+")");
  });
};
/* A game started on the wrong court moves as a whole: teams, clock and marks go along, the queue is not touched, a
   court that already has a game trades with it, and Undo puts both back. */
window.__qcMove=function(){
  return qcScene((add,T)=>{
    state.courts=[1,2,3].map(i=>({id:"c"+i,name:"Name"+i,seats:[null,null,null,null],started:null}));
    for(let i=1;i<=8;i++) add("C"+i,"L");
    for(let i=1;i<=8;i++) add("W"+i,"L");
    state.courts[0].seats=["C1","C2","C3","C4"]; state.courts[0].started=T.now-5*60000; state.courts[0].dupr=true;
    state.courts[1].seats=["C5","C6","C7","C8"]; state.courts[1].started=T.now-9*60000; state.courts[1].again=true;
    state.queue=[]; for(let i=1;i<=8;i++) state.queue.push("W"+i);
    state.session={active:true,startedAt:T.now-10*60000,name:"move",id:T.now};
  },(ok,T)=>{
    const [a,b,c]=state.courts, s=x=>x.seats.join(), q=()=>JSON.stringify([state.queue,state.frontPinned]), line=q(), t1=a.started, t2=b.started;
    moveGame("c1","c3");
    ok(s(c)==="C1,C2,C3,C4" && c.started===t1 && c.dupr, "moved to the open court: same teams, clock and DUPR mark");
    ok(a.seats.every(x=>!x) && !a.started && !a.dupr && a.name==="Name1" && c.name==="Name3", "the first court is open again and both keep their names");
    ok(q()===line, "the queue and the held groups did not change");
    moveGame("c3","c2");
    ok(s(b)==="C1,C2,C3,C4" && b.started===t1 && b.dupr && !b.again && s(c)==="C5,C6,C7,C8" && c.started===t2 && c.again && !c.dupr, "onto a court with a game: the two trade places, clocks and marks included");
    undo(); undo();
    ok(s(state.courts[0])==="C1,C2,C3,C4" && s(state.courts[1])==="C5,C6,C7,C8" && state.courts[2].seats.every(x=>!x), "Undo twice puts everyone back");
    moveGame("c3","c1");
    ok(s(state.courts[0])==="C1,C2,C3,C4", "an open court has nothing to move");
  });
};
/* Someone checks out or is benched mid-game, and the game never finishes: it is cancelled, its court is removed, or they
   are swapped off. They have left, so they must not be put back in line; the others in that game are. */
window.__qcGone=function(){
  const conf=window.confirm; window.confirm=()=>true;
  const run=(what,act)=>qcScene((add,T)=>{
    state.courts=[1,2].map(i=>({id:"c"+i,seats:[null,null,null,null],started:null}));
    for(let i=1;i<=4;i++) add("C"+i,"L"); for(let i=1;i<=6;i++) add("W"+i,"L");
    state.courts[0].seats=["C1","C2","C3","C4"]; state.courts[0].started=T.now-5*60000;
    state.queue=[1,2,3,4,5,6].map(i=>"W"+i); state.session={active:true,startedAt:T.now-10*60000,name:"gone",id:T.now};
  },(ok,T)=>{
    checkOut("C1"); benchPlayer("C2"); act();
    ok(!["C1","C2"].some(x=>state.queue.includes(x)||onCourt(x)), what+": the player who checked out and the one on the bench do not go back in line");
    ok(["C3","C4"].every(x=>state.queue.filter(y=>y===x).length+(onCourt(x)?1:0)===1), what+": the others are in line or still playing, once each");
    checkIn("C1"); ok(state.queue.filter(x=>x==="C1").length===1, what+": checking in again puts them in line once");
  });
  try{ return [...run("game cancelled",()=>clearCourt(state.courts[0])), ...run("court removed",()=>removeCourt("c1")),
    ...run("swapped off",()=>{ [["W1",0],["W2",1]].forEach(([id,seat])=>{ doSwap({type:"queue",id},{type:"court",courtId:"c1",seat}); commit(); }); })]; }
  finally{ window.confirm=conf; }
};
/* Dec 26: fourteen players were removed from the roster after playing, and vanished from that night's standings. */
window.__qcRemoved=function(){
  return qcScene((add,T)=>{
    state.courts=[1,2].map(i=>({id:"c"+i,seats:[null,null,null,null],started:null}));
    for(let i=1;i<=4;i++) add("C"+i,"L"); for(let i=1;i<=6;i++) add("W"+i,"L");
    state.courts[0].seats=["C1","C2","C3","C4"]; state.courts[0].started=T.now-5*60000;
    state.queue=[1,2,3,4,5,6].map(i=>"W"+i); state.session={active:true,startedAt:T.now-10*60000,name:"removed",id:T.now};
  },(ok,T)=>{
    const row=n=>{ const p=standings().find(x=>x.name===n); return p?p.wins+"-"+p.losses:"none"; };
    finishGame(state.courts[0],"A",null);
    removePlayer("C1"); removePlayer("W6");
    ok(!P("C1") && !state.queue.includes("C1"), "removed: off the roster and out of the queue");
    ok(row("C1")==="1-0", "their games stay in the standings");
    ok(row("W6")==="none" && !removedOnes().some(p=>p.name==="W6"), "someone removed before playing leaves nothing behind");
    ciSid="live"; ok(ciEntries().some(e=>e.name==="C1" && e.games===1 && e.status.includes("Left")), "the check-in board still lists them, as Left");
    renderBoard(); const tr=[...document.querySelectorAll("#board tbody tr")].find(x=>x.textContent.includes("C1"));
    ok(tr && tr.textContent.includes("Removed") && !tr.querySelector(".edit"), "the leaderboard shows them as Removed, not editable");
    addPlayers("c1");
    ok(P("C1") && P("C1").games===1 && !P("C1").in && !removedOnes().length && standings().filter(p=>p.name==="C1").length===1, "added again: the same record, listed once, not checked in");
    checkIn("C1"); ok(state.queue.filter(x=>x==="C1").length===1, "and they can check in");
    checkOut("C1"); pushUndo(); removePlayer("C1"); undo();
    ok(P("C1") && !removedOnes().length && row("C1")==="1-0", "Undo to before the removal puts them back on the roster, once");
    removePlayer("C1"); const n=(state.log||[]).length;
    ok(n===1 && standings().reduce((a,p)=>a+p.games,0)===4*n, "the standings add up to the game log");
  });
};
/* The challenge court: pairs wait in their own line, winners stay, losers go to the back, first to 7 total wins is the
   champion. Wins come from the game log, so a fixed game or an Undo changes them. */
function qcChalScene(steps){
  return qcScene((add,T)=>{
    state.courts=[1,2,3].map(i=>({id:"c"+i,seats:[null,null,null,null],started:null}));
    for(let i=1;i<=8;i++) add("P"+i,i%2?"H":"N");
    for(let i=1;i<=12;i++) add("W"+i,"L");
    state.queue=Object.keys(state.players); state.session={active:true,startedAt:T.now-10*60000,name:"challenge",id:T.now};
  },steps);
}
const qcLine=()=>chal().line.map(t=>chalById(t).ids.join("+")).join(" ");
/* Names of players who are in no place or in two, or who have left but are still in a line. */
const qcWhere=()=>{ const n={}; const put=id=>{ if(id) n[id]=(n[id]||0)+1; }; state.queue.forEach(put); chal().line.forEach(t=>chalById(t).ids.forEach(put)); state.courts.forEach(c=>c.seats.forEach(put));
  return Object.values(state.players).filter(p=>inPlay(p.id) ? !(n[p.id]===1 || (n[p.id]===2 && chalTeam(p.id) && state.courts.some(c=>!isChal(c)&&c.seats.includes(p.id)))) : (n[p.id]||0)>0 && !onCourt(p.id)).map(p=>p.name); };
window.__qcChal=function(){
  const conf=window.confirm; window.confirm=()=>true;
  try{ return qcChalScene((ok,T)=>{
    const c=state.courts[2], pinned=pinnedGroups();
    chalMake("c3");
    ok(isChal(c) && pinned===2 && pinnedGroups()===1, "the challenge court is not counted as a court of the normal queue");
    chalJoin("P1","P2"); chalJoin("P3","P4"); chalJoin("P5","P6");
    ok(qcLine()==="P1+P2 P3+P4 P5+P6" && !state.queue.some(x=>["P1","P2","P3","P4","P5","P6"].includes(x)), "pairs join the challenge line in order and leave the normal queue");
    ok(!chalJoin("P1","P7") && !chalJoin("P7","P7"), "nobody can be in two pairs, or pair with themselves");
    startCourt(state.courts[0]);
    ok(state.courts[0].seats.every(x=>x && !chalTeam(x)), "a normal court only takes players from the normal queue");
    chalStart();
    ok(c.seats.join()==="P1,P2,P3,P4" && qcLine()==="P5+P6", "the first two pairs go on");
    const q=state.queue.slice().sort().join();
    finishGame(c,"A",{ws:11,ls:5});
    ok(qcLine()==="P1+P2 P5+P6 P3+P4" && chalWins(["P1","P2"])===1, "winners stay on, losers go to the back of the challenge line");
    ok(state.queue.slice().sort().join()===q, "the normal queue is not touched by a challenge game");
    chalStart(); ok(c.seats.join()==="P1,P2,P5,P6", "the next pair steps in"); finishGame(c,"B",null);
    ok(qcLine()==="P5+P6 P3+P4 P1+P2" && chalWins(["P1","P2"])===1 && chalWins(["P5","P6"])===1, "a loss sends a pair to the back but keeps its wins");
    undo(); ok(chalWins(["P5","P6"])===0 && state.courts[2].seats.join()==="P1,P2,P5,P6", "Undo takes the win back and puts the game back on");
    const c3=()=>state.courts[2]; finishGame(c3(),"B",null);
    chalStart(); clearCourt(c3()); ok(qcLine()==="P5+P6 P3+P4 P1+P2", "a cancelled game puts both pairs back at the front, no result");
    const g=state.log[state.log.length-1], w=g.w; g.w=g.l; g.l=w;
    ok(chalWins(["P1","P2"])===2 && chalWins(["P5","P6"])===0, "fixing the winner of a recorded game corrects the race"); g.l=g.w; g.w=w;
    moveGame("c1","c3"); ok(c3().seats.every(x=>!x) && state.courts[0].seats.every(Boolean), "a normal game cannot be moved onto the challenge court");
    checkOut("P3"); ok(!chalTeam("P4") && state.queue.includes("P4") && !state.queue.includes("P3") && qcLine()==="P5+P6 P1+P2", "someone checks out: the pair is off the line and the partner is back in the normal queue");
    const onC=state.courts[0].seats.slice(0,2); chalJoin(onC[0],onC[1]);
    ok(chal().line.length===3 && !chalNext().some(t=>t.ids.includes(onC[0])), "a pair still in a normal game waits its turn until they are off");
    finishGame(state.courts[0],"A",null); ok(!onC.some(x=>state.queue.includes(x)), "when that game ends they wait in the challenge line, not the normal queue");
    chalStart(); benchPlayer("P1"); finishGame(c3(),"A",null);
    ok(!chalTeam("P2") && state.queue.includes("P2") && !state.queue.includes("P1"), "a player benched mid-game: the pair is broken up when the game ends");
    let k=0; while(!chalChamp() && k++<20){ chalStart(); const s=c3().seats; finishGame(c3(), s[0]==="P5"?"A":"B", null); }
    ok(chalWins(["P5","P6"])===CHAL_GOAL && CHAL_GOAL===7 && chalChamp().ids.join()==="P5,P6", "the 7th win makes the champions");
    chalStart(); ok(c3().seats.every(x=>!x), "no more games once there is a champion");
    renderCourts(); ok(document.querySelector("#courts .chalchamp").textContent.includes("P5 & P6"), "the court shows the champions");
    chalRace(); ok(!chalChamp() && chalWins(["P5","P6"])===0 && qcLine().endsWith("P5+P6") && chalChampions(state.log).length===1, "a new race starts at 0, champions at the back, and the first title stays on record");
    chalStart(); ok(!chalStop() && isChal(c3()), "the challenge cannot be ended during a game"); clearCourt(c3());
    chalStop(); ok(!chalCourt() && !chal().teams.length && ["P5","P6"].every(x=>state.queue.includes(x)), "ending it sends every pair back to the normal queue");
    ok(qcWhere().length===0, "nobody is lost or doubled ("+qcWhere().join()+")");
  }); } finally{ window.confirm=conf; }
};
/* Signing up before the challenge starts, and the losing pair's choice after each game. */
window.__qcChalSign=function(){
  const conf=window.confirm; window.confirm=()=>true;
  try{ return qcChalScene((ok,T)=>{
    const c3=()=>state.courts[2], has=x=>state.queue.includes(x), shown=id=>!document.getElementById(id).classList.contains("hidden");
    checkOut("P4"); checkOut("P8");
    const q=state.queue.join();
    ok(chalSign("P1","P2") && chalSign("P3","P4") && chalSign("P5","P6") && chalSigned().length===3, "pairs sign up before there is a challenge court, even with someone not checked in");
    ok(state.queue.join()===q && !chalTeam("P1"), "signing up leaves the normal queue as it was");
    ok(!chalSign("P1","P7") && !chalSign("P7","P7"), "nobody can sign up twice, or with themselves");
    openChal(); ok($("chalSigned").querySelectorAll(".chalrow").length===3 && $("chalSigned").textContent.includes("P4 not checked in yet") && !$("chalList").textContent.includes("P5"), "the window lists the pairs and who is missing");
    startCourt(state.courts[0]); const on=state.courts[0].seats.slice(); ok(on.every(Boolean), "normal games go on meanwhile");
    chalSel="c3"; chalAct("make");
    ok(isChal(c3()) && qcLine()==="P1+P2 P5+P6" && !has("P1") && !has("P6"), "starting it lines up the pairs who are here, in sign-up order");
    ok(chalSigned().length===1 && (has("P3")||on.includes("P3")), "a pair with someone missing waits on the list, and the one who is here keeps playing");
    checkIn("P4"); ok(qcLine()==="P1+P2 P5+P6 P3+P4" && !has("P3") && !has("P4") && !chalSigned().length, "they join the line when the missing player checks in");
    undoStack.length=0; chalSign("P7","P8"); ok(chalSigned().length===1 && (has("P7")||on.includes("P7")), "pairs can still be signed up early after it has started"); undo(); ok(!chalSigned().length, "Undo takes a sign-up back");
    chalSign("P7","P8"); chalUnsign("P7|P8"); ok(!chalSigned().length, "and so does the ✕");
    if(on.some(x=>["P1","P2","P3","P5","P6"].includes(x))) finishGame(state.courts[0],"A",null);
    chalStart(); const start=c=>{ askScore(c,"A"); const v=$("scoreWin").value; $("scoreLose").value="4"; closeScore("save"); return v; };
    ok(start(c3())==="7" && start(state.courts[0].seats.some(Boolean)?state.courts[0]:{id:"c1",seats:c3().seats})==="11" && start(c3())==="7", "the score starts at 7 points on the challenge court and stays at 11 on the others");
    finishGame(c3(),"A",null);
    ok(shown("chalAsk") && $("chalAskT").textContent.startsWith("P5 & P6") && qcLine()==="P1+P2 P3+P4 P5+P6", "after a game it asks about the losing pair, who are already at the bottom of the line");
    closeChalAsk(false); ok(!shown("chalAsk") && qcLine()==="P1+P2 P3+P4 P5+P6", "stay: nothing else changes");
    chalStart(); finishGame(c3(),"B",null); closeChalAsk(true);
    ok(qcLine()==="P3+P4 P5+P6" && has("P1") && has("P2"), "back to normal: both are in the normal queue and off the challenge line");
    undo(); ok(qcLine()==="P3+P4 P5+P6 P1+P2" && !has("P1") && chalWins(["P3","P4"])===1, "Undo reverses the choice, not the result");
    chalLeave(chalTeam("P1").id); ok(chalSign("P1","P2") && chalWins(["P1","P2"])===1, "the same pair comes back with its wins");
    for(let i=0;i<5;i++){ chalStart(); finishGame(c3(),"A",null); closeChalAsk(false); }
    const med=Object.values(state.players).filter(p=>inPlay(p.id)&&!chalTeam(p.id)).map(p=>effGames(p.id)).sort((a,b)=>a-b), m=med[(med.length-1)>>1];
    chalLeave(chalTeam("P3").id); ok(P("P3").games>=6 && effGames("P3")===Math.max(m,P("P3").games-chalGames("P3")), "back after "+P("P3").games+" games: placed as an average player in the normal queue");
    ok(P("P3").pg<0 && P("P3").wins>=6, "their real games and wins are untouched");
    chalSign("P3","P4"); let k=0; while(!chalChamp()&&k++<20){ chalStart(); const a=c3().seats[0]; finishGame(c3(),["P3","P4"].includes(a)?"A":"B",null); if(!chalChamp()) closeChalAsk(false); }
    ok(chalChamp() && !shown("chalAsk"), "no question after the 7th win");
    checkOut("P8"); chalSign("P7","P8"); state.chal=chalKeep(); ok(!chal().teams.length && chalSigned().length===4 && !chalWins(["X","Y"]), "a new night keeps the pairs signed up");
    removePlayer("P8"); ok(chalSigned().length===3, "removing a player takes their pair off the list");
    closeChal();
  }); } finally{ window.confirm=conf; $("chalAsk").classList.add("hidden"); $("chalModal").classList.add("hidden"); }
};
/* 60 short nights of random taps on both kinds of court: after every one, everybody checked in is in exactly one place. */
window.__qcChalRandom=function(){
  const conf=window.confirm, draw=window.render; window.confirm=()=>true; window.render=()=>{};   /* not drawn: it is the places that are checked */ let r=7; const rnd=()=>{ r=(r*1103515245+12345)%2147483648; return r/2147483648; }, pick=a=>a[Math.floor(rnd()*a.length)];
  const R=[]; let acts=0, champs=0, games=0, bad="";
  try{ for(let n=0;n<60 && !bad;n++) R.push(...qcChalScene((ok,T)=>{
    chalMake("c3"); const all=Object.keys(state.players);
    for(let i=0;i<150 && !bad;i++){
      T.now+=60000; const x=rnd(), c=pick(state.courts), full=c.seats.every(Boolean); let did="";
      if(x<.55){ if(full){ did="finish"; if(isChal(c)) games++; const had=!!chalChamp(); finishGame(c,rnd()<.8?"A":"B",null); if(!had&&chalChamp()) champs++; } else { did="start"; startCourt(c); } }
      else if(x<.68){ did="join"; chalJoin(pick(all),pick(all)); }
      else if(x<.72){ did="sign up"; chalSign(pick(all),pick(all)); }
      else if(x<.76){ did="leave"; const t=pick(chal().teams.length?chal().teams:[{}]); chalLeave(t.id); }
      else if(x<.82){ did="out/bench"; const id=pick(all); rnd()<.5?checkOut(id):benchPlayer(id); }
      else if(x<.90){ did="in"; checkIn(pick(all)); }
      else if(x<.93){ did="cancel"; if(full) clearCourt(c); }
      else if(x<.96){ did="undo"; undo(); }
      else if(x<.962){ did="loser leaves"; closeChalAsk(true); }
      else if(x<.966){ did="race"; chalRace(); }
      else if(x<.97){ did="stop"; if(chalCourt()) chalStop(); else chalMake("c3"); }
      else { did="swap"; const id=pick(state.queue); if(full&&id) doSwap({type:"queue",id},{type:"court",courtId:c.id,seat:0}); commit(); }
      if(!chalCourt() && !state.courts[2].seats.some(Boolean)) chalMake("c3");
      acts++; const w=qcWhere(); if(w.length) bad="night "+n+" step "+i+" after "+did+": "+w.join();
      const ch=chal(); if(ch.teams.some(t=>ch.line.filter(l=>l===t.id).length+(chalPlaying(t)?1:0)!==1)) bad=bad||"night "+n+" step "+i+" after "+did+": a pair is in two places or none";
      if(state.courts.some(k=>!isChal(k)&&k.seats.some(Boolean)&&!k.seats.every(Boolean))) bad=bad||"a half-empty court after "+did;
    }
  }).filter(l=>l.startsWith("FAIL")));
  } finally{ window.confirm=conf; window.render=draw; }
  R.push((bad?"FAIL ":"PASS ")+(bad||acts+" random actions, "+games+" challenge games, "+champs+" champions: everybody always in exactly one place"));
  R.push((champs?"PASS ":"FAIL ")+"some races were won");
  return R;
};
