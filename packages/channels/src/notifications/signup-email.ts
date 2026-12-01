import { escapeHtml } from '../form/notification-email.js';

// The two e-mails of the self sign-up (Phase 16b, docs/signup.md):
//
//   confirm   "Willkommen — noch ein Klick": the link that confirms the address
//             and leads to the page where the password is set.
//   existing  the address already has an account: sign in instead (and, when a
//             reset link could be made, set a new password).
//
// Whoever fills in the form decides where the mail goes — and could try to make
// Zendori deliver THEIR words to someone else's inbox. So the mail echoes
// nothing from the form except a first name that looks like one
// (mailSafeFirstName); the company name is never printed.
//
// Layout: one 560px card, a dark hero in the look of the sign-in pages, a pill
// button, three numbered steps. Tables and inline CSS only, no images (a mail
// that still looks right with images off), plain-text twin for every mail.
// Pure module — no node imports — so it is unit- and preview-testable.

const BRAND = '#0895a1';
const BRAND_LIGHT = '#12c7c4';
const HERO_FROM = '#0b1e2b';
const HERO_TO = '#0f3d4a';
const INK = '#1e293b';
const MUTED = '#64748b';
const PAGE_BG = '#f1f5f9';
const CARD_BORDER = '#e2e8f0';
const STEP_BG = '#f8fafc';
const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";

/**
 * The first name for the greeting — or null when the entry does not look like
 * a name. Letters (any script), hyphen and apostrophe, 2–30 characters, and
 * nothing a mail client would turn into a link.
 */
export function mailSafeFirstName(name: string): string | null {
  const first = name.trim().split(/\s+/)[0] ?? '';
  if (!/^[\p{L}\p{M}][\p{L}\p{M}'’-]{1,29}$/u.test(first)) return null;
  return first;
}

interface Step {
  title: string;
  text: string;
}

interface LayoutInput {
  preheader: string;
  headline: string;
  lead: string;
  /** Sentence above the button. */
  intro: string;
  cta: { label: string; url: string };
  steps?: Step[];
  /** Muted paragraphs below (validity, "not you?"). */
  finePrint: string[];
  /** A second, plain link under the fine print (label + url). */
  secondary?: { label: string; url: string };
  appUrl: string;
}

function renderLayout(input: LayoutInput): { html: string; text: string } {
  const appUrl = input.appUrl.replace(/\/+$/, '');
  const year = new Date().getFullYear();
  const url = escapeHtml(input.cta.url);

  const stepsHtml =
    input.steps && input.steps.length > 0
      ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:28px 0 4px;border:1px solid ${CARD_BORDER};border-radius:12px;background:${STEP_BG}">
            <tr><td style="padding:16px 18px 4px;font-size:12px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:${MUTED}">So geht es weiter</td></tr>
            ${input.steps
              .map(
                (step, index) => `<tr><td style="padding:10px 18px ${index === input.steps!.length - 1 ? '18px' : '4px'}">
              <table role="presentation" cellpadding="0" cellspacing="0"><tr>
                <td width="28" valign="top" style="width:28px">
                  <div style="width:24px;height:24px;border-radius:12px;background:${BRAND};color:#ffffff;font-size:13px;font-weight:700;line-height:24px;text-align:center">${index + 1}</div>
                </td>
                <td style="padding-left:10px;font-size:14px;line-height:1.55;color:${INK}">
                  <strong>${escapeHtml(step.title)}</strong><br>
                  <span style="color:${MUTED}">${escapeHtml(step.text)}</span>
                </td>
              </tr></table>
            </td></tr>`
              )
              .join('\n            ')}
          </table>`
      : '';

  const finePrintHtml = input.finePrint
    .map(
      (line) =>
        `<p style="margin:14px 0 0;font-size:12px;line-height:1.6;color:${MUTED}">${escapeHtml(line)}</p>`
    )
    .join('\n          ');

  const secondaryHtml = input.secondary
    ? `<p style="margin:14px 0 0;font-size:13px;line-height:1.6;color:${MUTED}">${escapeHtml(input.secondary.label)} <a href="${escapeHtml(input.secondary.url)}" style="color:${BRAND};text-decoration:underline">${escapeHtml(input.secondary.url)}</a></p>`
    : '';

  const html = `<!doctype html><html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"></head>
<body style="margin:0;background:${PAGE_BG};font-family:${FONT}">
  <div style="display:none;max-height:0;overflow:hidden;mso-hide:all">${escapeHtml(input.preheader)}</div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${PAGE_BG};padding:32px 12px">
    <tr><td align="center">
      <table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;background:#ffffff;border-radius:16px;border:1px solid ${CARD_BORDER};overflow:hidden">

        <tr><td bgcolor="${HERO_FROM}" style="padding:26px 30px 30px;background:${HERO_FROM};background-image:linear-gradient(135deg,${HERO_FROM} 0%,${HERO_TO} 100%)">
          <table role="presentation" cellpadding="0" cellspacing="0"><tr>
            <td width="28" height="28" align="center" style="width:28px;height:28px;border-radius:8px;background:${BRAND_LIGHT};color:#06242c;font-family:${FONT};font-size:16px;font-weight:700;line-height:28px">Z</td>
            <td style="padding-left:10px;font-family:${FONT};font-size:18px;font-weight:600;color:#ffffff">Zendori</td>
          </tr></table>
          <p style="margin:30px 0 0;font-size:28px;line-height:1.2;font-weight:700;letter-spacing:-.01em;color:#ffffff">${escapeHtml(input.headline)}</p>
          <p style="margin:12px 0 0;font-size:16px;line-height:1.55;color:#c8dde2">${escapeHtml(input.lead)}</p>
        </td></tr>

        <tr><td style="padding:30px">
          <p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:${INK}">${escapeHtml(input.intro)}</p>
          <table role="presentation" cellpadding="0" cellspacing="0"><tr><td style="border-radius:9999px;background:${BRAND}">
            <a href="${url}" style="display:inline-block;padding:14px 30px;font-size:15px;font-weight:600;color:#ffffff;text-decoration:none">${escapeHtml(input.cta.label)}</a>
          </td></tr></table>
          <p style="margin:16px 0 0;font-size:12px;line-height:1.6;color:${MUTED}">Der Button funktioniert nicht? Kopiere diesen Link in deinen Browser:<br><a href="${url}" style="color:${BRAND};text-decoration:underline;word-break:break-all">${url}</a></p>
          ${stepsHtml}
          ${finePrintHtml}
          ${secondaryHtml}
        </td></tr>

        <tr><td style="padding:18px 30px;border-top:1px solid ${CARD_BORDER}">
          <p style="margin:0;font-size:12px;line-height:1.5;color:${MUTED}">
            Diese E-Mail wurde automatisch von <a href="${escapeHtml(appUrl)}" style="color:${BRAND};text-decoration:none">Zendori</a> versendet.
            <br>© ${year} Zendori
          </p>
          <p style="margin:10px 0 0;font-size:11px;line-height:1.6;color:${MUTED}">
            Angaben gemäß § 5 DDG: Novax Digital GmbH · Schierholzstr. 27 · 30655 Hannover · Deutschland<br>
            Vertreten durch die Geschäftsführer: Philipp Polley, Christoph Pfad<br>
            Telefon: 0511 9012188-5 · E-Mail: <a href="mailto:info@zendori.ai" style="color:${MUTED};text-decoration:underline">info@zendori.ai</a>
          </p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body></html>`;

  const text = [
    input.headline,
    '',
    input.lead,
    '',
    input.intro,
    `${input.cta.label}: ${input.cta.url}`,
    '',
    ...(input.steps && input.steps.length > 0
      ? [
          'So geht es weiter:',
          ...input.steps.map((step, index) => `${index + 1}. ${step.title} — ${step.text}`),
          '',
        ]
      : []),
    ...input.finePrint.flatMap((line) => [line, '']),
    ...(input.secondary ? [`${input.secondary.label} ${input.secondary.url}`, ''] : []),
    `— © ${year} Zendori · Novax Digital GmbH · Schierholzstr. 27 · 30655 Hannover`,
  ].join('\n');

  return { html, text };
}

export interface SignupConfirmEmailInput {
  /** As entered in the form; only a first name that looks like one is printed. */
  name: string;
  /** /register/bestaetigen?token=… */
  confirmUrl: string;
  /** How long the link works. */
  validHours: number;
  appUrl: string;
}

/** "Welcome — one more click": confirm the address and set the password. */
export function renderSignupConfirmEmail(input: SignupConfirmEmailInput): {
  subject: string;
  html: string;
  text: string;
} {
  const firstName = mailSafeFirstName(input.name);
  const { html, text } = renderLayout({
    preheader: 'Noch ein Klick: E-Mail-Adresse bestätigen, Passwort festlegen, loslegen.',
    headline: firstName ? `Willkommen bei Zendori, ${firstName}.` : 'Willkommen bei Zendori.',
    lead: 'Noch ein Klick, dann hast du einen Posteingang für alle Kanäle – und einen KI-Agenten, der für dich antwortet.',
    intro: 'Bestätige deine E-Mail-Adresse und lege gleich dein Passwort fest:',
    cta: { label: 'E-Mail bestätigen und loslegen', url: input.confirmUrl },
    steps: [
      { title: 'Passwort festlegen', text: 'Der Button oben führt dich direkt dorthin.' },
      {
        title: 'Agent und Chat einrichten',
        text: 'In wenigen Minuten steht dein erster KI-Agent – als Entwurf, den noch niemand sieht.',
      },
      {
        title: 'In Ruhe testen',
        text: 'Du probierst alles aus, bevor ein Kunde schreibt. Zahlungsdaten brauchst du erst, wenn ein Kanal live geht.',
      },
    ],
    finePrint: [
      `Der Link gilt ${input.validHours} Stunden und funktioniert einmal.`,
      'Du hast dich nicht bei Zendori angemeldet? Dann ignoriere diese E-Mail einfach – ohne die Bestätigung legen wir kein Konto an.',
    ],
    appUrl: input.appUrl,
  });
  return { subject: 'Willkommen bei Zendori – bitte bestätige deine E-Mail-Adresse', html, text };
}

export interface SignupExistingAccountEmailInput {
  loginUrl: string;
  /** /passwort-neu?token_hash=… — omitted when no reset link could be made. */
  resetUrl?: string | null;
  appUrl: string;
}

/** Somebody signed up with an address that already has an account. */
export function renderSignupExistingAccountEmail(input: SignupExistingAccountEmailInput): {
  subject: string;
  html: string;
  text: string;
} {
  const { html, text } = renderLayout({
    preheader: 'Für diese E-Mail-Adresse gibt es schon ein Zendori-Konto. Melde dich einfach an.',
    headline: 'Du hast schon ein Konto.',
    lead: 'Gerade hat sich jemand mit dieser E-Mail-Adresse bei Zendori angemeldet. Für sie gibt es bereits ein Konto.',
    intro: 'Melde dich einfach mit deinem Passwort an:',
    cta: { label: 'Zur Anmeldung', url: input.loginUrl },
    finePrint: [
      'Du warst das nicht? Dann musst du nichts tun – an deinem Konto hat sich nichts geändert.',
    ],
    ...(input.resetUrl
      ? { secondary: { label: 'Passwort vergessen? Hier legst du ein neues fest:', url: input.resetUrl } }
      : {}),
    appUrl: input.appUrl,
  });
  return { subject: 'Du hast schon ein Zendori-Konto', html, text };
}
