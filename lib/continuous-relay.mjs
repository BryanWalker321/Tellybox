import {acquireVideoFrame,takeVideoFrame,writeVideoFrame} from './video-frame-pool.mjs';
import {spawn} from 'node:child_process';
import {mkdtemp,readFile} from 'node:fs/promises';
import path from 'node:path';
import {availableParallelism,tmpdir} from 'node:os';
import {RelayManager,presentationFilter} from './relay.mjs';
import {scheduleAt,programmesAt} from './schedule.mjs';
import {providerOf} from './providers.mjs';
import {canPlayWholeClip,clipPlaybackSeconds} from '../public/interval-playback.mjs';
const FRAME=720*576*3/2,AUDIO=48000*2*2/25;
const black=Buffer.concat([Buffer.alloc(720*576,16),Buffer.alloc(720*576/2,128)]);
const silence=Buffer.alloc(AUDIO);
const clipKey=programme=>programme.url+'|'+(programme.sourceOffset||0);
const finalCountdownMs=5000;
const coldTuneHoldMs=4000;
const countdownFrameRate=10;
const standardSourceBuffer={startup:12,refill:50,queue:100,blockedAudio:250};
const networkSourceBuffer={startup:45,refill:95,queue:160,blockedAudio:400};
const heavySourceBuffer={startup:72,refill:145,queue:240,blockedAudio:600};
const heavyDecoderThreads=String(Math.max(2,Math.min(8,availableParallelism()-1)));
const mediaFaultDetails=/\b(?:HTTP (?:error )?(?:404|410)|Server returned (?:404|410)|Invalid data found when processing input|moov atom not found|Stream map .+ matches no streams)\b/i;
function confirmedMediaFault(error){
 return ['ENOENT','ENOTDIR','geo_restricted'].includes(error?.code)||mediaFaultDetails.test(error?.stderr||'');
}
const nextProgrammeAfter=(channel,epoch,after)=>programmesAt(channel,epoch,after,2).find(entry=>entry.start>after);
export function channelPlayoutSignature(channel){return JSON.stringify([channel.programmes,channel.schedule,channel.playout,channel.stationBrand,channel.offAirTitle,channel.offAirImage]);}
class Bytes {
 constructor(){this.parts=[];this.length=0;this.offset=0;}
 push(b){this.parts.push(b);this.length+=b.length;}
 take(n){if(this.length<n)return null;const out=Buffer.allocUnsafe(n);let at=0;while(at<n){const b=this.parts[0],count=Math.min(n-at,b.length-this.offset);b.copy(out,at,this.offset,this.offset+count);at+=count;this.offset+=count;if(this.offset===b.length){this.parts.shift();this.offset=0;}}this.length-=n;return out;}
}
// Raw, fixed-format frames cross source boundaries; the H.264/AAC encoder,
// MPEG-TS muxer, timestamps and HLS playlist never restart at those boundaries.
export class ContinuousRelay extends RelayManager {
 activate(state,source,now){
  const p=source.entry.programme;
  if(!source.sentFrames&&p.isInterstitial&&!p.isPresentation&&!p.isTestCard){
   if(state.finalCountdownDeadline===source.deadline||!canPlayWholeClip(source.playbackDuration,source.deadline,now)){
    this.failedSource(state,source,'interval-no-longer-fits-or-already-aired');
    source.child?.kill();
    return false;
   }
  }
  state.active=source;
  return true;
 }
 async ensure(channel,epoch,holdingImage,tuningImage,countdown){
  let state=this.states.get(channel.id);
  if(!state){state={channel,epoch,holdingImage,tuningImage,countdown,lastAccess:Date.now(),stopped:false,error:'',transitions:0,hlsStartNumber:Math.floor(Date.now()/1000),sources:new Map(),lastFrame:black};this.states.set(channel.id,state);state.ready=(async()=>{state.dir=await mkdtemp(path.join(tmpdir(),'tellybox-hls-'));if(!state.stopped)await this.launch(state);})();}
  else {
   const changed=state.channel.status!==channel.status||state.epoch!==epoch||(state.channel!==channel&&channelPlayoutSignature(state.channel)!==channelPlayoutSignature(channel));
   if(changed){
    // Updating the advert/filler pool must not interrupt an unchanged programme.
    const mainSignature=c=>JSON.stringify([c.programmes,c.playout,{...c.schedule,breaks:undefined}]);
    const poolsOnly=state.channel.status===channel.status&&state.epoch===epoch&&mainSignature(state.channel)===mainSignature(channel);
    const desired=state.active?.entry?.programme&&!state.active.entry.programme.isInterstitial?scheduleAt(channel,epoch,Date.now(),1)[0]:null;
    const samePlaying=desired&&state.active.entry.programme.id===desired.programme.id&&state.active.entry.programme.url===desired.programme.url&&Math.abs(state.active.entry.start-desired.start)<1&&Math.abs(state.active.entry.end-desired.end)<1;
    if(poolsOnly||samePlaying){
     const allowed=new Set((channel.schedule?.breaks||[]).map(p=>p.url));
     for(const source of [...state.sources.values()])if((samePlaying&&source!==state.active)||(source.entry.programme.isInterstitial&&(source!==state.active||!allowed.has(source.entry.programme.url)))){if(source===state.active){state.active=null;state.slot=null;}this.discard(state,source);}
     if(samePlaying)state.slot=desired;state.nextPrepareCheck=0;
    }else{for(const source of [...state.sources.values()])this.discard(state,source);state.active=null;state.slot=null;}
   }
   state.channel=channel;state.epoch=epoch;state.holdingImage=holdingImage;state.tuningImage=tuningImage;state.countdown=countdown;
  }
  state.lastAccess=Date.now();await state.ready;return state;
 }
 async launch(state){
  const args=['-hide_banner','-loglevel','warning','-nostdin','-y','-filter_threads','1','-probesize','32','-analyzeduration','1','-f','rawvideo','-pixel_format','yuv420p','-video_size','720x576','-framerate','25','-i','pipe:3','-probesize','32','-analyzeduration','1','-f','s16le','-ar','48000','-ac','2','-i','pipe:4','-map','0:v:0','-map','1:a:0','-vf','setsar=16/15','-c:v','libx264','-preset','veryfast','-threads','2','-pix_fmt','yuv420p','-profile:v','main','-bf','0','-level:v','3.1','-b:v','1400k','-maxrate','1800k','-bufsize','2800k','-g','50','-keyint_min','50','-sc_threshold','0','-c:a','aac','-b:a','128k','-ar','48000','-ac','2','-f','hls','-hls_time','2','-hls_list_size','12','-hls_delete_threshold','30','-hls_flags','delete_segments+omit_endlist+program_date_time+independent_segments+temp_file','-start_number',String(state.hlsStartNumber),'-hls_segment_filename',path.join(state.dir,'segment%d.ts'),path.join(state.dir,'index.m3u8')];
  const encoder=spawn(this.ffmpeg,args,{windowsHide:true,stdio:['ignore','ignore','pipe','pipe','pipe']});state.child=encoder;state.encoderStarts=1;state.outputFrames=0;state.fallbackFrames=0;state.sourceFrameCounts={presentation:0,holding:0,programme:0};
  for(const stream of [encoder.stdio[3],encoder.stdio[4]])stream.on('error',()=>{});
  encoder.stderr.on('data',b=>{state.diagnostic=((state.diagnostic||'')+b).slice(-3000);});
  encoder.on('error',()=>{state.error='The continuous IPTV encoder could not start.';});
  encoder.on('close',()=>{if(!state.stopped)state.error='The continuous IPTV encoder stopped unexpectedly.';});
  state.nextFrame=Date.now();
  state.coldTuneDeadline=state.nextFrame+coldTuneHoldMs;
  state.frameTimer=setInterval(()=>this.tick(state),10);state.frameTimer.unref();this.tick(state);
 }
 key(entry){return `${entry.programme.id}:${entry.start}`;}
 tick(state){
  if(state.stopped||state.error)return;
  const now=Date.now();
  if(!state.slot||now>=state.slot.end){
   const desired=scheduleAt(state.channel,state.epoch,now,1)[0];
   const current=state.active;
   const finishing=current?.entry.programme.isInterstitial&&!current.entry.programme.isPresentation&&!current.entry.programme.isTestCard&&!current.failed&&!(current.videoEnded&&current.video.length<FRAME)&&now<current.deadline;
   // A delayed main programme may use its existing interval to finish. Never
   // displace the next programme or discard buffered closing scenes at its
   // nominal end while there is still free time before the next programme.
   const programmeTail=current&&!current.entry.programme.isInterstitial&&!current.entry.programme.isTestCard&&!current.failed&&!(current.videoEnded&&current.video.length<FRAME)&&current.sentFrames<Math.ceil((current.playbackDuration||current.entry.programme.duration)*25);
   if((finishing||programmeTail)&&desired.programme.isInterstitial){
    const deadline=programmeTail?nextProgrammeAfter(state.channel,state.epoch,now).start:current.deadline;
    state.slot={...state.slot,end:Math.min(deadline,now+200)};
   }
   else {
    if(current&&current.key!==this.key(desired))this.discard(state,current);
    state.slot=desired;state.active=null;state.transitions++;state.currentEntry={id:desired.programme.id,title:desired.programme.title,start:desired.start,end:desired.end,kind:desired.programme.isTestCard?'holding':desired.programme.isPresentation?'presentation':'programme'};state.playbackKind=state.currentEntry.kind;
   }
  }
  const key=this.key(state.slot);let source=state.sources.get(key),retryFallback;
  if(source?.failed&&!source.entry.programme.isInterstitial&&now>=source.retryAt&&!source.replacing&&!(source.fallback?.ready&&!source.fallback.failed&&!source.fallback.entry.programme.isTestCard&&!source.fallback.entry.programme.isPresentation)){retryFallback=source.fallback;source.fallback=null;if(retryFallback)retryFallback.owner=null;this.discard(state,source);source=null;}
  if(!source){this.prepare(state,state.slot).catch(()=>{});source=state.sources.get(key);if(source&&retryFallback){source.fallback=retryFallback;retryFallback.owner=source;}}
  // New and prewarmed decoders need the same pipe handling before their
  // first frame; otherwise a channel can remain stuck at initial loading.
  for(const pending of state.sources.values())this.drainSource(pending);
  if(source&&!source.ready&&!source.failed){this.checkSourceProgress(state,source,now);source=state.sources.get(key);}
  if(source?.ready&&!source.failed&&this.activate(state,source,now)){
   if(!source.sentFrames&&source.fallback){this.discard(state,source.fallback);source.fallback=null;}
  }else if(source&&!source.sentFrames&&!source.entry.programme.isInterstitial&&!source.entry.programme.isTestCard&&now>=source.entry.start+2000){
   this.holdingFallback(state,source);
  }
  if(source?.failed&&source.entry.programme.isInterstitial)this.advanceReplacement(state,source,now);
  if(source?.fallback?.ready&&!source.fallback.failed&&(source.failed||!source.ready))this.activate(state,source.fallback,now);
  if(now>=(state.nextPrepareCheck||0)){
   state.nextPrepareCheck=now+500;
   const candidates=scheduleAt(state.channel,state.epoch,state.slot.end+1,2);
   const nextProgramme=nextProgrammeAfter(state.channel,state.epoch,now);
   if(nextProgramme)candidates.push(nextProgramme);
   for(const next of candidates)if(next.start>now&&next.start-now<=120000&&!next.programme.isPresentation&&!next.programme.isTestCard&&!state.sources.has(this.key(next)))this.prepare(state,next).catch(()=>{});
   for(const s of state.sources.values())if(!s.owner&&s!==state.active&&s.fallback!==state.active&&s.entry.end<now)this.discard(state,s);
  }
  // FFmpeg may finish opening its audio input before consuming more video.
  // Allow a bounded pair of queued video frames so PCM probing can receive
  // its first full audio packet; stopping at the first drain signal deadlocks.
  if(now<state.nextFrame||state.child.stdio[3].writableLength>=FRAME*2||state.child.stdio[4].writableLength>=AUDIO*24)return;
  const s=state.active;let frame,audio;
  this.drainSource(s);
  this.checkSourceProgress(state,s,now);
  // Start an on-demand stream on its first usable picture, without seeding
  // the HLS playlist with repeated black frames while the decoder opens.
  const hasPicture=s&&(s.countdownFrame||s.video.length>=FRAME&&(s.audio.length>=AUDIO||(s.closed&&s.videoEnded)));
  if(!state.outputFrames&&!hasPicture){
   state.nextFrame=now;
   return;
  }
  // Keep short scheduling/backpressure delays as clock debt. Dropping that
  // debt permanently slows the stream and cuts programme tails at wall time.
  state.nextFrame+=40;
  if(hasPicture){const slot=acquireVideoFrame(state,FRAME);if(!slot){state.nextFrame-=40;return;}
   if(s.countdownFrame){s.countdownFrame.copy(slot.buffer);frame=slot.buffer;audio=silence;}
   else {frame=takeVideoFrame(s.video,slot.buffer);if(s.audio.length>=AUDIO)audio=s.audio.take(AUDIO);else{audio=Buffer.alloc(AUDIO);const tail=s.audio.take(s.audio.length);tail?.copy(audio);}}
   state.lastFrame=frame;
   if(s.entry.programme.isPresentation&&!s.entry.programme.isRecoveryCard&&now>=s.deadline-finalCountdownMs)state.finalCountdownDeadline=s.deadline;
   s.sentFrames++;state.sourceFrameCounts[s.entry.programme.isTestCard?'holding':s.entry.programme.isPresentation?'presentation':'programme']++;
   this.drainSource(s);
  }else {frame=state.lastFrame;audio=silence;state.fallbackFrames++;}
  writeVideoFrame(state,frame);state.child.stdio[4].write(audio);state.outputFrames++;
 }
 drainSource(s){
  if(!s?.child||s.liveCountdown)return;
  // A fuller paused pipe can block the shared decoder's other output.
  // Reopen it while its partner still has reserve, so decoding can resume
  // before the picture or sound runs dry. Keep the existing queue caps.
  const {refill,queue,blockedAudio}=s.buffer||standardSourceBuffer;
  const videoLow=s.video.length<FRAME*refill,audioLow=s.audio.length<AUDIO*refill;
  if(videoLow||(audioLow&&s.video.length<FRAME*queue))s.child.stdio[3].resume();
  if(audioLow||(videoLow&&s.audio.length<AUDIO*blockedAudio))s.child.stdio[4].resume();
 }
 checkSourceProgress(state,s,now){
  if(!s||s.failed||s.entry.programme.isTestCard||s.entry.programme.isPresentation)return;
  if(s.entry.programme.isInterstitial&&!s.sentFrames&&!s.ready&&now>=s.entry.start+2000){this.failedSource(state,s,'interval-preparation-late');s.child?.kill();return;}
  if(!s.child)return;
  if(s.video.length>=FRAME&&s.audio.length>=AUDIO){s.stalledSince=null;return;}
  s.stalledSince??=now;
  const timeout=s.sentFrames>0?5000:30000;
  if(now-s.stalledSince<timeout||now-(state.lastDecoderRecovery||0)<15000)return;
  state.lastDecoderRecovery=now;state.decoderRecoveries=(state.decoderRecoveries||0)+1;
  if(s.entry.programme.isInterstitial){this.failedSource(state,s,'source-buffer-stalled');s.child?.kill();return;}
  // Restart only this source decoder at the current programme position. The
  // channel encoder, HLS sequence and other channels continue unchanged.
  this.sourceFailed(state,s.entry,'source-buffer-stalled');
  if(providerOf(s.entry.programme.url))this.resolver.invalidate?.(s.entry.programme.url);
  const resumePosition=(s.seek||0)+s.sentFrames/25,resumeDuration=Math.max(.08,(s.playbackDuration||s.entry.programme.duration)-s.sentFrames/25);
  this.discard(state,s);state.active=null;this.prepare(state,{...state.slot,resumePosition,resumeDuration}).catch(()=>{});
 }
 async prepare(state,entry){
  const key=this.key(entry);if(state.stopped||state.sources.has(key))return;
  const s={key,entry,video:new Bytes(),audio:new Bytes(),sentFrames:0,ready:false,failed:false,deadline:entry.programme.isInterstitial?nextProgrammeAfter(state.channel,state.epoch,entry.start).start:entry.end};state.sources.set(key,s);
  try {
   const p=entry.programme,holding=p.isTestCard,presentation=p.isPresentation,interval=p.isInterstitial&&!presentation;
   s.liveCountdown=presentation&&!p.isRecoveryCard;
   const args=['-hide_banner','-loglevel','error','-nostdin','-filter_threads','1'];let video=0,audio=0,inputCount=1;let duration=(entry.end-Math.max(Date.now(),entry.start))/1000;
   if(holding||presentation){
    if(s.liveCountdown)args.push(...await this.countdownInput(state.countdown?.image,countdownFrameRate));
    else if(presentation)args.push('-re','-f','lavfi','-i','color=c=0x102c46:s=720x576:r=25');
    else {let card=this.testCard;const image=p.isTuningCard?(state.tuningImage||state.holdingImage):((state.channel.status==='offline'&&state.channel.offAirImage)||state.holdingImage);if(image&&image!=='/test-card-f.jpg'){try{card=await this.source(image);}catch{}}args.push('-re','-loop','1','-framerate','25','-i',card);}
    if(!s.liveCountdown){args.push('-f','lavfi','-i','anullsrc=channel_layout=stereo:sample_rate=48000');audio=1;inputCount=2;}
   }else if(providerOf(p.url)){
    const media=await this.resolver.resolve(p.url);s.network=true;inputCount=media.streams.length;video=media.streams.findIndex(x=>x.video);audio=media.streams.findIndex(x=>x.audio);
    if(interval){duration=clipPlaybackSeconds(p,media.duration);if(!canPlayWholeClip(duration,s.deadline,Math.max(Date.now(),entry.start)))throw Error('Whole interval no longer fits.');}
    const offset=entry.resumePosition??((interval?0:Math.max(0,(Date.now()-entry.start)/1000))+(p.sourceOffset||0));s.seek=offset;
    for(const stream of media.streams){args.push('-rw_timeout','15000000','-reconnect','1','-reconnect_streamed','1','-reconnect_on_network_error','1','-reconnect_on_http_error','429,5xx','-reconnect_delay_max','2');const headers=Object.entries(stream.headers||{}).map(([k,v])=>`${k}: ${String(v).replace(/[\r\n]/g,'')}\r\n`).join('');if(headers)args.push('-headers',headers);args.push('-threads','2','-ss',String(offset),'-i',stream.url);}
   }else {
    const url=await this.source(p.url);
    const [profile,intervalSeconds]=await Promise.all([this.mediaProfile(url),interval&&p.sourceOffset===undefined?this.intervalDuration(p,url):Promise.resolve(p.duration)]);audio=profile.hasAudio?0:-1;
    if(interval){duration=intervalSeconds;if(!canPlayWholeClip(duration,s.deadline,Math.max(Date.now(),entry.start)))throw Error('Whole interval no longer fits.');}
    s.network=/^https?:/.test(url);
    if(s.network)args.push('-rw_timeout','15000000','-reconnect','1','-reconnect_streamed','1','-reconnect_on_network_error','1','-reconnect_on_http_error','429,5xx','-reconnect_delay_max','2');
    const offset=entry.resumePosition??((interval?0:Math.max(0,(Date.now()-entry.start)/1000))+(p.sourceOffset||0));s.seek=offset;s.heavyVideo=profile.heavyVideo;
    args.push('-threads',s.heavyVideo?heavyDecoderThreads:'2');
    if(profile.skipNonReferenceFrames)args.push('-skip_frame','noref');
    args.push('-ss',String(offset),'-i',url);
   }
   if(state.stopped||s.failed||state.sources.get(key)!==s)return;
   if(audio<0){audio=inputCount;args.push('-f','lavfi','-i','anullsrc=channel_layout=stereo:sample_rate=48000');}
   const crop=p.videoCrop;const picture=crop?`crop=${crop.width}:${crop.height}:${crop.x}:${crop.y},scale=w='trunc(min(720,576*dar*15/16)/2)*2':h='trunc(min(576,720/dar*16/15)/2)*2'`:'scale=720:576:force_original_aspect_ratio=decrease:force_divisible_by=2';
   // Retain the common input timeline; resetting each track separately loses AV offsets.
   let filter=`fps=${s.liveCountdown?countdownFrameRate:25}:start_time=0,${picture},pad=720:576:(ow-iw)/2:(oh-ih)/2`;
   if(presentation)filter+=presentationFilter(s.deadline,this.presentationWebsite,p.isRecoveryCard,state.countdown?.discordInvite);
   duration=Math.max(.08,entry.resumeDuration??(interval?duration:(entry.end-Math.max(Date.now(),entry.start))/1000));
   // Paired output blocks are exactly 40 ms; never truncate the final audio block.
   duration=Math.ceil(duration*25)/25;s.playbackDuration=duration;
   args.push('-map',`${video}:v:0`,'-t',String(duration),'-vf',filter,'-an','-c:v','rawvideo','-threads','1','-pix_fmt','yuv420p','-f','rawvideo','pipe:3');
   if(!s.liveCountdown)args.push('-map',`${audio}:a:0`,'-t',String(duration),'-af','aresample=48000:async=1:first_pts=0,apad','-vn','-c:a','pcm_s16le','-ar','48000','-ac','2','-f','s16le','pipe:4');
   s.buffer=s.heavyVideo?heavySourceBuffer:s.network?networkSourceBuffer:standardSourceBuffer;
   const child=spawn(this.ffmpeg,args,{windowsHide:true,stdio:['ignore','ignore','pipe','pipe','pipe']});s.child=child;
   const update=()=>{
    const startBuffer=!holding&&!presentation&&!s.sentFrames&&!s.closed?s.buffer.startup:1;
    s.ready=s.video.length>=FRAME*startBuffer&&(s.audio.length>=AUDIO*startBuffer||(s.closed&&s.videoEnded));
   };
   child.stdio[3].on('data',b=>{
    s.video.push(b);
    if(s.liveCountdown){
     // Keep the wall-clock card running while an advert owns the output.
     // Retain only its newest complete picture and synthesize silence on air.
     while(s.video.length>=FRAME){
      s.countdownFrame??=Buffer.allocUnsafe(FRAME);
      takeVideoFrame(s.video,s.countdownFrame);
     }
     s.ready=Boolean(s.countdownFrame);
     return;
    }
    if(s.video.length>=FRAME*s.buffer.queue)child.stdio[3].pause();
    update();
   });
   if(!s.liveCountdown)child.stdio[4].on('data',b=>{s.audio.push(b);if(s.audio.length>=AUDIO*s.buffer.queue)child.stdio[4].pause();update();});
   child.stdio[3].on('end',()=>{s.videoEnded=true;});
   let decoderErrors='';
   child.stderr.on('data',chunk=>{decoderErrors=(decoderErrors+chunk).slice(-8192);});
   child.on('error',()=>{this.failedSource(state,s,'source-decoder-start');});child.on('close',code=>{s.closed=true;if(!s.liveCountdown)update();if(!state.stopped&&state.sources.get(key)===s){
    if(code)this.failedSource(state,s,'source-decode-failed',confirmedMediaFault({stderr:decoderErrors}));
    else if(!s.sentFrames&&!s.countdownFrame&&s.video.length<FRAME)this.failedSource(state,s,'source-no-picture');
   }});
  } catch(error){if(state.sources.get(key)===s&&!state.stopped)this.failedSource(state,s,error.code==='geo_restricted'?'provider-geo-restricted':'source-preparation-failed',confirmedMediaFault(error));}
 }
 failedSource(state,s,reason,mediaFault=false){
  if(s.failed||state.stopped)return;if(providerOf(s.entry.programme.url))this.resolver.invalidate?.(s.entry.programme.url);s.failed=true;s.mediaFault=mediaFault;s.retryAt=Date.now()+this.sourceRetryMs;this.sourceFailed(state,s.entry,reason);
  if(s.entry.programme.isTestCard||s.entry.programme.isPresentation||s.entry.programme.isReplacementAdvert)return;
  if(s.entry.programme.isInterstitial){
   if(Date.now()>=s.entry.start)this.advanceReplacement(state,s,Date.now());
   return;
  }
  this.holdingFallback(state,s);
 }
 async replaceFailedAdvert(state,s){
  if(s.replacing||state.stopped||state.finalCountdownDeadline===s.deadline)return;s.replacing=true;
  s.rejectedUrls??=new Set([clipKey(s.entry.programme)]);state.replacementHistory??=[];
  const schedule=state.channel.schedule||{};
  const playing=s.fallback&&!s.fallback.entry.programme.isTestCard&&!s.fallback.entry.programme.isPresentation?s.fallback:null;
  const canUse=(p,start)=>{
   const key=clipKey(p);
   return ['advert','filler','ident','continuity'].includes(p.kind)&&
    !p.playbackDisabled&&(schedule.useStationPool||!p.stationBrand||p.stationBrand.toLowerCase()===String(state.channel.stationBrand||'').toLowerCase())&&
    !s.rejectedUrls.has(key)&&
    canPlayWholeClip(p.duration,s.deadline,start,schedule.transitionReserveSeconds??5);
  };
  const remaining=playing?Math.max(0,(playing.playbackDuration||playing.entry.programme.duration)-playing.sentFrames/25):0;
  const startAt=Math.max(Date.now(),s.entry.start)+remaining*1000;
  const pool=[...new Map([...(schedule.breaks||[]),...(state.channel.sharedIntervals||[])].map(clip=>[clipKey(clip),clip])).values()];
  const candidates=pool.filter(p=>canUse(p,startAt));
  if(schedule.shuffleBreaks!==false)candidates.sort((a,b)=>Number(Boolean(providerOf(a.url)))-Number(Boolean(providerOf(b.url)))||state.replacementHistory.lastIndexOf(a.url)-state.replacementHistory.lastIndexOf(b.url)||a.duration-b.duration);
  candidates.length=Math.min(3,candidates.length);
  if(!candidates.length){s.replacing=false;s.nextReplacementCheck=Date.now()+2000;if(!playing)this.holdingFallback(state,s);return;}
  const replacements=[];let retry=false;
  try{
   const winner=await Promise.any(candidates.map(async(p,index)=>{
    const start=startAt,entry={...s.entry,start,end:start+p.duration*1000,programme:{...p,id:p.id+'-replacement-'+index,isInterstitial:true,isReplacementAdvert:true}};
    const key=this.key(entry);replacements.push(key);
    // Preparation is speculative; a failed candidate must not display a card.
    const pending=this.prepare(state,entry);pending.catch(()=>{});const prepared=state.sources.get(key);if(prepared)prepared.owner=s;const until=Date.now()+45000;
    while(!state.stopped&&state.sources.get(s.key)===s&&Date.now()<until){const source=state.sources.get(key);if(source?.ready&&!source.failed)return source;if(source?.failed){s.rejectedUrls.add(clipKey(p));throw Error('Replacement advert unavailable');}await new Promise(r=>setTimeout(r,40));}
    s.rejectedUrls.add(clipKey(p));throw Error('Replacement advert warm-up timed out');
   }));
   if(state.stopped||state.sources.get(s.key)!==s||state.finalCountdownDeadline===s.deadline){this.discard(state,winner);return;}
   if(playing&&s.fallback===playing)s.nextFallback=winner;else {if(s.fallback)this.discard(state,s.fallback);s.fallback=winner;}
   state.replacementHistory.push(winner.entry.programme.url);state.replacementHistory=state.replacementHistory.slice(-20);
  }catch{
   if(!state.stopped&&state.sources.get(s.key)===s){
    retry=pool.some(p=>canUse(p,Math.max(Date.now(),s.entry.start)+remaining*1000));
    if(!retry&&!playing)this.holdingFallback(state,s);
   }
  }
  finally{s.replacing=false;s.nextReplacementCheck=Date.now()+500;for(const key of replacements){const source=state.sources.get(key);if(source&&source!==s.fallback&&source!==s.nextFallback)this.discard(state,source);}}
  if(retry)await this.replaceFailedAdvert(state,s);
 }
 advanceReplacement(state,s,now){
  const current=s.fallback;
  if(!current||current.entry.programme.isPresentation){
   this.holdingFallback(state,s);
   if(!s.replacing&&now>=(s.nextReplacementCheck||0))this.replaceFailedAdvert(state,s).catch(()=>{});
   return;
  }
  if(s.nextFallback?.failed){s.rejectedUrls.add(clipKey(s.nextFallback.entry.programme));this.discard(state,s.nextFallback);s.nextFallback=null;}
  const ended=current.failed||(current.videoEnded&&current.video.length<FRAME);
  if(ended){
   this.discard(state,current);
   s.fallback=s.nextFallback?.ready&&!s.nextFallback.failed?s.nextFallback:null;
   if(s.fallback)s.nextFallback=null;
   else {
    if(s.nextFallback){this.discard(state,s.nextFallback);s.nextFallback=null;}
    this.holdingFallback(state,s);
    return;
   }
  }
  const active=s.fallback;
  const remaining=Math.max(0,(active.playbackDuration||active.entry.programme.duration)-active.sentFrames/25);
  // Allow slow remote sources to probe and decode before the current advert ends.
  if(!s.nextFallback&&!s.replacing&&now>=(s.nextReplacementCheck||0)&&remaining<=12&&now+remaining*1000<s.entry.end)this.replaceFailedAdvert(state,s).catch(()=>{});
 }
 holdingFallback(state,s){
  if(state.stopped||state.sources.get(s.key)!==s)return;
  if(s.entry.programme.isPresentation)return;
  const interval=s.entry.programme.isInterstitial;
  const recovery=!interval&&s.mediaFault===true;
  const tuning=!interval&&!recovery;
  if(tuning&&!state.outputFrames&&Date.now()<state.coldTuneDeadline)return;
  if(s.fallback){
   if(!recovery||!s.fallback.entry.programme.isTestCard)return;
   if(state.active===s.fallback)state.active=null;
   this.discard(state,s.fallback);
  }
  const end=Math.max(s.entry.end,s.deadline);
  const p={id:s.entry.programme.id+(tuning?'-tuning-card':'-recovery-countdown'),title:tuning?'Tuning in':recovery?'Source temporarily unavailable':'Coming up next',duration:Math.max(1,(end-Date.now())/1000),isInterstitial:true,isTestCard:tuning,isTuningCard:tuning,isPresentation:!tuning,isRecoveryCard:recovery};
  const entry={...s.entry,end,programme:p};this.prepare(state,entry).catch(()=>{});s.fallback=state.sources.get(this.key(entry));if(s.fallback)s.fallback.owner=s;
 }
 discard(state,s){state.sources.delete(s.key);for(const child of state.sources.values())if(child.owner===s)this.discard(state,child);s.child?.stdio[3].destroy();s.child?.stdio[4].destroy();s.child?.kill();if(s.child){const timer=setTimeout(()=>{if(s.child.exitCode===null&&s.child.signalCode===null)s.child.kill('SIGKILL');},1000);timer.unref();}}
 async stop(id){const state=this.states.get(id);if(state){state.stopped=true;clearInterval(state.frameTimer);for(const s of state.sources.values())this.discard(state,s);state.child?.stdio[3].destroy();state.child?.stdio[4].destroy();if(state.child){const child=state.child;const timer=setTimeout(()=>{if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');},1000);timer.unref();}}await super.stop(id);}
}
