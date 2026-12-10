---
"@configdirector/openfeature-server-provider": minor
---

The provider now computes the ids it reports to ConfigDirector for in-code default values with SHA-384 instead of SHA-256. ConfigDirector resolves ids reported under either algorithm, so nothing changes in what you call or in the values served.
