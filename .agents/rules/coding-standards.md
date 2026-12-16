---
trigger: always_on
description: Core coding standards (SOLID, OOPS, WCAG 2.2 AA, Production Readiness) for Wednesday
---

# Wednesday Coding & Engineering Rules

Follow `agents.md` at the project root for all engineering work:
- Enforce **SOLID** (SRP, OCP, LSP, ISP, DIP) and **OOPS** (encapsulation, abstraction, composition over inheritance, polymorphism).
- Enforce **WCAG 2.2 Level AA** accessibility for all user-facing interfaces.
- Enforce **Production Readiness**: no hardcoded secrets, structured logging, explicit input validation, graceful error handling.
- Run `make validate` (or `npm run validate`) before completing any code change.
