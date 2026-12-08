import { useEffect, useRef, useState } from "react";
import type { SessionResult } from "../../shared/types.js";

export interface FinishSummaryProps {
  result: SessionResult;
  noWrite?: boolean;
  revertedFileCount?: number;
  skippedRevertCount?: number;
  autoClose: boolean;
  autoCloseCountdown: number | null;
  autoCloseBlocked?: boolean;
  onToggleAutoClose: (next: boolean) => void;
  onCancelAutoClose?: () => void;
}

export function FinishSummary({
  result,
  noWrite = false,
  revertedFileCount = 0,
  skippedRevertCount = 0,
  autoClose,
  autoCloseCountdown,
  autoCloseBlocked = false,
  onToggleAutoClose,
  onCancelAutoClose,
}: FinishSummaryProps) {
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const isCancelled = result.action === "cancel";
  const isSaveOnly = result.action === "save_only";
  const isPaused = result.action === "pause";
  const editedFiles = result.editedFiles;
  const writtenFilesCount = editedFiles.filter((f) => f.written).length;
  const isNoWriteFinish =
    !isCancelled &&
    !isSaveOnly &&
    !isPaused &&
    (noWrite || (editedFiles.length > 0 && writtenFilesCount === 0));
  const allWritten = !isNoWriteFinish && editedFiles.length === writtenFilesCount;

  const handleCopyReport = async () => {
    try {
      await navigator.clipboard.writeText(result.formattedReport);
      setCopied(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCopied(false);
      }, 2000);
    } catch {
      // Clipboard might be unavailable in restricted contexts
    }
  };

  return (
    <div className="tx-overlay-backdrop" role="dialog" aria-modal="true" aria-label="Session complete">
      <div className="tx-finish-card">
        <div className="tx-finish-header">
          <div
            className={`tx-finish-status-dot ${
              isCancelled ? "is-cancel" : isPaused ? "is-pause" : "is-finish"
            }`}
          />
          <div>
            <h2 className="tx-finish-title">
              {isCancelled
                ? "Session cancelled"
                : isPaused
                  ? "Session paused"
                  : isSaveOnly
                    ? "Saved to disk"
                    : isNoWriteFinish
                      ? "Sent to agent (--no-write)"
                      : "Saved & sent to agent"}
            </h2>
            <p className="tx-finish-subtitle">
              {isCancelled
                ? revertedFileCount > 0 && skippedRevertCount > 0
                  ? `Session cancelled. Reverted ${revertedFileCount} saved ${revertedFileCount === 1 ? "file" : "files"}; left ${skippedRevertCount} ${skippedRevertCount === 1 ? "file" : "files"} changed or removed outside this session untouched. You can safely close this tab.`
                  : revertedFileCount > 0
                    ? `Session cancelled and ${revertedFileCount} ${revertedFileCount === 1 ? "file" : "files"} saved during this session ${revertedFileCount === 1 ? "was" : "were"} reverted on disk. You can safely close this tab.`
                    : skippedRevertCount > 0
                      ? `Session cancelled. ${skippedRevertCount} ${skippedRevertCount === 1 ? "file" : "files"} changed or removed outside this session ${skippedRevertCount === 1 ? "was" : "were"} left untouched. You can safely close this tab.`
                      : "No changes were sent. You can safely close this tab."
                : isPaused
                  ? noWrite
                    ? "Your draft notes and review state were saved locally (--no-write: no files were modified). Resume anytime with `rovancs resume` or by asking your agent to resume."
                    : "Your draft notes, review state, and any file edits were saved locally. Resume anytime with `rovancs resume` or by asking your agent to resume."
                  : isSaveOnly
                    ? "Your edits have been saved to disk without requesting another agent turn."
                    : isNoWriteFinish
                      ? "Edits and annotations were sent to the agent without modifying files on disk."
                      : "Your edits and annotations have been saved and delivered — you can close this tab."}
            </p>
            {autoCloseCountdown !== null && autoCloseCountdown > 0 && (
              <p className="tx-finish-autoclose-note" aria-live="polite">
                Closing tab in {autoCloseCountdown}s…{" "}
                {onCancelAutoClose && (
                  <button
                    type="button"
                    className="tx-inline-link-btn"
                    onClick={onCancelAutoClose}
                  >
                    Keep open
                  </button>
                )}
              </p>
            )}
            {autoCloseBlocked && (
              <p className="tx-finish-autoclose-note">
                Browser prevented automatic tab close — safe to close with ⌘W.
              </p>
            )}
          </div>
        </div>

        <div className="tx-finish-body">
          <div className="tx-finish-stats">
            <div className="tx-finish-stat">
              <span className="tx-finish-stat-value">{editedFiles.length}</span>
              <span className="tx-finish-stat-label">
                {allWritten
                  ? `File${editedFiles.length === 1 ? "" : "s"} written`
                  : `File${editedFiles.length === 1 ? "" : "s"} edited`}
              </span>
            </div>
            <div className="tx-finish-stat">
              <span className="tx-finish-stat-value">
                {isPaused ? (result.pausedCommentCount ?? 0) : result.comments.length}
              </span>
              <span className="tx-finish-stat-label">
                {isPaused
                  ? `Draft note${(result.pausedCommentCount ?? 0) === 1 ? "" : "s"} saved`
                  : `Comment${result.comments.length === 1 ? "" : "s"} sent`}
              </span>
            </div>
            <div className="tx-finish-stat">
              <span className="tx-finish-stat-value">
                {isPaused
                  ? result.pausedVerifiedCount ?? 0
                  : result.generalNote?.trim()
                    ? "Yes"
                    : "No"}
              </span>
              <span className="tx-finish-stat-label">
                {isPaused ? "Prior verified" : "General note"}
              </span>
            </div>
          </div>

          {editedFiles.length > 0 && (
            <div className="tx-finish-section">
              <div className="tx-finish-section-title">Modified files</div>
              <ul className="tx-finish-file-list">
                {editedFiles.map((file) => (
                  <li key={file.path} className="tx-finish-file-row">
                    <span className="tx-finish-filepath">
                      {file.path}
                      {!file.written && (
                        <span className="tx-muted-hint"> (not written to disk)</span>
                      )}
                    </span>
                    <span className="tx-finish-diffstat">
                      <span className="tx-stat-add">+{file.additions}</span>{" "}
                      <span className="tx-stat-del">−{file.deletions}</span>
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {result.formattedReport && (
            <div className="tx-finish-section">
              <div className="tx-finish-section-header">
                <span className="tx-finish-section-title">Report sent to agent</span>
                <button
                  type="button"
                  className="tx-chip-btn"
                  onClick={() => void handleCopyReport()}
                >
                  {copied ? "Copied" : "Copy markdown"}
                </button>
              </div>
              <pre className="tx-finish-report">{result.formattedReport}</pre>
            </div>
          )}
        </div>

        <div className="tx-finish-footer">
          <label className="tx-autoclose-toggle tx-finish-autoclose-toggle">
            <input
              type="checkbox"
              checked={autoClose}
              onChange={(e) => onToggleAutoClose(e.target.checked)}
            />
            <span>Auto-close tab after finishing</span>
          </label>
        </div>
      </div>
    </div>
  );
}
