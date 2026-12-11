# Security policy

## Supported versions

| Version | Supported |
| --- | --- |
| 0.1.x | yes |

## Reporting

Please report suspected vulnerabilities privately to the maintainer
(`johnpauladattu2` on GitHub) rather than in a public issue. Include a minimal
reproduction, affected package/version, and impact.

## Scope and expectations

Window Audit is a testing and analysis tool. The proxy and mutator can send and
modify Minecraft packets. Use them only on servers you own or administer.

- The analyzer never sends packets.
- The proxy binds `127.0.0.1` by default; remote binding requires an explicit
  `safety.allowRemoteListen` opt-in and prints a warning.
- No credentials are written to journals. Microsoft auth tokens live in the
  `prismarine-auth` cache, outside this repo.
- Journals can contain player names and server addresses. Use `redaction:
  "strict"` before sharing recordings publicly.
- JSON rules are data-only. Mutator scripts execute arbitrary JavaScript; treat
  them as trusted code and never load scripts from untrusted sources.

There is no bug bounty.
