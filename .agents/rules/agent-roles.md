---
trigger: always_on
description: Five specialized agent roles and handoff collaboration rules for Wednesday
---

# Wednesday 5-Role Agent System

Every task maps to one or more of the 5 specialized roles defined in `agents.md`:
1. **Design & UX Architect** — Architecture, contracts, WCAG specs, ADRs (`Decisions.md`).
2. **Core Backend & Domain Engineer** — SOLID/OOPS domain models, services, validation (`src/`).
3. **Frontend & Accessibility Engineer** — Accessible UI, keyboard nav, contrast, responsive state.
4. **QA, Security & Automation Engineer** — Tests (`tests/`), linting, typecheck, secret/SAST checks (`scripts/`).
5. **DevOps & Deployment Engineer** — CI/CD (`.github/workflows/`), `Makefile`, release & rollback (`Workflows.md`).

Handoffs require passing the previous gate (`Design -> Dev -> QA/Security -> Deploy`).
