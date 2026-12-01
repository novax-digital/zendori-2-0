import { describe, expect, it } from 'vitest';
import { dayLabel, richTokens } from '../src/chat/message-text.js';

// What the chat widget shows of a message: plain text with links, bold and
// bullets — built from these tokens as DOM nodes, never as markup.

describe('richTokens', () => {
  it('leaves ordinary text alone', () => {
    expect(richTokens('Hallo, habt ihr am Samstag geöffnet?')).toEqual([
      { type: 'text', text: 'Hallo, habt ihr am Samstag geöffnet?' },
    ]);
    expect(richTokens('')).toEqual([]);
  });

  it('turns a web address into a link, without the punctuation of the sentence around it', () => {
    expect(richTokens('Schau hier: https://example.com/preise. Danke!')).toEqual([
      { type: 'text', text: 'Schau hier: ' },
      { type: 'link', text: 'https://example.com/preise', url: 'https://example.com/preise' },
      { type: 'text', text: '. Danke!' },
    ]);
    expect(richTokens('(siehe https://example.com/a?b=1&c=2)')).toEqual([
      { type: 'text', text: '(siehe ' },
      { type: 'link', text: 'https://example.com/a?b=1&c=2', url: 'https://example.com/a?b=1&c=2' },
      { type: 'text', text: ')' },
    ]);
  });

  it('reads a markdown link as one link with its label', () => {
    expect(richTokens('Details unter [Preise](https://example.com/preise) ansehen.')).toEqual([
      { type: 'text', text: 'Details unter ' },
      { type: 'link', text: 'Preise', url: 'https://example.com/preise' },
      { type: 'text', text: ' ansehen.' },
    ]);
  });

  it('only ever links to http(s)', () => {
    for (const text of [
      'javascript:alert(1)',
      '[klick](javascript:alert(1))',
      'data:text/html,<script>alert(1)</script>',
      'www.example.com',
      'mailto:a@example.com',
    ]) {
      expect(richTokens(text).some((token) => token.type === 'link'), text).toBe(false);
    }
  });

  it('keeps markup as text — nothing here is ever HTML', () => {
    expect(richTokens('<img src=x onerror=alert(1)> <b>fett</b>')).toEqual([
      { type: 'text', text: '<img src=x onerror=alert(1)> <b>fett</b>' },
    ]);
  });

  it('shows **bold** as bold and a list as bullets', () => {
    expect(richTokens('Das kostet **19 €** im Monat.')).toEqual([
      { type: 'text', text: 'Das kostet ' },
      { type: 'bold', text: '19 €' },
      { type: 'text', text: ' im Monat.' },
    ]);
    expect(richTokens('Du brauchst:\n- Ausweis\n* Foto\n  - klein')).toEqual([
      { type: 'text', text: 'Du brauchst:\n• Ausweis\n• Foto\n  • klein' },
    ]);
  });

  it('does not mistake a hyphen or a star inside a line for a bullet or bold', () => {
    expect(richTokens('Mo-Fr 9-17 Uhr, 2*3 = 6')).toEqual([
      { type: 'text', text: 'Mo-Fr 9-17 Uhr, 2*3 = 6' },
    ]);
    expect(richTokens('**nicht geschlossen')).toEqual([{ type: 'text', text: '**nicht geschlossen' }]);
  });

  it('handles several things in one message, in order', () => {
    const tokens = richTokens('**Wichtig:** siehe https://a.example/x und [hier](https://b.example).');
    expect(tokens.map((token) => token.type)).toEqual(['bold', 'text', 'link', 'text', 'link', 'text']);
  });

  it('a bare "https://" is not a link', () => {
    expect(richTokens('schreib https:// davor')).toEqual([{ type: 'text', text: 'schreib https:// davor' }]);
  });

  it('stays fast on a long message without any link', () => {
    const long = 'a '.repeat(20_000);
    const started = Date.now();
    richTokens(long);
    expect(Date.now() - started).toBeLessThan(200);
  });
});

describe('dayLabel', () => {
  const now = new Date(2026, 10, 30, 22, 0); // 30 November 2026, local time

  it('names today and yesterday', () => {
    expect(dayLabel(new Date(2026, 10, 30, 0, 1), now)).toBe('Heute');
    expect(dayLabel(new Date(2026, 10, 29, 23, 59), now)).toBe('Gestern');
  });

  it('writes the date for older days, with the year when it is another one', () => {
    expect(dayLabel(new Date(2026, 10, 12, 9, 0), now)).toBe('12. November');
    expect(dayLabel(new Date(2025, 11, 24, 9, 0), now)).toBe('24. Dezember 2025');
  });

  it('yesterday across a month and a year boundary', () => {
    expect(dayLabel(new Date(2026, 10, 30), new Date(2026, 11, 1, 8, 0))).toBe('Gestern');
    expect(dayLabel(new Date(2025, 11, 31), new Date(2026, 0, 1, 8, 0))).toBe('Gestern');
  });
});
