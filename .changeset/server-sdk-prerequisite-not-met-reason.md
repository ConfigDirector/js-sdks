---
"@configdirector/server-sdk": minor
---

The `EvaluationReason` type gains `prerequisite-not-met`: a config's not-met value was returned because the context does not meet the config's prerequisites. Code that handles every reason exhaustively needs a case for it.
