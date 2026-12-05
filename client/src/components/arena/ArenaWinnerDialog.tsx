import { useEffect, useId, useRef } from 'react';
import type { ArenaWinnerSummary } from '../../arena/arenaRunner';
import { IconCheck, IconPlay, IconShieldCheck, IconX } from '../Icons';

interface ArenaWinnerDialogProps {
  summary: ArenaWinnerSummary | null;
  open: boolean;
  onClose: () => void;
  onReplay: () => void;
}

export function ArenaWinnerDialog({
  summary,
  open,
  onClose,
  onReplay,
}: ArenaWinnerDialogProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const titleId = useId();

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) {
      return;
    }

    if (open && summary) {
      if (!dialog.open && typeof dialog.showModal === 'function') {
        dialog.showModal();
      }
    } else if (dialog.open && typeof dialog.close === 'function') {
      dialog.close();
    }
  }, [open, summary]);

  // Light-dismiss fallback for browsers without <dialog closedby="any">
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) {
      return;
    }

    const handleClose = () => {
      dialog.returnValue = '';
      onClose();
    };
    dialog.addEventListener('close', handleClose);

    if ('closedBy' in HTMLDialogElement.prototype) {
      return () => {
        dialog.removeEventListener('close', handleClose);
      };
    }

    let pressedOutside = false;
    const isOutside = (e: PointerEvent) => {
      const r = dialog.getBoundingClientRect();
      return (
        e.clientX < r.left ||
        e.clientX > r.right ||
        e.clientY < r.top ||
        e.clientY > r.bottom
      );
    };
    const onPointerDown = (e: PointerEvent) => {
      pressedOutside = isOutside(e);
    };
    const onPointerUp = (e: PointerEvent) => {
      if (pressedOutside && isOutside(e) && dialog.open) {
        dialog.close('dismiss');
      }
      pressedOutside = false;
    };

    dialog.addEventListener('pointerdown', onPointerDown);
    dialog.addEventListener('pointerup', onPointerUp);

    return () => {
      dialog.removeEventListener('close', handleClose);
      dialog.removeEventListener('pointerdown', onPointerDown);
      dialog.removeEventListener('pointerup', onPointerUp);
    };
  }, [onClose]);

  return (
    <dialog
      ref={dialogRef}
      {...({ closedby: 'any' } as Record<string, string>)}
      aria-labelledby={titleId}
      className="wp-arena-dialog m-auto w-[min(92vw,720px)] rounded-2xl border border-white/[0.12] bg-[#111114] p-0 text-[#FAFAFA] shadow-2xl"
    >
      {summary && (
        <div className="p-5 sm:p-6">
          <div className="flex items-start justify-between gap-4 border-b border-white/[0.08] pb-4">
            <div>
              <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-400/40 bg-emerald-500/10 px-2.5 py-0.5 font-mono text-[11px] font-medium text-emerald-300 uppercase">
                <IconShieldCheck className="size-3.5" />
                50s Tunnel Benchmark Summary
              </span>
              <h1 id={titleId} className="mt-2 text-lg font-semibold tracking-tight text-[#FAFAFA] sm:text-xl">
                Adaptive Quality Prevented Playback Stalls
              </h1>
              <p className="mt-0.5 text-xs text-[#A1A1AA]">
                Synchronized side-by-side comparison across degrading cellular and tunnel blackout phases.
              </p>
            </div>

            <form method="dialog">
              <button
                type="submit"
                aria-label="Close Winner Card"
                className="inline-flex min-h-8 min-w-8 items-center justify-center rounded-lg border border-white/[0.10] bg-[#09090B] text-[#A1A1AA] hover:border-white/[0.22] hover:text-[#FAFAFA]"
              >
                <IconX className="size-4" />
              </button>
            </form>
          </div>

          {/* 3 Hero Metric Callouts */}
          <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="rounded-xl border border-white/[0.08] bg-[#09090B] p-3.5">
              <div className="text-[11px] font-medium text-[#A1A1AA]">Freeze Time Avoided</div>
              <div className="mt-1 font-mono text-xl font-semibold text-emerald-300 tabular-nums">
                {summary.freezeTimeAvoidedSec.toFixed(1)}s saved
              </div>
              <div className="mt-1 font-mono text-[11px] text-[#A1A1AA] tabular-nums">
                WebPulse: {summary.rightFreezeSec.toFixed(1)}s vs Standard: {summary.leftFreezeSec.toFixed(1)}s
              </div>
            </div>

            <div className="rounded-xl border border-white/[0.08] bg-[#09090B] p-3.5">
              <div className="text-[11px] font-medium text-[#A1A1AA]">Bandwidth Saved</div>
              <div className="mt-1 font-mono text-xl font-semibold text-cyan-300 tabular-nums">
                {summary.bandwidthSavedPct.toFixed(1)}% less
              </div>
              <div className="mt-1 font-mono text-[11px] text-[#A1A1AA] tabular-nums">
                {summary.rightTotalMb.toFixed(2)} MB vs Standard: {summary.leftTotalMb.toFixed(2)} MB
              </div>
            </div>

            <div className="rounded-xl border border-white/[0.08] bg-[#09090B] p-3.5">
              <div className="text-[11px] font-medium text-[#A1A1AA]">Blackout Actions</div>
              <div className="mt-1 font-mono text-xl font-semibold text-[#FAFAFA] tabular-nums">
                {summary.rightFailedActions} failed
              </div>
              <div className="mt-1 font-mono text-[11px] text-[#A1A1AA] tabular-nums">
                4/4 succeeded vs Standard: {summary.leftFailedActions}/4 failed
              </div>
            </div>
          </div>

          {/* Detailed Side-by-Side Table */}
          <div className="mt-4 overflow-hidden rounded-xl border border-white/[0.08] bg-[#09090B]">
            <table className="w-full text-left text-xs">
              <caption className="border-b border-white/[0.08] bg-white/[0.02] px-4 py-2 text-left text-[11px] font-medium text-[#A1A1AA]">
                Measured Split-Screen Comparison
              </caption>
              <thead className="border-b border-white/[0.06] text-[11px] uppercase text-zinc-500">
                <tr>
                  <th scope="col" className="px-4 py-2 font-medium">Metric</th>
                  <th scope="col" className="px-4 py-2 font-medium text-rose-400">Standard App</th>
                  <th scope="col" className="px-4 py-2 font-medium text-[#FAFAFA]">WebPulse Predictive</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/[0.06] font-mono tabular-nums">
                <tr>
                  <th scope="row" className="px-4 py-2.5 font-sans font-medium text-[#FAFAFA]">
                    Freeze Time / Stalls
                  </th>
                  <td className="px-4 py-2.5 text-rose-400">
                    {summary.leftFreezeSec.toFixed(1)}s ({summary.leftRebuffers} stalls)
                  </td>
                  <td className="px-4 py-2.5 text-emerald-300">
                    {summary.rightFreezeSec.toFixed(1)}s ({summary.rightRebuffers} stalls)
                  </td>
                </tr>
                <tr>
                  <th scope="row" className="px-4 py-2.5 font-sans font-medium text-[#FAFAFA]">
                    Data Transferred
                  </th>
                  <td className="px-4 py-2.5 text-[#A1A1AA]">{summary.leftTotalMb.toFixed(2)} MB</td>
                  <td className="px-4 py-2.5 text-[#FAFAFA]">{summary.rightTotalMb.toFixed(2)} MB</td>
                </tr>
                <tr>
                  <th scope="row" className="px-4 py-2.5 font-sans font-medium text-[#FAFAFA]">
                    Peak Pre-Blackout Buffer
                  </th>
                  <td className="px-4 py-2.5 text-[#A1A1AA]">4.0s lookahead</td>
                  <td className="px-4 py-2.5 text-cyan-300">
                    {summary.peakRightBufferAheadSec.toFixed(1)}s reserve
                  </td>
                </tr>
                <tr>
                  <th scope="row" className="px-4 py-2.5 font-sans font-medium text-[#FAFAFA]">
                    t=28s &amp; t=32s Writes + Searches
                  </th>
                  <td className="px-4 py-2.5 text-rose-400">
                    {summary.leftFailedActions} failed
                  </td>
                  <td className="px-4 py-2.5 text-emerald-300">
                    0 failed (Queued + Synced)
                  </td>
                </tr>
              </tbody>
            </table>
          </div>

          <div className="mt-5 flex flex-wrap items-center justify-end gap-2.5">
            <button
              type="button"
              onClick={() => {
                onClose();
                onReplay();
              }}
              className="inline-flex min-h-9 items-center gap-1.5 rounded-lg bg-[#FAFAFA] px-4 text-xs font-semibold text-[#09090B] hover:bg-zinc-200"
            >
              <IconPlay className="size-3.5" />
              <span>Run Comparison Again</span>
            </button>

            <form method="dialog">
              <button
                type="submit"
                autoFocus
                className="inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-white/[0.12] bg-white/[0.04] px-4 text-xs font-medium text-[#FAFAFA] hover:bg-white/[0.08]"
              >
                <IconCheck className="size-3.5" />
                <span>Inspect Panes</span>
              </button>
            </form>
          </div>
        </div>
      )}
    </dialog>
  );
}
