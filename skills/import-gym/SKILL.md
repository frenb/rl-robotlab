---
name: import-gym
description: Lists a gym in the lab collection with an environment and task description, grouped by task, and marks it runnable once a matching registered gym exists. Use when the user asks to import, add, contribute or describe a gym, course, terrain or environment, or to add a Gyms collection entry.
---

# Import a gym

Adds one gym to the shared collection in `skills/import-gym/catalog.json`.
The Gyms page (`/app/gyms`, `GET /api/v1/gym-collection`) merges that catalog
onto registered Mongo gyms, so worker boots that rewrite `description` to
`mjlab task <id>` do not wipe the catalog copy. Design still edits the
registered gym; this skill publishes the collection listing. A Unity car
build is registered with `create_gym` only after the catalog row exists.
mjlab gyms register themselves when the robot worker starts.

The collection is the contribution surface from `docs/site-levels-requirements.md`:
a published gym is a shared course. Anyone can list a gym with a contributor,
license, environment and task. Forking and the public bazaar come later.

## Workflow

```
- [ ] 1. Read the request and the current collection
- [ ] 2. Write the environment and the task
- [ ] 3. Add or update the catalog row
- [ ] 4. Register only if the gym can already run
- [ ] 5. Check the Gyms page grouping and Train link
```

**1. Read the request and the current collection.**
- Call `list_gyms` to see what is already registered. Each row carries `robot`.
- Read `skills/import-gym/catalog.json`: `tasks` is the grouping, `skill_copy` fills descriptions for registered skills, `gyms` is the contributed list.
- Do not import a robot here. A new robot uses `skills/import-robot/SKILL.md`. A new mjlab task uses `skills/author-task/SKILL.md`.

**2. Write the environment and the task.**
- `environment` describes the scene: course, terrain, props, and what the robot can touch.
- `objective` describes the task: what the robot must do to succeed.
- Pick `task` from `catalog.json` `tasks[].id` (`drive`, `velocity`, `tracking`, `jump`, `recovery`, `ball`, `pick`, `trick`, `roller`, `parkour`, `sport`, `navigate`, `agility`). Add a task group only when none of those fit, with a one-line `label` and `description`.
- Record `source` (URL or lab path), `license`, and `contributor`. Prefer a license the lab can run; if the license is missing or forbids use, leave the gym listed and say so.

**3. Add or update the catalog row.**
- Append one object to `gyms`. `id` is stable (`catalog:<slug>` for a listing, or the registered gym id when it already runs).
- Set `status` to `listed` until a registered gym matches. Match with `gym_ids` (exact registered ids) or `match_names` (case-insensitive substrings of the gym name or path), and `robots` so a car family name does not claim another robot.
- Keep existing rows. Do not delete a contributed gym unless the user asks.
- Optional `images` lists stills under `skills/import-gym/images/` (png, jpg, jpeg, or webp). The Gyms card shows the first still and opens the rest when clicked.
- Do not edit `robots/*/robot.yaml`, worker gym sync, or Mongo descriptions to store this copy.

**4. Register only if the gym can already run.**
- A Unity RoboRacer build: after the catalog row, call `create_gym` with `name`, `file_path` (the host `.exe`) and the environment text as `description`. Then set `status` to `runnable` and `gym_ids` to the new id.
- An mjlab task that the worker already registers: set `gym_ids` to `<robot>:<task_id>` and `status` to `runnable`. The worker owns identity; catalog only supplies the listing.
- A public repo that is not a lab task yet: leave `status` as `listed`. Do not queue training, download a full simulator, or call `create_job`.

**5. Check the Gyms page grouping and Train link.**
- `GET /api/v1/gym-collection` must show the gym under the chosen task, with the environment and objective you wrote.
- A runnable gym shows **Train**, which opens `/app/runs/new?robot=<id>&gym=<gym id>` with that gym selected.
- A listed gym stays in the collection with no Train link until it matches a registered gym.
- If the dashboard API or page changed, follow `skills/change-ui/SKILL.md` and call `build_dashboard`.

## Rules

- One catalog row per contributed gym. Expand a family (`match_names`) only when several registered builds are versions of the same course.
- Descriptions must be real sentences about that environment and task, not `mjlab task <id>`.
- Never hardcode a robot id in shared dashboard pages; the Gyms page reads robots from `/api/v1/robots`.
- Do not start a GPU job as part of an import. Ask before `create_gym` if the path is not already a known Unity build.
- Keep `bench/` passing. A catalog edit that drops `tasks` or leaves a gym without `environment` and `objective` fails the collection check.
