---
"@configdirector/nextjs-sdk": minor
---

The SDK now computes the ids it reports to ConfigDirector for in-code default values with SHA-384 instead of SHA-256, on the server and in the browser. In the browser it also keeps the digest of the client SDK key with the values on the device with SHA-384, so the `localStorage` key the values are kept under changes with the digest. The entry kept under the former key is neither read nor removed, so a browser that cannot connect on its first start after the upgrade serves in-code default values until it connects once. ConfigDirector resolves ids reported under either algorithm, so nothing changes in what you call or in the values served.
