'use client';

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { formatDateTime } from '@/lib/inbox/format';

// The replies an agent just sent from this page. The Composer puts a reply here
// the moment "Senden" is pressed and the thread shows it at once — first marked
// "wird gesendet …", then, when the server has saved it, looking exactly like a
// saved message. That bubble IS the message on screen until the page data
// arrives that contains it: the thread tells <PendingReplies> which messages it
// renders, and an entry disappears in the very render that shows its message.
// Never a frame with both, never one with neither.
//
// It is built this way so that sending does not depend on the page refreshing.
// In the production build a refresh often is not applied (the React that Next
// 15.5 ships loses the wake-up of a page update whose data arrives in several
// parts — docs/chat-messenger.md). The reply is on screen regardless; the
// refresh only swaps it for its saved twin, whenever it gets through.
//
// Plain state on purpose: no useOptimistic, no transition. Both tie the entry
// to exactly the kind of page update that gets lost.

export type SentReply = {
  /** Unique within this outbox only. */
  key: number;
  content: string;
  /** Set once the server has saved the reply. */
  saved: { messageId: string; createdAt: string; deliveryFailed: boolean } | null;
};

type Outbox = {
  replies: SentReply[];
  /** Shows the reply in the thread; returns its key. */
  add: (content: string) => number;
  /** The server saved it. */
  confirm: (key: number, saved: NonNullable<SentReply['saved']>) => void;
  /** It was not sent: take the bubble away. */
  drop: (key: number) => void;
  /** The thread shows these messages now — their entries are finished. */
  forget: (messageIds: string[]) => void;
};

const OutboxContext = createContext<Outbox | null>(null);

/** Wraps the thread and the reply area of ONE conversation (key it by the conversation). */
export function ReplyOutbox({ children }: { children: ReactNode }) {
  const [replies, setReplies] = useState<SentReply[]>([]);
  const nextKey = useRef(0);

  const add = useCallback((content: string): number => {
    nextKey.current += 1;
    const key = nextKey.current;
    setReplies((current) => [...current, { key, content, saved: null }]);
    return key;
  }, []);
  const confirm = useCallback((key: number, saved: NonNullable<SentReply['saved']>): void => {
    setReplies((current) =>
      current.map((reply) => (reply.key === key ? { ...reply, saved } : reply))
    );
  }, []);
  const drop = useCallback((key: number): void => {
    setReplies((current) => current.filter((reply) => reply.key !== key));
  }, []);
  const forget = useCallback((messageIds: string[]): void => {
    setReplies((current) => {
      const rest = current.filter(
        (reply) => reply.saved === null || !messageIds.includes(reply.saved.messageId)
      );
      return rest.length === current.length ? current : rest;
    });
  }, []);

  const outbox = useMemo(
    () => ({ replies, add, confirm, drop, forget }),
    [replies, add, confirm, drop, forget]
  );
  return <OutboxContext.Provider value={outbox}>{children}</OutboxContext.Provider>;
}

/** Null outside a <ReplyOutbox> — the caller then simply sends without the preview. */
export function useReplyOutbox(): Outbox | null {
  return useContext(OutboxContext);
}

/**
 * The bubbles of the replies sent from this page that the thread does not show
 * yet. Belongs FIRST inside .inbox-messages: that container is column-reverse,
 * so its first child is the newest message. Markup and classes are the ones of
 * MessageThread — a confirmed bubble and its saved twin look the same.
 */
export function PendingReplies({
  shownIds,
}: {
  /** ids of the saved messages the thread renders right now */
  shownIds: string[];
}) {
  const outbox = useContext(OutboxContext);
  const newest = useRef<HTMLDivElement>(null);
  const replies = outbox?.replies ?? [];
  // dropped in the same render that shows the saved message — no frame with both
  const own = replies.filter(
    (reply) => reply.saved === null || !shownIds.includes(reply.saved.messageId)
  );
  const forget = outbox?.forget;
  const count = own.length;

  // tidy up: entries whose message the thread shows are done
  useEffect(() => {
    forget?.(shownIds);
  }, [forget, shownIds]);

  // Whoever sends wants to see it: back to the newest message, also after
  // scrolling up through the thread.
  useEffect(() => {
    if (count > 0) newest.current?.scrollIntoView({ block: 'nearest' });
  }, [count]);

  if (count === 0) return null;
  return (
    <>
      {[...own].reverse().map((reply, index) => (
        <div
          key={reply.key}
          ref={index === 0 ? newest : undefined}
          className={`inbox-msg inbox-msg-out${reply.saved ? '' : ' inbox-msg--sending'}`}
        >
          <div className="inbox-msg-bubble">{reply.content}</div>
          <div className="inbox-msg-meta" aria-live="polite">
            {reply.saved ? (
              <>
                Agent · {formatDateTime(reply.saved.createdAt)}
                {reply.saved.deliveryFailed ? (
                  <span className="inbox-msg-failed"> · Zustellung fehlgeschlagen</span>
                ) : null}
              </>
            ) : (
              'Agent · wird gesendet …'
            )}
          </div>
        </div>
      ))}
    </>
  );
}
