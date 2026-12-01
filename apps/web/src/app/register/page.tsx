// Self sign-up (Phase 16b, docs/signup.md): name, company, e-mail. The account
// only comes into being with the click on the mailed link — this page stores
// the request and sends the mail (actions.ts → lib/signup.ts). Public
// (middleware PUBLIC_PATHS) and bare (AppShell BARE_PREFIXES).
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { issueRenderToken } from '@zendori/channels';
import AuthSplit from '@/components/auth/AuthSplit';
import Icon from '@/components/ui/Icon';
import Button from '@/components/ui/Button';
import { legalDocuments, signupOpen } from '@/lib/legal';
import { getSessionUser } from '@/lib/supabase/session';
import RegisterForm from './RegisterForm';

export const metadata = { title: 'Registrieren' };

function BackToLogin() {
  return (
    <Link className="authx-link authx-back" href="/login">
      <Icon name="arrowLeft" size={15} />
      Zur Anmeldung
    </Link>
  );
}

export default async function RegisterPage({
  searchParams,
}: {
  searchParams: Promise<{ sent?: string }>;
}) {
  const { sent } = await searchParams;
  // somebody who is signed in has an account already
  if (await getSessionUser()) redirect('/');

  if (sent) {
    return (
      <AuthSplit
        chip="Registrierung"
        title="Schau in dein Postfach."
        subtitle="Wir haben dir gerade eine E-Mail geschickt. Mit dem Link darin bestätigst du deine Adresse und legst dein Passwort fest."
      >
        <div className="authx-done">
          <span className="authx-done-icon">
            <Icon name="mail" size={20} />
          </span>
          <span>
            Öffne die E-Mail und klicke auf <strong>„E-Mail bestätigen und loslegen“</strong>. Der
            Link gilt 48 Stunden. Nichts angekommen? Schau im Spam-Ordner nach oder melde dich in
            ein paar Minuten noch einmal an.
          </span>
        </div>
        <BackToLogin />
      </AuthSplit>
    );
  }

  // closed until the data processing agreement can be linked (lib/legal.ts)
  if (!signupOpen()) {
    return (
      <AuthSplit
        chip="Registrierung"
        title="Bald kannst du dich hier selbst registrieren."
        subtitle="Die Registrierung ist noch nicht freigeschaltet. Bis dahin richten wir dein Konto gern persönlich mit dir ein."
      >
        <div>
          <Button href="https://zendori.ai/demo" variant="primary">
            Demo-Anruf anfordern
          </Button>
        </div>
        <BackToLogin />
      </AuthSplit>
    );
  }

  const masterKey = process.env.MASTER_ENCRYPTION_KEY;
  return (
    <AuthSplit
      chip="Registrierung"
      title="Kostenlos starten."
      subtitle="Lege dein Konto an und richte deinen ersten KI-Agenten ein. Du testest in Ruhe – Zahlungsdaten brauchst du erst, wenn ein Kanal live geht."
      footer={
        <>
          Schon ein Konto? <Link href="/login">Anmelden</Link>
        </>
      }
    >
      <RegisterForm
        renderToken={masterKey ? issueRenderToken(masterKey, 'signup') : ''}
        documents={legalDocuments()}
      />
    </AuthSplit>
  );
}
