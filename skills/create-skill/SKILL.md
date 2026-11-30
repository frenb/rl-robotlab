---
name: create-skill
description: Creates a new Robot Lab skill under skills/<name>/ with a grounded SKILL.md, verifiable bench/ cases, and skill index/test updates. Use when the user asks to create, add or formalize a new skill or repeatable procedure for the assistant.
---

# Create a skill

Creates a procedure under `skills/<name>/SKILL.md` indexed by the agent bridge
(`agent/src/agent.js:skillLines`) and paired with benchmark cases under
`skills/<name>/bench/`.

## Workflow

```
- [ ] 1. Check scope and overlap with existing skills
- [ ] 2. Inspect the real tools, code and manifests it touches
- [ ] 3. Write skills/<name>/SKILL.md (valid front matter + crisp workflow)
- [ ] 4. Write 1-2 verifiable cases under skills/<name>/bench/
- [ ] 5. Wire index, docs and tests, then verify
```

**1. Check scope and overlap.**
- Read `skills/README.md` and scan `skills/*/SKILL.md` (plus `.cursor/skills/*/SKILL.md`) to confirm the workflow isn't already covered or better added as a step or template in an existing skill.
- Put shared lab/assistant skills in `skills/<name>/SKILL.md`. Use `.cursor/skills/<name>/SKILL.md` only when the user explicitly wants a Cursor-only workflow skill (for example hardware deployment with `disable-model-invocation: true`).

**2. Inspect the real tools, code and manifests.** Never write a skill from memory:
- Read the `mcp/console/src/tools/*.js` tools the skill will call so tool names, parameters, defaults and error conditions match exactly.
- Read the underlying Python/TypeScript modules (`rl_agent/`, `dashboard/`, `robots/*/robot.yaml`) to capture real validation rules, units, edge cases and known pitfalls.

**3. Write `skills/<name>/SKILL.md`.**
- **Front matter:** `agent/src/agent.js:skillLines()` parses `name` and `description` with single-line regexes (`^key:\s*(.*?)\s*$`). Keep both `name:` (matching `<name>` folder) and `description:` on **one line each**; include what the skill does and clear trigger phrases ("Use when...").
- **Body:** keep it concise and scannable (~60–110 lines):
  - 1-paragraph summary naming the MCP tools and key codebase files.
  - `## Workflow`: a markdown checklist followed by numbered bold steps covering preconditions, dry runs/checks, failure handling, and what to report.
  - `## Rules`: hard safety/correctness guardrails (don't mutate unrelated robots/files, ask before destructive or GPU-queueing actions, keep `bench/` passing).

**4. Write 1–2 benchmark cases in `skills/<name>/bench/*.yaml`.**
- Follow existing `bench/` YAML structure: `case`, `request` (realistic user prompt), `start` (preconditions/robot/files), `intended` or `expected_*` invariants, and concrete `checks` (observable tool calls, file/test/API assertions, and at least one common pitfall).
- Note at the top that cases run by hand until the Phase 2d `skill_bench` runner exists.

**5. Wire index, docs and tests, then verify.**
- Update `skills/README.md` (status + benchmark summary), `docs/self-improvement-loop-plan.md` (`## Skills` table and built note), `.cursor/rules/skills.mdc` (Cursor always-apply index), and `README.md` skill lists if applicable.
- Add an assertion in `agent/test/skills.test.js` confirming `skillLines()` lists the new skill.
- If a specific `mcp/console/src/tools/*.js` tool is the skill's primary entry point, add a short `(see skills/<name>/SKILL.md)` pointer in its description so Cursor discovers it too.
- Run `node --test agent/test/skills.test.js`, parse every `bench/*.yaml` with `yaml.safe_load`, and walk through at least one bench case against the live tools/repo to confirm every referenced path, tool and flag works.

## Rules

- Keep `name` and `description` front matter single-line so `agent/src/agent.js` extracts them cleanly.
- Never reference unverified tool names, parameters or file paths; check every reference in the repo before writing it.
- Keep `SKILL.md` focused on procedural judgment and invariants—don't duplicate full API schemas already in MCP tool descriptions.
- Benchmark cases are in `bench/`; changes to this skill should keep them passing.
