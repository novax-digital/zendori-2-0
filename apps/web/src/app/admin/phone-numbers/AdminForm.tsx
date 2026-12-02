'use client';

// A form of the order drawer in Admin → Telefonnummern whose answer must be
// seen: the order, and recording Twilio's decision about a customer's proof.
//
// A redirect back into the same open drawer does not reliably repaint it in
// the production build (CLAUDE.md §12 — measured 2026-12-02: the drawer kept
// its old state or vanished). So the action answers with data instead: an
// error is shown right here; on success the page is loaded anew from the
// address the action names (a full load, which always shows the new state).
import { useRef, useState, type FormEvent, type ReactNode } from 'react';
import Callout from '@/components/ui/Callout';

export type AdminFormResult = { error: string } | { go: string };

export default function AdminForm({
  id,
  className,
  action,
  children,
}: {
  id?: string;
  className?: string;
  action: (formData: FormData) => Promise<AdminFormResult>;
  children: ReactNode;
}) {
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const busy = useRef(false);

  async function onSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    setError(null);
    const data = new FormData(event.currentTarget);
    try {
      const result = await action(data);
      if ('go' in result) {
        // stays "pending" until the new page is there
        window.location.assign(result.go);
        return;
      }
      setError(result.error);
    } catch (thrown) {
      // a redirect of the action (e.g. the session ran out) is Next's to handle
      if (thrown && typeof thrown === 'object' && 'digest' in thrown) throw thrown;
      setError('Das hat gerade nicht geklappt. Bitte noch einmal.');
    }
    busy.current = false;
    setPending(false);
  }

  return (
    <form
      id={id}
      className={className}
      onSubmit={(event) => void onSubmit(event)}
      aria-busy={pending}
      data-pending={pending ? 'true' : undefined}
    >
      {error ? <Callout tone="danger">{error}</Callout> : null}
      {children}
    </form>
  );
}
