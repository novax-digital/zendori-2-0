import { escapeHtml } from '../form/notification-email.js';
import { renderZendoriEmail } from '../email/brand-mail.js';

// Mails about a customer's phone number (Phase 17b,
// docs/concept-customer-bundle.md):
//   * the proof for an own area code needs a correction (Twilio's pre-check or
//     review refused it) — to the person who handed it in
//   * the number is set up — to the person who requested it
//
// Data minimisation: the organization, the area code or number, the reason as
// Twilio gave it, and a link into Zendori. No document, no address, no person.

/** One line, no control characters, bounded length. */
function oneLine(value: string, max = 120): string {
  const clean = value
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
}

export interface NumberProofEmailInput {
  orgName: string;
  /** Without the trunk zero, e.g. "30". */
  areaCode: string;
  /** What has to change, as stored on the proof (several lines possible). */
  problem: string;
  /** Opens "Unterlagen einreichen" for this request. */
  openUrl: string;
  appUrl: string;
}

export function renderNumberProofEmail(input: NumberProofEmailInput): {
  subject: string;
  html: string;
  text: string;
} {
  const orgName = oneLine(input.orgName);
  const area = `0${oneLine(input.areaCode, 6)}`;
  const reasons = input.problem
    .split('\n')
    .map((line) => oneLine(line, 400))
    .filter((line) => line !== '')
    .slice(0, 12);
  const subject = `Ihr Nachweis für die Vorwahl ${area} braucht eine Korrektur`;
  const { html, text } = renderZendoriEmail({
    preheader: `Der Nachweis für die Telefonnummer mit der Vorwahl ${area} wurde nicht angenommen.`,
    paragraphs: [
      `für die Festnetznummer mit der Vorwahl <strong>${escapeHtml(area)}</strong> von <strong>${escapeHtml(orgName)}</strong> hat unser Telefonie-Anbieter den eingereichten Nachweis nicht angenommen.`,
      reasons.map((line) => escapeHtml(line)).join('<br>'),
      'Bitte reichen Sie die Unterlagen in Zendori noch einmal ein. Ihre Nummern-Anfrage bleibt bestehen.',
    ],
    cta: { label: 'Unterlagen erneut einreichen', url: input.openUrl },
    footerNote:
      'Sie erhalten diese E-Mail, weil Sie den Nachweis für diese Nummer in Zendori eingereicht haben.',
    appUrl: input.appUrl,
  });
  return { subject, html, text };
}

export interface NumberActiveEmailInput {
  orgName: string;
  /** +E.164 */
  e164: string;
  /** Opens the number's voice channel (greeting, voice, transfer). */
  openUrl: string;
  appUrl: string;
}

export function renderNumberActiveEmail(input: NumberActiveEmailInput): {
  subject: string;
  html: string;
  text: string;
} {
  const orgName = oneLine(input.orgName);
  const number = oneLine(input.e164, 20);
  const subject = `Ihre Telefonnummer ${number} ist eingerichtet`;
  const { html, text } = renderZendoriEmail({
    preheader: `Die Nummer ${number} für ${orgName} nimmt jetzt Anrufe an.`,
    paragraphs: [
      `die Telefonnummer <strong>${escapeHtml(number)}</strong> für <strong>${escapeHtml(orgName)}</strong> ist eingerichtet. Anrufe nimmt ab jetzt der KI-Sprachassistent entgegen.`,
      'Begrüßung, Stimme und die Weiterleitung an Ihr Team stellen Sie am Telefon-Kanal ein. Wenn Sie Ihre bekannte Rufnummer behalten möchten, richten Sie bei Ihrem Telefonanbieter eine Rufumleitung auf die neue Nummer ein.',
    ],
    cta: { label: 'Telefon-Kanal öffnen', url: input.openUrl },
    footerNote: 'Sie erhalten diese E-Mail, weil Sie diese Nummer in Zendori beantragt haben.',
    appUrl: input.appUrl,
  });
  return { subject, html, text };
}
