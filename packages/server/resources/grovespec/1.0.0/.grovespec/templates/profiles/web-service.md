# Structure profile — web service
<!-- A greenfield recommendation, read by plan #0 — brownfield maps the layout it finds and uses no profile. `## Structure` is copied into conventions.md `### Structure` (in config.language) with the example tree of this project's stack only, kept a pattern with its example names, never one entry per feature; a difference the person asks for goes under "Deviations", and the person's choice always wins. `## Start questions` are covered by plan #0's explore before the tree is laid. `## Recommended order` is plan #0's recommended order of milestones. `## Security checks` join the security checklist (`templates/security-checklist.md`) of a test or service version, and `## Version checks` are what grovespec-release adds to a service version's final check. Roots follow config paths (src · tests · docs). -->

## Structure

- **Code by feature.** One module per feature under the source root (`orders/`, `accounts/`), holding its routes or handlers, its logic and its data access. Never one folder per technical layer across features.
- **Splitting.** A feature splits when it holds two things a person would name separately, or another feature needs only part of it.
- **Shared code** that two or more features use goes in `shared/`, which never imports a feature. Code one feature uses stays in it.
- **Entry points.** The server starts in `main` (`Program` in .NET); each feature's HTTP surface is its `routes` (or `endpoints`) file; configuration is read in one place, `config`.
- **Tests mirror code**: `tests/<feature>/` for each `<feature>/`; slow end-to-end tests in `tests/e2e/`.
- **UI and assets**: pages and components under `web/` by the same feature names; static files in `web/static/` (or `public/`).
- **Docs and specs** in `docs/`. **Scripts** for development and operation in `scripts/`. **Deploy** files (container, CI, infrastructure) in `deploy/`. Secrets never in the repository — only `.env.example`.

Python
```
pyproject.toml
src/shop/
  main.py  config.py
  orders/  routes.py  service.py  repository.py
  shared/  db.py  errors.py
tests/orders/test_service.py
tests/e2e/
web/static/
docs/  scripts/  deploy/Dockerfile
```

TypeScript / Node
```
package.json
src/
  main.ts  config.ts
  orders/  orders.routes.ts  orders.service.ts  orders.repo.ts
  shared/  db.ts  errors.ts
tests/orders/orders.service.test.ts
web/  public/
docs/  scripts/  deploy/
```

C# / .NET
```
Shop.sln
src/Shop.Api/
  Program.cs  appsettings.json
  Orders/  OrdersEndpoints.cs  OrderService.cs  OrderRepository.cs
  Shared/  Db.cs
tests/Shop.Api.Tests/Orders/OrderServiceTests.cs
docs/  scripts/  deploy/
```

## Start questions
- Who uses it, in which roles, and how they sign in.
- The data it keeps, for how long, and who may see it.
- The expected load at launch and in a year; where it is hosted.
- The services it talks to (payments, mail, other APIs) and what happens when one is down.
- What an operator must do by hand (admin screens, exports, backups).

## Recommended order
1. **A walking skeleton on the real host** — one request end to end, deployed early, so the deploy path is known before features pile up.
2. **Data model and sign-in**.
3. **Features**, one package each.
4. **Hardening** — permissions, input validation, limits.
5. **Versions** — in-house → test → service.

## Security checks
- Requests that change state from a browser are protected against cross-site forgery; session cookies are Secure, HttpOnly and SameSite.
- Cross-origin access allows only known origins; sign-in and other costly endpoints are rate-limited.
- Admin and debug endpoints are not reachable from the public network.

## Version checks
- Configuration and secrets come from the environment, never from the repository.
- Database migrations run forward on a copy of production-shaped data, and the previous version's data still reads.
- A health check answers; limits (request size, rate) are set.
