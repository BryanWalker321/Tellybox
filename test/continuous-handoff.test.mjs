import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {ContinuousRelay} from '../lib/continuous-relay.mjs';
import {programmesAt} from '../lib/schedule.mjs';

const ffmpegPath=process.env.FFMPEG_PATH||'ffmpeg';

async function until(check, time, message) {
 while(Date.now()<time){
  const value=check();
  if(value)return value;
  await delay(25);
 }
 assert.fail(message);
}
for(const readyEarly of [true,false]){
 test(readyEarly?'a prewarmed programme takes over at the countdown boundary':'a slow lookup shows the tuning test card and joins the programme when it is ready',{timeout:28000},async()=>{
  const dir=await mkdtemp(join(tmpdir(),'tellybox-programme-handoff-'));
  const asset=join(dir,'fixture.mp4');
  const ff=spawnSync(ffmpegPath,['-v','error','-f','lavfi','-i','testsrc2=size=160x120:rate=25','-f','lavfi','-i','sine=sample_rate=48000','-t','34','-threads','1','-c:v','libx264','-preset','ultrafast','-c:a','aac','-movflags','+faststart',asset]);
  assert.equal(ff.status,0,ff.stderr.toString());
  const bytes=await readFile(asset);
  const server=createServer((req,res)=>{
   const start=Number(/bytes=(\d+)-/.exec(req.headers.range||'')?.[1]||0);
   res.writeHead(206,{'Content-Range':`bytes ${start}-${bytes.length-1}/${bytes.length}`,'Content-Length':bytes.length-start,'Content-Type':'video/mp4'});
   res.end(bytes.subarray(start));
  });
  let unblock,requested;
  const waiting=new Promise(r=>{unblock=r;});
  const lookedUp=new Promise(r=>{requested=r;});
  const resolver={resolve:async()=>{requested();if(!readyEarly)await waiting;return {duration:34,streams:[{url:`http://127.0.0.1:${server.address().port}/fixture.mp4`,video:true,audio:true}]};}};
  const relay=new ContinuousRelay({mediaRoot:dir,testCard:resolve('public/test-card-f.jpg'),resolver});
  let tuningReads=0;
  const source=relay.source.bind(relay);
  relay.source=url=>{
   if(url==='/media/tuning.png')tuningReads++;
   return source(url);
  };
  try{
   if(!readyEarly){
    const card=spawnSync(ffmpegPath,['-v','error','-f','lavfi','-i','color=c=magenta:s=64x48','-frames:v','1','-threads','1',join(dir,'tuning.png')]);
    assert.equal(card.status,0,card.stderr.toString());
   }
   server.listen(0,'127.0.0.1');await once(server,'listening');
   const now=Date.now();
   const channel={id:'handoff',schedule:{alignMinutes:1},programmes:[
    {id:'previous',title:'Previous',duration:2,url:'/media/fixture.mp4'},
    {id:'next',title:'Next',duration:28,url:'https://vimeo.com/1234'},
   ]};
   const epoch=new Date(now-52000).toISOString();
   const start=programmesAt(channel,epoch,now,1)[0].start;
   const state=await relay.ensure(channel,epoch,undefined,readyEarly?undefined:'/media/tuning.png');
   await lookedUp;
   assert.ok(Date.now()<start,'start the lookup before airtime');
   await until(()=>state.active?.entry.programme.isPresentation,start,'show scheduled countdown before boundary');
   if(!readyEarly){
    await until(()=>state.active?.entry.programme.isTestCard,start+8000,'show the tuning test card while the lookup is pending');
    assert.ok(tuningReads>0,'decode the uploaded tuning card');
    unblock();
   }
   await until(()=>state.active?.entry.programme.id==='next'&&state.active.sentFrames>0,start+(readyEarly?450:11000),'play programme footage');
   assert.equal(state.sourceFailures||0,0);
  }finally{
   unblock();
   await relay.close();
   server.closeAllConnections();await new Promise(r=>server.close(r));
   await rm(dir,{recursive:true,force:true});
  }
 });
}
