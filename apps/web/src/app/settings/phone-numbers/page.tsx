import type { PhoneNumberStatus, PhoneNumberType } from '@zendori/core';
import { OPERATOR_LOCAL_AREA, canViewArea, isAdminRole, loadOrgTestUsage } from '@zendori/core';
import { requireActiveOrg } from '@/lib/org';
import {
  formatChannelFee,
  formatUnitPrice,
  loadPhoneNumberCosts,
  type PhoneNumberCosts,
} from '@/lib/channel-fees';
import { createSupabaseAdminClient } from '@/lib/supabase/admin';
import { createSupabaseServerClient } from '@/lib/supabase/server';
import { href } from '@/lib/href';
import DismissibleBanners from '@/components/DismissibleBanners';
import NoAccessPanel from '@/components/NoAccessPanel';
import SettingsFrame from '@/components/SettingsTabs';
import Badge, { type BadgeTone } from '@/components/ui/Badge';
import Button from '@/components/ui/Button';
import Callout from '@/components/ui/Callout';
import Drawer from '@/components/ui/Drawer';
import { Field, OptionGroup } from '@/components/ui/Field';
import { EmptyState } from '@/components/ui/Layout';
import PageHeader from '@/components/ui/PageHeader';
import { requestPhoneNumber, withdrawPhoneNumberRequest } from './actions';

// Telefonnummern (0016): the org's number inventory + self-service requests.
// Numbers are provisioned by the operator (Twilio purchase under the Novax
// regulatory bundle + xAI registration); the customer redirects their public
// number to the provisioned one (Rufumleitungs-Modell, §9).
//
// The request dialog says what the number costs before anything is ordered:
// the monthly fee of the chosen kind, the telephony channel, the price of a
// minute, and — in the test phase of a self-registered organization — that
// switching the number on ends it. Only kinds Twilio really has are offered
// (local and mobile; ORDERABLE_PHONE_NUMBER_TYPES).

const PATH = '/settings/phone-numbers';

type NumberRow = {
  id: string;
  e164: string | null;
  number_type: PhoneNumberType;
  status: PhoneNumberStatus;
  desired_region: string | null;
  note: string | null;
  channel_id: string | null;
  created_at: string;
  activated_at: string | null;
};

const TYPE_LABELS: Record<PhoneNumberType, string> = {
  local: 'Festnetz (Ortsnetz)',
  mobile: 'Mobilfunk',
  national: 'National (032)',
};

// 'failed' (0033) is an operator-internal state — the admin retries it, so the
// customer just sees the setup still in progress (no internal error text).
const STATUS_LABELS: Record<PhoneNumberStatus, string> = {
  requested: 'Angefragt',
  provisioning: 'Wird eingerichtet',
  failed: 'Wird eingerichtet',
  active: 'Aktiv',
  released: 'Gekündigt',
};

const STATUS_TONE: Record<PhoneNumberStatus, BadgeTone> = {
  requested: 'warn',
  provisioning: 'warn',
  failed: 'warn',
  active: 'success',
  released: 'danger',
};

export default async function PhoneNumbersPage({
  searchParams,
}: {
  searchParams: Promise<{ org?: string; error?: string; notice?: string; panel?: string }>;
}) {
  const { org, error, notice, panel } = await searchParams;
  const { orgId, orgs, role, access } = await requireActiveOrg(org);
  if (!canViewArea(access, 'channels')) return <NoAccessPanel title="Telefonnummern" />;
  const orgName = orgs.find((o) => o.id === orgId)?.name ?? 'Organisation';
  const isOwner = isAdminRole(role);
  // what a number costs — shown in the request dialog, so nobody orders a
  // number without knowing (0043 / 0045). The price tables and the test phase
  // are read with the service role, behind the membership check above.
  const drawerRequested = panel === 'new';
  let costs: PhoneNumberCosts | null = null;
  let inTestPhase = false;
  if (drawerRequested && isOwner) {
    const admin = createSupabaseAdminClient();
    const [loaded, testUsage] = await Promise.all([
      loadPhoneNumberCosts(orgId),
      admin ? loadOrgTestUsage(admin, orgId) : Promise.resolve(null),
    ]);
    costs = loaded;
    inTestPhase = testUsage?.inTestPhase === true;
  }

  const supabase = await createSupabaseServerClient();
  const [{ data: numberData }, { data: channelData }] = await Promise.all([
    supabase
      .from('phone_numbers')
      .select('id, e164, number_type, status, desired_region, note, channel_id, created_at, activated_at')
      .eq('org_id', orgId)
      .order('created_at', { ascending: true }),
    supabase.from('channels').select('id, name').eq('org_id', orgId).eq('type', 'voice'),
  ]);
  const numbers = (numberData ?? []) as NumberRow[];
  const channelNames = new Map(
    ((channelData ?? []) as { id: string; name: string }[]).map((c) => [c.id, c.name])
  );

  const listHref = href(PATH, { org: orgId });
  const newHref = href(PATH, { org: orgId, panel: 'new' });
  const drawerOpen = panel === 'new' && isOwner;
  const requestButton = isOwner ? (
    <Button href={newHref} variant="primary" icon="plus" scroll={false}>
      Nummer beantragen
    </Button>
  ) : null;

  return (
    <SettingsFrame access={access} orgId={orgId}>
      <div className="page">
        <PageHeader
          title="Telefonnummern"
          subtitle={`Die Rufnummern von ${orgName} für den KI-Sprachassistenten.`}
          actions={requestButton}
        />

        <div className="page-body">
          {/* while the drawer is open its own banner shows the message */}
          {drawerOpen ? null : <DismissibleBanners error={error} notice={notice} />}

          {!isOwner ? <Callout>Nur Inhaber können Nummern beantragen.</Callout> : null}

          {numbers.length === 0 ? (
            <EmptyState
              title="Noch keine Telefonnummer"
              text="Zendori richtet jede Nummer schlüsselfertig ein: Nummer, Telefonie-Anbindung und Voice-Kanal."
              action={requestButton}
            />
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Nummer</th>
                    <th>Typ</th>
                    <th>Status</th>
                    <th>Voice-Kanal</th>
                    <th aria-label="Aktionen" />
                  </tr>
                </thead>
                <tbody>
                  {numbers.map((n) => (
                    <tr key={n.id}>
                      <td>
                        {n.e164 ? (
                          <span className="cell-title mono">{n.e164}</span>
                        ) : (
                          <span className="muted">
                            {n.desired_region ? `Wunsch: ${n.desired_region}` : '—'}
                          </span>
                        )}
                      </td>
                      <td>{TYPE_LABELS[n.number_type]}</td>
                      <td>
                        <Badge tone={STATUS_TONE[n.status]} dot>
                          {STATUS_LABELS[n.status]}
                        </Badge>
                      </td>
                      <td className="muted">
                        {n.channel_id ? (channelNames.get(n.channel_id) ?? '—') : '—'}
                      </td>
                      <td className="cell-actions">
                        {n.status === 'requested' && isOwner ? (
                          <form action={withdrawPhoneNumberRequest}>
                            <input type="hidden" name="org" value={orgId} />
                            <input type="hidden" name="id" value={n.id} />
                            <Button type="submit" size="sm">
                              Zurückziehen
                            </Button>
                          </form>
                        ) : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {drawerOpen ? (
          <Drawer
            title="Nummer beantragen"
            closeHref={listHref}
            footer={
              <>
                <Button href={listHref} scroll={false}>
                  Abbrechen
                </Button>
                <Button type="submit" form="phone-number-form" variant="primary">
                  Kostenpflichtig beantragen
                </Button>
              </>
            }
          >
            <DismissibleBanners error={error} notice={notice} />
            <form id="phone-number-form" className="stack pn-form" action={requestPhoneNumber}>
              <input type="hidden" name="org" value={orgId} />
              <p className="muted small">
                Zendori kauft die Nummer und richtet sie für dich ein, mit Telefonie-Anbindung und
                Voice-Kanal. Die meisten Unternehmen behalten ihre bekannte Rufnummer und leiten sie
                auf die neue Nummer um, dann rufen deine Kunden wie gewohnt an.
              </p>
              <OptionGroup
                label="Art der Nummer"
                name="numberType"
                value="local"
                options={[
                  {
                    value: 'local',
                    title: (
                      <>
                        Festnetz
                        {costs ? (
                          <span className="pn-price">
                            {formatChannelFee(costs.numbers.landline)} / Monat
                          </span>
                        ) : null}
                      </>
                    ),
                    help: `Eine Nummer mit Ortsvorwahl. Ohne weitere Unterlagen bekommst du eine Nummer aus ${OPERATOR_LOCAL_AREA.city} (0${OPERATOR_LOCAL_AREA.areaCode}), passend zum Umleiten. Die Vorwahl deines Standorts geht mit einem Nachweis deiner Firmenadresse dort.`,
                  },
                  {
                    value: 'mobile',
                    title: (
                      <>
                        Mobilfunk
                        {costs ? (
                          <span className="pn-price">
                            {formatChannelFee(costs.numbers.mobile)} / Monat
                          </span>
                        ) : null}
                      </>
                    ),
                    help: 'Eine Handynummer (015x, 016x, 017x), bundesweit und ohne Ortsvorwahl.',
                  },
                ]}
              />
              <div className="pn-local-only">
                <Field
                  label="Andere Vorwahl (optional)"
                  htmlFor="pn-region"
                  help={`Leer lassen für 0${OPERATOR_LOCAL_AREA.areaCode}. Für eine andere Vorwahl brauchen wir deinen Handelsregisterauszug oder deine Gewerbeanmeldung mit einer Adresse in diesem Ortsnetz; wir melden uns dafür bei dir.`}
                >
                  <input
                    id="pn-region"
                    name="desiredRegion"
                    type="text"
                    maxLength={120}
                    placeholder="z. B. 030 (Berlin)"
                  />
                </Field>
              </div>
              <Field label="Notiz an Zendori (optional)" htmlFor="pn-note">
                <input
                  id="pn-note"
                  name="note"
                  type="text"
                  maxLength={500}
                  placeholder="z. B. Nummer für die Support-Hotline"
                />
              </Field>
              {costs ? (
                <Callout tone="warn" title="Das kostet die Nummer (netto)" className="pn-costs">
                  <ul className="pn-cost-list">
                    <li className="pn-cost-local">
                      Festnetznummer: {formatChannelFee(costs.numbers.landline)} pro Monat
                    </li>
                    <li className="pn-cost-mobile">
                      Mobilfunknummer: {formatChannelFee(costs.numbers.mobile)} pro Monat
                    </li>
                    {costs.voiceChannelMonthly > 0 ? (
                      <li>
                        Telefonie-Kanal: {formatChannelFee(costs.voiceChannelMonthly)} pro Monat
                      </li>
                    ) : null}
                    <li>Gespräche: {formatUnitPrice(costs.voiceMinute)} je Minute</li>
                  </ul>
                  <p>
                    Berechnet ab dem Tag, an dem die Nummer geschaltet ist: die monatlichen Beträge
                    für jeden Monat, in dem sie geschaltet ist, die Gespräche nach Verbrauch.
                  </p>
                  {inTestPhase ? (
                    <p>
                      <strong>Mit der Schaltung endet deine kostenlose Testphase.</strong> Ab dann
                      werden auch die übrigen Kosten deines Kontos berechnet.
                    </p>
                  ) : null}
                </Callout>
              ) : null}
            </form>
          </Drawer>
        ) : null}
      </div>
    </SettingsFrame>
  );
}
