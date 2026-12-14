---
"@configdirector/nextjs-sdk": minor
---

A streaming connection or a poll that ConfigDirector rejects, meaning it answers with a 4xx status other than 429 such as a 401 for an SDK key it does not accept or a 404, no longer ends the connection for the life of the client, on the server and in the browser. The client now keeps retrying on a rejection schedule whose steps are 1, 2, 4, 8, 16 and 32 minutes, then 60 minutes every time, counted by the rejections in a row, and it starts over at the first step once a connection or a poll succeeds. In polling mode the next poll after a rejected one waits the longer of the polling interval and the rejection wait, and polling returns to its interval once a poll is accepted. When a retry is accepted the client becomes ready and `clientReady` fires, so an application recovers without a restart once the cause is repaired.

The first rejection in a row is reported as before: `initialize` returns at once with the client not ready, in the browser `isInitializing` turns `false`, an error is logged and `connectionError` fires. The error message now names the status and the next wait, for example 'Connection failed with status: 401. The client will try again in 45 seconds.', where it said the error was unrecoverable. In polling mode the message still carries ConfigDirector's answer in parentheses, no longer starts with 'Connection failed with error: ConfigDirectorConnectionError:', and the error now has its `status`. Each later rejection in a row logs one warning naming the next wait and fires no event; a rejection that follows a successful connection is reported in full again. Calling `initialize` again, and in the browser updating the context or resuming the network, tries at once, and a rejection of that attempt is reported in full and counts as the next rejection in a row.

On the server, while it waits to retry, the client holds a timer that keeps a Node.js process running, as it already did after a network failure.

In the browser, while streaming, a rejected `initialize` or `updateContext` takes its context on before `connectionError` fires, as a call that timed out already takes it on: `context` returns the new context, `contextUpdated` fires, and the retries carry it.

Every wait before a new streaming connection attempt, after a rejection or after any other failure, is now a random length between half its step and the whole step, so clients that lost their connection together do not all come back together: the first reconnect after a network failure comes after 1 to 2 seconds where it came after exactly 2.
