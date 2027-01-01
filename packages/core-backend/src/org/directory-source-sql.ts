import { isMultiOrgStrict } from './multi-org-mode'

// SQL about the directory source of an organization (MO-A1b). It lives with the registry it reads, so that the multitable
// core can ask for it without depending on the DingTalk integration; `integrations/dingtalk/runtime-policy` exports it on.

/** The generated source keys use the same case folding as the enterprise binding. SQL aliases only. */
export function dingTalkLiveSourceJoin(integration: string): string {
  return `JOIN orgs o ON o.org_id = ${integration}.org_id AND o.status = 'active'
    JOIN org_directory_sources s ON s.org_id = ${integration}.org_id AND s.provider = ${integration}.source_provider
      AND s.tenant_key = ${integration}.source_tenant_key AND s.accepts_live AND s.tenant_claim = 0`
}

/** Appended to the active integration's ON clause. Only the enterprise that issued the account can address it. */
export function dingTalkAccountSourceJoin(account = 'a', integration = 'i'): string {
  if (!isMultiOrgStrict()) return ''
  return ` AND ${account}.corp_id = ${integration}.corp_id
         ${dingTalkLiveSourceJoin(integration)}`
}
