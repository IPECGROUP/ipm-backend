import test from 'node:test';
import assert from 'node:assert/strict';
import { calculatePettyCashBalances } from './pettyCashCalculation.mjs';

test('report lifecycle keeps balances disjoint', () => {
  for (const [registeredAmount, approvedAmount, unregistered, unsettled] of [
    [0, 0, '3000000', '0'], // received or draft
    [1000000, 0, '2000000', '1000000'],
    [1000000, 1000000, '2000000', '0'],
    [3000000, 1000000, '0', '2000000'],
    [3000000, 3000000, '0', '0'],
  ]) {
    const result = calculatePettyCashBalances({ receivedAmount: 3000000, registeredAmount, approvedAmount });
    assert.equal(result.unregisteredBalance, unregistered);
    assert.equal(result.unsettledBalance, unsettled);
    assert.equal(BigInt(result.totalOutstandingBalance), BigInt(unregistered) + BigInt(unsettled));
  }
});

test('Rastegar totals and negative differences remain visible', () => {
  const result = calculatePettyCashBalances({ receivedAmount: '5464168339', registeredAmount: '5429013374', approvedAmount: '5429013374' });
  assert.equal(result.unregisteredBalance, '35154965');
  assert.equal(result.unsettledBalance, '0');
  assert.equal(result.totalOutstandingBalance, '35154965');
  assert.equal(calculatePettyCashBalances({ receivedAmount: 100, registeredAmount: 140, approvedAmount: 120 }).unregisteredBalance, '-40');
});
