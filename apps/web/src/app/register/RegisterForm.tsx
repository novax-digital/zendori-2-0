'use client';

// The form of /register (Phase 16b). Submitted through a server action with
// useActionState, so an error shows in place and what was typed stays.
import { Fragment, useActionState } from 'react';
import type { LegalDocument } from '@zendori/core';
import { AuthSubmit, AuthTextField } from '@/components/auth/AuthFields';
import Callout from '@/components/ui/Callout';
import { submitSignup, type SignupFormState } from './actions';

const INITIAL: SignupFormState = { error: null, values: { name: '', company: '', email: '' } };

/**
 * "A", "A und die B", "A, die B und die C" — each one a link that opens in a
 * new tab. The caller writes the first article ("die AGB …"); every further
 * document brings its own (all three are "die").
 */
function DocumentLinks({ documents }: { documents: LegalDocument[] }) {
  return (
    <>
      {documents.map((document, index) => (
        <Fragment key={document.key}>
          {index === 0 ? '' : index === documents.length - 1 ? ' und die ' : ', die '}
          <a href={document.url} target="_blank" rel="noopener noreferrer">
            {document.label}
          </a>
        </Fragment>
      ))}
    </>
  );
}

export default function RegisterForm({
  renderToken,
  documents,
}: {
  /** Proves the form was rendered a moment ago (empty when not configured). */
  renderToken: string;
  /** What the checkbox links: terms and agreement are accepted, the privacy policy is noted. */
  documents: LegalDocument[];
}) {
  const [state, action] = useActionState(submitSignup, INITIAL);
  const accepted = documents.filter((document) => document.key !== 'privacy');
  const noted = documents.filter((document) => document.key === 'privacy');

  return (
    <form className="authx-form" action={action}>
      {state.error ? <Callout tone="danger">{state.error}</Callout> : null}
      <input type="hidden" name="rt" value={renderToken} />
      <div className="authx-hp" aria-hidden="true">
        <label>
          Website
          <input type="text" name="website" tabIndex={-1} autoComplete="off" />
        </label>
      </div>
      <AuthTextField
        id="name"
        name="name"
        label="Dein Name"
        icon="user"
        autoComplete="name"
        placeholder="Max Mustermann"
        required
        minLength={2}
        maxLength={120}
        defaultValue={state.values.name}
      />
      <AuthTextField
        id="company"
        name="company"
        label="Unternehmen"
        icon="building"
        autoComplete="organization"
        placeholder="Beispiel GmbH"
        required
        minLength={2}
        maxLength={120}
        defaultValue={state.values.company}
      />
      <AuthTextField
        id="email"
        name="email"
        type="email"
        label="E-Mail"
        icon="mail"
        autoComplete="email"
        placeholder="du@firma.de"
        required
        maxLength={254}
        defaultValue={state.values.email}
      />
      <label className="authx-check">
        <input type="checkbox" name="accept" required />
        {/* the page renders this form only with all three documents (signupOpen) */}
        <span>
          Ich akzeptiere die <DocumentLinks documents={accepted} /> und habe die{' '}
          <DocumentLinks documents={noted} /> zur Kenntnis genommen.
        </span>
      </label>
      <AuthSubmit label="Konto anlegen" pendingLabel="Wird gesendet …" />
    </form>
  );
}
