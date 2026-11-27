import { useState } from "react";
import type { SessionResult } from "../../shared/types.js";

export interface FinishSummaryProps {
  result: SessionResult;
}

export function FinishSummary({ result }: FinishSummaryProps) {
  const [copied, setCopied] = useState(false);

  const isCancelled = result.action === "cancel";
  const writtenFiles = result.editedFiles.filter((f) => f.written);

  const handleCopyReport = async () => {
    try {
      await navigator.clipboard.writeText(result.formattedReport);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard might be unavailable in restricted contexts
    }
  };

  return (
    <div className="tx-overlay-backdrop" role="dialog" aria-modal="true" aria-label="Session complete">
      <div className="tx-finish-card">
        <div className="tx-finish-header">
          <div className={`tx-finish-status-dot ${isCancelled ? "is-cancel" : "is-finish"}`} />
          <div>
            <h2 className="tx-finish-title">
              {isCancelled ? "Session cancelled" : "Session sent to agent"}
            </h2>
            <p className="tx-finish-subtitle">
              {isCancelled
                ? "No changes were sent. You can safely close this tab."
                : "Your edits and annotations have been delivered — you can close this tab."}
            </p>
          </div>
        </div>

        <div className="tx-finish-stats">
          <div className="tx-finish-stat">
            <span className="tx-finish-stat-value">{writtenFiles.length}</span>
            <span className="tx-finish-stat-label">
              File{writtenFiles.length === 1 ? "" : "s"} written
            </span>
          </div>
          <div className="tx-finish-stat">
            <span className="tx-finish-stat-value">{result.comments.length}</span>
            <span className="tx-finish-stat-label">
              Comment{result.comments.length === 1 ? "" : "s"} sent
            </span>
          </div>
          <div className="tx-finish-stat">
            <span className="tx-finish-stat-value">{result.generalNote?.trim() ? "Yes" : "No"}</span>
            <span className="tx-finish-stat-label">General note</span>
          </div>
        </div>

        {writtenFiles.length > 0 && (
          <div className="tx-finish-section">
            <div className="tx-finish-section-title">Modified files</div>
            <ul className="tx-finish-file-list">
              {writtenFiles.map((file) => (
                <li key={file.path} className="tx-finish-file-row">
                  <span className="tx-finish-filepath">{file.path}</span>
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
    </div>
  );
}
