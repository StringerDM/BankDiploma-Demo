import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseAmount, money, MAX_MONEY } from '../src/money.ts';
test('exact minor units without rounding', () => {
  assert.equal(parseAmount('250,01'),25001);
  assert.equal(parseAmount('0.01'),1);
  assert.equal(parseAmount('90000000000000'),MAX_MONEY);
  assert.equal(money(MAX_MONEY-1).replaceAll('\u00a0',' '),'89 999 999 999 999,99 ₽');
});
test('reject malformed, fractional, negative and unsafe amounts', () => {
  for (const input of ['0','-1','1.001','1e3','1,234.00','1 000','Infinity','', '90000000000000.01']) assert.throws(()=>parseAmount(input));
});
