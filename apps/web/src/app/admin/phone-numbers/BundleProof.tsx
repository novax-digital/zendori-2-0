import {
  BUNDLE_DOCUMENT_FILES,
  BUNDLE_DOCUMENT_KIND_LABELS,
  OPERATOR_LOCAL_AREA,
  type BundleDocumentKind,
  type NumberBundleStatus,
} from '@zendori/core';
import Button from '@/components/ui/Button';
import Callout from '@/components/ui/Callout';
import { Field } from '@/components/ui/Field';
import { Property, PropertyList } from '@/components/ui/Layout';
import AdminForm from './AdminForm';
import { decideNumberBundle } from './actions';

// The customer's proof for a landline number with their own area code, in the
// order drawer of Admin → Telefonnummern (Phase 17a,
// docs/concept-customer-bundle.md). In 17a the operator builds the Twilio
// bundle by hand from what is shown here (Twilio console → Regulatory
// Compliance → Bundles → "Germany: Local - Business") and records the result:
// the bundle SID when Twilio approved it, or the reason when it rejected it.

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
}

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
      <Callout tone="warn" title="Nachweis abgelehnt — wartet auf neue Unterlagen">
        {bundle.problem ?? 'Ohne Begründung.'}
      </Callout>
    );
  }

  const files = BUNDLE_DOCUMENT_FILES[bundle.document_kind];
  return (
    <div className="stack bp-proof">
      <Callout title={`Nachweis für 0${areaCode} eingereicht`}>
        Mit diesen Angaben in der Twilio-Konsole ein Bundle „Germany: Local - Business“ anlegen
        (Endnutzer, Adresse, Dokument) und einreichen. Wenn Twilio entschieden hat, das Ergebnis
        hier eintragen; die Unterlagen werden danach gelöscht.
      </Callout>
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
      <AdminForm action={decideNumberBundle} className="stack bp-decide">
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
      </AdminForm>
      <AdminForm action={decideNumberBundle} className="stack bp-decide">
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
      </AdminForm>
    </div>
  );
}
