// HERO STRIKE 3D - lightweight 3v3 WebSocket relay server
// Node.js 20+ | npm install | npm start
const http = require('http');
const { WebSocketServer, WebSocket } = require('ws');
const PORT = process.env.PORT || 3000;
const httpServer = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
  res.end(req.url === '/health' ? 'ok' : 'HERO STRIKE 3D WebSocket server online');
});
const wss = new WebSocketServer({ server: httpServer });
httpServer.listen(PORT, () => console.log(`HERO STRIKE 3D server listening on ${PORT}`));
const waiting = [];
const rooms = new Map();
let nextId = 1;
const MAX_HP = 200;
const projectiles = new Map();
const hooks = new Map();
const waterCages = new Map();
const titanCharges = new Map();
const clamp = (v,a,b) => Math.max(a,Math.min(b,v));
const ARENA_LIMIT=21.95;
const ARENA_BLOCKS=[
 {minX:-9.65,maxX:-6.35,minZ:-.675,maxZ:.675},
 {minX:6.35,maxX:9.65,minZ:-.675,maxZ:.675},
 {minX:-.675,maxX:.675,minZ:-9.65,maxZ:-6.35},
 {minX:-.675,maxX:.675,minZ:6.35,maxZ:9.65}
];
function resolveArenaPoint(from,to){
 const r=.58,inside=(x,z,b)=>x>b.minX-r&&x<b.maxX+r&&z>b.minZ-r&&z<b.maxZ+r;
 let x=clamp(to.x,-ARENA_LIMIT,ARENA_LIMIT),z=clamp(to.z,-ARENA_LIMIT,ARENA_LIMIT);
 for(const b of ARENA_BLOCKS)if(inside(x,z,b)){
  const canX=!ARENA_BLOCKS.some(o=>inside(x,from.z,o)),canZ=!ARENA_BLOCKS.some(o=>inside(from.x,z,o));
  if(canX)z=from.z;else if(canZ)x=from.x;else{x=from.x;z=from.z;}
 }
 return {x:clamp(x,-ARENA_LIMIT,ARENA_LIMIT),z:clamp(z,-ARENA_LIMIT,ARENA_LIMIT)};
}

function novarBarrierBlocks(room,ox,oz,nx,nz,team,now){
 for(const owner of room.players){
  const b=owner.novarBarrier;if(!b||b.expires<=now||owner.team===team||!owner.alive)continue;
  const d0=(ox-b.x)*b.dx+(oz-b.z)*b.dz,d1=(nx-b.x)*b.dx+(nz-b.z)*b.dz;
  if(d0*d1>0||Math.abs(d0-d1)<.0001)continue;
  const t=clamp(d0/(d0-d1),0,1),ix=ox+(nx-ox)*t,iz=oz+(nz-oz)*t;
  const lateral=Math.abs((ix-b.x)*(-b.dz)+(iz-b.z)*b.dx);
  if(lateral<=3.85)return owner;
 }
 return null;
}

function recordPosition(p, time = performance.now()) {
  if (!p.positionHistory) p.positionHistory = [];
  p.positionHistory.push({ time, x: p.position.x, z: p.position.z });
  while (p.positionHistory.length > 30 || (p.positionHistory.length > 2 && time - p.positionHistory[0].time > 1000)) p.positionHistory.shift();
}
function positionAt(p, time) {
  const h = p.positionHistory;
  if (!h || !h.length) return p.position;
  if (time <= h[0].time) return { x: h[0].x, z: h[0].z };
  for (let i = 1; i < h.length; i++) {
    if (h[i].time >= time) {
      const a = h[i - 1], b = h[i], span = Math.max(1, b.time - a.time);
      const t = clamp((time - a.time) / span, 0, 1);
      return { x: a.x + (b.x - a.x) * t, z: a.z + (b.z - a.z) * t };
    }
  }
  const last = h[h.length - 1];
  return { x: last.x, z: last.z };
}
const send = (ws, data) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data)); };
const broadcast = (room, data, except) => room.players.forEach(p => { if (p.ws !== except) send(p.ws, data); });
function removeFromQueue(ws) { const i = waiting.findIndex(p => p.ws === ws); if (i >= 0) waiting.splice(i, 1); }
function leave(ws) {
  removeFromQueue(ws);
  const id = ws.playerId;
  if (!id || !ws.roomId) return;
  const room = rooms.get(ws.roomId);
  if (room) {
    room.players = room.players.filter(p => p.ws !== ws);
    broadcast(room, { type: 'leave', playerId: id });
    if (!room.players.length) rooms.delete(room.id);
  }
  ws.roomId = null; ws.playerId = null;
}
function maxHpFor(hero){return hero==='granite'||hero==='titan'?275:hero==='volt'?200:hero==='frog'?225:hero==='eclipse'?190:200;}
function publicPlayer(p){return {playerId:p.id,team:p.team,hero:p.hero,position:p.position,yaw:p.yaw,hp:p.hp,maxHp:maxHpFor(p.hero),kills:p.kills,deaths:p.deaths,ult:p.ult,alive:p.alive};}
function applyPeriodicDamage(room,attacker,target,damage,now){
 if(!attacker?.alive||!target?.alive)return;
 target.hp=Math.max(0,target.hp-damage);attacker.ult=clamp(attacker.ult+damage*.18,0,100);
 const killed=target.hp<=0;
 if(killed){target.alive=false;target.deaths++;attacker.kills++;attacker.ult=clamp(attacker.ult+18,0,100);target.respawnAt=now+3500;target.pulledBy=null;if(attacker.hero==='genji')delete attacker.lastAction.skill1;}
 broadcast(room,{type:'hit',attackerId:attacker.id,targetId:target.id,damage,hp:target.hp,killed,attackerUlt:attacker.ult,targetTeam:target.team,attackerTeam:attacker.team});
 if(killed)broadcast(room,{type:'kill',attackerId:attacker.id,targetId:target.id,attackerHero:attacker.hero,targetHero:target.hero,attackerTeam:attacker.team,targetTeam:target.team,resetSkill1:attacker.hero==='genji'});
}
function roomSnapshot(room){return room.players.map(publicPlayer);}
function makeMatches() {
  for (const size of [1,2,3]) {
    for (const gameMode of ['deathmatch','control']) {
      while (waiting.filter(p => p.mode === size && p.gameMode === gameMode).length >= size*2) {
        const group=[];
        for(let i=0;i<waiting.length&&group.length<size*2;) {
          if(waiting[i].mode===size&&waiting[i].gameMode===gameMode)group.push(waiting.splice(i,1)[0]);
          else i++;
        }
        if(group.length!==size*2)break;
        const room = { id: Math.random().toString(36).slice(2, 9).toUpperCase(), size, gameMode, players: [], controlProgress:0, controlOwner:-1, controlEnded:false };
        group.forEach((p, i) => {
          const count=size*2,angle=Math.PI*2*i/count,x=Math.sin(angle)*14,z=Math.cos(angle)*14,yaw=Math.atan2(x,z),spawn={x,z};
          const player = { ws:p.ws,id:p.id,team:i%2,hero:p.hero||'frost',position:{...spawn},spawn,spawnYaw:yaw,yaw,hp:maxHpFor(p.hero),ult:0,kills:0,deaths:0,alive:true,lastAction:{},lastState:performance.now(),respawnAt:0,pulledBy:null,defensiveUntil:0,voltNodes:[],voltFieldUntil:0,voltFieldNextTick:0,voltUltUntil:0,voltUltNextTick:0,positionHistory:[{time:performance.now(),x:spawn.x,z:spawn.z}] };
          room.players.push(player); p.ws.roomId = room.id; p.ws.playerId = p.id; p.ws.team = player.team;
        });
        rooms.set(room.id, room);
        room.players.forEach(p => send(p.ws, { type:'match', room:room.id, size, gameMode:room.gameMode, playerId:p.id, team:p.team, players:roomSnapshot(room) }));
      }
    }
  }
}
wss.on('connection', ws => {
  ws.isAlive = true; ws.rttMs = 120; ws.pingSentAt = 0;
  ws.on('pong', () => { ws.isAlive = true; if (ws.pingSentAt) ws.rttMs = clamp(performance.now() - ws.pingSentAt, 0, 1000); });
  ws.id = `p${nextId++}`;
  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw.toString()); } catch { return; }
    if (m.type === 'queue') {
      if (ws.roomId) return;
      removeFromQueue(ws);
      const mode=[1,2,3].includes(Number(m.mode))?Number(m.mode):3;
      const gameMode=m.gameMode==='control'?'control':'deathmatch';
      waiting.push({ ws, id: ws.id, hero: String(m.hero || 'frost').slice(0, 16), mode, gameMode });
      send(ws, { type: 'queued', waiting: waiting.filter(p=>p.mode===mode&&p.gameMode===gameMode).length, mode, gameMode });
      makeMatches();
    } else if (m.type === 'cancel') {
      removeFromQueue(ws); send(ws, { type: 'error', message: '매칭 대기열에서 나왔습니다.' });
    } else if (m.type === 'state' && ws.roomId) {
      const room=rooms.get(ws.roomId);if(!room)return;
      const p=room.players.find(x=>x.ws===ws);if(!p)return;
      const x=Number(m.position?.x),z=Number(m.position?.z),yaw=Number(m.yaw);
      if(!Number.isFinite(x)||!Number.isFinite(z)||!Number.isFinite(yaw))return;
      const now=performance.now(),dt=Math.max(.02,(now-p.lastState)/1000);
      p.lastState=now;p.yaw=yaw;p.hero=String(m.hero||p.hero).slice(0,16);
      if(p.ravenRootUntil&&p.ravenRootUntil>now){send(ws,{type:'state',playerId:p.id,team:p.team,position:p.position,yaw:p.yaw,hero:p.hero,hp:p.hp,ult:p.ult,alive:p.alive,rootedUntil:p.ravenRootUntil});return;}else if(p.ravenRootUntil){p.ravenRootUntil=0;}
      if(p.pulledBy){
        send(ws,{type:'pullState',position:p.position,yaw:p.yaw});
        broadcast(room,{type:'state',playerId:p.id,team:p.team,position:p.position,yaw:p.yaw,hero:p.hero,hp:p.hp,ult:p.ult,alive:p.alive},ws);
        return;
      }
      if(p.novarLiftUntil&&p.novarLiftUntil>now){const duration=p.novarLiftDuration||1500,elapsed=now-p.novarLiftStart,t=elapsed/duration,liftHeight=duration>1500?4.8:4.2,liftY=t<.28?liftHeight*t/.28:t<.58?liftHeight:liftHeight*(1-(t-.58)/.42);broadcast(room,{type:'state',playerId:p.id,team:p.team,position:p.position,yaw:p.yaw,hero:p.hero,hp:p.hp,ult:p.ult,alive:p.alive,liftY},ws);return;}else if(p.novarLiftUntil){p.novarLiftUntil=0;p.novarLiftStart=0;}

      const inNovarField=room.players.some(o=>o.id!==p.id&&o.novarField&&o.novarField.expires>now&&Math.hypot(p.position.x-o.novarField.x,p.position.z-o.novarField.z)<6);const maxStep=(inNovarField?30:65)*dt+1.5;
      const requested={x:clamp(x,-ARENA_LIMIT,ARENA_LIMIT),z:clamp(z,-ARENA_LIMIT,ARENA_LIMIT)};
      const dx=requested.x-p.position.x,dz=requested.z-p.position.z,dist=Math.hypot(dx,dz);
      const stepped=dist>maxStep&&dist>0?{x:p.position.x+dx/dist*maxStep,z:p.position.z+dz/dist*maxStep}:requested;
      p.position=resolveArenaPoint(p.position,stepped);
      recordPosition(p,now);
      broadcast(room,{type:'state',playerId:p.id,team:p.team,position:p.position,yaw:p.yaw,hero:p.hero,hp:p.hp,ult:p.ult,alive:p.alive},ws);
    } else if (m.type === 'event' && ws.roomId) {
      const room=rooms.get(ws.roomId);if(!room)return;
      const p=room.players.find(x=>x.ws===ws);if(!p||!p.alive)return;
      const hero=p.hero;
      const pos=m.position&&Number.isFinite(Number(m.position.x))&&Number.isFinite(Number(m.position.z))
        ?{x:clamp(Number(m.position.x),-ARENA_LIMIT,ARENA_LIMIT),z:clamp(Number(m.position.z),-ARENA_LIMIT,ARENA_LIMIT)}:p.position;
      const yaw=Number.isFinite(Number(m.yaw))?Number(m.yaw):p.yaw;
      const dir=m.direction&&Number.isFinite(Number(m.direction.x))&&Number.isFinite(Number(m.direction.z))
        ?(()=>{const n=Math.hypot(Number(m.direction.x),Number(m.direction.z))||1;return{x:Number(m.direction.x)/n,z:Number(m.direction.z)/n}})()
        :{x:-Math.sin(yaw),z:-Math.cos(yaw)};
      const aimPitch=clamp(Number.isFinite(Number(m.pitch))?Number(m.pitch):0,-1.25,1.25);
      const aim3={x:dir.x*Math.cos(aimPitch),y:-Math.sin(aimPitch),z:dir.z*Math.cos(aimPitch)};
      const rayHitsHead=targetPos=>{
        const ox=pos.x,oy=1.58,oz=pos.z,cx=targetPos.x,cy=1.98,cz=targetPos.z;
        const tx=cx-ox,ty=cy-oy,tz=cz-oz;
        const along=tx*aim3.x+ty*aim3.y+tz*aim3.z;
        if(along<0||along>85)return false;
        const dx=tx-aim3.x*along,dy=ty-aim3.y*along,dz=tz-aim3.z*along;
        return dx*dx+dy*dy+dz*dz<=.42*.42;
      };
      const distanceToSegment=(q,a,b)=>{const vx=b.x-a.x,vz=b.z-a.z,l2=vx*vx+vz*vz||.001,t=clamp(((q.x-a.x)*vx+(q.z-a.z)*vz)/l2,0,1);return Math.hypot(q.x-(a.x+vx*t),q.z-(a.z+vz*t));};
      const c={
        attack:{damage:hero==='raven'?30:hero==='volt'?14:hero==='drake'?24:hero==='genji'?(m.ultActive?(m.comboPhase===3?60:44):26):hero==='titan'?(m.comboPhase===3?48:30):m.comboPhase===3?45:30,cd:{raven:m.focused?920:480,novar:550,frost:340,titan:450,genji:m.ultActive?400:420,volt:220,drake:480}[hero]||400},
        skill1:{damage:hero==='raven'?72:hero==='eclipse'?32:hero==='genji'?55:hero==='frost'?40:hero==='titan'?45:hero==='novar'?28:0,cd:{raven:9000,eclipse:8000,frost:5500,titan:7500,genji:8000,volt:6000,novar:8500}[hero]||6000},
        skill2:{damage:hero==='drake'?30:0,cd:{eclipse:10000,frost:8000,titan:8000,genji:8500,volt:9000,drake:10000}[hero]||8000},
        skill3:{damage:hero==='raven'?0:hero==='eclipse'?18:hero==='genji'?50:hero==='frost'?48:hero==='titan'?35:hero==='volt'?40:hero==='drake'?26:0,cd:{raven:8500,eclipse:7500,novar:12000,frost:7000,titan:7000,genji:7500,volt:8000,drake:8000}[hero]||7000},
        ult:{damage:hero==='raven'?110:hero==='eclipse'?50:hero==='novar'?55:hero==='frost'?58:hero==='titan'?72:hero==='volt'?85:hero==='drake'?90:0,cd:{novar:18000,frost:18000,titan:20000,genji:18000,volt:18000,drake:18000}[hero]||18000}
      }[m.action];
      if(!c)return;
      const now=performance.now();p.voltNodes=(p.voltNodes||[]).filter(n=>n.expires>now);
      if(m.action==='attack'&&now<(p.defensiveUntil||0)){send(ws,{type:'combatResult',hit:false,blocked:true,ult:p.ult});return;}
      if(now-(p.lastAction[m.action]||0)<c.cd)return;
      if(m.action==='ult'&&p.ult<100)return;
      p.lastAction[m.action]=now;if(m.action==='ult')p.ult=0;
      if(m.action==='ult'&&hero==='frog'){p.frogRegenUntil=now+3200;p.frogRegenNextTick=now+250;}
      if(m.action==='attack'&&hero==='raven'&&m.lastChamber&&p.ravenLastChamberUntil>now){
        p.ravenLastChamberUntil=0;
        const lag=clamp((ws.rttMs||120)*.5+65,65,220),start=positionAt(p,now-lag),origin={x:start.x,y:1.58,z:start.z},aim={x:dir.x*Math.cos(aimPitch),y:-Math.sin(aimPitch),z:dir.z*Math.cos(aimPitch)},maxRange=90;
        let best=maxRange,hit=null,headshot=false;
        for(const q of room.players){if(q.id===p.id||q.team===p.team||!q.alive||q.pulledBy)continue;const qp=positionAt(q,now-lag),cx=qp.x-origin.x,cy=1.98-origin.y,cz=qp.z-origin.z,along=cx*aim.x+cy*aim.y+cz*aim.z;if(along<0||along>best)continue;const hx=cx-aim.x*along,hy=cy-aim.y*along,hz=cz-aim.z*along,head=hx*hx+hy*hy+hz*hz<=.52*.52;const by=1.12-origin.y,bodyAlong=cx*aim.x+by*aim.y+cz*aim.z,bx=cx-aim.x*bodyAlong,by2=by-aim.y*bodyAlong,bz=cz-aim.z*bodyAlong,body=bodyAlong>=0&&bodyAlong<=best&&bx*bx+by2*by2+bz*bz<=.84*.84;const d=head?along:body?bodyAlong:Infinity;if(d<best){best=d;hit=q;headshot=head;}}
        let damage=0,killed=false;if(hit&&now<(hit.defensiveUntil||0))hit=null;
        if(hit){damage=headshot?200:140;hit.hp=Math.max(0,hit.hp-damage);killed=hit.hp<=0;if(killed){hit.alive=false;hit.deaths++;p.kills++;p.ult=clamp(p.ult+18,0,100);hit.respawnAt=now+3500;}broadcast(room,{type:'hit',attackerId:p.id,targetId:hit.id,damage,headshot,hp:hit.hp,killed,attackerUlt:p.ult,targetTeam:hit.team,attackerTeam:p.team});if(killed)broadcast(room,{type:'kill',attackerId:p.id,targetId:hit.id,attackerHero:p.hero,targetHero:hit.hero,attackerTeam:p.team,targetTeam:hit.team});}
        broadcast(room,{type:'combat',playerId:p.id,action:'attack',hero:p.hero,position:pos,yaw,direction:dir,lastChamber:true,hit:!!hit});
        send(ws,{type:'combatResult',hit:!!hit,headshot,damage,ult:p.ult});if(hit)broadcast(room,{type:'scoreboard',players:roomSnapshot(room)});return;
      }
      if(m.action==='attack'&&hero==='raven'){
        const focused=!!m.focused&&p.ravenFocusUntil>now;
        if(focused){
          const lag=clamp((ws.rttMs||120)*.5+65,65,220),start=positionAt(p,now-lag),origin={x:start.x,y:1.58,z:start.z},aim={x:dir.x*Math.cos(aimPitch),y:-Math.sin(aimPitch),z:dir.z*Math.cos(aimPitch)},maxRange=85;
          let best=maxRange,hit=null,headshot=false;
          for(const q of room.players){if(q.id===p.id||q.team===p.team||!q.alive||q.pulledBy)continue;const qp=positionAt(q,now-lag),cx=qp.x-origin.x,cy=1.98-origin.y,cz=qp.z-origin.z,along=cx*aim.x+cy*aim.y+cz*aim.z;if(along<0||along>best)continue;const hx=cx-aim.x*along,hy=cy-aim.y*along,hz=cz-aim.z*along,head=hx*hx+hy*hy+hz*hz<=.52*.52;const by=1.12-origin.y,bodyAlong=cx*aim.x+by*aim.y+cz*aim.z,bx=cx-aim.x*bodyAlong,by2=by-aim.y*bodyAlong,bz=cz-aim.z*bodyAlong,body=bodyAlong>=0&&bodyAlong<=best&&bx*bx+by2*by2+bz*bz<=.84*.84;const d=head?along:body?bodyAlong:Infinity;if(d<best){best=d;hit=q;headshot=head;}}
          let damage=0,killed=false;if(hit&&now<(hit.defensiveUntil||0)){hit=null;}
          if(hit){damage=headshot?200:65;hit.hp=Math.max(0,hit.hp-damage);p.ult=clamp(p.ult+damage*.035,0,100);killed=hit.hp<=0;if(killed){hit.alive=false;hit.deaths++;p.kills++;p.ult=clamp(p.ult+18,0,100);hit.respawnAt=now+3500;}broadcast(room,{type:'hit',attackerId:p.id,targetId:hit.id,damage,headshot,hp:hit.hp,killed,attackerUlt:p.ult,targetTeam:hit.team,attackerTeam:p.team});if(killed)broadcast(room,{type:'kill',attackerId:p.id,targetId:hit.id,attackerHero:p.hero,targetHero:hit.hero,attackerTeam:p.team,targetTeam:hit.team});}
          broadcast(room,{type:'combat',playerId:p.id,action:m.action,hero:p.hero,position:pos,yaw,direction:dir,precision:true,hit:!!hit});send(ws,{type:'combatResult',hit:!!hit,headshot,damage,ult:p.ult});return;
        }
        const id=Math.random().toString(36).slice(2,10),damage=30,originX=pos.x+dir.x*.9,originZ=pos.z+dir.z*.9,projectile={id,roomId:room.id,ownerId:p.id,team:p.team,x:originX,z:originZ,originX,originZ,y:1.58,dx:dir.x,dz:dir.z,damage,speed:62,maxRange:60,radius:.72,expires:now+1700,lastAt:now,traveled:0,hero:'raven',aimPitch};projectiles.set(id,projectile);
        broadcast(room,{type:'combat',playerId:p.id,action:m.action,hero:p.hero,position:pos,yaw,direction:dir});broadcast(room,{type:'projectile',id,ownerId:p.id,team:p.team,hero:'raven',position:{x:originX,y:1.58,z:originZ},direction:dir,damage});send(ws,{type:'combatResult',hit:false,ult:p.ult});return;
      }
      if(m.action==='attack'&&hero==='drake'){
        const id=Math.random().toString(36).slice(2,10),originX=pos.x+dir.x*.9,originZ=pos.z+dir.z*.9,projectile={id,roomId:room.id,ownerId:p.id,team:p.team,x:originX,z:originZ,y:1.58,originX,originZ,dx:dir.x,dz:dir.z,aimPitch,splashDamage:13,blastRadius:1.7,damage:24,speed:27,maxRange:23,radius:1.35,expires:now+1900,lastAt:now,traveled:0,hero:'drake'};
        projectiles.set(id,projectile);broadcast(room,{type:'combat',playerId:p.id,action:m.action,hero:p.hero,position:pos,yaw,direction:dir});broadcast(room,{type:'projectile',id,ownerId:p.id,team:p.team,hero:'drake',position:{x:projectile.x,y:projectile.y,z:projectile.z},direction:dir,damage:24});send(ws,{type:'combatResult',hit:false,ult:p.ult});return;
      }
      if(m.action==='skill2'&&hero==='raven'){p.ravenFocusUntil=m.cancelAim?0:(p.ravenFocusUntil>now?0:Number.MAX_SAFE_INTEGER);broadcast(room,{type:'combat',playerId:p.id,action:m.action,hero:p.hero,position:pos,yaw,direction:dir,cancelAim:!!m.cancelAim});send(ws,{type:'combatResult',hit:false,ult:p.ult});return;}
      if(m.action==='skill3'&&hero==='raven'){
        const hook=m.hook&&Number.isFinite(m.hook.x)&&Number.isFinite(m.hook.y)&&Number.isFinite(m.hook.z)?{x:clamp(m.hook.x,-22,22),y:clamp(m.hook.y,0,4),z:clamp(m.hook.z,-22,22)}:null;
        broadcast(room,{type:'combat',playerId:p.id,action:m.action,hero:p.hero,position:pos,yaw,direction:dir,hook});send(ws,{type:'combatResult',hit:false,ult:p.ult});return;
      }
      if(m.action==='skill1'&&hero==='raven'){
        const id=Math.random().toString(36).slice(2,10),originX=pos.x+dir.x*.95,originZ=pos.z+dir.z*.95,projectile={id,roomId:room.id,ownerId:p.id,team:p.team,x:originX,z:originZ,originX,originZ,y:1.5,dx:dir.x,dz:dir.z,damage:72,speed:68,maxRange:62,radius:.92,expires:now+1800,lastAt:now,traveled:0,hero:'raven',breakShot:true,aimPitch};
        projectiles.set(id,projectile);broadcast(room,{type:'combat',playerId:p.id,action:m.action,hero:p.hero,position:pos,yaw,direction:dir});broadcast(room,{type:'projectile',id,ownerId:p.id,team:p.team,hero:'raven',breakShot:true,position:{x:originX,y:1.5,z:originZ},direction:dir,damage:72});send(ws,{type:'combatResult',hit:false,ult:p.ult});return;
      }
      if(m.action==='ult'&&hero==='raven'){
        const lag=clamp((ws.rttMs||120)*.5+65,65,220),start=positionAt(p,now-lag),origin={x:start.x,y:1.58,z:start.z},aim={x:dir.x*Math.cos(aimPitch),y:-Math.sin(aimPitch),z:dir.z*Math.cos(aimPitch)},maxRange=46;
        let best=maxRange,hit=null;
        for(const q of room.players){if(q.id===p.id||q.team===p.team||!q.alive||q.pulledBy||q.defensiveUntil>now)continue;const qp=positionAt(q,now-lag),cx=qp.x-origin.x,cy=1.98-origin.y,cz=qp.z-origin.z,along=cx*aim.x+cy*aim.y+cz*aim.z;if(along<0||along>best)continue;const hx=cx-aim.x*along,hy=cy-aim.y*along,hz=cz-aim.z*along;if(hx*hx+hy*hy+hz*hz<=1.05*1.05){best=along;hit=q;}}
        let damage=0,killed=false;
        if(hit){damage=35;hit.hp=Math.max(0,hit.hp-damage);hit.ravenRootUntil=now+2800;killed=hit.hp<=0;if(killed){hit.alive=false;hit.deaths++;p.kills++;p.ult=clamp(p.ult+18,0,100);hit.respawnAt=now+3500;hit.ravenRootUntil=0;}broadcast(room,{type:'ravenSleep',ownerId:p.id,targetId:hit.id,duration:2800,position:hit.position});broadcast(room,{type:'hit',attackerId:p.id,targetId:hit.id,damage,hp:hit.hp,killed,attackerUlt:p.ult,targetTeam:hit.team,attackerTeam:p.team});if(killed)broadcast(room,{type:'kill',attackerId:p.id,targetId:hit.id,attackerHero:'raven',targetHero:hit.hero,attackerTeam:p.team,targetTeam:hit.team});}
        broadcast(room,{type:'combat',playerId:p.id,action:'ult',hero:'raven',position:pos,yaw,direction:dir,hit:!!hit});
        send(ws,{type:'combatResult',hit:!!hit,damage,ult:p.ult});if(hit)broadcast(room,{type:'scoreboard',players:roomSnapshot(room)});return;
      }
      if(m.action==='ult'&&hero==='chrono'){
        const center={x:clamp(pos.x+dir.x*15,-ARENA_LIMIT,ARENA_LIMIT),z:clamp(pos.z+dir.z*15,-ARENA_LIMIT,ARENA_LIMIT)};
        broadcast(room,{type:'combat',playerId:p.id,action:'ult',hero:'chrono',position:center,yaw,direction:dir,timeStrike:true});
        setTimeout(()=>{const live=rooms.get(room.id);if(!live)return;const attacker=live.players.find(q=>q.id===p.id);if(!attacker)return;let totalDamage=0;for(const target of live.players){if(target.id===p.id||target.team===p.team||!target.alive||target.defensiveUntil>performance.now())continue;const dist=Math.hypot(target.position.x-center.x,target.position.z-center.z);if(dist>7)continue;target.hp=Math.max(0,target.hp-125);totalDamage+=125;const killed=target.hp<=0;if(killed){target.alive=false;target.deaths++;attacker.kills++;attacker.ult=clamp(attacker.ult+18,0,100);target.respawnAt=performance.now()+3500;}broadcast(live,{type:'hit',attackerId:attacker.id,targetId:target.id,damage:125,hp:target.hp,killed,attackerUlt:attacker.ult,targetTeam:target.team,attackerTeam:attacker.team});if(killed)broadcast(live,{type:'kill',attackerId:attacker.id,targetId:target.id,attackerHero:'chrono',targetHero:target.hero,attackerTeam:attacker.team,targetTeam:target.team});}broadcast(live,{type:'scoreboard',players:roomSnapshot(live)});},3200);
        send(ws,{type:'combatResult',hit:false,ult:p.ult});return;
      }
      if(m.action==='ult'&&hero==='novar'){
        const radius=9,range=28,lagMs=clamp((ws.rttMs||120)*.5+65,65,220);let totalDamage=0;
        const requested=m.target&&Number.isFinite(Number(m.target.x))&&Number.isFinite(Number(m.target.z))?{x:Number(m.target.x),z:Number(m.target.z)}:{x:pos.x+dir.x*24,z:pos.z+dir.z*24};
        const vx=requested.x-pos.x,vz=requested.z-pos.z,vd=Math.hypot(vx,vz)||1,scale=Math.min(1,range/vd);
        const center={x:clamp(pos.x+vx*scale,-36,36),z:clamp(pos.z+vz*scale,-36,36)};
        for(const target of room.players){if(target.id===p.id||target.team===p.team||!target.alive)continue;const qpos=positionAt(target,now-lagMs),dist=Math.hypot(qpos.x-center.x,qpos.z-center.z);if(dist>radius||target.defensiveUntil>now)continue;
          target.hp=Math.max(0,target.hp-55);totalDamage+=55;target.novarLiftStart=now;target.novarLiftUntil=now+2200;target.novarLiftDuration=2200;
          const killed=target.hp<=0;if(killed){target.alive=false;target.deaths++;p.kills++;p.ult=clamp(p.ult+18,0,100);target.respawnAt=now+3500;target.novarLiftUntil=0;}
          broadcast(room,{type:'novarUltLift',targetId:target.id,ownerId:p.id,position:target.position,duration:2200});
          broadcast(room,{type:'hit',attackerId:p.id,targetId:target.id,damage:55,hp:target.hp,killed,attackerUlt:p.ult,targetTeam:target.team,attackerTeam:p.team});
          if(killed)broadcast(room,{type:'kill',attackerId:p.id,targetId:target.id,attackerHero:p.hero,targetHero:target.hero,attackerTeam:p.team,targetTeam:target.team});
        }
        broadcast(room,{type:'combat',playerId:p.id,action:m.action,hero:p.hero,position:center,yaw,direction:dir});
        broadcast(room,{type:'scoreboard',players:roomSnapshot(room)});
        send(ws,{type:'combatResult',hit:totalDamage>0,damage:totalDamage,ult:p.ult});return;
      }

      if(m.action==='skill2'&&hero==='novar'){
        const right={x:dir.z,z:-dir.x};
        for(let i=0;i<3;i++){const id=Math.random().toString(36).slice(2,10),startAt=now+620+i*220,offset=(i-1)*.48;projectiles.set(id,{id,roomId:room.id,ownerId:p.id,team:p.team,x:pos.x+dir.x*1.1+right.x*offset,y:1.4,vy:0,z:pos.z+dir.z*1.1+right.z*offset,dx:dir.x,dz:dir.z,damage:i===2?40:28,splashDamage:0,blastRadius:1.35,speed:31,maxRange:30,radius:1.05,expires:now+3900,lastAt:startAt,traveled:0,startAt,active:false,hero:'novarRock'});}
        broadcast(room,{type:'combat',playerId:p.id,action:m.action,hero:p.hero,position:pos,yaw,direction:dir});send(ws,{type:'combatResult',hit:false,ult:p.ult});return;
      }
      if(m.action==='skill2'&&hero==='frog'){
        const id=Math.random().toString(36).slice(2,10);
        const shot={id,roomId:room.id,ownerId:p.id,team:p.team,x:pos.x+dir.x*.9,z:pos.z+dir.z*.9,dx:dir.x,dz:dir.z,lastAt:now,expires:now+1800,traveled:0};
        waterCages.set(id,shot);
        broadcast(room,{type:'combat',playerId:p.id,action:'skill2',hero:'frog',position:pos,yaw,direction:dir});
        broadcast(room,{type:'projectile',id,ownerId:p.id,team:p.team,hero:'frog',position:{x:shot.x,z:shot.z},direction:dir,damage:18});
        send(ws,{type:'combatResult',hit:false,ult:p.ult});return;
      }
      if(m.action==='skill2'){const defenseMs=hero==='genji'?1200:hero==='frost'?1500:hero==='titan'?2000:0;if(defenseMs)p.defensiveUntil=p.defensiveUntil>now?0:now+defenseMs;}
      if(m.action==='ult'&&hero==='volt'&&p.voltNodes.length){p.voltUltUntil=now+2050;p.voltUltNextTick=now+350;}
      if(m.action==='skill1'&&hero==='volt'){
        const node={x:clamp(pos.x+dir.x*5.5,-ARENA_LIMIT,ARENA_LIMIT),z:clamp(pos.z+dir.z*5.5,-ARENA_LIMIT,ARENA_LIMIT),expires:now+24000};
        if(p.voltNodes.length>=2)p.voltNodes.shift();p.voltNodes.push(node);
        broadcast(room,{type:'combat',playerId:p.id,action:m.action,hero:p.hero,position:pos,yaw,direction:dir});
        send(ws,{type:'combatResult',hit:false,ult:p.ult});return;
      }
      if(m.action==='skill3'&&hero==='volt'){
        const id=Math.random().toString(36).slice(2,10),projectile={id,roomId:room.id,ownerId:p.id,team:p.team,x:pos.x+dir.x*.9,z:pos.z+dir.z*.9,dx:dir.x,dz:dir.z,damage:36,speed:25,maxRange:32,radius:1.05,expires:now+2200,lastAt:now,traveled:0,hero:'volt'};
        projectiles.set(id,projectile);broadcast(room,{type:'combat',playerId:p.id,action:m.action,hero:p.hero,position:pos,yaw,direction:dir});broadcast(room,{type:'projectile',id,ownerId:p.id,team:p.team,hero:'volt',position:{x:projectile.x,y:1.45,z:projectile.z},direction:dir,damage:36});send(ws,{type:'combatResult',hit:false,ult:p.ult});return;
      }
      if(m.action==='skill2'&&hero==='volt'){
        if(p.voltNodes.length===2){p.voltFieldUntil=now+4500;p.voltFieldNextTick=now+350;}
        broadcast(room,{type:'combat',playerId:p.id,action:m.action,hero:p.hero,position:pos,yaw,direction:dir});
        send(ws,{type:'combatResult',hit:false,ult:p.ult});return;
      }
      if(m.action==='skill3'&&hero==='novar'){
        p.novarBarrier={x:pos.x+dir.x*4.3,z:pos.z+dir.z*4.3,dx:dir.x,dz:dir.z,expires:now+5000};
        broadcast(room,{type:'combat',playerId:p.id,action:'skill3',hero:p.hero,position:pos,yaw,direction:dir});
        send(ws,{type:'combatResult',hit:false,ult:p.ult});return;
      }
      if(m.action==='skill3'&&hero==='titan'){
        const id=Math.random().toString(36).slice(2,10);
        titanCharges.set(id,{id,roomId:room.id,ownerId:p.id,x:pos.x,z:pos.z,dx:dir.x,dz:dir.z,lastAt:now,expires:now+900,traveled:0});
        broadcast(room,{type:'combat',playerId:p.id,action:'skill3',hero:p.hero,position:pos,yaw,direction:dir});
        send(ws,{type:'combatResult',hit:false,ult:p.ult});return;
      }
      if(m.action==='skill1'&&hero==='titan'){
        const id=Math.random().toString(36).slice(2,10);
        const hook={id,roomId:room.id,ownerId:p.id,team:p.team,x:pos.x+dir.x*.9,z:pos.z+dir.z*.9,dx:dir.x,dz:dir.z,phase:'out',targetId:null,lastAt:now,expires:now+2600};
        hooks.set(id,hook);
        broadcast(room,{type:'combat',playerId:p.id,action:m.action,hero:p.hero,position:pos,yaw,direction:dir});
        broadcast(room,{type:'hookSpawn',id,ownerId:p.id,position:{x:hook.x,z:hook.z},ownerPosition:pos});
        send(ws,{type:'combatResult',hit:false,ult:p.ult});
        return;
      }
      if(m.action==='skill1'&&hero==='novar'){
        const center={x:pos.x+dir.x*7,z:pos.z+dir.z*7};
        p.novarField={x:center.x,z:center.z,expires:now+3000,nextTick:0};
        broadcast(room,{type:'novarField',ownerId:p.id,position:center,radius:6,duration:3000});
        broadcast(room,{type:'combat',playerId:p.id,action:m.action,hero:p.hero,position:pos,yaw,direction:dir});
        send(ws,{type:'combatResult',hit:false,damage:0,ult:p.ult});return;
      }
      if(m.action==='attack'&&hero==='novar'){
        const id=Math.random().toString(36).slice(2,10),originX=pos.x+dir.x*1.05,originZ=pos.z+dir.z*1.05;
        const projectile={id,roomId:room.id,ownerId:p.id,team:p.team,x:originX,z:originZ,originX,originZ,y:1.58,dx:dir.x,dz:dir.z,aimPitch,damage:34,splashDamage:21,blastRadius:4.1,speed:24,maxRange:24,radius:1.05,expires:now+2600,lastAt:now,traveled:0,hero:'novar'};
        projectiles.set(id,projectile);
        broadcast(room,{type:'combat',playerId:p.id,action:m.action,hero:p.hero,position:pos,yaw,direction:dir});
        broadcast(room,{type:'projectile',id,ownerId:p.id,team:p.team,hero:'novar',position:{x:originX,y:1.58,z:originZ},direction:dir,damage:projectile.damage});
        send(ws,{type:'combatResult',hit:false,ult:p.ult});return;
      }
      if(m.action==='attack'&&hero==='genji'&&!m.ultActive){
        const side={x:dir.z,z:-dir.x};
        const spread=[-.045,0,.045];
        broadcast(room,{type:'combat',playerId:p.id,action:m.action,hero:p.hero,position:pos,yaw,direction:dir});
        for(const offset of spread){
          const dx=dir.x+side.x*offset,dz=dir.z+side.z*offset,n=Math.hypot(dx,dz)||1;
          const shotDir={x:dx/n,z:dz/n};
          const id=Math.random().toString(36).slice(2,10);
          const startX=pos.x+dir.x*.9+side.x*offset*2;
          const startZ=pos.z+dir.z*.9+side.z*offset*2;
          const projectile={id,roomId:room.id,ownerId:p.id,team:p.team,x:startX,z:startZ,dx:shotDir.x,dz:shotDir.z,damage:26,expires:now+3000,lastAt:now,traveled:0};
          projectiles.set(id,projectile);
          broadcast(room,{type:'projectile',id,ownerId:p.id,team:p.team,hero:'genji',position:{x:projectile.x,z:projectile.z},direction:shotDir,damage:projectile.damage});
        }
        send(ws,{type:'combatResult',hit:false,ult:p.ult});
        return;
      }
      if(m.action==='skill2'&&hero==='drake'){
        const hits=room.players.filter(q=>q.id!==p.id&&q.team!==p.team&&q.alive).map(target=>({target,q:positionAt(target,now)})).filter(({q})=>{const dx=q.x-pos.x,dz=q.z-pos.z,d=Math.hypot(dx,dz);return d>0&&d<=11.5&&(dx*dir.x+dz*dir.z)/d>=Math.cos(.34)});let totalDamage=0,killedAny=false;
        for(const {target} of hits){if(target.defensiveUntil>now)continue;const damage=25;target.hp=Math.max(0,target.hp-damage);totalDamage+=damage;p.ult=clamp(p.ult+damage*.18,0,100);const killed=target.hp<=0;if(killed){target.alive=false;target.deaths++;p.kills++;p.ult=clamp(p.ult+18,0,100);target.respawnAt=now+3500;killedAny=true;}broadcast(room,{type:'hit',attackerId:p.id,targetId:target.id,damage,headshot:!!headshot,hp:target.hp,killed,attackerUlt:p.ult,targetTeam:target.team,attackerTeam:p.team});broadcast(room,{type:'state',playerId:target.id,team:target.team,position:target.position,yaw:target.yaw,hero:target.hero,hp:target.hp,ult:target.ult,alive:target.alive});if(killed)broadcast(room,{type:'kill',attackerId:p.id,targetId:target.id,attackerHero:p.hero,targetHero:target.hero,attackerTeam:p.team,targetTeam:target.team});}
        broadcast(room,{type:'combat',playerId:p.id,action:m.action,hero:p.hero,position:pos,yaw,direction:dir});send(ws,{type:'combatResult',hit:totalDamage>0,damage:totalDamage,killed:killedAny,ult:p.ult});if(totalDamage)broadcast(room,{type:'scoreboard',players:roomSnapshot(room)});return;
      }
      if(m.action==='skill2'&&hero==='eclipse'){
        // 공허 단절: 정지 상태에서 전방 균열이 벌어지는 참격. 이동/순간이동 판정 금지.
        const reach=8.8,width=2.15,lagMs=clamp((ws.rttMs||120)*.5+65,65,220);
        const start={x:pos.x+dir.x*1.0,z:pos.z+dir.z*1.0};
        const end={x:pos.x+dir.x*reach,z:pos.z+dir.z*reach};
        let totalDamage=0,killedAny=false;
        for(const target of room.players){
          if(target.id===p.id||target.team===p.team||!target.alive||target.defensiveUntil>now)continue;
          const q=positionAt(target,now-lagMs);
          if(distanceToSegment(q,start,end)>width)continue;
          const damage=42;target.hp=Math.max(0,target.hp-damage);totalDamage+=damage;
          p.ult=clamp(p.ult+damage*.18,0,100);
          const killed=target.hp<=0;
          if(killed){target.alive=false;target.deaths++;p.kills++;p.ult=clamp(p.ult+18,0,100);target.respawnAt=now+3500;killedAny=true;}
          broadcast(room,{type:'hit',attackerId:p.id,targetId:target.id,damage,headshot,hp:target.hp,killed,attackerUlt:p.ult,targetTeam:target.team,attackerTeam:p.team});
          broadcast(room,{type:'state',playerId:target.id,team:target.team,position:target.position,yaw:target.yaw,hero:target.hero,hp:target.hp,ult:target.ult,alive:target.alive});
          if(killed)broadcast(room,{type:'kill',attackerId:p.id,targetId:target.id,attackerHero:p.hero,targetHero:target.hero,attackerTeam:p.team,targetTeam:target.team});
        }
        broadcast(room,{type:'combat',playerId:p.id,action:m.action,hero:p.hero,position:pos,yaw,direction:dir});
        send(ws,{type:'combatResult',hit:totalDamage>0,damage:totalDamage,killed:killedAny,ult:p.ult});
        if(totalDamage)broadcast(room,{type:'scoreboard',players:roomSnapshot(room)});
        return;
      }
      if(m.action==='skill3'&&hero==='drake'){
        const hits=room.players.filter(q=>q.id!==p.id&&q.team!==p.team&&q.alive).map(target=>({target,q:positionAt(target,now)})).filter(({q})=>{const dx=q.x-pos.x,dz=q.z-pos.z,d=Math.hypot(dx,dz);return d>0&&d<=19&&(dx*dir.x+dz*dir.z)/d>=Math.cos(.68)});let totalDamage=0,killedAny=false;
        for(const {target} of hits){if(target.defensiveUntil>now)continue;const damage=22;target.hp=Math.max(0,target.hp-damage);totalDamage+=damage;p.ult=clamp(p.ult+damage*.18,0,100);const killed=target.hp<=0;if(killed){target.alive=false;target.deaths++;p.kills++;p.ult=clamp(p.ult+18,0,100);target.respawnAt=now+3500;killedAny=true;}broadcast(room,{type:'hit',attackerId:p.id,targetId:target.id,damage,hp:target.hp,killed,attackerUlt:p.ult,targetTeam:target.team,attackerTeam:p.team});broadcast(room,{type:'state',playerId:target.id,team:target.team,position:target.position,yaw:target.yaw,hero:target.hero,hp:target.hp,ult:target.ult,alive:target.alive});if(killed)broadcast(room,{type:'kill',attackerId:p.id,targetId:target.id,attackerHero:p.hero,targetHero:target.hero,attackerTeam:p.team,targetTeam:target.team});}
        broadcast(room,{type:'combat',playerId:p.id,action:m.action,hero:p.hero,position:pos,yaw,direction:dir});send(ws,{type:'combatResult',hit:totalDamage>0,damage:totalDamage,killed:killedAny,ult:p.ult});if(totalDamage)broadcast(room,{type:'scoreboard',players:roomSnapshot(room)});return;
      }
      if(m.action==='ult'&&hero==='drake'){
        const hits=room.players.filter(q=>q.id!==p.id&&q.team!==p.team&&q.alive).map(target=>({target,q:positionAt(target,now)})).filter(({q})=>{const dx=q.x-pos.x,dz=q.z-pos.z,d=Math.hypot(dx,dz);return d>0&&d<=25&&(dx*dir.x+dz*dir.z)/d>=Math.cos(.72)});let totalDamage=0,killedAny=false;
        for(const {target} of hits){if(target.defensiveUntil>now)continue;const damage=90;target.hp=Math.max(0,target.hp-damage);totalDamage+=damage;p.ult=clamp(p.ult+damage*.18,0,100);const killed=target.hp<=0;if(killed){target.alive=false;target.deaths++;p.kills++;p.ult=clamp(p.ult+18,0,100);target.respawnAt=now+3500;killedAny=true;}broadcast(room,{type:'hit',attackerId:p.id,targetId:target.id,damage,hp:target.hp,killed,attackerUlt:p.ult,targetTeam:target.team,attackerTeam:p.team});broadcast(room,{type:'state',playerId:target.id,team:target.team,position:target.position,yaw:target.yaw,hero:target.hero,hp:target.hp,ult:target.ult,alive:target.alive});if(killed)broadcast(room,{type:'kill',attackerId:p.id,targetId:target.id,attackerHero:p.hero,targetHero:target.hero,attackerTeam:p.team,targetTeam:target.team});}
        broadcast(room,{type:'combat',playerId:p.id,action:m.action,hero:p.hero,position:pos,yaw,direction:dir});send(ws,{type:'combatResult',hit:totalDamage>0,damage:totalDamage,killed:killedAny,ult:p.ult});if(totalDamage)broadcast(room,{type:'scoreboard',players:roomSnapshot(room)});return;
      }
      if(m.action==='skill1'&&hero==='eclipse'){
        const start={x:pos.x,z:pos.z},end={x:clamp(pos.x+dir.x*10,-38,38),z:clamp(pos.z+dir.z*10,-38,38)};
        p.position.x=end.x;p.position.z=end.z;recordPosition(p,now);
        broadcast(room,{type:'state',playerId:p.id,team:p.team,position:p.position,yaw,hero:p.hero,hp:p.hp,ult:p.ult,alive:p.alive});
        broadcast(room,{type:'combat',playerId:p.id,action:m.action,hero:p.hero,position:start,yaw,direction:dir});
        let totalDamage=0,killedAny=false;
        for(const target of room.players){
          if(target.id===p.id||target.team===p.team||!target.alive||target.defensiveUntil>now)continue;
          const q=positionAt(target,now),vx=end.x-start.x,vz=end.z-start.z,len2=vx*vx+vz*vz||1;
          const along=clamp(((q.x-start.x)*vx+(q.z-start.z)*vz)/len2,0,1),cx=start.x+vx*along,cz=start.z+vz*along;
          if(Math.hypot(q.x-cx,q.z-cz)>1.65)continue;
          const damage=32;target.hp=Math.max(0,target.hp-damage);totalDamage+=damage;p.ult=clamp(p.ult+damage*.18,0,100);
          const killed=target.hp<=0;if(killed){target.alive=false;target.deaths++;p.kills++;p.ult=clamp(p.ult+18,0,100);target.respawnAt=now+3500;killedAny=true;}
          broadcast(room,{type:'hit',attackerId:p.id,targetId:target.id,damage,headshot,hp:target.hp,killed,attackerUlt:p.ult,targetTeam:target.team,attackerTeam:p.team});
          broadcast(room,{type:'state',playerId:target.id,team:target.team,position:target.position,yaw:target.yaw,hero:target.hero,hp:target.hp,ult:target.ult,alive:target.alive});
          if(killed)broadcast(room,{type:'kill',attackerId:p.id,targetId:target.id,attackerHero:p.hero,targetHero:target.hero,attackerTeam:p.team,targetTeam:target.team});
        }
        send(ws,{type:'combatResult',hit:totalDamage>0,damage:totalDamage,killed:killedAny,ult:p.ult});if(totalDamage)broadcast(room,{type:'scoreboard',players:roomSnapshot(room)});return;
      }
      if(m.action==='skill3'&&hero==='eclipse'){
        // 삼연 단절: 제자리에서 전방 9.5m를 베는 3연속 발도. 후퇴/순간이동 판정 없음.
        const end={x:pos.x+dir.x*9.5,z:pos.z+dir.z*9.5};
        broadcast(room,{type:'combat',playerId:p.id,action:m.action,hero:p.hero,position:pos,yaw,direction:dir});
        let totalDamage=0,killedAny=false;
        for(const target of room.players){
          if(target.id===p.id||target.team===p.team||!target.alive||target.defensiveUntil>now)continue;
          const q=positionAt(target,now);
          if(distanceToSegment(q,pos,end)>2.15)continue;
          const damage=38;target.hp=Math.max(0,target.hp-damage);totalDamage+=damage;p.ult=clamp(p.ult+damage*.18,0,100);
          const killed=target.hp<=0;
          if(killed){target.alive=false;target.deaths++;p.kills++;p.ult=clamp(p.ult+18,0,100);target.respawnAt=now+3500;killedAny=true;}
          broadcast(room,{type:'hit',attackerId:p.id,targetId:target.id,damage,hp:target.hp,killed,attackerUlt:p.ult,targetTeam:target.team,attackerTeam:p.team});
          broadcast(room,{type:'state',playerId:target.id,team:target.team,position:target.position,yaw:target.yaw,hero:target.hero,hp:target.hp,ult:target.ult,alive:target.alive});
          if(killed)broadcast(room,{type:'kill',attackerId:p.id,targetId:target.id,attackerHero:p.hero,targetHero:target.hero,attackerTeam:p.team,targetTeam:target.team});
        }
        send(ws,{type:'combatResult',hit:totalDamage>0,damage:totalDamage,killed:killedAny,ult:p.ult});
        if(totalDamage)broadcast(room,{type:'scoreboard',players:roomSnapshot(room)});return;
      }
      if(m.action==='ult'&&hero==='eclipse'){
        const enemies=room.players.filter(q=>q.id!==p.id&&q.team!==p.team&&q.alive).map(q=>({target:q,position:positionAt(q,now)})).filter(q=>Math.hypot(q.position.x-pos.x,q.position.z-pos.z)<=24).sort((a,b)=>Math.hypot(a.position.x-pos.x,a.position.z-pos.z)-Math.hypot(b.position.x-pos.x,b.position.z-pos.z)).slice(0,5);
        let totalDamage=0,killedAny=false;
        for(const entry of enemies){
          const target=entry.target;if(target.defensiveUntil>now)continue;
          const damage=54;target.hp=Math.max(0,target.hp-damage);totalDamage+=damage;
          const killed=target.hp<=0;if(killed){target.alive=false;target.deaths++;p.kills++;p.ult=clamp(p.ult+18,0,100);target.respawnAt=now+3500;killedAny=true;}
          broadcast(room,{type:'hit',attackerId:p.id,targetId:target.id,damage,hp:target.hp,killed,attackerUlt:p.ult,targetTeam:target.team,attackerTeam:p.team});
          broadcast(room,{type:'state',playerId:target.id,team:target.team,position:target.position,yaw:target.yaw,hero:target.hero,hp:target.hp,ult:target.ult,alive:target.alive});
          if(killed)broadcast(room,{type:'kill',attackerId:p.id,targetId:target.id,attackerHero:p.hero,targetHero:target.hero,attackerTeam:p.team,targetTeam:target.team});
        }
        broadcast(room,{type:'combat',playerId:p.id,action:m.action,hero:p.hero,position:pos,yaw,direction:dir});
        send(ws,{type:'combatResult',hit:totalDamage>0,damage:totalDamage,killed:killedAny,ult:p.ult});if(totalDamage)broadcast(room,{type:'scoreboard',players:roomSnapshot(room)});return;
      }
      if(m.action==='skill3'&&hero==='titan'){
        // 지각 붕괴: 제자리 중심 6.2m 충격파. 돌진 대신 근거리 광역 타격.
        broadcast(room,{type:'combat',playerId:p.id,action:m.action,hero:p.hero,position:pos,yaw,direction:dir});
        let totalDamage=0,killedAny=false;
        for(const target of room.players){
          if(target.id===p.id||target.team===p.team||!target.alive||target.defensiveUntil>now)continue;
          const q=positionAt(target,now),dx=q.x-pos.x,dz=q.z-pos.z,d=Math.hypot(dx,dz);
          if(d>6.2)continue;
          const damage=34;target.hp=Math.max(0,target.hp-damage);totalDamage+=damage;p.ult=clamp(p.ult+damage*.18,0,100);
          if(d>.001){const push=.72;target.position.x=clamp(target.position.x+dx/d*push,-38,38);target.position.z=clamp(target.position.z+dz/d*push,-38,38);recordPosition(target,now);}
          const killed=target.hp<=0;
          if(killed){target.alive=false;target.deaths++;p.kills++;p.ult=clamp(p.ult+18,0,100);target.respawnAt=now+3500;killedAny=true;}
          broadcast(room,{type:'hit',attackerId:p.id,targetId:target.id,damage,hp:target.hp,killed,attackerUlt:p.ult,targetTeam:target.team,attackerTeam:p.team});
          broadcast(room,{type:'state',playerId:target.id,team:target.team,position:target.position,yaw:target.yaw,hero:target.hero,hp:target.hp,ult:target.ult,alive:target.alive});
          if(killed)broadcast(room,{type:'kill',attackerId:p.id,targetId:target.id,attackerHero:p.hero,targetHero:target.hero,attackerTeam:p.team,targetTeam:target.team});
        }
        send(ws,{type:'combatResult',hit:totalDamage>0,damage:totalDamage,killed:killedAny,ult:p.ult});
        if(totalDamage)broadcast(room,{type:'scoreboard',players:roomSnapshot(room)});return;
      }
      const a={x:pos.x,z:pos.z},b={x:pos.x+dir.x,z:pos.z+dir.z};
      const lagMs=clamp((ws.rttMs||120)*.5+65,65,220);
      const enemies=room.players.filter(q=>q.id!==p.id&&q.team!==p.team&&q.alive).map(q=>({...q,position:positionAt(q,now-lagMs),realPlayer:q}));
      let candidates=[];
      const addSegment=(length,width,damage)=>{const end={x:pos.x+dir.x*length,z:pos.z+dir.z*length};candidates=enemies.filter(q=>distanceToSegment(q.position,a,end)<=width).map(q=>({q,damage,score:distanceToSegment(q.position,a,end)}));};
      const addCone=(range,angle,damage)=>{candidates=enemies.filter(q=>{const dx=q.position.x-pos.x,dz=q.position.z-pos.z,d=Math.hypot(dx,dz),along=dx*dir.x+dz*dir.z;return d<=range&&along>=-.8&&along>0&&(along/d)>=Math.cos(angle)}).map(q=>({q,damage,score:Math.hypot(q.position.x-pos.x,q.position.z-pos.z)}));};
      const addRadius=(center,radius,damage)=>{candidates=enemies.filter(q=>Math.hypot(q.position.x-center.x,q.position.z-center.z)<=radius).map(q=>({q,damage,score:Math.hypot(q.position.x-center.x,q.position.z-center.z)}));};
      if(m.action==='attack'){
        if(hero==='volt')addSegment(34,1.8,c.damage);
        else if(hero==='genji'&&m.ultActive)addCone(m.comboPhase===3?5.8:5.1,m.comboPhase===3?1.45:1.18,c.damage);
        else if(hero==='genji')addSegment(70,1.15,c.damage);
        else addCone(hero==='titan'?4.8:4.5,hero==='titan'?1.2:.95,c.damage);
      }else if(m.action==='skill1'){
        if(hero==='genji')addSegment(19,3.0,c.damage);
        else if(hero==='frost')addSegment(9,3.0,c.damage);
        else if(hero==='titan')addSegment(18,1.7,c.damage);
        else if(hero==='novar')addRadius(pos,7.2,c.damage);
      }else if(m.action==='skill3'){
        if(hero==='genji')addSegment(10,1.9,c.damage);
        else if(hero==='frost')addSegment(32,1.45,c.damage);
        else if(hero==='titan'){}
        else if(hero==='volt'&&p.voltNodes.length){
          const nodes=p.voltNodes.slice(0,2).map(n=>({x:n.x,z:n.z}));
          candidates=enemies.filter(q=>nodes.some(n=>Math.hypot(q.position.x-n.x,q.position.z-n.z)<=5.2)).map(q=>({q,damage:c.damage,score:Math.min(...nodes.map(n=>Math.hypot(q.position.x-n.x,q.position.z-n.z)))}));
        }
      }else if(m.action==='ult'){
        if(hero==='frost')addRadius(a,8,c.damage);
        else if(hero==='titan')addSegment(16,3.5,c.damage);
        else if(hero==='volt')addRadius({x:pos.x+dir.x*11,z:pos.z+dir.z*11},8.5,c.damage);
      }
      if(m.action==='skill3'&&hero==='volt'){p.voltNodes=[];p.voltFieldUntil=0;p.voltUltUntil=0;}
      candidates.sort((x,y)=>x.score-y.score);
      broadcast(room,{type:'combat',playerId:p.id,action:m.action,hero:p.hero,position:pos,yaw,direction:dir});
      const hits=candidates.slice((m.action==='ult'&&['frost','titan','volt'].includes(hero))||(m.action==='skill3'&&hero==='volt')?0:0,(m.action==='ult'&&['frost','titan','volt'].includes(hero))||(m.action==='skill3'&&hero==='volt')?6:(m.action==='skill3'&&hero==='genji')?3:(m.action==='attack'&&hero==='genji'&&m.ultActive)?3:1);
      if(m.action==='attack'&&hero==='volt'&&hits.length){
        hits[0].damage=14;
        const first=hits[0].q,second=enemies.filter(q=>q!==first).map(q=>({q,d:Math.hypot(q.position.x-first.position.x,q.position.z-first.position.z)})).filter(x=>x.d<3.6).sort((a,b)=>a.d-b.d)[0];
        if(second)hits.push({q:second.q,damage:6,score:second.d});
      }
      if(!hits.length){send(ws,{type:'combatResult',hit:false,ult:p.ult});return;}
      let totalDamage=0,killedAny=false;
      for(const hit of hits){
        const target=hit.q.realPlayer||hit.q;
        if(target.defensiveUntil>now){
          if(target.hero==='genji')applyPeriodicDamage(room,target,p,25,now);
          continue;
        }
        const headshot=m.action==='attack'&&(hero==='volt'||(hero==='genji'&&!m.ultActive))&&rayHitsHead(hit.q.position);
        const damage=headshot?Math.round(hit.damage*1.8):hit.damage;
        target.hp=Math.max(0,target.hp-damage);totalDamage+=damage;
        p.ult=clamp(p.ult+damage*.18,0,100);
        const killed=target.hp<=0;if(killed){target.alive=false;target.deaths++;p.kills++;p.ult=clamp(p.ult+18,0,100);target.respawnAt=now+3500;killedAny=true;if(p.hero==='genji')delete p.lastAction.skill1;}
        broadcast(room,{type:'hit',attackerId:p.id,targetId:target.id,damage,hp:target.hp,killed,attackerUlt:p.ult,targetTeam:target.team,attackerTeam:p.team});
        if(killed)broadcast(room,{type:'kill',attackerId:p.id,targetId:target.id,attackerHero:p.hero,targetHero:target.hero,attackerTeam:p.team,targetTeam:target.team,resetSkill1:p.hero==='genji'});
      }
      if(!totalDamage){send(ws,{type:'combatResult',hit:false,blocked:true,ult:p.ult});return;}
      send(ws,{type:'combatResult',hit:true,damage:totalDamage,headshot:hits.some(hit=>m.action==='attack'&&(hero==='volt'||(hero==='genji'&&!m.ultActive))&&rayHitsHead(hit.q.position)),killed:killedAny,ult:p.ult});
      broadcast(room,{type:'scoreboard',players:roomSnapshot(room)});
    }
  });
  ws.on('close', () => leave(ws));
  ws.on('error', err => console.warn('WebSocket error:', err?.message||err));
});
setInterval(()=>{
 const now=performance.now();
 for(const [id,c] of titanCharges){
  const room=rooms.get(c.roomId),owner=room?.players.find(p=>p.id===c.ownerId);
  if(!room||!owner||!owner.alive||now>c.expires||c.traveled>=17){titanCharges.delete(id);continue;}
  const dt=Math.min(.06,Math.max(.005,(now-c.lastAt)/1000));c.lastAt=now;
  const ox=c.x,oz=c.z;c.x+=c.dx*20.7*dt;c.z+=c.dz*20.7*dt;c.traveled+=Math.hypot(c.x-ox,c.z-oz);
  let target=null,best=Infinity;const vx=c.x-ox,vz=c.z-oz,l2=vx*vx+vz*vz||.001;
  const queryAt=now-clamp((owner.ws.rttMs||120)*.5+65,65,220);
  for(const q of room.players){if(q.id===owner.id||q.team===owner.team||!q.alive)continue;const qp=positionAt(q,queryAt),t=clamp(((qp.x-ox)*vx+(qp.z-oz)*vz)/l2,0,1),d=Math.hypot(qp.x-(ox+vx*t),qp.z-(oz+vz*t));if(d<2.35&&t<best){target=q;best=t;}}
  if(target){
   if(target.defensiveUntil<=now){
    target.hp=Math.max(0,target.hp-90);owner.ult=clamp(owner.ult+90*.18,0,100);
    const killed=target.hp<=0;
    if(killed){target.alive=false;target.deaths++;owner.kills++;owner.ult=clamp(owner.ult+18,0,100);target.respawnAt=now+3500;target.pulledBy=null;}
    broadcast(room,{type:'hit',attackerId:owner.id,targetId:target.id,damage:90,hp:target.hp,killed,attackerUlt:owner.ult,targetTeam:target.team,attackerTeam:owner.team});
    if(killed)broadcast(room,{type:'kill',attackerId:owner.id,targetId:target.id,attackerHero:owner.hero,targetHero:target.hero,attackerTeam:owner.team,targetTeam:target.team});
    broadcast(room,{type:'scoreboard',players:roomSnapshot(room)});send(owner.ws,{type:'combatResult',hit:true,damage:90,killed,ult:owner.ult});
   }else send(owner.ws,{type:'combatResult',hit:false,blocked:true,ult:owner.ult});
   broadcast(room,{type:'chargeImpact',id,playerId:owner.id,targetId:target.id,position:{x:c.x,z:c.z}});titanCharges.delete(id);
  }
 }
 for(const [id,b] of waterCages){
  const room=rooms.get(b.roomId),owner=room?.players.find(p=>p.id===b.ownerId);
  if(!room||!owner||!owner.alive||now>b.expires||b.traveled>=18){if(room)broadcast(room,{type:'projectileHit',id,miss:true});waterCages.delete(id);continue;}
  if(b.startAt&&now<b.startAt)continue;if(b.startAt&&!b.active){b.active=true;broadcast(room,{type:'projectile',id,ownerId:b.ownerId,team:b.team,hero:'novarRock',position:{x:b.x,y:b.y??1.4,z:b.z},direction:{x:b.dx,z:b.dz},damage:b.damage});}
  const dt=Math.min(.08,Math.max(.005,(now-b.lastAt)/1000));b.lastAt=now;
  const ox=b.x,oz=b.z;b.x+=b.dx*22*dt;b.z+=b.dz*22*dt;b.traveled+=Math.hypot(b.x-ox,b.z-oz);
  const wall=novarBarrierBlocks(room,ox,oz,b.x,b.z,b.team,now);if(wall){broadcast(room,{type:'projectileHit',id,blocked:true,position:{x:b.x,y:b.y??1.4,z:b.z}});waterCages.delete(id);continue;}
  const vx=b.x-ox,vz=b.z-oz,l2=vx*vx+vz*vz||.001;let hit=null,best=Infinity;
  const queryAt=now-clamp((owner.ws.rttMs||120)*.5+65,65,220);
  for(const q of room.players){if(q.id===owner.id||q.team===owner.team||!q.alive||q.pulledBy)continue;const qp=positionAt(q,queryAt),t=clamp(((qp.x-ox)*vx+(qp.z-oz)*vz)/l2,0,1),d=Math.hypot(qp.x-(ox+vx*t),qp.z-(oz+vz*t));if(d<1.12&&t<best){hit=q;best=t;}}
  broadcast(room,{type:'projectileMove',id,position:{x:b.x,z:b.z}});
  if(hit){
   hit.hp=Math.max(0,hit.hp-18);owner.ult=clamp(owner.ult+18*.18,0,100);
   const killed=hit.hp<=0;
   if(killed){hit.alive=false;hit.deaths++;owner.kills++;owner.ult=clamp(owner.ult+18,0,100);hit.respawnAt=now+3500;}
   else{hit.pulledBy=id;hit.rootUntil=now+1650;send(hit.ws,{type:'pullState',position:hit.position,yaw:hit.yaw,started:true,rooted:true});}
   broadcast(room,{type:'projectileHit',id,position:{x:b.x,z:b.z},targetId:hit.id,rooted:!killed});
   broadcast(room,{type:'hit',attackerId:owner.id,targetId:hit.id,damage:18,hp:hit.hp,killed,attackerUlt:owner.ult,targetTeam:hit.team,attackerTeam:owner.team});
   if(killed)broadcast(room,{type:'kill',attackerId:owner.id,targetId:hit.id,attackerHero:owner.hero,targetHero:hit.hero,attackerTeam:owner.team,targetTeam:hit.team});
   broadcast(room,{type:'scoreboard',players:roomSnapshot(room)});send(owner.ws,{type:'combatResult',hit:true,damage:18,killed,ult:owner.ult});waterCages.delete(id);
  }else if(b.traveled>=18){broadcast(room,{type:'projectileHit',id,miss:true});waterCages.delete(id);}
 }
 for(const room of rooms.values())for(const p of room.players)if(p.novarLiftUntil&&p.novarLiftUntil<=now){p.novarLiftUntil=0;p.novarLiftStart=0;}
 for(const room of rooms.values())for(const p of room.players)if(p.pulledBy&&p.rootUntil&&p.rootUntil<=now){const id=p.pulledBy;p.pulledBy=null;p.rootUntil=0;send(p.ws,{type:'pullState',position:p.position,yaw:p.yaw,ended:true,rooted:true});broadcast(room,{type:'rootEnd',playerId:p.id,id});}
 for(const [id,b] of projectiles){
  const room=rooms.get(b.roomId),owner=room?.players.find(p=>p.id===b.ownerId);
  if(!room||!owner||!owner.alive||now>b.expires){projectiles.delete(id);continue;}
  const dt=Math.min(.08,Math.max(.005,(now-b.lastAt)/1000));b.lastAt=now;
  const ox=b.x,oz=b.z,oy=b.y??1.4;b.x+=b.dx*(b.speed||52)*dt;b.z+=b.dz*(b.speed||52)*dt;if(b.hero==='novarRock'){b.y=Math.max(0,oy+(b.vy??0)*dt);b.vy=(b.vy??0)-2.4*dt;}else if(b.hero==='drake'||b.hero==='novar'){b.y=oy-Math.sin(b.aimPitch||0)*(b.speed||52)*dt;}b.traveled+=Math.hypot(b.x-ox,b.z-oz);
  const wall=novarBarrierBlocks(room,ox,oz,b.x,b.z,b.team,now);if(wall){broadcast(room,{type:'projectileHit',id,blocked:true,position:{x:b.x,z:b.z}});projectiles.delete(id);continue;}
  const vx=b.x-ox,vz=b.z-oz,l2=vx*vx+vz*vz||.001;
  let hit=null,best=Infinity;
  const queryAt=now-clamp((owner.ws.rttMs||120)*.5+65,65,220);
  for(const q of room.players){if(q.id===b.ownerId||q.team===b.team||!q.alive)continue;const qp=positionAt(q,queryAt),t=clamp(((qp.x-ox)*vx+(qp.z-oz)*vz)/l2,0,1),d=Math.hypot(qp.x-(ox+vx*t),qp.z-(oz+vz*t)),yAt=oy-Math.sin(b.aimPitch||0)*(b.speed||52)*dt*(1-t),verticalOK=b.hero==='drake'?(Math.abs(yAt-1.98)<.48||Math.abs(yAt-1.15)<.88):b.hero==='novar'?(Math.abs(yAt-1.86)<.34||Math.abs(yAt-1.15)<.9):true,collisionRadius=b.hero==='novar'&&Math.abs(yAt-1.86)<.34?.34:(b.radius||1.05);if(d<collisionRadius&&verticalOK&&(b.hero!=='novarRock'||Math.abs((b.y??1.4)-1.15)<1.35)&&t<best){hit=q;best=t;}}
  const rangeEnd=!hit&&(b.hero==='novar'||b.hero==='novarRock')&&b.traveled>=(b.maxRange||24);
  broadcast(room,{type:'projectileMove',id,position:{x:b.x,y:b.y??1.4,z:b.z}});
  if(hit&&hit.defensiveUntil>now&&!b.breakShot){if(hit.hero==='genji')applyPeriodicDamage(room,hit,owner,25,now);broadcast(room,{type:'projectileHit',id,blocked:true,position:{x:b.x,z:b.z}});projectiles.delete(id);continue;}if(hit&&b.breakShot&&hit.defensiveUntil>now){hit.defensiveUntil=0;}
  if(hit||rangeEnd){
   const center=hit?positionAt(hit,queryAt):{x:b.x,z:b.z},radius=b.blastRadius||0;
   broadcast(room,{type:'projectileHit',id,position:center,exploded:true,breakShot:!!b.breakShot});
   let totalDamage=0,killedAny=false,hitCount=0;
   for(const q of room.players){if(q.id===owner.id||q.team===owner.team||!q.alive)continue;const qp=positionAt(q,queryAt),d=Math.hypot(qp.x-center.x,qp.z-center.z);if(q!==hit&&(!radius||d>radius))continue;if(q.defensiveUntil>now)continue;
    const ap=b.aimPitch||0,rx=b.dx*Math.cos(ap),ry=-Math.sin(ap),rz=b.dz*Math.cos(ap),hx=qp.x-(b.originX??owner.position.x),hy=1.98-1.58,hz=qp.z-(b.originZ??owner.position.z),along=hx*rx+hy*ry+hz*rz,projectileHead=b.hero==='raven'&&!!b.focused&&along>0&&along<=(b.traveled||0)+1.25&&(hx*hx+hy*hy+hz*hz-along*along)<=.29*.29,drakeHead=b.hero==='drake'&&q===hit&&Math.abs((oy-Math.sin(ap)*(b.speed||52)*dt*(1-best))-1.98)<=.48&&Math.hypot(qp.x-(ox+vx*best),qp.z-(oz+vz*best))<=.48,novarHead=b.hero==='novar'&&q===hit&&Math.abs((oy-Math.sin(ap)*(b.speed||52)*dt*(1-best))-1.86)<=.34&&Math.hypot(qp.x-(ox+vx*best),qp.z-(oz+vz*best))<=.34,marked=owner.hero==='raven'&&q.ravenMarkedUntil>now;const headshot=projectileHead||drakeHead||novarHead,focusedHead=!!b.focused&&projectileHead,damage=focusedHead?200:Math.round((q===hit?b.damage:(b.splashDamage??Math.round(b.damage*.6)))*(headshot?1.8:1)*(marked?1.2:1));
    q.hp=Math.max(0,q.hp-damage);totalDamage+=damage;hitCount++;owner.ult=clamp(owner.ult+damage*.18,0,100);
    if(b.hero==='novarRock'&&damage>0){
     const kx=qp.x-center.x,kz=qp.z-center.z,kl=Math.hypot(kx,kz)||1;
     const push=q===hit?.48:.2;
     q.position.x=clamp(q.position.x+kx/kl*push,-38,38);q.position.z=clamp(q.position.z+kz/kl*push,-38,38);recordPosition(q,now);
     send(q.ws,{type:'pullState',position:q.position,yaw:q.yaw,knockback:true});
    }
    const killed=q.hp<=0;if(killed){q.alive=false;q.deaths++;owner.kills++;owner.ult=clamp(owner.ult+18,0,100);q.respawnAt=now+3500;if(owner.hero==='genji')delete owner.lastAction.skill1;killedAny=true;}
    broadcast(room,{type:'hit',attackerId:owner.id,targetId:q.id,damage,headshot,hp:q.hp,killed,attackerUlt:owner.ult,targetTeam:q.team,attackerTeam:owner.team});
    if(killed)broadcast(room,{type:'kill',attackerId:owner.id,targetId:q.id,attackerHero:owner.hero,targetHero:q.hero,attackerTeam:owner.team,targetTeam:q.team,resetSkill1:owner.hero==='genji'});
   }
   broadcast(room,{type:'scoreboard',players:roomSnapshot(room)});
   if(totalDamage)send(owner.ws,{type:'combatResult',hit:true,damage:totalDamage,headshot:!!hit&&((b.hero==='drake'&&Math.abs((oy-Math.sin(b.aimPitch||0)*(b.speed||52)*dt*(1-best))-1.98)<=.48)||(b.hero==='novar'&&Math.abs((oy-Math.sin(b.aimPitch||0)*(b.speed||52)*dt*(1-best))-1.86)<=.34)),killed:killedAny,ult:owner.ult});else send(owner.ws,{type:'combatResult',hit:false,ult:owner.ult});
   projectiles.delete(id);continue;
  }
  if(b.traveled>(b.maxRange||70)){projectiles.delete(id);}
 }
},30);
setInterval(()=>{
 const now=performance.now();
 for(const [id,h] of hooks){
  const room=rooms.get(h.roomId),owner=room?.players.find(p=>p.id===h.ownerId);
  if(!room||!owner||!owner.alive||now>h.expires){const stuck=room?.players.find(p=>p.pulledBy===id);if(stuck){stuck.pulledBy=null;send(stuck.ws,{type:'pullState',position:stuck.position,yaw:stuck.yaw,ended:true});}if(room)broadcast(room,{type:'hookDone',id});hooks.delete(id);continue;}
  const dt=Math.min(.08,Math.max(.005,(now-h.lastAt)/1000));h.lastAt=now;
  if(h.phase==='out'){
   const ox=h.x,oz=h.z;h.x+=h.dx*46*dt;h.z+=h.dz*46*dt;
   const vx=h.x-ox,vz=h.z-oz,l2=vx*vx+vz*vz||.001;
   let hit=null,best=Infinity;
   const queryAt=now-clamp((owner.ws.rttMs||120)*.5+65,65,220);
   for(const q of room.players){if(q.id===h.ownerId||q.team===owner.team||!q.alive||q.pulledBy)continue;const qp=positionAt(q,queryAt),t=clamp(((qp.x-ox)*vx+(qp.z-oz)*vz)/l2,0,1),d=Math.hypot(qp.x-(ox+vx*t),qp.z-(oz+vz*t));if(d<1.8&&t<best){hit=q;best=t;}}
   if(hit){
    h.targetId=hit.id;h.phase='pull';hit.hp=Math.max(0,hit.hp-45);owner.ult=clamp(owner.ult+45*.18,0,100);
    const killed=hit.hp<=0;
    if(killed){hit.alive=false;hit.deaths++;owner.kills++;owner.ult=clamp(owner.ult+18,0,100);hit.respawnAt=now+3500;}
    else{hit.pulledBy=id;send(hit.ws,{type:'pullState',position:hit.position,yaw:hit.yaw,started:true});}
    broadcast(room,{type:'hit',attackerId:owner.id,targetId:hit.id,damage:45,hp:hit.hp,killed,attackerUlt:owner.ult,targetTeam:hit.team,attackerTeam:owner.team});
    if(killed)broadcast(room,{type:'kill',attackerId:owner.id,targetId:hit.id,attackerHero:owner.hero,targetHero:hit.hero,attackerTeam:owner.team,targetTeam:hit.team});
   }else if(Math.hypot(h.x-owner.position.x,h.z-owner.position.z)>19){h.phase='return';}
  }else if(h.phase==='pull'){
   const target=room.players.find(q=>q.id===h.targetId);
   if(!target||!target.alive){if(target&&target.pulledBy===id){target.pulledBy=null;send(target.ws,{type:'pullState',position:target.position,yaw:target.yaw,ended:true});}h.phase='return';}
   else{
    const dx=owner.position.x-target.position.x,dz=owner.position.z-target.position.z,L=Math.hypot(dx,dz);
    if(L>2.1){const step=Math.min(L-2.1,30*dt);target.position.x+=dx/L*step;target.position.z+=dz/L*step;recordPosition(target,now);}
    h.x=target.position.x;h.z=target.position.z;
    send(target.ws,{type:'pullState',position:target.position,yaw:target.yaw});
    broadcast(room,{type:'state',playerId:target.id,team:target.team,position:target.position,yaw:target.yaw,hero:target.hero,hp:target.hp,ult:target.ult,alive:target.alive},target.ws);
    if(L<=2.3){target.pulledBy=null;h.phase='return';send(target.ws,{type:'pullState',position:target.position,yaw:target.yaw,ended:true});}
   }
  }else{
   const dx=owner.position.x-h.x,dz=owner.position.z-h.z,L=Math.hypot(dx,dz)||1,step=Math.min(L,44*dt);h.x+=dx/L*step;h.z+=dz/L*step;
   if(L<1.2){broadcast(room,{type:'hookDone',id});hooks.delete(id);continue;}
  }
  broadcast(room,{type:'hookMove',id,position:{x:h.x,z:h.z},ownerPosition:owner.position,phase:h.phase});
 }
},30);
setInterval(()=>{
 const now=performance.now();
 for(const room of rooms.values()){
  if(room.gameMode!=='control'||room.controlEnded)continue;
  const inside=room.players.filter(p=>p.alive&&Math.hypot(p.position.x,p.position.z)<5.8);
  const blue=inside.filter(p=>p.team===0).length,red=inside.filter(p=>p.team===1).length;
  const contested=blue>0&&red>0;
  if(!contested&&blue!==red){
   const delta=(blue>red?1:-1)*(100/42)*(Math.min(Math.abs(blue-red),3)/3);
   room.controlProgress=clamp((room.controlProgress||0)+delta,-100,100);
   if(room.controlProgress>=100){room.controlOwner=0;room.controlEnded=true;}
   if(room.controlProgress<=-100){room.controlOwner=1;room.controlEnded=true;}
  }
  const owner=room.controlOwner;
  broadcast(room,{type:'objective',progress:room.controlProgress||0,owner,blue:Math.max(0,room.controlProgress||0),red:Math.max(0,-(room.controlProgress||0)),contested,winner:room.controlEnded?(owner===0?0:1):undefined});
 }
},500);
setInterval(()=>{
 const now=performance.now();
 for(const room of rooms.values())for(const owner of room.players){
  if(!owner.alive)continue;
  if(owner.hero==='frog'&&owner.frogRegenUntil>now&&now>=owner.frogRegenNextTick){
   owner.frogRegenNextTick=now+250;
   const before=owner.hp;owner.hp=Math.min(maxHpFor(owner.hero),owner.hp+2);
   if(owner.hp>before)send(owner.ws,{type:'heal',playerId:owner.id,hp:owner.hp,amount:owner.hp-before});
  }else if(owner.frogRegenUntil&&owner.frogRegenUntil<=now){owner.frogRegenUntil=0;owner.frogRegenNextTick=0;}
  owner.voltNodes=(owner.voltNodes||[]).filter(n=>n.expires>now);
  const enemies=room.players.filter(q=>q.id!==owner.id&&q.team!==owner.team&&q.alive);
  if(owner.novarField&&owner.novarField.expires>now&&now>=owner.novarField.nextTick){owner.novarField.nextTick=now+850;for(const target of enemies){if(Math.hypot(target.position.x-owner.novarField.x,target.position.z-owner.novarField.z)>6||target.defensiveUntil>now)continue;target.novarLiftStart=now;target.novarLiftDuration=650;target.novarLiftUntil=now+650;send(target.ws,{type:'novarLift',targetId:target.id,ownerId:owner.id,position:target.position,duration:650});}}else if(owner.novarField&&owner.novarField.expires<=now)owner.novarField=null;
  if(owner.voltFieldUntil>now&&owner.voltNodes.length===2&&now>=owner.voltFieldNextTick){
   owner.voltFieldNextTick=now+700;
   const [a,b]=owner.voltNodes;
   for(const target of enemies){
    const vx=b.x-a.x,vz=b.z-a.z,l2=vx*vx+vz*vz||.001,t=clamp(((target.position.x-a.x)*vx+(target.position.z-a.z)*vz)/l2,0,1);
    const d=Math.hypot(target.position.x-(a.x+vx*t),target.position.z-(a.z+vz*t));
    if(d<1.35)applyPeriodicDamage(room,owner,target,6,now);
   }
  }else if(owner.voltFieldUntil<=now)owner.voltFieldUntil=0;
  if(owner.voltUltUntil>now&&owner.voltNodes.length&&now>=owner.voltUltNextTick){
   owner.voltUltNextTick=now+500;
   for(const target of enemies)if(owner.voltNodes.some(n=>Math.hypot(target.position.x-n.x,target.position.z-n.z)<7))applyPeriodicDamage(room,owner,target,7,now);
  }else if(owner.voltUltUntil<=now)owner.voltUltUntil=0;
 }
},100);
setInterval(()=>{const now=performance.now();for(const room of rooms.values())for(const p of room.players)if(!p.alive&&p.respawnAt<=now){p.hp=maxHpFor(p.hero);p.alive=true;p.respawnAt=0;p.pulledBy=null;p.rootUntil=0;p.lastAction={};p.voltNodes=[];p.voltFieldUntil=0;p.voltUltUntil=0;p.position={...(p.spawn||{x:0,z:0})};p.positionHistory=[];recordPosition(p,now);p.defensiveUntil=0;p.yaw=Number.isFinite(p.spawnYaw)?p.spawnYaw:0;p.ult=0;broadcast(room,{type:'respawn',playerId:p.id,team:p.team,position:p.position,yaw:p.yaw,hp:p.hp,maxHp:maxHpFor(p.hero)});broadcast(room,{type:'scoreboard',players:roomSnapshot(room)});}},250);
setInterval(()=>{for(const room of rooms.values())broadcast(room,{type:'roomSnapshot',players:roomSnapshot(room)});},1200).unref?.();

const heartbeatTimer = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.pingSentAt = performance.now();
    try { ws.ping(); } catch { ws.terminate(); }
  }
}, 10000);
heartbeatTimer.unref?.();

console.log(`HERO STRIKE 3D free-for-all server listening on ${PORT}`);
