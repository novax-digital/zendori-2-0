// Customer billing area (self-service). Shows the org's own monthly invoice —
// package fees + consumption — with € amounts only; never our USD cost or the
// markup. Owner-only. requireActiveOrg verifies membership, so the service-role
// rollup scoped to that orgId is safe and keeps cost data server-side.
// Phase 15a adds "Zahlung und Rechnungsdaten" (StripeBillingSection) for orgs
// the operator bills through Stripe.
import { requireActiveOrg } from '@/lib/org';
import { createSupabaseAdminClient } from '@/lib/supabase/admin';
import {
  currentMonth,
  formatEur,
  formatQuantity,
  getOrgInvoice,
  loadBillingCatalog,
  parseMonthKey,
  recentMonths,
  resolveOrgTier,
} from '@/lib/billing';
import {
  berlinDate,
  categoryPriceEur,
  canViewArea,
  isAdminRole,
  type BillingCategory,
  TEST_PHASE_DAILY_MESSAGES,
  loadFreeUsage,
  wasFree,
} from '@zendori/core';
import { loadBillingAccountState } from '@/lib/billing-account';
import { listInvoices, loadBillingRecipient } from '@/lib/invoices';
import { href } from '@/lib/href';
import { stripeRuntime } from '@/lib/stripe';
import DismissibleBanners from '@/components/DismissibleBanners';
import SettingsFrame from '@/components/SettingsTabs';
import Button from '@/components/ui/Button';
import Callout from '@/components/ui/Callout';
import { EmptyState, Section, Stat, Stats, Tabs } from '@/components/ui/Layout';
import PageHeader from '@/components/ui/PageHeader';
import { BillingRecipientSection, CustomerInvoicesSection } from './InvoiceSections';
import StripeBillingSection, { BillingDetailsDrawer } from './StripeBillingSection';

// The per-event log mirrors the SQL rollup's step→category mapping (0021
// billing_org_rollup) so each row is priced exactly like its invoice line:
// tier rule ⇒ unit price per event, no rule ⇒ cost pass-through in EUR.
const AI_EVENT_META: Record<string, { label: string; category: BillingCategory }> = {
  classify: { label: 'Klassifikation', category: 'ai' },
  extract: { label: 'Extraktion', category: 'ai' },
  draft: { label: 'Antwort-Entwurf', category: 'ai' },
  rerank: { label: 'Re-Ranking', category: 'ai' },
  learn: { label: 'Lernen', category: 'ai' },
  retrieve: { label: 'Wissensdatenbank-Suche', category: 'embeddings' },
  transcribe: { label: 'Sprachnachricht-Transkription', category: 'transcription' },
};

// Only usage events that appear on the invoice as their own transactional
// position. WhatsApp/e-mail/numbers are counted from their own tables and shown
// as monthly lines, never as single events; sip_minutes is an internal cost
// component of 'voice' and would double-display a call.
const USAGE_EVENT_META: Record<string, { label: string; category: BillingCategory }> = {
  voice_minutes: { label: 'Telefonat', category: 'voice' },
  index_embeddings: { label: 'Wissensdatenbank-Indexierung', category: 'embeddings' },
  index_vision: { label: 'Bild-Beschreibung (Indexierung)', category: 'embeddings' },
  // one row per successfully executed data action (0040, trigger on action_runs)
  data_action: { label: 'Data Action', category: 'data_actions' },
};

const LOG_TOTAL = 100;
const LOG_PAGE_SIZE = 20;

interface LogRow {
  when: string;
  label: string;
  detail: string | null;
  priceEur: number;
}

function formatDateTime(iso: string): string {
  return new Intl.DateTimeFormat('de-DE', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(iso));
}

export default async function CustomerBillingPage({
  searchParams,
}: {
  searchParams: Promise<{
    org?: string;
    month?: string;
    vpage?: string;
    tab?: string;
    panel?: string;
    payment?: string;
    was?: string;
    error?: string;
    notice?: string;
  }>;
}) {
  const { org, month, vpage, tab, panel, payment, was, error, notice } = await searchParams;
  const { orgId, access, role } = await requireActiveOrg(org);

  if (!canViewArea(access, 'billing')) {
    return (
      <div className="page">
        <PageHeader title="Abrechnung" />
        <div className="page-body">
          <Callout>Die Abrechnung ist nur für Inhaber der Organisation sichtbar.</Callout>
        </div>
      </div>
    );
  }

  const admin = createSupabaseAdminClient();
  if (!admin) {
    return (
      <SettingsFrame access={access} orgId={orgId}>
        <div className="page">
          <PageHeader title="Abrechnung" />
          <div className="page-body">
            <Callout tone="danger">Die Abrechnung ist derzeit nicht verfügbar.</Callout>
          </div>
        </div>
      </SettingsFrame>
    );
  }

  // Only months the org actually existed in: a customer created in July must
  // not see empty May/June entries in the picker.
  const { data: orgRow } = await admin
    .from('organizations')
    .select('created_at')
    .eq('id', orgId)
    .maybeSingle();
  const createdAtMs = Date.parse(
    (orgRow as { created_at: string } | null)?.created_at ?? new Date().toISOString()
  );
  const months = recentMonths(new Date(), 12).filter((m) => Date.parse(m.toIso) > createdAtMs);
  if (months.length === 0) months.push(currentMonth(new Date()));

  const period = parseMonthKey(month, currentMonth(new Date()));
  const catalog = await loadBillingCatalog(admin);
  const invoice = await getOrgInvoice(admin, orgId, period, catalog);
  const tier = resolveOrgTier(catalog, orgId);

  // Test phase of a self-registered organization (0051): what happened before
  // the first channel went live is free — the totals already leave it out
  // (billing_org_rollup); the single events below are marked the same way.
  const free = await loadFreeUsage(admin, orgId);
  const FREE_NOTE = 'kostenlos (Testphase)';

  const usedLines = invoice.usage.lines.filter((line) => line.quantity > 0 || line.priceEur > 0);
  const hasRecurring = invoice.recurring.length > 0;
  const isEmpty = usedLines.length === 0 && !hasRecurring;

  // --- per-event cost log (last LOG_TOTAL of the selected month) ---------------
  const [{ data: aiRunsData }, { data: usageData }] = await Promise.all([
    admin
      .from('ai_runs')
      .select('step, cost_usd, created_at')
      .eq('org_id', orgId)
      .gte('created_at', period.fromIso)
      .lt('created_at', period.toIso)
      .order('created_at', { ascending: false })
      .limit(LOG_TOTAL),
    admin
      .from('usage_events')
      .select('category, quantity, unit, cost_usd, occurred_at, metadata')
      .eq('org_id', orgId)
      .gte('occurred_at', period.fromIso)
      .lt('occurred_at', period.toIso)
      .order('occurred_at', { ascending: false })
      .limit(LOG_TOTAL),
  ]);

  const logRows: LogRow[] = [
    ...((aiRunsData ?? []) as { step: string; cost_usd: number | null; created_at: string }[])
      .map((r): LogRow | null => {
        const meta = AI_EVENT_META[r.step];
        if (!meta) return null;
        if (wasFree(free, r.created_at)) {
          return { when: r.created_at, label: meta.label, detail: FREE_NOTE, priceEur: 0 };
        }
        return {
          when: r.created_at,
          label: meta.label,
          detail: null,
          priceEur: categoryPriceEur(
            1,
            Number(r.cost_usd) || 0,
            tier?.[meta.category],
            catalog.ctx
          ),
        };
      })
      .filter((r): r is LogRow => r !== null),
    ...(
      (usageData ?? []) as {
        category: string;
        quantity: number | string | null;
        unit: string | null;
        cost_usd: number | null;
        occurred_at: string;
        metadata: Record<string, unknown> | null;
      }[]
    )
      .map((r): LogRow | null => {
        const meta = USAGE_EVENT_META[r.category];
        if (!meta) return null;
        const quantity = Number(r.quantity) || 0;
        // a data action carries the action's label (kept even if the action is deleted)
        const actionLabel =
          r.category === 'data_action' && typeof r.metadata?.label === 'string'
            ? r.metadata.label
            : null;
        if (wasFree(free, r.occurred_at)) {
          return { when: r.occurred_at, label: meta.label, detail: FREE_NOTE, priceEur: 0 };
        }
        return {
          when: r.occurred_at,
          label: meta.label,
          detail:
            r.category === 'voice_minutes' ? formatQuantity(quantity, 'Minuten') : actionLabel,
          priceEur: categoryPriceEur(
            // Voice is priced per minute; the index events per Vorgang.
            r.category === 'voice_minutes' ? quantity : 1,
            Number(r.cost_usd) || 0,
            tier?.[meta.category],
            catalog.ctx
          ),
        };
      })
      .filter((r): r is LogRow => r !== null),
  ]
    .sort((a, b) => Date.parse(b.when) - Date.parse(a.when))
    .slice(0, LOG_TOTAL);

  const totalPages = Math.max(1, Math.ceil(logRows.length / LOG_PAGE_SIZE));
  const page = Math.min(totalPages, Math.max(1, Number.parseInt(vpage ?? '1', 10) || 1));
  const pageRows = logRows.slice((page - 1) * LOG_PAGE_SIZE, page * LOG_PAGE_SIZE);
  const logHref = (p: number) =>
    href('/settings/billing', { org: orgId, month: period.key, tab: 'usage', vpage: p });
  const usageTotalEur = usedLines.reduce((sum, line) => sum + line.priceEur, 0);

  // --- Stripe billing (Phase 15a): only once the operator enabled it -----------
  // Without STRIPE_SECRET_KEY, before migration 0041 or for an org that is not
  // enabled in the current mode, the page is exactly what it was.
  const runtime = stripeRuntime();
  const account = runtime ? await loadBillingAccountState(admin, orgId, runtime.livemode) : null;
  const stripeBilling = runtime && account?.stripe?.enabled ? { runtime, account } : null;
  const canEditBilling = isAdminRole(role);
  // --- own invoices (Phase 15b): for every organization, with or without Stripe ---
  // Before migration 0046 the list reads as "not available" and nothing shows.
  const [recipient, invoiceList] = await Promise.all([
    loadBillingRecipient(admin, orgId),
    listInvoices(admin, { orgId, limit: 100 }),
  ]);
  const invoicesAvailable = invoiceList.available;
  const detailsOpen =
    (stripeBilling !== null || invoicesAvailable) && canEditBilling && panel === 'details';
  // Back from Stripe's payment page: wait for the worker — unless the method on
  // file already differs from the one before the visit (the worker was faster).
  const awaitingPayment =
    payment === 'done' &&
    typeof was === 'string' &&
    (stripeBilling?.account.stripe?.paymentMethodId ?? 'none') === was;

  // --- page tabs: Verbrauch · Rechnungen · Rechnungsdaten ------------------------------
  // One thing per tab instead of everything below each other. The details tab
  // exists once there is something to fill in (own invoices or Stripe billing).
  const hasDetailsTab = stripeBilling !== null || invoicesAvailable;
  const setupIncomplete =
    hasDetailsTab &&
    (recipient.details === null ||
      (stripeBilling !== null && stripeBilling.account.stripe?.paymentMethodId == null));
  type BillingTab = 'usage' | 'invoices' | 'details';
  const requestedTab: BillingTab | null =
    tab === 'usage' || tab === 'invoices' || tab === 'details' ? tab : null;
  const activeTab: BillingTab =
    // coming back from Stripe's payment page, or with the details dialog open
    hasDetailsTab && (panel === 'details' || payment !== undefined)
      ? 'details'
      : requestedTab === 'details' && hasDetailsTab
        ? 'details'
        : requestedTab === 'invoices' && invoicesAvailable
          ? 'invoices'
          : requestedTab === 'usage'
            ? 'usage'
            : // no tab asked for: where something is to do, else the month. In
              // the test phase nothing is due yet (0051) — the month it is.
              setupIncomplete && canEditBilling && free.kind !== 'open'
              ? 'details'
              : 'usage';
  const tabHref = (key: BillingTab): string =>
    href('/settings/billing', { org: orgId, month: month ?? undefined, tab: key });
  const pageHref = (extra: Record<string, string | undefined> = {}) =>
    href('/settings/billing', {
      org: orgId,
      month: month ?? undefined,
      tab: activeTab,
      ...extra,
    });
  const tabItems = [
    { label: 'Verbrauch', href: tabHref('usage'), active: activeTab === 'usage' },
    ...(invoicesAvailable
      ? [
          {
            label: 'Rechnungen',
            href: tabHref('invoices'),
            active: activeTab === 'invoices',
            count: invoiceList.invoices.filter((item) => item.kind === 'invoice').length,
          },
        ]
      : []),
    ...(hasDetailsTab
      ? [
          {
            label: stripeBilling ? 'Zahlung und Rechnungsdaten' : 'Rechnungsdaten',
            href: tabHref('details'),
            active: activeTab === 'details',
          },
        ]
      : []),
  ];

  return (
    <SettingsFrame access={access} orgId={orgId}>
      <div className="page">
        <PageHeader
          title="Abrechnung"
          subtitle="Verbrauch und monatliche Gebühren, deine Rechnungen und deine Rechnungsdaten."
          tabs={tabItems.length > 1 ? <Tabs label="Abrechnung" items={tabItems} /> : undefined}
        />

        <div className="page-body">
          <DismissibleBanners error={detailsOpen ? undefined : error} notice={notice} />

          {/* on every tab: it explains the amounts AND why payment details can wait */}
          {free.kind === 'open' ? (
            <Callout title="Testphase: Bisher ist alles kostenlos">
              Solange noch kein Kanal live ist, berechnen wir nichts – ausgenommen bestellte
              Rufnummern. Tests im Reiter „Test“ eines Chat-Kanals sind dabei auf{' '}
              {TEST_PHASE_DAILY_MESSAGES} Nachrichten in 24 Stunden begrenzt. Rechnungsdaten und
              eine Zahlungsart brauchst du, sobald ein Kanal live gehen soll; ab dann zählt der
              Verbrauch nach deiner Preisliste.
            </Callout>
          ) : null}

          {activeTab !== 'details' ? null : stripeBilling ? (
            <StripeBillingSection
              orgId={orgId}
              canEdit={canEditBilling}
              livemode={stripeBilling.runtime.livemode}
              state={stripeBilling.account}
              editHref={pageHref({ panel: 'details' })}
              doneHref={pageHref()}
              awaitingPayment={awaitingPayment}
            />
          ) : invoicesAvailable ? (
            // without Stripe billing: the recipient of the invoices on its own
            <BillingRecipientSection
              recipient={recipient}
              canEdit={canEditBilling}
              editHref={pageHref({ panel: 'details' })}
            />
          ) : null}

          {activeTab === 'invoices' ? (
            <CustomerInvoicesSection
              invoices={invoiceList.invoices}
              today={berlinDate(new Date())}
            />
          ) : null}

          {activeTab === 'usage' ? (
            <>
          <form method="get" className="toolbar">
            <input type="hidden" name="org" value={orgId} />
            <input type="hidden" name="tab" value="usage" />
            <select name="month" aria-label="Abrechnungsmonat" defaultValue={period.key}>
              {months.map((m) => (
                <option key={m.key} value={m.key}>
                  {m.label}
                </option>
              ))}
            </select>
            <Button type="submit">Anzeigen</Button>
          </form>

          {free.kind === 'until' &&
          Date.parse(free.iso) > Date.parse(period.fromIso) &&
          Date.parse(free.iso) <= Date.parse(period.toIso) ? (
            <Callout>
              Bis zum {formatDateTime(free.iso)} lief deine Testphase. Was davor lag, ist kostenlos
              und steht nicht in den Beträgen dieses Monats.
            </Callout>
          ) : null}

          <Section title={period.label}>
            <Stats>
              <Stat label="Gesamt" value={formatEur(invoice.grandTotalEur)} note="netto" />
              <Stat label="Monatliche Gebühren" value={formatEur(invoice.recurringTotalEur)} />
              <Stat label="Verbrauch" value={formatEur(usageTotalEur)} />
              <Stat
                label="Paket"
                value={invoice.packageName ?? '—'}
                note={
                  invoice.packageName
                    ? invoice.interval === 'yearly'
                      ? 'jährliche Laufzeit'
                      : 'monatliche Laufzeit'
                    : undefined
                }
              />
            </Stats>
          </Section>

          <Section
            title="Rechnungspositionen"
            help="Angaben ohne Gewähr — die endgültige Rechnung kann abweichen. Bei Fragen zur Abrechnung wende dich an deinen Ansprechpartner."
          >
            {isEmpty ? (
              <EmptyState title="In diesem Monat ist noch nichts angefallen" />
            ) : (
              <div className="table-wrap">
                <table className="table--compact">
                  <thead>
                    <tr>
                      <th>Leistung</th>
                      <th className="num">Verbrauch</th>
                      <th className="num">Betrag</th>
                    </tr>
                  </thead>
                  <tbody>
                    {invoice.recurring.map((line, i) => (
                      <tr key={`rec-${i}`}>
                        <td>{line.label}</td>
                        <td />
                        <td className="num strong">{formatEur(line.amountEur)}</td>
                      </tr>
                    ))}
                    {usedLines.map((line) => (
                      <tr key={line.category}>
                        <td>{line.label}</td>
                        <td className="num muted">{formatQuantity(line.quantity, line.unit)}</td>
                        <td className="num strong">{formatEur(line.priceEur)}</td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    {/* td, not th: the global th style is the small muted table head */}
                    <tr className="table-sum">
                      <td>Gesamt</td>
                      <td />
                      <td className="num">{formatEur(invoice.grandTotalEur)}</td>
                    </tr>
                  </tfoot>
                </table>
              </div>
            )}
          </Section>

          <Section
            title="Kosten-Log"
            help={`Die letzten ${LOG_TOTAL} Einzelvorgänge dieses Monats mit ihrem Preis laut deiner Verbrauchspreisliste. WhatsApp-Nachrichten und E-Mails werden monatlich gezählt und erscheinen nur in den Rechnungspositionen. Rufnummern sind eine monatliche Gebühr.`}
          >
            {pageRows.length === 0 ? (
              <EmptyState title="Keine Einzelvorgänge in diesem Monat" />
            ) : (
              <>
                <div className="table-wrap">
                  <table className="table--compact">
                    <thead>
                      <tr>
                        <th>Zeitpunkt</th>
                        <th>Vorgang</th>
                        <th className="num">Menge</th>
                        <th className="num">Betrag</th>
                      </tr>
                    </thead>
                    <tbody>
                      {pageRows.map((row, i) => (
                        <tr key={`${row.when}-${i}`}>
                          <td className="muted nowrap">{formatDateTime(row.when)}</td>
                          <td>{row.label}</td>
                          <td className="num muted">{row.detail ?? ''}</td>
                          <td className="num">{formatEur(row.priceEur)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {totalPages > 1 ? (
                  <div className="row row--between">
                    <span className="muted small">
                      Seite {page} von {totalPages}
                    </span>
                    <div className="row">
                      {page > 1 ? (
                        <Button href={logHref(page - 1)} size="sm">
                          Neuere
                        </Button>
                      ) : null}
                      {page < totalPages ? (
                        <Button href={logHref(page + 1)} size="sm">
                          Ältere
                        </Button>
                      ) : null}
                    </div>
                  </div>
                ) : null}
              </>
            )}
          </Section>
            </>
          ) : null}
        </div>
      </div>

      {detailsOpen ? (
        <BillingDetailsDrawer
          orgId={orgId}
          closeHref={pageHref()}
          stored={stripeBilling ? stripeBilling.account.stored : recipient.stored}
          error={error}
        />
      ) : null}
    </SettingsFrame>
  );
}
