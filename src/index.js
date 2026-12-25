const fs = require('fs');
const path = require('path');
const express = require('express');
const {
  AuditLogEvent,
  ActionRowBuilder,
  ChannelSelectMenuBuilder,
  ChannelType,
  Client,
  EmbedBuilder,
  GatewayIntentBits,
  PermissionFlagsBits,
  REST,
  Routes,
  SlashCommandBuilder,
  StringSelectMenuBuilder,
  StringSelectMenuOptionBuilder,
} = require('discord.js');
const { balanceCommand, balanceNameCommand, miniTotalCommand, miniTotalSettingsCommand, setupBalances, setBalanceAuditSender, formatMoney, parseMoney, changeBalance, getCurrencyName } = require('./balance');
const { leaderboardCommand, setupLeaderboard } = require('./leaderboard');
const { checkinCommand, setupCheckins } = require('./checkin');
const { auctionCommand, setupAuctions } = require('./auction');
const { gambleCommand, setupGambling } = require('./gambling');
const { transferCommand, transferTaxCommand, setupTransfers } = require('./transfer');
const { exchangeCommand, setupExchange } = require('./exchange');
const { shopCommand, ticketCommand, setupShop } = require('./shop');
const { canManageGuild } = require('./permissions');
const { redPacketCommand, redPacketTaxCommand, setupRedPackets, setRedPacketAuditSender } = require('./redpacket');
const { blacklistCommand, setupBlacklist, setBlacklistAuditSender, isBlacklisted, getBlacklistEntry, handleBlacklistMessage } = require('./blacklist');
const { workcheckCommand, setupWorkcheck } = require('./workcheck');
const { bankCommand, setupBank } = require('./bank');
const { stockCommand, stockSettingsCommand, setupStocks } = require('./stock');
const { robloxCommand, robuxCommand, setupRobux } = require('./robux');
const { clearBalanceCommand, setupClearBalance } = require('./clearbalance');
const { chatRewardCommand, setupChatRewards, setChatRewardAuditSender } = require('./chatreward');
const token = process.env.DISCORD_TOKEN;
const priorityGuildIds = [...new Set(String(process.env.DISCORD_GUILD_IDS || process.env.DISCORD_GUILD_ID || '')
  .split(/[\s,;]+/)
  .map((id) => id.trim())
  .filter(Boolean))];
const parsedPort = Number(process.env.PORT);
const port = Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort < 65536 ? parsedPort : 3000;
const maxAuditChannels = 3;
const configMarker = 'new-bot-audit-config-v4';
const previousConfigMarker = 'new-bot-audit-config-v3';
const legacyConfigMarker = 'new-bot-audit-config-v2';
const auditEventOptions = [
  { value: 'roleChange', label: '身份组变动', description: '成员身份组新增或移除' },
  { value: 'nicknameChange', label: '昵称变动', description: '成员昵称修改前后' },
  { value: 'messageEdit', label: '编辑文字', description: '消息编辑前后文字与时间' },
  { value: 'messageDelete', label: '删除文字', description: '消息发送与删除信息' },
  { value: 'memberJoin', label: '成员加入', description: '成员加入与帐号创建时间' },
  { value: 'memberLeave', label: '成员离开', description: '成员离开与帐号创建时间' },
  { value: 'mute', label: '成员被禁言', description: '显示执行者、对象与禁言时长' },
  { value: 'unmute', label: '成员被解除禁言', description: '显示执行者与对象' },
  { value: 'ban', label: '成员被封禁', description: '显示执行者与被封禁成员' },
  { value: 'unban', label: '成员被解除封禁', description: '显示执行者与成员' },
  { value: 'kick', label: '成员被踢出', description: '显示执行者与被踢成员' },
  { value: 'balanceChange', label: '余额变化', description: '显示余额增加、减少、操作者与变更后余额' },
  { value: 'redPacket', label: '福袋抢完', description: '显示福袋成功领取成员名单' },
  { value: 'blacklist', label: '全局黑名单处理', description: '显示黑名单原因与封禁/限制结果' },
];
const defaultAuditEvents = new Set(auditEventOptions.map((option) => option.value));
const moderationAuditEvents = new Set(['mute', 'unmute', 'ban', 'unban', 'kick']);
const auditChannelsByGuild = new Map();
const auditEventsByChannelByGuild = new Map();
const enabledAuditEventsByGuild = new Map();
const selectedAuditChannelByUser = new Map();
const recentAuditDeliveries = new Map();
const inviteSnapshotsByGuild = new Map();
const hiddenBalanceCommandMessageIds = new Set();
const persistedAuditGuilds = new Set();
const auditConfigFile = path.join(__dirname, '..', 'data', 'audit-config.json');

async function refreshInviteSnapshot(guild) {
  const invites = await guild.invites.fetch().catch(() => null);
  if (!invites) return false;
  inviteSnapshotsByGuild.set(guild.id, new Map(invites.map((invite) => [invite.code, {
    uses: invite.uses || 0,
    inviterId: invite.inviter?.id || null,
    inviterTag: invite.inviter?.tag || invite.inviter?.username || null,
  }])));
  return true;
}

async function findUsedInvite(member) {
  const before = inviteSnapshotsByGuild.get(member.guild.id) || new Map();
  const invites = await member.guild.invites.fetch().catch(() => null);
  if (!invites) return null;
  let used = null;
  for (const invite of invites.values()) {
    const previous = before.get(invite.code);
    if ((invite.uses || 0) > (previous?.uses || 0)) {
      used = invite;
      break;
    }
  }
  inviteSnapshotsByGuild.set(member.guild.id, new Map(invites.map((invite) => [invite.code, {
    uses: invite.uses || 0,
    inviterId: invite.inviter?.id || null,
    inviterTag: invite.inviter?.tag || invite.inviter?.username || null,
  }])));
  return used;
}

if (!token) {
  console.error('Missing DISCORD_TOKEN. Add it to the runtime environment before starting the bot.');
  process.exit(1);
}

const commands = [
  new SlashCommandBuilder().setName('ping').setDescription('检查机器人是否在线'),
  new SlashCommandBuilder().setName('help').setDescription('查看可用指令'),
  new SlashCommandBuilder()
    .setName('audit-channel')
    .setDescription('设置服务器审计日志频道（管理员）'),
  balanceCommand,
  balanceNameCommand,
  miniTotalCommand,
  miniTotalSettingsCommand,
  leaderboardCommand,
  checkinCommand,
  auctionCommand,
  gambleCommand,
  transferCommand,
  transferTaxCommand,
  exchangeCommand,
  shopCommand,
  ticketCommand,
  redPacketCommand,
  redPacketTaxCommand,
  blacklistCommand,
  workcheckCommand,
  bankCommand,
  stockCommand,
  stockSettingsCommand,
  robloxCommand,
  robuxCommand,
  clearBalanceCommand,
  chatRewardCommand,
].map((command) => command.toJSON());

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildInvites,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
});

const app = express();
app.get('/', (_req, res) => res.status(200).send('Bot is alive'));
app.get('/health', (_req, res) =>
  res.status(client.isReady() ? 200 : 503).json({ status: client.isReady() ? 'ready' : 'starting' }),
);
app.listen(port, '0.0.0.0', () => console.log(`Health server listening on port ${port}`));

function clip(value, max = 1000) {
  const text = String(value ?? '(无内容)');
  return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

function formatTimeoutDuration(milliseconds) {
  const totalSeconds = Math.max(0, Math.round(milliseconds / 1000));
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return [days ? `${days}天` : '', hours ? `${hours}小时` : '', minutes ? `${minutes}分钟` : '', seconds ? `${seconds}秒` : '']
    .filter(Boolean).join(' ') || '少于 1 秒';
}

function code(value) {
  return '```\n' + clip(value) + '\n```';
}

function attachmentSummary(message) {
  const attachments = [...(message.attachments?.values?.() || [])];
  const embeds = [...(message.embeds || [])];
  const snapshots = [...(message.messageSnapshots?.values?.() || [])];
  const references = message.reference?.messageId ? `引用消息：${message.reference.messageId}` : '';
  const media = attachments.map((attachment) => attachment.url).filter(Boolean);
  const embedText = embeds.map((embed) => embed.url || embed.title || '嵌入内容').filter(Boolean).join('\n');
  const forwardedText = snapshots.length
    ? snapshots.map((snapshot) => {
      const snapshotAttachments = [...(snapshot.attachments?.values?.() || [])].map((attachment) => attachment.url).filter(Boolean);
      media.push(...snapshotAttachments);
      return `转发内容：${snapshot.content || '(无文字)'}${snapshotAttachments.length ? `\n转发附件：${snapshotAttachments.join('\n')}` : ''}`;
    }).join('\n')
    : '';
  return { media: [...new Set(media)], embedText: clip([references, embedText, forwardedText].filter(Boolean).join('\n'), 1000) };
}

function attachmentSignature(message) {
  return [...(message.attachments?.values?.() || [])].map((attachment) => `${attachment.id}:${attachment.url}`).sort().join('|');
}

function isAuditChannel(channelId, guildIdValue) {
  return (auditChannelsByGuild.get(guildIdValue) || []).includes(channelId);
}

function enabledAuditEvents(guildIdValue) {
  return enabledAuditEventsByGuild.get(guildIdValue) || defaultAuditEvents;
}

function enabledEventsForChannel(guildIdValue, channelId) {
  return auditEventsByChannelByGuild.get(guildIdValue)?.get(channelId) || enabledAuditEvents(guildIdValue);
}

function setEventsForChannel(guildIdValue, channelId, events) {
  if (!auditEventsByChannelByGuild.has(guildIdValue)) auditEventsByChannelByGuild.set(guildIdValue, new Map());
  auditEventsByChannelByGuild.get(guildIdValue).set(channelId, new Set(events));
}

function saveAuditConfigs() {
  try {
    fs.mkdirSync(path.dirname(auditConfigFile), { recursive: true });
    const data = {};
    const guildIds = new Set([
      ...persistedAuditGuilds,
      ...auditChannelsByGuild.keys(),
      ...enabledAuditEventsByGuild.keys(),
      ...auditEventsByChannelByGuild.keys(),
    ]);
    for (const guildId of guildIds) {
      const channelEvents = {};
      for (const [channelId, events] of auditEventsByChannelByGuild.get(guildId) || []) {
        channelEvents[channelId] = [...events];
      }
      data[guildId] = {
        channelIds: auditChannelsByGuild.get(guildId) || [],
        channelEvents,
        enabledEvents: [...(enabledAuditEventsByGuild.get(guildId) || defaultAuditEvents)],
      };
    }
    const temporary = `${auditConfigFile}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(data, null, 2));
    fs.renameSync(temporary, auditConfigFile);
  } catch (error) {
    console.error('Failed to save audit configuration:', error.message);
  }
}

function loadAuditConfigs() {
  try {
    const raw = JSON.parse(fs.readFileSync(auditConfigFile, 'utf8'));
    for (const [guildId, config] of Object.entries(raw)) {
      const channelIds = Array.isArray(config.channelIds) ? config.channelIds.slice(0, maxAuditChannels) : [];
      if (channelIds.length) auditChannelsByGuild.set(guildId, channelIds);
      const channelMap = new Map();
      for (const [channelId, events] of Object.entries(config.channelEvents || {})) {
        channelMap.set(channelId, new Set((Array.isArray(events) ? events : []).filter((event) => defaultAuditEvents.has(event))));
      }
      if (channelMap.size) auditEventsByChannelByGuild.set(guildId, channelMap);
      const enabled = (Array.isArray(config.enabledEvents) ? config.enabledEvents : []).filter((event) => defaultAuditEvents.has(event));
      enabledAuditEventsByGuild.set(guildId, new Set(enabled.length ? enabled : defaultAuditEvents));
      persistedAuditGuilds.add(guildId);
    }
  } catch (error) {
    if (error.code !== 'ENOENT') console.error('Failed to load audit configuration:', error.message);
  }
}

loadAuditConfigs();

function configEmbed(guildIdValue, channelIds) {
  const channelSummary = channelIds.length
    ? channelIds.map((id) => {
      const events = enabledEventsForChannel(guildIdValue, id);
      const labels = auditEventOptions.filter((option) => events.has(option.value)).map((option) => option.label);
      return `<#${id}>：${labels.join('、') || '不显示任何事件'}`;
    }).join('\n')
    : '未设置';
  const encoded = channelIds.map((id) => `${id}=${[...enabledEventsForChannel(guildIdValue, id)].join(',')}`).join(';');
  return new EmbedBuilder()
    .setColor(0x5865f2)
    .setTitle('后台审计频道配置')
    .setDescription(`当前配置 ${channelIds.length}/${maxAuditChannels} 个频道。配置已自动保存，重启机器人后会自动恢复。` )
    .addFields(
      { name: '频道与日志类型', value: channelSummary },
    )
    .setFooter({ text: `${configMarker}:${guildIdValue}:${encoded}` })
    .setTimestamp();
}

async function persistGuildConfig(guild, fallbackChannelId = null) {
  persistedAuditGuilds.add(guild.id);
  saveAuditConfigs();
  const channelIds = auditChannelsByGuild.get(guild.id) || [];
  const targetChannelId = channelIds[0] || fallbackChannelId;
  if (!targetChannelId) return;
  const channel = await guild.channels.fetch(targetChannelId).catch(() => null);
  if (!channel?.isTextBased()) return;
  await channel.send({ embeds: [configEmbed(guild.id, channelIds)] }).catch((error) => {
    console.error(`Failed to persist audit configuration for guild ${guild.id}:`, error.message);
  });
}

async function restoreGuildConfig(guild) {
  if (persistedAuditGuilds.has(guild.id)) return;
  const candidates = guild.channels.cache.filter(
    (channel) => channel.type === ChannelType.GuildText || channel.type === ChannelType.GuildAnnouncement,
  );
  let latest = null;
  for (const channel of candidates.values()) {
    const messages = await channel.messages.fetch({ limit: 25 }).catch(() => null);
    if (!messages) continue;
    for (const message of messages.values()) {
      const footer = message.embeds[0]?.footer?.text || '';
      if (!footer.startsWith(`${configMarker}:${guild.id}:`) && !footer.startsWith(`${previousConfigMarker}:${guild.id}:`) && !footer.startsWith(`${legacyConfigMarker}:${guild.id}:`)) continue;
      if (!latest || message.createdTimestamp > latest.createdTimestamp) latest = message;
    }
  }
  if (!latest) return;
  const footerText = latest.embeds[0].footer.text;
  const isCurrentConfig = footerText.startsWith(`${configMarker}:`);
  const isLegacyConfig = footerText.startsWith(`${legacyConfigMarker}:`);
  const encodedParts = footerText.split(':');
  const encoded = encodedParts[2] || '';
  const ids = isCurrentConfig
    ? encoded.split(';').map((part) => part.split('=')[0]).filter(Boolean).slice(0, maxAuditChannels)
    : encoded.split(',').filter(Boolean).slice(0, maxAuditChannels);
  if (ids.length) auditChannelsByGuild.set(guild.id, ids);
  else auditChannelsByGuild.delete(guild.id);
  if (isCurrentConfig) {
    const channelMap = new Map();
    for (const part of encoded.split(';')) {
      const [channelId, eventText = ''] = part.split('=');
      if (!channelId || !ids.includes(channelId)) continue;
      channelMap.set(channelId, new Set(eventText.split(',').filter((value) => defaultAuditEvents.has(value))));
    }
    auditEventsByChannelByGuild.set(guild.id, channelMap);
  }
  const savedEvents = (encodedParts[3] || '').split(',').filter((value) => defaultAuditEvents.has(value));
  const restoredEvents = new Set(savedEvents.length ? savedEvents : defaultAuditEvents);
  if (isLegacyConfig) for (const event of moderationAuditEvents) restoredEvents.add(event);
  enabledAuditEventsByGuild.set(guild.id, restoredEvents);
  persistedAuditGuilds.add(guild.id);
  saveAuditConfigs();
  if (!isCurrentConfig) {
    for (const channelId of ids) setEventsForChannel(guild.id, channelId, restoredEvents);
    await persistGuildConfig(guild);
  }
}

function auditPanelPayload(guildIdValue, userId, notice = null) {
  const channelIds = auditChannelsByGuild.get(guildIdValue) || [];
  const selectedId = selectedAuditChannelByUser.get(`${guildIdValue}:${userId}`);
  const select = new ChannelSelectMenuBuilder()
    .setCustomId('audit-channel-select')
    .setPlaceholder(selectedId ? `已选择 <#${selectedId}>` : '先选择一个文字频道')
    .setMinValues(1)
    .setMaxValues(1)
    .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement);
  const enabled = selectedId ? enabledEventsForChannel(guildIdValue, selectedId) : defaultAuditEvents;
  const eventOptions = auditEventOptions.map((option) => new StringSelectMenuOptionBuilder()
    .setLabel(option.label)
    .setValue(option.value)
    .setDescription(option.description)
    .setDefault(enabled.has(option.value)));
  eventOptions.push(new StringSelectMenuOptionBuilder().setLabel('关闭所有日志').setValue('none').setDescription('不发送任何审计事件').setDefault(!enabled.size));
  const eventSelect = new StringSelectMenuBuilder()
    .setCustomId('audit-event-select')
    .setPlaceholder('选择要显示的日志类型（可多选）')
    .setMinValues(1)
    .setMaxValues(auditEventOptions.length)
    .addOptions(eventOptions);
  const actionSelect = new StringSelectMenuBuilder()
    .setCustomId('audit-action-select')
    .setPlaceholder('选择后台频道操作')
    .addOptions(
      new StringSelectMenuOptionBuilder().setLabel('添加选中的频道').setValue('add').setDescription('将频道加入后台，最多三个'),
      new StringSelectMenuOptionBuilder().setLabel('移除选中的频道').setValue('remove').setDescription('从后台列表移除频道'),
      new StringSelectMenuOptionBuilder().setLabel('刷新当前配置').setValue('list').setDescription('查看当前后台频道'),
    );
  return {
    content: notice || '这是私密的后台审计频道面板。先选择频道，再为该频道选择要显示的日志类型和操作。不同频道可以显示不同内容。',
    embeds: [configEmbed(guildIdValue, channelIds)],
    components: [new ActionRowBuilder().addComponents(eventSelect), new ActionRowBuilder().addComponents(select), new ActionRowBuilder().addComponents(actionSelect)],
  };
}

async function registerCommands() {
  const rest = new REST({ version: '10' }).setToken(token);
  const commandNames = new Set(commands.map((command) => command.name));
  const guildCommands = commands.filter((command) => command.name !== 'blacklist');
  const globalRoute = Routes.applicationCommands(client.user.id);
  const priorityGuildSet = new Set(priorityGuildIds);

  for (const guildId of priorityGuildIds) {
    try {
      const guildRoute = Routes.applicationGuildCommands(client.user.id, guildId);
      await rest.put(guildRoute, { body: guildCommands });
      console.log(`Registered ${guildCommands.length} slash commands immediately for priority guild ${guildId}.`);
    } catch (error) {
      console.error(`Could not register priority guild commands for ${guildId}:`, error.message);
    }
  }

  // Always publish the complete command set first. Deleting old commands before
  // PUT caused commands to disappear when Discord propagation or a later API
  // request failed midway through startup.
  await rest.put(globalRoute, { body: commands });
  console.log(`Registered ${commands.length} slash commands globally for all servers${priorityGuildIds.length ? `; priority guilds: ${priorityGuildIds.length}` : ''}.`);

  // Remove only stale guild-scoped copies after the global set is safely live.
  // Cleanup is best-effort and must never prevent global registration.
  for (const guild of client.guilds.cache.values()) {
    if (priorityGuildSet.has(guild.id)) continue;
    try {
      const guildRoute = Routes.applicationGuildCommands(client.user.id, guild.id);
      const guildCommands = await rest.get(guildRoute);
      for (const command of guildCommands) {
        if (commandNames.has(command.name)) await rest.delete(`${guildRoute}/${command.id}`);
      }
    } catch (error) {
      console.warn(`Could not clean guild-scoped commands for ${guild.id}:`, error.message);
    }
  }
}

async function sendAudit(guild, embed, eventType, eventKey = null, options = {}) {
  const channelIds = [...new Set(auditChannelsByGuild.get(guild.id) || [])];
  if (!channelIds.length) return;
  const embedData = embed.toJSON();
  const fingerprint = eventKey || JSON.stringify({
    title: embedData.title,
    description: embedData.description,
    fields: embedData.fields,
    footer: embedData.footer,
  });
  const now = Date.now();
  for (const channelId of channelIds) {
    if (!enabledEventsForChannel(guild.id, channelId).has(eventType)) continue;
    const deliveryKey = `${guild.id}:${channelId}:${fingerprint}`;
    const previousDelivery = recentAuditDeliveries.get(deliveryKey);
    if (previousDelivery && now - previousDelivery < 30_000) continue;
    recentAuditDeliveries.set(deliveryKey, now);
    const channel = await guild.channels.fetch(channelId).catch(() => null);
    if (!channel?.isTextBased()) continue;
    const payload = { embeds: [embed] };
    if (options.content) payload.content = clip(options.content, 1900);
    await channel.send(payload).catch((error) => {
      console.error(`Failed to send audit log to ${channelId}:`, error.message);
    });
  }
  for (const [key, timestamp] of recentAuditDeliveries) {
    if (now - timestamp > 30_000) recentAuditDeliveries.delete(key);
  }
}

setBalanceAuditSender(async ({ guildId, userId, amount, before, after, currency, reason, actorId, actorLabel }) => {
  const guild = client.guilds.cache.get(guildId) || await client.guilds.fetch(guildId).catch(() => null);
  if (!guild) return;
  const user = await client.users.fetch(userId).catch(() => null);
  const actor = actorId ? await client.users.fetch(actorId).catch(() => null) : null;
  const embed = new EmbedBuilder()
      .setColor(amount >= 0 ? 0x57f287 : 0xed4245)
      .setTitle('余额变化')
      .addFields(
        { name: '成员', value: user ? `${user.tag} (<@${userId}>)` : `<@${userId}>`, inline: false },
        { name: '变化数量', value: `${amount >= 0 ? '+' : '-'}${formatMoney(Math.abs(amount))} ${currency}`, inline: true },
      { name: '变化前余额', value: `${formatMoney(before)} ${currency}`, inline: true },
      { name: '变化后余额', value: `${formatMoney(after)} ${currency}`, inline: true },
      { name: '变化原因', value: reason || '余额调整', inline: false },
      { name: '操作者', value: actorLabel || (actor ? `${actor.tag} (<@${actorId}>)` : '系统'), inline: false },
    )
    .setTimestamp();
  await sendAudit(guild, embed, 'balanceChange', `balance:${userId}:${before}:${after}:${amount}:${reason || ''}:${actorId || ''}`);
});

setChatRewardAuditSender(async ({ guildId, hourKey, entries }) => {
  const guild = client.guilds.cache.get(guildId) || await client.guilds.fetch(guildId).catch(() => null);
  if (!guild || !entries.length) return;
  const currency = getCurrencyName(guildId);
  const lines = [];
  for (const [userId, amount] of entries) {
    const user = await client.users.fetch(userId).catch(() => null);
    lines.push(`${user ? user.tag : `<@${userId}>`} (<@${userId}>)：+${formatMoney(amount)} ${currency}`);
  }
  const start = hourKey * 3_600_000;
  const end = start + 3_600_000;
  const embed = new EmbedBuilder()
    .setColor(0x57f287)
    .setTitle('💬 聊天奖励每小时汇总')
    .setDescription(`统计时段：<t:${Math.floor(start / 1000)}:f> 至 <t:${Math.floor(end / 1000)}:f>\n\n${lines.join('\n').slice(0, 3900)}`)
    .addFields({ name: '获得奖励成员数', value: String(entries.length), inline: true })
    .setTimestamp();
  await sendAudit(guild, embed, 'balanceChange', `chat-reward-hour:${guildId}:${hourKey}`);
});

setRedPacketAuditSender(async ({ guild, packet, memberIds }) => {
  const names = [];
  for (const id of memberIds) {
    const user = await client.users.fetch(id).catch(() => null);
    names.push(user ? `${user.tag} (<@${id}>)` : `<@${id}>`);
  }
  const embed = new EmbedBuilder()
    .setColor(0xe74c3c)
    .setTitle('福袋已被抢完')
    .addFields(
      { name: '福袋 ID', value: packet.id, inline: false },
      { name: '分配方式', value: packet.mode === 'lucky' ? '拼手气' : '平均分配', inline: true },
      { name: '领取人数', value: String(memberIds.length), inline: true },
      { name: '成功领取成员', value: names.join('\n').slice(0, 1024) || '无', inline: false },
    )
    .setTimestamp();
  await sendAudit(guild, embed, 'redPacket', `red-packet:${packet.id}:claimed`);
});

async function findRecentExecutor(guild, type, targetId) {
  const entry = await findRecentAuditEntry(guild, type, targetId);
  return entry?.executor || null;
}

async function findRecentAuditEntry(guild, type, targetId) {
  const logs = await guild.fetchAuditLogs({ type, limit: 10 }).catch(() => null);
  if (!logs) return null;
  const now = Date.now();
  return logs.entries.find(
    (item) => item.targetId === targetId && now - item.createdTimestamp < 30_000,
  );
}

function timeoutTimestamp(member) {
  return member.communicationDisabledUntilTimestamp
    || member.communicationDisabledUntil?.getTime?.()
    || null;
}

client.once('ready', async (readyClient) => {
  console.log(`Logged in as ${readyClient.user.tag}`);
  for (const guild of readyClient.guilds.cache.values()) await refreshInviteSnapshot(guild);
  for (const guild of readyClient.guilds.cache.values()) await restoreGuildConfig(guild);
  try {
    await registerCommands();
  } catch (error) {
    console.error('Slash-command registration failed:', error);
  }
});
client.on('guildCreate', (guild) => refreshInviteSnapshot(guild));
client.on('inviteCreate', (invite) => {
  const snapshots = inviteSnapshotsByGuild.get(invite.guild?.id);
  if (snapshots) snapshots.set(invite.code, { uses: invite.uses || 0, inviterId: invite.inviter?.id || null, inviterTag: invite.inviter?.tag || invite.inviter?.username || null });
});
client.on('inviteDelete', (invite) => inviteSnapshotsByGuild.get(invite.guild?.id)?.delete(invite.code));

client.on('interactionCreate', async (interaction) => {
  if (interaction.isChatInputCommand() && interaction.commandName !== 'blacklist' && isBlacklisted(interaction.guildId, interaction.user?.id)) {
    const entry = getBlacklistEntry(interaction.guildId, interaction.user.id);
    return interaction.reply({ content: `你已被限制使用本服务器的机器人功能。\n原因：${entry?.reason || '未提供原因'}`, ephemeral: true }).catch(() => null);
  }
  if ((interaction.isButton() || interaction.isStringSelectMenu() || interaction.isChannelSelectMenu?.() || interaction.isRoleSelectMenu?.()) && (interaction.customId.startsWith('balance:') || interaction.customId.startsWith('checkin:') || interaction.customId.startsWith('auction:') || interaction.customId.startsWith('gamble:') || interaction.customId.startsWith('exchange:') || interaction.customId.startsWith('shop:') || interaction.customId.startsWith('redpacket:') || interaction.customId.startsWith('workcheck:') || interaction.customId.startsWith('bank:') || interaction.customId.startsWith('stock:') || interaction.customId.startsWith('stock2:') || interaction.customId.startsWith('clearbalance:'))) return;
  if (!interaction.isChatInputCommand() && !interaction.isButton() && !interaction.isChannelSelectMenu() && !interaction.isStringSelectMenu()) return;

  try {
    if (interaction.isButton() || interaction.isChannelSelectMenu() || interaction.isStringSelectMenu()) {
      if (!interaction.inGuild()) return interaction.reply({ content: '此面板只能在服务器内使用。', ephemeral: true });
      if (!canManageGuild(interaction)) {
        return interaction.reply({ content: '你需要“管理服务器”权限才能操作这个后台面板。', ephemeral: true });
      }

      const selectionKey = `${interaction.guildId}:${interaction.user.id}`;
      if (interaction.isStringSelectMenu() && interaction.customId === 'audit-event-select') {
        const selectedId = selectedAuditChannelByUser.get(selectionKey);
        if (!selectedId) return interaction.reply({ content: '请先在频道下拉菜单中选择要配置的频道。', ephemeral: true });
        const selectedEvents = interaction.values.includes('none') ? [] : interaction.values;
        setEventsForChannel(interaction.guildId, selectedId, selectedEvents);
        await interaction.deferUpdate();
        await persistGuildConfig(interaction.guild);
        const labels = auditEventOptions.filter((option) => selectedEvents.includes(option.value)).map((option) => option.label);
        return interaction.editReply(auditPanelPayload(interaction.guildId, interaction.user.id, `已更新 <#${selectedId}> 的显示内容：${labels.length ? labels.join('、') : '不显示任何事件'}。`));
      }

      if (interaction.isChannelSelectMenu()) {
        selectedAuditChannelByUser.set(selectionKey, interaction.values[0]);
        return interaction.update(auditPanelPayload(interaction.guildId, interaction.user.id, `已选择 <#${interaction.values[0]}>。现在可以在操作下拉菜单中选择添加、移除或刷新。`));
      }

      if (interaction.isStringSelectMenu() && interaction.customId === 'audit-action-select') {
        const action = interaction.values[0];
        if (action === 'list') {
          const ids = auditChannelsByGuild.get(interaction.guildId) || [];
          const summary = ids.length ? `当前后台审计频道（${ids.length}/${maxAuditChannels}）：${ids.map((id) => `<#${id}>`).join('、')}` : '尚未设置后台审计频道。';
          return interaction.update(auditPanelPayload(interaction.guildId, interaction.user.id, summary));
        }
        const selectedId = selectedAuditChannelByUser.get(selectionKey);
        if (!selectedId) return interaction.reply({ content: '请先在频道下拉菜单中选择一个文字频道。', ephemeral: true });
        const channelIds = auditChannelsByGuild.get(interaction.guildId) || [];
        await interaction.deferUpdate();
        if (action === 'add') {
          if (channelIds.includes(selectedId)) return interaction.editReply(auditPanelPayload(interaction.guildId, interaction.user.id, '这个频道已经在后台列表中。'));
          if (channelIds.length >= maxAuditChannels) return interaction.editReply(auditPanelPayload(interaction.guildId, interaction.user.id, `最多只能设置 ${maxAuditChannels} 个后台审计频道。`));
          auditChannelsByGuild.set(interaction.guildId, [...channelIds, selectedId]);
          setEventsForChannel(interaction.guildId, selectedId, enabledAuditEvents(interaction.guildId));
          await persistGuildConfig(interaction.guild);
          return interaction.editReply(auditPanelPayload(interaction.guildId, interaction.user.id, `已添加 <#${selectedId}>。`));
        }
        if (!channelIds.includes(selectedId)) return interaction.editReply(auditPanelPayload(interaction.guildId, interaction.user.id, '这个频道不在后台列表中。'));
        const updated = channelIds.filter((id) => id !== selectedId);
        if (updated.length) auditChannelsByGuild.set(interaction.guildId, updated);
        else auditChannelsByGuild.delete(interaction.guildId);
        auditEventsByChannelByGuild.get(interaction.guildId)?.delete(selectedId);
        await persistGuildConfig(interaction.guild, selectedId);
        return interaction.editReply(auditPanelPayload(interaction.guildId, interaction.user.id, `已移除 <#${selectedId}>。`));
      }

      if (interaction.customId === 'audit-channel-list') {
        const ids = auditChannelsByGuild.get(interaction.guildId) || [];
        const summary = ids.length ? `当前后台审计频道（${ids.length}/${maxAuditChannels}）：${ids.map((id) => `<#${id}>`).join('、')}` : '尚未设置后台审计频道。';
        return interaction.update(auditPanelPayload(interaction.guildId, interaction.user.id, summary));
      }

      const selectedId = selectedAuditChannelByUser.get(selectionKey);
      if (!selectedId) return interaction.reply({ content: '请先在面板中选择一个文字频道。', ephemeral: true });
      const channelIds = auditChannelsByGuild.get(interaction.guildId) || [];

      if (interaction.customId === 'audit-channel-add') {
        if (channelIds.includes(selectedId)) return interaction.update(auditPanelPayload(interaction.guildId, interaction.user.id, '这个频道已经在后台列表中。'));
        if (channelIds.length >= maxAuditChannels) return interaction.update(auditPanelPayload(interaction.guildId, interaction.user.id, `最多只能设置 ${maxAuditChannels} 个后台审计频道。`));
        const updated = [...channelIds, selectedId];
        auditChannelsByGuild.set(interaction.guildId, updated);
        setEventsForChannel(interaction.guildId, selectedId, enabledAuditEvents(interaction.guildId));
        await persistGuildConfig(interaction.guild);
        return interaction.update(auditPanelPayload(interaction.guildId, interaction.user.id, `已添加 <#${selectedId}>，当前共 ${updated.length}/${maxAuditChannels} 个后台频道。`));
      }

      if (interaction.customId === 'audit-channel-remove') {
        if (!channelIds.includes(selectedId)) return interaction.update(auditPanelPayload(interaction.guildId, interaction.user.id, '这个频道不在后台列表中。'));
        const updated = channelIds.filter((id) => id !== selectedId);
        if (updated.length) auditChannelsByGuild.set(interaction.guildId, updated);
        else auditChannelsByGuild.delete(interaction.guildId);
        auditEventsByChannelByGuild.get(interaction.guildId)?.delete(selectedId);
        await persistGuildConfig(interaction.guild, selectedId);
        return interaction.update(auditPanelPayload(interaction.guildId, interaction.user.id, `已移除 <#${selectedId}>，当前共 ${updated.length}/${maxAuditChannels} 个后台频道。`));
      }
      return;
    }

    if (interaction.commandName === 'ping') {
      return interaction.reply(`Pong！延迟 ${client.ws.ping}ms`);
    }

    if (interaction.commandName === 'help') {
      return interaction.reply({
        ephemeral: true,
        content: [
          '**可用指令**',
          '`/ping` 检查机器人是否在线并显示延迟',
          '`/help` 查看这份帮助信息',
          '`/audit-channel` 打开管理服务器权限专用的私密后台管理面板',
          '`/balance` 查看本服务器自定义币种余额并打开余额面板',
          '`/balance-name` 管理员修改币名称',
          '`/checkin` 管理员打开私密签到设置并发布面板',
          '`/auction create` 管理员创建本服务器自定义币种拍卖',
          '`/auction end` 管理员结束并结算拍卖',
          '`/gamble` 管理员打开私密设置并发布小游戏大厅',
          '`/transfer` 转账本服务器自定义币种给指定成员，并私讯收款人',
          '`/exchange` 管理员设置并发布公开兑换面板',
          '`/shop` 管理员设置并发布公开商城面板',
          '`/redpacket create` 所有成员都可发送平均或拼手气福袋，可设置身份组条件和结束时间',
          '`/stock` 直接发布公开股票市场面板',
          '`/stock-settings` 管理员设置股票、价格变动和删除股票',
          '`/roblox link` 绑定 Roblox 用户名，之后可购买群组 Robux 自动发货商品',
          '审计面板可为每个后台频道独立选择日志类型，最多 3 个频道',
        ].join('\n'),
      });
    }

    if (interaction.commandName === 'audit-channel') {
      if (!interaction.inGuild()) return interaction.reply({ content: '此指令只能在服务器内使用。', ephemeral: true });
      if (!canManageGuild(interaction)) {
        return interaction.reply({ content: '你需要“管理服务器”权限才能打开这个后台面板。', ephemeral: true });
      }

      return interaction.reply({ ...auditPanelPayload(interaction.guildId, interaction.user.id), ephemeral: true });
    }
  } catch (error) {
    console.error(`Interaction ${interaction.commandName || interaction.customId || 'unknown'} failed:`, error);
    const message = { content: '执行指令时发生错误，请检查机器人权限与服务器设置。', ephemeral: true };
    if (interaction.replied || interaction.deferred) await interaction.followUp(message).catch(() => null);
    else await interaction.reply(message).catch(() => null);
  }
});

client.on('guildMemberUpdate', async (oldMember, newMember) => {
  if (!auditChannelsByGuild.has(newMember.guild.id)) return;
  const enabled = enabledAuditEvents(newMember.guild.id);
  if (enabled.has('nicknameChange') && oldMember.nickname !== newMember.nickname) {
    const executor = await findRecentExecutor(newMember.guild, AuditLogEvent.MemberUpdate, newMember.id);
    const embed = new EmbedBuilder()
      .setColor(0xf1c40f)
      .setTitle('成员昵称变动')
      .addFields(
        { name: '成员', value: `${newMember.user.tag} (<@${newMember.id}>)`, inline: false },
        { name: '修改前', value: clip(oldMember.nickname || '无昵称'), inline: true },
        { name: '修改后', value: clip(newMember.nickname || '无昵称'), inline: true },
        { name: '操作者', value: executor ? `${executor.tag} (<@${executor.id}>)` : '成员本人或无法确认', inline: false },
      )
      .setTimestamp();
    await sendAudit(newMember.guild, embed, 'nicknameChange', `nickname:${newMember.id}:${oldMember.nickname || ''}:${newMember.nickname || ''}`);
  }

  const oldTimeout = timeoutTimestamp(oldMember);
  const newTimeout = timeoutTimestamp(newMember);
  if (oldTimeout !== newTimeout) {
    const muted = Boolean(newTimeout && newTimeout > Date.now());
    const eventType = muted ? 'mute' : 'unmute';
    if (enabled.has(eventType)) {
      const auditEntry = await findRecentAuditEntry(newMember.guild, AuditLogEvent.MemberUpdate, newMember.id);
      const executor = auditEntry?.executor || null;
      const embed = new EmbedBuilder()
        .setColor(muted ? 0xe67e22 : 0x2ecc71)
        .setTitle(muted ? '成员被禁言' : '成员解除禁言')
        .addFields(
          { name: '成员', value: `${newMember.user.tag} (<@${newMember.id}>)`, inline: false },
          { name: '执行者', value: executor ? `${executor.tag} (<@${executor.id}>)` : '无法从审计日志确认', inline: false },
          { name: '原因', value: clip(auditEntry?.reason || '未提供原因'), inline: false },
          ...(muted ? [
            { name: '禁言结束时间', value: `<t:${Math.floor(newTimeout / 1000)}:F>`, inline: true },
            { name: '禁言时长', value: formatTimeoutDuration(newTimeout - Date.now()), inline: true },
          ] : []),
        )
        .setTimestamp();
      await sendAudit(newMember.guild, embed, eventType, `${eventType}:${newMember.id}:${newTimeout || 'none'}`);
    }
  }

  if (!enabled.has('roleChange')) return;
  const added = newMember.roles.cache.filter((role) => !oldMember.roles.cache.has(role.id));
  const removed = oldMember.roles.cache.filter((role) => !newMember.roles.cache.has(role.id));
  if (!added.size && !removed.size) return;
  const executor = await findRecentExecutor(newMember.guild, AuditLogEvent.MemberRoleUpdate, newMember.id);
  const embed = new EmbedBuilder()
    .setColor(0x3498db)
    .setTitle('成员身份组变动')
    .addFields(
      { name: '成员', value: `${newMember.user.tag} (<@${newMember.id}>)`, inline: false },
      { name: '新增身份组', value: added.size ? added.map((role) => role.name).join('、') : '无', inline: true },
      { name: '移除身份组', value: removed.size ? removed.map((role) => role.name).join('、') : '无', inline: true },
      { name: '操作者', value: executor ? `${executor.tag} (<@${executor.id}>)` : '无法确认', inline: false },
    )
    .setTimestamp();
  await sendAudit(newMember.guild, embed, 'roleChange', `roles:${newMember.id}:${added.map((role) => role.id).sort().join(',')}:${removed.map((role) => role.id).sort().join(',')}`);
});

client.on('guildMemberAdd', async (member) => {
  const usedInvite = await findUsedInvite(member);
  if (!auditChannelsByGuild.has(member.guild.id) || !enabledAuditEvents(member.guild.id).has('memberJoin')) return;
  const inviter = usedInvite?.inviter;
  const embed = new EmbedBuilder()
    .setColor(0x2ecc71)
    .setTitle('成员加入服务器')
    .addFields(
      { name: '成员', value: `${member.user.tag} (<@${member.id}>)`, inline: false },
      { name: '帐号创建时间', value: `<t:${Math.floor(member.user.createdTimestamp / 1000)}:F>`, inline: true },
      { name: '加入时间', value: `<t:${Math.floor(Date.now() / 1000)}:F>`, inline: true },
      { name: '邀请者', value: inviter ? `${inviter.tag} (<@${inviter.id}>)` : '无法确认（可能是发现页、临时邀请或机器人没有查看邀请权限）', inline: false },
    )
    .setTimestamp();
  await sendAudit(member.guild, embed, 'memberJoin', `member-join:${member.id}`);
});

client.on('guildMemberRemove', async (member) => {
  if (!auditChannelsByGuild.has(member.guild.id)) return;
  const enabled = enabledAuditEvents(member.guild.id);
  const kickExecutor = await findRecentExecutor(member.guild, AuditLogEvent.MemberKick, member.id);
  if (kickExecutor) {
    if (!enabled.has('kick')) return;
    const embed = new EmbedBuilder()
      .setColor(0xe74c3c)
      .setTitle('成员被踢出')
      .addFields(
        { name: '被踢成员', value: `${member.user.tag} (<@${member.id}>)`, inline: false },
        { name: '执行者', value: `${kickExecutor.tag} (<@${kickExecutor.id}>)`, inline: false },
        { name: '帐号创建时间', value: `<t:${Math.floor(member.user.createdTimestamp / 1000)}:F>`, inline: true },
      )
      .setTimestamp();
    return sendAudit(member.guild, embed, 'kick', `kick:${member.id}:${kickExecutor.id}`);
  }
  if (!enabled.has('memberLeave')) return;
  const embed = new EmbedBuilder()
    .setColor(0xe67e22)
    .setTitle('成员离开服务器')
    .addFields(
      { name: '成员', value: `${member.user.tag} (<@${member.id}>)`, inline: false },
      { name: '帐号创建时间', value: `<t:${Math.floor(member.user.createdTimestamp / 1000)}:F>`, inline: true },
      { name: '离开时间', value: `<t:${Math.floor(Date.now() / 1000)}:F>`, inline: true },
    )
    .setTimestamp();
  await sendAudit(member.guild, embed, 'memberLeave', `member-leave:${member.id}`);
});

client.on('guildBanAdd', async (ban) => {
  if (!auditChannelsByGuild.has(ban.guild.id) || !enabledAuditEvents(ban.guild.id).has('ban')) return;
  const executor = await findRecentExecutor(ban.guild, AuditLogEvent.MemberBanAdd, ban.user.id);
  const embed = new EmbedBuilder()
    .setColor(0x992d22)
    .setTitle('成员被封禁')
    .addFields(
      { name: '被封禁成员', value: `${ban.user.tag} (<@${ban.user.id}>)`, inline: false },
      { name: '执行者', value: executor ? `${executor.tag} (<@${executor.id}>)` : '无法从审计日志确认', inline: false },
      { name: '帐号创建时间', value: `<t:${Math.floor(ban.user.createdTimestamp / 1000)}:F>`, inline: true },
    )
    .setTimestamp();
  await sendAudit(ban.guild, embed, 'ban', `ban:${ban.user.id}`);
});

client.on('guildBanRemove', async (ban) => {
  if (!auditChannelsByGuild.has(ban.guild.id) || !enabledAuditEvents(ban.guild.id).has('unban')) return;
  const executor = await findRecentExecutor(ban.guild, AuditLogEvent.MemberBanRemove, ban.user.id);
  const embed = new EmbedBuilder()
    .setColor(0x27ae60)
    .setTitle('成员解除封禁')
    .addFields(
      { name: '成员', value: `${ban.user.tag} (<@${ban.user.id}>)`, inline: false },
      { name: '执行者', value: executor ? `${executor.tag} (<@${executor.id}>)` : '无法从审计日志确认', inline: false },
    )
    .setTimestamp();
  await sendAudit(ban.guild, embed, 'unban', `unban:${ban.user.id}`);
});

client.on('messageCreate', async (message) => {
  if (!message.guild || message.author?.bot) return;
  if (await handleBlacklistMessage(message)) return;
  const managerIds = String(process.env.BOT_MANAGER_ID || '')
    .split(/[\s,;]+/)
    .map((id) => id.trim())
    .filter(Boolean);
  if (!managerIds.includes(message.author.id)) return;
  const match = message.content?.trim().match(/^,(add|minus)\s+<@!?([0-9]+)>\s+([0-9]+(?:\.[0-9]{1,2})?)$/i);
  if (!match) return;
  const amount = parseMoney(match[3]);
  if (amount === null || amount <= 0) return;
  hiddenBalanceCommandMessageIds.add(message.id);
  await message.delete().catch(() => null);
  changeBalance(message.guild.id, match[2], match[1].toLowerCase() === 'add' ? amount : -amount, { skipAudit: true });
});

client.on('messageUpdate', async (oldMessage, newMessage) => {
  if (!newMessage.guild || newMessage.author?.bot || isAuditChannel(newMessage.channelId, newMessage.guild.id)) return;
  if (!oldMessage.content && !newMessage.content && !oldMessage.attachments?.size && !newMessage.attachments?.size) return;
  if (oldMessage.content === newMessage.content && attachmentSignature(oldMessage) === attachmentSignature(newMessage)) return;
  const author = newMessage.author || oldMessage.author;
  const oldExtra = attachmentSummary(oldMessage);
  const newExtra = attachmentSummary(newMessage);
  const mediaLinks = [
    ...oldExtra.media.map((url) => `编辑前附件：${url}`),
    ...newExtra.media.map((url) => `编辑后附件：${url}`),
  ].join('\n');
  const fields = [
    { name: '发送者', value: author ? `${author.tag} (<@${author.id}>)` : '无法确认', inline: false },
    { name: '频道', value: `<#${newMessage.channelId}>`, inline: true },
    { name: '消息发送时间', value: `<t:${Math.floor((newMessage.createdTimestamp || Date.now()) / 1000)}:F>`, inline: true },
    { name: '编辑时间', value: `<t:${Math.floor(Date.now() / 1000)}:F>`, inline: true },
    { name: '编辑前文字', value: code(oldMessage.content || '(无法取得原文字)') },
    { name: '编辑后文字', value: code(newMessage.content || '(已清空文字)') },
  ];
  if (newExtra.embedText) fields.push({ name: '引用/嵌入内容', value: newExtra.embedText });
  const embed = new EmbedBuilder()
    .setColor(0x9b59b6)
    .setTitle('消息编辑')
    .addFields(fields)
    .setFooter({ text: `Message ID: ${newMessage.id}` });
  await sendAudit(newMessage.guild, embed, 'messageEdit', `message-edit:${newMessage.id}:${oldMessage.content || ''}:${newMessage.content || ''}`, { content: mediaLinks });
});

client.on('messageDelete', async (message) => {
  if (hiddenBalanceCommandMessageIds.delete(message.id)) return;
  if (!message.guild || message.author?.bot || isAuditChannel(message.channelId, message.guild.id)) return;
  const deleter = await findRecentExecutor(message.guild, AuditLogEvent.MessageDelete, message.author?.id);
  const extra = attachmentSummary(message);
  const fields = [
    { name: '发送者', value: message.author ? `${message.author.tag} (<@${message.author.id}>)` : '无法确认', inline: false },
    { name: '删除者', value: deleter ? `${deleter.tag} (<@${deleter.id}>)` : '发送者本人或无法确认', inline: false },
    { name: '频道', value: `<#${message.channelId}>`, inline: true },
    { name: '发送时间', value: `<t:${Math.floor((message.createdTimestamp || Date.now()) / 1000)}:F>`, inline: true },
    { name: '删除时间', value: `<t:${Math.floor(Date.now() / 1000)}:F>`, inline: true },
    { name: '删除前文字', value: code(message.content || '(无法取得文字内容)') },
  ];
  if (extra.embedText) fields.push({ name: '引用/嵌入内容', value: extra.embedText });
  const embed = new EmbedBuilder()
    .setColor(0xe74c3c)
    .setTitle('消息删除')
    .addFields(fields)
    .setFooter({ text: `Message ID: ${message.id}` });
  await sendAudit(message.guild, embed, 'messageDelete', `message-delete:${message.id}`, { content: extra.media.map((url) => `附件：${url}`).join('\n') });
});

process.on('unhandledRejection', (error) => console.error('Unhandled rejection:', error));
setBlacklistAuditSender(sendAudit);
setupBlacklist(client);
setupBank(client);
setupStocks(client);
setupRobux(client);
setupClearBalance(client);
setupChatRewards(client);
setupBalances(client);
setupLeaderboard(client);
setupCheckins(client);
setupAuctions(client);
setupGambling(client);
setupTransfers(client);
setupExchange(client);
setupShop(client);
setupRedPackets(client);
setupWorkcheck(client);
client.login(token).catch((error) => {
  console.error('Discord login failed:', error?.message || error);
  process.exitCode = 1;
});
