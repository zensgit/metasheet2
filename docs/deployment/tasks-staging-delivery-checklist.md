# Task work notification delivery on staging

Get the owner's explicit approval before executing this checklist. The browser checks send no work notifications.

- [ ] Confirm approval to deploy to staging, configure DingTalk credentials there, update the shared deploy workflow to forward all three switches, and enable them for this test window.
- [ ] Follow the [tasks enablement guide](tasks-enablement.md). Check that one enabled recipient is bound to DingTalk, can read the source record, and is distinct from the sender.
- [ ] Record the build version, time and initial switch states. Run the read-only query below to establish a baseline.
- [ ] Set `TASKS_SCHEDULER_ENABLED`, `TASKS_NOTIFICATION_DELIVERY_WORKER_ENABLED` and `TASKS_NOTIFICATION_DINGTALK_WORK_NOTIFICATION_ENABLED` to `true` on staging and restart the backend.
- [ ] Dispatch one task from one test record to that single recipient. Confirm they receive one work notification in DingTalk.
- [ ] In a quiet delivery window, repeat the query and confirm exactly one additional `sent` row. Record the time, build version and counts. Concurrent deliveries make the count alone inconclusive.
- [ ] At the end of the walk or on failure, turn off all three switches and restart the backend. Verify they are off. Do not resend the task.

```sql
SELECT status, last_error, count(*) AS n
  FROM task_notification_deliveries
 WHERE created_at > now() - interval '24 hours'
 GROUP BY status, last_error
 ORDER BY status, last_error;
```

Only clients connected to the backend process handling a write receive its live badge signal.
Clients on other processes rely on the 60-second poll. A badge change cannot confirm DingTalk delivery.
