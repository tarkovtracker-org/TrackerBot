# Help-desk rollout

This is an opt-in bot feature, not a server migration. It does not edit onboarding,
create setup categories/roles, deploy itself, remove old entry channels, or alter
existing tickets on startup. Production settings and permissions require operator
approval. Test with a bot in an approved staging guild first; do not use personal
account tokens for smoke tests.

## Configuration

Configure the support destinations and choose which staff can handle tickets. Both contact links are optional.
Server administrators can choose
channels, categories, and contact URLs with `/config edit`. Configure the staff
roles on the host.

| Variable | Meaning |
| --- | --- |
| `SUPPORT_TRACKER_CHANNEL_ID` | Existing TarkovTracker public-help text channel |
| `SUPPORT_SCANNER_CHANNEL_ID` | Existing RatScanner public-help text channel |
| `SUPPORT_MONITOR_CHANNEL_ID` | Existing TarkovMonitor integration-help text channel |
| `SUPPORT_ADMINISTRATORS_ONLY` | Set to `true` to use Discord Administrator for help-desk management and ticket staff |
| `SUPPORT_ACCOUNT_CATEGORY_ID` | Category for private account/progress tickets |
| `SUPPORT_ACCOUNT_STAFF_ROLE_IDS` | Comma-separated account-support role IDs |
| `SUPPORT_MODERATION_CATEGORY_ID` | Category for private moderation tickets |
| `SUPPORT_MODERATION_STAFF_ROLE_IDS` | Comma-separated moderation role IDs |
| `SUPPORT_CONTACT_URL` | Optional HTTPS link to an approved private support contact |
| `SUPPORT_ESCALATION_URL` | Optional HTTPS link to an independent private escalation contact |

Use IDs from the same guild. For one Discord administrator queue, set
`SUPPORT_ADMINISTRATORS_ONLY=true` and use the same private category for both
ticket destinations. TrackerBot ignores the queue staff lists and the
`ADMIN_ROLE_ID` requirement for help-desk commands in this mode. The category
should deny `@everyone` View Channel and grant the bot its required access.
When moving the queue, update both destinations. Ticket actions pause while the
two configured destinations differ.

In role-based mode, a shared queue requires identical staff role lists. To
keep queues separate, use separate categories and non-overlapping role lists.
Staff lists must be nonempty and use existing non-managed roles. `@everyone` and
empty comma-separated items are rejected. Set non-overlapping staff roles on
the host before splitting a shared category. The bot refuses to close or reopen
existing tickets when their visibility differs from the configured queue.
Reconcile ticket permissions with the intended audience before retrying.
Review queue staff and configured contact memberships before launch.
Contact links are deliberately public; never put credentials in them. The bot
validates URL shape, not the identity, availability, or independence of contacts.
After changing a contact link, update the published panel with
`/support panel message_id:<id>` to refresh its contact links.

The three help destinations must be ordinary server text channels. Ensure intended
member roles can view them. Each dropdown selection uses the current destination
and rechecks the member's View Channel permission before returning a link.

The bot needs View Channel, Send Messages, Read Message History, Embed Links,
Attach Files, Manage Channels and Manage Roles in both ticket categories. It needs
View Channel, Send Messages, Read Message History and Embed Links in the panel
channel. Assign only the permissions/hierarchy it actually needs, not Administrator.
Grant Manage Roles through the bot's server role so it can update ticket permissions.
New tickets use explicit overwrites: `@everyone` denied View Channel; requester
and that queue's staff get ordinary conversation/file permissions; the bot gets
conversation plus Manage Channels. Category overwrites are not copied.
Notification-role buttons reject both new staff-role lists as self-service roles.

**Discord administrators always retain access.** Existing management privileges can
also permit administrative changes; overwrites are not an isolation boundary from
server administrators. Do not promise anonymous reporting against them. The privacy
prompt names the queue's staff roles when configured and shows an independent
contact when available. If independent escalation is unavailable, the moderation
prompt directs members to keep concerns about anyone with ticket access out of
that ticket. A separate confirmation opens a ticket. A change to staff,
category, or independent escalation requires a new privacy prompt.
Collect report details only inside the
private ticket, not in the public help channel or a public GitHub issue.

## Publish or update

1. Deploy the reviewed SHA with supported Node, `npm ci`, `npm run build`, and the
   existing startup command. Confirm **one bot process**, including during deploys.
   Startup registers the new command catalog globally but does not post a panel.
2. In role-based mode, grant the configured `ADMIN_ROLE_ID` roles access to `/support` in Discord's
   Integrations settings if they lack Administrator. Runtime checks force-fetch
   current membership before checking/publishing and again after confirmation.
3. Run `/support check` for activation status and any setup blockers. It checks
   channels, roles, contact URL shape, and the bot's required permissions. Verify
   member visibility, role membership, and responsiveness of configured contacts separately.
4. Once the checklist passes, run `/support activate` with Discord Administrator
   permission. Role-based mode also requires a configured TrackerBot admin role.
   Activation rechecks setup and switches the existing ticket button to the
   account-support privacy prompt immediately.
5. Run `/support panel` in the intended read-only help-desk channel. Inspect the
   private preview and confirm Publish. Cancel/expiry publishes nothing. Save the
   returned message ID; later use `/support panel message_id:<id>` in that same
   channel to update it. Only a bot-owned help-desk panel can be updated.
6. Complete the smoke tests below before redirecting old channels or onboarding
   links. Publishing a new panel is deliberate; rerunning without `message_id`
   creates another panel. The bot never scans history or republishes on restart.

On the first startup after upgrade, TrackerBot activates an existing setup if
its settings pass validation against Discord's startup data. A recognized managed
ticket also preserves activation, even when the setup needs repair. If existing
settings fail validation and no managed ticket can be recognized, ticket creation
stays paused across restarts. Repair the setup and run `/support activate` to resume.
Host-wide support settings that cannot be validated for a server also pause its
ticket creation on upgrade.

If Discord data is unavailable, TrackerBot reassesses when the server becomes
available or the bot restarts. It retries failed assessments with backoff.
While a server is waiting for assessment, ticket creation stays paused and
`/support check`, `/support activate`, and unrelated commands remain available.
Keep the Discord settings directory on the same persistent volume.

The live dropdown uses five fixed routes: Tracker, RatScanner, Monitor, account
support, and harassment/unwanted DMs. Product responses are private-to-user links,
not public messages or new tickets. The Tracker bug link opens public GitHub issue
intake; private concerns must never use it. Dropdown actions require TrackerBot to
be online. Configured contact links in the panel remain available when it is offline.

## Ticket lifecycle and recovery

Ticket channel topics store only a versioned type, requester ID, and open/closed
state. They contain no complaint text. Cold channel fetches reconstruct state after
restarts; there is no new database or per-message component collector. Do not edit
these topics or move managed tickets out of their configured categories casually.
Category changes do not migrate old tickets or their duplicate checks.

One ticket per requester **per queue** in its configured category is reused,
including closed tickets. Account and moderation requests are independent. A
legacy `Ticket for <id>` topic in the account destination also prevents duplicate
creation, but legacy tickets do not gain new lifecycle controls automatically.
Review outstanding legacy tickets before changing destinations.

The requester or queue staff can close a ticket.
There is no individual staff-assignment system. Closing atomically sets
closed metadata and explicit overwrites: the requester keeps read access but is
denied sending and thread creation. Staff retain access for follow-up notes.
Only current queue staff can reopen it. In administrator-only mode, TrackerBot
checks the user's current Discord Administrator permission. In role-based mode,
it checks membership in the ticket's configured staff roles. Discord administrators
still have their inherent manual powers. Lifecycle changes replace
channel overwrites only after verifying that the existing visibility matches the
configured audience. This check covers historical ticket destinations. An
already-open or already-closed action leaves the ticket unchanged.

Buttons on the opening message and `/ticket close` / `/ticket reopen` use the same
runtime checks. The slash commands recover lifecycle access if the opening notice
failed or was removed. They cannot operate on arbitrary text channels or legacy
unmanaged tickets. The requester needs application-command access to use this
fallback. Do not use generic `/channel archive` as a moderation-ticket close:
that command applies the broader configured admin audience instead of preserving
the queue's privacy. Retention, deletion, escalation policy and any removal of
requester read access are manual policy decisions, not new automation here.

Errors after a channel create/edit or panel send/edit are **unconfirmed outcomes**.
Inspect the actual channel/message before repeating; the application never starts
a second mutation call automatically. Discord SDK transport behavior is not an
exactly-once delivery guarantee. Failure to send an opening/confirmation message does not mean
creation failed. Logs contain diagnostic names/codes, not report descriptions or
SDK request bodies. No transcript export or external evidence storage is added.

Locks prevent overlapping creates for one requester/queue, overlapping lifecycle
actions per channel, and overlapping panel publications per channel in **one
process**. They are not distributed. Multiple bot instances require an approved
shared locking design first. Restrict panel-publishing permissions, monitor queue
capacity, and apply the server's existing moderation controls against abusive
account creation. There is no new server-wide ticket rate limiter.

## Required live smoke tests (staging, then approved production)

- Staging cutover: with a draft help desk, use the old ticket button before and
  during setup. Use a separate requester each time to verify ticket creation in
  the legacy category. Run `/support activate` when the checklist passes. Use
  the same button with a fresh requester and verify the privacy prompt and
  account-queue permissions. Temporarily remove a required bot permission and
  verify the old button cannot create a ticket in either category.
- Staging upgrade: use a copy of pre-activation settings with an existing help
  desk, no managed tickets, and a required bot permission removed. Verify the old
  button cannot create a legacy ticket, `/support check` reports the blocker, and
  `/tt help` works. Restore the permission, restart, and verify ticket creation
  stays paused until `/support activate` succeeds.
- Ordinary member: open the panel with no optional onboarding answers. All three
  product routes return the public help and bug links when the member can view
  the destination. Configured contact links are usable from the panel. An
  inaccessible product route does not return a channel link. No product selection
  creates a ticket or posts publicly. Use the intended member roles for this test.
- Account support: inspect the privacy notice; open once, then click again. One
  channel exists. Verify requester and bot access and check that unrelated ordinary
  members lack access. In separate role-based queues, verify only the assigned staff roles
  have a staff grant. In administrator-only mode, verify both ticket types use
  the shared category and have no staff role grants. Do not use real private
  evidence in smoke tests.
- Moderation: open while the account ticket exists. Verify a separate channel
  opens with the intended audience. If configured, confirm the independent
  contact is responsive and suitable for reports about ticket handlers. With only a primary contact, verify activation and ticket
  creation work, the alternative contact is absent, and the moderation privacy
  prompt explains that independent escalation is unavailable.
- Close as requester: history remains readable and sending/thread creation is
  denied. The requester cannot reopen. In role-based mode, verify queue staff
  can reopen, unrelated roles cannot, and an old button denies a user after the
  queue staff role is removed. In administrator-only mode, use a staging member
  with Administrator permission who is not the server owner. Reopen, close again,
  revoke that member’s Administrator permission, and verify the same member can
  no longer reopen using the existing button. Restore the test member’s access.
- Restart the bot: the existing panel, existing ticket buttons, duplicate detection
  and slash lifecycle commands still work without reposting. Remove a test opening
  message and verify the slash fallback in that same managed ticket.
- Use `/support panel message_id:<id>` to update without posting a second panel.
  Cancel one preview; let another expire; revoke publisher authority during a
  preview. None should publish. Invalid category or staff settings for the
  selected mode must pause ticket creation.
- Stop the bot: configured contact links in the panel still work. The dropdown
  cannot return new help or bug links until TrackerBot is online. Observe the bot's
  actual Discord connectivity through the hosting monitor. The separate web
  `/health` endpoint only proves the HTTP process is running, not Discord readiness.

Record the tested SHA, guild, role combinations, and outcomes in the PR/deployment
handoff. Automated mocks cannot prove real Discord permissions or connectivity.
Do not declare live production verification complete without this evidence.

## Rollback

Before activation, save the old ticket-entry message references and review
outstanding tickets. To retire the public entry points, remove their interactive
messages, including the old ticket button, and point members to permanent contact
links. Keep the help desk configured, including activation, destinations, links,
and queue staff roles, so existing tickets can still be managed. After activation, new ticket
requests fail closed until the required settings and permissions are restored.
If destinations change, refresh the panel with `/support panel message_id:<id>`
before directing members to it.
Before a binary rollback that restores legacy routing, verify the intended
`TICKET_CATEGORY_ID` and `TICKET_STAFF_ROLE_IDS` audience. If staff roles are
removed from the host settings, review notification-role assignments as well.
