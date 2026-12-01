import { Client, GatewayIntentBits, Partials } from "discord.js";

export function createClient() {
  return new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMembers,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent
    ],
    partials: process.env.MEMBER_LOG_CHANNEL_ID?.trim() ? [Partials.Channel, Partials.GuildMember] : [Partials.Channel]
  });
}
