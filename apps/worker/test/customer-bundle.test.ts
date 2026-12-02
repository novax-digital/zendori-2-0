import { describe, expect, it } from 'vitest';
import { TwilioApiError } from '../src/numbers/api.js';
import {
  createTwilioBundleApi,
  evaluationProblems,
  type TwilioBundleApi,
  type TwilioEvaluation,
} from '../src/numbers/bundle-api.js';
import {
  RECHECK_MS,
  buildBundle,
  bundleFriendlyName,
  checkBundle,
  documentPlan,
  type BundlePatch,
  type BundleRow,
  type BundleStore,
} from '../src/numbers/bundle-build.js';
import { isExpired } from '../src/numbers/bundle-cleanup.js';
import { sendActivationMails, sendProofMails } from '../src/numbers/bundle-mail.js';
import { createMemoryDb } from './memory-supabase.js';

// Customer bundles (Phase 17b): building at Twilio step by step, resuming after
// a crash, the pre-check, the review, and what the customer is told.

const ID = '00000000-0000-4000-8000-0000000000b1';
const NOW = new Date('2026-12-03T09:00:00.000Z');
const PDF = new TextEncoder().encode('%PDF-1.4\n');

function baseRow(overrides: Partial<BundleRow> = {}): BundleRow {
  return {
    id: ID,
    org_id: '00000000-0000-4000-8000-0000000000aa',
    area_code: '30',
    status: 'building',
    business_name: 'Chef Catering GmbH',
    registration_number: 'HRB 98765 B',
    website: 'https://chef-catering.de',
    rep_first_name: 'Clara',
    rep_last_name: 'Chef',
    rep_email: 'clara@chef-catering.de',
    street: 'Kochstraße 7',
    postal_code: '10969',
    city: 'Berlin',
    region: 'Berlin',
    document_kind: 'register_excerpt',
    document_paths: ['org/b1/1.pdf'],
    documents_deleted_at: null,
    twilio_address_sid: null,
    twilio_end_user_sid: null,
    twilio_document_sids: null,
    twilio_bundle_sid: null,
    attempts: 1,
    ...overrides,
  };
}

class FakeStore implements BundleStore {
  row: BundleRow & BundlePatch & { problem?: string | null };
  removed: string[] = [];
  constructor(row: BundleRow) {
    this.row = { ...row };
  }
  update(_id: string, patch: BundlePatch) {
    this.row = { ...this.row, ...patch };
    return Promise.resolve();
  }
  transition(_id: string, from: BundleRow['status'][], patch: BundlePatch) {
    if (!from.includes(this.row.status)) return Promise.resolve(false);
    this.row = { ...this.row, ...patch };
    return Promise.resolve(true);
  }
  document() {
    return Promise.resolve({ bytes: PDF, mime: 'application/pdf' });
  }
  removeDocuments(paths: string[]) {
    this.removed.push(...paths);
    return Promise.resolve();
  }
}

class FakeTwilio implements TwilioBundleApi {
  calls: string[] = [];
  documents: { type: string; attributes: Record<string, unknown>; filename: string }[] = [];
  bundles = new Map<string, string>(); // friendly name → sid
  assigned: string[] = [];
  evaluation: TwilioEvaluation = { status: 'compliant', results: [] };
  status = 'in-review';
  failOn: string | null = null;
  refuseAddress = false;
  deleted: string[] = [];
  private step(name: string) {
    this.calls.push(name);
    if (this.failOn === name) throw new TwilioApiError(503, null, `${name}: unavailable`);
  }
  createAddress() {
    this.step('address');
    if (this.refuseAddress) throw new TwilioApiError(400, 21615, 'Address cannot be validated');
    return Promise.resolve('AD1');
  }
  createEndUser() {
    this.step('endUser');
    return Promise.resolve('IT1');
  }
  createDocument(input: Parameters<TwilioBundleApi['createDocument']>[0]) {
    this.step('document');
    this.documents.push({
      type: input.type,
      attributes: input.attributes,
      filename: input.file.filename,
    });
    return Promise.resolve(`RD${this.documents.length}`);
  }
  findBundle(name: string) {
    this.step('findBundle');
    return Promise.resolve(this.bundles.get(name) ?? null);
  }
  createBundle(input: { friendlyName: string }) {
    this.step('bundle');
    this.bundles.set(input.friendlyName, 'BU1');
    return Promise.resolve('BU1');
  }
  assignedItems() {
    this.step('assignedItems');
    return Promise.resolve([...this.assigned]);
  }
  assignItem(_bundle: string, sid: string) {
    this.step(`assign:${sid}`);
    this.assigned.push(sid);
    return Promise.resolve();
  }
  evaluate() {
    this.step('evaluate');
    return Promise.resolve(this.evaluation);
  }
  latestEvaluation() {
    return Promise.resolve(this.evaluation);
  }
  submit() {
    this.step('submit');
    return Promise.resolve();
  }
  bundleStatus() {
    return Promise.resolve({ status: this.status, email: 'ops@novax.example' });
  }
  documentFailure() {
    return Promise.resolve('The address on the document does not match.');
  }
  deleteBundle(sid: string) {
    this.deleted.push(sid);
    return Promise.resolve();
  }
}

function setup(row: BundleRow = baseRow()) {
  const store = new FakeStore(row);
  const twilio = new FakeTwilio();
  return { store, twilio, deps: { store, twilio, email: 'ops@novax.example', now: () => NOW } };
}

describe('building a customer bundle', () => {
  it('address, end user, document, bundle, items, pre-check, submit — in that order', async () => {
    const { store, twilio, deps } = setup();
    expect(await buildBundle(store.row, deps)).toBe('in_review');
    expect(twilio.calls).toEqual([
      'address',
      'endUser',
      'document',
      'findBundle',
      'bundle',
      'assignedItems',
      'assign:IT1',
      'assign:RD1',
      'evaluate',
      'submit',
    ]);
    expect(store.row).toMatchObject({
      status: 'in_review',
      twilio_address_sid: 'AD1',
      twilio_end_user_sid: 'IT1',
      twilio_document_sids: ['RD1'],
      twilio_bundle_sid: 'BU1',
      submitted_at: NOW.toISOString(),
      next_check_at: new Date(NOW.getTime() + RECHECK_MS).toISOString(),
    });
    // the register excerpt proves registration, name and address
    expect(twilio.documents).toEqual([
      {
        type: 'commercial_registrar_excerpt',
        attributes: {
          address_sids: ['AD1'],
          business_name: 'Chef Catering GmbH',
          business_registration_number: 'HRB 98765 B',
        },
        filename: 'nachweis-1.pdf',
      },
    ]);
    // documents stay until the decision
    expect(store.removed).toEqual([]);
  });

  it('a trade licence plus the tax office letter: two documents, each with what it proves', () => {
    const plan = documentPlan(
      baseRow({ document_kind: 'trade_license', document_paths: ['a/1.png', 'a/2.jpg'] }),
      'AD9'
    );
    expect(plan.map((step) => [step.type, step.attributes, step.path])).toEqual([
      ['trade_license', { address_sids: ['AD9'], business_name: 'Chef Catering GmbH' }, 'a/1.png'],
      ['tax_document', { business_registration_number: 'HRB 98765 B' }, 'a/2.jpg'],
    ]);
  });

  it('resumes after a failure without creating anything twice', async () => {
    const { store, twilio, deps } = setup();
    twilio.failOn = 'evaluate';
    await expect(buildBundle(store.row, deps)).rejects.toThrow('evaluate: unavailable');
    // what was created is on the row
    expect(store.row).toMatchObject({
      twilio_address_sid: 'AD1',
      twilio_end_user_sid: 'IT1',
      twilio_bundle_sid: 'BU1',
    });
    twilio.failOn = null;
    twilio.calls = [];
    expect(await buildBundle(store.row, deps)).toBe('in_review');
    expect(twilio.calls).toEqual(['assignedItems', 'evaluate', 'submit']);
  });

  it('finds its bundle again by name after a crash between create and save', async () => {
    const { store, twilio, deps } = setup(
      baseRow({
        twilio_address_sid: 'AD1',
        twilio_end_user_sid: 'IT1',
        twilio_document_sids: ['RD1'],
      })
    );
    twilio.bundles.set(bundleFriendlyName(ID), 'BU_EXISTING');
    twilio.assigned = ['IT1', 'RD1'];
    expect(await buildBundle(store.row, deps)).toBe('in_review');
    expect(store.row.twilio_bundle_sid).toBe('BU_EXISTING');
    expect(twilio.calls).not.toContain('bundle');
    expect(twilio.calls.filter((call) => call.startsWith('assign:'))).toEqual([]);
  });

  it('a failed pre-check: the customer is told what is wrong, nothing goes to review', async () => {
    const { store, twilio, deps } = setup();
    twilio.evaluation = {
      status: 'noncompliant',
      results: [
        {
          passed: false,
          requirement_friendly_name: 'Proof of Address',
          invalid: [
            {
              friendly_name: 'Address',
              failure_reason: 'Address must be within the locality of the number',
            },
          ],
        },
        { passed: true, requirement_friendly_name: 'Business Name' },
      ],
    };
    expect(await buildBundle(store.row, deps)).toBe('needs_changes');
    expect(twilio.calls).not.toContain('submit');
    expect(store.row.status).toBe('needs_changes');
    expect(store.row.problem).toBe(
      'Die Vorprüfung beim Telefonie-Anbieter hat Folgendes bemängelt (Angaben in Englisch):\n– Proof of Address – Address: Address must be within the locality of the number'
    );
    expect(store.row.decided_at).toBe(NOW.toISOString());
    // our copy of the documents and Twilio's draft go away
    expect(store.removed).toEqual(['org/b1/1.pdf']);
    expect(twilio.deleted).toEqual(['BU1']);
  });

  it("an address Twilio cannot place is the customer's to fix, a server problem is ours", async () => {
    const refused = setup();
    refused.twilio.refuseAddress = true;
    expect(await buildBundle(refused.store.row, refused.deps)).toBe('needs_changes');
    expect(refused.store.row.problem).toContain(
      'Die Anschrift ließ sich beim Telefonie-Anbieter nicht anlegen'
    );

    const down = setup();
    down.twilio.failOn = 'address';
    await expect(buildBundle(down.store.row, down.deps)).rejects.toBeInstanceOf(TwilioApiError);
    expect(down.store.row.status).toBe('building');
  });

  it('documents already gone: hand them in again', async () => {
    const { store, deps } = setup(
      baseRow({
        documents_deleted_at: NOW.toISOString(),
        twilio_address_sid: 'AD1',
        twilio_end_user_sid: 'IT1',
      })
    );
    expect(await buildBundle(store.row, deps)).toBe('needs_changes');
    expect(store.row.problem).toBe(
      'Die Unterlagen liegen nicht mehr vor. Bitte reiche sie noch einmal ein.'
    );
  });

  it('a decision recorded by hand meanwhile wins', async () => {
    const { store, twilio, deps } = setup();
    twilio.evaluation = { status: 'compliant', results: [] };
    store.row.status = 'approved';
    expect(await buildBundle({ ...store.row, status: 'building' }, deps)).toBe('moved');
    expect(store.row.status).toBe('approved');
  });
});

describe('following the review', () => {
  const submitted = baseRow({
    status: 'in_review',
    twilio_address_sid: 'AD1',
    twilio_end_user_sid: 'IT1',
    twilio_document_sids: ['RD1'],
    twilio_bundle_sid: 'BU1',
  });

  it('approved: the request can be ordered, our copy of the documents is deleted', async () => {
    const { store, twilio, deps } = setup(submitted);
    twilio.status = 'twilio-approved';
    expect(await checkBundle(store.row, deps)).toBe('approved');
    expect(store.row).toMatchObject({
      status: 'approved',
      decided_at: NOW.toISOString(),
      problem: null,
    });
    expect(store.removed).toEqual(['org/b1/1.pdf']);
  });

  it('rejected: the reasons Twilio gives, documents deleted', async () => {
    const { store, twilio, deps } = setup(submitted);
    twilio.status = 'twilio-rejected';
    twilio.evaluation = { status: 'compliant', results: [] };
    expect(await checkBundle(store.row, deps)).toBe('rejected');
    expect(store.row.status).toBe('rejected');
    expect(store.row.problem).toBe(
      'Der Telefonie-Anbieter hat den Nachweis abgelehnt (Angaben in Englisch):\n– Dokument – The address on the document does not match.'
    );
    expect(store.removed).toEqual(['org/b1/1.pdf']);
  });

  it('still in review: next look in 30 minutes', async () => {
    const { store, deps } = setup(submitted);
    expect(await checkBundle(store.row, deps)).toBe('waiting');
    expect(store.row.status).toBe('in_review');
    expect(store.row.next_check_at).toBe(new Date(NOW.getTime() + RECHECK_MS).toISOString());
  });
});

describe("Twilio's reasons", () => {
  it('one line per failed requirement, with the field', () => {
    expect(
      evaluationProblems({
        status: 'noncompliant',
        results: [
          { passed: false, friendly_name: 'Business', failure_reason: 'Business name missing' },
          { passed: true, friendly_name: 'OK' },
          { passed: false, requirement_friendly_name: 'Proof of Registration' },
        ],
      })
    ).toEqual(['Business – Business name missing', 'Proof of Registration']);
    expect(evaluationProblems(null)).toEqual([]);
  });
});

describe('the API client', () => {
  it('uploads a document as multipart form data to the upload host', async () => {
    const seen: { url: string; body: unknown; headers: Record<string, string> }[] = [];
    const api = createTwilioBundleApi({
      accountSid: 'AC1',
      authToken: 'secret',
      fetchImpl: (input, init) => {
        seen.push({
          url: String(input),
          body: init?.body,
          headers: init?.headers as Record<string, string>,
        });
        return Promise.resolve(new Response(JSON.stringify({ sid: 'RD7' }), { status: 201 }));
      },
    });
    const sid = await api.createDocument({
      friendlyName: 'zendori-nb-x-1',
      type: 'commercial_registrar_excerpt',
      attributes: { business_name: 'A' },
      file: { bytes: PDF, mime: 'application/pdf', filename: 'nachweis-1.pdf' },
    });
    expect(sid).toBe('RD7');
    expect(seen[0]?.url).toBe(
      'https://numbers-upload.twilio.com/v2/RegulatoryCompliance/SupportingDocuments'
    );
    const form = seen[0]?.body as FormData;
    expect(form.get('Type')).toBe('commercial_registrar_excerpt');
    expect(JSON.parse(String(form.get('Attributes')))).toEqual({ business_name: 'A' });
    expect((form.get('File') as File).name).toBe('nachweis-1.pdf');
    expect(seen[0]?.headers.Authorization).toBe(
      `Basic ${Buffer.from('AC1:secret').toString('base64')}`
    );
  });

  it('a Twilio error carries status and code, never the credentials', async () => {
    const api = createTwilioBundleApi({
      accountSid: 'AC1',
      authToken: 'secret',
      fetchImpl: () =>
        Promise.resolve(
          new Response(JSON.stringify({ code: 21615, message: 'Address cannot be validated' }), {
            status: 400,
          })
        ),
    });
    const error = await api
      .createAddress({
        customerName: 'A',
        street: 'S 1',
        city: 'Berlin',
        region: 'Berlin',
        postalCode: '10115',
        friendlyName: 'x',
      })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TwilioApiError);
    expect((error as TwilioApiError).status).toBe(400);
    expect((error as TwilioApiError).code).toBe(21615);
    expect(String((error as Error).message)).not.toContain('secret');
  });
});

describe('cleanup', () => {
  it('an object is old enough after its time, never without a date', () => {
    const day = 24 * 60 * 60 * 1000;
    expect(isExpired('2026-12-01T08:00:00.000Z', day, NOW)).toBe(true);
    expect(isExpired('2026-12-03T08:00:00.000Z', day, NOW)).toBe(false);
    expect(isExpired(null, day, NOW)).toBe(false);
    expect(isExpired('kein datum', day, NOW)).toBe(false);
  });
});

describe('mails to the customer (0054)', () => {
  const ORG = '00000000-0000-4000-8000-0000000000aa';
  const USER = '00000000-0000-4000-8000-0000000000u1';
  function mailSetup() {
    const db = createMemoryDb({
      organizations: [{ id: ORG, name: 'Chef Catering' }],
      number_bundles: [
        {
          id: 'b-refused',
          org_id: ORG,
          area_code: '30',
          status: 'needs_changes',
          problem: 'Die Vorprüfung …\n– Proof of Address – Address: wrong',
          submitted_by: USER,
          decision_mail_at: null,
          decided_at: NOW.toISOString(),
        },
        {
          id: 'b-open',
          org_id: ORG,
          area_code: '40',
          status: 'in_review',
          problem: null,
          submitted_by: USER,
          decision_mail_at: null,
        },
        {
          id: 'b-withdrawn',
          org_id: ORG,
          area_code: '89',
          status: 'rejected',
          problem: 'Nein.',
          submitted_by: USER,
          decision_mail_at: null,
          decided_at: NOW.toISOString(),
        },
      ],
      phone_numbers: [
        { id: 'pn-30', org_id: ORG, status: 'requested', bundle_id: 'b-refused' },
        {
          id: 'pn-active',
          org_id: ORG,
          status: 'active',
          e164: '+4930123456',
          channel_id: 'ch-1',
          requested_by: USER,
          activation_mail_at: null,
          activated_at: NOW.toISOString(),
        },
        {
          id: 'pn-old',
          org_id: ORG,
          status: 'active',
          e164: '+4951199',
          channel_id: null,
          requested_by: USER,
          activation_mail_at: '2026-11-01T00:00:00.000Z',
        },
      ],
    });
    const sent: { to: string | string[]; subject: string; text: string }[] = [];
    const deps = {
      supabase: db.client,
      logger: { info: () => undefined, error: () => undefined, warn: () => undefined } as never,
      from: 'Zendori <noreply@zendori.example>',
      appUrl: 'https://app.zendori.example',
      getUserEmail: () => Promise.resolve('clara@chef-catering.de'),
      send: (params: { to: string | string[]; subject: string; text: string }) => {
        sent.push(params);
        return Promise.resolve({});
      },
      now: () => NOW,
    };
    return { db, sent, deps };
  }

  it('a refused proof: one mail with the reason and the way back into the form', async () => {
    const { db, sent, deps } = mailSetup();
    expect(await sendProofMails(deps)).toBe(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.subject).toBe('Ihr Nachweis für die Vorwahl 030 braucht eine Korrektur');
    expect(sent[0]?.text).toContain('Proof of Address – Address: wrong');
    expect(sent[0]?.text).toContain(
      'https://app.zendori.example/settings/phone-numbers?org=00000000-0000-4000-8000-0000000000aa&panel=documents&id=pn-30'
    );
    // taken: never twice
    expect(await sendProofMails(deps)).toBe(0);
    expect(sent).toHaveLength(1);
    // a proof still in review gets nothing; a withdrawn request is taken but not mailed
    const rows = db.rows('number_bundles');
    expect(rows.find((r) => r.id === 'b-open')?.decision_mail_at).toBeNull();
    expect(rows.find((r) => r.id === 'b-withdrawn')?.decision_mail_at).toBe(NOW.toISOString());
  });

  it('a number set up: one mail to whoever requested it, with the channel link', async () => {
    const { sent, deps } = mailSetup();
    expect(await sendActivationMails(deps)).toBe(1);
    expect(sent[0]?.subject).toBe('Ihre Telefonnummer +4930123456 ist eingerichtet');
    expect(sent[0]?.text).toContain(
      'https://app.zendori.example/settings/channels/ch-1?org=00000000-0000-4000-8000-0000000000aa'
    );
    expect(await sendActivationMails(deps)).toBe(0);
  });

  it('without a sender nothing is taken', async () => {
    const { db, sent, deps } = mailSetup();
    expect(await sendProofMails({ ...deps, from: undefined })).toBe(0);
    expect(sent).toHaveLength(0);
    expect(
      db.rows('number_bundles').find((r) => r.id === 'b-refused')?.decision_mail_at
    ).toBeNull();
  });
});
