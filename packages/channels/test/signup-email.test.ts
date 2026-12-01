import { describe, expect, it } from 'vitest';
import {
  mailSafeFirstName,
  renderSignupConfirmEmail,
  renderSignupExistingAccountEmail,
} from '../src/notifications/signup-email.js';

// The mails of the self sign-up. Whoever fills in the form picks the recipient,
// so the mail must not carry their words to somebody else's inbox.

const BASE = {
  confirmUrl: 'https://app.zendori.ai/register/bestaetigen?token=' + 'a'.repeat(64),
  validHours: 48,
  appUrl: 'https://app.zendori.ai/',
};

describe('mailSafeFirstName', () => {
  it('takes the first word of an ordinary name', () => {
    expect(mailSafeFirstName('Max Mustermann')).toBe('Max');
    expect(mailSafeFirstName('  Anne-Marie  Müller ')).toBe('Anne-Marie');
    expect(mailSafeFirstName("D'Arcy Example")).toBe("D'Arcy");
    expect(mailSafeFirstName('Łukasz Nowak')).toBe('Łukasz');
    expect(mailSafeFirstName('Ömer')).toBe('Ömer');
  });

  it('refuses anything a mail client would turn into a link or that is no name', () => {
    for (const entry of [
      'evil.com',
      'http://evil.example gewinnt',
      'www.evil.example',
      '<b>Max</b>',
      'Max@example.com',
      '12345',
      'A',
      '',
      'Jetzt_Gewinn_abholen',
      'x'.repeat(40),
    ]) {
      expect(mailSafeFirstName(entry), entry).toBeNull();
    }
  });
});

describe('renderSignupConfirmEmail', () => {
  it('greets by first name and carries the link as button, as plain link and in the text', () => {
    const mail = renderSignupConfirmEmail({ ...BASE, name: 'Max Mustermann' });
    expect(mail.subject).toBe('Willkommen bei Zendori – bitte bestätige deine E-Mail-Adresse');
    expect(mail.html).toContain('Willkommen bei Zendori, Max.');
    // twice in the HTML: the button and the copyable link
    expect(mail.html.split(`href="${BASE.confirmUrl}"`).length - 1).toBe(2);
    expect(mail.text).toContain(`E-Mail bestätigen und loslegen: ${BASE.confirmUrl}`);
    expect(mail.text).toContain('Willkommen bei Zendori, Max.');
  });

  it('says how long the link works and what happens without the click', () => {
    const mail = renderSignupConfirmEmail({ ...BASE, name: 'Max' });
    expect(mail.html).toContain('Der Link gilt 48 Stunden und funktioniert einmal.');
    expect(mail.html).toContain('ohne die Bestätigung legen wir kein Konto an');
    expect(mail.text).toContain('Zahlungsdaten brauchst du erst, wenn ein Kanal live geht.');
  });

  it('prints nothing of an entry that is not a name', () => {
    for (const name of ['evil.example Gewinnspiel', '<script>alert(1)</script>', 'http://evil.example']) {
      const mail = renderSignupConfirmEmail({ ...BASE, name });
      expect(mail.html).toContain('Willkommen bei Zendori.');
      expect(mail.html).not.toContain('evil');
      expect(mail.html).not.toContain('<script>');
      expect(mail.text).not.toContain('evil');
    }
  });

  it('escapes the link and names the imprint', () => {
    const mail = renderSignupConfirmEmail({
      ...BASE,
      name: 'Max',
      confirmUrl: 'https://app.zendori.ai/register/bestaetigen?token=abc&x="1"',
    });
    expect(mail.html).toContain('token=abc&amp;x=&quot;1&quot;');
    expect(mail.html).not.toContain('x="1"');
    expect(mail.html).toContain('Novax Digital GmbH');
    expect(mail.text).toContain('Novax Digital GmbH');
    // no trailing slash doubled into the app link
    expect(mail.html).toContain('href="https://app.zendori.ai"');
  });
});

describe('renderSignupExistingAccountEmail', () => {
  it('points to the login and offers the reset link when there is one', () => {
    const mail = renderSignupExistingAccountEmail({
      loginUrl: 'https://app.zendori.ai/login',
      resetUrl: 'https://app.zendori.ai/passwort-neu?token_hash=abc',
      appUrl: 'https://app.zendori.ai',
    });
    expect(mail.subject).toBe('Du hast schon ein Zendori-Konto');
    expect(mail.html).toContain('href="https://app.zendori.ai/login"');
    expect(mail.html).toContain('https://app.zendori.ai/passwort-neu?token_hash=abc');
    expect(mail.text).toContain('Zur Anmeldung: https://app.zendori.ai/login');
    expect(mail.text).toContain('Passwort vergessen? Hier legst du ein neues fest:');
    expect(mail.html).toContain('an deinem Konto hat sich nichts geändert');
  });

  it('works without a reset link', () => {
    const mail = renderSignupExistingAccountEmail({
      loginUrl: 'https://app.zendori.ai/login',
      appUrl: 'https://app.zendori.ai',
    });
    expect(mail.html).not.toContain('Passwort vergessen?');
    expect(mail.text).not.toContain('Passwort vergessen?');
  });
});
