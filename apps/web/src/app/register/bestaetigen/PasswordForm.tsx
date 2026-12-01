'use client';

// Behind the confirmation link: choose a password. Submitting it is what uses
// the link up (not opening the page — mail scanners open links too).
import { useActionState } from 'react';
import { AuthPasswordField, AuthSubmit } from '@/components/auth/AuthFields';
import Button from '@/components/ui/Button';
import Callout from '@/components/ui/Callout';
import { finishSignup, type SignupPasswordState } from '../actions';

const INITIAL: SignupPasswordState = { error: null };

export default function PasswordForm({ token }: { token: string }) {
  const [state, action] = useActionState(finishSignup, INITIAL);
  return (
    <form className="authx-form" action={action}>
      <input type="hidden" name="token" value={token} />
      <AuthPasswordField
        id="password"
        name="password"
        label="Passwort"
        required
        minLength={8}
        autoComplete="new-password"
        placeholder="Mindestens 8 Zeichen"
      />
      <AuthPasswordField
        id="confirm"
        name="confirm"
        label="Passwort bestätigen"
        required
        minLength={8}
        autoComplete="new-password"
        placeholder="Noch einmal eingeben"
      />
      {state.error ? (
        <Callout
          tone="danger"
          action={
            state.next ? (
              <Button href={state.next.href} size="sm">
                {state.next.label}
              </Button>
            ) : undefined
          }
        >
          {state.error}
        </Callout>
      ) : null}
      <AuthSubmit label="Konto anlegen und loslegen" pendingLabel="Konto wird angelegt …" />
    </form>
  );
}
