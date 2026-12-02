import { z } from 'zod';
import { TwilioApiError } from './api.js';

// Twilio Regulatory Compliance (v2, "Public Beta") for a customer's own
// bundle (Phase 17b, docs/concept-customer-bundle.md): address, end user,
// supporting documents with their files, the bundle itself, its items, the
// pre-check (evaluation) and the review status. Thin, fetch-based, zod-parsed
// at the boundary; fetch and the base URLs are injectable for tests.
//
// What a German local business bundle needs was read from Twilio's regulation
// on 2026-12-02 and mirrors the operator's own approved bundle: one end user
// (business_name, business_registration_number, business_website, email,
// first_name, last_name) and one register excerpt with address_sids,
// business_name, business_registration_number — or a trade licence (name and
// address) plus a tax office letter (registration number).

export interface BundleApiOptions {
  accountSid: string;
  authToken: string;
  fetchImpl?: typeof fetch;
  apiBase?: string;
  numbersBase?: string;
  uploadBase?: string;
}

const sidSchema = z.object({ sid: z.string().min(2) });
const bundleSchema = z.object({
  sid: z.string(),
  status: z.string(),
  friendly_name: z.string().nullish(),
  email: z.string().nullish(),
});
const bundleListSchema = z.object({ results: z.array(bundleSchema) });
const assignmentListSchema = z.object({
  results: z.array(z.object({ object_sid: z.string() })),
});
const invalidSchema = z.object({
  friendly_name: z.string().nullish(),
  failure_reason: z.string().nullish(),
});
const evaluationSchema = z.object({
  status: z.string(),
  results: z
    .array(
      z.object({
        passed: z.boolean().nullish(),
        friendly_name: z.string().nullish(),
        requirement_friendly_name: z.string().nullish(),
        failure_reason: z.string().nullish(),
        invalid: z.array(invalidSchema).nullish(),
      })
    )
    .nullish(),
});
const evaluationListSchema = z.object({ results: z.array(evaluationSchema) });
const supportingDocumentSchema = z.object({
  sid: z.string(),
  status: z.string().nullish(),
  failure_reason: z.string().nullish(),
});

export type TwilioEvaluation = z.infer<typeof evaluationSchema>;

export interface AddressInput {
  customerName: string;
  street: string;
  city: string;
  region: string;
  postalCode: string;
  friendlyName: string;
}

export interface EndUserInput {
  friendlyName: string;
  businessName: string;
  registrationNumber: string;
  website: string | null;
  firstName: string;
  lastName: string;
  email: string;
}

export interface DocumentInput {
  friendlyName: string;
  /** commercial_registrar_excerpt | trade_license | tax_document */
  type: string;
  attributes: Record<string, unknown>;
  file: { bytes: Uint8Array; mime: string; filename: string };
}

export interface TwilioBundleApi {
  createAddress(input: AddressInput): Promise<string>;
  createEndUser(input: EndUserInput): Promise<string>;
  createDocument(input: DocumentInput): Promise<string>;
  /** Our bundle for this row, by its friendly name (crash between create and save). */
  findBundle(friendlyName: string): Promise<string | null>;
  createBundle(input: { friendlyName: string; email: string; isTest?: boolean }): Promise<string>;
  assignedItems(bundleSid: string): Promise<string[]>;
  assignItem(bundleSid: string, objectSid: string): Promise<void>;
  evaluate(bundleSid: string): Promise<TwilioEvaluation>;
  latestEvaluation(bundleSid: string): Promise<TwilioEvaluation | null>;
  submit(bundleSid: string): Promise<void>;
  bundleStatus(bundleSid: string): Promise<{ status: string; email: string | null }>;
  documentFailure(documentSid: string): Promise<string | null>;
  deleteBundle(bundleSid: string): Promise<void>;
}

async function twilioError(res: Response, what: string): Promise<TwilioApiError> {
  const text = await res.text();
  let code: number | null = null;
  let message = text.slice(0, 300);
  try {
    const body = JSON.parse(text) as { code?: number; message?: string };
    code = typeof body.code === 'number' ? body.code : null;
    if (typeof body.message === 'string') message = body.message;
  } catch {
    // keep the raw (truncated) text
  }
  return new TwilioApiError(res.status, code, `${what}: ${message}`);
}

export function createTwilioBundleApi(options: BundleApiOptions): TwilioBundleApi {
  const fetchImpl = options.fetchImpl ?? fetch;
  const apiBase = (options.apiBase ?? 'https://api.twilio.com').replace(/\/+$/, '');
  const numbersBase = (options.numbersBase ?? 'https://numbers.twilio.com').replace(/\/+$/, '');
  const uploadBase = (options.uploadBase ?? 'https://numbers-upload.twilio.com').replace(
    /\/+$/,
    ''
  );
  const regulatory = `${numbersBase}/v2/RegulatoryCompliance`;
  const auth = `Basic ${Buffer.from(`${options.accountSid}:${options.authToken}`).toString('base64')}`;

  async function call(
    url: string,
    what: string,
    init: { method?: string; form?: Record<string, string>; body?: FormData } = {}
  ): Promise<unknown> {
    const headers: Record<string, string> = { Authorization: auth };
    let body: string | FormData | undefined;
    if (init.form) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      body = new URLSearchParams(init.form).toString();
    } else if (init.body) {
      body = init.body;
    }
    const res = await fetchImpl(url, {
      method: init.method ?? (body ? 'POST' : 'GET'),
      headers,
      ...(body !== undefined ? { body } : {}),
    });
    if (!res.ok) throw await twilioError(res, what);
    if (res.status === 204) return null;
    return res.json();
  }

  return {
    async createAddress(input) {
      const data = await call(
        `${apiBase}/2010-04-01/Accounts/${options.accountSid}/Addresses.json`,
        'Twilio-Adresse',
        {
          form: {
            CustomerName: input.customerName,
            Street: input.street,
            City: input.city,
            Region: input.region,
            PostalCode: input.postalCode,
            IsoCountry: 'DE',
            FriendlyName: input.friendlyName,
          },
        }
      );
      return sidSchema.parse(data).sid;
    },

    async createEndUser(input) {
      const attributes: Record<string, string> = {
        business_name: input.businessName,
        business_registration_number: input.registrationNumber,
        first_name: input.firstName,
        last_name: input.lastName,
        email: input.email,
      };
      if (input.website) attributes.business_website = input.website;
      const data = await call(`${regulatory}/EndUsers`, 'Twilio-Endnutzer', {
        form: {
          FriendlyName: input.friendlyName,
          Type: 'business',
          Attributes: JSON.stringify(attributes),
        },
      });
      return sidSchema.parse(data).sid;
    },

    async createDocument(input) {
      // a document WITH a file goes to the upload host, as multipart form data
      const form = new FormData();
      form.set('FriendlyName', input.friendlyName);
      form.set('Type', input.type);
      form.set('Attributes', JSON.stringify(input.attributes));
      form.set(
        'File',
        new Blob([input.file.bytes], { type: input.file.mime }),
        input.file.filename
      );
      const data = await call(
        `${uploadBase}/v2/RegulatoryCompliance/SupportingDocuments`,
        'Twilio-Dokument',
        {
          body: form,
        }
      );
      return sidSchema.parse(data).sid;
    },

    async findBundle(friendlyName) {
      const query = new URLSearchParams({ FriendlyName: friendlyName, PageSize: '20' });
      const data = bundleListSchema.parse(
        await call(`${regulatory}/Bundles?${query.toString()}`, 'Twilio-Bundle-Suche')
      );
      return data.results.find((bundle) => bundle.friendly_name === friendlyName)?.sid ?? null;
    },

    async createBundle({ friendlyName, email, isTest }) {
      const form: Record<string, string> = {
        FriendlyName: friendlyName,
        Email: email,
        IsoCountry: 'DE',
        NumberType: 'local',
        EndUserType: 'business',
      };
      if (isTest) form.IsTest = 'true';
      return sidSchema.parse(await call(`${regulatory}/Bundles`, 'Twilio-Bundle', { form })).sid;
    },

    async assignedItems(bundleSid) {
      const data = assignmentListSchema.parse(
        await call(
          `${regulatory}/Bundles/${bundleSid}/ItemAssignments?PageSize=50`,
          'Twilio-Zuordnungen'
        )
      );
      return data.results.map((item) => item.object_sid);
    },

    async assignItem(bundleSid, objectSid) {
      await call(`${regulatory}/Bundles/${bundleSid}/ItemAssignments`, 'Twilio-Zuordnung', {
        form: { ObjectSid: objectSid },
      });
    },

    async evaluate(bundleSid) {
      return evaluationSchema.parse(
        await call(`${regulatory}/Bundles/${bundleSid}/Evaluations`, 'Twilio-Vorprüfung', {
          method: 'POST',
          form: {},
        })
      );
    },

    async latestEvaluation(bundleSid) {
      const data = evaluationListSchema.parse(
        await call(
          `${regulatory}/Bundles/${bundleSid}/Evaluations?PageSize=1`,
          'Twilio-Vorprüfungen'
        )
      );
      return data.results[0] ?? null;
    },

    async submit(bundleSid) {
      await call(`${regulatory}/Bundles/${bundleSid}`, 'Twilio-Einreichen', {
        form: { Status: 'pending-review' },
      });
    },

    async bundleStatus(bundleSid) {
      const data = bundleSchema.parse(
        await call(`${regulatory}/Bundles/${bundleSid}`, 'Twilio-Bundle-Status')
      );
      return { status: data.status, email: data.email ?? null };
    },

    async documentFailure(documentSid) {
      const data = supportingDocumentSchema.parse(
        await call(`${regulatory}/SupportingDocuments/${documentSid}`, 'Twilio-Dokument-Status')
      );
      return data.failure_reason ?? null;
    },

    async deleteBundle(bundleSid) {
      await call(`${regulatory}/Bundles/${bundleSid}`, 'Twilio-Bundle löschen', {
        method: 'DELETE',
      });
    },
  };
}

/**
 * What Twilio's pre-check (or a review) found wrong, as lines the customer can
 * act on. Twilio writes English; the requirement's name stays in front so the
 * line can be placed. Empty = nothing specific.
 */
export function evaluationProblems(evaluation: TwilioEvaluation | null): string[] {
  if (!evaluation?.results) return [];
  const lines: string[] = [];
  for (const result of evaluation.results) {
    if (result.passed) continue;
    const name = result.requirement_friendly_name ?? result.friendly_name ?? 'Anforderung';
    const details = (result.invalid ?? [])
      .map((entry) => [entry.friendly_name, entry.failure_reason].filter(Boolean).join(': '))
      .filter((line) => line !== '');
    if (details.length > 0) for (const detail of details) lines.push(`${name} – ${detail}`);
    else if (result.failure_reason) lines.push(`${name} – ${result.failure_reason}`);
    else lines.push(name);
  }
  return [...new Set(lines)];
}
