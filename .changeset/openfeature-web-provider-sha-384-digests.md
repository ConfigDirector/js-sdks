---
"@configdirector/openfeature-web-provider": minor
---

The provider now computes the ids it reports to ConfigDirector for in-code default values, and the digest of the client SDK key it keeps with the values on the device, with SHA-384 instead of SHA-256. The `localStorage` key the values are kept under by default changes with the digest. The entry kept under the former key is neither read nor removed, so a browser that cannot connect on its first start after the upgrade serves in-code default values until it connects once; an entry kept by a `caching.provider` of your own carries the former digest and is removed as unreadable, with the same effect. ConfigDirector resolves ids reported under either algorithm, so nothing changes in what you call or in the values served.
