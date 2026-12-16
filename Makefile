.PHONY: test lint typecheck security scaffold validate app

app:
	npm run app:build

test:
	npm test

lint:
	npm run lint

typecheck:
	npm run typecheck

security:
	npm run security

scaffold:
	npm run scaffold:check

validate: lint typecheck security test scaffold
	@echo "All Wednesday quality gates passed."
