import http from 'node:http';
import { createHash } from 'node:crypto';
import { getLocalIpv4, startLocalMdns } from './local-network.js';
import { readFileSync, existsSync, statSync, createReadStream } from 'node:fs';
import { createRoomStore } from './room-storage.js';
import { createCloudRoomBackup } from './cloud-room-backup.js';
import { createGigaChat } from './gigachat-client.js';
import { buildBotPrompt, parseBotReply, aiFallback, validateBotClaim, isRepetitiveBotReply, explainOwnBotVote, explainPrivateBallotBoundary, explainFixedGameRule, answerBunkerFacts } from './ai-bot.js';
import { isStrategicMessage, strategicDiscussion, rememberSurvivalPosition } from './bot-strategy.js';
import { fileURLToPath } from 'node:url';
import { join as pathJoin } from 'node:path';
import { randomInt, randomBytes } from 'node:crypto';
import { player, createRoom, join, act, view, advanceRoom } from './game.js';
import { specialOptions } from './special-actions.js';
import { disasterImages, landscapeImage } from './public/card-images.js';
import { disasters as canonicalDisasters } from './world.js';

const root = fileURLToPath(new URL('.', import.meta.url));
const dataDir = process.env.DATA_DIR || pathJoin(root,'.data');
const store=createRoomStore(dataDir);
const cloudBackup=createCloudRoomBackup();
const gigaChat=createGigaChat();
const activeAiChats=new Set();
const PUBLIC_AI_LIMIT=30;
function safeAiError(error){
 const status=String(error?.message||'').match(/\b(401|402|403|404|429|5\d\d)\b/)?.[1];
 if(status==='401'||status==='403')return 'GigaChat отклонил авторизацию — проверь ключ и Scope в Render.';
 if(status==='402')return 'Бесплатные токены модели закончились.';
 if(status==='404')return 'Модель GigaChat недоступна. Проверь GIGACHAT_MODEL.';
 if(status==='429')return 'Превышена квота GigaChat; попробуй другую модель позже.';
 const code=String(error?.cause?.code||error?.code||'');
 if(/CERT|SELF_SIGNED|UNABLE_TO_VERIFY|TLS/i.test(code))
  return 'Ошибка TLS-сертификата GigaChat на Render. Нужен доверенный сертификат, не отключение проверки.';
 if(/сертификат Минцифры|корневой сертификат GigaChat|НУЦ Минцифры/.test(String(error?.message||'')))
  return 'Сертификат Минцифры не загрузился или не прошёл проверку. Проверь доступность gu-st.ru из Render.';
 if(error?.name==='AbortError')return 'Время ответа GigaChat истекло.';
 return 'Нет ответа от GigaChat. Проверь Render Logs и настройки API.';
}
// Strategic speech is local and also available during provider outages.
function startAutoBotSpeech(room){
 if(!room.aiMode||!room.testMode||room.phase!=='turn')return;
 const bot=room.players.find(p=>p.id===room.turn&&p.bot&&p.alive);
 if(!bot||!room.opened||activeAiChats.has(room.code))return;
 const key=`${room.gameNumber}:${room.round}:${bot.id}`;
 if(room.aiLastAutoTurn===key||(room.aiRequestCount||0)>=PUBLIC_AI_LIMIT)return;
 const result=strategicDiscussion(room,bot);
 if(!result)return;
 room.aiLastAutoTurn=key;
 room.aiRequestCount=(room.aiRequestCount||0)+1;
 rememberSurvivalPosition(room,bot,result);
 room.aiChat??=[];
 room.aiChat.push({name:bot.name,text:result.reply,bot:true,botId:bot.id,
  round:room.round,turn:room.turn,auto:true,source:'rules'});
 room.updated=Date.now();save();
}

const localRooms=store.load();
// Restore before accepting connections. Never serve a half-restored match.
const rooms=await cloudBackup.restore(localRooms,dataDir);
if(rooms!==localRooms)store.save(rooms);
// Existing rooms predate the explicit idle clock; preserve their last real event.
for(const room of rooms.values())if(!room.lastActivityAt)room.lastActivityAt=room.updated||Date.now();
// On deployment, clamp previously issued five-minute turns to the new 3:16 maximum.
for(const room of rooms.values())if(room.phase==='turn'&&room.turnDeadline){room.turnDeadline=Math.min(room.turnDeadline,Date.now()+196000);}
// Existing live rooms may still hold a historical isolation duration.
for(const room of rooms.values()){
 if(!room.disaster||Array.isArray(room.disaster))continue;
 const canonical=canonicalDisasters.find(d=>d.id===room.disaster.id);
 if(!canonical)continue;
 room.disaster={...room.disaster,description:canonical.description,isolation_days:90};
 if(room.bunker&&!Array.isArray(room.bunker)&&Array.isArray(room.bunker.scenario_notes)){
  room.bunker.scenario_notes=room.bunker.scenario_notes.map(note=>
   /^Запасы покрывают первые \d+ суток обязательной изоляции\.$/.test(note)
    ? 'Запасы покрывают первые 90 суток обязательной изоляции.' : note);
 }
}
const save=()=>{
 store.save(rooms);
 // Failure to reach Supabase must not prevent a local game from proceeding.
 // Serialized writes keep checkpoints ordered when actions happen rapidly.
 void cloudBackup.persist([...rooms]);
};
// Idle room expiration depends on actual player activity, not automatic timer actions.
const IDLE_LOBBY_MS=24*60*60*1000,IDLE_FINISHED_MS=24*60*60*1000,IDLE_GAME_MS=72*60*60*1000;
function cleanupRooms(now=Date.now()){
 let changed=false;
 for(const [code,room] of rooms){
  const ttl=room.phase==='lobby'?IDLE_LOBBY_MS:room.phase==='finished'?IDLE_FINISHED_MS:IDLE_GAME_MS;
  if(now-(room.lastActivityAt??room.updated??now)>=ttl){rooms.delete(code);changed=true;}
 }
 return changed;
}
let maintenanceTicks=0;
const maintenance=setInterval(()=>{
 try{
  const now=Date.now();
  let changed=false;
  for(const room of rooms.values()){
   if(advanceRoom(room,now))changed=true;
   startAutoBotSpeech(room);
  }
  if(++maintenanceTicks%60===0 && cleanupRooms(now))changed=true;
  if(changed)save();
 }catch(e){console.error('Bunker maintenance:',e);}
},1000);
maintenance.unref();
const limits=new Map();
function rate(req) { const key=req.socket.remoteAddress; const now=Date.now(); let x=limits.get(key); if(!x || now-x.time>60000) { x={time:now,count:0}; limits.set(key,x); } if(++x.count>120) throw new Error('Слишком много запросов. Подождите минуту.'); }
async function body(req) { let text=''; for await (const chunk of req) {text+=chunk; if(text.length>4096) throw new Error('Слишком большой запрос.');} return JSON.parse(text || '{}'); }
const assets={'/vendor/qrcode.js':['vendor/qrcode.js','text/javascript; charset=utf-8'],'/':['index.html','text/html; charset=utf-8'],'/app.js':['app.js','text/javascript; charset=utf-8'],'/card-images.js':['card-images.js','text/javascript; charset=utf-8'],'/avatar-generator.js':['avatar-generator.js','text/javascript; charset=utf-8'],'/avatar-atlases.js':['avatar-atlases.js','text/javascript; charset=utf-8'],'/style.css':['style.css','text/css; charset=utf-8'],'/theme.css':['theme.css','text/css; charset=utf-8'],'/game-pixel.css':['game-pixel.css','text/css; charset=utf-8'],'/favicon.svg':['favicon.svg','image/svg+xml']};
// Only registered media and fonts are public; never serve arbitrary repository files.
const binaryAssets=new Map(Object.values(disasterImages).map(image=>[image.src,{path:pathJoin(root,'public',image.src),type:'image/png'}]));
for(const move of ['rock','scissors','paper']){
 const name=`suefa-${move}.png`;
 binaryAssets.set(`/images/ui/${name}`,{path:pathJoin(root,'public','images','ui',name),type:'image/png',immutable:true});
}
for(const gender of ['female','male']){const name=`avatars-${gender}-96.webp`;binaryAssets.set(`/images/ui/${name}`,{path:pathJoin(root,'public','images','ui',name),type:'image/webp',immutable:true});}
for(const gender of ['female','male']){const name=`avatars-${gender}-92.webp`;binaryAssets.set(`/images/ui/${name}`,{path:pathJoin(root,'public','images','ui',name),type:'image/webp',immutable:true});}
// Lossless portraits are served in 50-character chunks. Explicitly whitelist each asset.
for(const gender of ['female','male'])for(let part=1;part<=6;part++){
 const name=`avatars-${gender}-144-part-${String(part).padStart(2,'0')}.webp`;
 binaryAssets.set(`/images/ui/${name}`,{path:pathJoin(root,'public','images','ui',name),type:'image/webp',immutable:true});
}
binaryAssets.set('/images/ui/bunker-header.webp',{path:pathJoin(root,'public','images','ui','bunker-header.webp'),type:'image/webp',immutable:true});
for(const asset of ['dossier-avatar.svg','dossier-icons.svg'])binaryAssets.set(`/images/ui/${asset}`,{path:pathJoin(root,'public','images','ui',asset),type:'image/svg+xml'});
for(const category of ['profession','health','luggage','phobia','hobby','biology','personality','interesting','special']){const asset=`dossier-${category}.svg`;binaryAssets.set(`/images/ui/${asset}`,{path:pathJoin(root,'public','images','ui',asset),type:'image/svg+xml'});}
for(const image of Object.values(disasterImages)){binaryAssets.set(image.webp,{path:pathJoin(root,'public',image.webp),type:'image/webp',immutable:true});if(image.preview)binaryAssets.set(image.preview,{path:pathJoin(root,'public',image.preview),type:'image/webp',immutable:true});}
binaryAssets.set('/images/bunkers/bunker-blank-layout.webp',{path:pathJoin(root,'public','images','bunkers','bunker-blank-layout.webp'),type:'image/webp',immutable:true});
binaryAssets.set('/images/bunkers/bunker-cards-atlas.webp',{path:pathJoin(root,'public','images','bunkers','bunker-cards-atlas.webp'),type:'image/webp',immutable:true});
binaryAssets.set('/images/ui/bunker-entrance-poster.webp',{path:pathJoin(root,'public','images','ui','bunker-entrance-poster.webp'),type:'image/webp'});
binaryAssets.set(landscapeImage,{path:pathJoin(root,'public',landscapeImage),type:'image/webp',immutable:true});
// Four responsive still-image endings. Only explicitly listed files may be served.
for(const suffix of ['', '-mobile'])for(const kind of ['survived','out']){
 const url=`/images/endings/ending-${kind}${suffix}.png`;
 binaryAssets.set(url,{path:pathJoin(root,'public',url),type:'image/png'});
}
for(const name of ['ending-survived','ending-out','ending-survived-mobile','ending-out-mobile'])binaryAssets.set(`/images/endings/${name}.webp`,{path:pathJoin(root,'public','images','endings',`${name}.webp`),type:'image/webp'});
for(const [url,type] of [['/images/ui/bunker-landscape.png','image/png'],['/fonts/RubikMonoOne-Regular.ttf','font/ttf'],['/videos/bunker-entrance.mp4','video/mp4'],['/videos/ending-out-mobile.mp4','video/mp4'],['/videos/ending-survived-mobile.mp4','video/mp4'],['/images/ui/ending-out-mobile.webp','image/webp'],['/images/ui/ending-survived-mobile.webp','image/webp'],['/videos/ending-out.mp4','video/mp4'],['/videos/ending-survived.mp4','video/mp4'],['/images/ui/ending-out.webp','image/webp'],['/images/ui/ending-survived.webp','image/webp']])binaryAssets.set(url,{path:pathJoin(root,'public',url),type});
export const server=http.createServer(async(req,res)=>{
 res.setHeader('X-Content-Type-Options','nosniff');
 res.setHeader('X-Server-Time',String(Date.now())); res.setHeader('Cache-Control','no-store');
 res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
 const send=(status,obj)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify(obj));};
 try {
  const url=new URL(req.url,'http://localhost');
  if((req.method==='GET'||req.method==='HEAD') && binaryAssets.has(url.pathname)) {
   const {path,type,immutable}=binaryAssets.get(url.pathname);
   if(!existsSync(path)) return send(404,{error:'Файл оформления не найден.'});
   const stat=statSync(path), etag=`"${stat.size.toString(16)}-${Math.trunc(stat.mtimeMs).toString(16)}"`;
   res.setHeader('Cache-Control',immutable?'public, max-age=31536000, immutable':'public, max-age=0, must-revalidate');res.setHeader('ETag',etag);
   if(type==='video/mp4')res.setHeader('Accept-Ranges','bytes');
   if(req.headers['if-none-match']===etag){res.writeHead(304);return res.end();}
   if(type==='video/mp4'&&req.method==='GET'&&req.headers.range&&(!req.headers['if-range']||req.headers['if-range']===etag)){
    const match=/^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
    let start=0,end=stat.size-1;
    if(match&&(match[1]||match[2])){
     if(match[1]){start=Number(match[1]);if(match[2])end=Math.min(Number(match[2]),end);}
     else start=Math.max(0,stat.size-Number(match[2]));
    }else start=NaN;
    if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start>end||start>=stat.size){res.writeHead(416,{'Content-Range':`bytes */${stat.size}`});return res.end();}
    res.writeHead(206,{'Content-Type':type,'Content-Length':end-start+1,'Content-Range':`bytes ${start}-${end}/${stat.size}`});
    const stream=createReadStream(path,{start,end});res.on('close',()=>stream.destroy());stream.on('error',()=>res.destroy()).pipe(res);return;
   }
   res.writeHead(200,{'Content-Type':type,'Content-Length':stat.size});
   if(req.method==='HEAD')return res.end();
   const stream=createReadStream(path);res.on('close',()=>stream.destroy());stream.on('error',()=>res.destroy()).pipe(res);return;
  }
  if(req.method==='GET' && assets[url.pathname]) {const [f,t]=assets[url.pathname];res.writeHead(200,{'Content-Type':t});return res.end(readFileSync(pathJoin(root,'public',f)));}
  if(req.method==='GET' && url.pathname==='/api/local-link') {
   const ip=getLocalIpv4();
   return send(200,{localOrigin:ip?`http://${ip}:${server.address().port}`:null,mdnsOrigin:process.env.BUNKER_MDNS==='1'?'http://bunker.local:'+server.address().port:null});
  }
  if(req.method==='GET' && url.pathname==='/health') return send(200,{ok:true,uiVersion:'20261113-timer-v7'});
  if(!url.pathname.startsWith('/api/')) return send(404,{error:'Не найдено.'});
  if(req.method==='POST') {
   rate(req);
   if(req.headers.origin && new URL(req.headers.origin).host!==req.headers.host) return send(403,{error:'Недопустимый источник запроса.'});
  }
  if(req.method==='POST' && url.pathname==='/api/rooms') {
   if(cleanupRooms())save();
   if(rooms.size>=500)return send(503,{error:'Временно достигнут лимит комнат. Попробуйте позже.'});
   const b=await body(req), p=player(b.name); let code;
   do {code=String(randomInt(100000,1000000));} while(rooms.has(code));
   const room=createRoom(code,p);room.lastActivityAt=Date.now();rooms.set(code,room);save();return send(201,{code,token:p.token,recoveryCode:p.recoveryCode});
  }
  const match=url.pathname.match(/^\/api\/rooms\/(\d{6})(?:\/(join|action|special|recover|ai-chat))?$/);
  if(!match) return send(404,{error:'Не найдено.'});
  const room=rooms.get(match[1]);if(!room) return send(404,{error:'Комната не найдена. Проверьте код.'});
  if(req.method==='POST' && match[2]==='join') {
   const b=await body(req),p=player(b.name);join(room,p);room.lastActivityAt=Date.now();save();
   return send(201,{code:room.code,token:p.token,recoveryCode:p.recoveryCode});
  }
  if(req.method==='POST' && match[2]==='recover'){
   const b=await body(req);
   const name=String(b.name??'').trim().toLowerCase(),recoveryCode=String(b.recoveryCode??'').trim().toLowerCase();
   const found=room.players.find(p=>!p.bot&&p.name.toLowerCase()===name&&p.recoveryCode===recoveryCode);
   if(!found || !/^[0-9a-f]{24}$/.test(recoveryCode))return send(403,{error:'Неверное имя или резервный код восстановления.'});
   found.token=randomBytes(18).toString('hex');found.lastSeen=Date.now();room.lastActivityAt=Date.now();save();
   return send(200,{code:room.code,token:found.token,recoveryCode:found.recoveryCode});
  }
  const token=req.headers.authorization?.replace(/^Bearer /,''); const me=room.players.find(p=>p.token===token);
  if(!me) return send(401,{error:'Сессия не найдена. Используйте резервный код для восстановления роли.'});
  const now=Date.now();
  // Save heartbeats periodically, but not on every 1.5-second client poll.
  let changed=false;
  if(!me.recoveryCode){me.recoveryCode=randomBytes(12).toString('hex');changed=true;}
  // Presence heartbeats are ephemeral. Disk fsync on every client heartbeat
  // blocks the event loop for all players, particularly in larger rooms.
  if(!me.lastSeen || now-me.lastSeen>=15000)me.lastSeen=now;
  if(advanceRoom(room,now))changed=true;
  if(changed)save();
  if(req.method==='GET' && !match[2]) {
   const snapshot=JSON.stringify(view(room,me));
   // This validator is computed from this player's filtered, private view.
   // Never share ETags across player sessions or cache private responses.
   const etag='"'+createHash('sha256').update(snapshot).digest('hex')+'"';
   res.setHeader('ETag',etag);
   if(req.headers['if-none-match']===etag){res.writeHead(304);return res.end();}
   res.writeHead(200,{'Content-Type':'application/json; charset=utf-8'});
   return res.end(snapshot);
  }
  if(req.method==='GET' && match[2]==='special') return send(200,specialOptions(room,me));
  if(req.method==='POST' && match[2]==='ai-chat') {
   if(!room.aiMode||!room.testMode)return send(403,{error:'ИИ-боты доступны только в экспериментальной тестовой игре.'});
   if(me.bot||!['turn','tie_discussion','vote'].includes(room.phase))
    return send(403,{error:'Сейчас обсуждение с ИИ недоступно.'});
   if(activeAiChats.has(room.code))return send(429,{error:'ИИ-бот уже отвечает. Подождите предыдущий ответ.'});
   if((room.aiRequestCount||0)>=PUBLIC_AI_LIMIT)return send(429,{error:'Достигнут лимит 30 обращений к ИИ за партию. Обычные боты продолжают играть.'});
   if(Date.now()-(room.aiLastCallAt||0)<2500)return send(429,{error:'Подождите несколько секунд перед следующим обращением к ИИ.'});
   const payload=await body(req);
   const message=String(payload.message??'').trim().slice(0,240);
   const bot=room.players.find(p=>p.id===payload.botId&&p.bot&&p.alive)
    ||room.players.find(p=>p.id===room.turn&&p.bot&&p.alive)
    ||room.players.find(p=>p.bot&&p.alive);
   if(!bot)return send(400,{error:'В бункере не осталось ИИ-ботов.'});
   if(!message && (room.turn!==bot.id||room.phase!=='turn'))
    return send(400,{error:'Для обращения к боту напишите сообщение.'});
   if(!message && room.aiChat?.some(x=>x.botId===bot.id&&x.round===room.round&&x.turn===room.turn&&x.auto))
    return send(400,{error:'Этот бот уже выступал в текущем ходе.'});
   if(activeAiChats.has(room.code))return send(429,{error:'ИИ-бот уже отвечает. Подождите предыдущий ответ.'});
   if((room.aiRequestCount||0)>=PUBLIC_AI_LIMIT)return send(429,{error:'Достигнут лимит 30 обращений к ИИ за партию. Обычные боты продолжают играть.'});
   activeAiChats.add(room.code);
   const oldGame=room.gameNumber,oldRound=room.round;
   room.aiRequestCount=(room.aiRequestCount||0)+1;
   room.aiLastCallAt=Date.now();
   save();
   try{
    let result=null;
    const confirmedVoteAnswer=message?(explainFixedGameRule(room,message)||explainPrivateBallotBoundary(room,bot,message,me)||(!/(?:кого|кто).{0,30}(?:исключ|выгна)/i.test(message)||/(?:голосовал|в прошлом|раньше|тогда)/i.test(message)?explainOwnBotVote(room,bot,message):null)||answerBunkerFacts(room,message)):null;
    const strategic=!confirmedVoteAnswer&&strategicDiscussion(room,bot,message,me);
    if(confirmedVoteAnswer){
     result={reply:confirmedVoteAnswer,voteForId:null,source:'rules'};
    }else if(strategic&&isStrategicMessage(message)){
     result={...strategic,source:'rules'};
    }else if(gigaChat.enabled){
     try{
      const raw=await gigaChat.generate(buildBotPrompt(room,bot,message));
      result=parseBotReply(raw,room,bot);
   if(result&&(!validateBotClaim(result.reply,room)||isRepetitiveBotReply(room,bot,result.reply)))result=null;
     }catch(error){
      // Report only classified errors, never credentials or raw API responses.
      room.aiProviderStatus=safeAiError(error);
      console.warn('GigaChat chat:',room.aiProviderStatus);
     }
    }
    if(room.gameNumber!==oldGame || room.round!==oldRound || !room.aiMode || room.phase==='finished')
     return send(409,{error:'Игровая ситуация изменилась. Попробуйте ещё раз.'});
    if(result?.source!=='rules'&&result&&bot.alive){
     const current=strategicDiscussion(room,bot,message,me);
     if(current?.position?.fingerprint!==strategic?.position?.fingerprint)result=null;
    }
    if(!bot.alive)return send(409,{error:'Бот выбыл из игры. Выберите другого участника.'});
    if(result&&result.source!=='rules'&&gigaChat.enabled)delete room.aiProviderStatus;
    else if(!gigaChat.enabled&&!confirmedVoteAnswer)room.aiProviderStatus='GIGACHAT_AUTH_KEY не найден в окружении Render.';
    if(!result&&strategic)result={...strategic,source:'rules'};
    rememberSurvivalPosition(room,bot,result);
    const answer=result?.reply||aiFallback(bot,room);
    room.aiChat??=[];
    if(message)room.aiChat.push({name:me.name,text:message.slice(0,240),round:room.round,source:'player'});
    room.aiChat.push({name:bot.name,text:answer,bot:true,botId:bot.id,
     round:room.round,turn:room.turn,auto:!message,source:result?(result.source==='rules'?'rules':'ai'):'fallback'});
    // Retain the whole chat for this game. The AI prompt separately reads only recent messages.

    room.lastActivityAt=Date.now();room.updated=Date.now();save();
    return send(200,view(room,me));
   }finally{activeAiChats.delete(room.code);}
  }
  if(req.method==='POST' && match[2]==='action') {
   const b=await body(req);act(room,me,b.action,b.value);
   me.lastSeen=Date.now();room.lastActivityAt=Date.now();save();
   return send(200,view(room,me));
  }
  return send(405,{error:'Метод не поддерживается.'});
 } catch(e) {send(400,{error:e instanceof SyntaxError ? 'Некорректный запрос.' : e.message});}
});
server.listen(Number(process.env.PORT || 3000),process.env.HOST || '0.0.0.0',()=>{
 console.log(`Bunker listening on port ${server.address().port}`);
 if(process.env.BUNKER_MDNS==='1')startLocalMdns();
});
