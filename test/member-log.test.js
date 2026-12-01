import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { ChannelType, Collection, Events, Partials, PermissionsBitField } from "discord.js";
import { createClient } from "../src/client/createClient.js";
import { registerMemberHandlers } from "../src/handlers/memberHandlers.js";

const guildId = "100000000000000001";
const botId = "100000000000000002";
const memberId = "100000000000000003";
const channelId = "100000000000000004";

function fixture(t) {
  t.mock.method(console, "warn", () => {});
  const roleId = "100000000000000005";
  const settings = { TRACKER_LOG_CHANNEL_ID: "", MEMBER_LOG_CHANNEL_ID: channelId,
    AUTO_ROLE_ID_1: roleId, AUTO_ROLE_ID_2: roleId,
    AUTO_ROLE_ID_3: roleId, AUTO_ROLE_ID_4: roleId };
  const original = Object.fromEntries(Object.keys(settings).map(key => [key, process.env[key]]));
  Object.assign(process.env, settings);
  t.after(() => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const client = new EventEmitter();
  const messages = [];
  const channel = {
    id: channelId, type: ChannelType.GuildText, guildId,
    permissionOverwrites: { cache: new Collection([[guildId, { deny: new PermissionsBitField(["ViewChannel"]) }]]) },
    permissionsFor: () => new PermissionsBitField(["ViewChannel", "SendMessages"]),
    async send(message) { messages.push(message); }
  };
  const member = {
    id: memberId, user: { username: "example_member" }, roles: { async add() {} },
    guild: {
      id: guildId, members: { me: { id: botId } },
      roles: { cache: new Collection([[roleId, { id: roleId, name: "Test member" }]]) },
      channels: {
        cache: new Map(),
        async fetch(id, options) {
          assert.equal(id, channelId);
          assert.equal(options.force, true);
          return channel;
        }
      }
    }
  };
  registerMemberHandlers(client);
  return {
    channel, messages,
    async handle(event) {
      await Promise.all(client.listeners(event).map(handler => handler(member)));
    }
  };
}

test("private member log records joins and leaves with timestamps and no mentions", async t => {
  const f = fixture(t);
  await f.handle(Events.GuildMemberRemove);
  await f.handle(Events.GuildMemberAdd);
  assert.deepEqual(f.messages.map(message => message.allowedMentions), [
    { parse: [], repliedUser: false }, { parse: [], repliedUser: false }
  ]);
  assert.match(f.messages[0].content, /^\*\*Left\*\* · example\\_member · `100000000000000003` · <t:\d+:f>$/);
  assert.match(f.messages[1].content, /^\*\*Joined\*\*/);
});

test("private member log refuses a channel with a non-bot view grant", async t => {
  const f = fixture(t);
  const grant = { id: memberId, allow: new PermissionsBitField(["ViewChannel"]) };
  f.channel.permissionOverwrites.cache.set(memberId, grant);
  await f.handle(Events.GuildMemberRemove);
  assert.equal(f.messages.length, 0);
  f.channel.permissionOverwrites.cache.delete(memberId);
  f.channel.permissionOverwrites.cache.set(botId, { ...grant, id: botId });
  await f.handle(Events.GuildMemberRemove);
  assert.equal(f.messages.length, 1);
  f.channel.permissionOverwrites.cache.delete(guildId);
  await f.handle(Events.GuildMemberRemove);
  assert.equal(f.messages.length, 1);
});

test("member log enables uncached guild member events", async t => {
  fixture(t);
  const client = createClient();
  t.after(() => client.destroy());
  assert.ok(client.options.partials.includes(Partials.GuildMember));
});
