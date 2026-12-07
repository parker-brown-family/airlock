import { test } from 'node:test'
import assert from 'node:assert/strict'
import { total, isoDay, dueDate } from '../src/invoice.js'

test('total adds quantity times unit price', () => {
  assert.equal(total([{ qty: 2, unitCents: 1250 }, { qty: 1, unitCents: 99 }]), 2599)
})

test('an empty invoice totals zero', () => {
  assert.equal(total([]), 0)
})

test('due date is thirty days after issue', () => {
  assert.equal(dueDate(new Date(Date.UTC(2026, 11, 7))).toISOString(), '2027-01-06T00:00:00.000Z')
})

test('isoDay writes the calendar date', () => {
  assert.equal(isoDay(new Date(Date.UTC(2026, 11, 7))), '2026-12-07')
})
