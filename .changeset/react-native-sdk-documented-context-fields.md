---
"@configdirector/react-native-sdk": patch
---

The SDK now sends ConfigDirector only the `id`, `kind`, `name`, `traits` and `anonymous` of your context: when it connects, at each poll and in each telemetry report. Until now it sent the whole object it was given, so an object with more properties passed as the context, such as your application's own user record, sent every one of them from the device to ConfigDirector, which ignored them. The context the client keeps, evaluates with and returns to your code is still the object you gave it.
