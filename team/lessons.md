# Team Lessons

Compact, durable engineering invariants — keep additions concise and non-duplicate.

## Hey Sovra Tek Beyin & Superpowers

1. **Cross-Layer TS ↔ Android Java Contract Parity**
   - Keep canonical keys and supported aliases strictly aligned between TypeScript contracts and Android Java parsers.
   - Never emit a redundant `minutes` field alongside non-multiple total `seconds`; emit total `seconds` alone so compound durations (e.g., `2m30s`) are never double-counted.

2. **Auxiliary RPC Channels Without Live Event Streams**
   - On state-returning channels lacking live event streams (e.g., Android `heySovra`), resolutions such as `resolveConfirmation(approved=true)` carry `clientAction` inside the newly appended assistant message.
   - Native Android and WebView clients must extract and execute `clientAction` from the returned assistant message and deduplicate execution strictly by `messageId`.

3. **Multimodal Voice Path Attachment Parity**
   - Voice submission (`processVoiceClip`) must mirror `sendMessage` for bounded `attachments` forwarding across every layer: shared contract, remote-surface guard, backend service, and both Desktop and Mobile clients.
   - Clear pending attachments on the client only after confirmed send success, never before.
