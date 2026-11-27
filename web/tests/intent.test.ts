import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchesResult, readIntent } from '../src/intent.ts';
import type { Intent, TransferResult } from '../src/types.ts';
const intent: Intent = {version:1,subject:'alice',request:{clientKey:'11111111-1111-1111-1111-111111111111',sourceAccountId:'22222222-2222-2222-2222-222222222222',destinationAccountId:'33333333-3333-3333-3333-333333333333',amountMinor:25000},sourceLabel:'A-001',destinationLabel:'A-002',createdAt:'2026-09-27T00:00:00Z'};
test('only a matching committed result resolves intent', () => {
  const result: TransferResult={...intent.request,transferId:'44444444-4444-4444-4444-444444444444',status:'COMMITTED',currency:'RUB',recordedAt:'2026-09-27T00:00:01Z'};
  assert.equal(matchesResult(intent,result),true);
  assert.equal(matchesResult(intent,{...result,amountMinor:1}),false);
  assert.equal(matchesResult(intent,{...result,clientKey:'55555555-5555-5555-5555-555555555555'}),false);
});
test('reload retains intent and malformed or foreign data fail closed', () => {
  assert.deepEqual(readIntent({getItem:()=>JSON.stringify(intent)},'alice'),intent);
  assert.throws(()=>readIntent({getItem:()=>JSON.stringify(intent)},'bob'));
  assert.throws(()=>readIntent({getItem:()=>'{bad'},'alice'));
  assert.throws(()=>readIntent({getItem:()=>JSON.stringify({...intent,request:{...intent.request,amountMinor:-1}})},'alice'));
});
