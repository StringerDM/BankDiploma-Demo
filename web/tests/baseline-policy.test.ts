import test from 'node:test';
import assert from 'node:assert/strict';
import {protectsObservations} from '../e2e/baseline-policy.mjs';
const main={baselineExists:true,mainDirectory:'deployment/.local',localDirectory:'deployment/.local',mainOrigin:'https://localhost:8448',baseURL:'https://localhost:8448/'};
test('prepared default data are protected even when the URL is changed',()=>assert.equal(protectsObservations({...main,baseURL:'https://localhost:9448'}),true));
test('changing only local credentials cannot bypass protection of the main origin',()=>assert.equal(protectsObservations({...main,localDirectory:'tmp/isolated/.local'}),true));
test('separate origin and separate local data do not match the protected browser target',()=>assert.equal(protectsObservations({...main,localDirectory:'tmp/isolated/.local',baseURL:'https://localhost:9448'}),false));
test('absent baseline permits a fresh stand; missing origin with a baseline fails closed',()=>{
  assert.equal(protectsObservations({...main,baselineExists:false}),false);
  assert.equal(protectsObservations({...main,localDirectory:'tmp/isolated/.local',mainOrigin:undefined}),true);
});
