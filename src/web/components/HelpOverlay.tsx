import { useEffect, useRef } from "react";

export interface HelpOverlayProps {
  onClose: () => void;
}

export function HelpOverlay({ onClose }: HelpOverlayProps) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    const previouslyFocused =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeBtnRef.current?.focus();

    const getFocusableElements = (): HTMLElement[] => {
      const container = dialogRef.current;
      if (!container) return [];
      const selector =
        'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';
      return Array.from(container.querySelectorAll<HTMLElement>(selector)).filter(
        (el) => el.offsetParent !== null || el === document.activeElement,
      );
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Tab") return;
      const focusables = getFocusableElements();
      if (focusables.length === 0) {
        e.preventDefault();
        dialogRef.current?.focus();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement;
      if (!dialogRef.current?.contains(active)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
        return;
      }
      if (e.shiftKey) {
        if (active === first) {
          e.preventDefault();
          last.focus();
        }
      } else if (active === last) {
        e.preventDefault();
        first.focus();
      }
    };

    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("keydown", onKeyDown, true);
      previouslyFocused?.focus();
    };
  }, []);

  return (
    <div
      className="tx-overlay-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="tx-help-title"
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="tx-help-card"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="tx-help-header">
          <h2 id="tx-help-title" className="tx-help-title">
            Help &amp; Shortcuts
          </h2>
          <button
            ref={closeBtnRef}
            type="button"
            className="tx-icon-btn"
            onClick={onClose}
            aria-label="Close help"
            title="Close (Esc)"
          >
            ×
          </button>
        </div>

        <div className="tx-help-sections">
          <section className="tx-help-section">
            <h3 className="tx-help-section-title">Annotating</h3>
            <dl className="tx-help-list">
              <div className="tx-help-row">
                <dt>Edit</dt>
                <dd>
                  Select text or press <kbd className="tx-kbd">⌘⇧M</kbd>
                </dd>
              </div>
              <div className="tx-help-row">
                <dt>Review</dt>
                <dd>Click line gutter + or drag across lines</dd>
              </div>
            </dl>
          </section>

          <section className="tx-help-section">
            <h3 className="tx-help-section-title">Session actions</h3>
            <dl className="tx-help-list">
              <div className="tx-help-row">
                <dt>Save</dt>
                <dd>Write edits to disk and keep editing</dd>
              </div>
              <div className="tx-help-row">
                <dt>Pause</dt>
                <dd>Save edits &amp; draft notes locally to resume later</dd>
              </div>
              <div className="tx-help-row">
                <dt>Done</dt>
                <dd>Save edits and end without an agent turn</dd>
              </div>
              <div className="tx-help-row">
                <dt>Send</dt>
                <dd>Deliver edits and annotations to the agent</dd>
              </div>
              <div className="tx-help-row">
                <dt>Cancel</dt>
                <dd>Discard unsaved drafts and close session</dd>
              </div>
            </dl>
          </section>

          <section className="tx-help-section">
            <h3 className="tx-help-section-title">Keyboard shortcuts</h3>
            <dl className="tx-help-shortcuts">
              <div className="tx-help-shortcut">
                <dt>
                  <kbd className="tx-kbd">⌘S</kbd>
                </dt>
                <dd>Save to disk</dd>
              </div>
              <div className="tx-help-shortcut">
                <dt>
                  <kbd className="tx-kbd">⌘↵</kbd>
                </dt>
                <dd>Submit comment</dd>
              </div>
              <div className="tx-help-shortcut">
                <dt>
                  <kbd className="tx-kbd">⌘⇧M</kbd>
                </dt>
                <dd>Comment on selection</dd>
              </div>
              <div className="tx-help-shortcut">
                <dt>
                  <kbd className="tx-kbd">⌘F</kbd>
                </dt>
                <dd>Find in file</dd>
              </div>
              <div className="tx-help-shortcut">
                <dt>
                  <kbd className="tx-kbd">?</kbd>
                </dt>
                <dd>Toggle help</dd>
              </div>
              <div className="tx-help-shortcut">
                <dt>
                  <kbd className="tx-kbd">Esc</kbd>
                </dt>
                <dd>Close overlay or drawer</dd>
              </div>
            </dl>
          </section>
        </div>
      </div>
    </div>
  );
}
