'use client';

// The setup wizard after the self sign-up (Phase 16c, docs/onboarding-wizard.md):
// first agent + chat channel, the website, the team — each step can be skipped.
//
// One page, one component: the steps change here in the browser, and every
// server action answers with what happened. Nothing depends on the page being
// rendered again (CLAUDE.md §12) — a reload simply starts from what the server
// stored (`initial`).
//
// The frame is the one of the sign-in pages (styles/auth.css): the dark column
// on the left shows what the wizard has set up so far, the form column on the
// right the step. Below 960px only the form column remains.
import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
// client-safe subpath: the @zendori/core barrel pulls node:crypto
import {
  WIZARD_CHANNEL_NAME,
  WIZARD_DEFAULT_AGENT_NAME,
  WIZARD_MAX_INVITES,
  WIZARD_STEP_COUNT,
  websiteLabel,
  wizardStatusPending,
  wizardStepNumber,
  type WizardStatus,
  type WizardStep,
} from '@zendori/core/onboarding';
import { AuthSubmit, AuthTextField } from '@/components/auth/AuthFields';
import Callout from '@/components/ui/Callout';
import Icon, { type IconName } from '@/components/ui/Icon';
import {
  advanceWizard,
  createWizardAgent,
  finishWizard,
  getWizardStatus,
  sendWizardInvites,
  startWizardWebsite,
  type WizardFailure,
  type WizardInviteOutcome,
} from '@/app/willkommen/actions';

export interface SetupWizardProps {
  /** Class that sets --font-sora (the headline face of the sign-in pages). */
  fontClass: string;
  firstName: string;
  orgName: string;
  /** A guess for the website field from the sign-up address; '' = none. */
  websiteSuggestion: string;
  initial: {
    step: WizardStep;
    agent: { id: string; name: string } | null;
    channelId: string | null;
    /** The address that is being read (normalized). */
    website: string | null;
    invited: number;
    status: WizardStatus;
  };
}

const POLL_MS = 2_000;
/** Reading a website takes about a minute; after ten the wizard stops asking. */
const MAX_POLLS = 300;
const FAILED = 'Das hat gerade nicht geklappt. Bitte versuche es noch einmal.';

type InviteRow = { email: string; role: 'agent' | 'admin' };
type InviteResult = { email: string; outcome: WizardInviteOutcome };

const INVITE_MESSAGES: Record<WizardInviteOutcome, (email: string) => string> = {
  invited: (email) => `Einladung an ${email} gesendet.`,
  added: (email) => `${email} hat schon ein Zendori-Konto und ist jetzt in deinem Team.`,
  already_member: (email) => `${email} ist bereits in deinem Team.`,
  mail_failed: (email) =>
    `${email} ist im Team, aber die E-Mail ließ sich nicht senden. Unter Einstellungen → Team kannst du sie erneut senden.`,
  rate_limited: () =>
    'Für heute sind genug Einladungen verschickt. Weitere kannst du morgen unter Einstellungen → Team senden.',
  account_failed: (email) => `${email} konnte nicht eingeladen werden.`,
  member_failed: (email) => `${email} konnte nicht eingeladen werden.`,
  invalid: (email) => `„${email}“ ist keine gültige E-Mail-Adresse.`,
  self: () => 'Das ist deine eigene Adresse – du bist schon dabei.',
  duplicate: (email) => `${email} steht zweimal in der Liste.`,
};

const inviteWentThrough = (outcome: WizardInviteOutcome): boolean =>
  outcome === 'invited' || outcome === 'added';

/** Outcomes after which sending the same line again can help. */
const RETRYABLE = new Set<WizardInviteOutcome>([
  'invalid',
  'account_failed',
  'member_failed',
  'rate_limited',
]);

// --- what the wizard has set up (dark column and closing screen) ------------------------

type ItemState = 'done' | 'working' | 'problem' | 'skipped' | 'todo';

interface SummaryItem {
  key: string;
  icon: IconName;
  title: string;
  detail: string;
  state: ItemState;
}

function identityLine(status: WizardStatus): { text: string; state: ItemState } | null {
  switch (status.identity) {
    case 'working':
      return { text: 'Identität wird geschrieben\u00a0…', state: 'working' };
    case 'applied':
      return { text: 'Identität geschrieben', state: 'done' };
    case 'kept':
      return { text: 'Vorschlag für die Identität liegt bereit', state: 'done' };
    case 'failed':
      return {
        text:
          status.identityProblem === 'unreachable'
            ? 'Die Seite war nicht erreichbar'
            : status.identityProblem === 'empty'
              ? 'Zu wenig Text für eine Identität'
              : 'Identität nicht geschrieben',
        state: 'problem',
      };
    default:
      return null;
  }
}

function knowledgeLine(status: WizardStatus): { text: string; state: ItemState } | null {
  switch (status.knowledge) {
    case 'working':
      return { text: 'Seiten werden ins Wissen übernommen\u00a0…', state: 'working' };
    case 'done':
      return {
        text:
          status.knowledgeParts > 0
            ? `Wissen übernommen (${status.knowledgeParts} ${status.knowledgeParts === 1 ? 'Abschnitt' : 'Abschnitte'})`
            : 'Wissen übernommen',
        state: 'done',
      };
    case 'failed':
      return { text: 'Seiten nicht eingelesen', state: 'problem' };
    default:
      return null;
  }
}

function summaryItems(input: {
  step: WizardStep;
  agent: { name: string } | null;
  channelId: string | null;
  website: string | null;
  status: WizardStatus;
  invited: number;
}): SummaryItem[] {
  const number = wizardStepNumber(input.step) ?? WIZARD_STEP_COUNT + 1;
  const open = (stepNumber: number): ItemState => (number > stepNumber ? 'skipped' : 'todo');

  const lines = [identityLine(input.status), knowledgeLine(input.status)].filter(
    (line): line is { text: string; state: ItemState } => line !== null
  );
  const websiteState: ItemState = lines.some((line) => line.state === 'working')
    ? 'working'
    : lines.some((line) => line.state === 'done')
      ? 'done'
      : lines.length > 0
        ? 'problem'
        : 'done';

  return [
    {
      key: 'agent',
      icon: 'ai',
      title: 'KI-Agent',
      detail: input.agent
        ? `${input.agent.name} · Nur Entwürfe`
        : number > 1
          ? 'Übersprungen'
          : 'Dein erster Agent',
      state: input.agent ? 'done' : open(1),
    },
    {
      key: 'channel',
      icon: 'chat',
      title: 'Chat-Kanal',
      detail: input.channelId
        ? `${WIZARD_CHANNEL_NAME} · Entwurf`
        : input.agent
          ? 'Noch nicht angelegt'
          : number > 1
            ? 'Übersprungen'
            : 'Für deine Website',
      state: input.channelId ? 'done' : input.agent ? 'problem' : open(1),
    },
    {
      key: 'website',
      icon: 'book',
      title: 'Website',
      detail: input.website
        ? [websiteLabel(input.website), ...lines.map((line) => line.text)].join(' · ')
        : number > 2
          ? 'Übersprungen'
          : 'Wissen und Identität',
      state: input.website ? websiteState : open(2),
    },
    {
      key: 'team',
      icon: 'team',
      title: 'Team',
      detail:
        input.invited > 0
          ? `${input.invited} ${input.invited === 1 ? 'Person' : 'Personen'} eingeladen`
          : number > 3
            ? 'Übersprungen'
            : 'Kolleginnen und Kollegen',
      state: input.invited > 0 ? 'done' : open(3),
    },
  ];
}

function StateMark({ state }: { state: ItemState }) {
  if (state === 'working') return <span className="wiz-mark wiz-mark--working" aria-hidden="true" />;
  if (state === 'done') {
    return (
      <span className="wiz-mark wiz-mark--done" aria-hidden="true">
        <Icon name="check" size={13} />
      </span>
    );
  }
  if (state === 'problem') {
    return (
      <span className="wiz-mark wiz-mark--problem" aria-hidden="true">
        <Icon name="warning" size={13} />
      </span>
    );
  }
  return <span className={`wiz-mark wiz-mark--${state}`} aria-hidden="true" />;
}

function Summary({ items, variant }: { items: SummaryItem[]; variant: 'dark' | 'light' }) {
  return (
    <ul className={`wiz-summary wiz-summary--${variant}`}>
      {items.map((item) => (
        <li key={item.key} className={`wiz-summary-item is-${item.state}`}>
          <span className="wiz-summary-icon" aria-hidden="true">
            <Icon name={item.icon} size={16} />
          </span>
          <span className="wiz-summary-text">
            <span className="wiz-summary-title">{item.title}</span>
            <span className="wiz-summary-detail">{item.detail}</span>
          </span>
          <StateMark state={item.state} />
        </li>
      ))}
    </ul>
  );
}

// --- the wizard ---------------------------------------------------------------------------

export default function SetupWizard({
  fontClass,
  firstName,
  orgName,
  websiteSuggestion,
  initial,
}: SetupWizardProps) {
  const [step, setStep] = useState<WizardStep>(initial.step);
  const [agent, setAgent] = useState(initial.agent);
  const [channelId, setChannelId] = useState(initial.channelId);
  const [website, setWebsite] = useState(initial.website);
  const [status, setStatus] = useState(initial.status);
  const [invited, setInvited] = useState(initial.invited);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);

  const [agentName, setAgentName] = useState(WIZARD_DEFAULT_AGENT_NAME);
  const [websiteInput, setWebsiteInput] = useState(websiteSuggestion);
  /** The address field is shown again to correct a website that could not be read. */
  const [changingWebsite, setChangingWebsite] = useState(false);
  const [rows, setRows] = useState<InviteRow[]>([
    { email: '', role: 'agent' },
    { email: '', role: 'agent' },
  ]);
  const [inviteResults, setInviteResults] = useState<InviteResult[] | null>(null);

  const titleRef = useRef<HTMLHeadingElement>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  // a new step: its heading takes the focus, so keyboard and screen reader follow
  const firstRender = useRef(true);
  const reading = website !== null;
  useEffect(() => {
    if (firstRender.current) {
      firstRender.current = false;
      return;
    }
    titleRef.current?.focus();
  }, [step, changingWebsite, reading]);

  /** The wizard is gone (finished in another tab, or signed out): into the app. */
  const handleFailure = useCallback((failure: WizardFailure): void => {
    if (failure.gone) {
      window.location.assign('/');
      return;
    }
    setError(failure.error);
  }, []);

  // while the worker reads the website: ask how far it is
  const pending = wizardStatusPending(status);
  useEffect(() => {
    if (!pending) return;
    let polls = 0;
    const timer = setInterval(() => {
      polls += 1;
      if (polls > MAX_POLLS) {
        clearInterval(timer);
        return;
      }
      void getWizardStatus()
        .then((result) => {
          if (!alive.current) return;
          if (result.ok) setStatus(result.status);
          else if (result.gone) clearInterval(timer);
        })
        .catch(() => undefined);
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [pending]);

  // One action at a time. The ref closes the gap before `busy` is rendered: a
  // second click in the same moment must not send the invitations twice.
  const working = useRef(false);
  const run = async (work: () => Promise<void>): Promise<void> => {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch {
      if (alive.current) setError(FAILED);
    } finally {
      working.current = false;
      if (alive.current) setBusy(false);
    }
  };

  const goTo = (next: WizardStep): void => {
    setError(null);
    setWarning(null);
    setStep(next);
  };

  /** "Weiter" and "Überspringen": the wizard stands at the next step. */
  const advance = (from: WizardStep): Promise<void> =>
    run(async () => {
      const result = await advanceWizard(from);
      if (!result.ok) return handleFailure(result);
      goTo(result.step);
    });

  const submitAgent = (event: FormEvent): void => {
    event.preventDefault();
    void run(async () => {
      const result = await createWizardAgent(agentName);
      if (!result.ok) return handleFailure(result);
      setAgent(result.agent);
      setChannelId(result.channelId);
      goTo(result.step);
      setWarning(result.warning);
    });
  };

  const submitWebsite = (event: FormEvent): void => {
    event.preventDefault();
    void run(async () => {
      const result = await startWizardWebsite(websiteInput, { replace: changingWebsite });
      if (!result.ok) return handleFailure(result);
      setWebsite(result.website);
      setStatus(result.status);
      setWarning(result.warning);
      setChangingWebsite(false);
    });
  };

  const filledRows = rows.filter((row) => row.email.trim() !== '');
  const submitInvites = (event: FormEvent): void => {
    event.preventDefault();
    if (filledRows.length === 0) {
      setError('Trag mindestens eine E-Mail-Adresse ein – oder überspringe den Schritt.');
      return;
    }
    void run(async () => {
      const result = await sendWizardInvites(filledRows);
      if (!result.ok) return handleFailure(result);
      setInvited((count) => count + result.invited);
      const problems = result.results.filter((entry) => !inviteWentThrough(entry.outcome));
      if (problems.length === 0) {
        // everybody got their mail: straight on to the closing screen
        const next = await advanceWizard('team');
        if (!next.ok) return handleFailure(next);
        goTo(next.step);
        return;
      }
      setInviteResults(result.results);
      // Only what can be corrected and sent again stays in the form — a typo, or
      // an invitation that could not be made. What went through, is in the team
      // already or was listed twice has its line in the results and is done.
      // (The server answers with the address in lower case, or as it was typed.)
      const again = new Set(
        result.results
          .filter((entry) => RETRYABLE.has(entry.outcome))
          .map((entry) => entry.email.toLowerCase())
      );
      const remaining = rows.filter((row) => again.has(row.email.trim().toLowerCase()));
      setRows(remaining.length > 0 ? remaining : [{ email: '', role: 'agent' }]);
    });
  };

  const finish = (target: 'test' | 'inbox'): Promise<void> =>
    run(async () => {
      // leaves the page (redirect) — the busy state stays until it does
      await finishWizard(target);
    });

  const items = summaryItems({ step, agent, channelId, website, status, invited });
  const stepNumber = wizardStepNumber(step);
  const greeting = firstName ? `, ${firstName}` : '';
  /** The website step has two faces: the address field and the progress. */
  const view =
    step === 'website' ? (!website || changingWebsite ? 'website-form' : 'website-progress') : step;

  // --- the steps ---------------------------------------------------------------------------

  let chip: string;
  let title: ReactNode;
  let sub: ReactNode;
  let body: ReactNode;

  if (step === 'agent') {
    chip = `Schritt 1 von ${WIZARD_STEP_COUNT}`;
    title = `Willkommen${greeting}! Legen wir deinen ersten KI-Agenten an?`;
    sub =
      'Er beantwortet Fragen im Chat auf deiner Website. Agent und Chat starten als Entwurf – live geht erst etwas, wenn du es willst.';
    body = (
      <form className="authx-form" onSubmit={submitAgent} noValidate>
        <AuthTextField
          id="wiz-agent-name"
          label="Name des Agenten"
          icon="ai"
          value={agentName}
          onChange={(event) => {
            setAgentName(event.target.value);
            setError(null);
          }}
          required
          minLength={2}
          maxLength={80}
          autoComplete="off"
          placeholder="z. B. Lisa oder Support-Assistent"
        />
        <ul className="wiz-points">
          <li>
            <Icon name="check" size={14} />
            Ein Text-Agent im Modus „Nur Entwürfe“: Er schlägt Antworten vor, gesendet wird nichts
            von allein.
          </li>
          <li>
            <Icon name="check" size={14} />
            Ein Chat-Kanal für deine Website – als Entwurf, also noch nicht öffentlich.
          </li>
          <li>
            <Icon name="check" size={14} />
            Ausprobieren kannst du beides sofort, im Reiter „Test“ des Kanals.
          </li>
        </ul>
        {error ? <Callout tone="danger">{error}</Callout> : null}
        <AuthSubmit label="Agent und Chat anlegen" pendingLabel="Wird angelegt …" pending={busy} />
        <SkipButton onClick={() => void advance('agent')} disabled={busy} />
      </form>
    );
  } else if (view === 'website-form') {
    chip = `Schritt 2 von ${WIZARD_STEP_COUNT}`;
    title = changingWebsite ? 'Welche Adresse stimmt?' : `Hat ${orgName} eine Website?`;
    sub = changingWebsite
      ? 'Zendori liest die neue Adresse ein und ersetzt, was von der ersten übernommen wurde.'
      : 'Zendori liest sie ein: Die Seiten werden zum Wissen deines Agenten, und er bekommt eine passende Identität – Rolle, Ton und Regeln. Beides kannst du später ändern.';
    body = (
      <form className="authx-form" onSubmit={submitWebsite} noValidate>
        <AuthTextField
          id="wiz-website"
          label="Adresse deiner Website"
          icon="external"
          value={websiteInput}
          onChange={(event) => {
            setWebsiteInput(event.target.value);
            setError(null);
          }}
          required
          maxLength={2000}
          inputMode="url"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          autoComplete="url"
          placeholder="www.beispiel.de"
        />
        {warning ? <Callout tone="warn">{warning}</Callout> : null}
        {error ? <Callout tone="danger">{error}</Callout> : null}
        <AuthSubmit label="Website einlesen" pendingLabel="Wird gestartet …" pending={busy} />
        {changingWebsite ? (
          <button
            type="button"
            className="authx-link wiz-skip"
            onClick={() => {
              setChangingWebsite(false);
              setError(null);
            }}
            disabled={busy}
          >
            Abbrechen
          </button>
        ) : (
          <SkipButton onClick={() => void advance('website')} disabled={busy} />
        )}
      </form>
    );
  } else if (step === 'website') {
    const identity = identityLine(status);
    const knowledge = knowledgeLine(status);
    const unreachable = status.identity === 'failed' && status.identityProblem === 'unreachable';
    // nothing came of it at all: neither an identity nor knowledge
    const nothing =
      !pending &&
      status.identity !== 'applied' &&
      status.identity !== 'kept' &&
      status.knowledge !== 'done';
    // the address is the likely culprit: correcting it is the first thing offered
    const fixAddress = !pending && (unreachable || nothing);
    const mayChange = fixAddress || status.identity === 'failed' || status.knowledge === 'failed';
    chip = `Schritt 2 von ${WIZARD_STEP_COUNT}`;
    if (pending) {
      title = 'Zendori liest deine Website\u00a0…';
      sub =
        'Das dauert meist unter einer Minute und läuft im Hintergrund weiter – du musst nicht warten.';
    } else if (fixAddress) {
      title = 'Deine Website ließ sich nicht lesen.';
      sub = 'Prüfe die Adresse – oder mach ohne Website weiter. Nachholen kannst du das jederzeit.';
    } else {
      title = 'Deine Website ist eingelesen.';
      sub = 'Was dabei herausgekommen ist, findest du im Agenten und unter Einstellungen → Wissen.';
    }
    const changeAddress = (): void => {
      setChangingWebsite(true);
      setError(null);
      setWarning(null);
    };
    body = (
      <div className="authx-form">
        <p className="wiz-site">
          <Icon name="external" size={14} />
          {website ? websiteLabel(website) : ''}
        </p>
        <ul className="wiz-progress" aria-live="polite">
          {identity ? (
            <li className={`is-${identity.state}`}>
              <StateMark state={identity.state} />
              <span>
                {status.identity === 'kept'
                  ? 'Vorschlag für die Identität liegt bereit – dein Agent hatte inzwischen einen eigenen Text, der bleibt.'
                  : status.identity === 'failed' && status.identityProblem === 'other'
                    ? 'Die Identität konnte nicht geschrieben werden. Im Agenten geht das später mit „Mit KI erstellen“.'
                    : unreachable
                      ? 'Die Seite war nicht erreichbar. Stimmt die Adresse?'
                      : status.identity === 'failed'
                        ? 'Auf der Startseite steht zu wenig Text, um daraus eine Identität zu schreiben.'
                        : identity.text}
              </span>
            </li>
          ) : null}
          {knowledge ? (
            <li className={`is-${knowledge.state}`}>
              <StateMark state={knowledge.state} />
              <span>
                {status.knowledge === 'failed'
                  ? 'Die Seiten konnten nicht ins Wissen übernommen werden.'
                  : knowledge.text}
              </span>
            </li>
          ) : null}
        </ul>
        {status.identityText && (status.identity === 'applied' || status.identity === 'kept') ? (
          <div className="wiz-identity">
            <p className="wiz-identity-label">
              {status.identity === 'applied'
                ? `So ist ${agent?.name ?? 'dein Agent'} jetzt eingestellt`
                : 'Der Vorschlag aus deiner Website'}
            </p>
            <p className="wiz-identity-text">{status.identityText}</p>
          </div>
        ) : null}
        {warning ? <Callout tone="warn">{warning}</Callout> : null}
        {error ? <Callout tone="danger">{error}</Callout> : null}
        {fixAddress ? (
          <>
            <button type="button" className="authx-submit" onClick={changeAddress} disabled={busy}>
              <span>Andere Adresse verwenden</span>
              <Icon name="arrowRight" size={17} />
            </button>
            <SkipButton
              label="Ohne Website weiter"
              onClick={() => void advance('website')}
              disabled={busy}
            />
          </>
        ) : (
          <>
            <button
              type="button"
              className="authx-submit"
              onClick={() => void advance('website')}
              disabled={busy}
              aria-busy={busy}
            >
              {busy ? <span className="authx-spinner" aria-hidden="true" /> : null}
              <span>Weiter</span>
              {busy ? null : <Icon name="arrowRight" size={17} />}
            </button>
            {mayChange ? (
              <SkipButton label="Andere Adresse verwenden" onClick={changeAddress} disabled={busy} />
            ) : null}
          </>
        )}
      </div>
    );
  } else if (step === 'team') {
    chip = `Schritt 3 von ${WIZARD_STEP_COUNT}`;
    title = 'Wer arbeitet mit dir im Posteingang?';
    sub =
      'Lade Kolleginnen und Kollegen ein. Sie bekommen eine E-Mail und legen ihr Passwort selbst fest.';
    body = (
      <form className="authx-form" onSubmit={submitInvites} noValidate>
        <div className="wiz-invites">
          {rows.map((row, index) => (
            <div className="wiz-invite" key={index}>
              <div className="authx-input">
                <Icon name="mail" size={17} className="authx-input-icon" />
                <input
                  type="email"
                  aria-label={`E-Mail-Adresse ${index + 1}`}
                  value={row.email}
                  onChange={(event) => {
                    setError(null);
                    setRows((all) =>
                      all.map((entry, i) => (i === index ? { ...entry, email: event.target.value } : entry))
                    );
                  }}
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  maxLength={254}
                  placeholder="name@firma.de"
                />
              </div>
              <select
                className="wiz-role"
                aria-label={`Rolle ${index + 1}`}
                value={row.role}
                onChange={(event) =>
                  setRows((all) =>
                    all.map((entry, i) =>
                      i === index
                        ? { ...entry, role: event.target.value === 'admin' ? 'admin' : 'agent' }
                        : entry
                    )
                  )
                }
              >
                <option value="agent">Mitarbeiter</option>
                <option value="admin">Admin</option>
              </select>
            </div>
          ))}
        </div>
        {rows.length < WIZARD_MAX_INVITES ? (
          <button
            type="button"
            className="authx-link wiz-add"
            onClick={() => setRows((all) => [...all, { email: '', role: 'agent' }])}
            disabled={busy}
          >
            <Icon name="plus" size={14} />
            Weitere Person
          </button>
        ) : null}
        <p className="authx-note">
          <strong>Mitarbeiter</strong> arbeiten im Posteingang und an Tickets. <strong>Admins</strong>{' '}
          dürfen alles einstellen. Ändern kannst du das unter Einstellungen → Team.
        </p>
        {inviteResults ? (
          <ul className="wiz-results" aria-live="polite">
            {inviteResults.map((entry, index) => (
              <li
                key={`${entry.email}-${index}`}
                className={inviteWentThrough(entry.outcome) ? 'is-done' : 'is-problem'}
              >
                <StateMark state={inviteWentThrough(entry.outcome) ? 'done' : 'problem'} />
                <span>{INVITE_MESSAGES[entry.outcome](entry.email)}</span>
              </li>
            ))}
          </ul>
        ) : null}
        {error ? <Callout tone="danger">{error}</Callout> : null}
        <AuthSubmit
          label={inviteResults ? 'Noch einmal senden' : 'Einladungen senden'}
          pendingLabel="Wird gesendet …"
          pending={busy}
        />
        <SkipButton
          label={inviteResults ? 'Weiter' : 'Überspringen'}
          onClick={() => void advance('team')}
          disabled={busy}
        />
      </form>
    );
  } else {
    chip = 'Geschafft';
    title = `Alles bereit${greeting}.`;
    sub = channelId
      ? 'Probier deinen Chat gleich aus: Im Reiter „Test“ antwortet dein Agent, obwohl noch nichts live ist.'
      : 'Du kannst jetzt loslegen. Agenten, Kanäle und Wissen findest du in den Einstellungen.';
    body = (
      <div className="authx-form">
        {/* the dark column shows this list on wide screens; here it is for narrow ones */}
        <div className="wiz-narrow-only">
          <Summary items={items} variant="light" />
        </div>
        {channelId ? (
          <p className="authx-note">
            <strong>Live</strong> geht dein Chat, sobald du ihn aktivierst – dafür hinterlegst du
            Rechnungsdaten und eine Zahlungsart. Bis dahin kostet nichts.
          </p>
        ) : null}
        {error ? <Callout tone="danger">{error}</Callout> : null}
        <button
          type="button"
          className="authx-submit"
          onClick={() => void finish(channelId ? 'test' : 'inbox')}
          disabled={busy}
          aria-busy={busy}
        >
          {busy ? <span className="authx-spinner" aria-hidden="true" /> : null}
          <span>{channelId ? 'Chat testen' : 'Zum Posteingang'}</span>
          {busy ? null : <Icon name="arrowRight" size={17} />}
        </button>
        {channelId ? (
          <button
            type="button"
            className="authx-link wiz-skip"
            onClick={() => void finish('inbox')}
            disabled={busy}
          >
            Zum Posteingang
          </button>
        ) : null}
      </div>
    );
  }

  return (
    <main className={`authx wiz ${fontClass}`}>
      <aside className="authx-showcase" aria-label="Stand der Einrichtung">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img className="authx-logo" src="/brand/logo-ondark.svg" alt="Zendori" />
        <div className="authx-pitch">
          <p className="authx-eyebrow">Einrichtung</p>
          <p className="authx-headline">
            In wenigen Minuten
            <br />
            <em>startklar.</em>
          </p>
          <p className="authx-lead">
            Jeder Schritt lässt sich überspringen – und alles später in den Einstellungen ändern.
          </p>
          <div className="authx-glass wiz-glass">
            <Summary items={items} variant="dark" />
          </div>
        </div>
        <p className="wiz-showcase-foot">
          <Icon name="shield" size={14} />
          Kostenlos, bis dein erster Kanal live geht.
        </p>
      </aside>

      <section className="authx-main">
        <div className="wiz-top">
          <div className="authx-mobile-brand wiz-brand">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img className="onlight" src="/brand/logo-onlight.svg" alt="Zendori" />
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img className="ondark" src="/brand/logo-ondark.svg" alt="Zendori" />
          </div>
          {step === 'done' ? null : (
            <button
              type="button"
              className="authx-link wiz-leave"
              onClick={() => void finish('inbox')}
              disabled={busy}
            >
              Einrichtung überspringen
            </button>
          )}
        </div>

        {/* keyed by view: a new step comes in with the enter animation */}
        <div className="authx-panel wiz-panel" key={view}>
          <div className="wiz-head">
            <span className="authx-chip">
              <Icon name="sparkle" size={13} />
              {chip}
            </span>
            <ol className="wiz-dots" aria-hidden="true">
              {Array.from({ length: WIZARD_STEP_COUNT }, (_, index) => (
                <li
                  key={index}
                  className={
                    stepNumber === null || index + 1 < stepNumber
                      ? 'is-done'
                      : index + 1 === stepNumber
                        ? 'is-current'
                        : ''
                  }
                />
              ))}
            </ol>
          </div>
          <h1 className="authx-title" tabIndex={-1} ref={titleRef}>
            {title}
          </h1>
          <p className="authx-sub">{sub}</p>
          <div className="authx-body">{body}</div>
        </div>
      </section>
    </main>
  );
}

function SkipButton({
  onClick,
  disabled,
  label = 'Überspringen',
}: {
  onClick: () => void;
  disabled: boolean;
  label?: string;
}) {
  return (
    <button type="button" className="authx-link wiz-skip" onClick={onClick} disabled={disabled}>
      {label}
    </button>
  );
}
