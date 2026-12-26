// SPDX-License-Identifier: GPL-3.0-or-later
import { DEBUG_LOG, formatDebugErrorReport, recordUserError } from "./debug-log.js";

const PAGE_THEMES = new WeakMap();

export function applyPageTheme(document, options) {
  let state = PAGE_THEMES.get(document);
  if (!state) {
    const media = document.defaultView?.matchMedia?.("(prefers-color-scheme: dark)")
      ?? { matches: false, addEventListener() {} };
    state = { media, theme: options.popupTheme };
    media.addEventListener("change", () => {
      if (state.theme === "auto") document.documentElement.dataset.hoshidictsTheme = media.matches ? "dark" : "light";
    });
    PAGE_THEMES.set(document, state);
  }
  state.theme = options.popupTheme;
  let resolvedTheme = state.theme;
  if (resolvedTheme === "auto") resolvedTheme = state.media.matches ? "dark" : "light";
  if (globalThis.HDReaderOptions.popupRenderer(resolvedTheme) !== "default") resolvedTheme = "default";
  document.documentElement.dataset.hoshidictsTheme = resolvedTheme;
}

const STATUS_CLASSES = {
  working: "is-working",
  ready: "is-ready",
  error: "is-error",
};

const COPY_LABEL = "Copy error details";
const COPY_FEEDBACK_MS = 2000;
const errorCopies = new WeakMap();
const copyFeedback = new WeakMap();

// Puts `text` on the clipboard and says so on the button for a moment, then
// gives the button `label` back.
export async function copyFromButton(button, text, label) {
  const window = button.ownerDocument.defaultView;
  let feedback = "Copied";
  try {
    await window.navigator.clipboard.writeText(text);
  } catch (error) {
    window[DEBUG_LOG].record("warn", `could not ${label.toLowerCase()}:`, error);
    feedback = "Could not copy";
  }
  button.textContent = feedback;
  window.clearTimeout(copyFeedback.get(button));
  copyFeedback.set(button, window.setTimeout(() => { button.textContent = label; }, COPY_FEEDBACK_MS));
}

function copyErrorDetails({ button, entry }) {
  const window = button.ownerDocument.defaultView;
  return copyFromButton(button,
    formatDebugErrorReport(window[DEBUG_LOG], entry, { userAgent: window.navigator.userAgent }), COPY_LABEL);
}

// While `output` shows the error kept as `entry`, a "Copy error details"
// button after `anchor` puts it on the clipboard with its stack and what the
// page did before it (debug-log.js). A null entry hides the button.
export function showErrorCopy(output, entry, anchor = output) {
  let copy = errorCopies.get(output);
  if (!copy) {
    if (entry === null) return;
    const button = output.ownerDocument.createElement("button");
    button.type = "button";
    button.className = "ghost copy-error-details";
    button.textContent = COPY_LABEL;
    if (output.id) button.setAttribute("aria-describedby", output.id);
    copy = { button, entry };
    button.addEventListener("click", () => { void copyErrorDetails(copy); });
    anchor.after(button);
    errorCopies.set(output, copy);
  }
  copy.entry = entry;
  const hide = entry === null;
  // Hiding the focused button would drop keyboard focus to the page. Give it to
  // the status the button described, which now says what changed.
  if (hide && !copy.button.hidden && copy.button.ownerDocument.activeElement === copy.button) {
    if (!output.hasAttribute("tabindex")) output.tabIndex = -1;
    output.focus({ preventScroll: true });
  }
  copy.button.hidden = hide;
}

// An error is kept in the page's debug log once, when it is first shown;
// `error` is what it describes, for its stack and cause; `detail` adds what
// the message summarises, such as each failed item's reason.
export function setStatusOutput(output, message, tone, error = null, detail = null) {
  const shown = output.textContent === message && output.classList.contains(STATUS_CLASSES.error);
  if (output.textContent !== message) output.textContent = message;
  for (const [state, className] of Object.entries(STATUS_CLASSES)) {
    const enabled = tone === state;
    if (output.classList.contains(className) !== enabled) output.classList.toggle(className, enabled);
  }
  if (tone !== "error") showErrorCopy(output, null);
  else if (!shown) showErrorCopy(output, recordUserError(output.ownerDocument.defaultView, output.id, message, error, detail));
}

// Runs one change at a time and renders as it starts and ends; `busy()` is true
// in between, while `render` disables the controls. A control disabled that way
// gets its focus back; `action` may name where focus goes instead, when its
// control is gone. `fail` shows an action's error.
export function createChangeRunner({ document, render, fail }) {
  let busy = false;
  async function run(action) {
    if (busy) return;
    const trigger = document.activeElement;
    let next = null;
    busy = true;
    render();
    try {
      next = await action();
    } catch (error) {
      fail(error);
    } finally {
      busy = false;
      render();
      const focused = document.activeElement;
      const lost = focused === null || focused === document.body || !focused.isConnected;
      if (next?.isConnected && (lost || focused === trigger)) next.focus();
      else if (lost && trigger?.isConnected && !trigger.disabled) trigger.focus();
    }
  }
  return { run, busy: () => busy };
}

export function reorderSettingsRows(container, ordered) {
  if (ordered.length === container.children.length && ordered.every((row, index) => container.children[index] === row)) return;
  const focused = ordered.find(row => row.contains(container.ownerDocument.activeElement));
  const focusIndex = ordered.indexOf(focused);
  ordered.forEach((row, index) => {
    if (focused && index < focusIndex) focused.before(row);
    else if (row !== focused) container.append(row);
  });
}
