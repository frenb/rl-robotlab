---
name: improve-skill
description: Diagnoses why an existing skill failed or produced suboptimal results, adds a regression check to its bench/ cases, updates SKILL.md cleanly, and verifies all bench cases pass without regression. Use when a skill behaves poorly, misses a pitfall, uses stale tool/file names, or when asked to refine, fix or tune a skill.
---

# Improve a skill

Refines an existing `skills/<name>/SKILL.md` (and its `bench/` cases or
`templates/`) from real session failures or benchmark regressions, keeping the
skill accurate, concise and grounded in the codebase (`docs/self-improvement-loop-plan.md`).

## Workflow

```
- [ ] 1. Pin down the failure from evidence
- [ ] 2. Separate skill issues from code/tool bugs
- [ ] 3. Add or tighten a bench/ regression check first
- [ ] 4. Edit SKILL.md cleanly and check all references
- [ ] 5. Re-run bench checks and tests, then report the delta
```

**1. Pin down the failure from evidence.**
- Read the full `skills/<target>/SKILL.md` and every file in `skills/<target>/bench/`.
- Identify the exact failure in the session or benchmark: a wrong tool call order, an overlooked manifest/validator constraint, a stale path or parameter, missing verification, or ambiguous wording that caused the assistant to guess.

**2. Separate skill issues from code/tool bugs.**
- Inspect the underlying `mcp/console/src/tools/*.js`, `rl_agent/`, or `dashboard/` code referenced by that step.
- If a tool crashes, mis-parses input, or gives misleading errors, fix the **code** (or report it clearly) instead of hiding a fragile workaround inside `SKILL.md`. Only document real invariants and design rules in `SKILL.md`.

**3. Add or tighten a `bench/` regression check first.**
- Before editing `SKILL.md`, check whether `skills/<target>/bench/` already catches this failure mode.
- If not, add a new `bench/<regression_case>.yaml` (or add checks to the relevant case) that represents the general failure class—never hardcode one literal test input or prompt phrase into `SKILL.md` just to pass a check.

**4. Edit `SKILL.md` cleanly and check all references.**
- Apply the smallest targeted edit to `skills/<target>/SKILL.md` (or `templates/`). When adding a new rule, tighten or prune redundant text so the skill stays concise and scannable.
- Verify `name:` and `description:` front matter remain **single-line** (required by `agent/src/agent.js:skillLines()`), and update `.cursor/rules/skills.mdc` if the front matter changed.
- Grep/read every tool name, argument, CLI command, and file path mentioned in `SKILL.md` to confirm none went stale.

**5. Re-run bench checks and tests, then report the delta.**
- Run `node --test agent/test/skills.test.js` and parse all `skills/<target>/bench/*.yaml` with `yaml.safe_load`.
- Walk through **every** case in `skills/<target>/bench/` (existing cases + the new regression check; until Phase 2d `skill_bench` automation exists, run them by hand or against the relevant dry-run/check tools) to ensure fixing one case didn't regress another or bloat tool calls.
- Report: the root-cause evidence, the `SKILL.md` + `bench/` diff, the before/after status across all bench cases, and any separate code/tool fixes needed.

## Rules

- Never overfit `SKILL.md` to one prompt wording or literal bench fixture; keep rules general enough to cover future sessions.
- Never regress an existing `bench/` case to fix a new one.
- Keep `name:` and `description:` front matter single-line and verified by `agent/test/skills.test.js`.
- Benchmark cases are in `bench/`; changes to this skill should keep them passing.
