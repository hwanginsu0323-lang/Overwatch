// HERO STRIKE 3D - lightweight 3v3 WebSocket relay server
// Node.js 20+ | npm install | npm start
const { WebSocketServer, WebSocket } = require('ws');
const PORT = process.env.PORT || 3000;
const wss = new WebSocketServer({ port: PORT });
const waiting = [];
const rooms = new Map();
let nextId = 1;
const MAX_HP = 200;
const clamp = (v,a,b) => Math.max(a,Math.min(b,v));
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
function maxHpFor(hero){return hero==='granite'?300:200;}
function publicPlayer(p){return {playerId:p.id,team:p.team,hero:p.hero,position:p.position,yaw:p.yaw,hp:p.hp,maxHp:maxHpFor(p.hero),kills:p.kills,deaths:p.deaths,ult:p.ult,alive:p.alive};}
function roomSnapshot(room){return room.players.map(publicPlayer);}
function makeMatches() {
  while (waiting.length >= 6) {
    const group = waiting.splice(0, 6);
    const room = { id: Math.random().toString(36).slice(2, 9).toUpperCase(), players: [] };
    group.forEach((p, i) => {
      const team=i<3?0:1;
      const player = { ws:p.ws,id:p.id,team,hero:p.hero||'frost',position:{x:team===0?-4+i*2:4-(i-3)*2,z:team===0?7:-7},yaw:team===0?0:Math.PI,hp:maxHpFor(p.hero),ult:0,kills:0,deaths:0,alive:true,lastAction:{},lastState:Date.now(),respawnAt:0 };
      room.players.push(player); p.ws.roomId = room.id; p.ws.playerId = p.id; p.ws.team = player.team;
    });
    rooms.set(room.id, room);
    room.players.forEach(p => send(p.ws, {
      type: 'match', room: room.id, playerId: p.id, team: p.team,
      players: roomSnapshot(room)
    }));
  }
}
wss.on('connection', ws => {
  ws.id = `p${nextId++}`;
  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw.toString()); } catch { return; }
    if (m.type === 'queue') {
      if (ws.roomId) return;
      removeFromQueue(ws);
      waiting.push({ ws, id: ws.id, hero: String(m.hero || 'frost').slice(0, 16) });
      send(ws, { type: 'queued', waiting: waiting.length });
      makeMatches();
    } else if (m.type === 'cancel') {
      removeFromQueue(ws); send(ws, { type: 'error', message: '매칭 대기열에서 나왔습니다.' });
    } else if (m.type === 'state' && ws.roomId) {
      const room=rooms.get(ws.roomId);if(!room)return;
      const p=room.players.find(x=>x.ws===ws);if(!p)return;
      const x=Number(m.position?.x),z=Number(m.position?.z),yaw=Number(m.yaw);
      if(!Number.isFinite(x)||!Number.isFinite(z)||!Number.isFinite(yaw))return;
      const now=Date.now(),dt=Math.max(.02,(now-p.lastState)/1000),maxStep=14*dt+1.2;
      const dx=clamp(x,-38,38)-p.position.x,dz=clamp(z,-38,38)-p.position.z,dist=Math.hypot(dx,dz);
      if(dist>maxStep&&dist>0){p.position.x+=dx/dist*maxStep;p.position.z+=dz/dist*maxStep;}else p.position={x:clamp(x,-38,38),z:clamp(z,-38,38)};
      p.yaw=yaw;p.hero=String(m.hero||p.hero).slice(0,16);p.lastState=now;
      if(Number.isFinite(Number(m.ult)))p.ult=clamp(Number(m.ult),0,100);
      broadcast(room,{type:'state',playerId:p.id,team:p.team,position:p.position,yaw:p.yaw,hero:p.hero,hp:p.hp,ult:p.ult},ws);
    } else if (m.type === 'event' && ws.roomId) {
      const room=rooms.get(ws.roomId);if(!room)return;
      const p=room.players.find(x=>x.ws===ws);if(!p||!p.alive)return;
      const configs={
        attack:{damage:{frost:22,granite:28,genji:18},range:{frost:4.2,granite:3.8,genji:4.5},cd:{frost:330,granite:430,genji:260},cone:.48},
        skill1:{damage:{frost:34,granite:38,genji:30},range:{frost:7,granite:5,genji:7},cd:{frost:2500,granite:3000,genji:2200},cone:.72},
        skill2:{damage:{frost:25,granite:32,genji:24},range:{frost:5.5,granite:5,genji:6},cd:{frost:3500,granite:4200,genji:2800},cone:.9},
        skill3:{damage:{frost:28,granite:30,genji:26},range:{frost:6,granite:6,genji:8},cd:{frost:4000,granite:4500,genji:3500},cone:.8},
        ult:{damage:{frost:58,granite:65,genji:62},range:{frost:8,granite:7,genji:8},cd:{frost:18000,granite:20000,genji:18000},cone:1.05}
      };
      const c=configs[m.action];if(!c)return;
      const now=Date.now(),cd=c.cd[p.hero]||500;if(now-(p.lastAction[m.action]||0)<cd)return;
      if(m.action==='ult'&&p.ult<100)return;p.lastAction[m.action]=now;if(m.action==='ult')p.ult=0;
      const fx=-Math.sin(p.yaw),fz=-Math.cos(p.yaw),range=c.range[p.hero]||4;let target=null,best=Infinity;
      for(const q of room.players){if(q.team===p.team||!q.alive)continue;const dx=q.position.x-p.position.x,dz=q.position.z-p.position.z,d=Math.hypot(dx,dz);if(d>.01&&d<=range&&((dx*fx+dz*fz)/d)>=Math.cos(c.cone)&&d<best){best=d;target=q;}}
      broadcast(room,{type:'combat',playerId:p.id,action:m.action,hero:p.hero});
      if(!target){send(ws,{type:'combatResult',hit:false,ult:p.ult});return;}
      const damage=c.damage[p.hero]||20;target.hp=Math.max(0,target.hp-damage);p.ult=clamp(p.ult+damage*.55,0,100);
      const killed=target.hp<=0;if(killed){target.alive=false;target.deaths++;p.kills++;p.ult=clamp(p.ult+18,0,100);target.respawnAt=now+3500;}
      broadcast(room,{type:'hit',attackerId:p.id,targetId:target.id,damage,hp:target.hp,killed,attackerUlt:p.ult,targetTeam:target.team,attackerTeam:p.team});
      send(ws,{type:'combatResult',hit:true,targetId:target.id,damage,killed,ult:p.ult});
      broadcast(room,{type:'scoreboard',players:roomSnapshot(room)});

    }
  });
  ws.on('close', () => leave(ws));
  ws.on('error', () => leave(ws));
});
setInterval(()=>{const now=Date.now();for(const room of rooms.values())for(const p of room.players)if(!p.alive&&p.respawnAt<=now){p.hp=maxHpFor(p.hero);p.alive=true;p.position={x:0,z:p.team===0?7:-7};p.yaw=p.team===0?0:Math.PI;p.ult=0;broadcast(room,{type:'respawn',playerId:p.id,team:p.team,position:p.position,hp:p.hp,maxHp:maxHpFor(p.hero)});broadcast(room,{type:'scoreboard',players:roomSnapshot(room)});}},250);
console.log(`HERO STRIKE 3D authoritative 3v3 server listening on ${PORT}`);
