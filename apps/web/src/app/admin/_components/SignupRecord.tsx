// The registration record of a self-registered organization (Phase 16b,
// migration 0051), in the rail of the customer's billing page: who signed up
// when, which documents were accepted, and whether the test phase is still
// running. An organization the operator created has no such record — the block
// is then not rendered at all.
import { z } from 'zod';
import {
  legalDocumentSchema,
  type FreeUsage,
  type LegalDocument,
  type SupabaseClient,
} from '@zendori/core';
import Badge from '@/components/ui/Badge';
import { Property, PropertyList } from '@/components/ui/Layout';

export interface SignupRecordData {
  name: string;
  email: string;
  company: string;
  /** When the box was ticked. */
  acceptedAt: string;
  /** What was linked next to the box, as stored. */
  documents: LegalDocument[];
  /** When the link was used: account and organization exist since then. */
  completedAt: string;
}

/** The confirmed sign-up of one organization; null = none (or before 0051). */
export async function loadSignupRecord(
  admin: SupabaseClient,
  orgId: string
): Promise<SignupRecordData | null> {
  const { data, error } = await admin
    .from('signups')
    .select('name, email, company, accepted_at, accepted_documents, completed_at')
    .eq('org_id', orgId)
    .maybeSingle();
  // before 0051 the table is missing; an unreadable record shows nothing
  if (error) return null;
  const row = data as {
    name: string;
    email: string;
    company: string;
    accepted_at: string;
    accepted_documents: unknown;
    completed_at: string | null;
  } | null;
  if (!row || row.completed_at === null) return null;
  const documents = z.array(legalDocumentSchema).safeParse(row.accepted_documents);
  return {
    name: row.name,
    email: row.email,
    company: row.company,
    acceptedAt: row.accepted_at,
    documents: documents.success ? documents.data : [],
    completedAt: row.completed_at,
  };
}

/** Date and time in German, Berlin time — a consent needs its exact moment. */
function formatMoment(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return `${date.toLocaleString('de-DE', {
    timeZone: 'Europe/Berlin',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })} Uhr`;
}

export default function SignupRecord({
  record,
  free,
}: {
  record: SignupRecordData;
  /** Until when this organization's usage is free (billing_free_until). */
  free: FreeUsage;
}) {
  return (
    <div className="rail-section">
      <h2>Anmeldung</h2>
      <PropertyList>
        <Property label="Selbst registriert">{formatMoment(record.completedAt)}</Property>
        <Property label="Von">
          {record.name}
          <br />
          <span className="muted">{record.email}</span>
        </Property>
        <Property label="Zugestimmt">
          {formatMoment(record.acceptedAt)}
          {record.documents.length > 0 ? (
            <>
              <br />
              {record.documents.map((document, index) => (
                <span key={document.key}>
                  {index === 0 ? '' : ', '}
                  <a href={document.url} target="_blank" rel="noopener noreferrer">
                    {document.label}
                  </a>
                </span>
              ))}
            </>
          ) : null}
        </Property>
        <Property label="Testphase">
          {free.kind === 'open' ? (
            <>
              <Badge tone="info">läuft</Badge>{' '}
              <span className="muted">Noch kein Kanal live, nichts wird berechnet.</span>
            </>
          ) : free.kind === 'until' ? (
            <>Beendet am {formatMoment(free.iso)} (erster Kanal live)</>
          ) : (
            <span className="muted">Keine</span>
          )}
        </Property>
      </PropertyList>
    </div>
  );
}
