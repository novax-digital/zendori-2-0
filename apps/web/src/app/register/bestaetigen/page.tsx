// The page behind the confirmation link of the self sign-up (Phase 16b,
// docs/signup.md). Opening it changes nothing (mail scanners follow links);
// only submitting a password creates account and organization. A link that is
// unknown, too old or already used says so and offers the way on.
import Link from 'next/link';
import { firstNameOf } from '@zendori/core';
import AuthSplit from '@/components/auth/AuthSplit';
import Button from '@/components/ui/Button';
import Callout from '@/components/ui/Callout';
import { loadSignup } from '@/lib/signup';
import PasswordForm from './PasswordForm';

export const metadata = { title: 'Konto bestätigen', robots: { index: false } };

export default async function ConfirmSignupPage({
  searchParams,
}: {
  searchParams: Promise<{ token?: string }>;
}) {
  const { token } = await searchParams;
  const signup = token ? await loadSignup(token) : null;

  if (!signup || !token) {
    return (
      <AuthSplit chip="Registrierung" title="Dieser Link funktioniert nicht.">
        <Callout tone="danger" title="Der Bestätigungslink ist ungültig.">
          Bitte öffne den Link aus der E-Mail noch einmal vollständig – oder melde dich neu an.
        </Callout>
        <div>
          <Button href="/register" variant="primary">
            Neu anmelden
          </Button>
        </div>
      </AuthSplit>
    );
  }

  if (signup.state === 'completed') {
    return (
      <AuthSplit chip="Registrierung" title="Du bist schon dabei.">
        <Callout tone="success" title="Dieses Konto ist bereits bestätigt.">
          Melde dich mit deiner E-Mail-Adresse und deinem Passwort an.
        </Callout>
        <div>
          <Button href="/login" variant="primary">
            Zur Anmeldung
          </Button>
        </div>
      </AuthSplit>
    );
  }

  if (signup.state === 'expired') {
    return (
      <AuthSplit chip="Registrierung" title="Der Link ist abgelaufen.">
        <Callout tone="warn" title="Bestätigungslinks gelten 48 Stunden.">
          Melde dich einfach noch einmal an, dann bekommst du einen neuen Link.
        </Callout>
        <div>
          <Button href="/register" variant="primary">
            Neu anmelden
          </Button>
        </div>
      </AuthSplit>
    );
  }

  return (
    <AuthSplit
      chip="Fast geschafft"
      title={`Hallo ${firstNameOf(signup.name)}, lege dein Passwort fest.`}
      subtitle={
        <>
          Damit ist deine E-Mail-Adresse <strong>{signup.email}</strong> bestätigt und dein Konto
          angelegt.
        </>
      }
      footer={
        <>
          Nicht du? <Link href="/register">Mit anderer Adresse anmelden</Link>
        </>
      }
    >
      <PasswordForm token={token} />
    </AuthSplit>
  );
}
