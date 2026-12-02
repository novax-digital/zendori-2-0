'use client';

// The checklist at the bottom right of the app (Phase 16d,
// docs/onboarding-wizard.md): what a customer who signed up by themselves has
// set up so far — first agent, first channel, team invited, channel tried out.
// It follows the setup wizard and stays until everything is done or the person
// puts it away.
//
// Rendered once by the app shell. It asks /api/onboarding/checklist (which
// answers only for the person who signed up the organization) on every change
// of page and every 20 seconds, so the ticks appear by themselves — nothing
// depends on the page being rendered again (CLAUDE.md §12). Whoever has no
// list (most people) is asked once, not on every page. The last item can also
// be ticked by hand: a channel can be tried out where Zendori sees nothing.
//
// It keeps out of the way: below menus and drawers, above the save bar of a
// form page, open on overview pages but folded to a small pill where somebody
// works on one thing (inbox, tickets, an editor), and not shown at all next to
// the chat preview of a channel — the window being tested sits in that corner.
import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { usePathname, useSearchParams } from 'next/navigation';
// client-safe subpath: the @zendori/core barrel pulls node:crypto
import {
  checklistComplete,
  type ChecklistKey,
  type SetupChecklist as Checklist,
} from '@zendori/core/onboarding';
import Icon from '@/components/ui/Icon';
import { closeSetupChecklist, markSetupTested } from '@/app/willkommen/checklist-actions';

const POLL_MS = 20_000;
/** How long "Alles eingerichtet" stays before the list closes itself. */
const FAREWELL_MS = 10_000;
/** "No list" is believed for this long before the server is asked again. */
const NONE_TTL_MS = 5 * 60_000;
const PREF_KEY = 'zendori-setup-checklist';

const TEXTS: Record<ChecklistKey, { title: string; help: string }> = {
  agent: {
    title: 'Ersten Agenten anlegen',
    help: 'Er beantwortet Anfragen oder schlägt dir Antworten vor.',
  },
  channel: {
    title: 'Ersten Kanal anlegen',
    help: 'Chat, E-Mail, WhatsApp oder Telefon.',
  },
  team: {
    title: 'Team einladen',
    help: 'Kolleginnen und Kollegen arbeiten im Posteingang mit.',
  },
  test: {
    title: 'Kanal testen',
    help: 'Schreib im Reiter „Test“ deines Chats eine Nachricht.',
  },
};
/** "Kanal testen" without a website chat: there is no Test tab to send people to. */
const TEST_WITHOUT_CHAT = 'Probier deinen Kanal aus oder hake den Punkt ab.';

function ProgressRing({ done, total }: { done: number; total: number }) {
  const radius = 9;
  const length = 2 * Math.PI * radius;
  const share = total > 0 ? done / total : 0;
  return (
    <svg className="setup-ring" width="24" height="24" viewBox="0 0 24 24" aria-hidden="true">
      <circle className="setup-ring-track" cx="12" cy="12" r={radius} />
      {/* nothing done yet: no arc at all (a round line end would leave a dot) */}
      {done > 0 ? (
        <circle
          className="setup-ring-value"
          cx="12"
          cy="12"
          r={radius}
          strokeDasharray={`${length * share} ${length}`}
          transform="rotate(-90 12 12)"
        />
      ) : null}
    </svg>
  );
}

export default function SetupChecklist() {
  const pathname = usePathname();
  const params = useSearchParams();
  const org = params.get('org') ?? '';
  const tab = params.get('tab') ?? '';
  const panel = params.get('panel') ?? '';

  /** What the server said last — possibly for another organization than the page shows. */
  const [answer, setAnswer] = useState<Checklist | null>(null);
  /** Folded or open, as the person left it (this browser); null until it is read. */
  const [preference, setPreference] = useState<'open' | 'closed' | null>(null);
  /** A toggle on the current page — it wins over the preference while the page stays. */
  const [toggled, setToggled] = useState<{ path: string; open: boolean } | null>(null);
  const [confirmHide, setConfirmHide] = useState(false);
  const [busy, setBusy] = useState(false);
  /** "Abhaken" could not be saved: the list says so instead of doing nothing. */
  const [tickFailed, setTickFailed] = useState(false);
  /** A phone: the open card would cover half the page. */
  const [narrow, setNarrow] = useState(false);

  // next to the chat preview of a channel (tabs "Design" and "Test") the corner
  // belongs to the chat window; the platform area is not about the organization
  const besidePreview =
    /^\/settings\/channels\/[^/]+$/.test(pathname) && (tab === 'design' || tab === 'test');
  const hidden = besidePreview || pathname.startsWith('/admin');
  // open on the overview pages; folded where somebody works on one thing — the
  // inbox, the tickets, an editor (a page below a list: /settings/agents/<id>) —
  // and on a phone
  const quiet =
    narrow ||
    pathname.startsWith('/inbox') ||
    pathname.startsWith('/tickets') ||
    /^\/settings\/[^/]+\/.+/.test(pathname);

  useEffect(() => {
    try {
      setPreference(window.localStorage.getItem(PREF_KEY) === 'closed' ? 'closed' : 'open');
    } catch {
      setPreference('open');
    }
  }, []);

  useEffect(() => {
    const query = window.matchMedia('(max-width: 600px)');
    const update = (): void => setNarrow(query.matches);
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);

  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  /**
   * When the answer for an organization ('' = none in the address) was "no
   * list". That hardly ever changes — a list exists from the sign-up on and
   * does not come back once closed — so it is believed for a few minutes
   * instead of being asked again on every change of page.
   */
  const none = useRef(new Map<string, number>());

  const load = useCallback(async (): Promise<void> => {
    const since = none.current.get(org);
    if (since !== undefined && Date.now() - since < NONE_TTL_MS) return;
    try {
      const response = await fetch(
        `/api/onboarding/checklist${org ? `?org=${encodeURIComponent(org)}` : ''}`,
        { cache: 'no-store' }
      );
      if (!response.ok) return;
      const body = (await response.json()) as { checklist: Checklist | null };
      if (!alive.current) return;
      if (body.checklist === null) none.current.set(org, Date.now());
      else none.current.delete(org);
      setAnswer(body.checklist);
    } catch {
      // no checklist is better than a broken page
    }
  }, [org]);

  // asked again on every change of page: that is when something was created
  useEffect(() => {
    if (hidden) return;
    void load();
  }, [load, hidden, pathname, tab, panel]);

  // never the list of another organization: after a switch the old answer is
  // still here until the new one arrives
  const list = answer && (org === '' || answer.orgId === org) ? answer : null;
  const complete = list ? checklistComplete(list.items) : false;

  // … and while items are open, every 20 seconds and whenever the window comes back
  useEffect(() => {
    if (hidden || !list || complete) return;
    const ask = (): void => {
      if (document.visibilityState === 'visible') void load();
    };
    const timer = setInterval(ask, POLL_MS);
    window.addEventListener('focus', ask);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', ask);
    };
  }, [hidden, list, complete, load]);

  const orgId = list?.orgId ?? '';
  const close = useCallback(async (): Promise<void> => {
    if (!orgId) return;
    // gone at once; if the write fails the list is simply back on the next page
    setAnswer(null);
    await closeSetupChecklist(orgId).catch(() => undefined);
  }, [orgId]);

  // everything is done: say so for a moment, then the list closes itself
  useEffect(() => {
    if (!complete || hidden) return;
    const timer = setTimeout(() => void close(), FAREWELL_MS);
    return () => clearTimeout(timer);
  }, [complete, hidden, close]);

  if (hidden || !list || preference === null) return null;

  const done = list.items.filter((item) => item.done).length;
  const total = list.items.length;
  const expanded =
    toggled && toggled.path === pathname ? toggled.open : preference === 'open' && !quiet;

  const toggle = (): void => {
    const next = !expanded;
    setToggled({ path: pathname, open: next });
    setConfirmHide(false);
    // where the list starts folded, opening and folding it is for this visit only
    if (quiet) return;
    setPreference(next ? 'open' : 'closed');
    try {
      window.localStorage.setItem(PREF_KEY, next ? 'open' : 'closed');
    } catch {
      // private mode: the preference lasts for this page only
    }
  };

  const tickTest = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setTickFailed(false);
    let saved = false;
    try {
      saved = (await markSetupTested(list.orgId)).ok;
    } catch {
      // not saved (no connection, session gone)
    }
    if (!alive.current) return;
    setBusy(false);
    if (!saved) {
      setTickFailed(true);
      return;
    }
    setAnswer((current) =>
      current
        ? {
            ...current,
            items: current.items.map((item) =>
              item.key === 'test' ? { ...item, done: true } : item
            ),
          }
        : current
    );
  };

  if (complete) {
    return (
      <aside className="setup-check setup-check--done" aria-label="Einrichtung" role="status">
        <span className="setup-mark setup-mark--done" aria-hidden="true">
          <Icon name="check" size={14} />
        </span>
        <span className="setup-done-text">
          <strong>Alles eingerichtet.</strong>
          <span>Agenten, Kanäle und Team findest du in der Seitenleiste.</span>
        </span>
        <button
          type="button"
          className="setup-icon-btn"
          onClick={() => void close()}
          aria-label="Checkliste schließen"
        >
          <Icon name="close" size={16} />
        </button>
      </aside>
    );
  }

  if (!expanded) {
    return (
      <aside className="setup-check" aria-label="Einrichtung">
        <button
          type="button"
          className="setup-pill"
          onClick={toggle}
          aria-expanded="false"
          aria-label={`Einrichtung, ${done} von ${total} erledigt – Checkliste öffnen`}
        >
          <ProgressRing done={done} total={total} />
          <span className="setup-pill-label">Einrichtung</span>
          <span className="setup-pill-count">
            {done} von {total}
          </span>
          <Icon name="chevronUp" size={16} />
        </button>
      </aside>
    );
  }

  const hasChat =
    list.items.find((item) => item.key === 'test')?.href.includes('tab=test') ?? false;

  return (
    <aside className="setup-check" aria-label="Einrichtung">
      <div className="setup-card" id="setup-check-card">
        <div className="setup-head">
          <ProgressRing done={done} total={total} />
          <div className="setup-head-text">
            <p className="setup-title">Deine Einrichtung</p>
            <p className="setup-sub">
              {done} von {total} erledigt
            </p>
          </div>
          <button
            type="button"
            className="setup-icon-btn"
            onClick={toggle}
            aria-expanded="true"
            aria-controls="setup-check-card"
            aria-label="Checkliste einklappen"
          >
            <Icon name="chevronDown" size={16} />
          </button>
        </div>

        {list.wizardOpen ? (
          <Link className="setup-resume" href="/willkommen">
            <Icon name="sparkle" size={14} />
            Assistent fortsetzen
            <Icon name="arrowRight" size={14} />
          </Link>
        ) : null}

        <ul className="setup-items">
          {list.items.map((item) => {
            const text = TEXTS[item.key];
            const help = item.key === 'test' && !hasChat ? TEST_WITHOUT_CHAT : text.help;
            return (
              <li key={item.key} className={`setup-item${item.done ? ' is-done' : ''}`}>
                <span
                  className={`setup-mark${item.done ? ' setup-mark--done' : ''}`}
                  aria-hidden="true"
                >
                  {item.done ? <Icon name="check" size={13} /> : null}
                </span>
                <Link className="setup-item-main" href={item.href}>
                  <span className="setup-item-title">
                    {text.title}
                    <span className="setup-sr">{item.done ? ' – erledigt' : ' – offen'}</span>
                  </span>
                  {item.done ? null : <span className="setup-item-help">{help}</span>}
                </Link>
                {item.key === 'test' && !item.done ? (
                  <button
                    type="button"
                    className="setup-tick"
                    onClick={() => void tickTest()}
                    disabled={busy}
                  >
                    Abhaken
                  </button>
                ) : item.done ? null : (
                  <Icon name="chevronRight" size={16} className="setup-item-arrow" />
                )}
              </li>
            );
          })}
        </ul>

        {tickFailed && !list.items.find((item) => item.key === 'test')?.done ? (
          <p className="setup-error" role="alert">
            Das hat gerade nicht geklappt. Bitte versuch es noch einmal.
          </p>
        ) : null}

        <div className="setup-foot">
          {confirmHide ? (
            <>
              <span>Die Checkliste verschwindet dauerhaft.</span>
              <button type="button" className="setup-link" onClick={() => void close()}>
                Ausblenden
              </button>
              <button type="button" className="setup-link" onClick={() => setConfirmHide(false)}>
                Abbrechen
              </button>
            </>
          ) : (
            <button type="button" className="setup-link" onClick={() => setConfirmHide(true)}>
              Checkliste ausblenden
            </button>
          )}
        </div>
      </div>
    </aside>
  );
}
