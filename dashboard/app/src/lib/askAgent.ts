// Hand a request to SMART-E from any page: opens the panel on a new chat with `text` in the
// message box, for the user to edit and send (never sent automatically). The text waits in
// sessionStorage so a panel that is not mounted yet picks it up when it opens.

const PENDING_KEY = 'agentAsk';
export const ASK_EVENT = 'robotlab:agent-ask';

export function askAgent(text: string) {
  try {
    sessionStorage.setItem(PENDING_KEY, text);
  } catch { /* the event below still carries it to a mounted panel */ }
  window.dispatchEvent(new CustomEvent<string>(ASK_EVENT, { detail: text }));
}

/** The waiting request, if any; reading it clears it so it is used once. */
export function takeAgentAsk(): string | null {
  try {
    const text = sessionStorage.getItem(PENDING_KEY);
    if (text) sessionStorage.removeItem(PENDING_KEY);
    return text || null;
  } catch {
    return null;
  }
}
