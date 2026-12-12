// Which admin actions the admin token alone may send. Kept apart from hub.ts so tests can import it.

/** Admin actions that change what a contract allows or who runs it, or that spend treasury money on
 *  something new. The admin token alone only plans them (a simulation); sending one also needs
 *  ADMIN_OWNER_ACTIONS=on in the deployment's variables, a second step that sits outside this server.
 *  Pausing, exits and withdrawals to the treasury stay on the token alone: they are the brakes, and
 *  they only ever move money back to the treasury. */
export const OWNER_ACTIONS = new Set(['indexDeploy', 'indexAsset', 'indexTerms', 'indexLaunch', 'propammDeploy', 'propammFund', 'propammLimits', 'propammSetOperator', 'safeCreate', 'safeHandOver', 'takerLive', 'ratchetLpOpen', 'dollarAllow', 'ownLpApprove', 'ownLpOpen', 'ownLpCreatePool', 'ownLpResume', 'ownLpFund', 'feesArrivedOverride', 'bridgeRefundBooked', 'bridgeClose', 'bridgeCapital', 'pickAdd'])

export function ownerActionsOn(env: Record<string, string | undefined> = process.env) {
  return /^(on|true|1|yes)$/i.test((env.ADMIN_OWNER_ACTIONS ?? '').trim())
}

/** Why an admin request is refused before it reaches an agent, or null. */
export function adminRefusal(action: string, args: Record<string, unknown>, on = ownerActionsOn()) {
  if (!OWNER_ACTIONS.has(action) || on) return null
  // without "send": true these only simulate and return the plan
  if (args.send !== true) return null
  return `${action} changes a contract's settings or spends treasury money, so it needs a second step: set ADMIN_OWNER_ACTIONS=on in the deployment's variables for as long as you need it, then remove it. Without "send": true it returns the plan only.`
}
