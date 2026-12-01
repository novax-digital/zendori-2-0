'use client';

import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { useRouter } from 'next/navigation';
import { sendReply } from '@/app/inbox/actions';
import type { SendReplyResult } from '@/app/inbox/actions';
import Button from '@/components/ui/Button';
import Callout from '@/components/ui/Callout';
import type { CannedResponseItem } from '@/lib/inbox/types';
import { useReplyOutbox } from './ReplyOutbox';

// The reply never reached the server (connection lost, or this tab is older
// than the version that is now live): say what helps, and keep the text.
const SEND_FAILED =
  'Antwort konnte nicht gesendet werden. Prüfe die Verbindung; bleibt es dabei, lade die Seite neu – dein Text bleibt erhalten.';

/** sendReply, with every way of not arriving turned into its error result. */
async function deliver(form: FormData): Promise<SendReplyResult> {
  try {
    return await sendReply(form);
  } catch {
    return { error: SEND_FAILED };
  }
}

/** Unsent text per conversation, for this browser tab only. */
const draftKey = (conversationId: string): string => `zendori:inbox-draft:${conversationId}`;

function readDraft(conversationId: string): string {
  try {
    return window.sessionStorage.getItem(draftKey(conversationId)) ?? '';
  } catch {
    return ''; // storage blocked: the composer works without it
  }
}

function writeDraft(conversationId: string, value: string): void {
  try {
    if (value) window.sessionStorage.setItem(draftKey(conversationId), value);
    else window.sessionStorage.removeItem(draftKey(conversationId));
  } catch {
    // storage blocked or full
  }
}

type ComposerProps = {
  orgId: string;
  conversationId: string;
  /** channels.type of the conversation — chat and WhatsApp send on Enter. */
  channelType?: string | null;
  cannedResponses: CannedResponseItem[];
};

/**
 * Reply box at the bottom of the thread: one outlined box with the text and
 * its bar (canned responses left, "Senden" right). Styles: app/styles/inbox.css.
 *
 * Sending works like in a messenger: the reply stands in the thread at once
 * (ReplyOutbox), the box is empty and keeps the cursor, and nothing on the page
 * is rebuilt — the next reply can be typed while this one is still on its way.
 */
export default function Composer({
  orgId,
  conversationId,
  channelType,
  cannedResponses,
}: ComposerProps) {
  const [content, setContent] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const router = useRouter();
  const outbox = useReplyOutbox();
  const input = useRef<HTMLTextAreaElement>(null);
  const enterSends = channelType === 'chat' || channelType === 'whatsapp';

  // A half-written reply survives a reload, a look at another conversation and
  // the inbox actions that still rebuild the page.
  useEffect(() => {
    const saved = readDraft(conversationId);
    if (saved) setContent((current) => current || saved);
  }, [conversationId]);

  function update(value: string): void {
    setContent(value);
    writeDraft(conversationId, value);
  }

  function send(): void {
    const text = content.trim();
    if (!text) return;
    update('');
    setError(null);
    setWarning(null);
    input.current?.focus();

    const form = new FormData();
    form.set('org', orgId);
    form.set('conversationId', conversationId);
    form.set('content', text);
    const key = outbox?.add(text);

    // A plain call, deliberately NOT inside a React transition or form action
    // (ReplyOutbox has the story). The reply is on screen from here on; the
    // refresh afterwards only fetches what else changed on the page.
    void deliver(form).then((result) => {
      if ('error' in result) {
        if (key !== undefined) outbox?.drop(key);
        // back into the box, in front of whatever was typed in the meantime
        const typedSince = input.current?.value ?? '';
        update(typedSince.trim() ? `${text}\n${typedSince}` : text);
        setError(result.error);
        return;
      }
      if (key !== undefined) {
        outbox?.confirm(key, {
          messageId: result.messageId,
          createdAt: result.createdAt,
          deliveryFailed: result.warning !== undefined,
        });
      }
      if (result.warning) setWarning(result.warning);
      // next task: the router is done with the action by then
      window.setTimeout(() => router.refresh(), 0);
    });
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>): void {
    // isComposing: Enter that only confirms an input-method suggestion
    if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
    const withModifier = event.metaKey || event.ctrlKey;
    // Chat and WhatsApp: Enter sends, Shift+Enter starts a new line. On a touch
    // keyboard Enter is the only way to a new line, so it never sends there.
    const plainEnterSends =
      enterSends && !event.shiftKey && !window.matchMedia('(pointer: coarse)').matches;
    if (!withModifier && !plainEnterSends) return;
    event.preventDefault();
    send();
  }

  return (
    // not a <form>: nothing here is submitted by the browser — send() does it
    <div className="inbox-composer">
      {error ? <Callout tone="danger">{error}</Callout> : null}
      {warning ? <Callout tone="danger">{warning}</Callout> : null}
      <div className="inbox-composer-box">
        <textarea
          ref={input}
          name="content"
          value={content}
          onChange={(event) => update(event.target.value)}
          onKeyDown={onKeyDown}
          placeholder="Antwort schreiben …"
          aria-label="Antwort schreiben"
          rows={3}
        />
        <div className="inbox-composer-bar">
          {cannedResponses.length > 0 ? (
            <select
              className="inbox-canned"
              value=""
              aria-label="Textbaustein einfügen"
              onChange={(event) => {
                const canned = cannedResponses.find((item) => item.id === event.target.value);
                if (!canned) return;
                update(canned.content);
                input.current?.focus();
              }}
            >
              <option value="" disabled>
                Textbaustein einfügen …
              </option>
              {cannedResponses.map((item) => (
                <option key={item.id} value={item.id}>
                  /{item.shortcut}
                </option>
              ))}
            </select>
          ) : null}
          {enterSends ? (
            <span className="inbox-composer-hint">
              Enter sendet · Umschalt + Enter für eine neue Zeile
            </span>
          ) : null}
          {/* type="button": the reply is sent by send(), not by a form submit —
              the app-wide submit spinner would block the button for the next
              reply while this one is still on its way */}
          <Button
            type="button"
            variant="primary"
            disabled={content.trim().length === 0}
            onClick={send}
          >
            Senden
          </Button>
        </div>
      </div>
    </div>
  );
}
