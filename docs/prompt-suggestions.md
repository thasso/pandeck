# Prompt suggestions and prompt history

Two aids in the chat composer: a suggested next prompt after a reply, and the
arrow keys through the user's earlier prompts.

## Suggestions

When a reply finishes, the empty composer shows a likely next prompt as its
placeholder. Tab, or the button in the action row, puts it in the field. Nothing
is ever sent by accepting it, and typed text is never replaced.

- **One mechanism for every engine.** A dedicated no-tool helper
  (`app/server/src/promptSuggestion.ts`) reads the newest visible turns through
  the shared one-shot runner. The Claude Agent SDK can predict prompts itself
  (`promptSuggestions`), but it delivers them after the turn's `result`, on
  which Pandeck closes an ordinary turn's Claude process. Using it would keep
  processes open after every turn, and would serve Claude sessions only.
- **What it reads.** At most 24 records and 6,000 characters from the end of the
  session's log, without tool traffic, thinking, `<memory>` blocks or the
  prompts the transcript hides (a host's handoff is not the user's words). A
  long message keeps its end, where the question is. An enterprise-only session
  is read only by an enterprise account.
- **What it costs.** One short call per reply, on the model set under Settings →
  Prompt help, recorded as `prompt_suggestion` usage. The browser asks
  (`POST /api/prompt/suggest`) only for the chat on screen, with an empty field,
  when the last message is a finished reply under an hour old. The server
  remembers the answer for that reply, so more tabs or coming back cost nothing.
  `promptSuggestion.enabled` turns it off.
- **When there is none.** The helper answers `NONE` when nothing is clearly
  likely, or when only the user knows the answer (which option they prefer). An
  answer that is too long or starts with `/` is dropped. A failure is silent:
  nobody asked for the suggestion. The server logs it as `[prompt-suggestion]`.
- **Without an account for the configured model** (a Claude-only install and the
  default OpenAI helper model), the session's own engine answers instead: its
  small model (`smallModel` in `harnesses.ts`), else the session's model. That
  provider already has the conversation. A run that failed is not repeated this
  way, and the enterprise rule applies to both.
- **Staleness.** A suggestion belongs to one reply in one session. A new turn or
  a session switch drops it, answers still on their way included.
- **Keyboard and screen readers.** Tab is taken only while a suggestion shows;
  Shift+Tab always moves focus, and Escape dismisses the suggestion, which gives
  Tab back. The field's description reads the suggestion and both keys. It is
  not announced on arrival, which would interrupt the reply being read.

## History

Arrow Up and Down in the composer walk the user's own prompts in this session
(`usePromptHistory.ts`, `lib/promptHistory.ts`).

- The source is the transcript, so it follows the session to another device and
  stores nothing new. Peer, schedule, watch and system prompts are left out, and
  repeats in a row count once. App commands such as `/commit` are not prompts in
  the transcript, so they are not in it.
- An arrow recalls only when the caret has no line left to move to, counting
  wrapped lines as drawn. With a modifier, a selection or an open IME
  composition the key stays the field's. The slash menu keeps its arrows, except
  over a recalled `/command`.
- A recalled prompt only covers the unsent draft, which stays stored and comes
  back past the newest prompt, after a reload or on returning to the session.
  Editing or sending the recalled prompt ends the recall and replaces the draft.
- Recalling and sending does the same thing again. A prompt starting with `/`
  that invoked no skill (`skillCommand` on the message) comes back escaped, as
  `//…`, so it is sent as text and never runs a command.
- Reaching the oldest loaded prompt loads an older part of the transcript.
