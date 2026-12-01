'use client';

// What the app shows when a page (or an action on it) fails — instead of
// nothing: without this file Next takes the page off the screen and leaves the
// area right of the sidebar empty. The sidebar stays, so the way back to every
// other area does too.
//
// Typical causes: the database or the network did not answer, or this browser
// tab is older than the version that is live now (a click then asks for
// something the server no longer knows) — "Seite neu laden" fixes the latter.
import { startTransition } from 'react';
import { useRouter } from 'next/navigation';
import Button from '@/components/ui/Button';
import { EmptyState } from '@/components/ui/Layout';

export default function AppError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  const router = useRouter();

  return (
    <div className="app-error" role="alert">
      <EmptyState
        title="Das hat gerade nicht geklappt"
        text={
          <>
            Die Seite konnte nicht geladen oder die Aktion nicht ausgeführt werden. Gespeicherte
            Daten sind davon nicht betroffen. Versuch es noch einmal – oder lade die Seite neu,
            falls sie schon länger geöffnet ist.
            {error.digest ? (
              <>
                <br />
                <span className="app-error-id">Fehler-ID: {error.digest}</span>
              </>
            ) : null}
          </>
        }
        action={
          <span className="app-error-actions">
            <Button
              type="button"
              variant="primary"
              onClick={() => {
                // ask the server again AND leave the error state, in one step
                startTransition(() => {
                  router.refresh();
                  reset();
                });
              }}
            >
              Erneut versuchen
            </Button>
            <Button type="button" onClick={() => window.location.reload()}>
              Seite neu laden
            </Button>
          </span>
        }
      />
    </div>
  );
}
