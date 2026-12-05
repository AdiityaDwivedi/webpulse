# GEMINI.md — Antigravity Workspace Rules for WebPulse

## Stack & Architecture Rules
- Strict TypeScript everywhere (`strict: true`, zero `any` types).
- Monorepo layout: `/shared` (Zod contracts), `/client` (React 19 + Vite + Tailwind + Dexie.js + Workbox), `/server` (Hono + Drizzle ORM + `@neondatabase/serverless`).
- Never block the UI main thread on network calls; all writes use Optimistic UI + IndexedDB outbox.
- Use native browser APIs (`CompressionStream`, `AbortController`, `navigator.connection`, Web Workers) instead of heavy polyfills.

## Mandatory Verification Loop
- After every phase, run `npm run typecheck` and `npm test` across workspaces and fix all errors before reporting done.
- Never claim a UI flow works without testing it in the built-in browser or automated tests.
- Keep commits/edits modular; do not modify unrelated files.