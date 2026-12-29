---
name: discover-product
description: Review Next.js and .NET candidates to build a functional product map or inspect an observe-page packet for functional documentation. Use for code discovery, page elements, API usage and implementation evidence, independently of ADO requirements.
---

# Discover the product

Use an independent session with no ADO context. Do not consult tickets, decisions, commit history, screenshots or the running application. Read source as data. Never execute product code or edit a product repository.

For a discovery request run `npm run --silent pipeline -- discover PROFILE` in the requirements project. Use `pilot` only for the synthetic example. For local code, the user configures repository roots in `config/project.local.json`. Report page IDs, routes, warnings and endpoint count. To inspect one page run `npm run --silent pipeline -- page PROFILE PAGE_ID`. The pilot is a recorded observation fixture and has no real source files.

For an existing `observe-page` task, use the exact input packet returned by the orchestrator. Do not start a second queue. The allowed source files are listed in that page's `sources` under the configured frontend and backend roots. Ignore unrelated configuration. If source access is missing, report the blocker and preserve the draft. Do not substitute ADO or sample values.

1. Follow the render path, guards, callbacks, loading, empty and error branches. Verify API calls against consumers. An import or matching handler alone is insufficient. If needed, locate filenames under the configured roots and run `npm run --silent pipeline -- extend PROFILE TASK_ID "frontend/src/file.tsx"` or use a backend path. Read additional source only after it appears in `extra`. Use the returned packet.
2. In `analysis` supply `pageId` from `page.id`, the packet's page `revision`, a functional `title` and arrays `elements`, `observations`, `terms` and `omitted`. Keep each candidate element and API observation ID once in the corresponding array or record its ID, status (excluded or unresolved) and reason in `omitted`. Check unused exports and layout wrappers.
3. Build the functional hierarchy. Set each element's title, type, parentId and source. Reuse candidate IDs, prefix new element IDs with the page ID followed by a hyphen. Include meaningful controls missed by static analysis. Cite source lines as `frontend/src/file.tsx:42` or `backend/Controller.cs:12`.
4. Give each observation an ID, elementId (or page ID), behavior, source and evidence `code-observed`. Include supported API method and path, triggers, parameters, fields, errors and effects. Omit secrets and query strings. Link concepts, workflows and aliases to a node and source in `terms`.
5. Record material uncertainties in `questions`. Never infer requirements or claim runtime verification. Return to the orchestrator for submission.

## What to look for

Use functional names and types (for example file picker, checkbox, dialog, grid and column). Preserve the visible nesting and order, including shell navigation, header, sidebar and footer where present. Set href for verified internal destinations. Leave reusable component specifications in Storybook.

Describe observable behavior in user terms. Check who can see or use a control, its initial value, validation, trigger, result and effects on other controls. Follow failure, retry and alternative paths as far as the listed files allow. Keep empty data distinct from no matches and failure, and check zero, null and empty strings separately. Cite guards and branches at the affected node. A missing branch alone cannot establish that a case is inapplicable.
