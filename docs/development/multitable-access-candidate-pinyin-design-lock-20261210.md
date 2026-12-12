# Sheet access and form share candidate search, 4b2

Baseline `b4e7855108`. Two existing GET routes on live sheets add surname-aware full pinyin and initials for user display names when `MULTITABLE_ACCESS_CANDIDATE_PINYIN_ENABLED` is exactly `true`.

| Gate | Contract |
| --- | --- |
| Actor and scope | Require the existing route capability plus `canManageSheetAccess`, a verified ordinary session's tenant and user, and live database proof of active actor and candidate memberships in that tenant. Development claim trust, API tokens, externally scoped sessions and request-selected tenants cannot supply this authority. |
| Candidate | Active, visible user with canonical multitable roster eligibility. Groups and roles retain their existing literal discovery. Only the user display name is transliterated. |
| Search | Preserve literal query, its scan budget, typed subject IDs, labels, canonical database order and page size. The phonetic source streams matching-tenant non-ASCII names in the same order, checks existing eligibility in batches, and stops after the requested number of eligible matches or cursor exhaustion. All reads that select/merge IDs share a read-only repeatable-read snapshot. |
| Responses | Permission picker retains optional query and returned count. Form sharing retains required term, limit-plus-one probe, allowed types and on-page DingTalk enrichment. Each existing write, notification, and person-field path keeps its own entry point. |
| Verification | Real PostgreSQL and HTTP test both surfaces, multi-tenant and capability negatives, ordinary-session constraints, late matches beyond 1,000 names, mixed-source ordering, inactive and hidden users, default-off parity, and the form probe. Exercise existing web pickers, measure the late case and mutation-check authority. |

## Synthetic verification

The HTTP tests mount the production JWT middleware and both production routes against migrated PostgreSQL. The two Vue manager specs type initials, select the returned Han name, and assert the existing mutation receives that user's ID. Six guard mutations independently fail their matching test (form access authority, candidate tenant, actor membership, candidate activity, canonical eligibility before the page limit, and development token trust).

Elapsed times below include JWT verification, sheet authorization and the full permission picker response. Local PostgreSQL 15.17, UTF-8, one client, page size one, distinct synthetic names, two warmups and 20 measured requests per case. Values are milliseconds, p50 / nearest-rank p95. Concurrent load can increase latency.

| Earlier authorized nonmatches | Disabled | Early hit | Late hit | Miss |
| ---: | ---: | ---: | ---: | ---: |
| 1,025 | 2.9 / 4.3 | 5.6 / 6.2 | 9.9 / 11.6 | 8.7 / 10.0 |
| 10,000 | 6.6 / 7.0 | 17.8 / 18.3 | 92.3 / 96.1 | 91.5 / 95.6 |

## 整合验收补充

多维表未限制成员组的人员字段、评论与访问候选共用同一个已认证组织会话入口。拼音候选要求签名主体和组织匹配、有效会话 ID、数据库会话未撤销且未到期、调用者在该组织的成员关系仍有效。访问候选在同一次只读快照再次确认表可用及当前管理权限，表单共享还须保有表单管理权限。旧令牌仍可使用原有字面查找。

本地真实 PostgreSQL 重跑 52 项，覆盖两种人员字段、评论和访问候选。移除会话到期检查后，真实 HTTP 用例检测到到期会话仍返回候选，恢复后重新使用有效门槛。
