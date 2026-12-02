'use server';

import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { z } from 'zod';
import { verifyRenderToken } from '@zendori/channels';
import { SIGNUP_FORM_ERRORS, signupFormSchema, type SignupForm } from '@zendori/core';
import { legalDocuments, signupOpen } from '@/lib/legal';
import { checkRateLimit, clientIpFromHeaders } from '@/lib/rate-limit';
import { completeSignup, requestSignup } from '@/lib/signup';
import { createSupabaseServerClient } from '@/lib/supabase/server';

// The two submits of the self sign-up (Phase 16b, docs/signup.md): the form of
// /register and the password behind the confirmation link. Both are public —
// everything they are handed is checked here, and neither says whether an
// address is known.

/** Scope of the render token (see packages/channels form/render-token.ts). */
const RENDER_SCOPE = 'signup';

export interface SignupFormState {
  error: string | null;
  /** What was entered, so the form does not come back empty after an error. */
  values: { name: string; company: string; email: string };
}

function text(value: FormDataEntryValue | null): string {
  return typeof value === 'string' ? value.trim() : '';
}

const SENT = '/register?sent=1';

export async function submitSignup(
  _previous: SignupFormState,
  formData: FormData
): Promise<SignupFormState> {
  const values = {
    name: text(formData.get('name')).slice(0, 200),
    company: text(formData.get('company')).slice(0, 200),
    email: text(formData.get('email')).slice(0, 300),
  };
  const fail = (error: string): SignupFormState => ({ error, values });

  // the page does not show the form while the sign-up is closed (lib/legal.ts);
  // a request that comes anyway gets the same answer
  if (!signupOpen()) return fail('Die Registrierung ist noch nicht freigeschaltet.');

  // a field no person sees or fills in: a bot gets the same answer as a success
  if (text(formData.get('website')) !== '') redirect(SENT);

  const parsed = signupFormSchema.safeParse(values);
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path[0] as keyof SignupForm | undefined;
    return fail((field && SIGNUP_FORM_ERRORS[field]) ?? 'Bitte prüfe deine Angaben.');
  }
  if (formData.get('accept') !== 'on') {
    return fail('Bitte stimme den Bedingungen zu, um fortzufahren.');
  }

  // the form must have been rendered a moment ago (not posted blindly by a script)
  const masterKey = process.env.MASTER_ENCRYPTION_KEY;
  if (masterKey) {
    const verdict = verifyRenderToken(masterKey, RENDER_SCOPE, text(formData.get('rt')));
    if (verdict === 'too_fast') return fail('Das ging sehr schnell. Bitte sende das Formular noch einmal ab.');
    if (verdict !== 'ok') return fail('Die Seite war zu lange geöffnet. Bitte lade sie neu und versuche es noch einmal.');
  }

  const ip = clientIpFromHeaders(await headers());
  if (!(await checkRateLimit('signup-ip', ip))) {
    return fail('Zu viele Anmeldungen von diesem Anschluss. Bitte versuche es in einer Stunde erneut.');
  }
  // per address: quietly no further mail — the answer stays the same
  if (!(await checkRateLimit('signup-email', parsed.data.email))) redirect(SENT);

  const outcome = await requestSignup(parsed.data, legalDocuments());
  if (outcome === 'unavailable') {
    return fail('Die Anmeldung ist gerade nicht möglich. Bitte versuche es später erneut.');
  }
  if (outcome === 'failed') {
    return fail('Die E-Mail konnte nicht gesendet werden. Bitte prüfe die Adresse und versuche es erneut.');
  }
  redirect(SENT);
}

export interface SignupPasswordState {
  error: string | null;
  /** Where to go when the link itself is the problem (shown under the message). */
  next?: { href: string; label: string };
}

// A link that stopped working while the page was open (it expired, or it was
// used in another tab). The form says so itself — it does not count on the page
// being rendered again, which a production build cannot promise for a page
// that is already on screen (CLAUDE.md §12).
const LINK_PROBLEMS: Record<'invalid' | 'expired' | 'completed', SignupPasswordState> = {
  invalid: {
    error: 'Dieser Bestätigungslink ist ungültig. Bitte registriere dich noch einmal.',
    next: { href: '/register', label: 'Neu registrieren' },
  },
  expired: {
    error: 'Dieser Bestätigungslink ist abgelaufen. Registriere dich noch einmal, dann bekommst du einen neuen.',
    next: { href: '/register', label: 'Neu registrieren' },
  },
  completed: {
    error: 'Dieses Konto ist bereits bestätigt. Melde dich mit deiner E-Mail-Adresse und deinem Passwort an.',
    next: { href: '/login', label: 'Zur Anmeldung' },
  },
};

const passwordSchema = z.string().min(8).max(200);

export async function finishSignup(
  _previous: SignupPasswordState,
  formData: FormData
): Promise<SignupPasswordState> {
  const token = text(formData.get('token'));
  const password = typeof formData.get('password') === 'string' ? String(formData.get('password')) : '';
  const confirm = typeof formData.get('confirm') === 'string' ? String(formData.get('confirm')) : '';

  if (!passwordSchema.safeParse(password).success) {
    return { error: 'Das Passwort muss mindestens 8 Zeichen lang sein.' };
  }
  if (password !== confirm) return { error: 'Die Passwörter stimmen nicht überein.' };

  const ip = clientIpFromHeaders(await headers());
  if (!(await checkRateLimit('signup-complete-ip', ip))) {
    return { error: 'Zu viele Versuche. Bitte versuche es in einer Stunde erneut.' };
  }

  const result = await completeSignup(token, password);
  if (!result.ok) {
    if (result.reason === 'account_exists') {
      redirect(
        `/login?notice=${encodeURIComponent('Für diese E-Mail-Adresse gibt es schon ein Konto. Bitte melde dich an.')}`
      );
    }
    if (result.reason === 'weak_password') {
      return { error: 'Dieses Passwort ist zu unsicher. Bitte wähle ein anderes.' };
    }
    if (result.reason === 'failed') {
      return { error: 'Das Konto konnte nicht angelegt werden. Bitte versuche es gleich noch einmal.' };
    }
    return LINK_PROBLEMS[result.reason];
  }

  // signed in right away: the password was just chosen by the person at the keyboard
  const supabase = await createSupabaseServerClient();
  const { error } = await supabase.auth.signInWithPassword({ email: result.email, password });
  if (error) {
    redirect(
      `/login?notice=${encodeURIComponent('Dein Konto ist angelegt. Bitte melde dich jetzt an.')}`
    );
  }
  // the setup wizard (Phase 16c); without one waiting it passes on into the app
  redirect('/willkommen');
}
