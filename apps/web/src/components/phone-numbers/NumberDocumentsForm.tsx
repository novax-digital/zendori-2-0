'use client';

// "Unterlagen einreichen" for a landline number with the customer's own area
// code (Phase 17a, docs/concept-customer-bundle.md). The files go straight
// from the browser into the private bucket (signed upload URLs from
// prepareNumberDocuments — a file of up to 5 MB does not fit through a server
// action); submitNumberDocuments then checks what arrived and records it.
//
// Everything the person typed stays in the form when something goes wrong:
// errors come back as data and are shown here; only success leaves the page
// (a redirect rebuilds it — CLAUDE.md §12).
import { useRef, useState, type FormEvent } from 'react';
// client-safe subpath: the @zendori/core barrel pulls node:crypto
import {
  BUNDLE_DOCUMENT_FILES,
  BUNDLE_DOCUMENT_KIND_LABELS,
  GERMAN_REGIONS,
  MAX_BUNDLE_DOCUMENT_BYTES,
  type BundleDocumentKind,
} from '@zendori/core/number-bundles';
import { createSupabaseBrowserClient } from '@/lib/supabase/client';
import Callout from '@/components/ui/Callout';
import { Field } from '@/components/ui/Field';
import {
  prepareNumberDocuments,
  submitNumberDocuments,
} from '@/app/settings/phone-numbers/documents-actions';

const BUCKET = 'number-documents';
const ACCEPT = '.pdf,.jpg,.jpeg,.png,application/pdf,image/jpeg,image/png';

export interface NumberDocumentsPrefill {
  businessName: string;
  street: string;
  postalCode: string;
  city: string;
}

export default function NumberDocumentsForm({
  formId,
  orgId,
  phoneNumberId,
  areaCode,
  prefill,
}: {
  formId: string;
  orgId: string;
  phoneNumberId: string;
  /** Without the trunk zero, e.g. "30". */
  areaCode: string;
  prefill: NumberDocumentsPrefill;
}) {
  const [kind, setKind] = useState<BundleDocumentKind>('register_excerpt');
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const busy = useRef(false);
  const errorRef = useRef<HTMLDivElement>(null);
  const fileLabels = BUNDLE_DOCUMENT_FILES[kind];

  const fail = (message: string): void => {
    setError(message);
    // the message sits at the top of a long form
    requestAnimationFrame(() => errorRef.current?.scrollIntoView({ block: 'nearest' }));
  };

  async function onSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy.current) return;
    const form = event.currentTarget;
    // read the fields NOW: while the upload runs the fieldsets are disabled, and
    // disabled fields are left out of a FormData
    const data = new FormData(form);
    const files = fileLabels.map(
      (_, index) =>
        (form.elements.namedItem(`file${index + 1}`) as HTMLInputElement | null)?.files?.[0] ?? null
    );
    const missing = files.findIndex((file) => file === null);
    if (missing >= 0) {
      fail(`Bitte noch hochladen: ${fileLabels[missing]}.`);
      return;
    }
    const chosen = files as File[];
    const tooBig = chosen.find((file) => file.size > MAX_BUNDLE_DOCUMENT_BYTES);
    if (tooBig) {
      fail(`„${tooBig.name}“ ist größer als 5 MB.`);
      return;
    }
    // checked here so nothing is uploaded for a form that cannot go through
    if (!(form.elements.namedItem('consent') as HTMLInputElement | null)?.checked) {
      fail('Bitte bestätige, dass du die Unterlagen für die Firma einreichen darfst.');
      return;
    }

    busy.current = true;
    setPending(true);
    setError(null);
    try {
      const prepared = await prepareNumberDocuments({
        org: orgId,
        phoneNumberId,
        files: chosen.map((file) => ({ size: file.size })),
      });
      if ('error' in prepared) {
        fail(prepared.error);
        return;
      }
      const supabase = createSupabaseBrowserClient();
      for (let index = 0; index < prepared.uploads.length; index += 1) {
        const upload = prepared.uploads[index]!;
        const { error: uploadError } = await supabase.storage
          .from(BUCKET)
          .uploadToSignedUrl(upload.path, upload.token, chosen[index]!, {
            contentType: chosen[index]!.type || 'application/octet-stream',
          });
        if (uploadError) {
          fail(
            /mime|type/i.test(uploadError.message)
              ? 'Bitte nur PDF, JPG oder PNG hochladen.'
              : 'Eine Datei ließ sich nicht hochladen. Bitte noch einmal.'
          );
          return;
        }
      }
      // the files went to storage — only their places travel with the form
      for (let index = 0; index < fileLabels.length; index += 1) data.delete(`file${index + 1}`);
      data.set('uploads', JSON.stringify(prepared.uploads.map((upload) => upload.path)));
      // on success this leaves the page (redirect); otherwise it answers
      const result = await submitNumberDocuments(data);
      if (result?.error) fail(result.error);
    } catch (thrown) {
      // the redirect of a successful submit arrives as a thrown signal
      if (thrown && typeof thrown === 'object' && 'digest' in thrown) throw thrown;
      fail('Das hat gerade nicht geklappt. Bitte noch einmal.');
    } finally {
      busy.current = false;
      setPending(false);
    }
  }

  return (
    <form id={formId} className="stack" onSubmit={(event) => void onSubmit(event)} noValidate>
      <input type="hidden" name="org" value={orgId} />
      <input type="hidden" name="phoneNumberId" value={phoneNumberId} />
      {/* hidden while empty: an empty block would still take a gap in the stack */}
      <div ref={errorRef} hidden={!error}>
        {error ? <Callout tone="danger">{error}</Callout> : null}
      </div>
      <p className="muted small">
        Eine Festnetznummer mit der Vorwahl 0{areaCode} gibt es nur mit einer Firmenadresse in
        diesem Ortsnetz. Wir reichen deine Angaben und den Nachweis bei unserem Telefonie-Anbieter
        ein; die Prüfung dauert meist einige Werktage.
      </p>

      <fieldset className="stack nd-group" disabled={pending}>
        <legend>Deine Firma</legend>
        <Field label="Firmenname, wie im Register" htmlFor="nd-business">
          <input
            id="nd-business"
            name="businessName"
            type="text"
            required
            maxLength={200}
            defaultValue={prefill.businessName}
            autoComplete="organization"
          />
        </Field>
        <Field
          label="Registernummer"
          htmlFor="nd-registration"
          help="Die Nummer aus dem Handelsregister (z. B. HRB 12345). Ohne Eintrag im Handelsregister: deine Steuernummer."
        >
          <input
            id="nd-registration"
            name="registrationNumber"
            type="text"
            required
            maxLength={60}
          />
        </Field>
        <Field label="Website (optional)" htmlFor="nd-website">
          <input
            id="nd-website"
            name="website"
            type="text"
            inputMode="url"
            maxLength={300}
            placeholder="www.deine-firma.de"
            autoComplete="url"
          />
        </Field>
      </fieldset>

      <fieldset className="stack nd-group" disabled={pending}>
        <legend>Anschrift im Ortsnetz 0{areaCode}</legend>
        <p className="muted small">
          Wie im Nachweis, kein Postfach. Sie muss im Ortsnetz der Vorwahl liegen.
        </p>
        <Field label="Straße und Hausnummer" htmlFor="nd-street">
          <input
            id="nd-street"
            name="street"
            type="text"
            required
            maxLength={200}
            defaultValue={prefill.street}
            autoComplete="street-address"
          />
        </Field>
        <div className="nd-row">
          <Field label="PLZ" htmlFor="nd-postal">
            <input
              id="nd-postal"
              name="postalCode"
              type="text"
              inputMode="numeric"
              required
              maxLength={5}
              defaultValue={prefill.postalCode}
              autoComplete="postal-code"
            />
          </Field>
          <Field label="Ort" htmlFor="nd-city">
            <input
              id="nd-city"
              name="city"
              type="text"
              required
              maxLength={100}
              defaultValue={prefill.city}
              autoComplete="address-level2"
            />
          </Field>
        </div>
        <Field label="Bundesland" htmlFor="nd-region">
          <select id="nd-region" name="region" required defaultValue="">
            <option value="" disabled>
              Bitte wählen
            </option>
            {GERMAN_REGIONS.map((region) => (
              <option key={region} value={region}>
                {region}
              </option>
            ))}
          </select>
        </Field>
      </fieldset>

      <fieldset className="stack nd-group" disabled={pending}>
        <legend>Vertretungsberechtigte Person</legend>
        <div className="nd-row">
          <Field label="Vorname" htmlFor="nd-first">
            <input
              id="nd-first"
              name="repFirstName"
              type="text"
              required
              maxLength={100}
              autoComplete="given-name"
            />
          </Field>
          <Field label="Nachname" htmlFor="nd-last">
            <input
              id="nd-last"
              name="repLastName"
              type="text"
              required
              maxLength={100}
              autoComplete="family-name"
            />
          </Field>
        </div>
        <Field
          label="Geschäftliche E-Mail"
          htmlFor="nd-email"
          help="Am besten eine Adresse mit der Domain deiner Firma."
        >
          <input
            id="nd-email"
            name="repEmail"
            type="email"
            required
            maxLength={254}
            autoComplete="email"
          />
        </Field>
      </fieldset>

      <fieldset className="stack nd-group" disabled={pending}>
        <legend>Nachweis</legend>
        <div className="option-group" role="radiogroup" aria-label="Art des Nachweises">
          {(Object.keys(BUNDLE_DOCUMENT_FILES) as BundleDocumentKind[]).map((value) => (
            <label key={value} className="option">
              <input
                type="radio"
                name="documentKind"
                value={value}
                checked={kind === value}
                onChange={() => setKind(value)}
              />
              <span className="option-text">
                <span className="option-title">{BUNDLE_DOCUMENT_KIND_LABELS[value]}</span>
                <span className="option-help">
                  {value === 'register_excerpt'
                    ? 'Ein Auszug, der Firmenname, Registernummer und Anschrift zeigt.'
                    : 'Für Betriebe ohne Eintrag im Handelsregister: beide Schreiben.'}
                </span>
              </span>
            </label>
          ))}
        </div>
        {fileLabels.map((label, index) => (
          <Field
            key={`${kind}-${index}`}
            label={label}
            htmlFor={`nd-file${index + 1}`}
            help="PDF, JPG oder PNG, höchstens 5 MB."
          >
            <input
              id={`nd-file${index + 1}`}
              name={`file${index + 1}`}
              type="file"
              accept={ACCEPT}
              required
            />
          </Field>
        ))}
      </fieldset>

      <label className="check-row nd-consent">
        <input type="checkbox" name="consent" required disabled={pending} />
        <span>
          Ich darf diese Unterlagen für die Firma einreichen. Sie gehen zur Prüfung an unseren
          Telefonie-Anbieter Twilio (USA) und von dort an die zuständige Stelle.
        </span>
      </label>
      {pending ? (
        <p className="muted small" role="status">
          Wird hochgeladen …
        </p>
      ) : null}
    </form>
  );
}
