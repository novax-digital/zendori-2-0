import { describe, expect, it } from 'vitest';
import {
  ORDERABLE_PHONE_NUMBER_TYPES,
  areaCodeFromWish,
  normalizeAreaCode,
  operatorCoversAreaCode,
  orderablePhoneNumberTypeSchema,
  phoneNumberStatusSchema,
  phoneNumberTypeSchema,
} from '../src/schemas.js';

// Admin → Telefonnummern (0033): the area code typed by the admin / derived
// from the customer's wish, stored without the trunk zero.

describe('normalizeAreaCode', () => {
  it.each([
    ['0511', '511'],
    ['511', '511'],
    [' 030 ', '30'],
    ['+49 511', '511'],
    ['0049 89', '89'],
  ])('accepts %s', (raw, expected) => {
    expect(normalizeAreaCode(raw)).toBe(expected);
  });

  it('treats empty input as "no restriction"', () => {
    expect(normalizeAreaCode('')).toBeNull();
    expect(normalizeAreaCode(null)).toBeNull();
  });

  it.each(['0', '00', 'Hannover', '0511123456', '5'])('rejects %s', (raw) => {
    expect(normalizeAreaCode(raw)).toBe('invalid');
  });
});

describe('areaCodeFromWish', () => {
  it('extracts a 0-prefixed area code from free text', () => {
    expect(areaCodeFromWish('0511')).toBe('511');
    expect(areaCodeFromWish('Hannover (0511)')).toBe('511');
    expect(areaCodeFromWish('Berlin 030')).toBe('30');
  });

  it('returns null without a recognizable area code', () => {
    expect(areaCodeFromWish('Berlin')).toBeNull();
    expect(areaCodeFromWish(null)).toBeNull();
    expect(areaCodeFromWish('+49 511')).toBeNull();
  });
});

describe('phoneNumberStatusSchema', () => {
  it('knows the 0033 failed state', () => {
    expect(phoneNumberStatusSchema.parse('failed')).toBe('failed');
  });
});

describe('what a customer can order', () => {
  it('offers local and mobile numbers only — Twilio has no German national (032) numbers', () => {
    expect([...ORDERABLE_PHONE_NUMBER_TYPES]).toEqual(['local', 'mobile']);
    expect(orderablePhoneNumberTypeSchema.safeParse('national').success).toBe(false);
    // rows from before keep their type
    expect(phoneNumberTypeSchema.safeParse('national').success).toBe(true);
  });

  it('our own bundle covers Hannover (0511) and "no wish" — nothing else', () => {
    expect(operatorCoversAreaCode(null)).toBe(true);
    expect(operatorCoversAreaCode('511')).toBe(true);
    expect(operatorCoversAreaCode(normalizeAreaCode('0511') as string)).toBe(true);
    expect(operatorCoversAreaCode('30')).toBe(false);
    expect(operatorCoversAreaCode(areaCodeFromWish('Berlin (030)'))).toBe(false);
  });
});
