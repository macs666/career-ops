# Task 3 report
Implemented autopilot/gates.mjs (isRemoteAnywhere, evaluateGates, routeFor) + tests. Blacklist check included; all failing reasons returned; routing via atsVendorOf (EU hosts covered by hostIs suffix, tested).
TDD: RED = ERR_MODULE_NOT_FOUND for gates.mjs; GREEN = `node --test autopilot/tests/` 8/8 pass.
Notes: remote check strips allowed words (fully/remote/worldwide/anywhere/global/WFH) and fails on any remainder; JD restriction regex per brief.

## Fix round 1
Cooldown now blocks unless the row date parses and is <= cutoff (empty/malformed date or malformed today => block). Missing ctx.blacklist => []. Added RESTRICTION phrases (must be located in, authorized to work in the) and ONLY regex ("US only", "EU only", Canada/Europe/... only). New test 'fail-closed edges' incl. exactly-90-days boundary (no block).
Command: node --test autopilot/tests/gates.test.mjs -> pass 4, fail 0.

## Fix round 2
Replaced uppercase heuristic with hasOnlyRestriction: up to 3 words before "only", optional leading "the", matched against a region set (EU/EMEA/APAC/LATAM/Europe/North America/...) or providers/_country.mjs isCountryKeyword. Command: node --test autopilot/tests/gates.test.mjs

```
✔ remote-anywhere (1.121375ms)
✔ gates (0.601791ms)
✔ routing (0.182417ms)
✔ fail-closed edges (0.299959ms)
✔ "<place> only" restriction (0.323417ms)
ℹ tests 5
ℹ suites 0
ℹ pass 5
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 155.138792
```

## Fix round 3
Restored the i flag on the "only" regex; a bare 2-letter token counts only if uppercase and not IT/AI/ML/QA/UI/UX/PM/HR/BI. Added US ONLY, Ireland Only, Brazil Only. (restricted); IT only roles, "us only if" (not restricted). Command: node --test autopilot/tests/gates.test.mjs

```
✔ remote-anywhere (1.701167ms)
✔ gates (0.676042ms)
✔ routing (0.19175ms)
✔ fail-closed edges (0.458625ms)
✔ "<place> only" restriction (0.380416ms)
ℹ tests 5
ℹ suites 0
ℹ pass 5
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 176.393541
```

## Fix round 4
Region check (REGIONS, case-insensitive) now runs before the 2-letter guard, so "eu only"/"uk only" fail closed. Bare 2-letter non-region tokens still count only if uppercase and not a tech acronym; country names via isCountryKeyword. Added eu only, uk only, EU ONLY, US only, Brazil only, the United Kingdom only, north america only. RED (new tests, old gates.mjs): fail 1 at "eu only". Command: node --test autopilot/tests/gates.test.mjs

```
✔ remote-anywhere (1.662209ms)
✔ gates (0.604584ms)
✔ routing (0.176458ms)
✔ fail-closed edges (0.40225ms)
✔ "<place> only" restriction (0.306958ms)
ℹ tests 5
ℹ suites 0
ℹ pass 5
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 163.80875
```
