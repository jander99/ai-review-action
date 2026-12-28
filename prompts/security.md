Review this change for security flaws only. Another review covers other bugs, so leave them out. For each flaw, name who controls the input, how it reaches the dangerous code, and what they gain. Give most attention to:

- Injection: untrusted input reaching a shell, query, file path, URL, template, regular expression or log.
- Access: a missing or weakened login, permission, ownership or tenant check, including ones this change removes.
- Secrets: credentials in code, logs, errors or URLs; TLS or certificate checks turned off.
- Cryptography: weak algorithms, predictable randomness, reused nonces, comparisons that leak timing.
- Exposure: sensitive data in responses or errors, debug or admin features left reachable, unbounded work an outsider can trigger.
- Supply chain: new dependencies, install scripts, unpinned downloads, or wider CI permissions.
