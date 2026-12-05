import {
  startTransition,
  useEffect,
  useId,
  useOptimistic,
  useRef,
  useState,
  type FormEvent,
} from 'react';
import type { LocalNoteRecord } from '../network/contracts';
import { useNetwork } from '../network/NetworkProvider';
import {
  IconAlertTriangle,
  IconChevronDown,
  IconClock,
  IconRefresh,
  IconShieldCheck,
  IconTrash,
} from './Icons';

interface OptimisticNotesPanelProps {
  notes: LocalNoteRecord[];
}

type OptimisticNoteAction =
  | { type: 'upsert'; note: LocalNoteRecord }
  | { type: 'delete'; id: string };

function createTempUuid(): string {
  if (
    typeof globalThis.crypto !== 'undefined' &&
    typeof globalThis.crypto.randomUUID === 'function'
  ) {
    return globalThis.crypto.randomUUID();
  }
  return '00000000-0000-4000-8000-000000000001';
}

function getStatusPillProps(status: LocalNoteRecord['syncStatus']): {
  label: string;
  classes: string;
} {
  switch (status) {
    case 'synced':
      return {
        label: 'Synced',
        classes: 'border-emerald-400/35 bg-emerald-500/10 text-emerald-300',
      };
    case 'syncing':
      return {
        label: 'Syncing...',
        classes: 'border-white/[0.14] bg-white/[0.06] text-[#FAFAFA]',
      };
    case 'failed':
      return {
        label: 'Failed',
        classes: 'border-rose-500/45 bg-rose-500/10 text-rose-300',
      };
    case 'queued':
    default:
      return {
        label: 'Queued Locally',
        classes: 'border-amber-400/45 bg-amber-500/10 text-amber-200',
      };
  }
}

export function OptimisticNotesPanel({ notes }: OptimisticNotesPanelProps) {
  const {
    activeModuleId,
    prediction,
    standardReactiveMode,
    saveNoteOptimistic,
    deleteNoteOptimistic,
    triggerSyncNow,
    outboxStats,
  } = useNetwork();

  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [tagsText, setTagsText] = useState('tunnel-notes');
  const [titleTouched, setTitleTouched] = useState(false);
  const [titleError, setTitleError] = useState<string | null>(null);
  const [statusFeedback, setStatusFeedback] = useState<string | null>(null);

  const titleInputRef = useRef<HTMLInputElement | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const formHeadingId = useId();
  const titleId = useId();
  const titleErrorId = useId();
  const bodyId = useId();
  const tagsId = useId();

  const [optimisticNotes, applyOptimistic] = useOptimistic<
    LocalNoteRecord[],
    OptimisticNoteAction
  >(notes, (state, action) => {
    switch (action.type) {
      case 'upsert': {
        const filtered = state.filter((n) => n.id !== action.note.id);
        return [action.note, ...filtered];
      }
      case 'delete':
        return state.filter((n) => n.id !== action.id);
    }
  });

  const validateTitle = (value: string): string | null => {
    if (value.trim().length === 0) {
      return 'Enter a short title before saving your field note.';
    }
    return null;
  };

  const submitNotePayload = (noteTitle: string, noteBody: string, rawTags: string) => {
    const id = createTempUuid();
    const nowIso = new Date().toISOString();
    const tags = rawTags
      .split(',')
      .map((t) => t.trim())
      .filter((t) => t.length > 0);

    const optimisticStatus: LocalNoteRecord['syncStatus'] =
      !standardReactiveMode && prediction.state === 'OFFLINE_FIRST'
        ? 'queued'
        : 'syncing';

    const optimisticRecord: LocalNoteRecord = {
      id,
      moduleId: activeModuleId,
      title: noteTitle.trim(),
      body: noteBody.trim(),
      tags,
      version: 1,
      clientUpdatedAt: nowIso,
      updatedAt: nowIso,
      syncStatus: optimisticStatus,
      pendingOp: 'upsert',
      deletedAt: null,
      idempotencyKey: null,
    };

    startTransition(async () => {
      applyOptimistic({ type: 'upsert', note: optimisticRecord });
      const outcome = await saveNoteOptimistic({
        id,
        moduleId: activeModuleId,
        title: noteTitle.trim(),
        body: noteBody.trim(),
        tags,
        clientUpdatedAt: nowIso,
      });

      if (!mountedRef.current) {
        return;
      }

      if (outcome.ok && !outcome.queued) {
        setStatusFeedback('Note saved and synced to cloud workspace.');
      } else if (outcome.queued) {
        setStatusFeedback(
          'Saved locally — queued for automatic recovery sync when signal returns.',
        );
      } else {
        setStatusFeedback(
          'Reactive network request failed — write could not persist to server.',
        );
      }
    });
  };

  const handleSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const err = validateTitle(title);
    if (err) {
      setTitleTouched(true);
      setTitleError(err);
      titleInputRef.current?.focus();
      return;
    }

    const nextTitle = title;
    const nextBody = body;
    const nextTags = tagsText;
    setTitle('');
    setBody('');
    setTitleTouched(false);
    setTitleError(null);

    submitNotePayload(nextTitle, nextBody, nextTags);
  };

  const handleQuickTunnelNote = () => {
    const stamp = new Date().toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    submitNotePayload(
      `Field Note (${prediction.state} @ ${stamp})`,
      `Captured automatically under ${Math.round(prediction.rttMs)}ms link latency.`,
      `commuter,${prediction.state.toLowerCase()}`,
    );
  };

  const handleDeleteNote = (noteId: string) => {
    startTransition(async () => {
      applyOptimistic({ type: 'delete', id: noteId });
      await deleteNoteOptimistic(noteId);
    });
  };

  return (
    <section
      aria-labelledby={formHeadingId}
      className="wp-surface flex min-w-0 flex-1 flex-col rounded-2xl border border-white/[0.08] bg-[#111114] p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.08] pb-3">
        <div>
          <h2
            id={formHeadingId}
            className="text-sm font-semibold tracking-tight text-[#FAFAFA]"
          >
            Field Notes
          </h2>
          <p className="text-xs text-[#A1A1AA] tabular-nums">
            Instant save with background cloud sync ·{' '}
            {outboxStats.pendingP0 + outboxStats.pendingP1 > 0
              ? `${outboxStats.pendingP0 + outboxStats.pendingP1} queued offline`
              : outboxStats.inFlight > 0
                ? `${outboxStats.inFlight} syncing`
                : 'All notes synced'}
          </p>
        </div>

        <button
          type="button"
          onClick={() => void triggerSyncNow()}
          className="inline-flex min-h-8 items-center gap-1.5 rounded-lg border border-white/[0.10] bg-white/[0.03] px-2.5 text-xs font-medium text-[#FAFAFA] hover:border-white/[0.20] hover:bg-white/[0.06]"
        >
          <IconRefresh className="size-3.5" />
          <span>Sync Now</span>
        </button>
      </div>

      <form
        onSubmit={handleSubmit}
        aria-labelledby={formHeadingId}
        noValidate
        className="mt-3 space-y-2.5"
      >
        <div>
          <label
            htmlFor={titleId}
            className="mb-1 block text-xs font-medium text-[#A1A1AA]"
          >
            Note Title <span aria-hidden="true" className="text-amber-300">*</span>
          </label>
          <input
            ref={titleInputRef}
            id={titleId}
            name="title"
            type="text"
            required
            value={title}
            aria-invalid={titleError ? 'true' : undefined}
            aria-describedby={titleError ? titleErrorId : undefined}
            placeholder="e.g., Signal check near Central Station"
            onChange={(e) => {
              const nextVal = e.target.value;
              setTitle(nextVal);
              if (titleError && validateTitle(nextVal) === null) {
                setTitleError(null);
              }
            }}
            onBlur={() => {
              if (titleTouched) {
                setTitleError(validateTitle(title));
              }
            }}
            className="min-h-9 w-full rounded-lg border border-white/[0.08] bg-[#09090B] px-3 text-sm text-[#FAFAFA] placeholder:text-zinc-600 focus:border-white/30"
          />
          {titleError && (
            <p id={titleErrorId} className="mt-1 text-xs text-rose-400">
              {titleError}
            </p>
          )}
        </div>

        <div>
          <label
            htmlFor={bodyId}
            className="mb-1 block text-xs font-medium text-[#A1A1AA]"
          >
            Observation
          </label>
          <textarea
            id={bodyId}
            name="body"
            rows={2}
            value={body}
            onChange={(e) => setBody(e.target.value)}
            placeholder="Add field notes online or inside tunnel blackout..."
            className="w-full rounded-lg border border-white/[0.08] bg-[#09090B] px-3 py-2 text-sm text-[#FAFAFA] placeholder:text-zinc-600 focus:border-white/30"
          />
        </div>

        <details className="wp-disclosure rounded-lg border border-white/[0.06] bg-[#09090B] px-3 py-1.5">
          <summary className="inline-flex items-center gap-1.5 text-xs font-medium text-[#A1A1AA]">
            <IconChevronDown className="wp-disclosure-chevron size-3.5 text-zinc-500" />
            <span>Optional tags ({tagsText || 'none'})</span>
          </summary>
          <div className="mt-2 pb-1">
            <label
              htmlFor={tagsId}
              className="mb-1 block text-xs font-medium text-[#A1A1AA]"
            >
              Tags (comma-separated)
            </label>
            <input
              id={tagsId}
              name="tags"
              type="text"
              value={tagsText}
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              onChange={(e) => setTagsText(e.target.value)}
              className="min-h-8 w-full rounded-lg border border-white/[0.08] bg-[#111114] px-3 text-xs text-[#FAFAFA]"
            />
          </div>
        </details>

        <div className="flex flex-wrap items-center gap-2 pt-0.5">
          <button
            type="submit"
            className="min-h-9 flex-1 rounded-lg bg-[#FAFAFA] px-3.5 text-xs font-semibold text-[#09090B] hover:bg-zinc-200"
          >
            Save Note
          </button>

          <button
            type="button"
            onClick={handleQuickTunnelNote}
            className="min-h-9 rounded-lg border border-white/[0.10] bg-white/[0.03] px-3 text-xs font-medium text-[#FAFAFA] hover:border-white/[0.20] hover:bg-white/[0.06]"
          >
            + Quick Log
          </button>
        </div>
      </form>

      {statusFeedback && (
        <div
          role="status"
          aria-live="polite"
          className="mt-2.5 rounded-lg border border-white/[0.08] bg-[#09090B] px-3 py-1.5 text-xs text-[#A1A1AA]"
        >
          {statusFeedback}
        </div>
      )}

      {/* Notes Stream */}
      <ul
        aria-label="Saved field notes"
        className="wp-scroller mt-3 max-h-60 space-y-2 overflow-y-auto pr-1"
      >
        {optimisticNotes.length === 0 ? (
          <li className="rounded-xl border border-dashed border-white/[0.08] p-4 text-center text-xs text-[#A1A1AA]">
            No field notes yet. Save a note above online or offline.
          </li>
        ) : (
          optimisticNotes.map((note) => {
            const pill = getStatusPillProps(note.syncStatus);
            return (
              <li
                key={note.id}
                className="rounded-xl border border-white/[0.06] bg-[#09090B]/80 p-3"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <h3 className="truncate text-xs font-semibold text-[#FAFAFA] sm:text-sm">
                      {note.title}
                    </h3>
                    {note.body && (
                      <p className="mt-0.5 line-clamp-2 text-xs text-[#A1A1AA]">
                        {note.body}
                      </p>
                    )}
                  </div>

                  <button
                    type="button"
                    onClick={() => handleDeleteNote(note.id)}
                    aria-label={`Delete note ${note.title}`}
                    className="inline-flex min-h-7 min-w-7 shrink-0 items-center justify-center rounded-md border border-white/[0.08] text-zinc-500 hover:border-rose-500/40 hover:bg-rose-500/10 hover:text-rose-300"
                  >
                    <IconTrash className="size-3.5" />
                  </button>
                </div>

                <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
                  <span
                    className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium ${pill.classes}`}
                  >
                    {note.syncStatus === 'synced' ? (
                      <IconShieldCheck className="size-3" />
                    ) : note.syncStatus === 'failed' ? (
                      <IconAlertTriangle className="size-3" />
                    ) : note.syncStatus === 'syncing' ? (
                      <IconRefresh className="size-3 animate-spin" />
                    ) : (
                      <IconClock className="size-3" />
                    )}
                    <span>{pill.label}</span>
                  </span>

                  <span className="font-mono text-[10px] text-zinc-500 tabular-nums">
                    v{note.version}
                  </span>
                </div>
              </li>
            );
          })
        )}
      </ul>
    </section>
  );
}
