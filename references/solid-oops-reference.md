# SOLID & OOPS Technical Reference

## 1. SOLID Quick Reference
| Principle | Core Rule | Violation Smell | Refactoring Pattern |
|---|---|---|---|
| **SRP** | One reason to change per class/module | "God" classes mixing DB, HTTP, and business rules | Extract Service / Repository / Formatter |
| **OCP** | Open for extension, closed for modification | Growing `if/else` or `switch` chains for new variants | Strategy pattern, plugin registry, polymorphism |
| **LSP** | Subtypes honor base contract | Subclass throws `NotImplementedError` or weakens invariants | Split hierarchy or use composition |
| **ISP** | Small, client-specific interfaces | Fat interfaces forcing no-op stub methods | Role interfaces / capability mixins |
| **DIP** | Depend on abstractions, not concretions | `new ConcreteDb()` inside domain logic | Constructor injection (see `TaskRegistry` in `src/index.mjs`) |

## 2. OOPS Pillars in Practice
- **Encapsulation**: Use private fields (`#field`) and validate all mutations inside methods.
- **Abstraction**: Expose domain-meaningful operations (`add`, `complete`, `list`), hiding storage mechanics.
- **Composition over Inheritance**: Prefer injecting collaborators (`nowProvider`, `logger`, `store`) over subclassing.
- **Polymorphism**: Dispatch behavior through shared interface methods rather than type-tag branching.
