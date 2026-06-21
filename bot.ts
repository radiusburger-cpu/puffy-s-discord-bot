import {
  Client,
  GatewayIntentBits,
  TextChannel,
  REST,
  Routes,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
} from "discord.js";
import axios, { type AxiosError } from "axios";
import { logger } from "./lib/logger";
import { readFileSync, writeFileSync } from "fs";

const TOKEN = process.env["DISCORD_BOT_TOKEN"];
const CHANNEL = process.env["DISCORD_CHANNEL_ID"];
const APEX_API_KEY = process.env["APEX_API_KEY"];

if (!TOKEN) throw new Error("DISCORD_BOT_TOKEN is required.");
if (!CHANNEL) throw new Error("DISCORD_CHANNEL_ID is required.");
if (!APEX_API_KEY) throw new Error("APEX_API_KEY is required.");

const client = new Client({
  intents: [GatewayIntentBits.Guilds],
});

const RATE_LIMIT_FILE = "/tmp/apex-rate-limit.json";

function loadRateLimitedUntil(): number {
  try {
    const data = JSON.parse(readFileSync(RATE_LIMIT_FILE, "utf8")) as { until: number };
    return data.until ?? 0;
  } catch {
    return 0;
  }
}

function saveRateLimitedUntil(until: number): void {
  try {
    writeFileSync(RATE_LIMIT_FILE, JSON.stringify({ until }), "utf8");
  } catch {
    // best-effort
  }
}

let rateLimitedUntil = loadRateLimitedUntil();

function applyRateLimit(retryAfterHeader?: string): void {
  const backoffMs = retryAfterHeader
    ? Number(retryAfterHeader) * 1000
    : 10 * 60 * 1000;
  rateLimitedUntil = Date.now() + backoffMs;
  saveRateLimitedUntil(rateLimitedUntil);
  logger.warn({ backoffSecs: Math.ceil(backoffMs / 1000) }, "Rate limited by Apex API — backing off");
}

function isRateLimited(): boolean {
  return Date.now() < rateLimitedUntil;
}

function rateLimitMessage(): string {
  const secsLeft = Math.ceil((rateLimitedUntil - Date.now()) / 1000);
  return `⏳ Rate limited — try again in ${secsLeft}s.`;
}

function healthIcon(responseTime: unknown, status: unknown): string {
  if (status === "UP" || status === "OK") {
    const ms = Number(responseTime);
    if (ms < 100) return "🟢";
    if (ms < 300) return "🟡";
    return "🔴";
  }
  return "🔴";
}

function formatRemaining(secs: number): string {
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  return m > 0 ? `${m}m ${s}s` : `${s}s`;
}

async function fetchApexStatus(): Promise<string> {
  if (isRateLimited()) return rateLimitMessage();

  const params = { auth: APEX_API_KEY as string };
  const BASE = "https://api.apexlegendsstatus.com";

  const serversRes = await axios.get(`${BASE}/servers`, { params });
  const mapsRes = await axios.get(`${BASE}/maprotation`, { params: { ...params, version: 2 } });

  const s = serversRes.data;
  const m = mapsRes.data;

  if (s && typeof s === "object" && "Error" in s) {
    logger.warn({ apiError: (s as Record<string,unknown>)["Error"] }, "Apex servers API returned error body");
    throw new Error(`Apex API error: ${(s as Record<string,unknown>)["Error"]}`);
  }

  let msg = "🎮 **Apex Legends — Server Status & Map Rotation**\n";
  msg += `*Updated: ${new Date().toLocaleTimeString()}*\n`;

  function renderServerGroup(label: string, group: unknown): string {
    if (!group || typeof group !== "object") return "";
    let out = `\n**── ${label} ──**\n`;
    for (const [region, data] of Object.entries(group as Record<string, unknown>)) {
      if (typeof data === "object" && data !== null) {
        const d = data as Record<string, unknown>;
        const icon = healthIcon(d["ResponseTime"], d["Status"]);
        const rt = d["ResponseTime"] != null ? `${d["ResponseTime"]}ms` : d["Status"] as string ?? "?";
        out += `${icon} **${region}**: ${rt}\n`;
      }
    }
    return out;
  }

  if (s.Origin_login) msg += renderServerGroup("Crossplay Auth", s.Origin_login);
  if (s.EA_accounts) msg += renderServerGroup("EA Accounts", s.EA_accounts);
  if (s.EA_novafusion) msg += renderServerGroup("EA Connect", s.EA_novafusion);
  if (s.ApexOauth_Crossplay) msg += renderServerGroup("Crossplay OAuth", s.ApexOauth_Crossplay);
  if (s.selfCoreTest) msg += renderServerGroup("Core Services", s.selfCoreTest);
  if (s.otherPlatforms) msg += renderServerGroup("Other Platforms", s.otherPlatforms);

  msg += "\n**── Map Rotation ──**\n";

  if (m.battle_royale) {
    const cur = m.battle_royale.current;
    const nxt = m.battle_royale.next;
    const remaining = cur.remainingSecs ? formatRemaining(cur.remainingSecs) : cur.remainingTimer ?? "?";
    msg += `🗺️ **Battle Royale**: ${cur.map} (${remaining} left) → ${nxt?.map ?? "?"}\n`;
  }

  if (m.ranked) {
    const cur = m.ranked.current;
    const nxt = m.ranked.next;
    const remaining = cur.remainingSecs ? formatRemaining(cur.remainingSecs) : cur.remainingTimer ?? "?";
    msg += `🏆 **Ranked**: ${cur.map} (${remaining} left) → ${nxt?.map ?? "?"}\n`;
  }

  if (m.ltm) {
    const cur = m.ltm.current;
    if (cur?.map && cur.map !== "Unknown") {
      const nxt = m.ltm.next;
      const remaining = cur.remainingSecs ? formatRemaining(cur.remainingSecs) : cur.remainingTimer ?? "?";
      msg += `⚡ **LTM**: ${cur.map} (${remaining} left) → ${nxt?.map ?? "?"}\n`;
    }
  }

  msg += "\n*Data from [apexlegendsstatus.com](https://apexlegendsstatus.com)*";

  return msg;
}

function extractRetryAfter(err: unknown): string | undefined {
  const axErr = err as AxiosError;
  return axErr?.response?.headers?.["retry-after"] as string | undefined;
}

function is429(err: unknown): boolean {
  const axErr = err as AxiosError;
  return axErr?.response?.status === 429;
}

async function updateStatus(): Promise<void> {
  try {
    if (isRateLimited()) {
      logger.info({ secsLeft: Math.ceil((rateLimitedUntil - Date.now()) / 1000) }, "Skipping update — rate limited");
      return;
    }

    const channel = await client.channels.fetch(CHANNEL as string);
    if (!channel || !(channel instanceof TextChannel)) {
      logger.error("Channel not found or not a text channel");
      return;
    }

    const msg = await fetchApexStatus();
    const messages = await channel.messages.fetch({ limit: 1 });
    const existing = messages.first();

    if (existing && existing.author.id === client.user?.id) {
      await existing.edit(msg);
    } else {
      await channel.send(msg);
    }

    logger.info("Apex status posted to channel");
  } catch (err: unknown) {
    if (is429(err)) {
      applyRateLimit(extractRetryAfter(err));
    } else {
      logger.error({ err }, "Failed to update Apex status");
    }
  }
}

client.on("interactionCreate", async (interaction) => {
  if (!interaction.isChatInputCommand()) return;
  if (interaction.commandName !== "status") return;

  const i = interaction as ChatInputCommandInteraction;
  await i.deferReply({ ephemeral: false });

  try {
    const msg = await fetchApexStatus();
    await i.editReply(msg);
  } catch (err: unknown) {
    if (is429(err)) {
      applyRateLimit(extractRetryAfter(err));
      await i.editReply(rateLimitMessage());
    } else {
      logger.error({ err }, "Failed to fetch status for /status command");
      await i.editReply("❌ Failed to fetch server status. Try again later.");
    }
  }
});

client.once("clientReady", async (readyClient) => {
  logger.info("Discord bot is running");

  const guilds = readyClient.guilds.cache.map((g) => `${g.name} (${g.id})`);
  logger.info({ guilds }, "Bot is in these servers");

  const command = new SlashCommandBuilder()
    .setName("status")
    .setDescription("Get current Apex Legends server status & map rotation");

  const rest = new REST().setToken(TOKEN as string);
  for (const [guildId] of readyClient.guilds.cache) {
    try {
      await rest.put(
        Routes.applicationGuildCommands(readyClient.user.id, guildId),
        { body: [command.toJSON()] },
      );
      logger.info({ guildId }, "Registered /status slash command for guild");
    } catch (err) {
      logger.error({ err, guildId }, "Failed to register slash command for guild");
    }
  }

  if (isRateLimited()) {
    const secsLeft = Math.ceil((rateLimitedUntil - Date.now()) / 1000);
    logger.warn({ secsLeft }, "Rate limit backoff active from previous session — waiting before first fetch");
    setTimeout(() => {
      updateStatus();
      setInterval(updateStatus, 60_000);
    }, (rateLimitedUntil - Date.now()) + 5_000);
  } else {
    logger.info("Waiting 60s before first Apex API fetch to avoid rate limits");
    setTimeout(() => {
      updateStatus();
      setInterval(updateStatus, 60_000);
    }, 60_000);
  }
});

export function startBot(): void {
  client.login(TOKEN as string).catch((err) => {
    logger.error({ err }, "Failed to login to Discord");
    process.exit(1);
  });
}
