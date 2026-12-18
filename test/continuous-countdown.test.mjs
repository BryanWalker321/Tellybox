import test from 'node:test';import assert from 'node:assert/strict';import {spawnSync} from 'node:child_process';import {createServer} from 'node:http';import {once} from 'node:events';import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';import path from 'node:path';import os from 'node:os';import {ContinuousRelay} from '../lib/continuous-relay.mjs';
import {countdownText,presentationFilter} from '../lib/relay.mjs';
import {scheduleAt} from '../lib/schedule.mjs';
const ffmpeg=process.env.FFMPEG_PATH||'ffmpeg';const available=spawnSync(ffmpeg,['-version'],{stdio:'ignore',windowsHide:true}).status===0;
test('a 24-second countdown warms a slow network programme and switches to audible content without restarting the encoder',{skip:!available,timeout:60000},async()=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'tellybox-countdown-regression-'));let relay,server;const timers=new Set();
 try{
  const made=spawnSync(ffmpeg,['-v','error','-f','lavfi','-i','testsrc2=size=640x480:rate=24000/1001','-f','lavfi','-i','sine=frequency=660:sample_rate=44100','-t','12','-c:v','libx264','-preset','ultrafast','-c:a','aac','-movflags','+faststart',path.join(dir,'network.mp4')],{windowsHide:true});assert.equal(made.status,0,made.stderr.toString());const media=await readFile(path.join(dir,'network.mp4'));let requests=0,firstRequest;
  server=createServer((req,res)=>{requests++;firstRequest??=Date.now();const match=/bytes=(\d+)-(\d*)/.exec(req.headers.range||'');const start=match?Number(match[1]):0,end=match?.[2]?Math.min(Number(match[2]),media.length-1):media.length-1;const timer=setTimeout(()=>{timers.delete(timer);if(res.destroyed)return;res.writeHead(match?206:200,{'Content-Type':'video/mp4','Accept-Ranges':'bytes','Content-Length':end-start+1,...(match?{'Content-Range':`bytes ${start}-${end}/${media.length}`}:{})});res.end(media.subarray(start,end+1));},6000);timers.add(timer);});server.listen(0,'127.0.0.1');await once(server,'listening');
  relay=new ContinuousRelay({mediaRoot:dir,testCard:path.resolve('public/test-card-f.jpg')});const channel={id:'slow-countdown',programmes:[{id:'network',title:'Slow network programme',duration:8,url:`http://127.0.0.1:${server.address().port}/network.mp4`}],schedule:{breakSeconds:24,breakEvery:1,breaks:[]}};const started=Date.now(),epoch=new Date(started-8000).toISOString();let pid,audible=false;const states=new Set();const until=started+32500;
  while(Date.now()<until){const playlist=(await relay.file(channel,epoch,'index.m3u8')).toString();const state=relay.states.get(channel.id);pid??=state.child.pid;assert.equal(state.child.pid,pid);states.add(state.playbackKind);assert.ok(!playlist.includes('#EXT-X-DISCONTINUITY\n'),'Source switches must not reset the stream');if(Date.now()-started>29000&&!audible){const file=[...playlist.matchAll(/segment\d+\.ts/g)].at(-1)?.[0];if(file){const bytes=await relay.file(channel,epoch,file);const volume=spawnSync(ffmpeg,['-hide_banner','-i','pipe:0','-af','volumedetect','-vn','-f','null','-'],{input:bytes,windowsHide:true});const mean=/mean_volume:\s*(-?[\d.]+)/.exec(volume.stderr.toString());if(mean&&Number(mean[1])>-40)audible=true;}}await new Promise(r=>setTimeout(r,100));}
  const state=relay.states.get(channel.id);assert.ok(firstRequest-started<3000,'Open the next programme while the countdown is still running');assert.ok(requests>=2);assert.ok(states.has('presentation')&&states.has('programme'));assert.ok(audible,'Programme audio must be audible after the silent countdown');assert.equal(state.encoderStarts,1);assert.ok(state.outputFrames>=750);assert.ok(state.sourceFrameCounts.presentation>500,'The countdown must actually render, not be replaced by silent fallback');assert.ok(state.fallbackFrames<80,'Warm-up must avoid a long frozen-picture gap');console.log('Slow-source regression:',{requests,outputFrames:state.outputFrames,fallbackFrames:state.fallbackFrames,encoderStarts:state.encoderStarts});
 }finally{for(const t of timers)clearTimeout(t);server?.closeAllConnections();if(server)await new Promise(r=>server.close(r));await relay?.close();await rm(dir,{recursive:true,force:true});}
});


test('the first countdown frame after an advert shows the current time', { skip: !available, timeout: 35000 }, async () => {
 const dir=await mkdtemp(path.join(os.tmpdir(),'tellybox-clock-handoff-'));
 const relay=new ContinuousRelay({mediaRoot:dir,testCard:path.resolve('public/test-card-f.jpg')});
 const run=(args)=>{
  const result=spawnSync(ffmpeg,['-v','error','-nostdin','-filter_threads','1',...args],{windowsHide:true,maxBuffer:2_000_000});
  assert.equal(result.status,0,result.stderr?.toString());return result.stdout;
 };
 const clockPixels=frame=>Buffer.concat(Array.from({length:78},(_,i)=>frame.subarray((298+i)*720+185,(298+i)*720+535)));
 try {
  run(['-f','lavfi','-i','color=red:size=320x240:rate=25','-f','lavfi','-i','sine=frequency=550:sample_rate=48000','-t','8','-c:v','libx264','-threads','1','-c:a','aac',path.join(dir,'fixture.mp4')]);
  const programme={id:'feature',title:'Fixture programme',url:'/media/fixture.mp4',duration:4};
  const advert={id:'advert',title:'Fixture advert',url:'/media/fixture.mp4',duration:8,sourceOffset:0,kind:'advert'};
  const channel={id:'clock-handoff',programmes:[programme],schedule:{breakSeconds:25,breakEvery:1,maxClips:1,breaks:[advert]}};
  const epoch=new Date().toISOString();
  const countdown=scheduleAt(channel,epoch,Date.parse(epoch)+12_020,1)[0];
  assert.ok(countdown.programme.isPresentation);
  let advertFrames=0,returned;
  const tick=relay.tick.bind(relay);
  relay.tick=state=>{
   const prior=state.outputFrames;
   tick(state);
   if(state.outputFrames===prior)return;
   const active=state.active;
   if(active?.entry.programme.kind==='advert')advertFrames=active.sentFrames;
   if(advertFrames>0&&active?.key===relay.key(countdown)&&!returned){
    returned={at:Date.now(),pixels:clockPixels(state.lastFrame)};
   }
  };
  const state=await relay.ensure(channel,epoch);
  // Exercise a countdown source that has been prepared before the advert.
  await relay.prepare(state,countdown);
  const limit=Date.now()+20000;
  while(!returned&&Date.now()<limit)await new Promise(resolve=>setTimeout(resolve,25));
  assert.ok(returned,'The first countdown frame must follow the advert');
  assert.ok(advertFrames>=190,'The full scheduled advert must play');
  assert.equal(state.encoderStarts,1);
  const referenceFile=path.join(dir,'clock.txt');
  const candidates=new Set([-250,0,60].map(offset=>countdownText(countdown.end,returned.at+offset)));
  let matched=false;
  for(const text of candidates){
   await writeFile(referenceFile,text);
   const filter='fps=25:start_time=0,scale=720:576:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=720:576:(ow-iw)/2:(oh-ih)/2'+presentationFilter(referenceFile);
   const frame=run(['-i',path.resolve('public/countdown-background.png'),'-vf',filter,'-frames:v','1','-c:v','rawvideo','-threads','1','-pix_fmt','yuv420p','-f','rawvideo','pipe:1']);
   if(clockPixels(frame).equals(returned.pixels)){matched=true;break;}
  }
  assert.ok(matched,'The visible clock must match the next programme deadline on its first frame');
 } finally {
  await relay.close();
  await rm(dir,{recursive:true,force:true});
 }
});
