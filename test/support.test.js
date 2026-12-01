import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { ChannelType, Collection, MessageFlags, OverwriteType, PermissionOverwrites, PermissionsBitField, PermissionFlagsBits as P } from "discord.js";
import { adminRoles, isSafeNotificationRole } from "../src/config/constants.js";
import { getSupportConfig, loadSupportContext, loadSupportTicket, migrateSupportActivations, parseTicketTopic, supportMenuId, ticketConfirmationId, ticketOverwrites, ticketTopic } from "../src/config/support.js";
import { handleSupportInteraction } from "../src/interactions/supportHandlers.js";
import { executeSupport, supportPanel } from "../src/commands/supportCommand.js";
import { registerInteractionHandler } from "../src/handlers/interactionHandler.js";
import { handleChatInputCommand } from "../src/interactions/slashHandlers.js";
import { initializeDestinations, isSupportActivationPending, isSupportActive, updateDestination } from "../src/config/destinations.js";

const ids = {
  guild: "100000000000000001", bot: "100000000000000002", member: "100000000000000003",
  tracker: "100000000000000004", scanner: "100000000000000005", monitor: "100000000000000006",
  account: "100000000000000007", moderation: "100000000000000008",
  accountRole: "100000000000000009", moderationRole: "100000000000000010",
  panel: "100000000000000011", ticket: "100000000000000012", message: "100000000000000013",
  admin: "100000000000000014", other: "100000000000000015", log: "100000000000000016"
};
const settings = {
  SUPPORT_ADMINISTRATORS_ONLY: "false",
  TRACKER_LOG_CHANNEL_ID: "",
  MEMBER_LOG_CHANNEL_ID: "",
  SUPPORT_TRACKER_CHANNEL_ID: ids.tracker, SUPPORT_SCANNER_CHANNEL_ID: ids.scanner, SUPPORT_MONITOR_CHANNEL_ID: ids.monitor,
  SUPPORT_ACCOUNT_CATEGORY_ID: ids.account, SUPPORT_ACCOUNT_STAFF_ROLE_IDS: ids.accountRole,
  SUPPORT_MODERATION_CATEGORY_ID: ids.moderation, SUPPORT_MODERATION_STAFF_ROLE_IDS: ids.moderationRole,
  SUPPORT_CONTACT_URL: "https://discord.com/users/100000000000000020",
  SUPPORT_ESCALATION_URL: "https://discord.com/users/100000000000000021"
};
let previous;
let settingsFile;
beforeEach(async t => {
  previous = Object.fromEntries(Object.keys(settings).map(key => [key, process.env[key]]));
  Object.assign(process.env, settings);
  adminRoles.add(ids.admin);
  t.mock.method(console, "warn", () => {});
  const dir = await mkdtemp(join(tmpdir(), "trackerbot-support-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  settingsFile = join(dir, "destinations.json");
  await initializeDestinations(settingsFile);
  await migrateSupportActivations([fixture().guild]);
});
afterEach(async () => {
  await initializeDestinations(null);
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  adminRoles.delete(ids.admin);
});

function fixture({ actor = ids.member, actorRoles = [], action = "menu", value = "tracker", type = "moderation", state = "open" } = {}) {
  const events = [];
  const replies = [];
  const publicMessages = [];
  const created = [];
  const edits = [];
  const guild = { id: ids.guild };
  const permissions = { has: () => true };
  const member = { id: actor, user: { username: "requester" }, permissions: { has: () => true },
    roles: { cache: new Collection(actorRoles.map(id => [id, { id, guild }])) } };
  const bot = { id: ids.bot, permissions };
  const channels = new Collection();
  const roles = new Collection([ids.accountRole, ids.moderationRole, ids.admin].map(id => [id, { id, name: "Staff", guild, managed: false }]));
  const channel = (id, type) => ({ id, type, guildId: ids.guild, permissionsFor: () => permissions });
  for (const key of ["tracker", "scanner", "monitor", "panel"]) channels.set(ids[key], channel(ids[key], ChannelType.GuildText));
  for (const key of ["account", "moderation"]) channels.set(ids[key], channel(ids[key], ChannelType.GuildCategory));
  const controls = [{ components: [{ customId: supportMenuId }] }];
  let existingMessage = { id: ids.message, author: bot, components: controls, edit: async payload => {
    events.push("panel-edit"); publicMessages.push(payload); return existingMessage;
  } };
  const panel = channels.get(ids.panel);
  panel.messages = { fetch: async options => {
    assert.deepEqual(options, { message: ids.message, force: true });
    return existingMessage;
  } };
  panel.send = async payload => { events.push("panel-send"); publicMessages.push(payload); return existingMessage; };
  const asOverwrites = entries => ({ cache: new Collection(entries.map(({ id, type, allow, deny }) =>
    [id, { id, type, allow: new PermissionsBitField(allow), deny: new PermissionsBitField(deny) }])) });
  const applyTicketChanges = payload => Object.assign(ticket, payload, {
    permissionOverwrites: asOverwrites(payload.permissionOverwrites)
  });
  const staffRole = type === "account" ? ids.accountRole : ids.moderationRole;
  const ticket = { ...channel(ids.ticket, ChannelType.GuildText), parentId: ids[type], topic: ticketTopic(type, ids.member, state),
    permissionOverwrites: asOverwrites(ticketOverwrites(ids.guild, ids.bot, { roleIds: [staffRole] }, ids.member, state)),
    edit: async payload => { events.push("ticket-edit"); edits.push(payload); return applyTicketChanges(payload); },
    send: async payload => { events.push("ticket-notice"); publicMessages.push(payload); }
  };
  if (["close", "reopen"].includes(action)) channels.set(ids.ticket, ticket);
  guild.channels = {
    cache: channels,
    fetch: async (id) => { events.push("channel-fetch"); return id ? channels.get(id) : channels; },
    create: async payload => {
      events.push("ticket-create"); created.push(payload);
      applyTicketChanges(payload);
      ticket.parentId = payload.parent;
      channels.set(ticket.id, ticket);
      return ticket;
    }
  };
  guild.roles = { cache: roles, fetch: async () => roles };
  guild.members = { me: bot, fetchMe: async options => {
    assert.deepEqual(options, { force: true });
    return bot;
  }, fetch: async () => { events.push("member-fetch"); return member; } };
  let subcommand = "panel";
  let messageId = null;
  let confirmation = "send";
  const interaction = {
    id: "preview-id", guildId: ids.guild, guild, user: { id: actor }, member,
    channelId: ["close", "reopen"].includes(action) ? ids.ticket : ids.panel,
    channel: panel, customId: action === "menu" ? supportMenuId : action === "legacy" ? "create_ticket" :
      ["close", "reopen"].includes(action) ? `support:${action}:v1` : ticketConfirmationId(value, getSupportConfig()),
    values: [value],
    inGuild: () => true, inCachedGuild: () => true,
    isStringSelectMenu: () => action === "menu", isButton: () => action !== "menu",
    isChatInputCommand: () => false,
    options: { getSubcommand: () => subcommand, getString: () => messageId },
    deferReply: async payload => { events.push("defer"); assert.equal(payload.flags, MessageFlags.Ephemeral); },
    editReply: async payload => {
      events.push("reply"); replies.push(payload);
      return { awaitMessageComponent: async options => {
        assert.equal(options.time, 60_000);
        const candidate = { user: { id: actor }, customId: `support_${confirmation === "cancel" ? "cancel" : "publish"}:preview-id`, deferUpdate: async () => {} };
        assert.equal(options.filter({ ...candidate, user: { id: ids.other } }), false);
        assert.equal(options.filter({ ...candidate, customId: "wrong" }), false);
        assert.equal(options.filter(candidate), true);
        return candidate;
      } };
    }
  };
  return { interaction, guild, channels, roles, member, ticket, panel, replies, events, created, edits, publicMessages,
    setSubcommand: value => { subcommand = value; }, setMessageId: value => { messageId = value; },
    setConfirmation: value => { confirmation = value; }, setExistingMessage: value => { existingMessage = value; }
  };
}
const last = f => f.replies.at(-1)?.content;

function addTrackerLog(fixture, entries) {
  fixture.channels.set(ids.log, {
    id: ids.log, guildId: ids.guild, type: ChannelType.GuildText,
    permissionOverwrites: { cache: new Collection([[ids.guild,
      { id: ids.guild, deny: new PermissionsBitField(P.ViewChannel) }]]) },
    permissionsFor: () => new PermissionsBitField([P.ViewChannel, P.SendMessages]),
    async send(payload) { entries.push(payload); }
  });
  return fixture;
}

test("the old button creates legacy tickets during setup and opens the private queue after activation", async () => {
  const legacyCategory = "100000000000000050";
  const draftFile = `${settingsFile}.draft`;
  for (const key of Object.keys(settings)) delete process.env[key];
  await initializeDestinations(draftFile);
  await migrateSupportActivations([]);
  await updateDestination(ids.guild, "tickets", legacyCategory, () => {});
  let handle;
  registerInteractionHandler({ on: (_event, callback) => { handle = callback; } });
  async function openLegacyTicket() {
    const entries = [];
    process.env.TRACKER_LOG_CHANNEL_ID = ids.log;
    const f = addTrackerLog(fixture({ action: "legacy" }), entries);
    f.channels.set(legacyCategory, { id: legacyCategory, type: ChannelType.GuildCategory });
    await handle(f.interaction);
    await handle(f.interaction);
    assert.equal(f.created.length, 1);
    assert.equal(f.created[0].parent, legacyCategory);
    assert.equal(f.created[0].topic, `Ticket for ${ids.member}`);
    assert.equal(entries.length, 1);
    assert.ok(entries[0].content.startsWith(`**Ticket opened** · <#${ids.ticket}> · Legacy ticket · by <@${ids.member}>`));
    assert.deepEqual(entries[0].allowedMentions, { parse: [], repliedUser: false });
  }
  await openLegacyTicket();
  process.env.SUPPORT_TRACKER_CHANNEL_ID = ids.tracker;
  await openLegacyTicket();

  const admin = fixture({ actorRoles: [ids.admin] });
  admin.setSubcommand("activate");
  await executeSupport(admin.interaction);
  assert.match(last(admin), /Activation unchanged/);
  assert.equal(isSupportActive(ids.guild), false);

  Object.assign(process.env, settings);
  await initializeDestinations(draftFile);
  await migrateSupportActivations([admin.guild]);
  await openLegacyTicket();

  admin.setSubcommand("check");
  await executeSupport(admin.interaction);
  assert.match(last(admin), /Ready to activate/);
  admin.setSubcommand("panel");
  await executeSupport(admin.interaction);
  assert.match(last(admin), /activate before publishing/);
  assert.equal(admin.publicMessages.length, 0);

  admin.setSubcommand("activate");
  await executeSupport(admin.interaction);
  assert.match(last(admin), /Help desk activated/);
  assert.equal(admin.publicMessages.length, 0);
  await initializeDestinations(draftFile);
  assert.equal(isSupportActive(ids.guild), true);
  assert.equal(isSupportActive(ids.other), false);
  await executeSupport(admin.interaction);
  assert.match(last(admin), /already active/);

  const member = fixture({ action: "legacy" });
  await handle(member.interaction);
  assert.match(last(member), new RegExp(ids.accountRole));
  assert.equal(member.created.length, 0);
  member.interaction.customId = member.replies.at(-1).components[0].toJSON().components[0].custom_id;
  await handle(member.interaction);
  assert.equal(member.created[0]?.parent, ids.account);
  assert.deepEqual(member.created[0]?.permissionOverwrites.map(role => role.id),
    [ids.guild, ids.member, ids.bot, ids.accountRole]);

  member.interaction.customId = "create_ticket";
  member.channels.get(ids.account).permissionsFor = () => ({ has: () => false });
  await handle(member.interaction);
  assert.match(last(member), /No ticket change was attempted/);
  assert.equal(member.created.length, 1);

  admin.channels.get(ids.account).permissionsFor = () => ({ has: () => false });
  await executeSupport(admin.interaction);
  assert.match(last(admin), /Manage Roles/);
  assert.match(last(admin), /Activation unchanged/);
  assert.equal(isSupportActive(ids.guild), true);
});

test("support check lists multiple blockers in one reply", async () => {
  const f = fixture({ actorRoles: [ids.admin] });
  f.setSubcommand("check");
  delete process.env.SUPPORT_TRACKER_CHANNEL_ID;
  delete process.env.SUPPORT_MODERATION_STAFF_ROLE_IDS;
  f.channels.get(ids.account).permissionsFor = () => ({ has: () => false });
  await executeSupport(f.interaction);
  assert.match(last(f), /SUPPORT_TRACKER_CHANNEL_ID/);
  assert.match(last(f), /SUPPORT_MODERATION_STAFF_ROLE_IDS/);
  assert.match(last(f), /SUPPORT_ACCOUNT_CATEGORY_ID/);
});

test("support setup requires Manage Roles on the bot's server role", async () => {
  const f = fixture();
  f.guild.members.me.permissions = { has: permission => permission !== P.ManageRoles };
  await assert.rejects(loadSupportContext(f.guild), /Give TrackerBot Manage Roles through its server role/);
});

test("a primary contact alone supports activation and a single contact link", async () => {
  const f = fixture({ actorRoles: [ids.admin] });
  await initializeDestinations(`${settingsFile}.primary-only`);
  await migrateSupportActivations([]);
  delete process.env.SUPPORT_ESCALATION_URL;
  f.setSubcommand("activate");
  await executeSupport(f.interaction);
  assert.match(last(f), /Help desk activated/);
  assert.equal(isSupportActive(ids.guild), true);

  const panel = supportPanel(getSupportConfig(ids.guild));
  assert.deepEqual(panel.embeds[0].toJSON().fields, [{ name: "Private contact", value: `<${settings.SUPPORT_CONTACT_URL}>` }]);
  assert.doesNotMatch(panel.embeds[0].toJSON().description, /Independent escalation/);
});

for (const value of ["account", "moderation"]) {
  test(`${value} tickets show safe reporting guidance when escalation is absent`, async () => {
    delete process.env.SUPPORT_ESCALATION_URL;
    const menu = fixture({ value });
    await handleSupportInteraction(menu.interaction);
    assert.match(last(menu), /Discord administrators/);
    if (value === "moderation") {
      assert.match(last(menu), /Independent escalation is unavailable/);
      assert.match(last(menu), /Keep concerns about anyone with ticket access out of this ticket/);
    } else {
      assert.doesNotMatch(last(menu), /Independent escalation/);
    }
    assert.equal(menu.replies.at(-1).components[0].toJSON().components.length, 1);

    const request = fixture({ action: "open", value });
    await handleSupportInteraction(request.interaction);
    assert.equal(request.created.length, 1);
    const notice = request.publicMessages[0].embeds[0].toJSON().description;
    assert.match(notice, /Independent escalation is unavailable/);
    assert.doesNotMatch(notice, /undefined|Alternative private contact:/);
  });
}

test("clearing an escalation contact invalidates previously issued ticket confirmations", async () => {
  const request = fixture({ action: "open", value: "moderation" });
  delete process.env.SUPPORT_ESCALATION_URL;
  await handleSupportInteraction(request.interaction);
  assert.equal(request.created.length, 0);
  assert.match(last(request), /ticket audience or destination changed/);
});

test("activation rechecks both administrator permissions and the configured role before saving", async () => {
  const f = fixture({ actorRoles: [ids.admin] });
  await initializeDestinations(`${settingsFile}.draft`);
  await migrateSupportActivations([]);
  f.setSubcommand("activate");
  f.guild.roles.fetch = async () => {
    f.member.permissions.has = () => false;
    return f.roles;
  };
  await executeSupport(f.interaction);
  assert.match(last(f), /requires Discord Administrator/);
  assert.equal(isSupportActive(ids.guild), false);

  f.member.permissions.has = () => true;
  f.guild.roles.fetch = async () => {
    f.member.roles.cache.clear();
    return f.roles;
  };
  await executeSupport(f.interaction);
  assert.match(last(f), /requires a configured TrackerBot admin role/);
  assert.equal(isSupportActive(ids.guild), false);
});

test("upgrade only preserves complete settings for their server or a recognized managed ticket", async () => {
  const existing = fixture().guild;
  const partial = fixture({ action: "close" });
  const unrelated = { ...existing, id: ids.other, channels: { cache: new Collection() } };
  await initializeDestinations(`${settingsFile}.host`);
  await migrateSupportActivations([existing, unrelated]);
  assert.equal(isSupportActive(ids.guild), true);
  assert.equal(isSupportActive(ids.other), false);

  await initializeDestinations(`${settingsFile}.partial`);
  delete process.env.SUPPORT_TRACKER_CHANNEL_ID;
  await migrateSupportActivations([partial.guild]);
  assert.equal(isSupportActive(ids.guild), true);

  await initializeDestinations(`${settingsFile}.new`);
  await migrateSupportActivations([existing]);
  assert.equal(isSupportActive(ids.guild), false);
});

test("upgrade pauses existing help-desk routing when configuration is invalid and no managed ticket remains", async () => {
  const f = fixture();
  await initializeDestinations(`${settingsFile}.invalid`);
  process.env.SUPPORT_CONTACT_URL = "http://example.com";
  await migrateSupportActivations([f.guild]);
  assert.equal(isSupportActive(ids.guild), false, "invalid link must block automatic activation");

  const legacy = fixture({ action: "legacy" });
  assert.equal(await handleSupportInteraction(legacy.interaction), true, "the old button must not fall through to legacy ticket creation");
  assert.match(last(legacy), /ticket creation is paused/i);
});

test("upgrade persists a hold on ticket creation after permission loss until staff activate", async () => {
  const f = fixture({ action: "legacy", actorRoles: [ids.admin] });
  const file = `${settingsFile}.no-permissions`;
  const category = f.channels.get(ids.account);
  const permissionsFor = category.permissionsFor;
  category.permissionsFor = () => ({ has: () => false });
  await initializeDestinations(file);
  await migrateSupportActivations([f.guild]);
  assert.equal(isSupportActive(ids.guild), false, "missing permissions must block automatic activation");

  await initializeDestinations(file);
  category.permissionsFor = permissionsFor;
  await migrateSupportActivations([f.guild]);
  let dispatch;
  registerInteractionHandler({ on: (_event, callback) => { dispatch = callback; } });
  const legacyCategory = "100000000000000050";
  await updateDestination(ids.guild, "tickets", legacyCategory, () => {});
  f.channels.set(legacyCategory, { id: legacyCategory, type: ChannelType.GuildCategory });
  await dispatch(f.interaction);
  assert.equal(f.created.length, 0);
  assert.match(last(f), /ticket creation is paused/i);

  f.setSubcommand("check");
  await executeSupport(f.interaction);
  assert.match(last(f), /activate/i);
  assert.match(last(f), /paused/i);
  f.setSubcommand("activate");
  await executeSupport(f.interaction);
  assert.equal(isSupportActive(ids.guild), true);
  await dispatch(f.interaction);
  assert.match(last(f), new RegExp(ids.accountRole));
});

test("upgrade retries unassessed servers without falling back to legacy routing", async () => {
  const f = fixture();
  const file = `${settingsFile}.unavailable`;
  const fetchBot = f.guild.members.fetchMe;
  f.guild.available = false;
  f.guild.members.me = null;
  await initializeDestinations(file);
  await migrateSupportActivations([f.guild]);
  assert.equal(isSupportActivationPending(ids.guild), true);

  await initializeDestinations(file);
  assert.equal(isSupportActivationPending(ids.guild), true);
  const legacy = fixture({ action: "legacy" });
  legacy.interaction.isRepliable = () => true;
  legacy.interaction.reply = async payload => legacy.replies.push(payload);
  let dispatch;
  registerInteractionHandler({ on: (_event, callback) => { dispatch = callback; } });
  await dispatch(legacy.interaction);
  assert.match(last(legacy), /ticket creation is paused/i);
  assert.equal(legacy.created.length, 0);
  f.guild.available = true;
  f.guild.members.fetchMe = async () => { throw new Error("temporarily unavailable"); };
  await migrateSupportActivations([f.guild]);
  assert.equal(isSupportActivationPending(ids.guild), true);

  f.guild.members.fetchMe = fetchBot;
  await migrateSupportActivations([f.guild]);
  assert.equal(isSupportActive(ids.guild), true);
  assert.equal(isSupportActivationPending(ids.guild), false);
});

test("a draft help desk rejects both its menu and old confirmation buttons", async () => {
  const interactions = [fixture({ value: "account" }), fixture({ action: "open", value: "account" })];
  await initializeDestinations(`${settingsFile}.draft`);
  await migrateSupportActivations([]);
  for (const f of interactions) {
    assert.equal(await handleSupportInteraction(f.interaction), true);
    assert.match(last(f), /awaiting staff activation/);
    assert.equal(f.created.length, 0);
  }
});

test("Discord interactions receive a private retry response while settings are starting", async () => {
  const f = fixture({ value: "account" });
  f.interaction.isRepliable = () => true;
  f.interaction.reply = async payload => f.replies.push(payload);
  let handle;
  let ready = false;
  registerInteractionHandler({ on: (_event, callback) => { handle = callback; } }, () => ready);
  await handle(f.interaction);
  assert.match(last(f), /starting/);
  assert.equal(f.replies.at(-1).flags, MessageFlags.Ephemeral);
  assert.deepEqual(f.events, []);
  ready = true;
  await handle(f.interaction);
  assert.match(last(f), new RegExp(ids.accountRole));
});

for (const value of ["tracker", "scanner", "monitor"]) {
  test(`${value} routes privately to the configured channel without creating a ticket`, async () => {
    const f = fixture({ value });
    assert.equal(await handleSupportInteraction(f.interaction), true);
    assert.match(last(f), new RegExp(ids[value]));
    assert.match(last(f), /Keep passwords, API tokens, and private account details out of public channels/);
    assert.equal(f.created.length, 0);
    assert.equal(f.publicMessages.length, 0);
    assert.equal(f.events[0], "defer");
    assert.equal(f.replies[0].components[0].toJSON().components[0].url, `https://discord.com/channels/${ids.guild}/${ids[value]}`);
    assert.deepEqual(f.replies[0].allowedMentions, { parse: [], repliedUser: false });
  });
}

test("routing checks current member visibility and never leaks an inaccessible channel link", async () => {
  const f = fixture();
  f.channels.get(ids.tracker).permissionsFor = who => ({ has: () => who.id !== ids.member });
  await handleSupportInteraction(f.interaction);
  assert.match(last(f), /cannot view/);
  assert.doesNotMatch(last(f), new RegExp(ids.tracker));
  assert.equal(f.created.length, 0);
});

for (const value of ["account", "moderation"]) {
  test(`${value} selection discloses actual staff access before requiring a separate open action`, async () => {
    const f = fixture({ value });
    await handleSupportInteraction(f.interaction);
    assert.match(last(f), new RegExp(ids[`${value}Role`]));
    assert.match(last(f), /Discord administrators/);
    assert.equal(f.created.length, 0);
    const buttons = f.replies[0].components[0].toJSON().components;
    assert.equal(buttons[0].custom_id, ticketConfirmationId(value, getSupportConfig()));
    assert.equal(buttons[1].url, settings.SUPPORT_ESCALATION_URL);
  });
  test(`${value} ticket has explicit isolated staff access and durable metadata`, async () => {
    const f = fixture({ action: "open", value });
    await handleSupportInteraction(f.interaction);
    assert.equal(f.created.length, 1);
    const created = f.created[0];
    assert.equal(created.parent, ids[value]);
    assert.equal(created.topic, ticketTopic(value, ids.member, "open"));
    assert.equal(created.name, `${value}-ticket`, "names contain no usernames or report details");
    assert.deepEqual(created.permissionOverwrites.map(item => item.id), [ids.guild, ids.member, ids.bot, ids[`${value}Role`]]);
    assert.deepEqual(created.permissionOverwrites[0].deny, [P.ViewChannel]);
    assert.equal(created.permissionOverwrites.some(item => item.id === ids[value === "account" ? "moderationRole" : "accountRole"]), false);
    // Discord rejects an explicit Manage Roles overwrite from a non-admin bot.
    assert.deepEqual(created.permissionOverwrites[2].allow,
      [P.ViewChannel, P.SendMessages, P.ReadMessageHistory, P.AttachFiles, P.EmbedLinks, P.ManageChannels]);
    assert.equal(created.permissionOverwrites[3].allow.includes(P.ManageChannels), false);
    assert.equal(created.permissionOverwrites[1].allow.includes(P.AttachFiles), true);
    const [notice] = f.publicMessages;
    assert.equal(notice.components[0].toJSON().components.length, 2);
    assert.ok(notice.embeds[0].toJSON().description.includes(`Opened by <@${ids.member}>.`));
    assert.deepEqual(notice.allowedMentions, { parse: [], repliedUser: false });
    assert.match(last(f), /ready/);
  });
}

for (const value of ["unknown", "__proto__", "constructor"]) {
  test(`unrecognized menu value fails safely: ${value}`, async () => {
    const f = fixture({ value });
    await handleSupportInteraction(f.interaction);
    assert.match(last(f), /Unknown help option/);
    assert.equal(f.created.length, 0);
  });
}

test("ticket activity logs successful mutations without ticket contents or notification pings", async () => {
  process.env.TRACKER_LOG_CHANNEL_ID = ids.log;
  const entries = [];
  const fixtureWithLog = options => addTrackerLog(fixture(options), entries);
  const f = fixtureWithLog({ action: "open", value: "account" });
  await handleSupportInteraction(f.interaction);
  await handleSupportInteraction(f.interaction);
  const close = fixtureWithLog({ action: "close" });
  await handleSupportInteraction(close.interaction);
  const reopen = fixtureWithLog({ action: "reopen", state: "closed", actor: ids.other, actorRoles: [ids.moderationRole] });
  await handleSupportInteraction(reopen.interaction);
  assert.equal(entries.length, 3);
  for (const [entry, action, actor] of entries.map((entry, index) => [entry,
    ["opened", "closed", "reopened"][index], index === 2 ? ids.other : ids.member])) {
    assert.ok(entry.content.startsWith(`**Ticket ${action}** · <#${ids.ticket}>`));
    assert.ok(entry.content.includes(`by <@${actor}>`));
    assert.deepEqual(entry.allowedMentions, { parse: [], repliedUser: false });
    assert.equal(entry.embeds, undefined);
  }
});

test("legacy create_ticket uses the privacy disclosure when new support is configured", async () => {
  const f = fixture({ action: "legacy" });
  await handleSupportInteraction(f.interaction);
  assert.match(last(f), /^TarkovTracker\.org account \/ lost progress/);
  assert.equal(f.created.length, 0);
  delete process.env.SUPPORT_ACCOUNT_CATEGORY_ID;
  await handleSupportInteraction(f.interaction);
  assert.match(last(f), /No ticket change was attempted/, "partial configuration must not fall back to legacy staff access");
  for (const key of Object.keys(settings)) delete process.env[key];
  assert.equal(await handleSupportInteraction(f.interaction), true, "activated deployments never fall back to legacy staff access");
  assert.match(last(f), /No ticket change was attempted/);
});

test("duplicate detection uses fetched channels and recognizes legacy account tickets", async () => {
  for (const topic of [ticketTopic("account", ids.member, "open"), ticketTopic("account", ids.member, "closed"), `Ticket for ${ids.member}`]) {
    const f = fixture({ action: "open", value: "account" });
    f.channels.set(ids.ticket, { ...f.ticket, parentId: ids.account, topic });
    await handleSupportInteraction(f.interaction);
    assert.equal(f.created.length, 0);
    assert.match(last(f), /already have a ticket/);
  }
});

test("an old privacy confirmation cannot open a ticket for a changed staff audience", async () => {
  const f = fixture({ action: "open", value: "account" });
  process.env.SUPPORT_ACCOUNT_STAFF_ROLE_IDS = ids.admin;
  await handleSupportInteraction(f.interaction);
  assert.equal(f.created.length, 0);
  assert.match(last(f), /audience or destination changed/);
});

test("account tickets do not block independent moderation reports", async () => {
  const f = fixture({ action: "open", value: "moderation" });
  f.channels.set(ids.other, { parentId: ids.account, topic: ticketTopic("account", ids.member, "open") });
  await handleSupportInteraction(f.interaction);
  assert.equal(f.created.length, 1);
});

test("same-member overlapping opens never create two tickets and a later click finds the existing one", async () => {
  const f = fixture({ action: "open", value: "moderation" });
  const other = { ...f.interaction, editReply: async payload => f.replies.push(payload) };
  await Promise.all([handleSupportInteraction(f.interaction), handleSupportInteraction(other)]);
  assert.equal(f.created.length, 1);
  await handleSupportInteraction(other);
  assert.equal(f.created.length, 1);
  assert.match(last(f), /already have/);
});

test("failed opening notices do not report the created ticket as failed", async () => {
  const f = fixture({ action: "open", value: "account" });
  f.ticket.send = async () => { throw new Error("notice failed"); };
  await handleSupportInteraction(f.interaction);
  assert.equal(f.created.length, 1);
  assert.match(last(f), /ready/);
});

test("uncertain create does not retry and releases the process lock", async () => {
  const f = fixture({ action: "open", value: "account" });
  const create = f.guild.channels.create;
  let attempts = 0;
  f.guild.channels.create = async () => { attempts++; throw new Error("response lost"); };
  await handleSupportInteraction(f.interaction);
  assert.equal(attempts, 1);
  assert.match(last(f), /may already have applied/);
  f.guild.channels.create = create;
  await handleSupportInteraction(f.interaction);
  assert.equal(f.created.length, 1);
});

test("missing support destination diagnostics include the full Discord command and host fallback", () => {
  delete process.env.SUPPORT_TRACKER_CHANNEL_ID;
  assert.throws(() => getSupportConfig(ids.guild), /\/config edit setting:support-tracker action:set channel:<channel-or-category>.*SUPPORT_TRACKER_CHANNEL_ID/);
});

test("a help desk without contact URLs omits contact fields", () => {
  delete process.env.SUPPORT_CONTACT_URL;
  delete process.env.SUPPORT_ESCALATION_URL;
  const panel = supportPanel(getSupportConfig(ids.guild));
  assert.equal(panel.embeds[0].toJSON().fields, undefined);
  assert.doesNotMatch(panel.embeds[0].data.description, /Independent escalation/);
  for (const value of ["", "  "]) {
    process.env.SUPPORT_CONTACT_URL = value;
    process.env.SUPPORT_ESCALATION_URL = value;
    assert.equal(supportPanel(getSupportConfig(ids.guild)).embeds[0].toJSON().fields, undefined);
  }
});

test("administrator-only support uses one category with no staff role overwrite", async () => {
  process.env.SUPPORT_ADMINISTRATORS_ONLY = "true";
  process.env.SUPPORT_MODERATION_CATEGORY_ID = ids.account;
  delete process.env.SUPPORT_ACCOUNT_STAFF_ROLE_IDS;
  delete process.env.SUPPORT_MODERATION_STAFF_ROLE_IDS;
  const f = fixture({ value: "account" });
  await handleSupportInteraction(f.interaction);
  assert.match(last(f), /you, TrackerBot, and Discord administrators/);
  assert.doesNotMatch(last(f), /<@&/);
  const open = fixture({ action: "open", value: "account" });
  await handleSupportInteraction(open.interaction);
  assert.deepEqual(open.created[0]?.permissionOverwrites.map(overwrite => overwrite.id), [ids.guild, ids.member, ids.bot]);
  process.env.SUPPORT_MODERATION_CATEGORY_ID = ids.moderation;
  assert.throws(() => getSupportConfig(ids.guild), /one shared ticket category/);
});

test("administrator-only support uses live Discord permissions instead of roles", async () => {
  const f = fixture({ action: "reopen", type: "account", state: "closed", actor: ids.other, actorRoles: [ids.admin] });
  process.env.SUPPORT_ADMINISTRATORS_ONLY = "true";
  process.env.SUPPORT_MODERATION_CATEGORY_ID = ids.account;
  delete process.env.SUPPORT_ACCOUNT_STAFF_ROLE_IDS;
  delete process.env.SUPPORT_MODERATION_STAFF_ROLE_IDS;
  f.ticket.permissionOverwrites.cache.delete(ids.accountRole);
  const currentMember = { ...f.member, permissions: { has: () => false } };
  f.guild.members.fetch = async () => currentMember;
  await handleSupportInteraction(f.interaction);
  assert.match(last(f), /Only Discord administrators/);
  assert.equal(f.edits.length, 0);
  f.interaction.member.permissions.has = () => false;
  currentMember.roles = { cache: new Collection() };
  currentMember.permissions.has = permission => permission === P.Administrator;
  await handleSupportInteraction(f.interaction);
  assert.match(last(f), /Ticket open/);

  const admin = fixture();
  await executeSupport(admin.interaction);
  assert.equal(admin.publicMessages.length, 1);
  const roleOnly = fixture({ actorRoles: [ids.admin] });
  roleOnly.member.permissions.has = () => false;
  await executeSupport(roleOnly.interaction);
  assert.equal(roleOnly.publicMessages.length, 0);
  assert.match(last(roleOnly), /Discord Administrator/);
});

test("both private help options can use one category and the same admin role", async () => {
  process.env.SUPPORT_MODERATION_CATEGORY_ID = ids.account;
  process.env.SUPPORT_ACCOUNT_STAFF_ROLE_IDS = ids.admin;
  process.env.SUPPORT_MODERATION_STAFF_ROLE_IDS = ids.admin;
  for (const value of ["account", "moderation"]) {
    const f = fixture({ action: "open", value });
    await handleSupportInteraction(f.interaction);
    assert.equal(f.created[0]?.parent, ids.account);
    assert.equal(f.created[0]?.topic, ticketTopic(value, ids.member, "open"));
    const staff = f.created[0].permissionOverwrites.filter(overwrite => overwrite.type === OverwriteType.Role && overwrite.id !== ids.guild);
    assert.deepEqual(staff.map(overwrite => overwrite.id), [ids.admin]);
  }
});

test("shared routing cannot broaden access to an existing ticket on close or reopen", async () => {
  const f = fixture({ action: "close", actor: ids.other, actorRoles: [ids.admin], type: "account" });
  process.env.SUPPORT_MODERATION_CATEGORY_ID = ids.account;
  process.env.SUPPORT_ACCOUNT_STAFF_ROLE_IDS = ids.admin;
  process.env.SUPPORT_MODERATION_STAFF_ROLE_IDS = ids.admin;
  const view = { has: permission => permission === P.ViewChannel };
  const empty = { has: () => false };
  const staff = role => [role, { id: role, type: OverwriteType.Role, allow: view, deny: empty }];
  f.ticket.permissionOverwrites = { cache: new Collection([
    [ids.guild, { id: ids.guild, type: OverwriteType.Role, allow: empty, deny: view }],
    ...[ids.bot, ids.member].map(id => [id, { id, type: OverwriteType.Member, allow: view, deny: empty }]),
    staff(ids.accountRole)
  ]) };
  await assert.rejects(loadSupportTicket(f.guild, f.ticket.id), /Existing ticket visibility differs/);
  await handleSupportInteraction(f.interaction);
  assert.equal(f.edits.length, 0);
  assert.match(last(f), /No ticket change was attempted/);
  f.ticket.permissionOverwrites.cache.delete(ids.accountRole);
  f.ticket.permissionOverwrites.cache.set(...staff(ids.admin));
  f.ticket.permissionOverwrites.cache.set(ids.other, { id: ids.other, type: OverwriteType.Member, allow: empty, deny: view });
  await assert.rejects(loadSupportTicket(f.guild, f.ticket.id), /Existing ticket visibility differs/);
  await handleSupportInteraction(f.interaction);
  assert.equal(f.edits.length, 0);
  f.ticket.permissionOverwrites.cache.delete(ids.other);
  await handleSupportInteraction(f.interaction);
  assert.equal(f.edits[0]?.topic, ticketTopic("account", ids.member, "closed"));
});

test("existing tickets remain manageable after the configured category moves", async t => {
  const dir = await mkdtemp(join(tmpdir(), "trackerbot-support-destinations-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await initializeDestinations(join(dir, "destinations.json"));
  const f = fixture({ action: "close" });
  const newCategory = "100000000000000099";
  f.channels.set(newCategory, { ...f.channels.get(ids.moderation), id: newCategory });
  try {
    await updateDestination(ids.guild, "support-moderation", newCategory,
      () => ({ categoryId: ids.moderation, ticketIds: [f.ticket.id] }));
    assert.equal((await loadSupportContext(f.guild)).config.tickets.moderation.categoryId, newCategory);
    assert.equal(f.ticket.parentId, ids.moderation);
    process.env.SUPPORT_MODERATION_STAFF_ROLE_IDS = ids.admin;
    await assert.rejects(loadSupportTicket(f.guild, f.ticket.id), /Existing ticket visibility differs/);
    await handleSupportInteraction(f.interaction);
    assert.equal(f.edits.length, 0);
    assert.match(last(f), /No ticket change was attempted/);
    process.env.SUPPORT_MODERATION_STAFF_ROLE_IDS = ids.moderationRole;
    await handleSupportInteraction(f.interaction);
    assert.equal(f.edits[0].topic, ticketTopic("moderation", ids.member, "closed"));
    const spoofed = { ...f.ticket, id: "100000000000000098", topic: ticketTopic("moderation", ids.member, "open") };
    f.channels.set(spoofed.id, spoofed);
    f.interaction.channelId = spoofed.id;
    await handleSupportInteraction(f.interaction);
    assert.match(last(f), /not a managed support ticket/);
    assert.equal(f.edits.length, 1);
  } finally {
    await initializeDestinations(null);
  }
});

test("a category move waits for an in-flight ticket creation and keeps the created ticket manageable", async t => {
  const dir = await mkdtemp(join(tmpdir(), "trackerbot-ticket-move-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await initializeDestinations(join(dir, "destinations.json"));
  const f = fixture({ action: "open", value: "moderation" });
  await migrateSupportActivations([f.guild]);
  const newCategory = "100000000000000099";
  f.channels.set(newCategory, { ...f.channels.get(ids.moderation), id: newCategory });
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const create = f.guild.channels.create;
  f.guild.channels.create = async payload => {
    started.resolve();
    await release.promise;
    return create(payload);
  };
  const opening = handleSupportInteraction(f.interaction);
  let moving;
  try {
    await Promise.race([started.promise, opening.then(() => assert.fail(last(f) ?? "Ticket creation did not start"))]);
    let capturedBeforeCreation = false;
    moving = updateDestination(ids.guild, "support-moderation", newCategory, () => {
      const ticketIds = [...f.channels.values()].filter(channel =>
        channel.type === ChannelType.GuildText && channel.parentId === ids.moderation).map(channel => channel.id);
      capturedBeforeCreation = !ticketIds.length;
      return { categoryId: ids.moderation, ticketIds };
    });
    await nextTurn();
    release.resolve();
    await Promise.all([opening, moving]);
    assert.equal(capturedBeforeCreation, false);
    assert.equal(f.created[0].parent, ids.moderation);
    assert.equal((await loadSupportContext(f.guild)).config.tickets.moderation.categoryId, newCategory);
    f.interaction.customId = "support:close:v1";
    f.interaction.channelId = f.ticket.id;
    await handleSupportInteraction(f.interaction);
    assert.equal(f.edits[0].topic, ticketTopic("moderation", ids.member, "closed"));
  } finally {
    release.resolve();
    await Promise.allSettled([opening, moving]);
    await initializeDestinations(null);
  }
});

test("ticket close keeps the category and channel lookup in the same destination read", async t => {
  const dir = await mkdtemp(join(tmpdir(), "trackerbot-ticket-close-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await initializeDestinations(join(dir, "destinations.json"));
  const f = fixture({ action: "close", actor: ids.other, actorRoles: [ids.moderationRole] });
  const newCategory = "100000000000000099";
  f.channels.set(newCategory, { ...f.channels.get(ids.moderation), id: newCategory });
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const fetch = f.guild.channels.fetch;
  f.guild.channels.fetch = async id => {
    if (id === f.ticket.id) {
      started.resolve();
      await release.promise;
    }
    return fetch(id);
  };
  const closing = handleSupportInteraction(f.interaction);
  let moving;
  try {
    await Promise.race([started.promise, closing.then(() => assert.fail(last(f) ?? "Ticket lookup did not start"))]);
    let movingStarted = false;
    moving = updateDestination(ids.guild, "support-moderation", newCategory, () => {
      movingStarted = true;
      f.ticket.parentId = newCategory;
    });
    await nextTurn();
    assert.equal(movingStarted, false);
    release.resolve();
    await Promise.all([closing, moving]);
    assert.equal(f.edits[0].topic, ticketTopic("moderation", ids.member, "closed"));
  } finally {
    release.resolve();
    await Promise.allSettled([closing, moving]);
    await initializeDestinations(null);
  }
});

test("recorded tickets remain actionable after the active category and public routes are cleared", async t => {
  const dir = await mkdtemp(join(tmpdir(), "trackerbot-ticket-reset-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await initializeDestinations(join(dir, "destinations.json"));
  try {
    const f = fixture({ action: "close", actor: ids.other, actorRoles: [ids.moderationRole] });
    delete process.env.SUPPORT_MODERATION_CATEGORY_ID;
    delete process.env.SUPPORT_TRACKER_CHANNEL_ID;
    await updateDestination(ids.guild, "support-moderation", null,
      () => ({ categoryId: ids.moderation, ticketIds: [ids.ticket] }));
    await handleSupportInteraction(f.interaction);
    assert.equal(f.edits[0]?.topic, ticketTopic("moderation", ids.member, "closed"));
    f.interaction.customId = "support:reopen:v1";
    await handleSupportInteraction(f.interaction);
    assert.equal(f.edits[1].topic, ticketTopic("moderation", ids.member, "open"));
    assert.throws(() => getSupportConfig(ids.guild), /support destination/);
  } finally {
    await initializeDestinations(null);
  }
});

test("legacy account topics remain ineligible for managed ticket actions", async () => {
  const f = fixture({ action: "close", type: "account" });
  f.ticket.topic = `Ticket for ${ids.member}`;
  await handleSupportInteraction(f.interaction);
  assert.match(last(f), /not a managed support ticket/);
  assert.equal(f.edits.length, 0);
});

for (const action of ["close", "reopen"]) {
  test(`assigned moderation staff can ${action} using freshly fetched metadata and permissions`, async () => {
    const f = fixture({ action, actor: ids.other, actorRoles: [ids.moderationRole], state: action === "close" ? "open" : "closed" });
    await handleSupportInteraction(f.interaction);
    const state = action === "close" ? "closed" : "open";
    assert.equal(f.edits.length, 1);
    assert.equal(f.edits[0].topic, ticketTopic("moderation", ids.member, state));
    assert.deepEqual(f.edits[0].permissionOverwrites.map(item => item.id), [ids.guild, ids.member, ids.bot, ids.moderationRole]);
    assert.equal(f.edits[0].permissionOverwrites[2].allow.includes(P.ManageRoles), false);
    const owner = f.edits[0].permissionOverwrites[1];
    assert.equal(owner.allow.includes(P.SendMessages), state === "open");
    assert.equal(owner.deny.includes(P.SendMessages), state === "closed");
    assert.equal(owner.deny.includes(P.CreatePublicThreads), state === "closed");
    assert.equal(owner.deny.includes(P.CreatePrivateThreads), state === "closed");
    assert.equal(owner.allow.includes(P.ViewChannel), true);
    assert.match(last(f), /History retained/);
  });
  for (const actorRoles of [[], [ids.accountRole], [ids.admin]]) {
    test(`unassigned staff cannot ${action} a moderation ticket: ${actorRoles}`, async () => {
      const f = fixture({ action, actor: ids.other, actorRoles, state: action === "close" ? "open" : "closed" });
      await handleSupportInteraction(f.interaction);
      assert.equal(f.edits.length, 0);
      assert.match(last(f), /Only this ticket's staff/);
    });
  }
}

test("requester can close but cannot reopen a closed ticket", async () => {
  const f = fixture({ action: "close" });
  await handleSupportInteraction(f.interaction);
  assert.equal(f.edits.length, 1);
  f.interaction.customId = "support:reopen:v1";
  await handleSupportInteraction(f.interaction);
  assert.equal(f.edits.length, 1);
  assert.match(last(f), /Only this ticket's staff/);
});

test("close is idempotent and same-channel operations are serialized", async () => {
  const f = fixture({ action: "close" });
  await Promise.all([handleSupportInteraction(f.interaction), handleSupportInteraction(f.interaction)]);
  assert.equal(f.edits.length, 1);
  await handleSupportInteraction(f.interaction);
  assert.equal(f.edits.length, 1);
  assert.match(last(f), /already closed/);
});

for (const mutate of [f => { f.ticket.topic = "Ticket for someone"; }, f => { f.ticket.parentId = ids.account; }, f => { f.ticket.type = ChannelType.GuildVoice; }]) {
  test("lifecycle refuses unmanaged, moved, or non-text channels", async () => {
    const f = fixture({ action: "close" }); mutate(f);
    await handleSupportInteraction(f.interaction);
    assert.equal(f.edits.length, 0);
    assert.match(last(f), /not a managed/);
  });
}

test("lifecycle refuses missing permissions and never claims an uncertain edit succeeded", async () => {
  const f = fixture({ action: "close" });
  f.ticket.permissionsFor = () => ({ has: () => false });
  await handleSupportInteraction(f.interaction);
  assert.equal(f.edits.length, 0);
  assert.match(last(f), /No ticket change was attempted/);
  f.ticket.permissionsFor = () => ({ has: () => true });
  f.ticket.edit = async () => { throw new Error("response lost"); };
  await handleSupportInteraction(f.interaction);
  assert.match(last(f), /may already have applied/);
});

test("durable ticket topic parsing is strict and contains no report content", () => {
  assert.deepEqual(parseTicketTopic(ticketTopic("account", ids.member, "closed")), { type: "account", ownerId: ids.member, state: "closed" });
  for (const value of [null, "", `trackerbot:ticket:v1:admin:${ids.member}:open`, `${ticketTopic("account", ids.member, "open")} extra`]) {
    assert.equal(parseTicketTopic(value), null);
  }
});

for (const [name, value] of [
  ["SUPPORT_TRACKER_CHANNEL_ID", ""], ["SUPPORT_ACCOUNT_CATEGORY_ID", "bad"],
  ["SUPPORT_MODERATION_CATEGORY_ID", ids.account], ["SUPPORT_MODERATION_STAFF_ROLE_IDS", ids.accountRole],
  ["SUPPORT_ACCOUNT_STAFF_ROLE_IDS", `${ids.accountRole},,`], ["SUPPORT_ACCOUNT_STAFF_ROLE_IDS", ""],
  ["SUPPORT_CONTACT_URL", "http://example.com"], ["SUPPORT_ESCALATION_URL", "https://secret@example.com"],
  ["SUPPORT_CONTACT_URL", `https://example.com/${"a".repeat(513)}`]
]) {
  test(`invalid support configuration fails closed: ${name} ${value.slice(0, 40)}`, async () => {
    const f = fixture({ action: "open", value: "account" });
    process.env[name] = value;
    assert.throws(getSupportConfig);
    await handleSupportInteraction(f.interaction);
    assert.equal(f.created.length, 0);
    assert.match(last(f), /No ticket change was attempted/);
  });
}

for (const mutate of [
  f => f.roles.delete(ids.moderationRole),
  f => { f.roles.get(ids.moderationRole).managed = true; },
  f => { process.env.SUPPORT_MODERATION_STAFF_ROLE_IDS = ids.guild; f.roles.set(ids.guild, { id: ids.guild, guild: f.guild }); },
  f => { f.channels.get(ids.account).type = ChannelType.GuildText; },
  f => { f.channels.get(ids.moderation).guildId = ids.other; },
  f => { f.channels.get(ids.tracker).type = ChannelType.GuildVoice; },
  f => { f.channels.get(ids.moderation).permissionsFor = () => ({ has: () => false }); }
]) {
  test("missing/invalid live roles, channels or bot permissions fail closed", async () => {
    const f = fixture({ action: "open", value: "account" }); mutate(f);
    await assert.rejects(loadSupportContext(f.guild));
    await handleSupportInteraction(f.interaction);
    assert.equal(f.created.length, 0);
    assert.match(last(f), /No ticket change was attempted/);
  });
}

test("both support staff sets are blocked from self-service notification-role assignment", () => {
  for (const roleId of [ids.accountRole, ids.moderationRole]) {
    assert.equal(isSafeNotificationRole({ id: roleId, name: "news", guild: { id: ids.guild }, managed: false, editable: true, permissions: { bitfield: 0n } }, ids.guild), false);
  }
});

test("the panel has one dropdown with five choices and no button rows", () => {
  const payload = supportPanel(getSupportConfig());
  const rows = payload.components.map(row => row.toJSON());
  assert.equal(rows[0].components[0].custom_id, supportMenuId);
  assert.deepEqual(rows[0].components[0].options.map(({ value, label, description }) => [value, label, description]), [
    ["tracker", "TarkovTracker.org", "General questions or help with TarkovTracker.org"],
    ["scanner", "RatScanner", "General questions or help with RatScanner"],
    ["monitor", "TarkovMonitor", "Help with the TarkovTracker integration in TarkovMonitor"],
    ["account", "TarkovTracker.org account / lost progress", "Private help with your TarkovTracker.org account or progress"],
    ["moderation", "Server harassment / unwanted DMs", "Report harassment or unwanted DMs related to this server"]
  ]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].components.length, 1);
  assert.deepEqual(payload.embeds[0].toJSON().fields, [
    { name: "Private contact", value: `<${settings.SUPPORT_CONTACT_URL}>` },
    { name: "Alternative contact", value: `<${settings.SUPPORT_ESCALATION_URL}>` }
  ]);
  const description = payload.embeds[0].toJSON().description;
  assert.doesNotMatch(description, /public help/i);
  assert.match(description, /issues that can’t be discussed publicly/);
  assert.match(description, /Staff will close tickets that can be answered in public/);
});

test("administrator-only support check explains who can activate the help desk", async () => {
  await initializeDestinations(`${settingsFile}.administrator-only-setup`);
  process.env.SUPPORT_ADMINISTRATORS_ONLY = "true";
  process.env.SUPPORT_MODERATION_CATEGORY_ID = ids.account;
  const f = fixture();
  f.setSubcommand("check");
  await executeSupport(f.interaction);
  assert.match(last(f), /A Discord administrator can run \/support activate/);
  assert.doesNotMatch(last(f), /TrackerBot admin role/);
});

test("support check is private and never publishes", async () => {
  const f = fixture({ actorRoles: [ids.admin] }); f.setSubcommand("check");
  await executeSupport(f.interaction);
  assert.match(last(f), /checks passed/);
  assert.equal(f.publicMessages.length, 0);
});

test("panel publish previews first, refreshes admin authority, and returns the message ID", async () => {
  const f = fixture({ actorRoles: [ids.admin] });
  await executeSupport(f.interaction);
  assert.equal(f.publicMessages.length, 1);
  assert.match(last(f), new RegExp(ids.message));
  assert.ok(f.events.indexOf("reply") < f.events.indexOf("panel-send"));
  assert.equal(f.events.filter(event => event === "member-fetch").length, 2);
});

test("panel cancellation sends nothing and releases its lock", async () => {
  const f = fixture({ actorRoles: [ids.admin] }); f.setConfirmation("cancel");
  await executeSupport(f.interaction);
  assert.equal(f.publicMessages.length, 0);
  assert.match(last(f), /cancelled/);
  f.setConfirmation("send");
  await executeSupport(f.interaction);
  assert.equal(f.publicMessages.length, 1);
});

for (const messageId of ["", "   "]) {
  test(`supplied blank panel update ID never publishes a new panel: ${JSON.stringify(messageId)}`, async () => {
    const f = fixture({ actorRoles: [ids.admin] }); f.setMessageId(messageId);
    await executeSupport(f.interaction);
    assert.equal(f.publicMessages.length, 0);
    assert.match(last(f), /nonblank message ID/);
    assert.match(last(f), /Nothing published/);
  });
}

for (const action of ["close", "reopen"]) {
  test(`staff can ${action} after restart with an uncached requester (real SDK serialization)`, async () => {
    const f = fixture({ action, actor: ids.other, actorRoles: [ids.moderationRole], state: action === "close" ? "open" : "closed" });
    const coldGuild = { roles: { resolve: () => null }, client: { users: { resolve: () => null } } };
    let serialized;
    const edit = f.ticket.edit;
    f.ticket.edit = async payload => {
      serialized = payload.permissionOverwrites.map(overwrite => PermissionOverwrites.resolve(overwrite, coldGuild));
      return edit(payload);
    };
    await handleSupportInteraction(f.interaction);
    assert.equal(f.edits.length, 1);
    assert.deepEqual(serialized.map(overwrite => overwrite.type), [OverwriteType.Role, OverwriteType.Member, OverwriteType.Member, OverwriteType.Role]);
    assert.equal(serialized[1].id, ids.member);
    assert.match(last(f), /History retained/);
  });
}

test("panel update edits only an existing bot-owned help panel in this channel", async () => {
  const f = fixture({ actorRoles: [ids.admin] }); f.setMessageId(ids.message);
  await executeSupport(f.interaction);
  assert.equal(f.events.includes("panel-edit"), true);
  assert.equal(f.events.includes("panel-send"), false);
  f.setExistingMessage({ id: ids.message, author: { id: ids.other }, components: [], edit: async payload => {
    f.publicMessages.push(payload); return { id: ids.message };
  } });
  await executeSupport(f.interaction);
  assert.equal(f.publicMessages.length, 1);
  assert.match(last(f), /Nothing published/);
});

test("unrelated bot messages cannot be overwritten as panels", async () => {
  const f = fixture({ actorRoles: [ids.admin] }); f.setMessageId(ids.message);
  f.setExistingMessage({ id: ids.message, author: { id: ids.bot }, components: [], edit: async payload => {
    f.publicMessages.push(payload); return { id: ids.message };
  } });
  await executeSupport(f.interaction);
  assert.equal(f.publicMessages.length, 0);
});

test("panel cannot publish with missing configuration or lost admin authority", async () => {
  const f = fixture({ actorRoles: [ids.admin] });
  let fetches = 0;
  f.guild.members.fetch = async () => {
    if (++fetches === 2) f.member.roles.cache.clear();
    return f.member;
  };
  await executeSupport(f.interaction);
  assert.equal(f.publicMessages.length, 0);
  assert.match(last(f), /Nothing published/);
  f.member.roles.cache.set(ids.admin, { id: ids.admin, guild: f.guild });
  delete process.env.SUPPORT_TRACKER_CHANNEL_ID;
  await executeSupport(f.interaction);
  assert.equal(f.publicMessages.length, 0);
});

test("unconfirmed panel delivery is not retried", async () => {
  const f = fixture({ actorRoles: [ids.admin] });
  let sends = 0;
  f.panel.send = async () => { sends++; throw new Error("response lost"); };
  await executeSupport(f.interaction);
  assert.equal(sends, 1);
  assert.match(last(f), /may already have applied/);
});

test("dispatcher handles persistent support menus without a temporary collector", async () => {
  const f = fixture();
  let handle;
  registerInteractionHandler({ on: (_event, callback) => { handle = callback; } });
  await handle(f.interaction);
  assert.match(last(f), new RegExp(ids.tracker));
  // Simulate a fresh dispatcher after restart against the same panel custom ID.
  registerInteractionHandler({ on: (_event, callback) => { handle = callback; } });
  await handle(f.interaction);
  assert.match(last(f), new RegExp(ids.tracker));
});

test("slash routing reaches admin support checks and ticket lifecycle recovery", async () => {
  const f = fixture({ actorRoles: [ids.admin] }); f.setSubcommand("check");
  f.interaction.isChatInputCommand = () => true;
  f.interaction.commandName = "support";
  assert.equal(await handleChatInputCommand(f.interaction), true);
  assert.match(last(f), /checks passed/);
  const ticket = fixture({ action: "close" });
  ticket.interaction.isChatInputCommand = () => true;
  ticket.interaction.commandName = "ticket";
  ticket.setSubcommand("close");
  assert.equal(await handleChatInputCommand(ticket.interaction), true);
  assert.equal(ticket.edits.length, 1);
});

test("a rejected overlapping open cannot release the first request's lock", async () => {
  const f = fixture({ action: "open", value: "account" });
  let release;
  let entered;
  const waiting = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const originalCreate = f.guild.channels.create;
  let attempts = 0;
  f.guild.channels.create = async payload => {
    attempts++;
    entered();
    await gate;
    return originalCreate(payload);
  };
  const first = handleSupportInteraction(f.interaction);
  await waiting;
  const second = handleSupportInteraction(f.interaction);
  const third = handleSupportInteraction(f.interaction);
  await new Promise(resolve => setImmediate(resolve));
  try {
    assert.equal(attempts, 1);
  } finally {
    release();
    await Promise.all([first, second, third]);
  }
  assert.equal(f.created.length, 1);
});

test("live staff-role revocation defeats stale interaction role data", async () => {
  const f = fixture({ action: "reopen", actor: ids.other, actorRoles: [ids.moderationRole], state: "closed" });
  f.guild.members.fetch = async () => ({ id: ids.other, roles: { cache: new Collection() } });
  await handleSupportInteraction(f.interaction);
  assert.equal(f.edits.length, 0);
});

test("panel configuration changes after preview require a new preview", async () => {
  const f = fixture({ actorRoles: [ids.admin] });
  let checks = 0;
  f.guild.members.fetch = async () => {
    if (++checks === 2) process.env.SUPPORT_CONTACT_URL = "https://example.com/new-contact";
    return f.member;
  };
  await executeSupport(f.interaction);
  assert.equal(f.publicMessages.length, 0);
  assert.match(last(f), /Nothing published/);
});

test("panel failures show safe configuration diagnostics without leaking SDK error bodies", async () => {
  const f = fixture({ actorRoles: [ids.admin] }); f.setSubcommand("check");
  delete process.env.SUPPORT_TRACKER_CHANNEL_ID;
  await executeSupport(f.interaction);
  assert.match(last(f), /SUPPORT_TRACKER_CHANNEL_ID/);
  process.env.SUPPORT_TRACKER_CHANNEL_ID = ids.tracker;
  f.guild.roles.fetch = async () => { throw new Error("secret request body"); };
  await executeSupport(f.interaction);
  assert.doesNotMatch(last(f), /secret request body/);
  assert.doesNotMatch(JSON.stringify(console.warn.mock.calls), /secret request body/);
});

test("failed final confirmations do not repeat successful mutations", async () => {
  const f = fixture({ action: "open", value: "account" });
  f.interaction.editReply = async () => { throw new Error("reply lost"); };
  await assert.doesNotReject(handleSupportInteraction(f.interaction));
  assert.equal(f.created.length, 1);
  const panel = fixture({ actorRoles: [ids.admin] });
  const edit = panel.interaction.editReply;
  let replies = 0;
  panel.interaction.editReply = async payload => {
    if (++replies === 2) throw new Error("confirmation lost");
    return edit(payload);
  };
  await assert.doesNotReject(executeSupport(panel.interaction));
  assert.equal(panel.publicMessages.length, 1);
});

test("non-admin and DM panel requests cannot publish", async () => {
  const f = fixture();
  await executeSupport(f.interaction);
  assert.equal(f.publicMessages.length, 0);
  assert.match(last(f), /requires a configured TrackerBot admin role/);
  const direct = fixture();
  direct.interaction.inGuild = () => false;
  assert.equal(await handleSupportInteraction(direct.interaction), false);
  assert.equal(direct.events.length, 0);
});

test("expired acknowledgements perform no support API work", async () => {
  const f = fixture({ action: "open", value: "account" });
  f.interaction.deferReply = async () => { throw new Error("expired"); };
  await assert.rejects(handleSupportInteraction(f.interaction));
  assert.equal(f.created.length, 0);
  assert.equal(f.events.length, 0);
});
