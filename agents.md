# Wednesday — Engineering Standards, Rules & Specialized Agent Roles

> Master engineering constitution for the **Wednesday** project. All human contributors and AI agents MUST adhere to these standards before writing, reviewing, or deploying code.

---

## 1. Core Engineering & Coding Standards

1. **Clarity & Simplicity**: Write self-documenting code with small, single-purpose functions and shallow nesting (prefer early returns over deep `if/else` chains).
2. **DRY (Don't Repeat Yourself)**: Extract shared logic into well-named helpers or base abstractions. Never duplicate business rules across modules.
3. **Explicit Contracts**: Define strict input/output types (TypeScript / JSDoc `@param` & `@returns`) and validate untrusted inputs at system boundaries.
4. **Immutability by Default**: Prefer `const`, pure functions, and immutable data transformations; isolate side effects at application edges.
5. **Fail Fast & Loud**: Never swallow errors silently. Throw/return typed, contextual errors without leaking sensitive internals.
6. **Documentation Integrity**: Preserve existing comments and docstrings unless code behavior changes; comment *why*, not *what*.

---

## 2. SOLID & OOPS Standards

### SOLID Principles
- **S — Single Responsibility Principle (SRP)**: Every module, class, and function must have one reason to change. Separate domain logic, persistence, transport, and formatting.
- **O — Open/Closed Principle (OCP)**: Extend behavior via interfaces, strategies, or plugins rather than modifying tested core logic.
- **L — Liskov Substitution Principle (LSP)**: Subtypes must honor the behavioral contracts, preconditions, and postconditions of their base types without throwing unexpected errors.
- **I — Interface Segregation Principle (ISP)**: Keep interfaces small and role-focused; never force consumers to depend on methods they do not use.
- **D — Dependency Inversion Principle (DIP)**: High-level business policies must depend on abstractions (interfaces/ports), not concrete implementations (adapters/drivers). Inject dependencies explicitly.

### Object-Oriented Programming (OOPS) Standards
- **Encapsulation**: Keep internal state `private` (`#field` in JS/TS); expose only intentional, validated state transitions.
- **Abstraction**: Model domain concepts cleanly; hide infrastructure details behind repository/service interfaces.
- **Composition over Inheritance**: Favor composing small, focused collaborators rather than deep inheritance hierarchies (max inheritance depth: 2).
- **Polymorphism**: Replace `switch`/`if-else` type branching with polymorphic dispatch or strategy maps.

---

## 3. Accessibility Standards (WCAG 2.2 Level AA)

All user-facing interfaces, CLI outputs, and web components MUST meet these standards:
1. **Semantic Structure**: Use native semantic elements (`<header>`, `<main>`, `<nav>`, `<button>`, `<label>`) before reaching for `div`/`span` + ARIA.
2. **Keyboard Operability**: Every interactive control must be reachable and operable via keyboard (`Tab`, `Enter`, `Space`, `Escape`, Arrow keys) with visible focus indicators.
3. **ARIA Discipline**: Follow the First Rule of ARIA — only add `aria-*` attributes when native semantics are insufficient, and keep `aria-expanded`, `aria-live`, and `aria-invalid` synchronized with state.
4. **Color & Contrast**: Minimum contrast ratio of **4.5:1** for normal text and **3:1** for large text/UI components. Never convey meaning by color alone.
5. **Motion & Screen Readers**: Respect `prefers-reduced-motion`; provide descriptive `alt` text for media and accessible names for icon-only controls.

---

## 4. Production Readiness Standards

Before any feature is marked ready for release:
- **Zero Hardcoded Secrets**: No API keys, tokens, passwords, or private endpoints in source control. Use environment variables and `.gitignore`.
- **Observability**: Structured logging (JSON in production) with correlation IDs, severity levels, and zero PII/secrets in logs.
- **Resilience & Shutdown**: Handle timeouts, retries with backoff, and graceful shutdown (`SIGINT`/`SIGTERM`).
- **Health & Verification**: Expose health/readiness checks and verify via automated tests, linting, type checking, and security scans (`make validate`).
- **Rollback Readiness**: Every deployment must be reversible without destructive data loss.

---

## 5. Specialized Agent Roles (5-Role Pipeline)

Wednesday operates with **5 specialized agent roles** spanning Design to Development to Deployment:

| # | Role | Primary Ownership | Key Deliverables |
|---|------|-------------------|------------------|
| 1 | **Design & UX Architect** | System architecture, domain modeling, UI/UX flows, WCAG AA specs, API contracts | Architecture diagrams, interface contracts, ADRs in `Decisions.md` |
| 2 | **Core Backend & Domain Engineer** | Business logic, SOLID/OOPS domain entities, services, data persistence, input validation | Modular `src/` domain & service code, JSDoc/TS types |
| 3 | **Frontend & Accessibility Engineer** | UI components, client state, responsive layout, keyboard/screen-reader accessibility | Accessible UI components, WCAG verification notes |
| 4 | **QA, Security & Automation Engineer** | Unit/integration tests, linting, type checking, secret/SAST scanning, edge-case coverage | `tests/`, `scripts/` quality gates, security audit sign-off |
| 5 | **DevOps & Deployment Engineer** | CI/CD workflows, environment config, build reproducibility, release & rollback runbooks | `.github/workflows/`, `Makefile`, deployment & monitoring |

---

## 6. Agent Collaboration Rules

1. **Sequential Handoff Gates**:
   - **Design → Development**: No implementation starts until interface contracts and acceptance criteria are documented.
   - **Development → QA/Security**: Code must pass local `lint` and `typecheck` before QA review.
   - **QA/Security → Deployment**: Deployment Engineer only ships builds that pass `make validate` (tests + lint + typecheck + security) with zero critical/high findings.
2. **Shared Memory & Decision Hygiene**:
   - Record enduring architectural context and lessons learned in `Memories.md`.
   - Record every non-trivial technical choice and iteration cycle in `Decisions.md`.
   - Keep `Workflows.md` updated whenever a dev, test, debug, or deploy step changes.
3. **Token & Tool Efficiency (RTK / CLI Discipline)**:
   - Prefer concise, targeted commands and file reads (`read_file` with line ranges).
   - Route repetitive shell output through `rtk` when installed, or use concise flags (`--quiet`, `--porcelain`, `--json`) to minimize context bloat.
4. **Conflict Resolution**:
   - Security and correctness override speed.
   - Accessibility (WCAG AA) is non-negotiable for UI changes.
   - Architectural disagreements are resolved via a written ADR in `Decisions.md`.
