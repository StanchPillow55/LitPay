# CI

`.github/workflows/ci.yml` runs on pushes and pull requests to `main`.

| Job | What it does | Run it locally |
|---|---|---|
| `checks` | Checks `.env.example`, and scans tracked files and the last 10 commits for secrets | `npm run validate:env && npm run check:secrets` |
| `backend` | Migrates and seeds a fresh Postgres, checks for schema drift, runs the tests with coverage limits | `npm run migrate && npm run seed && npm run test:schema && npm run test:coverage` |
| `frontend` | Lint, type check and build | `cd frontend && npm run lint && npm run typecheck && npm run build` |

No job needs real credentials. The tests use Postgres and local stand-ins for every outside service.

To run the secret scan before each commit, run `npm run hooks:install` once.
