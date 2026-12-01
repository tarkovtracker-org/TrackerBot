import { Client, GatewayIntentBits, Partials } from "discord.js";
import { getTrackerLogChannelId } from "../services/trackerLog.js";

export function createClient() {
  return new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMembers,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent
    ],
    partials: getTrackerLogChannelId() ? [Partials.Channel, Partials.GuildMember] : [Partials.Channel]
  });
}
