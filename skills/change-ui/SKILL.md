---
name: change-ui
description: Plans, implements, builds and verifies changes to the Robot Lab React web app (dashboard/app) and Express API server (dashboard/src) using build_dashboard - keeping shared pages robot-agnostic, preserving light/dark theming and live updates, and verifying routes after building. Use when the user asks to add, fix, restyle or update a dashboard page, component, chart, route or API endpoint feeding the UI.
---

# Change the UI

Uses the `roboracer-console` MCP tool `build_dashboard` (and `tail_service_log`
with `service: "dashboard"` if a server restart fails to come back). Read
`docs/dashboard.md` for how the Express server (`dashboard/src/`) and React app
(`dashboard/app/src/`) split responsibilities.

## Workflow

```
- [ ] 1. Map the route, components and API endpoints
- [ ] 2. Follow dashboard conventions (robot-agnostic, theme, live sync)
- [ ] 3. Implement the smallest clean edit
- [ ] 4. Run server tests (if dashboard/src changed) and build_dashboard
- [ ] 5. Verify the rendered page and API
```

**1. Map the route, components and API endpoints.** Before editing, inspect:
- `dashboard/app/src/router.tsx`: route paths (`/app` basepath) and `validateSearch` query params (`csv`, `num`, `str`).
- `dashboard/app/src/lib/api.ts`: typed `/api/v1` fetchers and TanStack Query `keys`.
- `dashboard/app/src/lib/live.ts`: `/api/v1/live` WebSocket cache patching and invalidation if live updates matter for the view.
- `dashboard/app/src/components/ui.tsx` and `Modal.tsx`: existing primitives (`Badge`, `Button`, `Card`, etc.) before adding new ones.
- If the change needs new backend data or filters: check `dashboard/src/api/*.ts` (typed `/api/v1` reads and action routes) vs `dashboard/src/server.ts` (classic `/get_*`, `/add_*`, `/update_*` validated writes).

**2. Follow dashboard conventions.**
- **Never hardcode robot ids in shared pages or routes.** Use `useRobots()`, `useSelectedRobot()`, `robotName()`, `robotTone()`, and `isMjlab()` from `dashboard/app/src/lib/robots.ts`, or read manifest fields (`supports`, `curriculum`, `iter_label`) from `/api/v1/robots`.
- **Robot-specific run panels belong in robot plugins:** put custom run-page rows in `dashboard/app/src/robots/<id>/index.tsx` (`robotUi()`) backed by `dashboard/src/robots/<id>.ts` (`runStatus()`), never `if (robot === '...')` inside `RunPage.tsx` or `runs.ts`.
- **Use theme CSS tokens for light and dark mode:** style with Tailwind classes and the semantic tokens in `dashboard/app/src/index.css` (`bg-background`, `bg-card`, `bg-muted`, `text-foreground`, `text-muted-foreground`, `border-border`, `text-primary`), not raw `bg-white` or `text-gray-900` that break `.dark`.
- **Keep TypeScript strict:** `dashboard/app/tsconfig.json` enables `strict`, `noUnusedLocals`, and `noUnusedParameters`—no unused imports or implicit `any`.

**3. Implement the smallest clean edit.**
- Keep frontend and API type signatures aligned (`dashboard/app/src/lib/api.ts` ↔ `dashboard/src/api/*.ts`).
- When adding URL search state in `router.tsx`, keep `validateSearch` deterministic and omit default values so links stay clean.

**4. Run server tests and `build_dashboard`.** Never tell the user to run `npm run build` themselves:
- If `dashboard/src/` changed (especially `api/curricula.ts`, `api/models.ts`, `api/launch.ts`, `api/compare.ts`, `api/tfevents.ts`), run `npm test` in `dashboard/` (when shell access is available) so `dashboard/test/*.test.js` passes before restarting the container.
- Call `build_dashboard` with the smallest needed target:
  - `target: "app"` (default): `dashboard/app/src/**` only. Compiles `tsc -b && vite build` into `dashboard/app/dist/`, which the running container serves directly—no restart and no downtime.
  - `target: "server"`: `dashboard/src/**` only. Compiles `tsc` into `dashboard/build/` and restarts the `dashboard` container (`restart: true` by default; pass `restart: false` only to dry-check compilation).
  - `target: "both"`: when both `dashboard/src/` and `dashboard/app/` changed (builds server first, restarts, then builds app).
- If `build_dashboard` fails, fix every reported TypeScript/Vite error and call `build_dashboard` again until `ok: true`. If a server restart times out, inspect with `tail_service_log(service: "dashboard")`.

**5. Verify the rendered page and API.**
- If you have browser automation tools (e.g., Cursor's browser MCP), open the affected `http://localhost/app/...` route, check both light and dark modes / layout, verify zero console or HTTP 4xx/5xx errors, and walk through the interactive state the user asked for.
- If running inside the in-app bridge (no browser tool), verify any changed `/api/v1/...` response if needed, confirm `build_dashboard` returned `ok: true`, and give the user the exact `/app/...` link to reload and inspect.

## Rules

- Never break `dashboard/app/dist/` or leave `build_dashboard` failing at the end of a change.
- Never hardcode a specific robot id in shared `dashboard/app/src/pages/` or `dashboard/src/api/` files when manifest fields or `robots/<id>` plugin slots cover it.
- Don't restart the `dashboard` container (`target: "server"` or `"both"`) for frontend-only changes (`target: "app"` is enough).
- Benchmark cases are in `bench/`; changes to this skill should keep them passing.
