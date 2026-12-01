// Message text and day labels of the chat widget (apps/web/src/widget/ui.ts).
// Pure and dependency-free on purpose, like theme.ts: the widget is bundled
// standalone for customer websites, and these rules are easier to pin down in
// unit tests than in a browser.

const dayFormat = new Intl.DateTimeFormat('de-DE', { day: 'numeric', month: 'long' });
const dayYearFormat = new Intl.DateTimeFormat('de-DE', {
  day: 'numeric',
  month: 'long',
  year: 'numeric',
});

/** Local calendar day of a date, as a comparable key. */
export function dayKey(date: Date): string {
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

/** "Heute", "Gestern", "12. November" (with the year when it is not this one). */
export function dayLabel(date: Date, now: Date = new Date()): string {
  if (dayKey(date) === dayKey(now)) return 'Heute';
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (dayKey(date) === dayKey(yesterday)) return 'Gestern';
  return date.getFullYear() === now.getFullYear()
    ? dayFormat.format(date)
    : dayYearFormat.format(date);
}

// --- message text ---------------------------------------------------------------
// A message is plain text. Three things are shown the way a messenger shows
// them: web addresses become links, [label](https://…) too, and **bold** is
// bold; a line that starts with "- " or "* " gets a bullet. The widget builds
// DOM nodes from these tokens — text never becomes markup — and a link only
// ever points to http(s).

export type RichToken =
  | { type: 'text'; text: string }
  | { type: 'bold'; text: string }
  | { type: 'link'; text: string; url: string };

const MD_LINK = /\[([^\]\n]{1,200})\]\((https?:\/\/[^\s)]{1,2000})\)/;
const BARE_URL = /https?:\/\/[^\s<>"']{1,2000}/;
const BOLD = /\*\*([^*\n]{1,500})\*\*/;
/** Punctuation that ends a sentence, not an address. */
const URL_TAIL = /[.,;:!?)\]}'"»”“]+$/;

/** Splits message text into text, bold and link tokens. */
export function richTokens(content: string): RichToken[] {
  const tokens: RichToken[] = [];
  const pushText = (text: string): void => {
    if (text === '') return;
    const last = tokens[tokens.length - 1];
    if (last && last.type === 'text') last.text += text;
    else tokens.push({ type: 'text', text });
  };
  let rest = content.replace(/^([ \t]*)[-*][ \t]+/gm, '$1• ');
  while (rest.length > 0) {
    const candidates = [
      { kind: 'md' as const, match: MD_LINK.exec(rest) },
      { kind: 'url' as const, match: BARE_URL.exec(rest) },
      { kind: 'bold' as const, match: BOLD.exec(rest) },
    ].filter((c): c is { kind: 'md' | 'url' | 'bold'; match: RegExpExecArray } => c.match !== null);
    if (candidates.length === 0) {
      pushText(rest);
      break;
    }
    // the earliest match wins; a markdown link starts before the address inside it
    candidates.sort((a, b) => a.match.index - b.match.index);
    const first = candidates[0]!;
    pushText(rest.slice(0, first.match.index));
    let consumed = first.match[0].length;
    if (first.kind === 'md') {
      tokens.push({ type: 'link', text: first.match[1]!, url: first.match[2]! });
    } else if (first.kind === 'bold') {
      tokens.push({ type: 'bold', text: first.match[1]! });
    } else {
      const raw = first.match[0];
      const url = raw.replace(URL_TAIL, '');
      if (url.length > 'https://'.length) {
        tokens.push({ type: 'link', text: url, url });
        consumed = url.length;
      } else {
        pushText(raw);
      }
    }
    rest = rest.slice(first.match.index + consumed);
  }
  return tokens;
}
