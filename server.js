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
function maxHpFor(hero){return hero==='granite'||hero==='titan'?300:hero==='volt'?225:200;}
function publicPlayer(p){return {playerId:p.id,team:p.team,hero:p.hero,position:p.position,yaw:p.yaw,hp:p.hp,maxHp:maxHpFor(p.hero),kills:p.kills,deaths:p.deaths,ult:p.ult,alive:p.alive};}
function roomSnapshot(room){return room.players.map(publicPlayer);}
function makeMatches() {
  for (const size of [1,2,3]) {
    while (waiting.filter(p => p.mode === size).length >= size*2) {
      const group=[];
      for(let i=waiting.length-1;i>=0&&group.length<size*2;i--) {
        if(waiting[i].mode===size) group.unshift(waiting.splice(i,1)[0]);
      }
      if(group.length!==size*2)break;
      const room = { id: Math.random().toString(36).slice(2, 9).toUpperCase(), size, players: [] };
      group.forEach((p, i) => {
        const team=Math.floor(i/size),slot=i%size,x=(slot-(size-1)/2)*3.2;
        const player = { ws:p.ws,id:p.id,team,hero:p.hero||'frost',position:{x,z:team===0?7:-7},yaw:team===0?0:Math.PI,hp:maxHpFor(p.hero),ult:0,kills:0,deaths:0,alive:true,lastAction:{},lastState:Date.now(),respawnAt:0 };
        room.players.push(player); p.ws.roomId = room.id; p.ws.playerId = p.id; p.ws.team = player.team;
      });
      rooms.set(room.id, room);
      room.players.forEach(p => send(p.ws, { type:'match', room:room.id, size, playerId:p.id, team:p.team, players:roomSnapshot(room) }));
    }
  }
}
wss.on('connection', ws => {
  ws.id = `p${nextId++}`;
  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw.toString()); } catch { return; }
    if (m.type === 'queue') {
      if (ws.roomId) return;
      removeFromQueue(ws);
      const mode=[1,2,3].includes(Number(m.mode))?Number(m.mode):3;
      waiting.push({ ws, id: ws.id, hero: String(m.hero || 'frost').slice(0, 16), mode });
      send(ws, { type: 'queued', waiting: waiting.filter(p=>p.mode===mode).length, mode });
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
      broadcast(room,{type:'state',playerId:p.id,team:p.team,position:p.position,yaw:p.yaw,hero:p.hero,hp:p.hp,ult:p.ult,alive:p.alive},ws);
    } else if (m.type === 'event' && ws.roomId) {
      const room=rooms.get(ws.roomId);if(!room)return;
      const p=room.players.find(x=>x.ws===ws);if(!p||!p.alive)return;
      const configs={
        // 기본 공격은 실제 조준에 가깝게 판정: 짧은 사거리 + 좁은 각도
        attack:{damage:{frost:22,titan:28,genji:18,volt:32},range:{frost:5,titan:5.5,genji:13,volt:16},cd:{frost:330,titan:430,genji:420,volt:190},cone:.32},
        skill1:{damage:{frost:34,titan:38,genji:30,volt:0},range:{frost:5.8,titan:4.8,genji:12,volt:0},cd:{frost:5000,titan:7000,genji:8000,volt:6000},cone:.42},
        skill2:{damage:{frost:0,titan:0,genji:0,volt:0},range:{frost:4.8,titan:4.5,genji:0,volt:0},cd:{frost:8000,titan:8000,genji:8000,volt:9000},cone:.48},
        skill3:{damage:{frost:28,titan:30,genji:26,volt:62},range:{frost:5.2,titan:5.2,genji:8.5,volt:4.8},cd:{frost:6000,titan:6000,genji:7000,volt:7000},cone:.42},
        ult:{damage:{frost:58,titan:65,genji:62,volt:18},range:{frost:7,titan:6.5,genji:6.5,volt:6},cd:{frost:18000,titan:20000,genji:18000,volt:18000},cone:.62}
      };
      let c=configs[m.action];if(!c)return;
      let range=c.range[p.hero]||4,angle=c.cone;
      if(m.action==='attack'&&p.hero==='genji'&&m.ultActive){range=7;angle=.34;}
      // 영웅별 공격 폭을 따로 제한해 화면 조준과 판정의 차이를 줄임
      if(m.action==='attack'&&p.hero==='genji'&&!m.ultActive)angle=.24;
      if(m.action==='attack'&&p.hero==='volt')angle=.22;
      const now=Date.now(),cd=c.cd[p.hero]||500;if(now-(p.lastAction[m.action]||0)<cd)return;
      if(m.action==='ult'&&p.ult<100)return;p.lastAction[m.action]=now;if(m.action==='ult')p.ult=0;
      const fx=-Math.sin(p.yaw),fz=-Math.cos(p.yaw);let target=null,best=Infinity;
      for(const q of room.players){if(q.team===p.team||!q.alive)continue;const dx=q.position.x-p.position.x,dz=q.position.z-p.position.z,d=Math.hypot(dx,dz);const along=dx*fx+dz*fz,side=Math.abs(dx*fz-dz*fx);let valid=along>0&&along<=range&&side<=Math.max(.95,along*Math.tan(angle));if(m.action==='skill1'&&p.hero==='genji'){const along=dx*fx+dz*fz,side=Math.abs(dx*fz-dz*fx);valid=along>=0&&along<=8.5&&side<=1.45;}if(valid&&d<best){best=d;target=q;}}
      broadcast(room,{type:'combat',playerId:p.id,action:m.action,hero:p.hero});
      if(!target){send(ws,{type:'combatResult',hit:false,ult:p.ult});return;}
      const damage=c.damage[p.hero]||20;target.hp=Math.max(0,target.hp-damage);p.ult=clamp(p.ult+damage*.55,0,100);
      const killed=target.hp<=0;if(killed){target.alive=false;target.deaths++;p.kills++;p.ult=clamp(p.ult+18,0,100);target.respawnAt=now+3500;}
      broadcast(room,{type:'hit',attackerId:p.id,targetId:target.id,damage,hp:target.hp,killed,attackerUlt:p.ult,targetTeam:target.team,attackerTeam:p.team});
      if(killed)broadcast(room,{type:'kill',attackerId:p.id,targetId:target.id,attackerHero:p.hero,targetHero:target.hero,attackerTeam:p.team,targetTeam:target.team});
      send(ws,{type:'combatResult',hit:true,targetId:target.id,damage,killed,ult:p.ult});
      broadcast(room,{type:'scoreboard',players:roomSnapshot(room)});

    }
  });
  ws.on('close', () => leave(ws));
  ws.on('error', () => leave(ws));
});
setInterval(()=>{const now=Date.now();for(const room of rooms.values())for(const p of room.players)if(!p.alive&&p.respawnAt<=now){p.hp=maxHpFor(p.hero);p.alive=true;p.position={x:0,z:p.team===0?7:-7};p.yaw=p.team===0?0:Math.PI;p.ult=0;broadcast(room,{type:'respawn',playerId:p.id,team:p.team,position:p.position,hp:p.hp,maxHp:maxHpFor(p.hero)});broadcast(room,{type:'scoreboard',players:roomSnapshot(room)});}},250);
console.log(`HERO STRIKE 3D authoritative 3v3 server listening on ${PORT}`);
