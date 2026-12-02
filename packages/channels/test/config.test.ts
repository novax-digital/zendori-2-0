import { describe, expect, it } from 'vitest';
import {
  channelConfigSchema,
  formatPronunciations,
  parsePronunciations,
  voiceChannelConfigSchema,
} from '../src/config.js';

describe('channel config schemas', () => {
  it('parses an inbound email channel config', () => {
    const config = channelConfigSchema.parse({
      type: 'email',
      mode: 'inbound',
      address: 'strongenergy-kf-x7k2m9@in.zendori.de',
    });
    expect(config.type).toBe('email');
  });

  it('rejects an imap config without encrypted password', () => {
    expect(() =>
      channelConfigSchema.parse({
        type: 'email',
        mode: 'imap',
        imapHost: 'imap.example.com',
        imapPort: 993,
        smtpHost: 'smtp.example.com',
        smtpPort: 465,
        username: 'support@example.com',
      })
    ).toThrow();
  });

  it('rejects unknown channel types', () => {
    expect(() => channelConfigSchema.parse({ type: 'sms' })).toThrow();
  });

  it('parses a Twilio WhatsApp channel config', () => {
    const config = channelConfigSchema.parse({
      type: 'whatsapp',
      provider: 'twilio',
      sender: '+493012345678',
      accountSid: 'AC00000000000000000000000000000000',
      authTokenEncrypted: 'v1:nonce:cipher',
    });
    expect(config.type).toBe('whatsapp');
    // discriminated union → provider is narrowed
    if (config.type === 'whatsapp' && config.provider === 'twilio') {
      expect(config.connectionState).toBe('active'); // default applied
    } else {
      throw new Error('expected a twilio whatsapp config');
    }
  });

  it('parses a Meta WhatsApp channel config with the default graph version', () => {
    const config = channelConfigSchema.parse({
      type: 'whatsapp',
      provider: 'meta',
      phoneNumberId: '106540352242922',
      wabaId: '102290129340398',
      accessTokenEncrypted: 'v1:nonce:cipher',
    });
    if (config.type === 'whatsapp' && config.provider === 'meta') {
      expect(config.graphVersion).toBe('v25.0');
    } else {
      throw new Error('expected a meta whatsapp config');
    }
  });

  it('rejects a WhatsApp config without a provider', () => {
    expect(() =>
      channelConfigSchema.parse({
        type: 'whatsapp',
        sender: '+493012345678',
        accountSid: 'AC00000000000000000000000000000000',
        authTokenEncrypted: 'v1:nonce:cipher',
      })
    ).toThrow();
  });

  it('rejects a Twilio WhatsApp config missing the encrypted auth token', () => {
    expect(() =>
      channelConfigSchema.parse({
        type: 'whatsapp',
        provider: 'twilio',
        sender: '+493012345678',
        accountSid: 'AC00000000000000000000000000000000',
      })
    ).toThrow();
  });
});

describe('voice pronunciations (settings textarea)', () => {
  it('parses one "Schreibweise = Aussprache" per line, skipping empty lines', () => {
    expect(parsePronunciations('Zendori = Sendori\n\n  GmbH=Geh Em Beh Ha  \r\n')).toEqual({
      ok: true,
      list: [
        { from: 'Zendori', to: 'Sendori' },
        { from: 'GmbH', to: 'Geh Em Beh Ha' },
      ],
    });
    expect(parsePronunciations('')).toEqual({ ok: true, list: [] });
  });

  it('keeps the last pronunciation of a word listed twice (case-insensitive)', () => {
    expect(parsePronunciations('Zendori = Sendori\nZENDORI = Sen-dori')).toEqual({
      ok: true,
      list: [{ from: 'ZENDORI', to: 'Sen-dori' }],
    });
  });

  it('names the line of a problem', () => {
    expect(parsePronunciations('Zendori = Sendori\nNovax')).toEqual({
      ok: false,
      line: 2,
      reason: 'no_equals',
    });
    expect(parsePronunciations(' = Sendori')).toEqual({ ok: false, line: 1, reason: 'empty_side' });
    expect(parsePronunciations(`Zendori = ${'a'.repeat(129)}`)).toEqual({
      ok: false,
      line: 1,
      reason: 'too_long',
    });
    const many = Array.from({ length: 51 }, (_, i) => `Wort${i} = Wort ${i}`).join('\n');
    expect(parsePronunciations(many)).toEqual({ ok: false, line: 0, reason: 'too_many' });
  });

  it('formats back into the same text', () => {
    const list = [
      { from: 'Zendori', to: 'Sendori' },
      { from: 'GmbH', to: 'Geh Em Beh Ha' },
    ];
    expect(formatPronunciations(list)).toBe('Zendori = Sendori\nGmbH = Geh Em Beh Ha');
    const parsed = parsePronunciations(formatPronunciations(list));
    expect(parsed.ok && parsed.list).toEqual(list);
  });

  it('a stored config without the new fields reads with the defaults', () => {
    const parsed = voiceChannelConfigSchema.parse({
      type: 'voice',
      provider: 'xai',
      phoneNumber: '+4951112345',
      dispatchSigningSecretEncrypted: 'v1:x:y',
    });
    expect(parsed.pronunciations).toEqual([]);
    expect(parsed.reasoning).toBe('high');
    expect(parsed.idleCheckSeconds).toBeUndefined();
  });
});
