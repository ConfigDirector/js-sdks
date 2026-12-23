---
"@configdirector/nuxt-sdk": minor
---

The `EvaluationReason` type gains `prerequisite-not-met`: a config's not-met value was returned because the context does not meet the config's prerequisites. The browser never reports it and keeps reporting `found-match` for every value ConfigDirector evaluated for it, but code that handles every `EvaluationReason` exhaustively needs a case for it.
