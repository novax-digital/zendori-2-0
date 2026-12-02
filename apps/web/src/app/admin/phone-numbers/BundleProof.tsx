import {
  BUNDLE_DOCUMENT_FILE_NAMES,
  BUNDLE_DOCUMENT_KIND_LABELS,
  OPERATOR_LOCAL_AREA,
  type BundleDocumentKind,
  type NumberBundleStatus,
} from '@zendori/core';
import Button from '@/components/ui/Button';
import Callout from '@/components/ui/Callout';
import { Field } from '@/components/ui/Field';
import { Property, PropertyList } from '@/components/ui/Layout';
import ActionForm from '@/components/ActionForm';
import { decideNumberBundle, retryNumberBundle } from './actions';

// The customer's proof for a landline number with their own area code, in the
// order drawer of Admin → Telefonnummern (Phase 17, docs/concept-customer-bundle.md).
// Since 17b the worker builds the Twilio bundle, lets Twilio pre-check it,
// submits it and follows the review; this panel shows where it stands, offers
// "Erneut versuchen" after a technical failure, and keeps recording Twilio's
// decision by hand as a fallback (e.g. a bundle handled in the Twilio console).

export interface AdminBundle {
  id: string;
  status: NumberBundleStatus;
  area_code: string;
  business_name: string;
  registration_number: string;
  website: string | null;
  rep_first_name: string;
  rep_last_name: string;
  rep_email: string;
  street: string;
  postal_code: string;
  city: string;
  region: string;
  document_kind: BundleDocumentKind;
  documents_deleted_at: string | null;
  twilio_bundle_sid: string | null;
  problem: string | null;
  created_at: string;
  submitted_at: string | null;
  last_error: string | null;
}

const when = (iso: string | null): string =>
  iso
    ? new Intl.DateTimeFormat('de-DE', {
        dateStyle: 'medium',
        timeStyle: 'short',
        timeZone: 'Europe/Berlin',
      }).format(new Date(iso))
    : '—';

export default function BundleProof({
  phoneNumberId,
  areaCode,
  bundle,
  documentLinks,
}: {
  phoneNumberId: string;
  areaCode: string;
  bundle: AdminBundle | null;
  /** Short-lived signed links, in the order of BUNDLE_DOCUMENT_FILES. */
  documentLinks: string[];
}) {
  if (!bundle) {
    return (
      <Callout tone="warn" title={`Vorwahl 0${areaCode}: der Nachweis des Kunden fehlt`}>
        Unser Bundle deckt nur {OPERATOR_LOCAL_AREA.city} (0{OPERATOR_LOCAL_AREA.areaCode}) ab. Der
        Kunde reicht seine Unterlagen unter Einstellungen → Telefonnummern ein. Oder die Vorwahl
        leeren, dann wird es eine Nummer aus {OPERATOR_LOCAL_AREA.city}.
      </Callout>
    );
  }
  if (bundle.status === 'approved') {
    return (
      <Callout tone="success" title={`Nachweis für 0${areaCode} freigegeben`}>
        Gekauft wird mit dem Bundle des Kunden{' '}
        <span className="mono">{bundle.twilio_bundle_sid}</span> und dessen Adresse.
      </Callout>
    );
  }
  if (bundle.status === 'rejected' || bundle.status === 'needs_changes') {
    return (
      <Callout
        tone="warn"
        title={
          bundle.status === 'needs_changes'
            ? 'Vorprüfung bemängelt — wartet auf neue Unterlagen'
            : 'Nachweis abgelehnt — wartet auf neue Unterlagen'
        }
      >
        <span className="bp-problem">{bundle.problem ?? 'Ohne Begründung.'}</span>
      </Callout>
    );
  }

  const files = BUNDLE_DOCUMENT_FILE_NAMES[bundle.document_kind];
  const state =
    bundle.status === 'in_review' ? (
      <Callout title={`Nachweis für 0${areaCode} liegt bei Twilio zur Prüfung`}>
        Eingereicht am {when(bundle.submitted_at)} als{' '}
        <span className="mono">{bundle.twilio_bundle_sid}</span>. Zendori fragt alle 30 Minuten nach
        und trägt das Ergebnis selbst ein.
        {bundle.last_error ? ` Letzte Abfrage fehlgeschlagen: ${bundle.last_error}` : ''}
      </Callout>
    ) : bundle.status === 'failed' ? (
      <Callout tone="danger" title="Twilio-Bündel: technischer Fehler">
        {bundle.last_error ?? 'Ohne Meldung.'} Bereits Angelegtes wird beim nächsten Versuch
        übernommen.
      </Callout>
    ) : (
      <Callout title={`Nachweis für 0${areaCode} eingereicht`}>
        {bundle.status === 'building'
          ? 'Der Worker legt das Bündel gerade bei Twilio an …'
          : 'Der Worker legt das Bündel gleich bei Twilio an, lässt es vorprüfen und reicht es ein.'}
      </Callout>
    );
  return (
    <div className="stack bp-proof">
      {state}
      {bundle.status === 'failed' ? (
        <ActionForm action={retryNumberBundle}>
          <input type="hidden" name="bundleId" value={bundle.id} />
          <input type="hidden" name="phoneNumberId" value={phoneNumberId} />
          <Button type="submit" size="sm" variant="primary">
            Erneut versuchen
          </Button>
        </ActionForm>
      ) : null}
      <PropertyList>
        <Property label="Firma">{bundle.business_name}</Property>
        <Property label="Registernummer">{bundle.registration_number}</Property>
        {bundle.website ? <Property label="Website">{bundle.website}</Property> : null}
        <Property label="Vertreten durch">
          {bundle.rep_first_name} {bundle.rep_last_name} · {bundle.rep_email}
        </Property>
        <Property label="Anschrift">
          {bundle.street}, {bundle.postal_code} {bundle.city} ({bundle.region})
        </Property>
        <Property label="Nachweis">{BUNDLE_DOCUMENT_KIND_LABELS[bundle.document_kind]}</Property>
      </PropertyList>
      {bundle.documents_deleted_at ? (
        <p className="muted small">Die Dokumente sind bereits gelöscht.</p>
      ) : (
        <ul className="bp-docs">
          {files.map((label, index) =>
            documentLinks[index] ? (
              <li key={label}>
                <a href={documentLinks[index]} target="_blank" rel="noreferrer">
                  {label} öffnen
                </a>
              </li>
            ) : (
              <li key={label} className="muted">
                {label}: nicht abrufbar
              </li>
            )
          )}
        </ul>
      )}
      <details className="bp-manual">
        <summary>Ergebnis von Hand eintragen (z. B. in der Twilio-Konsole entschieden)</summary>
        <ActionForm action={decideNumberBundle} className="stack bp-decide">
          <input type="hidden" name="decision" value="approve" />
          <input type="hidden" name="bundleId" value={bundle.id} />
          <input type="hidden" name="phoneNumberId" value={phoneNumberId} />
          <Field
            label="Twilio hat freigegeben: Bundle-SID"
            htmlFor="bp-sid"
            help="Aus der Twilio-Konsole, beginnt mit BU."
          >
            <input
              id="bp-sid"
              name="bundleSid"
              type="text"
              className="mono"
              maxLength={34}
              placeholder="BU…"
              autoComplete="off"
            />
          </Field>
          <div>
            <Button type="submit" size="sm">
              Als freigegeben eintragen
            </Button>
          </div>
        </ActionForm>
        <ActionForm action={decideNumberBundle} className="stack bp-decide">
          <input type="hidden" name="decision" value="reject" />
          <input type="hidden" name="bundleId" value={bundle.id} />
          <input type="hidden" name="phoneNumberId" value={phoneNumberId} />
          <Field
            label="Twilio hat abgelehnt: Grund für den Kunden"
            htmlFor="bp-reason"
            help="So formulieren, dass der Kunde weiß, was er ändern muss."
          >
            <textarea id="bp-reason" name="reason" rows={3} maxLength={1000} />
          </Field>
          <div>
            <Button type="submit" size="sm">
              Als abgelehnt eintragen
            </Button>
          </div>
        </ActionForm>
      </details>
    </div>
  );
}
