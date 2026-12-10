import test from 'node:test';
import assert from 'node:assert/strict';
import {presentationFilter} from '../lib/relay.mjs';

test('the broadcast countdown renders its fixed wording, timer and optional Discord link',()=>{
  const card=presentationFilter('/tmp/countdown.txt');
  assert.match(card,/countdown-branding\.png/);
  assert.match(card,/Your next programme starts in/);
  assert.match(card,/textfile='\/tmp\/countdown\.txt':reload=1/);
  assert.match(card,/Adverts may show soon\.\.\.\./);
  assert.doesNotMatch(card,/discord\.gg/);
  const branded=presentationFilter('/tmp/countdown.txt','',false,'https://discord.gg/WeTsEbdcCZ');
  assert.match(branded,/discord\.gg\/WeTsEbdcCZ/);
  assert.doesNotMatch(presentationFilter('/tmp/countdown.txt','',false,"https://discord.gg/x':filter"),/discord\.gg/);
});

test('confirmed source faults retain their own retry screen',()=>{
  const recovery=presentationFilter('/tmp/countdown.txt','WWW.TELLY-BOX.UK',true);
  assert.match(recovery,/SOURCE TEMPORARILY UNAVAILABLE/);
  assert.match(recovery,/RETRYING PLAYBACK/);
  assert.match(recovery,/WWW\.TELLY-BOX\.UK/);
  assert.doesNotMatch(recovery,/Adverts may show soon/);
});
