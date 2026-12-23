---
"@configdirector/react-native-sdk": minor
---

The `EvaluationReason` type gains `prerequisite-not-met`: a config's not-met value was returned because the context does not meet the config's prerequisites. Only server SDKs report it, and this SDK reports `found-match` for every value ConfigDirector evaluated for it, but code that handles every reason exhaustively needs a case for it.
