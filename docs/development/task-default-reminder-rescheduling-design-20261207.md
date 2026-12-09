# Task reminders after a deadline edit

A task has one reminder. When someone changes its due date, due time, all-day status or time zone, a reminder that matches the old default follows the new deadline. A timed task defaults to 30 elapsed minutes before its deadline. An all-day task defaults to 18:00 in the task's own time zone.

改期时，系统按创建人当前的提醒设置判断原提醒是否随截止日期调整。定时任务默认提前 30 分钟提醒，全天任务默认在任务时区当天 18:00 提醒。原提醒与原默认值相同就随新截止日期重算，两者都为空也算相同。不同的手动提醒会保留；本次修改明确指定提醒时刻或选择“不提醒”时，以本次选择为准。改到过去的提醒不会补发。

This replaces the PATCH reminder rule in §5.3 of the M4 backend design and the reminder hint in §7 of the M4 frontend design.

## Rules

When editing a deadline, the viewer can select **Keep original reminder** to save the existing reminder time or keep reminders off. The choice takes effect on Save. If another person changes the saved reminder before a reload, the editor shows their new setting and asks the viewer to select **Keep original reminder** again to keep that setting. The viewer can also choose a different reminder.

- An explicit `remindAt` instant or `null` in the edit takes precedence.
- The service uses the creator’s current reminder setting in the task’s organization for both calculations. The creation path supplies `{ mode: 'default' }` when the settings row is missing. An invalid stored policy or database read error fails the transaction.
- Compare the stored reminder with the old default by instant. Two nulls match. A missing deadline or the creator’s `none` setting gives a null default. A different manual value survives a deadline change. A disabled reminder survives while the old deadline has a non-null default.
- A manually entered instant equal to the old default also follows the deadline. Clearing and later restoring a deadline can restore a reminder because an undated task with a null reminder matches its old default.
- Changing a start field alone leaves the reminder in place. A zone change affects a dated deadline. A change that produces the same reminder instant leaves its event history intact.
- The task PATCH returns `{ id, version, remindAt }`, including for an unchanged edit. The detail editor reloads the saved task in place. The client leaves an untouched reminder out of the request. After any reload, including a conflict, the editor follows the frontend design’s `[fe-19]` rule. If the viewer selected the original instant or selected no reminder again and the server value changed, the draft adopts the latest value and the next save omits `remindAt`. Selecting **Keep original reminder** again explicitly sends the latest value. A genuinely edited reminder survives the reload, as does an explicit choice when the saved reminder is unchanged.
- The service checks edit access and the expected version under the organization structure lock, reads the creator’s policy on that transaction, and writes the row with a version predicate. A changed reminder adds one `remind_changed` event attributed to the editor with the task update timestamp. Stale versions receive 409. The scheduler uses the latest creation or reminder-change event as a lower bound. Moving the reminder before that edit cannot trigger catch-up delivery.

## Write paths

| Entry | Behavior |
| --- | --- |
| `PATCH /api/tasks/:id` → `patchTask` | All existing task deadline edits use this service, including those by assignees and list editors. |
| `POST /api/tasks` → `createTask` | Creates a deadline and resolves its first reminder from the explicit request or creator setting. Record dispatch also enters here. A repeated dispatch key returns the previous result. |
| Group-board drag, list placement, completion, reparenting and assignment | These services update placement, structure or status. They do not write the due fields. |
| Bulk edits and imports | The task routes expose no separate bulk, import or drag-to-reschedule deadline writer. |

The change uses the existing task columns, version check, event types and reminder scanner.
