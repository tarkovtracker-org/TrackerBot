import { ChannelType, Events, PermissionFlagsBits, escapeMarkdown } from "discord.js";
import { getRequiredEnv } from "../config/env.js";
import { getDestinationId, isDiscordId } from "../config/destinations.js";
import { noMentions } from "../utils/messageReply.js";

// In-memory map of guild and member to the original welcome channel and message IDs.
// Limitation: on bot restart this map is empty, so welcome messages for
// members who joined before the restart cannot be deleted when they leave.
// Acceptable at this scale; persist to a store if orphaned messages become
// a problem.
const welcomeMessages = new Map();

export function registerMemberHandlers(client) {
  client.on(Events.GuildMemberAdd, async member => {
    try {
      await assignJoinRoles(member);
      await sendWelcomeMessage(member);
    } catch (err) {
      console.error("Member join handler failed", { code: err?.code ?? "unknown" });
    }
  });

  client.on(Events.GuildMemberRemove, async member => {
    try {
      await cleanupWelcomeMessage(member);
    } catch (err) {
      console.error("Member leave handler failed", { code: err?.code ?? "unknown" });
    }
  });

  const logChannelId = process.env.MEMBER_LOG_CHANNEL_ID?.trim();
  if (!isDiscordId(logChannelId)) return;
  client.on(Events.GuildMemberAdd, member => recordMemberEvent(member, logChannelId, "Joined"));
  client.on(Events.GuildMemberRemove, member => recordMemberEvent(member, logChannelId, "Left"));
}

async function recordMemberEvent(member, channelId, action) {
  const { guild, id } = member;
  try {
    const channel = await guild.channels.fetch(channelId, { force: true });
    if (channel?.guildId !== guild.id || channel.type !== ChannelType.GuildText) return;

    const bot = guild.members.me ?? await guild.members.fetchMe();
    const view = PermissionFlagsBits.ViewChannel;
    const overwrites = channel.permissionOverwrites.cache;
    const privateToAdministrators = overwrites.get(guild.id)?.deny.has(view)
      && !overwrites.some(overwrite => overwrite.id !== bot.id && overwrite.allow?.has(view));
    if (!privateToAdministrators || !channel.permissionsFor(bot)?.has([view, PermissionFlagsBits.SendMessages])) {
      console.warn("Member log channel must be private to Discord administrators and accessible to TrackerBot.", { channelId });
      return;
    }

    const username = member.user?.username ? escapeMarkdown(member.user.username) : "Unknown account";
    const eventTime = action === "Joined" ? member.joinedTimestamp ?? Date.now() : Date.now();
    await channel.send({
      content: `**${action}** · ${username} · \`${id}\` · <t:${Math.floor(eventTime / 1000)}:f>`,
      allowedMentions: noMentions
    });
  } catch (error) {
    if (error?.code !== 10003) console.warn("Could not write member log.", { channelId, code: error?.code ?? "unknown" });
  }
}

async function assignJoinRoles(member) {
  const userRole = member.guild.roles.cache.find(
    role => role.name.toLowerCase() === "user"
  );

  const autoRoleIds = [
    getRequiredEnv("AUTO_ROLE_ID_1"),
    getRequiredEnv("AUTO_ROLE_ID_2"),
    getRequiredEnv("AUTO_ROLE_ID_3"),
    getRequiredEnv("AUTO_ROLE_ID_4")
  ];

  try {
    const rolesToAdd = new Set();

    if (userRole) {
      rolesToAdd.add(userRole);
    }

    for (const roleId of autoRoleIds) {
      const role = member.guild.roles.cache.get(roleId);
      if (role) {
        rolesToAdd.add(role);
      } else {
        console.warn(`Auto-role not found in guild: ${roleId}`);
      }
    }

    if (rolesToAdd.size === 0) return;
    await member.roles.add([...rolesToAdd]);
  } catch (err) {
    console.error("Error assigning join roles:", err);
  }
}

async function sendWelcomeMessage(member) {
  const channelId = getDestinationId(member.guild.id, "welcome");
  const channel = member.guild.channels.cache.get(channelId);
  if (!channel?.isTextBased()) return;

  const message = await channel.send({
    content: `Welcome to the **TarkovTracker.org** Discord server ${member}.`,
    allowedMentions: { parse: [], users: [member.id] }
  });

  welcomeMessages.set(`${member.guild.id}:${member.id}`, { channelId, messageId: message.id });
}

async function cleanupWelcomeMessage(member) {
  const key = `${member.guild.id}:${member.id}`;
  const entry = welcomeMessages.get(key);
  if (!entry) return;

  try {
    const channel = member.guild.channels.cache.get(entry.channelId);
    if (!channel?.isTextBased()) return;
    const message = await channel.messages.fetch(entry.messageId);
    await message.delete();
  } catch (err) {
    console.error("Failed to delete welcome message", { code: err?.code ?? "unknown" });
  } finally {
    if (welcomeMessages.get(key) === entry) welcomeMessages.delete(key);
  }
}
