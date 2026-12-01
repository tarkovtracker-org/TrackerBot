import { ChannelType, PermissionFlagsBits as Permission } from "discord.js";
import { isDiscordId } from "../config/destinations.js";
import { noMentions } from "../utils/messageReply.js";

export function getTrackerLogChannelId() {
  const id = process.env.TRACKER_LOG_CHANNEL_ID?.trim() || process.env.MEMBER_LOG_CHANNEL_ID?.trim();
  return isDiscordId(id) ? id : undefined;
}

export async function writeTrackerLog(guild, action, detail, timestamp = Date.now()) {
  const channelId = getTrackerLogChannelId();
  if (!channelId) return;
  try {
    const channel = await guild.channels.fetch(channelId, { force: true });
    if (channel?.guildId !== guild.id || channel.type !== ChannelType.GuildText) return;

    const bot = guild.members.me ?? await guild.members.fetchMe();
    const overwrites = channel.permissionOverwrites.cache;
    const privateToAdministrators = overwrites.get(guild.id)?.deny.has(Permission.ViewChannel)
      && !overwrites.some(overwrite => overwrite.id !== bot.id && overwrite.allow?.has(Permission.ViewChannel));
    if (!privateToAdministrators || !channel.permissionsFor(bot)?.has([Permission.ViewChannel, Permission.SendMessages])) {
      console.warn("Tracker log must be private to Discord administrators and accessible to TrackerBot.", { channelId });
      return;
    }

    await channel.send({
      content: `**${action}** · ${detail} · <t:${Math.floor(timestamp / 1000)}:f>`,
      allowedMentions: noMentions
    });
  } catch (error) {
    if (!["GuildChannelUnowned", 10003].includes(error?.code)) {
      console.warn("Could not write TrackerBot log.", { channelId, code: error?.code ?? "unknown" });
    }
  }
}
