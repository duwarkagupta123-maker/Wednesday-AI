# Wednesday — Development, Testing, Debugging & Deployment Workflows

> Operational runbooks for every phase of the **Wednesday** lifecycle.

---

## 1. Development Workflow
1. **Sync & Inspect**:
   - Read `Memories.md` and recent entries in `Decisions.md` before starting a task.
   - Check git status: `git status --short`.
2. **Design First**:
   - For non-trivial changes, define interfaces/contracts and record an ADR in `Decisions.md`.
3. **Implement**:
   - Follow SOLID, OOPS, and WCAG 2.2 AA rules in `agents.md`.
   - Keep functions small, typed (TypeScript/JSDoc), and side-effect-isolated.
4. **Pre-Commit Verification**:
   - Run `make validate` (or `npm run validate`) to execute tests, lint, typecheck, security scan, and scaffold verification.

---

## 2. Testing Workflow
- **Unit & Integration Tests**:
  - Command: `make test` or `npm test` (runs `node --test tests/**/*.test.mjs`).
  - Standard: Every new module or bug fix MUST include deterministic tests covering happy paths, boundary conditions, and error cases.
- **Coverage & Isolation**:
  - Tests must not depend on external network calls or mutable global state.
  - Mock/stub external boundaries via Dependency Inversion (DIP).

---

## 3. Debugging Workflow
1. **Reproduce**: Write a minimal failing test or deterministic reproduction command first.
2. **Isolate**: Narrow down to the exact module/function using logs or targeted test runs (`node --test tests/specific.test.mjs`).
3. **Root Cause**: Identify *why* the invariant broke (not just the symptom).
4. **Fix & Guard**: Patch the root cause, keep the regression test, and run `make validate`.
5. **Document**: If the bug revealed a non-obvious pitfall, add a note to `Memories.md`.

---

## 4. Deployment Workflow
1. **Pre-Flight Gate**:
   - Ensure working tree is clean (`git status --porcelain` is empty).
   - Run full validation: `make validate` — all 5 gates (test, lint, typecheck, security, scaffold) MUST pass.
   - Verify no `.env` or secret files are staged.
2. **CI/CD Pipeline**:
   - `.github/workflows/ci.yml` automatically runs `npm run validate` on push/PR to `main`.
3. **Release & Monitor**:
   - Tag release (`git tag -a vX.Y.Z -m "Release vX.Y.Z"`).
   - Verify health checks and structured logs post-deploy.
4. **Rollback**:
   - If error rate or latency spikes, immediately revert to the previous known-good tag/artifact and record a post-mortem in `Decisions.md`.
