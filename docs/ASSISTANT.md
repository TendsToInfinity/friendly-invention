# Mentora Intelligence Engine v1 — private preview

The new authenticated /assistant workspace is separate from the existing student mentor. It provides real streamed OpenAI chat, recent threads stored in Postgres, conversation continuation, deletion and a mobile-friendly history drawer. It does not read academic profiles or marks. It uses the existing Auth.js session and server-only API key. The provider interface is intended for future Claude/Gemini adapters; only OpenAI is implemented.

## Local setup
1. Configure the existing DATABASE_URL and AUTH_SECRET in .env. Set OPENAI_API_KEY in the server environment only, MENTORA_ASSISTANT_ENABLED=true and optionally MENTORA_ASSISTANT_MODEL (default gpt-4o-mini).
2. Run npm ci, npm run db:deploy (against a development database), npm run db:generate and npm run dev.
3. Sign in with a test account and visit /assistant. Demo mode does not grant paid AI access.
4. Start a chat, ask a follow-up, reload, select the saved conversation, and delete it. Test at 375px width.
5. Verify a second account cannot read, mutate or delete a first account's conversation even when given its id.

## Design
- The API validates user identity and input, ignores client-supplied roles/history, and loads conversation context from user-scoped Postgres queries.
- A new table stores at most 50 completed turns per conversation. Only fully completed, saved turns appear in history. The list returns the 50 most recent conversations; older ids remain accessible via the API.
- Optimistic version checks prevent simultaneous turns from overwriting each other; conflicts require reopening the conversation. Stop/disconnect can race a successful save; reload before retrying.
- The provider output is rendered as escaped plain text, not executable HTML. No web, uploads, tools, long-term memory or additional model adapters yet.
- The streaming API emits newline-delimited JSON delta, done and error events. A done event means the turn was committed. The API uses bounded prompt/context/output sizes and a 45s provider deadline.

## Release gates (do not enable publicly)
This is an opt-in development preview, not a public launch. The flag enables the feature for all authenticated accounts in that environment; do not turn it on in a public signup environment until an invite/entitlement gate is implemented. Do not use real student data for preview testing. Add independent safety/moderation controls, abuse handling, distributed per-user and global spending quotas, age/consent controls, retention and privacy review, monitoring, integration tests for authorization and streaming, and account verification before releasing. The existing process-local limiter is not a distributed spending control. Review third-party provider data handling and deploy migrations before enabling. No production infrastructure or credentials are changed by this PR.

Run npm run lint, npm run typecheck, npm test, npm run test:e2e and npm run build before merge; the new unit tests cover input validation, context trimming and line decoding.
