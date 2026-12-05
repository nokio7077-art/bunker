import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';

test('seven players poll simultaneously with private 304 responses and durable actions',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'bunker-seven-'));
 let child,base,err='';
 async function req(path,body,token,etag){
  const res=await fetch(base+path,{method:body?'POST':'GET',
   headers:{...(body?{'Content-Type':'application/json'}:{}),
    ...(token?{Authorization:'Bearer '+token}:{}),...(etag?{'If-None-Match':etag}:{})},
   body:body?JSON.stringify(body):undefined});
  return {status:res.status,etag:res.headers.get('etag'),
   data:res.status===304?null:await res.json()};
 }
 try{
  child=spawn(process.execPath,['server.js'],{cwd:new URL('..',import.meta.url),
   env:{...process.env,DATA_DIR:dir,HOST:'127.0.0.1',PORT:'0',
    SUPABASE_URL:'',SUPABASE_SECRET_KEY:''},stdio:['ignore','pipe','pipe']});
  child.stderr.on('data',x=>{err+=x;});
  let text='';
  await new Promise((resolve,reject)=>{
   const timeout=setTimeout(()=>reject(new Error('Startup timeout: '+err)),12000);
   child.once('error',e=>{clearTimeout(timeout);reject(e);});
   child.once('exit',code=>{clearTimeout(timeout);reject(new Error('Server exited '+code+': '+err));});
   child.stdout.on('data',x=>{text+=x;const match=/port (\d+)/.exec(text);
    if(match){clearTimeout(timeout);base='http://127.0.0.1:'+match[1];resolve();}});
  });
  const host=(await req('/api/rooms',{name:'Ведущий'})).data;
  const path='/api/rooms/'+host.code;
  const players=[host];
  for(let i=2;i<=7;i++)players.push((await req(path+'/join',{name:'Игрок '+i})).data);
  const first=await Promise.all(players.map(p=>req(path,undefined,p.token)));
  assert.ok(first.every(x=>x.status===200&&x.data.players.length===7&&x.etag));
  const unchanged=await Promise.all(players.map((p,i)=>req(path,undefined,p.token,first[i].etag)));
  assert.ok(unchanged.every(x=>x.status===304&&x.data===null));
  // A validator from another participant must never grant access to their view.
  const alien=await req(path,undefined,players[1].token,first[0].etag);
  assert.equal(alien.status,200);
  assert.equal(alien.data.me,first[1].data.me);
  // No local snapshot should be rewritten for presence-only GETs.
  const before=await readFile(join(dir,'rooms.json'),'utf8');
  await Promise.all(Array.from({length:4},()=>Promise.all(players.map((p,i)=>req(path,undefined,p.token,first[i].etag)))));
  const after=await readFile(join(dir,'rooms.json'),'utf8');
  assert.equal(after,before);
  const started=await req(path+'/action',{action:'start'},host.token);
  assert.equal(started.status,200);
  const changed=await Promise.all(players.map((p,i)=>req(path,undefined,p.token,first[i].etag)));
  assert.ok(changed.every(x=>x.status===200&&x.data.phase==='turn'));
  for(let i=0;i<changed.length;i++){
   const mine=changed[i].data.players.find(p=>p.id===changed[i].data.me);
   assert.ok(Object.keys(mine.cards).length>0);
   for(const opponent of changed[i].data.players.filter(p=>p.id!==mine.id))
    assert.deepEqual(opponent.cards,{});
  }
 }finally{
  if(child&&child.exitCode===null){const exited=once(child,'exit');child.kill();await exited;}
  await rm(dir,{recursive:true,force:true});
 }
});
