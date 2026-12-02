import { describe, expect, it } from 'vitest';
import {
  BUNDLE_DOCUMENT_FILES,
  GERMAN_REGIONS,
  bundleUsableFor,
  emailMatchesWebsite,
  needsCustomerBundle,
  normalizeWebsite,
  numberBundleInputSchema,
  proofStateOf,
  sniffBundleDocument,
} from '../src/number-bundles.js';
import { OPERATOR_LOCAL_AREA } from '../src/schemas.js';

const VALID = {
  businessName: 'Licht Studio GmbH',
  registrationNumber: 'HRB 12345',
  website: 'licht-studio.de',
  repFirstName: 'Lena',
  repLastName: 'Licht',
  repEmail: 'Lena@Licht-Studio.de',
  street: 'Lichtweg 1',
  postalCode: '10115',
  city: 'Berlin',
  region: 'Berlin',
  documentKind: 'register_excerpt',
  consent: true,
};

describe("which requests need the customer's bundle", () => {
  it('a local number with an area code outside our bundle', () => {
    expect(needsCustomerBundle('local', '30')).toBe(true);
    expect(needsCustomerBundle('local', '89')).toBe(true);
  });

  it('not our own area, no wish, or a mobile number', () => {
    expect(needsCustomerBundle('local', OPERATOR_LOCAL_AREA.areaCode)).toBe(false);
    expect(needsCustomerBundle('local', null)).toBe(false);
    expect(needsCustomerBundle('mobile', '30')).toBe(false);
  });
});

describe('when a bundle can buy a number', () => {
  const approved = {
    status: 'approved' as const,
    area_code: '30',
    twilio_bundle_sid: `BU${'a'.repeat(32)}`,
  };

  it('approved, with its Twilio bundle, for the same area code', () => {
    expect(bundleUsableFor(approved, '30')).toBe(true);
  });

  it('never for another area code, unapproved, without a bundle or without a row', () => {
    expect(bundleUsableFor(approved, '89')).toBe(false);
    expect(bundleUsableFor(approved, null)).toBe(false);
    expect(bundleUsableFor({ ...approved, status: 'in_review' }, '30')).toBe(false);
    expect(bundleUsableFor({ ...approved, twilio_bundle_sid: null }, '30')).toBe(false);
    expect(bundleUsableFor(null, '30')).toBe(false);
  });
});

describe('what the customer sees', () => {
  it('maps every status to one of four states', () => {
    expect(proofStateOf(null)).toBe('missing');
    expect(proofStateOf({ status: 'submitted' })).toBe('checking');
    expect(proofStateOf({ status: 'building' })).toBe('checking');
    expect(proofStateOf({ status: 'in_review' })).toBe('checking');
    // a technical failure is ours to retry, not the customer's to fix
    expect(proofStateOf({ status: 'failed' })).toBe('checking');
    expect(proofStateOf({ status: 'needs_changes' })).toBe('changes');
    expect(proofStateOf({ status: 'rejected' })).toBe('changes');
    expect(proofStateOf({ status: 'approved' })).toBe('approved');
  });
});

describe('the documents', () => {
  it('one file for the register excerpt, two for the trade licence', () => {
    expect(BUNDLE_DOCUMENT_FILES.register_excerpt).toHaveLength(1);
    expect(BUNDLE_DOCUMENT_FILES.trade_license).toHaveLength(2);
  });

  it('knows a file by its first bytes, not by its name', () => {
    expect(sniffBundleDocument(new TextEncoder().encode('%PDF-1.7\n'))).toBe('application/pdf');
    expect(sniffBundleDocument(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg');
    expect(
      sniffBundleDocument(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]))
    ).toBe('image/png');
    expect(sniffBundleDocument(new TextEncoder().encode('<html>'))).toBeNull();
    expect(sniffBundleDocument(new TextEncoder().encode('PK\u0003\u0004'))).toBeNull(); // a .docx
    expect(sniffBundleDocument(new Uint8Array([]))).toBeNull();
  });
});

describe('the form', () => {
  it('accepts a complete form and tidies it', () => {
    const parsed = numberBundleInputSchema.parse(VALID);
    expect(parsed.website).toBe('https://licht-studio.de');
    expect(parsed.repEmail).toBe('lena@licht-studio.de');
  });

  it('a website is optional', () => {
    expect(numberBundleInputSchema.parse({ ...VALID, website: '' }).website).toBeNull();
  });

  it('says what is wrong, in German', () => {
    const cases: [Partial<typeof VALID> | Record<string, unknown>, string][] = [
      [{ postalCode: '1011' }, 'Bitte eine fünfstellige Postleitzahl angeben.'],
      [{ region: 'Bavaria' }, 'Bitte das Bundesland wählen.'],
      [
        { consent: false },
        'Bitte bestätige, dass du die Unterlagen für die Firma einreichen darfst.',
      ],
      [{ repEmail: 'keine-adresse' }, 'Bitte eine gültige geschäftliche E-Mail-Adresse angeben.'],
      [{ website: 'kein web' }, 'Die Website-Adresse ist ungültig.'],
      [{ documentKind: 'passport' }, 'Bitte die Art des Nachweises wählen.'],
      [{ businessName: ' ' }, 'Bitte den Firmennamen angeben, wie er im Register steht.'],
    ];
    for (const [change, message] of cases) {
      const result = numberBundleInputSchema.safeParse({ ...VALID, ...change });
      expect(result.success).toBe(false);
      expect(result.error?.issues[0]?.message).toBe(message);
    }
  });

  it('offers all sixteen states', () => {
    expect(GERMAN_REGIONS).toHaveLength(16);
  });

  it('website addresses', () => {
    expect(normalizeWebsite('https://www.beispiel.de/kontakt')).toBe(
      'https://www.beispiel.de/kontakt'
    );
    expect(normalizeWebsite('beispiel.de')).toBe('https://beispiel.de');
    expect(normalizeWebsite('  ')).toBeNull();
    expect(normalizeWebsite('localhost')).toBeUndefined();
  });

  it("hints when the e-mail is not on the company's domain", () => {
    expect(emailMatchesWebsite('lena@licht-studio.de', 'https://www.licht-studio.de')).toBe(true);
    expect(emailMatchesWebsite('lena@mail.licht-studio.de', 'https://licht-studio.de')).toBe(true);
    expect(emailMatchesWebsite('lena@gmail.com', 'https://licht-studio.de')).toBe(false);
    expect(emailMatchesWebsite('lena@gmail.com', null)).toBe(true);
  });
});
