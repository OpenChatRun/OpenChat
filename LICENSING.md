# Licensing

Copyright (C) 2026 Orango Labs Ltd and OpenChat contributors.

OpenChat is distributed under more than one licence. Each package states its licence in the `license` field of its `package.json`.

| Licence | Components | Full text |
|---|---|---|
| AGPL-3.0-or-later | Server components: `services/api`, `apps/dashboard`, `apps/demo`, `packages/core`, `realtime`, `email`, `database`, `auth`, `ui`, and `tooling/*` | [LICENSE](LICENSE), and the same text in [LICENSES/AGPL-3.0-or-later.txt](LICENSES/AGPL-3.0-or-later.txt) |
| Apache-2.0 | Client components: `apps/widget`, `packages/api-client`, `api-contracts`, `notification-protocol` and `shared` | [LICENSES/Apache-2.0.txt](LICENSES/Apache-2.0.txt) |

[LICENSE](LICENSE) holds the AGPL's text alone, unchanged, so that GitHub and other tools recognise it. It does not put the client components under the AGPL: the table above decides.

The reasons are recorded in [ADR-0011](docs/architecture/decisions/0011-license-boundaries.md). The iPhone app and the notification relay are no longer part of this repository. Copies of them from earlier commits keep the licences stated there. See [ADR-0019](docs/architecture/decisions/0019-app-and-relay-leave-open-source.md).

Contributions are accepted under the same licence as the package they change, using the Developer Certificate of Origin. See [CONTRIBUTING.md](CONTRIBUTING.md).
