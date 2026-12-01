'use client';

// Last resort: the root layout itself failed (error.tsx covers everything
// below it). Next replaces the whole document with this component, so it
// brings its own <html>/<body> and styles itself inline — the app's
// stylesheets and the sidebar are not there.

export default function GlobalError({
  error,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <html lang="de">
      <body
        style={{
          margin: 0,
          minHeight: '100vh',
          display: 'grid',
          placeItems: 'center',
          padding: 24,
          background: '#f8fafc',
          color: '#1e293b',
          fontFamily:
            "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif",
        }}
      >
        <main role="alert" style={{ maxWidth: 420, textAlign: 'center' }}>
          <h1 style={{ margin: '0 0 8px', fontSize: 20, fontWeight: 600 }}>
            Zendori konnte nicht geladen werden
          </h1>
          <p style={{ margin: '0 0 20px', fontSize: 14, lineHeight: 1.6, color: '#64748b' }}>
            Gespeicherte Daten sind davon nicht betroffen. Bitte lade die Seite neu.
            {error.digest ? (
              <>
                <br />
                Fehler-ID: {error.digest}
              </>
            ) : null}
          </p>
          <button
            type="button"
            onClick={() => window.location.reload()}
            style={{
              height: 36,
              padding: '0 16px',
              border: 0,
              borderRadius: 8,
              background: '#0895a1',
              color: '#ffffff',
              fontSize: 14,
              fontWeight: 600,
              cursor: 'pointer',
            }}
          >
            Seite neu laden
          </button>
        </main>
      </body>
    </html>
  );
}
