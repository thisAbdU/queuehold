# Development Time Log

**Developer:** Abdulfetah  
**Development period:** December 25–27, 2026  
**Development approach:** AI-assisted full-stack development using Claude Code  
**Recorded development duration:** 9 hours and 15 minutes

## Overview

I completed this project using an AI-first development approach, with Claude Code as my development assistant throughout the implementation process.

I structured the development into ten phases, covering research, architecture, database implementation, payment integration, background processing, frontend development, testing, code review, deployment, and a post-deployment correction.

Each phase included a review checkpoint to evaluate the implementation against the project requirements before proceeding. Particular attention was given to concurrency, inventory allocation, payment consistency, reservation expiration, webhook idempotency, and application reliability.

The following breakdown represents the recorded duration of AI-assisted development activities. Additional time spent reviewing, evaluating, and making decisions outside the recorded development blocks is not included.

---

## Phase 0 — Research and System Design

| Activity | Duration | Notes |
|---|---:|---|
| Technical research | 5 min | Stripe manual capture, idempotency-key retention, PaymentIntent cancellation, Supabase webhook verification and pg_cron scheduling |
| Architecture and system design | 10 min | System architecture, state machine, reservation deadline policy and CLAUDE.md |
| Architecture review | — | Reviewed the proposed architecture before implementation |
| **Total** | **15 min** | |

I started by researching the relevant Stripe and Supabase documentation to establish a reliable architecture. The primary objective was to prevent overselling and duplicate charges, including under concurrent requests and payment failures.

## Phase 1 — Database and Inventory Allocation

| Activity | Duration | Notes |
|---|---:|---|
| Database schema and migrations | 8 min | Constraints and partial unique indexes |
| RPC implementation | 10 min | 13 database functions |
| Database security | 3 min | RLS, grants and Realtime publication |
| Seed data and test infrastructure | 4 min | Reproducible testing scenarios |
| Database integration testing | 12 min | 65 tests across four files |
| Debugging and corrections | 6 min | Migration, testing and constraint defects |
| Documentation | 8 min | |
| **Total** | **51 min** | |

I implemented the database layer around transactional inventory allocation, ensuring that simultaneous requests cannot result in more reservations than the available inventory.

The implementation was supported by database-level constraints and concurrency tests rather than relying exclusively on application-level validation.

## Phase 2 — Stripe Payment Integration

| Activity | Duration | Notes |
|---|---:|---|
| Payment and webhook database migration | 6 min | Bounded retry mechanisms |
| Payment orchestration and Stripe integration | 18 min | Provider interface, Stripe adapter and webhook handler |
| Supabase Edge Functions | 8 min | Four endpoints |
| Payment testing infrastructure | 7 min | Fault-injecting payment provider and PostgreSQL adapter |
| Payment and recovery testing | 16 min | 46 automated tests |
| Debugging and corrections | 5 min | SQL defect and outdated Stripe parameter |
| Deno runtime verification | 4 min | Verification of all four endpoints |
| Documentation | 7 min | |
| **Total** | **1h 11m** | |

I implemented the payment workflow with particular emphasis on financial consistency, duplicate webhook handling, payment retries, failure recovery, and preventing customers from being charged more than once.

I also ensured that the payment logic could be tested independently of Stripe's external services.

## Phase 3 — Reservation Expiration and Recovery Worker

| Activity | Duration | Notes |
|---|---:|---|
| Background worker database migration | 9 min | Leases, recovery claims, stuck events and scheduled execution |
| Worker orchestration | 10 min | Protected worker endpoint |
| Worker testing | 12 min | 16 tests, including four-way concurrency |
| Debugging and corrections | 9 min | Alert suppression, pg_net configuration and concurrency-related issues |
| Live scheduled execution verification | 5 min | pg_cron → pg_net → worker |
| Documentation | 6 min | |
| **Total** | **51 min** | |

I implemented an automated background worker responsible for managing expired reservations, recovering incomplete operations, and allocating available inventory to the next eligible customer.

Special attention was given to race conditions between reservation expiration and payment completion.

## Phase 4 — Frontend Development

| Activity | Duration | Notes |
|---|---:|---|
| Frontend project configuration | 7 min | Vite, Tailwind CSS 4 and React 19 |
| Design system and shared utilities | 8 min | Formatting and server-anchored countdown |
| Administration dashboard | 16 min | Management panels and Realtime updates |
| Customer purchase page | 11 min | Stripe Payment Element integration |
| Authentication and server-time implementation | 6 min | |
| End-to-end browser testing | 15 min | 20 Playwright specifications |
| Debugging and improvements | 10 min | Type checking, countdown, authentication and accessibility |
| README, screenshots and documentation | 10 min | |
| **Total** | **1h 23m** | |

I developed both the administration dashboard and the customer-facing purchase experience using React and TypeScript.

During my review of the customer interface, I identified a potential reliability issue with the reservation countdown:

> Does the countdown work properly without being dependent on the customer's machine?

This prompted further verification of the server-anchored countdown mechanism to ensure that changing the local device clock would not affect reservation eligibility or the actual expiration deadline.

## Phase 5 — Integration Testing and Verification

| Activity | Duration | Notes |
|---|---:|---|
| ESLint configuration and corrections | 8 min | Static code analysis |
| GitHub Actions configuration | 6 min | CI workflow implementation |
| Stripe CLI and webhook configuration | 12 min | Webhook forwarding and account mismatch investigation |
| Real Stripe browser journey debugging | 14 min | Payment Element layout shift |
| Payment reconciliation and verification | 13 min | scripts/verify-stripe.mjs |
| Documentation | 10 min | |
| **Total** | **1h 3m** | |

I performed end-to-end verification using Stripe's test environment rather than relying solely on mocked payment responses.

This phase covered the customer purchase journey, webhook processing, database consistency, and payment reconciliation.

I also configured the GitHub Actions workflow for automated verification. It was committed in this phase and first executed on GitHub-hosted runners in Phase 8.

## Phase 6 — Code Review and Reliability Improvements

| Activity | Duration | Notes |
|---|---:|---|
| Comprehensive code review | 18 min | Security boundaries, database locks and webhook execution paths |
| Corrections and regression testing | 16 min | Regression tests verified against pre-fix behavior |
| Verification record corrections | 5 min | REV-2 |
| Documentation | 8 min | |
| **Total** | **47 min** | |

I conducted an additional review of the implementation, focusing on security, concurrency, financial consistency, and edge cases that might not have been identified during initial development.

Six findings were identified during this review. Corrections were supported by regression tests to demonstrate the underlying issues and verify their resolution.

## Phase 7 — Final Review and Re-verification

| Activity | Duration | Notes |
|---|---:|---|
| Second comprehensive repository review | 12 min | Cross-checking source code, migrations and documentation |
| Additional corrections and regression testing | 8 min | Notification lease and rate-limit key |
| Clean-environment verification | 6 min | Database reset, automated tests and Stripe verification |
| Documentation corrections | 6 min | Aligned documentation with actual implementation |
| **Total** | **32 min** | |

I completed a second review of the entire repository to ensure consistency between the implementation, test coverage, and technical documentation.

Two additional issues were reproduced, corrected, and covered by regression tests.

The final verification included resetting the database and rerunning the verification suite from a clean environment.

---

## Phase 8 — Deployment

| Activity | Duration | Notes |
|---|---:|---|
| Hosted project, migrations and seed | 12 min | Supabase `eu-central-1`; all eight migrations applied to an empty database |
| Edge Functions, secrets and Stripe webhook endpoint | 15 min | Five functions deployed; a test-mode endpoint registered against the deployed URL |
| Scheduled worker wiring | 8 min | Vault secrets for the `pg_cron` job, verified firing over `pg_net` |
| Frontend build and deployment | 14 min | Vercel project, build-time environment, `/r/:token` rewrite |
| Production verification and reset | 18 min | Restock, authorisation, Stripe-delivered webhook, `SOLD`, demonstration data restored |
| Deployment security corrections | 7 min | Administrator password rotated off the seeded one; login page copy corrected |
| Continuous integration repair | 13 min | First real workflow execution, diagnosis, CLI pin, re-run green |
| Deployment documentation | 8 min | README live-demo section, test evidence, this log |
| **Total** | **1h 35m** | |

The deployment session ran from 22:26 to 00:46 local time. The table records activity, not
that window: it excludes an interval spent waiting for an interactive Vercel login, which
is the same convention used by the phases above.

Two corrections came out of deploying rather than out of building. The seeded administrator
password is marked in `supabase/seed.sql` as something that must never leave a local
machine, and the deployment would have published it on a public dashboard, so it was
rotated. The login page told visitors the database was local and pointed them at that file;
on a public URL that is both untrue and an invitation, so the copy was corrected.

The workflow in `.github/workflows/ci.yml` had never executed on GitHub's runners before
this phase. Its first run failed for two environmental reasons — an unpinned CLI that had
moved past a config key this repository uses, and a rate-limited release lookup — and
passes on all three jobs once pinned.

---

## Phase 9 — Post-deployment Correction

| Activity | Duration | Notes |
|---|---:|---|
| Investigating the restock behaviour | 6 min | Reproduced on the deployment, inventory and queue state inspected directly |
| Stock ceiling implementation | 12 min | `products.max_units`, enforced inside `restock_inventory` under the product row lock |
| Error handling and interface | 8 min | SQLSTATE preserved through the Edge Function as HTTP 409; the dashboard disables the action at the ceiling |
| Regression testing | 11 min | Sequential refusal and two simultaneous restocks on separate connections |
| Redeployment and documentation | 10 min | Migration applied to the hosted database, functions and frontend redeployed |
| **Total** | **47 min** | |

I identified this finding by using the deployed application rather than by reading the code:
restocking twice produced six jackets and six reservations. No overselling had occurred —
six units existed, each with exactly one reservation and one payment — but the scenario
describes three jackets, and a reader checking the stated invariant against six live
reservations would reasonably conclude it had failed.

I treated this as a defect in the system rather than in the demonstration. The ceiling is
now enforced by the database, inside the same transaction and row lock that inserts the
units, so two simultaneous restocks produce three jackets rather than six. Recorded as HR-4
in `docs/AI-REVIEW.md`.

---

## Development Time Summary

| Phase | Duration |
|---|---:|
| Phase 0 — Research and system design | 15 min |
| Phase 1 — Database and inventory allocation | 51 min |
| Phase 2 — Stripe payment integration | 1h 11m |
| Phase 3 — Reservation expiration and recovery | 51 min |
| Phase 4 — Frontend development | 1h 23m |
| Phase 5 — Integration testing and verification | 1h 3m |
| Phase 6 — Code review and reliability improvements | 47 min |
| Phase 7 — Final review and re-verification | 32 min |
| Phase 8 — Deployment | 1h 35m |
| Phase 9 — Post-deployment correction | 47 min |
| **Total recorded development duration** | **9h 15m** |

## Final Verification Summary

| Verification | Count |
|---|---:|
| Unit and integration tests | 140 |
| Browser tests in the final verification suite | 23 |
| Real Stripe reconciliation verification | 1 |
| Comprehensive code review passes | 2 |
| Development phases | 10 |

## Development Approach and AI Usage

I used Claude Code throughout the development process to accelerate implementation, research technical documentation, generate tests, investigate defects, and review the codebase.

My approach was to treat AI-generated implementations as code requiring verification rather than assuming their correctness. The development process included architecture evaluation, structured implementation phases, review checkpoints, regression testing, and verification against real payment services.

Several issues were identified and corrected throughout development, including database constraint defects, outdated Stripe parameters, concurrency issues, authentication problems, and notification recovery behavior.

The project was developed using the requested technology stack of React, TypeScript, Supabase, and Stripe.

The resulting implementation is supported by automated tests, reproducible verification procedures, technical documentation, and real Stripe test-environment evidence.

**Total recorded AI-assisted development duration: 9 hours and 15 minutes.**