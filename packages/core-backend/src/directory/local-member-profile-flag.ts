export function localMemberProfileEnabled(): boolean {
  return process.env.LOCAL_MEMBER_PROFILE_ENABLED === 'true'
}
