---
"@configdirector/openfeature-server-provider": minor
---

A streaming connection or a poll that ConfigDirector rejects, meaning it answers with a 4xx status other than 429 such as a 401 for a server SDK key it does not accept or a 404, no longer ends the connection for the life of the client. The provider now keeps retrying on a rejection schedule whose steps are 1, 2, 4, 8, 16 and 32 minutes, then 60 minutes every time, counted by the rejections in a row, and it starts over at the first step once a connection or a poll succeeds. In polling mode the next poll after a rejected one waits the longer of the polling interval and the rejection wait, and polling returns to its interval once a poll is accepted. When a retry is accepted the provider emits `PROVIDER_READY` and serves the configs' values, so an application recovers without a restart once the cause is repaired.

The first rejection in a row is reported as before: registering the provider fails with `PROVIDER_NOT_READY`, the provider reports the `ERROR` status and an error is logged. The logged message now names the status and the next wait, for example 'Connection failed with status: 401. The client will try again in 45 seconds.', where it said the error was unrecoverable. In polling mode the message still carries ConfigDirector's answer in parentheses, no longer starts with 'Connection failed with error: ConfigDirectorConnectionError:', and the error now has its `status`. Each later rejection in a row logs one warning naming the next wait.

While it waits to retry, the provider holds a timer that keeps a Node.js process running, as it already did after a network failure, so a script that used to exit after a rejected key now keeps running until it closes the provider.

Every wait before a new streaming connection attempt, after a rejection or after any other failure, is now a random length between half its step and the whole step, so clients that lost their connection together do not all come back together: the first reconnect after a network failure comes after 1 to 2 seconds where it came after exactly 2.
